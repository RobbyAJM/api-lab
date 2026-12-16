//! End-to-end tests of the collaborative workflow WebSocket channel against a real server
//! and the test Postgres database (same setup as `api_tests.rs`).

use std::sync::Arc;
use std::time::Duration;

use api_lab_server::collab::CollabHub;
use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use futures::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use rust_core::collab::{apply_ops, normalize_definition, CollabServerMessage};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpStream;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use tower::ServiceExt;
use uuid::Uuid;

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct TestServer {
    app: axum::Router,
    base_ws: String,
    state: Arc<AppState>,
}

async fn start_server() -> TestServer {
    dotenvy::dotenv().ok();
    let db_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://root:root@localhost:5432/api_lab?sslmode=disable".into());
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .connect(&db_url)
        .await
        .expect("failed to connect to test postgres");
    sqlx::migrate!("../../migrations")
        .run(&pool)
        .await
        .expect("migrations");

    let (tx_ws, _) = broadcast::channel(100);
    let (tx_presence, _) = broadcast::channel(100);
    let (tx_session_revoked, _) = broadcast::channel(100);
    let state = Arc::new(AppState {
        pool,
        encryption_key: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
        two_factor_config: rust_core::dto::ServerTwoFactorConfig {
            enabled: false,
            required: false,
        },
        totp_clock_override: None,
        tx_ws,
        tx_presence,
        tx_session_revoked,
        presence: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        collab: Arc::new(CollabHub::new()),
    });
    let app = create_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let serve_app = app.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app).await;
    });
    TestServer { app, base_ws: format!("ws://{addr}/api/v1"), state }
}

async fn call(app: &axum::Router, method: &str, uri: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(t) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).expect("request"))
        .await
        .expect("response");
    let status = res.status();
    let bytes = res.into_body().collect().await.expect("body").to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Registers a user with its own workspace. Returns (token, workspace_id).
