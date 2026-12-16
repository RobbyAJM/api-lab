//! Correlates MCP tool calls with answers coming back from the webview.
//!
//! Flow: [`Bridge::call`] registers a oneshot under a fresh `call_id`, hands a
//! [`BridgeCall`] to the dispatcher (in the app: a Tauri event to the webview) and waits.
//! The webview answers through the `mcp_tool_result` command, which calls
//! [`Bridge::resolve`]. A pending entry is always removed, whether the call succeeds,
//! times out, or the awaiting MCP request is cancelled (future dropped).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::Duration;

use rmcp::model::{Prompt, ResourceTemplate, Tool};
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};

/// Tauri event the webview listens on for tool calls.
pub const CALL_EVENT: &str = "mcp://call";

/// Upper bound for one tool call when the caller does not choose one.
pub const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest wait a tool may ask for with `_meta["api-lab/timeout_ms"]` (long syncs).
pub const MAX_CALL_TIMEOUT: Duration = Duration::from_secs(600);
pub const TIMEOUT_META_KEY: &str = "api-lab/timeout_ms";

/// The wait a tool asks for in its `_meta`, capped at [`MAX_CALL_TIMEOUT`].
#[must_use]
pub fn tool_timeout(tool: &Tool) -> Option<Duration> {
    let ms = tool.meta.as_ref()?.get(TIMEOUT_META_KEY)?.as_u64()?;
    Some(Duration::from_millis(ms).min(MAX_CALL_TIMEOUT))
}

/// What the webview is asked to do. Only `Tool` calls come from `tools/call`; the others
/// answer `resources/*` and `prompts/get`, so a tool can never be reached by those names.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallKind {
    #[default]
    Tool,
    ResourcesList,
    ResourceRead,
    PromptGet,
    /// Sent (never answered) when a call ended without an answer: the client cancelled it or
    /// it timed out. The webview stops the call's work where it still can.
    Cancel,
}

/// One call sent to the webview.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BridgeCall {
    pub call_id: String,
    #[serde(default)]
    pub kind: CallKind,
    /// The tool name (for prompts: the prompt name; empty for resource calls).
    pub tool: String,
    pub arguments: serde_json::Value,
    /// The MCP client's name from its handshake, for approval prompts.
    #[serde(default)]
    pub client: Option<String>,
}

/// The webview's answer to a [`BridgeCall`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BridgeOutcome {
    Ok { value: serde_json::Value },
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum BridgeError {
    #[error("API Lab is still starting: open the app window and sign in, then retry")]
    NotReady,
    #[error("could not deliver the call to the API Lab window: {0}")]
    Dispatch(String),
    #[error("tool '{tool}' did not answer within {secs}s")]
    Timeout { tool: String, secs: u64 },
    #[error("the API Lab window closed or reloaded before answering")]
    Dropped,
}

/// Delivers a call to whoever executes tools (the webview in the app, a fake in tests).
pub type Dispatcher = Arc<dyn Fn(&BridgeCall) -> Result<(), String> + Send + Sync>;

/// Prompts and resource templates the webview registers next to its tools.
#[derive(Debug, Clone, Default)]
pub struct Extras {
    pub prompts: Vec<Prompt>,
    pub resource_templates: Vec<ResourceTemplate>,
}

/// A call waiting for its answer. Dropping it (answered or not) closes `ended`.
struct PendingCall {
    tx: oneshot::Sender<BridgeOutcome>,
    ended: watch::Sender<()>,
}

pub struct Bridge {
    pending: Mutex<HashMap<String, PendingCall>>,
    catalog: RwLock<Option<Vec<Tool>>>,
    extras: RwLock<Extras>,
    dispatcher: Dispatcher,
    timeout: Duration,
}

impl Bridge {
    #[must_use]
    pub fn new(dispatcher: Dispatcher) -> Self {
        Self::with_timeout(dispatcher, DEFAULT_CALL_TIMEOUT)
    }

