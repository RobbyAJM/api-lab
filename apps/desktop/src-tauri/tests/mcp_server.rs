//! End-to-end MCP over HTTP against the real server, with a fake "webview" dispatcher.
//! Covers: auth, Origin check, initialize → tools/list → tools/call, and webview errors.

use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use api_lab_desktop::mcp::activity::ActivityLog;
use api_lab_desktop::mcp::bridge::{Bridge, BridgeCall, BridgeOutcome, CallKind, Extras};
use api_lab_desktop::mcp::clients::{Clients, ListChange};
use api_lab_desktop::mcp::config::generate_token;
use api_lab_desktop::mcp::gate::{ApprovalRequest, ApprovalUi, Gate, Permissions};
use api_lab_desktop::mcp::server::{self, ServerHandle, Services};
use rmcp::model::Tool;
use serde_json::{json, Value};

const PROTOCOL: &str = "2025-06-18";

struct Harness {
    handle: ServerHandle,
    token: String,
    url: String,
    client: reqwest::Client,
    bridge: Arc<Bridge>,
    activity: Arc<ActivityLog>,
    gate: Arc<Gate>,
    approvals: Arc<RecordingUi>,
    clients: Arc<Clients>,
}

/// Records approval prompts so a test can answer them.
#[derive(Default)]
struct RecordingUi {
    shown: Mutex<Vec<ApprovalRequest>>,
}

impl ApprovalUi for RecordingUi {
    fn show(&self, request: &ApprovalRequest) -> Result<(), String> {
        self.shown.lock().unwrap().push(request.clone());
        Ok(())
    }
    fn close(&self, _approval_id: &str) {}
}

fn tool(name: &str, tier: &str) -> Tool {
    serde_json::from_value(json!({
        "name": name,
        "description": name,
        "inputSchema": { "type": "object" },
        "_meta": { "api-lab/tier": tier }
    }))
    .unwrap()
}

/// A fake webview: `echo` answers with its arguments, `fail` answers with an error,
/// anything else is never answered (exercises the timeout).
async fn harness() -> Harness {
    let slot: Arc<Mutex<Weak<Bridge>>> = Arc::new(Mutex::new(Weak::new()));
    let dispatch_slot = Arc::clone(&slot);
    let bridge = Arc::new(Bridge::with_timeout(
        Arc::new(move |call: &BridgeCall| {
            let weak = dispatch_slot.lock().unwrap().clone();
            let call = call.clone();
            tokio::spawn(async move {
                let Some(bridge) = weak.upgrade() else { return };
                let outcome = match (call.kind, call.tool.as_str()) {
                    (CallKind::ResourcesList, _) => BridgeOutcome::Ok {
                        value: json!({ "resources": [{ "uri": "apilab://endpoint/e1", "name": "Get user", "mimeType": "application/json" }] }),
                    },
                    (CallKind::ResourceRead, _) if call.arguments["uri"] == "apilab://endpoint/e1" => BridgeOutcome::Ok {
                        value: json!({ "contents": [{ "uri": "apilab://endpoint/e1", "mimeType": "application/json", "text": "{\"id\":\"e1\"}" }] }),
                    },
                    (CallKind::ResourceRead, _) => BridgeOutcome::Error { message: "unknown resource".into() },
                    (CallKind::PromptGet, "greet") => BridgeOutcome::Ok {
                        value: json!({ "description": "Greets", "messages": [{ "role": "user", "content": { "type": "text", "text": format!("hello {}", call.arguments["who"].as_str().unwrap_or("?")) } }] }),
                    },
                    (CallKind::PromptGet, _) => BridgeOutcome::Error { message: "unknown prompt".into() },
                    (CallKind::Cancel, _) => return,
                    (CallKind::Tool, _) => match call.tool.as_str() {
                    "echo" | "save" | "remove" => {
                        BridgeOutcome::Ok { value: json!({ "echo": call.arguments }) }
                    }
                    "fail" => BridgeOutcome::Error { message: "not signed in".into() },
                    _ => return,
                    },
                };
                bridge.resolve(&call.call_id, outcome);
            });
            Ok(())
        }),
        Duration::from_millis(300),
    ));
    *slot.lock().unwrap() = Arc::downgrade(&bridge);
    bridge.register_catalog(vec![
        tool("echo", "read"),
        tool("fail", "read"),
        tool("hang", "execute"),
        tool("save", "write"),
        tool("remove", "destructive"),
    ]);
    bridge.register_extras(Extras {
        prompts: vec![serde_json::from_value(json!({ "name": "greet", "arguments": [{ "name": "who", "required": true }] })).unwrap()],
        resource_templates: vec![serde_json::from_value(json!({ "uriTemplate": "apilab://endpoint/{id}", "name": "Endpoint" })).unwrap()],
    });
    let approvals = Arc::new(RecordingUi::default());
    let gate = Arc::new(Gate::new(Permissions::default(), Arc::clone(&approvals) as Arc<dyn ApprovalUi>));

    let token = generate_token();
    let activity = Arc::new(ActivityLog::default());
    let clients = Arc::new(Clients::default());
    let services = Services {
        bridge: Arc::clone(&bridge),
        activity: Arc::clone(&activity),
        gate: Arc::clone(&gate),
        clients: Arc::clone(&clients),
    };
    let handle = server::start(0, Arc::new(RwLock::new(token.clone())), &services, "0.0.0-test")
        .await
        .expect("server starts");
    let url = format!("http://{}/mcp", handle.local_addr);
    Harness { handle, token, url, client: reqwest::Client::new(), bridge, activity, gate, approvals, clients }
}

