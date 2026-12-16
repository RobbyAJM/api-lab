//! Tauri glue for the MCP server: managed state, commands, and the webview dispatcher.
//! The logic itself lives in the Tauri-free [`crate::mcp`] module.

use std::sync::{Arc, Mutex, RwLock};

use rmcp::model::{Prompt, ResourceTemplate, Tool};
use serde::Serialize;
use tauri::{Emitter, Manager};

use crate::mcp::activity::{ActivityEntry, ActivityLog, MAX_ENTRIES};
use crate::mcp::bridge::{Bridge, BridgeCall, BridgeOutcome, Extras, CALL_EVENT};
use crate::mcp::clients::{Clients, ListChange};
use crate::mcp::config::{self, McpPaths, McpSettings};
use crate::mcp::gate::{ApprovalRequest, ApprovalUi, ConfirmRequest, Gate};
use crate::mcp::server::{self, ServerHandle, Services, SharedToken};

pub struct McpState {
    paths: McpPaths,
    bridge: Arc<Bridge>,
    activity: Arc<ActivityLog>,
    gate: Arc<Gate>,
    clients: Arc<Clients>,
    token: SharedToken,
    /// tokio mutex: held across `start`/`shutdown` awaits so toggles never interleave.
    server: tokio::sync::Mutex<Option<ServerHandle>>,
    last_error: Mutex<Option<String>>,
    /// Serializes read-modify-write of the settings file (and the gate that mirrors it).
    settings_lock: Mutex<()>,
    /// Serializes reading, creating and rotating the token file together with the live token,
    /// so startup and the settings commands never leave them disagreeing.
    token_lock: Mutex<()>,
    version: String,
}

/// Changes the saved settings under the settings lock and keeps the gate in step with what
/// was written. The lock is released before the caller awaits anything.
fn update_settings(state: &McpState, change: impl FnOnce(McpSettings) -> McpSettings) -> Result<McpSettings, String> {
    let _guard = state.settings_lock.lock().unwrap_or_else(|e| e.into_inner());
    let settings = change(config::read_settings(&state.paths.settings));
    config::write_settings(&state.paths.settings, &settings).map_err(|e| e.to_string())?;
    state.gate.set_permissions(settings.permissions());
    Ok(settings)
}

#[derive(Debug, Serialize)]
pub struct McpStatus {
    pub enabled: bool,
    pub running: bool,
    pub port: u16,
    pub url: String,
    pub error: Option<String>,
    /// The webview registered its tool catalog.
    pub ready: bool,
    pub tool_count: usize,
    pub config_dir: String,
    pub allow_write: bool,
    pub allow_destructive: bool,
    /// MCP clients connected right now.
    pub client_count: usize,
}

/// Shows approval prompts in the webview and brings the window forward so the user sees them.
pub const APPROVAL_EVENT: &str = "mcp://approval";
pub const APPROVAL_CLOSED_EVENT: &str = "mcp://approval-closed";

struct WebviewApprovals {
    app: tauri::AppHandle,
}

impl ApprovalUi for WebviewApprovals {
    fn show(&self, request: &ApprovalRequest) -> Result<(), String> {
        self.app.emit(APPROVAL_EVENT, request).map_err(|e| e.to_string())?;
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        Ok(())
    }

    fn close(&self, approval_id: &str) {
        let _ = self.app.emit(APPROVAL_CLOSED_EVENT, approval_id);
    }
}

/// Creates the MCP state during `setup` and starts the server if the user enabled it.
pub fn setup_mcp(app: &tauri::App) -> Arc<McpState> {
    let dir = app
        .path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("com.apilab.desktop"));
    let emitter = app.handle().clone();
    let dispatcher = Arc::new(move |call: &BridgeCall| {
        emitter.emit(CALL_EVENT, call).map_err(|e| e.to_string())
    });
    let paths = McpPaths::in_dir(&dir);
    let settings = config::read_settings(&paths.settings);
    let approvals = Arc::new(WebviewApprovals { app: app.handle().clone() });
    let state = Arc::new(McpState {
        gate: Arc::new(Gate::new(settings.permissions(), approvals)),
        paths,
        bridge: Arc::new(Bridge::new(dispatcher)),
        activity: Arc::new(ActivityLog::default()),
        clients: Arc::new(Clients::default()),
        token: Arc::new(RwLock::new(String::new())),
        server: tokio::sync::Mutex::new(None),
        last_error: Mutex::new(None),
        settings_lock: Mutex::new(()),
        token_lock: Mutex::new(()),
        version: app.package_info().version.to_string(),
    });
    // A discovery file left by a crash would point the sidecar at a dead port.
    config::remove_discovery(&state.paths.discovery);

    if settings.enabled {
        let state = Arc::clone(&state);
        tauri::async_runtime::spawn(async move { apply(&state).await });
    }
    state
}

