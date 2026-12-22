//! Integration tests for `POST /workspaces/{workspace_id}/import`.
use std::sync::Arc;

use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use http_body_util::BodyExt;
use rust_core::dto::{AuthResponse, WsSyncEvent};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;
use tower::ServiceExt;
use uuid::Uuid;

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct App {
    router: axum::Router,
    pool: sqlx::PgPool,
    events: broadcast::Receiver<WsSyncEvent>,
}

async fn setup(encryption_key: &str) -> App {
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
        .expect("failed to run migrations");

    let (tx_ws, events) = broadcast::channel(100);
    let (tx_presence, _) = broadcast::channel(100);
    let (tx_session_revoked, _) = broadcast::channel(100);
    let state = Arc::new(AppState {
        pool: pool.clone(),
        encryption_key: encryption_key.into(),
        two_factor_config: rust_core::dto::ServerTwoFactorConfig {
            enabled: false,
            required: false,
        },
        totp_clock_override: None,
        tx_ws,
        tx_presence,
        tx_session_revoked,
        presence: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });
    App {
        router: create_router(state),
        pool,
        events,
    }
}

impl App {
    async fn call(&self, method: &str, uri: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/v1{uri}"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
            .unwrap();
        let res = self.router.clone().oneshot(request).await.unwrap();
        let status = res.status();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn register(&self, prefix: &str) -> (String, Uuid) {
        let (status, body) = self
            .call(
                "POST",
                "/auth/register",
                "",
                Some(json!({
                    "email": format!("{prefix}_{}@example.com", Uuid::new_v4()),
                    "name": prefix,
                    "password": "Password123!"
                })),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let auth: AuthResponse = serde_json::from_value(body).unwrap();
        (auth.token, auth.workspace.unwrap().id)
    }

    async fn import(&self, token: &str, workspace: Uuid, body: Value) -> (StatusCode, Value) {
        self.call("POST", &format!("/workspaces/{workspace}/import"), token, Some(body))
            .await
    }

    async fn get(&self, uri: String, token: &str) -> Value {
        let (status, body) = self.call("GET", &uri, token, None).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        body
    }
}

fn names(list: &Value) -> Vec<&str> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|v| v["name"].as_str().unwrap())
        .collect()
}

fn endpoint(name: &str, folder: Option<u32>, sort_order: usize) -> Value {
    json!({
        "name": name, "folder": folder, "protocol": "http", "sort_order": sort_order,
        "config": { "method": "GET", "url": "https://example.test" }
    })
}

#[tokio::test]
async fn test_import_creates_everything_in_order() {
    let mut app = setup(KEY).await;
    let (token, ws) = app.register("import").await;
    let body = json!({
        "collections": [{
            "name": "Shop",
            "settings": { "description": "d" },
            "folders": [
                { "key": 4, "parent": 9, "name": "A child", "sort_order": 0, "settings": { "auth": { "auth_type": "none" } } },
                { "key": 9, "parent": null, "name": "Z first", "sort_order": 0, "grpc_url": " localhost:50051 " },
                { "key": 1, "parent": null, "name": "A second", "sort_order": 1 }
            ],
            "endpoints": [
                { "name": "z", "folder": 4, "protocol": "grpc", "sort_order": 0, "config": { "service": "S" },
                  "example": { "status_code": 0, "headers": { "a": "b" }, "body": "é", "response_time_ms": 7 } },
                { "name": "a", "folder": 4, "protocol": "fix", "sort_order": 1, "config": { "host": "h" } },
                endpoint("root", null_folder(), 2)
            ]
        }],
        "environments": [{
            "name": "staging",
            "variables": [
                { "key": "HOST", "value": "x.test", "is_sensitive": false },
                { "key": "TOKEN", "value": "", "local_value": "s3cret", "is_sensitive": true }
            ]
        }]
    });
    let (status, res) = app.import(&token, ws, body.clone()).await;
    assert_eq!(status, StatusCode::OK, "{res}");
    assert_eq!(
        res["counts"],
        json!({ "collections": 1, "folders": 3, "endpoints": 3, "examples": 1, "environments": 1, "variables": 2 })
    );
    let collection = res["collections"][0]["id"].as_str().unwrap().to_owned();

    let folders = app.get(format!("/collections/{collection}/folders"), &token).await;
    let by_name = |name: &str| {
        folders
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["name"] == name)
            .unwrap()
            .clone()
    };
    assert_eq!(by_name("A child")["parent_folder_id"], by_name("Z first")["id"]);
    assert_eq!(by_name("A child")["settings"], json!({ "auth": { "auth_type": "none" } }));
    assert_eq!(by_name("Z first")["grpc_url"], "localhost:50051");
    assert_eq!(by_name("A second")["sort_order"], 1);

    let endpoints = app.get(format!("/collections/{collection}/endpoints"), &token).await;
    assert_eq!(names(&endpoints), ["z", "a", "root"]);
    let ids: Vec<&Value> = endpoints.as_array().unwrap().iter().map(|e| &e["id"]).collect();
    let sent: Vec<&Value> = res["collections"][0]["endpoint_ids"].as_array().unwrap().iter().collect();
    assert_eq!(ids, sent);
    assert_eq!(endpoints[1]["protocol"], "fix");
    assert_eq!(endpoints[2]["folder_id"], Value::Null);
    let saved = app
        .get(format!("/endpoints/{}/saved-response", ids[0].as_str().unwrap()), &token)
        .await;
    assert_eq!(saved["response_body"], "é");
    assert_eq!(saved["response_size_bytes"], 2);

    // One event for the collection and one for the environment.
    let mut events = Vec::new();
    while let Ok(event) = app.events.try_recv() {
        if event.workspace_id == ws {
            events.push(event.entity);
        }
    }
    assert_eq!(events, ["collection", "environment"]);

    // A second import keeps the first.
    let (_, again) = app.import(&token, ws, body).await;
    assert_eq!(again["collections"][0]["name"], "Shop (2)");
    assert_eq!(again["environments"][0]["name"], "staging (2)");
}