impl Harness {
    fn post(&self, body: &Value, session: Option<&str>) -> reqwest::RequestBuilder {
        let mut req = self
            .client
            .post(&self.url)
            .bearer_auth(&self.token)
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", PROTOCOL)
            .json(body);
        if let Some(session) = session {
            req = req.header("Mcp-Session-Id", session);
        }
        req
    }

    /// initialize + notifications/initialized; returns the session id.
    async fn initialize(&self) -> String {
        let resp = self
            .post(
                &json!({
                    "jsonrpc": "2.0", "id": 1, "method": "initialize",
                    "params": {
                        "protocolVersion": PROTOCOL,
                        "capabilities": {},
                        "clientInfo": { "name": "test", "version": "1" }
                    }
                }),
                None,
            )
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let session = resp
            .headers()
            .get("mcp-session-id")
            .expect("session id")
            .to_str()
            .unwrap()
            .to_owned();
        let body = read_message(resp).await;
        assert_eq!(body["result"]["serverInfo"]["name"], "api-lab");
        assert!(body["result"]["capabilities"]["tools"].is_object());
        assert_eq!(body["result"]["capabilities"]["tools"]["listChanged"], true);
        assert_eq!(body["result"]["capabilities"]["resources"]["listChanged"], true);
        assert!(body["result"]["capabilities"]["prompts"].is_object());

        let resp = self
            .post(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), Some(&session))
            .send()
            .await
            .unwrap();
        assert!(resp.status().is_success(), "initialized: {}", resp.status());
        session
    }

    async fn rpc(&self, session: &str, id: u64, method: &str, params: Value) -> Value {
        let resp = self
            .post(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }), Some(session))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        read_message(resp).await
    }
}

/// The JSON-RPC answer in a response that is either plain JSON or a `text/event-stream`.
async fn read_message(resp: reqwest::Response) -> Value {
    let is_sse = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("text/event-stream"));
    let body = resp.text().await.unwrap();
    if !is_sse {
        return serde_json::from_str(&body).unwrap();
    }
    body.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok())
        .find(|message| message.get("id").is_some())
        .expect("a JSON-RPC response event")
}