/// Stops any running server, then starts one if the saved settings enable it. The settings are
/// read once the server lock is held, so a toggle that waited never applies older values over
/// a newer saved change.
async fn apply(state: &McpState) {
    let mut server = state.server.lock().await;
    let settings = config::read_settings(&state.paths.settings);
    if let Some(running) = server.take() {
        running.shutdown().await;
        config::remove_discovery(&state.paths.discovery);
        tracing::info!(target: "mcp", "MCP server stopped");
    }
    set_error(state, None);
    if !settings.enabled {
        return;
    }
    if let Err(error) = load_live_token(state) {
        set_error(state, Some(format!("Could not create the MCP token: {error}")));
        return;
    }
    let services = Services {
        bridge: Arc::clone(&state.bridge),
        activity: Arc::clone(&state.activity),
        gate: Arc::clone(&state.gate),
        clients: Arc::clone(&state.clients),
    };
    match server::start(settings.port, Arc::clone(&state.token), &services, state.version.clone()).await {
        Ok(handle) => {
            let discovery = config::Discovery {
                url: config::mcp_url(handle.local_addr.port()),
                port: handle.local_addr.port(),
                pid: std::process::id(),
                token_file: state.paths.token.display().to_string(),
            };
            if let Err(error) = config::write_discovery(&state.paths.discovery, &discovery) {
                tracing::warn!(target: "mcp", %error, "could not write the MCP discovery file");
            }
            *server = Some(handle);
        }
        Err(error) => {
            let message = if error.kind() == std::io::ErrorKind::AddrInUse {
                format!("Port {} is already in use. Pick another port.", settings.port)
            } else {
                format!("Could not start the MCP server: {error}")
            };
            tracing::error!(target: "mcp", %error, port = settings.port, "MCP server failed to start");
            set_error(state, Some(message));
        }
    }
}

/// Loads (or creates) the token file and publishes it as the live token, under the token lock.
fn load_live_token(state: &McpState) -> std::io::Result<String> {
    let _guard = state.token_lock.lock().unwrap_or_else(|e| e.into_inner());
    let token = config::load_or_create_token(&state.paths.token)?;
    *state.token.write().unwrap_or_else(|e| e.into_inner()) = token.clone();
    Ok(token)
}

fn set_error(state: &McpState, error: Option<String>) {
    *state.last_error.lock().unwrap_or_else(|e| e.into_inner()) = error;
}

async fn status(state: &McpState) -> McpStatus {
    let settings = config::read_settings(&state.paths.settings);
    let running_port = state.server.lock().await.as_ref().map(|s| s.local_addr.port());
    let port = running_port.unwrap_or(settings.port);
    McpStatus {
        enabled: settings.enabled,
        running: running_port.is_some(),
        port,
        url: config::mcp_url(port),
        error: state.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        ready: state.bridge.is_ready(),
        tool_count: state.bridge.catalog().len(),
        config_dir: state
            .paths
            .settings
            .parent()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        allow_write: settings.allow_write,
        allow_destructive: settings.allow_destructive,
        client_count: state.clients.count(),
    }
}

/// Tells connected clients a list changed, without blocking the caller.
fn announce(state: &Arc<McpState>, change: ListChange) {
    let clients = Arc::clone(&state.clients);
    tauri::async_runtime::spawn(async move {
        let sent = clients.notify(change).await;
        tracing::debug!(target: "mcp", ?change, sent, "MCP list change announced");
    });
}

#[tauri::command]
pub async fn mcp_get_status(state: tauri::State<'_, Arc<McpState>>) -> Result<McpStatus, String> {
    Ok(status(&state).await)
}

#[tauri::command]
pub async fn mcp_set_enabled(
    state: tauri::State<'_, Arc<McpState>>,
    enabled: bool,
    port: Option<u16>,
) -> Result<McpStatus, String> {
    let settings = update_settings(&state, |current| McpSettings {
        enabled,
        port: port.unwrap_or(current.port),
        ..current
    })?;
    tracing::info!(target: "mcp", enabled, port = settings.port, "MCP setting changed");
    apply(&state).await;
    Ok(status(&state).await)
}

