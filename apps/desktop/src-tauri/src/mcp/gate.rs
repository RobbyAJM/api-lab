//! Tier policy and in-app approval for MCP tool calls.
//!
//! Every tool in the catalog carries its tier in `_meta["api-lab/tier"]` (set by the webview).
//! Write and destructive tools are hidden from `tools/list` and refused unless the user allowed
//! them in Settings → MCP. Destructive calls also wait for the user to click Allow in the app
//! before the webview runs them; no answer within the timeout counts as a refusal.
//!
//! The tier comes from the catalog the app registered, never from the client's request.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::Duration;

use rmcp::model::Tool;
use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

pub const TIER_META_KEY: &str = "api-lab/tier";
pub const DEFAULT_APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    Read,
    Execute,
    Write,
    Destructive,
    Ui,
}

impl Tier {
    /// The tier from `_meta`; without one, annotations decide and anything unknown is a write.
    #[must_use]
    pub fn of(tool: &Tool) -> Self {
        let from_meta = tool
            .meta
            .as_ref()
            .and_then(|meta| meta.get(TIER_META_KEY))
            .and_then(|value| serde_json::from_value::<Tier>(value.clone()).ok());
        if let Some(tier) = from_meta {
            return tier;
        }
        match &tool.annotations {
            Some(a) if a.destructive_hint == Some(true) => Tier::Destructive,
            Some(a) if a.read_only_hint == Some(true) => Tier::Read,
            _ => Tier::Write,
        }
    }
}

/// What the user allowed in Settings → MCP. Reads, execution and UI tools are always allowed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Permissions {
    pub allow_write: bool,
    pub allow_destructive: bool,
}

impl Permissions {
    #[must_use]
    pub fn allows(self, tier: Tier) -> bool {
        match tier {
            Tier::Write => self.allow_write,
            Tier::Destructive => self.allow_destructive,
            Tier::Read | Tier::Execute | Tier::Ui => true,
        }
    }
}

#[must_use]
pub fn refusal_message(tool: &str, tier: Tier) -> String {
    let what = match tier {
        Tier::Destructive => "Delete tools are",
        _ => "Write tools are",
    };
    format!(
        "{tool}: {what} turned off in API Lab (Settings > MCP > Permissions). Ask the user to allow them; nothing was changed."
    )
}

/// Shown to the user while a destructive call waits for approval.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ApprovalRequest {
    pub approval_id: String,
    pub tool: String,
    pub title: Option<String>,
    pub arguments: serde_json::Value,
    pub client: Option<String>,
    /// Milliseconds the user has to answer.
    pub timeout_ms: u64,
    /// Set when a running tool asks (it already knows what it would remove).
    pub summary: Option<String>,
    pub details: Vec<String>,
}

/// A running write tool asking to go ahead with a removal it found (e.g. a sync deleting
/// stale endpoints). Needs the same permission and answer as a delete tool.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ConfirmRequest {
    pub tool: String,
    pub title: Option<String>,
    pub arguments: serde_json::Value,
    pub client: Option<String>,
    pub summary: String,
    #[serde(default)]
    pub details: Vec<String>,
}

/// The app side of approvals (Tauri events in the app, a fake in tests).
pub trait ApprovalUi: Send + Sync {
    /// Shows the prompt. An error means nobody can answer: the call is refused.
    fn show(&self, request: &ApprovalRequest) -> Result<(), String>;
    /// The prompt is no longer needed (answered elsewhere, timed out or the client gave up).
    fn close(&self, approval_id: &str);
}

pub struct Gate {
    permissions: RwLock<Permissions>,
    pending: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    ui: Arc<dyn ApprovalUi>,
    timeout: Duration,
}

/// Removes an unanswered approval and closes its prompt when the wait ends early.
struct PendingApproval<'a> {
    gate: &'a Gate,
    id: String,
}

impl Drop for PendingApproval<'_> {
    fn drop(&mut self) {
        if self.gate.lock().remove(&self.id).is_some() {
            self.gate.ui.close(&self.id);
        }
    }
}

