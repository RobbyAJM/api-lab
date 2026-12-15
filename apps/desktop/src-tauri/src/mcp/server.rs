//! The MCP server: `rmcp` Streamable HTTP on `127.0.0.1`, behind a bearer-token check.
//!
//! `tools/list` serves the catalog the webview registered; `tools/call` goes through the
//! [`Bridge`] to the webview. Nothing here knows about Tauri.

use std::net::SocketAddr;
use std::sync::{Arc, RwLock};

use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    InitializeResult, ListToolsResult, PaginatedRequestParams, ServerCapabilities,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::ErrorData;
use tokio_util::sync::CancellationToken;

use super::activity::{ActivityEntry, ActivityLog};
use super::bridge::{tool_timeout, Bridge, BridgeOutcome};
use super::config::MCP_PATH;
use super::gate::Gate;

const INSTRUCTIONS: &str = "API Lab desktop workbench. Tools act as the user signed in to the \
running API Lab app, in their active workspace and environment unless told otherwise.";

/// Bearer token shared with the auth middleware; replacing it takes effect immediately.
pub type SharedToken = Arc<RwLock<String>>;

#[derive(Clone)]
pub struct ApiLabMcp {
    bridge: Arc<Bridge>,
    activity: Arc<ActivityLog>,
    gate: Arc<Gate>,
    version: String,
}

impl ApiLabMcp {
    #[must_use]
    pub fn new(
        bridge: Arc<Bridge>,
        activity: Arc<ActivityLog>,
        gate: Arc<Gate>,
        version: impl Into<String>,
    ) -> Self {
        Self {
            bridge,
            activity,
            gate,
            version: version.into(),
        }
    }
}

/// Maps a bridge answer to an MCP tool result. Tool failures are results with
/// `isError: true` (the model can read and react), not JSON-RPC errors.
#[must_use]
pub fn tool_result(outcome: Result<BridgeOutcome, String>) -> CallToolResult {
    match outcome {
        Ok(BridgeOutcome::Ok { value }) => match value {
            serde_json::Value::String(text) => CallToolResult::success(vec![ContentBlock::text(text)]),
            // structuredContent must be an object; wrap anything else.
            serde_json::Value::Object(_) => CallToolResult::structured(value),
            other => CallToolResult::structured(serde_json::json!({ "result": other })),
        },
        Ok(BridgeOutcome::Error { message }) | Err(message) => {
            CallToolResult::error(vec![ContentBlock::text(message)])
        }
    }
}

impl ServerHandler for ApiLabMcp {
    fn get_info(&self) -> InitializeResult {
        InitializeResult::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("api-lab", self.version.clone()))
            .with_instructions(INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(self.gate.visible(self.bridge.catalog())))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let arguments = request
            .arguments
            .map(serde_json::Value::Object)
            .unwrap_or_else(|| serde_json::json!({}));
        let client = context.peer.peer_info().map(|info| info.client_info.name.clone());
        let started = std::time::Instant::now();
        // The gate checks the tier the app registered (and asks the user for deletes) before
        // the webview sees the call. A client cancellation stops either wait; dropping the
        // gate's wait closes its prompt, and the bridge drops the pending call.
        let tool = self.bridge.tool(&request.name);
        let run = async {
            if let Err(message) = self
                .gate
                .admit(tool.as_ref(), &request.name, &arguments, client.as_deref())
                .await
            {
                return Ok(BridgeOutcome::Error { message });
            }
            let timeout = tool.as_ref().and_then(tool_timeout);
            self.bridge
                .call_with(&request.name, arguments.clone(), client.clone(), timeout)
                .await
                .map_err(|e| e.to_string())
        };
        let outcome = tokio::select! {
            result = run => result,
            () = context.ct.cancelled() => Err("cancelled by the client".to_owned()),
        };
        let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let error = match &outcome {
            Ok(BridgeOutcome::Ok { .. }) => None,
            Ok(BridgeOutcome::Error { message }) | Err(message) => Some(message.as_str()),
        };
        tracing::info!(
            target: "mcp",
            tool = %request.name,
            client = client.as_deref().unwrap_or("unknown"),
            ok = error.is_none(),
            elapsed_ms,
            "MCP tool call"
        );
        self.activity
            .record(ActivityEntry::new(client, &request.name, error, elapsed_ms));
        Ok(tool_result(outcome).into())
    }
}