/// Saves the write/delete permissions; they apply to the next `tools/list` and call.
#[tauri::command]
pub async fn mcp_set_permissions(
    state: tauri::State<'_, Arc<McpState>>,
    allow_write: bool,
    allow_destructive: bool,
) -> Result<McpStatus, String> {
    update_settings(&state, |current| McpSettings { allow_write, allow_destructive, ..current })?;
    tracing::info!(target: "mcp", allow_write, allow_destructive, "MCP permissions changed");
    // Write/delete tools appear or disappear from tools/list.
    announce(&state, ListChange::Tools);
    Ok(status(&state).await)
}

/// The user's answer to an approval prompt. False when it already timed out or was answered.
#[tauri::command]
pub fn mcp_resolve_approval(state: tauri::State<'_, Arc<McpState>>, approval_id: String, approved: bool) -> bool {
    let resolved = state.gate.resolve(&approval_id, approved);
    tracing::info!(target: "mcp", approved, resolved, "MCP approval answered");
    resolved
}

/// A running tool asks the user to allow a removal it found. Only calls still waiting for
/// their answer may ask.
#[tauri::command]
pub async fn mcp_confirm(
    state: tauri::State<'_, Arc<McpState>>,
    call_id: String,
    request: ConfirmRequest,
) -> Result<(), String> {
    let tool = request.tool.clone();
    let Some(ended) = state.bridge.ended(&call_id) else {
        return Err(format!("{tool}: the call is no longer running"));
    };
    // If the client cancels or the call times out while the prompt is open, the prompt closes
    // (dropping the gate's wait) and the tool is told no.
    // Biased, ending first: an approval that arrives together with the end is not reported as
    // approved for a call that no longer runs.
    tokio::select! {
        biased;
        () = ended => Err(format!(
            "{tool}: the call ended (cancelled or timed out) before it was approved; nothing was changed."
        )),
        answer = state.gate.confirm(request) => answer,
    }
}

#[tauri::command]
pub fn mcp_get_token(state: tauri::State<'_, Arc<McpState>>) -> Result<String, String> {
    let _guard = state.token_lock.lock().unwrap_or_else(|e| e.into_inner());
    config::load_or_create_token(&state.paths.token).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn mcp_rotate_token(state: tauri::State<'_, Arc<McpState>>) -> Result<String, String> {
    let _guard = state.token_lock.lock().unwrap_or_else(|e| e.into_inner());
    let token = config::rotate_token(&state.paths.token).map_err(|e| e.to_string())?;
    *state.token.write().unwrap_or_else(|e| e.into_inner()) = token.clone();
    tracing::info!(target: "mcp", "MCP token rotated");
    Ok(token)
}

#[tauri::command]
pub fn mcp_register_tools(
    state: tauri::State<'_, Arc<McpState>>,
    tools: Vec<Tool>,
    prompts: Option<Vec<Prompt>>,
    resource_templates: Option<Vec<ResourceTemplate>>,
) -> usize {
    let count = state.bridge.register_catalog(tools);
    state.bridge.register_extras(Extras {
        prompts: prompts.unwrap_or_default(),
        resource_templates: resource_templates.unwrap_or_default(),
    });
    tracing::debug!(target: "mcp", count, "MCP tool catalog registered");
    announce(&state, ListChange::Tools);
    count
}

/// Workspace data changed (sync event in the app): resources may have come or gone.
#[tauri::command]
pub fn mcp_notify_resources_changed(state: tauri::State<'_, Arc<McpState>>) {
    announce(&state, ListChange::Resources);
}

#[tauri::command]
pub fn mcp_tool_result(
    state: tauri::State<'_, Arc<McpState>>,
    call_id: String,
    outcome: BridgeOutcome,
) -> bool {
    state.bridge.resolve(&call_id, outcome)
}

#[tauri::command]
pub fn mcp_get_activity(state: tauri::State<'_, Arc<McpState>>, limit: Option<usize>) -> Vec<ActivityEntry> {
    state.activity.recent(limit.unwrap_or(MAX_ENTRIES))
}

#[tauri::command]
pub fn mcp_clear_activity(state: tauri::State<'_, Arc<McpState>>) {
    state.activity.clear();
}

/// Removes the discovery file on exit so the sidecar reports "not running".
pub fn on_exit(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Arc<McpState>>() {
        config::remove_discovery(&state.paths.discovery);
    }
}