    #[must_use]
    pub fn with_timeout(dispatcher: Dispatcher, timeout: Duration) -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
            catalog: RwLock::new(None),
            extras: RwLock::new(Extras::default()),
            dispatcher,
            timeout,
        }
    }

    /// Replaces the tool catalog. The webview calls this on every (re)load.
    pub fn register_catalog(&self, tools: Vec<Tool>) -> usize {
        let count = tools.len();
        *self.catalog.write().unwrap_or_else(|e| e.into_inner()) = Some(tools);
        count
    }

    /// Replaces the registered prompts and resource templates.
    pub fn register_extras(&self, extras: Extras) {
        *self.extras.write().unwrap_or_else(|e| e.into_inner()) = extras;
    }

    #[must_use]
    pub fn extras(&self) -> Extras {
        self.extras.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Forgets the catalog, e.g. when the webview goes away.
    pub fn clear_catalog(&self) {
        *self.catalog.write().unwrap_or_else(|e| e.into_inner()) = None;
    }

    #[must_use]
    pub fn is_ready(&self) -> bool {
        self.catalog.read().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    /// The registered tool with this name.
    #[must_use]
    pub fn tool(&self, name: &str) -> Option<Tool> {
        self.catalog
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .and_then(|tools| tools.iter().find(|t| t.name == name).cloned())
    }

    /// The registered tools, or an empty list before the webview registered any.
    #[must_use]
    pub fn catalog(&self) -> Vec<Tool> {
        self.catalog
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_default()
    }

    #[must_use]
    pub fn pending_count(&self) -> usize {
        self.lock_pending().len()
    }

    /// Sends one call to the dispatcher and waits for [`Bridge::resolve`].
    pub async fn call(
        &self,
        tool: &str,
        arguments: serde_json::Value,
    ) -> Result<BridgeOutcome, BridgeError> {
        self.call_with(tool, arguments, None, None).await
    }

    /// [`Bridge::call`] with the client's name and a wait other than the bridge default.
    pub async fn call_with(
        &self,
        tool: &str,
        arguments: serde_json::Value,
        client: Option<String>,
        timeout: Option<Duration>,
    ) -> Result<BridgeOutcome, BridgeError> {
        self.request(CallKind::Tool, tool, arguments, client, timeout).await
    }

    /// Sends any kind of call to the webview and waits for its answer.
    pub async fn request(
        &self,
        kind: CallKind,
        tool: &str,
        arguments: serde_json::Value,
        client: Option<String>,
        timeout: Option<Duration>,
    ) -> Result<BridgeOutcome, BridgeError> {
        let timeout = timeout.unwrap_or(self.timeout);
        if !self.is_ready() {
            return Err(BridgeError::NotReady);
        }
        let call_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        let (ended, _) = watch::channel(());
        self.lock_pending().insert(call_id.clone(), PendingCall { tx, ended });
        // Removes the entry on every exit path, including cancellation of this future, and
        // tells the webview when the call ended unanswered.
        let _guard = PendingGuard { bridge: self, call_id: &call_id, tool };

        let call = BridgeCall {
            call_id: call_id.clone(),
            kind,
            tool: tool.to_owned(),
            arguments,
            client,
        };
        (self.dispatcher)(&call).map_err(BridgeError::Dispatch)?;

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(outcome)) => Ok(outcome),
            Ok(Err(_)) => Err(BridgeError::Dropped),
            Err(_) => Err(BridgeError::Timeout {
                tool: tool.to_owned(),
                secs: timeout.as_secs(),
            }),
        }
    }

    /// True while the call waits for the webview's answer.
    #[must_use]
    pub fn is_pending(&self, call_id: &str) -> bool {
        self.lock_pending().contains_key(call_id)
    }

    /// Resolves when the call stops waiting (answered, timed out or cancelled). `None` when it
    /// is not pending any more. Work the call started in Rust, such as an approval prompt,
    /// waits on this so it cannot outlive the call.
    #[must_use]
    pub fn ended(&self, call_id: &str) -> Option<impl std::future::Future<Output = ()> + Send + 'static> {
        let mut rx = self.lock_pending().get(call_id)?.ended.subscribe();
        Some(async move {
            // The sender never sends: this returns once the entry (and its sender) is dropped.
            while rx.changed().await.is_ok() {}
        })
    }

    /// Delivers the webview's answer. Returns `false` for unknown or already finished calls.
    pub fn resolve(&self, call_id: &str, outcome: BridgeOutcome) -> bool {
        let entry = self.lock_pending().remove(call_id);
        entry.is_some_and(|call| call.tx.send(outcome).is_ok())
    }

    fn lock_pending(&self) -> MutexGuard<'_, HashMap<String, PendingCall>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }
}