/// A running server. Dropping it does not stop the server; call [`ServerHandle::shutdown`].
pub struct ServerHandle {
    pub local_addr: SocketAddr,
    cancel: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

impl ServerHandle {
    pub async fn shutdown(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }
}

/// Binds `127.0.0.1:<port>` (0 = any free port, for tests) and serves MCP at [`MCP_PATH`].
pub async fn start(
    port: u16,
    token: SharedToken,
    bridge: Arc<Bridge>,
    activity: Arc<ActivityLog>,
    gate: Arc<Gate>,
    version: impl Into<String>,
) -> std::io::Result<ServerHandle> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let local_addr = listener.local_addr()?;
    let cancel = CancellationToken::new();

    // Session mode answers POSTs as SSE; clients and the sidecar accept both.
    let config = StreamableHttpServerConfig::default()
        .with_allowed_origins([
            format!("http://127.0.0.1:{}", local_addr.port()),
            format!("http://localhost:{}", local_addr.port()),
        ])
        .enforce_origin_validation()
        .with_cancellation_token(cancel.child_token());
    let handler = ApiLabMcp::new(bridge, activity, gate, version);
    let service = StreamableHttpService::new(
        move || Ok(handler.clone()),
        Arc::new(LocalSessionManager::default()),
        config,
    );

    let router = axum::Router::new()
        .nest_service(MCP_PATH, service)
        .layer(axum::middleware::from_fn_with_state(token, require_bearer));

    let shutdown = cancel.clone();
    let task = tokio::spawn(async move {
        let result = axum::serve(listener, router)
            .with_graceful_shutdown(shutdown.cancelled_owned())
            .await;
        if let Err(error) = result {
            tracing::error!(target: "mcp", %error, "MCP server stopped with an error");
        }
    });
    tracing::info!(target: "mcp", addr = %local_addr, "MCP server listening");
    Ok(ServerHandle {
        local_addr,
        cancel,
        task,
    })
}

async fn require_bearer(State(token): State<SharedToken>, request: Request, next: Next) -> Response {
    let presented = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let authorized = {
        let expected = token.read().unwrap_or_else(|e| e.into_inner());
        super::config::bearer_matches(presented, &expected)
    };
    if !authorized {
        tracing::warn!(target: "mcp", "rejected MCP request without a valid token");
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
            "Missing or invalid API Lab MCP token. Copy it from Settings > MCP.",
        )
            .into_response();
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_values_become_structured_content() {
        let result = tool_result(Ok(BridgeOutcome::Ok { value: serde_json::json!({ "a": 1 }) }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(result.structured_content, Some(serde_json::json!({ "a": 1 })));
    }

    #[test]
    fn non_object_values_are_wrapped() {
        let result = tool_result(Ok(BridgeOutcome::Ok { value: serde_json::json!([1, 2]) }));
        assert_eq!(result.structured_content, Some(serde_json::json!({ "result": [1, 2] })));
    }

    #[test]
    fn strings_are_plain_text() {
        let result = tool_result(Ok(BridgeOutcome::Ok { value: serde_json::json!("pong") }));
        assert_eq!(result.structured_content, None);
        assert_eq!(result.content.len(), 1);
    }

    #[test]
    fn errors_are_tool_errors() {
        let from_tool = tool_result(Ok(BridgeOutcome::Error { message: "nope".into() }));
        assert_eq!(from_tool.is_error, Some(true));
        let from_bridge = tool_result(Err("timeout".into()));
        assert_eq!(from_bridge.is_error, Some(true));
    }
}