#[tokio::test]
async fn rejects_missing_or_wrong_token() {
    let h = harness().await;
    let no_auth = h.client.post(&h.url).json(&json!({})).send().await.unwrap();
    assert_eq!(no_auth.status(), 401);
    let wrong = h.client.post(&h.url).bearer_auth("x".repeat(64)).json(&json!({})).send().await.unwrap();
    assert_eq!(wrong.status(), 401);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn rejects_foreign_origin() {
    let h = harness().await;
    let resp = h
        .post(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": PROTOCOL, "capabilities": {},
                "clientInfo": { "name": "t", "version": "1" } } }),
            None,
        )
        .header("Origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn lists_and_calls_tools_through_the_bridge() {
    let h = harness().await;
    let session = h.initialize().await;

    let list = h.rpc(&session, 2, "tools/list", json!({})).await;
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["echo", "fail", "hang"]);

    let call = h.rpc(&session, 3, "tools/call", json!({ "name": "echo", "arguments": { "n": 7 } })).await;
    assert_eq!(call["result"]["isError"], false);
    assert_eq!(call["result"]["structuredContent"], json!({ "echo": { "n": 7 } }));

    let failed = h.rpc(&session, 4, "tools/call", json!({ "name": "fail", "arguments": {} })).await;
    assert_eq!(failed["result"]["isError"], true);
    assert_eq!(failed["result"]["content"][0]["text"], "not signed in");

    let timed_out = h.rpc(&session, 5, "tools/call", json!({ "name": "hang" })).await;
    assert_eq!(timed_out["result"]["isError"], true);
    assert!(timed_out["result"]["content"][0]["text"].as_str().unwrap().contains("did not answer"));
    assert_eq!(h.bridge.pending_count(), 0);

    // Newest first, with the client name from the handshake.
    let activity = h.activity.recent(10);
    let summary: Vec<(&str, bool)> = activity.iter().map(|e| (e.tool.as_str(), e.ok)).collect();
    assert_eq!(summary, [("hang", false), ("fail", false), ("echo", true)]);
    assert_eq!(activity[0].client.as_deref(), Some("test"));
    assert_eq!(activity[1].error.as_deref(), Some("not signed in"));

    h.handle.shutdown().await;
}

#[tokio::test]
async fn calls_before_the_webview_registers_report_not_ready() {
    let h = harness().await;
    h.bridge.clear_catalog();
    let session = h.initialize().await;
    let call = h.rpc(&session, 2, "tools/call", json!({ "name": "echo", "arguments": {} })).await;
    assert_eq!(call["result"]["isError"], true);
    assert!(call["result"]["content"][0]["text"].as_str().unwrap().contains("still starting"));
    h.handle.shutdown().await;
}

#[tokio::test]
async fn unregistered_tools_never_reach_the_webview() {
    let h = harness().await;
    let session = h.initialize().await;
    let call = h.rpc(&session, 2, "tools/call", json!({ "name": "nope", "arguments": {} })).await;
    assert_eq!(call["result"]["isError"], true);
    assert_eq!(call["result"]["content"][0]["text"], "unknown tool: nope");
    h.handle.shutdown().await;
}

#[tokio::test]
async fn token_rotation_applies_immediately() {
    let bridge = Arc::new(Bridge::new(Arc::new(|_| Ok(()))));
    let token = Arc::new(RwLock::new(generate_token()));
    let gate = Arc::new(Gate::new(Permissions::default(), Arc::new(RecordingUi::default())));
    let services = Services { bridge, activity: Arc::new(ActivityLog::default()), gate, clients: Arc::new(Clients::default()) };
    let handle = server::start(0, Arc::clone(&token), &services, "t")
        .await
        .unwrap();
    let url = format!("http://{}/mcp", handle.local_addr);
    let old = token.read().unwrap().clone();
    *token.write().unwrap() = generate_token();
    let resp = reqwest::Client::new().post(&url).bearer_auth(old).json(&json!({})).send().await.unwrap();
    assert_eq!(resp.status(), 401);
    handle.shutdown().await;
}