async fn register(app: &axum::Router, name: &str) -> (String, String) {
    let (status, body) = call(
        app,
        "POST",
        "/api/v1/auth/register",
        None,
        json!({
            "email": format!("collab_{}@example.com", Uuid::new_v4()),
            "name": name,
            "password": "Password123!",
            "workspace_name": format!("{name} workspace"),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    (
        body["token"].as_str().expect("token").to_string(),
        body["workspace"]["id"].as_str().expect("workspace").to_string(),
    )
}

/// Invites and registers a second user into `workspace_id`. Returns their token.
async fn invite_member(app: &axum::Router, admin_token: &str, workspace_id: &str, name: &str) -> String {
    let email = format!("collab_{}@example.com", Uuid::new_v4());
    let (status, invite) = call(
        app,
        "POST",
        &format!("/api/v1/workspaces/{workspace_id}/invitations"),
        Some(admin_token),
        json!({ "role": "developer", "expires_in_days": 7 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{invite}");
    let (status, body) = call(
        app,
        "POST",
        "/api/v1/invitations/accept",
        None,
        json!({
            "email": email,
            "name": name,
            "password": "Password123!",
            "invitation_token": invite["token"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["token"].as_str().expect("token").to_string()
}

async fn create_workflow(app: &axum::Router, token: &str, workspace_id: &str) -> (String, i64) {
    let (status, body) = call(
        app,
        "POST",
        &format!("/api/v1/workspaces/{workspace_id}/workflows"),
        Some(token),
        json!({
            "name": "Collab flow",
            "definition": {
                "schema_version": 1,
                "nodes": [
                    {"id": "start", "type": "start", "position": {"x": 0, "y": 0}, "data": {"label": "Start"}},
                    {"id": "login", "type": "delay", "position": {"x": 240, "y": 0}, "data": {"label": "Login"}}
                ],
                "edges": [{"id": "e1", "source": "start", "target": "login"}],
                "variables": [],
                "settings": {}
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    (
        body["id"].as_str().expect("id").to_string(),
        body["version"].as_i64().expect("version"),
    )
}

async fn connect(server: &TestServer, workflow_id: &str, token: &str) -> Ws {
    let url = format!("{}/workflows/{workflow_id}/collab?token={token}", server.base_ws);
    connect_async(url).await.expect("ws connect").0
}

/// Next protocol message, skipping transport frames.
async fn next_msg(ws: &mut Ws) -> CollabServerMessage {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("timed out waiting for message")
            .expect("stream ended")
            .expect("ws error");
        if let Message::Text(text) = frame {
            return serde_json::from_str(text.as_str()).expect("server message");
        }
    }
}

async fn next_matching<F: Fn(&CollabServerMessage) -> bool>(ws: &mut Ws, pred: F) -> CollabServerMessage {
    loop {
        let msg = next_msg(ws).await;
        if pred(&msg) {
            return msg;
        }
    }
}

async fn send(ws: &mut Ws, value: Value) {
    ws.send(Message::Text(value.to_string().into())).await.expect("send");
}

fn welcome_parts(msg: CollabServerMessage) -> (Uuid, u64, i32, Value, usize) {
    match msg {
        CollabServerMessage::Welcome { session_id, seq, version, definition, participants, .. } => {
            (session_id, seq, version, definition, participants.len())
        }
        other => panic!("expected welcome, got {other:?}"),
    }
}

#[tokio::test]
async fn rejects_missing_invalid_and_foreign_tokens() {
    let server = start_server().await;
    let (token, ws_id) = register(&server.app, "Owner").await;
    let (workflow_id, _) = create_workflow(&server.app, &token, &ws_id).await;
    let (outsider, _) = register(&server.app, "Outsider").await;

    let bad = format!("{}/workflows/{workflow_id}/collab?token=nope", server.base_ws);
    let err = connect_async(bad).await.expect_err("invalid token must be rejected");
    assert!(err.to_string().contains("401"), "{err}");

    let foreign = format!("{}/workflows/{workflow_id}/collab?token={outsider}", server.base_ws);
    let err = connect_async(foreign).await.expect_err("non-member must be rejected");
    assert!(err.to_string().contains("403"), "{err}");

    let missing = format!("{}/workflows/{}/collab?token={token}", server.base_ws, Uuid::new_v4());
    let err = connect_async(missing).await.expect_err("unknown workflow must be rejected");
    assert!(err.to_string().contains("404"), "{err}");
}

#[tokio::test]
async fn two_clients_share_presence_ops_cursors_and_resync() {
    let server = start_server().await;
    let (alice_token, ws_id) = register(&server.app, "Alice").await;
    let bob_token = invite_member(&server.app, &alice_token, &ws_id, "Bob").await;
    let (workflow_id, version) = create_workflow(&server.app, &alice_token, &ws_id).await;

    // Join: each client gets a welcome with the persisted state; Alice sees Bob join.
    let mut alice = connect(&server, &workflow_id, &alice_token).await;
    let (alice_session, seq, v, initial, count) = welcome_parts(next_msg(&mut alice).await);
    assert_eq!((seq, v as i64, count), (0, version, 1));
    let mut bob = connect(&server, &workflow_id, &bob_token).await;
    let (bob_session, _, _, _, count) = welcome_parts(next_msg(&mut bob).await);
    assert_eq!(count, 2);
    let joined = next_matching(&mut alice, |m| matches!(m, CollabServerMessage::ParticipantJoined { .. })).await;
    assert!(matches!(joined, CollabServerMessage::ParticipantJoined { participant } if participant.name == "Bob"));

    // Concurrent edits: both clients send, the server orders them; both replicas converge.
    send(&mut alice, json!({"type": "ops", "batch_id": "a1", "ops": [
        {"op": "node_set", "id": "login", "path": ["position"], "value": {"x": 500, "y": 80}},
        {"op": "node_set", "id": "login", "path": ["data", "label"], "value": "Alice label"}
    ]})).await;
    send(&mut bob, json!({"type": "ops", "batch_id": "b1", "ops": [
        {"op": "node_set", "id": "login", "path": ["data", "label"], "value": "Bob label"},
        {"op": "node_put", "node": {"id": "n3", "type": "delay", "position": {"x": 0, "y": 200}, "data": {"label": "Wait"}}},
        {"op": "edge_put", "edge": {"id": "e2", "source": "login", "target": "n3"}}
    ]})).await;

    let mut replicas = Vec::new();
    for ws in [&mut alice, &mut bob] {
        let mut replica = initial.clone();
        let mut seqs = Vec::new();
        while seqs.len() < 2 {
            if let CollabServerMessage::Ops { seq, ops, .. } = next_msg(ws).await {
                seqs.push(seq);
                apply_ops(&mut replica, &ops);
            }
        }
        assert_eq!(seqs, vec![1, 2], "ops must arrive in server order");
        normalize_definition(&mut replica);
        replicas.push(replica);
    }
    assert_eq!(replicas[0], replicas[1]);
    let room = server
        .state
        .collab
        .room(Uuid::parse_str(&workflow_id).expect("uuid"))
        .expect("room");
    assert_eq!(replicas[0], room.definition());
    assert_eq!(replicas[0]["nodes"][1]["position"], json!({"x": 500, "y": 80}));

    // Cursor (flow coordinates) and activity reach the other participant only.
    send(&mut bob, json!({"type": "cursor", "position": {"x": 12.5, "y": -40}})).await;
    send(&mut bob, json!({"type": "activity", "activity": {"kind": "moving", "node_id": "login"}})).await;
    let cursor = next_matching(&mut alice, |m| matches!(m, CollabServerMessage::Cursor { .. })).await;
    assert!(matches!(cursor, CollabServerMessage::Cursor { session_id, position: Some(p), .. } if session_id == bob_session && p.x == 12.5));
    let updated = next_matching(&mut alice, |m| matches!(m, CollabServerMessage::ParticipantUpdated { .. })).await;
    assert!(matches!(updated, CollabServerMessage::ParticipantUpdated { participant } if participant.activity.is_some()));

    // Invalid batch is rejected without consuming a seq.
    send(&mut alice, json!({"type": "ops", "batch_id": "bad", "ops": [{"op": "root_set", "key": "nodes", "value": []}]})).await;
    let rejected = next_matching(&mut alice, |m| matches!(m, CollabServerMessage::Rejected { .. })).await;
    assert!(matches!(rejected, CollabServerMessage::Rejected { batch_id, .. } if batch_id == "bad"));

    // Bob disconnects: Alice sees him leave. Reconnecting resyncs the full live state.
    bob.close(None).await.expect("close");
    let left = next_matching(&mut alice, |m| matches!(m, CollabServerMessage::ParticipantLeft { .. })).await;
    assert!(matches!(left, CollabServerMessage::ParticipantLeft { session_id, .. } if session_id == bob_session));
    let mut bob = connect(&server, &workflow_id, &bob_token).await;
    let (bob_session2, seq, _, definition, count) = welcome_parts(next_msg(&mut bob).await);
    assert_ne!(bob_session2, bob_session);
    assert_eq!(seq, 2);
    assert_eq!(count, 2);
    let mut expected = definition.clone();
    normalize_definition(&mut expected);
    assert_eq!(expected, replicas[0]);

    // Explicit resync request returns a snapshot.
    send(&mut bob, json!({"type": "resync"})).await;
    let snap = next_matching(&mut bob, |m| matches!(m, CollabServerMessage::Snapshot { .. })).await;
    assert!(matches!(snap, CollabServerMessage::Snapshot { seq: 2, .. }));

    // Saving through the REST path tells every participant the new version.
    let (status, saved) = call(
        &server.app,
        "PATCH",
        &format!("/api/v1/workflows/{workflow_id}"),
        Some(&alice_token),
        json!({"definition": replicas[0], "version": version}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let saved_version = saved["version"].as_i64().expect("version");
    for ws in [&mut alice, &mut bob] {
        let msg = next_matching(ws, |m| matches!(m, CollabServerMessage::Saved { .. })).await;
        assert!(matches!(msg, CollabServerMessage::Saved { version, .. } if version as i64 == saved_version));
    }
    let _ = alice_session;
}

#[tokio::test]
async fn last_leave_persists_multi_user_edits_through_save_path() {
    let server = start_server().await;
    let (alice_token, ws_id) = register(&server.app, "Alice").await;
    let bob_token = invite_member(&server.app, &alice_token, &ws_id, "Bob").await;
    let (workflow_id, version) = create_workflow(&server.app, &alice_token, &ws_id).await;

    let mut alice = connect(&server, &workflow_id, &alice_token).await;
    next_msg(&mut alice).await;
    let mut bob = connect(&server, &workflow_id, &bob_token).await;
    next_msg(&mut bob).await;
    send(&mut alice, json!({"type": "ops", "batch_id": "a", "ops": [{"op": "settings_set", "key": "animate_edges", "value": false}]})).await;
    send(&mut bob, json!({"type": "ops", "batch_id": "b", "ops": [{"op": "node_set", "id": "login", "path": ["data", "label"], "value": "Persisted"}]})).await;
    for ws in [&mut alice, &mut bob] {
        let mut n = 0;
        while n < 2 {
            if matches!(next_msg(ws).await, CollabServerMessage::Ops { .. }) {
                n += 1;
            }
        }
    }
    alice.close(None).await.expect("close");
    bob.close(None).await.expect("close");

    let mut persisted = None;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let (_, body) = call(&server.app, "GET", &format!("/api/v1/workflows/{workflow_id}"), Some(&alice_token), Value::Null).await;
        if body["version"].as_i64() == Some(version + 1) {
            persisted = Some(body);
            break;
        }
    }
    let body = persisted.expect("room state should be persisted after the last participant left");
    assert_eq!(body["definition"]["nodes"][1]["data"]["label"], json!("Persisted"));
    assert_eq!(body["definition"]["settings"]["animate_edges"], json!(false));
    assert_eq!(server.state.collab.room_count(), 0);
}

#[tokio::test]
async fn guarded_rest_save_is_refused_over_acknowledged_room_edits() {
    let server = start_server().await;
    let (token, ws_id) = register(&server.app, "Alice").await;
    let (workflow_id, version) = create_workflow(&server.app, &token, &ws_id).await;
    let mut alice = connect(&server, &workflow_id, &token).await;
    next_msg(&mut alice).await;

    // An edit the room acknowledged; nothing pending on the client, nothing saved yet.
    send(&mut alice, json!({"type": "ops", "batch_id": "a1", "ops": [{"op": "node_set", "id": "login", "path": ["data", "label"], "value": "Kept"}]})).await;
    next_matching(&mut alice, |m| matches!(m, CollabServerMessage::Ops { .. })).await;

    // An automated writer based on the persisted version must not replace it.
    let replacement = json!({
        "schema_version": 1,
        "nodes": [{"id": "start", "type": "start", "position": {"x": 0, "y": 0}, "data": {"label": "Start"}}],
        "edges": [], "variables": [], "settings": {}
    });
    let uri = format!("/api/v1/workflows/{workflow_id}");
    let (status, body) = call(
        &server.app,
        "PATCH",
        &uri,
        Some(&token),
        json!({"version": version, "definition": replacement, "collab_guard": true}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body.to_string().contains("unsaved collaborative edits"), "{body}");
    let (_, saved) = call(&server.app, "GET", &uri, Some(&token), Value::Null).await;
    assert_eq!(saved["version"].as_i64(), Some(version));
    assert_eq!(saved["definition"]["nodes"].as_array().map(Vec::len), Some(2));
    assert_eq!(server.state.collab.room(workflow_id.parse().expect("uuid")).expect("room").definition()["nodes"][1]["data"]["label"], json!("Kept"));

    // Once the editor saved the room state, the guarded write goes through and the room follows.
    let room_def = server.state.collab.room(workflow_id.parse().expect("uuid")).expect("room").definition();
    let (status, body) = call(&server.app, "PATCH", &uri, Some(&token), json!({"version": version, "definition": room_def})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let saved_version = body["version"].as_i64().expect("version");
    next_matching(&mut alice, |m| matches!(m, CollabServerMessage::Saved { .. })).await;
    let (status, body) = call(
        &server.app,
        "PATCH",
        &uri,
        Some(&token),
        json!({"version": saved_version, "definition": replacement, "collab_guard": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let msg = next_matching(&mut alice, |m| matches!(m, CollabServerMessage::Snapshot { .. })).await;
    assert!(
        matches!(&msg, CollabServerMessage::Snapshot { reason, version, .. } if reason == "saved" && i64::from(*version) == saved_version + 1),
        "{msg:?}"
    );
}