struct PendingGuard<'a> {
    bridge: &'a Bridge,
    call_id: &'a str,
    tool: &'a str,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        let unanswered = self.bridge.lock_pending().remove(self.call_id).is_some();
        if unanswered {
            let cancel = BridgeCall {
                call_id: self.call_id.to_owned(),
                kind: CallKind::Cancel,
                tool: self.tool.to_owned(),
                arguments: serde_json::json!({}),
                client: None,
            };
            // Best effort: a webview that is gone has nothing left to stop.
            let _ = (self.bridge.dispatcher)(&cancel);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tool(name: &str) -> Tool {
        let schema = serde_json::json!({ "type": "object" });
        let schema = schema.as_object().cloned().unwrap_or_default();
        Tool::new(name.to_owned(), "test tool", Arc::new(schema))
    }

    /// A dispatcher that answers every call through `resolve` from another task.
    fn echo_bridge() -> Arc<Bridge> {
        let slot: Arc<Mutex<Option<std::sync::Weak<Bridge>>>> = Arc::new(Mutex::new(None));
        let slot_for_dispatch = Arc::clone(&slot);
        let bridge = Arc::new(Bridge::new(Arc::new(move |call: &BridgeCall| {
            let weak = slot_for_dispatch.lock().unwrap().clone().ok_or("no bridge")?;
            let call = call.clone();
            tokio::spawn(async move {
                if let Some(bridge) = weak.upgrade() {
                    bridge.resolve(&call.call_id, BridgeOutcome::Ok { value: call.arguments });
                }
            });
            Ok(())
        })));
        *slot.lock().unwrap() = Some(Arc::downgrade(&bridge));
        bridge
    }

    #[test]
    fn tools_choose_their_wait_up_to_the_cap() {
        let with_meta = |meta: serde_json::Value| -> Tool {
            serde_json::from_value(serde_json::json!({
                "name": "t", "inputSchema": { "type": "object" }, "_meta": meta
            }))
            .unwrap()
        };
        assert_eq!(tool_timeout(&tool("t")), None);
        assert_eq!(
            tool_timeout(&with_meta(serde_json::json!({ TIMEOUT_META_KEY: 300_000 }))),
            Some(Duration::from_secs(300))
        );
        assert_eq!(
            tool_timeout(&with_meta(serde_json::json!({ TIMEOUT_META_KEY: 86_400_000 }))),
            Some(MAX_CALL_TIMEOUT)
        );
        assert_eq!(tool_timeout(&with_meta(serde_json::json!({ TIMEOUT_META_KEY: "soon" }))), None);
    }

    #[tokio::test]
    async fn calls_carry_the_client_and_their_own_timeout() {
        let seen: Arc<Mutex<Vec<BridgeCall>>> = Arc::default();
        let seen_in_dispatch = Arc::clone(&seen);
        let bridge = Bridge::new(Arc::new(move |call: &BridgeCall| {
            seen_in_dispatch.lock().unwrap().push(call.clone());
            Ok(())
        }));
        bridge.register_catalog(vec![tool("slow")]);
        let err = bridge
            .call_with("slow", serde_json::json!({}), Some("cursor".into()), Some(Duration::from_millis(20)))
            .await
            .unwrap_err();
        assert!(matches!(err, BridgeError::Timeout { .. }));
        let call = seen.lock().unwrap()[0].clone();
        assert_eq!(call.client.as_deref(), Some("cursor"));
        assert!(!bridge.is_pending(&call.call_id));
        // The unanswered call is cancelled in the webview too.
        let cancel = seen.lock().unwrap()[1].clone();
        assert_eq!((cancel.kind, cancel.call_id.as_str(), cancel.tool.as_str()), (CallKind::Cancel, call.call_id.as_str(), "slow"));
    }

    #[tokio::test]
    async fn work_tied_to_a_call_ends_with_it() {
        let seen: Arc<Mutex<Vec<BridgeCall>>> = Arc::default();
        let seen_in_dispatch = Arc::clone(&seen);
        let bridge = Arc::new(Bridge::new(Arc::new(move |call: &BridgeCall| {
            seen_in_dispatch.lock().unwrap().push(call.clone());
            Ok(())
        })));
        bridge.register_catalog(vec![tool("sync")]);
        let running = {
            let bridge = Arc::clone(&bridge);
            tokio::spawn(async move { bridge.call("sync", serde_json::json!({})).await })
        };
        while seen.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        let call_id = seen.lock().unwrap()[0].call_id.clone();
        let ended = bridge.ended(&call_id).expect("pending");
        running.abort();
        tokio::time::timeout(Duration::from_secs(1), ended).await.expect("ended with the call");
        assert!(bridge.ended(&call_id).is_none());
        assert_eq!(seen.lock().unwrap()[1].kind, CallKind::Cancel);

        // An answered call sends no cancel.
        let answered = echo_bridge();
        answered.register_catalog(vec![tool("ping")]);
        assert!(answered.call("ping", serde_json::json!({})).await.is_ok());
    }

    #[tokio::test]
    async fn call_before_registration_is_not_ready() {
        let bridge = Bridge::new(Arc::new(|_| Ok(())));
        let err = bridge.call("ping", serde_json::json!({})).await.unwrap_err();
        assert_eq!(err, BridgeError::NotReady);
    }

    #[tokio::test]
    async fn call_round_trips_through_resolve() {
        let bridge = echo_bridge();
        bridge.register_catalog(vec![tool("ping")]);
        let outcome = bridge.call("ping", serde_json::json!({ "x": 1 })).await.unwrap();
        assert_eq!(outcome, BridgeOutcome::Ok { value: serde_json::json!({ "x": 1 }) });
        assert_eq!(bridge.pending_count(), 0);
    }

    #[tokio::test]
    async fn concurrent_calls_are_correlated() {
        let bridge = echo_bridge();
        bridge.register_catalog(vec![tool("ping")]);
        let calls = (0..20).map(|i| {
            let bridge = Arc::clone(&bridge);
            tokio::spawn(async move { bridge.call("ping", serde_json::json!(i)).await })
        });
        for (i, handle) in calls.enumerate() {
            let outcome = handle.await.unwrap().unwrap();
            assert_eq!(outcome, BridgeOutcome::Ok { value: serde_json::json!(i) });
        }
        assert_eq!(bridge.pending_count(), 0);
    }

    #[tokio::test]
    async fn timeout_removes_the_pending_call() {
        let bridge = Bridge::with_timeout(Arc::new(|_| Ok(())), Duration::from_millis(20));
        bridge.register_catalog(vec![tool("slow")]);
        let err = bridge.call("slow", serde_json::json!({})).await.unwrap_err();
        assert!(matches!(err, BridgeError::Timeout { .. }));
        assert_eq!(bridge.pending_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_failure_is_reported_and_cleaned_up() {
        let bridge = Bridge::new(Arc::new(|_| Err("window gone".to_owned())));
        bridge.register_catalog(vec![tool("ping")]);
        let err = bridge.call("ping", serde_json::json!({})).await.unwrap_err();
        assert_eq!(err, BridgeError::Dispatch("window gone".to_owned()));
        assert_eq!(bridge.pending_count(), 0);
    }

    #[tokio::test]
    async fn cancelled_call_does_not_leak() {
        let seen = Arc::new(AtomicUsize::new(0));
        let seen_in_dispatch = Arc::clone(&seen);
        let bridge = Arc::new(Bridge::new(Arc::new(move |_| {
            seen_in_dispatch.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })));
        bridge.register_catalog(vec![tool("hang")]);
        let task = {
            let bridge = Arc::clone(&bridge);
            tokio::spawn(async move { bridge.call("hang", serde_json::json!({})).await })
        };
        while seen.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        assert_eq!(bridge.pending_count(), 1);
        task.abort();
        let _ = task.await;
        assert_eq!(bridge.pending_count(), 0);
    }

    #[test]
    fn resolve_unknown_call_is_false() {
        let bridge = Bridge::new(Arc::new(|_| Ok(())));
        assert!(!bridge.resolve("nope", BridgeOutcome::Error { message: "x".into() }));
    }

    #[test]
    fn outcome_wire_format_is_tagged() {
        let ok: BridgeOutcome =
            serde_json::from_value(serde_json::json!({ "status": "ok", "value": { "a": 1 } })).unwrap();
        assert_eq!(ok, BridgeOutcome::Ok { value: serde_json::json!({ "a": 1 }) });
        let err: BridgeOutcome =
            serde_json::from_value(serde_json::json!({ "status": "error", "message": "boom" })).unwrap();
        assert_eq!(err, BridgeOutcome::Error { message: "boom".into() });
    }

    #[test]
    fn calls_say_what_kind_they_are() {
        let call: BridgeCall =
            serde_json::from_value(serde_json::json!({ "call_id": "1", "tool": "t", "arguments": {} })).unwrap();
        assert_eq!(call.kind, CallKind::Tool, "older webviews send no kind");
        let read = BridgeCall {
            call_id: "2".into(),
            kind: CallKind::ResourceRead,
            tool: String::new(),
            arguments: serde_json::json!({ "uri": "apilab://x" }),
            client: None,
        };
        assert_eq!(serde_json::to_value(&read).unwrap()["kind"], "resource_read");
    }

    #[test]
    fn extras_are_replaced_on_registration() {
        let bridge = Bridge::new(Arc::new(|_: &BridgeCall| Ok(())));
        assert!(bridge.extras().prompts.is_empty());
        let prompt: Prompt = serde_json::from_value(serde_json::json!({ "name": "p" })).unwrap();
        bridge.register_extras(Extras { prompts: vec![prompt], resource_templates: Vec::new() });
        assert_eq!(bridge.extras().prompts[0].name, "p");
    }

    #[test]
    fn catalog_registration_and_clear() {
        let bridge = Bridge::new(Arc::new(|_| Ok(())));
        assert!(!bridge.is_ready());
        assert_eq!(bridge.register_catalog(vec![tool("a"), tool("b")]), 2);
        assert!(bridge.is_ready());
        assert_eq!(bridge.catalog().len(), 2);
        bridge.clear_catalog();
        assert!(!bridge.is_ready());
        assert!(bridge.catalog().is_empty());
    }
}