fn null_folder() -> Option<u32> {
    None
}

#[tokio::test]
async fn test_import_encrypts_secrets_and_keeps_local_values_private() {
    let app = setup(KEY).await;
    let (token, ws) = app.register("import_secret").await;
    let (other, other_ws) = app.register("import_member").await;
    let other_id: Uuid = sqlx::query_scalar("SELECT user_id FROM workspace_members WHERE workspace_id = $1")
        .bind(other_ws)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'developer')")
        .bind(ws)
        .bind(other_id)
        .execute(&app.pool)
        .await
        .unwrap();

    let (status, res) = app
        .import(
            &token,
            ws,
            json!({ "environments": [{ "name": "E", "variables": [
                { "key": "MINE", "value": "", "local_value": "only-me", "is_sensitive": true },
                { "key": "SHARED", "value": "for-all", "is_sensitive": true }
            ] }] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{res}");
    let env = Uuid::parse_str(res["environments"][0]["id"].as_str().unwrap()).unwrap();
    let stored: Vec<String> = sqlx::query_scalar(
        "SELECT value_encrypted FROM environment_variables WHERE environment_id = $1
         UNION ALL
         SELECT lv.value_encrypted FROM environment_variable_local_values lv
         JOIN environment_variables ev ON ev.id = lv.variable_id WHERE ev.environment_id = $1",
    )
    .bind(env)
    .fetch_all(&app.pool)
    .await
    .unwrap();
    assert_eq!(stored.len(), 3);
    assert!(stored.iter().all(|v| !v.contains("only-me") && !v.contains("for-all")));

    let mine = app.get(format!("/environments/{env}/variables"), &token).await;
    assert_eq!((&mine[0]["value"], &mine[0]["local_value"]), (&json!(""), &json!("only-me")));
    let theirs = app.get(format!("/environments/{env}/variables"), &other).await;
    assert_eq!(theirs[0]["local_value"], Value::Null);
    assert!(!theirs.to_string().contains("only-me"));
    assert_eq!(theirs[1]["value"], "for-all");
}

#[tokio::test]
async fn test_import_leaves_nothing_behind_when_it_fails() {
    // With a broken key, the last step (encrypting the variable) fails.
    let app = setup("not a key").await;
    let (token, ws) = app.register("import_rollback").await;
    let (status, _) = app
        .import(
            &token,
            ws,
            json!({
                "collections": [{ "name": "Half", "endpoints": [endpoint("a", None, 0)] }],
                "environments": [{ "name": "E", "variables": [{ "key": "K", "value": "v", "is_sensitive": true }] }]
            }),
        )
        .await;
    assert!(!status.is_success());
    assert_eq!(app.get(format!("/workspaces/{ws}/collections"), &token).await, json!([]));
    assert_eq!(app.get(format!("/workspaces/{ws}/environments"), &token).await, json!([]));
}

#[tokio::test]
async fn test_import_refuses_outsiders_and_invalid_input() {
    let app = setup(KEY).await;
    let (token, ws) = app.register("import_owner").await;
    let (outsider, _) = app.register("import_outsider").await;
    let valid = json!({ "collections": [{ "name": "C" }] });
    assert_eq!(app.import(&outsider, ws, valid.clone()).await.0, StatusCode::FORBIDDEN);
    assert_eq!(app.import("no-token", ws, valid).await.0, StatusCode::UNAUTHORIZED);

    let (status, body) = app
        .import(
            &token,
            ws,
            json!({ "collections": [{ "name": "C", "folders": [
                { "key": 1, "parent": 2, "name": "A" }, { "key": 2, "parent": 1, "name": "B" }
            ] }] }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("folder \"A\" in collection \"C\""), "{body}");

    let many: Vec<Value> = (0..5001).map(|i| endpoint("r", None, i)).collect();
    let (status, body) = app
        .import(&token, ws, json!({ "collections": [{ "name": "C", "endpoints": many }] }))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("5000 requests"), "{body}");
    assert_eq!(app.get(format!("/workspaces/{ws}/collections"), &token).await, json!([]));
}

#[tokio::test]
async fn test_import_accepts_large_bodies_up_to_its_limit() {
    let app = setup(KEY).await;
    let (token, ws) = app.register("import_large").await;
    // 5,000 requests in about 5 MB: above axum's default of 2 MB.
    let config = json!({ "method": "POST", "url": "https://example.test", "body": "x".repeat(900) });
    let endpoints: Vec<Value> = (0..5000)
        .map(|i| json!({ "name": format!("r{i}"), "protocol": "http", "sort_order": i, "config": config }))
        .collect();
    let started = std::time::Instant::now();
    let (status, res) = app
        .import(&token, ws, json!({ "collections": [{ "name": "Big", "endpoints": endpoints }] }))
        .await;
    println!("5,000 requests imported in {:?}", started.elapsed());
    assert_eq!(status, StatusCode::OK, "{res}");
    assert_eq!(res["counts"]["endpoints"], 5000);
    let id = res["collections"][0]["id"].as_str().unwrap();
    let listed = app.get(format!("/collections/{id}/endpoints"), &token).await;
    assert_eq!(listed[4999]["name"], "r4999");
    let (status, _) = app.call("DELETE", &format!("/collections/{id}"), &token, None).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = app
        .import(&token, ws, json!({ "collections": [{ "name": "x".repeat(33 * 1024 * 1024) }] }))
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}