fn tool_names(list: &Value) -> Vec<String> {
    list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn write_and_delete_tools_follow_the_users_permissions() {
    let h = harness().await;
    let session = h.initialize().await;

    // Off by default: hidden and refused, and the webview never sees the call.
    assert_eq!(tool_names(&h.rpc(&session, 2, "tools/list", json!({})).await), ["echo", "fail", "hang"]);
    let refused = h.rpc(&session, 3, "tools/call", json!({ "name": "save", "arguments": {} })).await;
    assert_eq!(refused["result"]["isError"], true);
    assert!(refused["result"]["content"][0]["text"].as_str().unwrap().contains("turned off"));
    assert!(!h.activity.recent(1)[0].ok);

    h.gate.set_permissions(Permissions { allow_write: true, allow_destructive: true });
    assert_eq!(tool_names(&h.rpc(&session, 4, "tools/list", json!({})).await).len(), 5);
    let saved = h.rpc(&session, 5, "tools/call", json!({ "name": "save", "arguments": { "a": 1 } })).await;
    assert_eq!(saved["result"]["isError"], false);
    assert!(h.approvals.shown.lock().unwrap().is_empty(), "writes do not ask");

    // A delete waits until the user answers in the app.
    let pending = {
        let req = h.post(
            &json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call",
                     "params": { "name": "remove", "arguments": { "id": "x" } } }),
            Some(&session),
        );
        tokio::spawn(async move { read_message(req.send().await.unwrap()).await })
    };
    let prompt = loop {
        if let Some(p) = h.approvals.shown.lock().unwrap().first().cloned() {
            break p;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(prompt.tool, "remove");
    assert_eq!(prompt.arguments, json!({ "id": "x" }));
    assert_eq!(prompt.client.as_deref(), Some("test"));
    assert!(h.gate.resolve(&prompt.approval_id, false));
    let declined = pending.await.unwrap();
    assert_eq!(declined["result"]["isError"], true);
    assert!(declined["result"]["content"][0]["text"].as_str().unwrap().contains("declined"));

    let pending = {
        let req = h.post(
            &json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call",
                     "params": { "name": "remove", "arguments": { "id": "y" } } }),
            Some(&session),
        );
        tokio::spawn(async move { read_message(req.send().await.unwrap()).await })
    };
    let prompt = loop {
        if let Some(p) = h.approvals.shown.lock().unwrap().get(1).cloned() {
            break p;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert!(h.gate.resolve(&prompt.approval_id, true));
    let approved = pending.await.unwrap();
    assert_eq!(approved["result"]["isError"], false);
    assert_eq!(approved["result"]["structuredContent"], json!({ "echo": { "id": "y" } }));

    h.handle.shutdown().await;
}

#[tokio::test]
async fn resources_and_prompts_come_from_the_webview() {
    let h = harness().await;
    let session = h.initialize().await;

    let list = h.rpc(&session, 2, "resources/list", json!({})).await;
    assert_eq!(list["result"]["resources"][0]["uri"], "apilab://endpoint/e1");
    let templates = h.rpc(&session, 3, "resources/templates/list", json!({})).await;
    assert_eq!(templates["result"]["resourceTemplates"][0]["uriTemplate"], "apilab://endpoint/{id}");

    let read = h.rpc(&session, 4, "resources/read", json!({ "uri": "apilab://endpoint/e1" })).await;
    assert_eq!(read["result"]["contents"][0]["text"], "{\"id\":\"e1\"}");
    let missing = h.rpc(&session, 5, "resources/read", json!({ "uri": "apilab://endpoint/zz" })).await;
    assert_eq!(missing["error"]["message"], "unknown resource");

    let prompts = h.rpc(&session, 6, "prompts/list", json!({})).await;
    assert_eq!(prompts["result"]["prompts"][0]["name"], "greet");
    let got = h.rpc(&session, 7, "prompts/get", json!({ "name": "greet", "arguments": { "who": "Ada" } })).await;
    assert_eq!(got["result"]["messages"][0]["content"]["text"], "hello Ada");

    // A prompt name never reaches a tool of the same name, and tools/call cannot reach prompts.
    let not_a_tool = h.rpc(&session, 8, "prompts/get", json!({ "name": "echo" })).await;
    assert_eq!(not_a_tool["error"]["message"], "unknown prompt");

    let labels: Vec<String> = h.activity.recent(10).iter().map(|e| e.tool.clone()).collect();
    assert!(labels.contains(&"resource apilab://endpoint/e1".to_owned()), "{labels:?}");
    assert!(labels.contains(&"prompt greet".to_owned()), "{labels:?}");
    h.handle.shutdown().await;
}

#[tokio::test]
async fn connected_clients_hear_about_list_changes() {
    let h = harness().await;
    let session = h.initialize().await;
    // Give the server a moment to register the initialized client.
    for _ in 0..50 {
        if h.clients.count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(h.clients.count(), 1);

    // The standalone SSE stream carries server notifications.
    let mut stream = h
        .client
        .get(&h.url)
        .bearer_auth(&h.token)
        .header("Accept", "text/event-stream")
        .header("MCP-Protocol-Version", PROTOCOL)
        .header("Mcp-Session-Id", &session)
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), 200);

    assert_eq!(h.clients.notify(ListChange::Tools).await, 1);
    assert_eq!(h.clients.notify(ListChange::Resources).await, 1);
    let mut seen = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !(seen.contains("notifications/tools/list_changed") && seen.contains("notifications/resources/list_changed")) {
        let chunk = tokio::time::timeout_at(deadline, stream.chunk()).await.expect("notifications arrive").unwrap();
        let Some(chunk) = chunk else { break };
        seen.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(seen.contains("notifications/tools/list_changed"), "{seen}");
    assert!(seen.contains("notifications/resources/list_changed"), "{seen}");
    h.handle.shutdown().await;
}