impl Gate {
    #[must_use]
    pub fn new(permissions: Permissions, ui: Arc<dyn ApprovalUi>) -> Self {
        Self {
            permissions: RwLock::new(permissions),
            pending: Mutex::new(HashMap::new()),
            ui,
            timeout: DEFAULT_APPROVAL_TIMEOUT,
        }
    }

    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    #[must_use]
    pub fn permissions(&self) -> Permissions {
        *self.permissions.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_permissions(&self, permissions: Permissions) {
        *self.permissions.write().unwrap_or_else(|e| e.into_inner()) = permissions;
    }

    /// The catalog without tools the user has not allowed.
    #[must_use]
    pub fn visible(&self, catalog: Vec<Tool>) -> Vec<Tool> {
        let permissions = self.permissions();
        catalog.into_iter().filter(|tool| permissions.allows(Tier::of(tool))).collect()
    }

    /// Decides whether a call may run. `Err` is the message returned to the client.
    /// Unknown tools pass: the bridge reports them.
    pub async fn admit(
        &self,
        tool: Option<&Tool>,
        name: &str,
        arguments: &serde_json::Value,
        client: Option<&str>,
    ) -> Result<(), String> {
        let Some(tool) = tool else { return Ok(()) };
        let tier = Tier::of(tool);
        if !self.permissions().allows(tier) {
            return Err(refusal_message(name, tier));
        }
        if tier != Tier::Destructive {
            return Ok(());
        }
        let request = ApprovalRequest {
            approval_id: String::new(),
            tool: tool.name.to_string(),
            title: tool.title.clone(),
            arguments: arguments.clone(),
            client: client.map(str::to_owned),
            timeout_ms: 0,
            summary: None,
            details: Vec::new(),
        };
        Self::verdict(name, self.approve(request).await)
    }

    /// Approval asked by a tool while it runs. `Err` is the message the tool reports.
    pub async fn confirm(&self, request: ConfirmRequest) -> Result<(), String> {
        let name = request.tool.clone();
        if !self.permissions().allow_destructive {
            return Err(format!(
                "{name}: this would delete data, and delete tools are turned off in API Lab (Settings > MCP > Permissions). Nothing was changed."
            ));
        }
        let request = ApprovalRequest {
            approval_id: String::new(),
            tool: request.tool,
            title: request.title,
            arguments: request.arguments,
            client: request.client,
            timeout_ms: 0,
            summary: Some(request.summary),
            details: request.details,
        };
        Self::verdict(&name, self.approve(request).await)
    }

    fn verdict(name: &str, answer: Result<bool, String>) -> Result<(), String> {
        match answer {
            Ok(true) => Ok(()),
            Ok(false) => Err(format!("{name}: the user declined this in API Lab; nothing was changed.")),
            Err(message) => Err(format!("{name}: {message}; nothing was changed.")),
        }
    }

    /// Shows `request` (id and timeout filled in here) and waits for the answer.
    async fn approve(&self, mut request: ApprovalRequest) -> Result<bool, String> {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let (tx, rx) = oneshot::channel();
        self.lock().insert(id.clone(), tx);
        let _guard = PendingApproval { gate: self, id: id.clone() };
        request.approval_id = id;
        request.timeout_ms = u64::try_from(self.timeout.as_millis()).unwrap_or(u64::MAX);
        self.ui
            .show(&request)
            .map_err(|e| format!("could not ask for approval in API Lab ({e})"))?;
        match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(approved)) => Ok(approved),
            Ok(Err(_)) => Err("the approval prompt was closed".to_owned()),
            Err(_) => Err(format!(
                "no answer in API Lab within {} seconds",
                self.timeout.as_secs()
            )),
        }
    }

    /// The user's answer. False when the approval is unknown or already over.
    pub fn resolve(&self, approval_id: &str, approved: bool) -> bool {
        match self.lock().remove(approval_id) {
            Some(tx) => tx.send(approved).is_ok(),
            None => false,
        }
    }

    #[must_use]
    pub fn pending_count(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, oneshot::Sender<bool>>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    #[derive(Default)]
    struct FakeUi {
        shown: StdMutex<Vec<ApprovalRequest>>,
        closed: StdMutex<Vec<String>>,
        fail: bool,
    }

    impl ApprovalUi for FakeUi {
        fn show(&self, request: &ApprovalRequest) -> Result<(), String> {
            if self.fail {
                return Err("no window".into());
            }
            self.shown.lock().unwrap().push(request.clone());
            Ok(())
        }
        fn close(&self, approval_id: &str) {
            self.closed.lock().unwrap().push(approval_id.to_owned());
        }
    }

    fn tool(name: &str, tier: Option<&str>) -> Tool {
        let mut value = serde_json::json!({ "name": name, "inputSchema": { "type": "object" } });
        if let Some(tier) = tier {
            value["_meta"] = serde_json::json!({ TIER_META_KEY: tier });
        }
        serde_json::from_value(value).unwrap()
    }

    fn gate(permissions: Permissions, ui: Arc<FakeUi>) -> Arc<Gate> {
        Arc::new(Gate::new(permissions, ui).with_timeout(Duration::from_millis(300)))
    }

    const ALL: Permissions = Permissions { allow_write: true, allow_destructive: true };

    #[test]
    fn tiers_from_meta_and_annotations() {
        assert_eq!(Tier::of(&tool("a", Some("read"))), Tier::Read);
        assert_eq!(Tier::of(&tool("a", Some("destructive"))), Tier::Destructive);
        assert_eq!(Tier::of(&tool("a", Some("bogus"))), Tier::Write);
        assert_eq!(Tier::of(&tool("a", None)), Tier::Write);
        let read_only: Tool = serde_json::from_value(serde_json::json!({
            "name": "r", "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": true }
        }))
        .unwrap();
        assert_eq!(Tier::of(&read_only), Tier::Read);
    }

    #[test]
    fn hides_tools_the_user_has_not_allowed() {
        let g = gate(Permissions::default(), Arc::new(FakeUi::default()));
        let catalog = vec![
            tool("r", Some("read")),
            tool("x", Some("execute")),
            tool("u", Some("ui")),
            tool("w", Some("write")),
            tool("d", Some("destructive")),
        ];
        let names = |tools: Vec<Tool>| tools.iter().map(|t| t.name.to_string()).collect::<Vec<_>>();
        assert_eq!(names(g.visible(catalog.clone())), ["r", "x", "u"]);
        g.set_permissions(Permissions { allow_write: true, allow_destructive: false });
        assert_eq!(names(g.visible(catalog.clone())), ["r", "x", "u", "w"]);
        g.set_permissions(ALL);
        assert_eq!(names(g.visible(catalog)).len(), 5);
    }

    #[tokio::test]
    async fn refuses_disallowed_tiers_without_asking() {
        let ui = Arc::new(FakeUi::default());
        let g = gate(Permissions::default(), Arc::clone(&ui));
        let args = serde_json::json!({});
        let err = g.admit(Some(&tool("w", Some("write"))), "w", &args, None).await.unwrap_err();
        assert!(err.contains("Write tools are turned off"), "{err}");
        let err = g.admit(Some(&tool("d", Some("destructive"))), "d", &args, None).await.unwrap_err();
        assert!(err.contains("Delete tools are turned off"), "{err}");
        assert!(ui.shown.lock().unwrap().is_empty());
        assert!(g.admit(Some(&tool("r", Some("read"))), "r", &args, None).await.is_ok());
        assert!(g.admit(None, "unknown", &args, None).await.is_ok());
    }

    #[tokio::test]
    async fn destructive_calls_wait_for_the_user() {
        let ui = Arc::new(FakeUi::default());
        let g = gate(ALL, Arc::clone(&ui));
        let d = tool("delete_endpoint", Some("destructive"));
        let args = serde_json::json!({ "endpoint_id": "e1" });

        let waiting = {
            let g = Arc::clone(&g);
            let d = d.clone();
            let args = args.clone();
            tokio::spawn(async move { g.admit(Some(&d), "delete_endpoint", &args, Some("claude-code")).await })
        };
        let id = loop {
            if let Some(req) = ui.shown.lock().unwrap().first().cloned() {
                break req.approval_id;
            }
            tokio::task::yield_now().await;
        };
        let shown = ui.shown.lock().unwrap()[0].clone();
        assert_eq!(shown.arguments, args);
        assert_eq!(shown.client.as_deref(), Some("claude-code"));
        assert!(g.resolve(&id, true));
        assert!(waiting.await.unwrap().is_ok());
        assert!(!g.resolve(&id, true), "answered approvals are gone");
        assert_eq!(g.pending_count(), 0);
        assert!(ui.closed.lock().unwrap().is_empty());

        // Declined.
        let waiting = {
            let g = Arc::clone(&g);
            let d = d.clone();
            tokio::spawn(async move { g.admit(Some(&d), "delete_endpoint", &serde_json::json!({}), None).await })
        };
        let id = loop {
            if let Some(req) = ui.shown.lock().unwrap().get(1).cloned() {
                break req.approval_id;
            }
            tokio::task::yield_now().await;
        };
        assert!(g.resolve(&id, false));
        let err = waiting.await.unwrap().unwrap_err();
        assert!(err.contains("declined"), "{err}");
    }

    #[tokio::test]
    async fn timeouts_and_dropped_waits_close_the_prompt() {
        let ui = Arc::new(FakeUi::default());
        let g = gate(ALL, Arc::clone(&ui));
        let d = tool("d", Some("destructive"));
        let err = g.admit(Some(&d), "d", &serde_json::json!({}), None).await.unwrap_err();
        assert!(err.contains("no answer in API Lab"), "{err}");
        assert_eq!(g.pending_count(), 0);
        assert_eq!(ui.closed.lock().unwrap().len(), 1);

        // The client gives up (the future is dropped mid-wait).
        let _ = tokio::time::timeout(Duration::from_millis(20), g.admit(Some(&d), "d", &serde_json::json!({}), None)).await;
        assert_eq!(g.pending_count(), 0);
        assert_eq!(ui.closed.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn tools_can_ask_mid_call() {
        let ui = Arc::new(FakeUi::default());
        let g = gate(Permissions { allow_write: true, allow_destructive: false }, Arc::clone(&ui));
        let request = ConfirmRequest {
            tool: "sync_swagger_collection".into(),
            title: None,
            arguments: serde_json::json!({ "collection_id": "c" }),
            client: Some("cursor".into()),
            summary: "Sync removes 2 endpoints".into(),
            details: vec!["GET /a".into()],
        };
        let err = g.confirm(request.clone()).await.unwrap_err();
        assert!(err.contains("delete tools are turned off"), "{err}");
        assert!(ui.shown.lock().unwrap().is_empty());

        g.set_permissions(ALL);
        let waiting = {
            let g = Arc::clone(&g);
            tokio::spawn(async move { g.confirm(request).await })
        };
        let shown = loop {
            if let Some(req) = ui.shown.lock().unwrap().first().cloned() {
                break req;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(shown.summary.as_deref(), Some("Sync removes 2 endpoints"));
        assert_eq!(shown.details, ["GET /a"]);
        assert_eq!(shown.client.as_deref(), Some("cursor"));
        assert!(g.resolve(&shown.approval_id, true));
        assert!(waiting.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn no_window_means_refused() {
        let ui = Arc::new(FakeUi { fail: true, ..FakeUi::default() });
        let g = gate(ALL, ui);
        let err = g
            .admit(Some(&tool("d", Some("destructive"))), "d", &serde_json::json!({}), None)
            .await
            .unwrap_err();
        assert!(err.contains("could not ask for approval"), "{err}");
        assert_eq!(g.pending_count(), 0);
    }
}
