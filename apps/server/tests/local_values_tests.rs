//! Integration tests for per-user environment variable local values.
use std::sync::Arc;

use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use http_body_util::BodyExt;
use rust_core::dto::{AuthResponse, VariableResponse};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;
use tower::ServiceExt;
use uuid::Uuid;

async fn setup() -> (axum::Router, sqlx::PgPool) {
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

    let (tx_ws, _) = broadcast::channel(100);
    let (tx_presence, _) = broadcast::channel(100);
    let (tx_session_revoked, _) = broadcast::channel(100);
    let state = Arc::new(AppState {
        pool: pool.clone(),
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
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });
    (create_router(state), pool)
}

async fn call(app: &axum::Router, method: &str, uri: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"));
    let body = match body {
        Some(b) => {
            req = req.header(header::CONTENT_TYPE, "application/json");
            Body::from(b.to_string())
        }
        None => Body::empty(),
    };
    let res = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn register(app: &axum::Router, prefix: &str) -> AuthResponse {
    let req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": format!("{prefix}_{}@example.com", Uuid::new_v4()),
                "name": prefix,
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

async fn list(app: &axum::Router, env_id: &str, token: &str) -> Vec<VariableResponse> {
    let (status, body) = call(app, "GET", &format!("/api/v1/environments/{env_id}/variables"), token, None).await;
    assert_eq!(status, StatusCode::OK);
    serde_json::from_value(body).unwrap()
}

#[tokio::test]
async fn test_variable_local_values_are_private_per_user() {
    let (app, pool) = setup().await;
    let a = register(&app, "local_a").await;
    let b = register(&app, "local_b").await;
    let outsider = register(&app, "local_out").await;
    let ws_id = a.workspace.as_ref().unwrap().id;

    sqlx::query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'developer')")
        .bind(ws_id)
        .bind(b.user.id)
        .execute(&pool)
        .await
        .unwrap();

    let (_, env) = call(&app, "POST", &format!("/api/v1/workspaces/{ws_id}/environments"), &a.token, Some(json!({ "name": "DEV" }))).await;
    let env_id = env["id"].as_str().unwrap().to_string();

    // Create with a local value in one call.
    let (status, created) = call(
        &app,
        "POST",
        &format!("/api/v1/environments/{env_id}/variables"),
        &a.token,
        Some(json!({ "key": "TOKEN", "value": "shared", "is_sensitive": false, "local_value": "a-local" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["local_value"], "a-local");
    let var_id = created["id"].as_str().unwrap().to_string();

    // B sees the shared value but not A's local value.
    let b_vars = list(&app, &env_id, &b.token).await;
    assert_eq!(b_vars[0].value, "shared");
    assert_eq!(b_vars[0].local_value, None);

    // B sets its own; A's is untouched.
    let (status, b_set) = call(&app, "PUT", &format!("/api/v1/variables/{var_id}/local-value"), &b.token, Some(json!({ "value": "b-local" }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(b_set["local_value"], "b-local");
    assert_eq!(list(&app, &env_id, &a.token).await[0].local_value.as_deref(), Some("a-local"));

    // Empty string is a real value, distinct from unset.
    let (_, a_empty) = call(&app, "PUT", &format!("/api/v1/variables/{var_id}/local-value"), &a.token, Some(json!({ "value": "" }))).await;
    assert_eq!(a_empty["local_value"], "");

    // Toggling sensitive re-encrypts every user's local value.
    let (status, _) = call(&app, "PATCH", &format!("/api/v1/variables/{var_id}"), &a.token, Some(json!({ "is_sensitive": true }))).await;
    assert_eq!(status, StatusCode::OK);
    let var_uuid = Uuid::parse_str(&var_id).unwrap();
    let stored: String = sqlx::query_scalar(
        "SELECT value_encrypted FROM environment_variable_local_values WHERE variable_id = $1 AND user_id = $2",
    )
    .bind(var_uuid)
    .bind(b.user.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_ne!(stored, "b-local");
    assert_eq!(list(&app, &env_id, &b.token).await[0].local_value.as_deref(), Some("b-local"));
    assert_eq!(list(&app, &env_id, &a.token).await[0].local_value.as_deref(), Some(""));

    let (status, _) = call(&app, "PATCH", &format!("/api/v1/variables/{var_id}"), &a.token, Some(json!({ "is_sensitive": false }))).await;
    assert_eq!(status, StatusCode::OK);
    let stored: String = sqlx::query_scalar(
        "SELECT value_encrypted FROM environment_variable_local_values WHERE variable_id = $1 AND user_id = $2",
    )
    .bind(var_uuid)
    .bind(b.user.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(stored, "b-local");

    // Clearing resets to null and is idempotent.
    for _ in 0..2 {
        let (status, cleared) = call(&app, "DELETE", &format!("/api/v1/variables/{var_id}/local-value"), &b.token, None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(cleared["local_value"].is_null());
    }

    // Non-members are rejected.
    let (status, _) = call(&app, "PUT", &format!("/api/v1/variables/{var_id}/local-value"), &outsider.token, Some(json!({ "value": "x" }))).await;
    assert!(status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND, "got {status}");

    // Deleting the variable cascades local values.
    let (status, _) = call(&app, "DELETE", &format!("/api/v1/variables/{var_id}"), &a.token, None).await;
    assert_eq!(status, StatusCode::OK);
    let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM environment_variable_local_values WHERE variable_id = $1")
        .bind(var_uuid)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
}
