use std::sync::Arc;
use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use http_body_util::BodyExt;
use rust_core::dto::*;
use rust_core::models::Role;
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;
use tower::ServiceExt;
use uuid::Uuid;

async fn setup_app_with_pool() -> (axum::Router, sqlx::PgPool) {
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
        .expect("failed to run migrations in test setup");

    let encryption_key =
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string();
    let (tx_ws, _) = broadcast::channel(100);
    let (tx_presence, _) = broadcast::channel(100);
    let (tx_session_revoked, _) = broadcast::channel(100);
    let presence = Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new()));

    let state = Arc::new(AppState {
        pool: pool.clone(),
        encryption_key,
        two_factor_config: rust_core::dto::ServerTwoFactorConfig {
            enabled: false,
            required: false,
        },
        totp_clock_override: None,
        tx_ws,
        tx_presence,
        tx_session_revoked,
        presence,
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });

    (create_router(state), pool)
}

async fn setup_app() -> axum::Router {
    setup_app_with_pool().await.0
}

async fn parse_body<T: serde::de::DeserializeOwned>(body: Body) -> T {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn test_auth_and_password_reset_flow() {
    let app = setup_app().await;
    let email = format!("test_{}@example.com", Uuid::new_v4());

    // 1. Register admin
    let register_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Admin Tester",
                "password": "Password123!",
                "workspace_name": "Test Workspace"
            })
            .to_string(),
        ))
        .unwrap();

    let res = app.clone().oneshot(register_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let auth_res: AuthResponse = parse_body(res.into_body()).await;
    assert_eq!(auth_res.user.email, email);
    assert_eq!(auth_res.user.theme, "api-lab");
    let token = auth_res.token;

    // 2. /auth/me with Bearer token
    let me_req = Request::builder()
        .method("GET")
        .uri("/api/v1/auth/me")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(me_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 3. Login with wrong password fails
    let fail_login = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "email": email, "password": "WrongPassword!" }).to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(fail_login).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // 4. Forgot password
    let forgot_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/forgot-password")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "email": email }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(forgot_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}

#[tokio::test]
async fn test_rbac_and_invitations() {
    let app = setup_app().await;
    let admin_email = format!("admin_{}@example.com", Uuid::new_v4());
    let dev_email = format!("dev_{}@example.com", Uuid::new_v4());

    // 1. Register Admin
    let reg_admin = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": admin_email,
                "name": "Workspace Admin",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_admin).await.unwrap();
    let admin_auth: AuthResponse = parse_body(res.into_body()).await;
    let admin_token = admin_auth.token;
    let workspace_id = admin_auth.workspace.unwrap().id;

    // 2. Admin creates invitation for Developer
    let invite_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{workspace_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "role": "developer", "expires_in_days": 7 }).to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(invite_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let invite_res: InvitationResponse = parse_body(res.into_body()).await;
    let invite_token = invite_res.token.unwrap();

    // 3. Dev registers via invitation
    let accept_req = Request::builder()
        .method("POST")
        .uri("/api/v1/invitations/accept")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": dev_email,
                "name": "Workspace Dev",
                "password": "Password123!",
                "invitation_token": invite_token
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(accept_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let dev_auth: AuthResponse = parse_body(res.into_body()).await;
    let dev_token = dev_auth.token;

    // 4. Developer tries to create invitation -> 403 Forbidden
    let dev_invite_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{workspace_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {dev_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "role": "developer", "expires_in_days": 7 }).to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(dev_invite_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // 5. Developer can list collections
    let list_colls = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{workspace_id}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {dev_token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_colls).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}

#[tokio::test]
async fn test_collections_endpoints_concurrency_and_saved_responses() {
    let app = setup_app().await;
    let email = format!("user_{}@example.com", Uuid::new_v4());

    // 1. Register User
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Api User",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let token = auth.token;
    let ws_id = auth.workspace.unwrap().id;

    // 2. Create Collection
    let coll_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Users API" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(coll_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let coll: Value = parse_body(res.into_body()).await;
    let coll_id = coll["id"].as_str().unwrap();

    // 3. Create Endpoint
    let ep_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Get User",
                "protocol": "http",
                "config": {
                    "method": "GET",
                    "url": "https://httpbin.org/get"
                }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(ep_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ep: Value = parse_body(res.into_body()).await;
    let ep_id = ep["id"].as_str().unwrap();
    assert_eq!(ep["version"].as_i64().unwrap(), 1);

    // 3b. Create endpoints in batch
    let batch_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints/batch"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "endpoints": [
                    {
                        "name": "Batch EP 1",
                        "protocol": "http",
                        "config": { "method": "GET", "url": "https://httpbin.org/get" }
                    },
                    {
                        "name": "Batch EP 2",
                        "protocol": "http",
                        "config": { "method": "POST", "url": "https://httpbin.org/post" }
                    }
                ]
            })
            .to_string(),
        ))
        .unwrap();
    let batch_res = app.clone().oneshot(batch_req).await.unwrap();
    assert_eq!(batch_res.status(), StatusCode::OK);
    let batch_eps: Value = parse_body(batch_res.into_body()).await;
    assert_eq!(batch_eps.as_array().unwrap().len(), 2);

    // 3c. FIX is a first-class persisted endpoint protocol.
    let fix_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "FIX Order Session",
                "protocol": "fix",
                "config": {
                    "host": "127.0.0.1",
                    "port": "9876",
                    "begin_string": "FIX.4.4",
                    "sender_comp_id": "CLIENT",
                    "target_comp_id": "SERVER"
                }
            })
            .to_string(),
        ))
        .unwrap();
    let fix_res = app.clone().oneshot(fix_req).await.unwrap();
    assert_eq!(fix_res.status(), StatusCode::OK);
    let fix_ep: Value = parse_body(fix_res.into_body()).await;
    assert_eq!(fix_ep["protocol"], "fix");
    assert_eq!(fix_ep["config"]["begin_string"], "FIX.4.4");

    // 4. Optimistic locking: update with mismatched version -> 409 Conflict
    let patch_fail = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/endpoints/{ep_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Get User V2",
                "version": 999
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(patch_fail).await.unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);

    // 5. Update with correct version -> bumps to 2
    let patch_ok = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/endpoints/{ep_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Get User V2",
                "version": 1
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(patch_ok).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ep_updated: Value = parse_body(res.into_body()).await;
    assert_eq!(ep_updated["version"].as_i64().unwrap(), 2);

    // 5b. Update endpoint with pre_request_script and post_request_script -> bumps to 3
    let patch_scripts = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/endpoints/{ep_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "version": 2,
                "config": {
                    "method": "POST",
                    "url": "https://api.example.com/test",
                    "pre_request_script": "pm.environment.set('KEY', 'val');",
                    "post_request_script": "pm.test('Status 200', () => {});"
                }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(patch_scripts).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ep_scripts: Value = parse_body(res.into_body()).await;
    assert_eq!(ep_scripts["version"].as_i64().unwrap(), 3);
    assert_eq!(
        ep_scripts["config"]["pre_request_script"].as_str().unwrap(),
        "pm.environment.set('KEY', 'val');"
    );
    assert_eq!(
        ep_scripts["config"]["post_request_script"].as_str().unwrap(),
        "pm.test('Status 200', () => {});"
    );

    // Verify GET endpoint returns persisted scripts
    let get_ep = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/endpoints/{ep_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(get_ep).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ep_fetched: Value = parse_body(res.into_body()).await;
    assert_eq!(
        ep_fetched["config"]["pre_request_script"].as_str().unwrap(),
        "pm.environment.set('KEY', 'val');"
    );
    assert_eq!(
        ep_fetched["config"]["post_request_script"].as_str().unwrap(),
        "pm.test('Status 200', () => {});"
    );

    // 6a. No saved response yet -> 200 with null (not a 404 the client would treat as an error)
    let get_empty = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/endpoints/{ep_id}/saved-response"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(get_empty).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let empty: Value = parse_body(res.into_body()).await;
    assert!(empty.is_null(), "expected null, got {empty}");

    // 6. Put Saved Response
    let save_resp = Request::builder()
        .method("PUT")
        .uri(format!("/api/v1/endpoints/{ep_id}/saved-response"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "status_code": 200,
                "response_headers": { "content-type": "application/json" },
                "response_body": "{\"hello\":\"world\"}",
                "response_time_ms": 125,
                "response_size_bytes": 17
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(save_resp).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 7. Get Saved Response
    let get_resp = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/endpoints/{ep_id}/saved-response"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(get_resp).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let saved: Value = parse_body(res.into_body()).await;
    assert_eq!(saved["status_code"].as_i64().unwrap(), 200);
}

#[tokio::test]
async fn test_environments_and_sensitive_variables() {
    let app = setup_app().await;
    let email = format!("env_user_{}@example.com", Uuid::new_v4());

    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Env Tester",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let token = auth.token;
    let ws_id = auth.workspace.unwrap().id;

    // 1. Create Environment
    let env_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/environments"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Production" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(env_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let env: Value = parse_body(res.into_body()).await;
    let env_id = env["id"].as_str().unwrap();

    // 2. Add sensitive variable
    let var_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/environments/{env_id}/variables"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "key": "API_SECRET",
                "value": "super-secret-key-999",
                "is_sensitive": true
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(var_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 3. List variables decodes for authorized member
    let list_vars = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/environments/{env_id}/variables"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_vars).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let vars: Vec<VariableResponse> = parse_body(res.into_body()).await;
    assert_eq!(vars.len(), 1);
    assert_eq!(vars[0].key, "API_SECRET");
    assert_eq!(vars[0].value, "super-secret-key-999");
    assert!(vars[0].is_sensitive);
    let var_id = vars[0].id;

    // 4. Update variable to non-sensitive with new value
    let update_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/variables/{var_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "key": "API_SECRET_UPDATED",
                "value": "now-plain-value",
                "is_sensitive": false
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(update_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated_var: VariableResponse = parse_body(res.into_body()).await;
    assert_eq!(updated_var.key, "API_SECRET_UPDATED");
    assert_eq!(updated_var.value, "now-plain-value");
    assert!(!updated_var.is_sensitive);

    // 5. Update variable with empty key returns BadRequest
    let bad_key_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/variables/{var_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "key": "   " }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(bad_key_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn test_grpc_reflection_unavailable_response() {
    let req = GrpcReflectionRequest {
        server_address: "localhost:59999".into(), // non-existent gRPC port
        use_tls: Some(false),
        metadata: Default::default(),
    };
    let res = grpc_client::discover_services(req).await;
    assert!(res.error.is_some());
    let err_str = res.error.unwrap();
    assert!(err_str.contains("gRPC server reflection unavailable on target; reflection required"));
}

#[tokio::test]
async fn test_delete_folder_cascades_endpoints_and_subfolders() {
    let app = setup_app().await;
    let email = format!("user_{}@example.com", Uuid::new_v4());

    // 1. Register User
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Folder Test User",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let token = auth.token;
    let ws_id = auth.workspace.unwrap().id;

    // 2. Create Collection
    let coll_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Cascade Test Collection" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(coll_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let coll: Value = parse_body(res.into_body()).await;
    let coll_id = coll["id"].as_str().unwrap();

    // 3. Create Root Folder
    let folder_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Parent Folder" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(folder_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let parent_folder: Value = parse_body(res.into_body()).await;
    let parent_folder_id = parent_folder["id"].as_str().unwrap();

    // 4. Create Nested Child Subfolder
    let subfolder_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Child Subfolder",
                "parent_folder_id": parent_folder_id
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(subfolder_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let subfolder: Value = parse_body(res.into_body()).await;
    let subfolder_id = subfolder["id"].as_str().unwrap();

    // 5. Create Endpoint in Parent Folder
    let ep1_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Endpoint in Parent",
                "protocol": "http",
                "folder_id": parent_folder_id,
                "config": { "method": "GET", "url": "/parent" }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(ep1_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 6. Create Endpoint in Child Subfolder
    let ep2_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Endpoint in Child",
                "protocol": "http",
                "folder_id": subfolder_id,
                "config": { "method": "POST", "url": "/child" }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(ep2_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Verify endpoints exist
    let list_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_req).await.unwrap();
    let eps: Vec<Value> = parse_body(res.into_body()).await;
    assert_eq!(eps.len(), 2);

    // 7. Delete Parent Folder
    let del_req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/v1/folders/{parent_folder_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(del_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 8. Verify endpoints are completely deleted, NOT moved to root (folder_id: null)!
    let list_req_after = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/collections/{coll_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_req_after).await.unwrap();
    let eps_after: Vec<Value> = parse_body(res.into_body()).await;
    assert_eq!(
        eps_after.len(),
        0,
        "Endpoints inside deleted folder and subfolders must be deleted, not moved to root"
    );

    // 9. Verify folders are deleted
    let folders_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(folders_req).await.unwrap();
    let folders_after: Vec<Value> = parse_body(res.into_body()).await;
    assert_eq!(folders_after.len(), 0);
}

#[tokio::test]
async fn test_create_and_retrieve_reflection_folder_with_grpc_url() {
    let app = setup_app().await;
    let email = format!("user_{}@example.com", Uuid::new_v4());

    // 1. Register User
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Reflection Folder User",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let token = auth.token;
    let ws_id = auth.workspace.unwrap().id;

    // 2. Create Collection
    let coll_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "gRPC Test Collection" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(coll_req).await.unwrap();
    let coll: Value = parse_body(res.into_body()).await;
    let coll_id = coll["id"].as_str().unwrap();

    // 3. Create Reflection Folder with variable grpc_url: {{GRPC_HOST}}
    let folder_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "NuTrade Reflection Services",
                "grpc_url": "{{GRPC_HOST}}"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(folder_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let created: Value = parse_body(res.into_body()).await;
    let folder_id = created["id"].as_str().unwrap();
    assert_eq!(created["grpc_url"].as_str().unwrap(), "{{GRPC_HOST}}");

    // 4. List folders and verify grpc_url is preserved
    let list_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let folders: Vec<Value> = parse_body(res.into_body()).await;
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0]["id"].as_str().unwrap(), folder_id);
    assert_eq!(folders[0]["grpc_url"].as_str().unwrap(), "{{GRPC_HOST}}");

    // 5. Update folder grpc_url
    let update_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/folders/{folder_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "grpc_url": "localhost:50051"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(update_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated: Value = parse_body(res.into_body()).await;
    assert_eq!(updated["grpc_url"].as_str().unwrap(), "localhost:50051");
}

#[tokio::test]
async fn test_create_and_retrieve_swagger_folder_with_swagger_url() {
    let app = setup_app().await;
    let email = format!("user_{}@example.com", Uuid::new_v4());

    // 1. Register User
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Swagger Folder User",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let token = auth.token;
    let ws_id = auth.workspace.unwrap().id;

    // 2. Create Collection
    let coll_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Swagger Test Collection" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(coll_req).await.unwrap();
    let coll: Value = parse_body(res.into_body()).await;
    let coll_id = coll["id"].as_str().unwrap();

    // 3. Create Swagger Folder with variable swagger_url
    let folder_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "NuTrade Swagger APIs",
                "swagger_url": "http://localhost:9090/swagger/combined/nutrade.swagger.json"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(folder_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let created: Value = parse_body(res.into_body()).await;
    let folder_id = created["id"].as_str().unwrap();
    assert_eq!(created["swagger_url"].as_str().unwrap(), "http://localhost:9090/swagger/combined/nutrade.swagger.json");

    // 4. List folders and verify swagger_url is preserved
    let list_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/collections/{coll_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let folders: Vec<Value> = parse_body(res.into_body()).await;
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0]["id"].as_str().unwrap(), folder_id);
    assert_eq!(folders[0]["swagger_url"].as_str().unwrap(), "http://localhost:9090/swagger/combined/nutrade.swagger.json");

    // 5. Update folder swagger_url
    let update_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/folders/{folder_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "swagger_url": "http://localhost:9090/swagger/combined/nuconnector.swagger.json"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(update_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated: Value = parse_body(res.into_body()).await;
    assert_eq!(updated["swagger_url"].as_str().unwrap(), "http://localhost:9090/swagger/combined/nuconnector.swagger.json");
}

#[tokio::test]
async fn test_user_theme_persistence() {
    let app = setup_app().await;
    let email = format!("theme_user_{}@example.com", Uuid::new_v4());

    // 1. Register user
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Theme Tester",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let auth: AuthResponse = parse_body(res.into_body()).await;
    assert_eq!(auth.user.theme, "api-lab");
    let token = auth.token;

    // 2. Update theme to "dracula"
    let update_theme_req = Request::builder()
        .method("PATCH")
        .uri("/api/v1/auth/theme")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "theme": "dracula" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(update_theme_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated_user: UserSummary = parse_body(res.into_body()).await;
    assert_eq!(updated_user.theme, "dracula");

    // 3. Verify /auth/me returns persisted theme
    let me_req = Request::builder()
        .method("GET")
        .uri("/api/v1/auth/me")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(me_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let me: Value = parse_body(res.into_body()).await;
    assert_eq!(me["user"]["theme"].as_str().unwrap(), "dracula");
}

#[tokio::test]
async fn test_user_avatar_and_profile_update() {
    let app = setup_app().await;
    let email = format!("avatar_user_{}@example.com", Uuid::new_v4());

    // 1. Register user
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Avatar Tester",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let auth: AuthResponse = parse_body(res.into_body()).await;
    // New accounts get a bottts avatar with a random 8-character seed,
    // stored as the JSON config and returned as-is.
    let initial: Value = serde_json::from_str(&auth.user.avatar).unwrap();
    assert_eq!(initial["style"], "bottts");
    let seed = initial["options"]["seed"].as_str().unwrap();
    assert_eq!(seed.len(), 8);
    assert!(seed.chars().all(|c| c.is_ascii_alphanumeric()));
    let token = auth.token;

    let me_req = Request::builder()
        .method("GET")
        .uri("/api/v1/auth/me")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(me_req).await.unwrap();
    let me: Value = parse_body(res.into_body()).await;
    assert_eq!(me["user"]["avatar"].as_str().unwrap(), auth.user.avatar);

    // 2. Update profile name and avatar
    let update_req = Request::builder()
        .method("PUT")
        .uri("/api/v1/auth/profile")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Avatar Pro",
                "avatar": "lorelei:cool-seed"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(update_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated: UserSummary = parse_body(res.into_body()).await;
    assert_eq!(updated.name, "Avatar Pro");
    assert_eq!(updated.avatar, "lorelei:cool-seed");

    // 3. Verify /auth/me returns persisted avatar & name
    let me_req = Request::builder()
        .method("GET")
        .uri("/api/v1/auth/me")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(me_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let me: Value = parse_body(res.into_body()).await;
    assert_eq!(me["user"]["name"].as_str().unwrap(), "Avatar Pro");
    assert_eq!(me["user"]["avatar"].as_str().unwrap(), "lorelei:cool-seed");

    // 4. DiceBear 11 JSON configs exceed the old VARCHAR(255) and must persist whole
    let colors: Vec<String> = (0..40).map(|i| format!("{:06x}", i * 4099)).collect();
    let big_avatar = json!({
        "v": 1,
        "style": "lorelei",
        "options": { "seed": "Felix", "hairColor": colors, "tags": ["mood:positive"] }
    })
    .to_string();
    assert!(big_avatar.len() > 255);
    let put = |avatar: String| {
        Request::builder()
            .method("PUT")
            .uri("/api/v1/auth/profile")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "avatar": avatar }).to_string()))
            .unwrap()
    };
    let res = app.clone().oneshot(put(big_avatar.clone())).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated: UserSummary = parse_body(res.into_body()).await;
    assert_eq!(updated.avatar, big_avatar);

    // 5. Oversized avatars are rejected and leave the stored one untouched
    let res = app
        .clone()
        .oneshot(put("x".repeat(api_lab_server::handlers::auth::MAX_AVATAR_BYTES + 1)))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

fn assert_random_bottts_avatar(avatar: &str) -> String {
    let parsed: Value = serde_json::from_str(avatar).unwrap();
    assert_eq!(parsed["v"], 1);
    assert_eq!(parsed["style"], "bottts");
    let seed = parsed["options"]["seed"].as_str().unwrap().to_string();
    assert_eq!(seed.len(), 8);
    assert!(seed.chars().all(|c| c.is_ascii_alphanumeric()));
    seed
}

#[tokio::test]
async fn test_db_default_avatar_is_random_bottts() {
    let (_app, pool) = setup_app_with_pool().await;

    // The SQL generator matches the server's format and draws a new seed per call.
    let (a, b): (String, String) =
        sqlx::query_as("SELECT generate_default_avatar(), generate_default_avatar()")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_ne!(assert_random_bottts_avatar(&a), assert_random_bottts_avatar(&b));

    // An insert that omits `avatar` gets a random-seed bottts avatar, not the old shared one.
    let id = Uuid::new_v4();
    let avatar: String = sqlx::query_scalar(
        "INSERT INTO users (id, email, name, password_hash, role) \
         VALUES ($1, $2, 'Default Avatar', 'x', 'viewer') RETURNING avatar",
    )
    .bind(id)
    .bind(format!("default_avatar_{id}@example.com"))
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_random_bottts_avatar(&avatar);

    sqlx::query("DELETE FROM users WHERE id = $1").bind(id).execute(&pool).await.unwrap();
}

#[tokio::test]
async fn test_migration_switches_generated_lorelei_avatars_to_bottts() {
    let (_app, pool) = setup_app_with_pool().await;

    let generated = r#"{"v":1,"style":"lorelei","options":{"seed":"Ab3dEf9h"}}"#;
    let customised = r#"{"v":1,"style":"lorelei","options":{"seed":"Ab3dEf9h","hairColor":["b5552b"]}}"#;
    let picked_name = r#"{"v":1,"style":"lorelei","options":{"seed":"Felix"}}"#;
    let mut ids = Vec::new();
    for avatar in [generated, customised, picked_name] {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO users (id, email, name, password_hash, role, avatar)              VALUES ($1, $2, 'Lorelei', 'x', 'viewer', $3)",
        )
        .bind(id)
        .bind(format!("lorelei_{id}@example.com"))
        .bind(avatar)
        .execute(&pool)
        .await
        .unwrap();
        ids.push(id);
    }

    // The migration is idempotent; run it again over the rows inserted above.
    sqlx::raw_sql(include_str!("../../../migrations/20261207030000_random_bottts_avatars.sql"))
        .execute(&pool)
        .await
        .unwrap();

    let mut after = Vec::new();
    for id in &ids {
        let avatar: String = sqlx::query_scalar("SELECT avatar FROM users WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
        after.push(avatar);
    }
    // Auto-generated: style switches, seed kept.
    assert_eq!(after[0], r#"{"v":1,"style":"bottts","options":{"seed":"Ab3dEf9h"}}"#);
    // Customised or editor-picked avatars are left alone.
    assert_eq!(after[1], customised);
    assert_eq!(after[2], picked_name);

    for id in ids {
        sqlx::query("DELETE FROM users WHERE id = $1").bind(id).execute(&pool).await.unwrap();
    }
}

#[tokio::test]
async fn test_notifications_crud_and_invite_notification() {
    let app = setup_app().await;

    // 1. Register User A
    let email_a = format!("inviter_{}@example.com", Uuid::new_v4());
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email_a,
                "name": "User A",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let auth_a: AuthResponse = parse_body(res.into_body()).await;
    let token_a = auth_a.token;
    let ws_id = auth_a.workspace.unwrap().id;

    // 2. User A creates invitation for User B
    let invite_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {token_a}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "role": "developer" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(invite_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let invite_body: InvitationResponse = parse_body(res.into_body()).await;
    let invite_token = invite_body.token.unwrap();

    // 3. User B accepts invitation
    let email_b = format!("invitee_{}@example.com", Uuid::new_v4());
    let accept_req = Request::builder()
        .method("POST")
        .uri("/api/v1/invitations/accept")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email_b,
                "name": "User B",
                "password": "Password123!",
                "invitation_token": invite_token
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(accept_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 4. User A checks notifications -> should see User B accepted invitation
    let notifs_req = Request::builder()
        .method("GET")
        .uri("/api/v1/notifications")
        .header(header::AUTHORIZATION, format!("Bearer {token_a}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(notifs_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let notifs: Vec<NotificationItem> = parse_body(res.into_body()).await;
    assert!(!notifs.is_empty());
    let notif = notifs.into_iter().find(|n| n.title.contains("joined")).expect("expected joined notification");
    assert!(!notif.read);
    assert_eq!(notif.category, "direct");

    // 5. Mark notification as read
    let mark_read_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/notifications/{}/read", notif.id))
        .header(header::AUTHORIZATION, format!("Bearer {token_a}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(mark_read_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let marked: NotificationItem = parse_body(res.into_body()).await;
    assert!(marked.read);

    // 6. Delete notification
    let delete_req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/v1/notifications/{}", notif.id))
        .header(header::AUTHORIZATION, format!("Bearer {token_a}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(delete_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}

#[tokio::test]
async fn test_workspace_invitation_expiry_controls() {
    let app = setup_app().await;
    let admin_email = format!("admin_exp_{}@example.com", Uuid::new_v4());

    // 1. Register admin
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": admin_email,
                "name": "Admin Expiry",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let admin_token = auth.token;
    let ws_id = auth.workspace.unwrap().id;

    // 2. Reject past expiration timestamp
    let past_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "role": "developer",
                "expires_at": "2020-01-01T00:00:00Z"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(past_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // 3. Create indefinite invitation (never_expires: true, expires_at: null)
    let indef_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "role": "developer",
                "never_expires": true,
                "expires_at": null
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(indef_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let indef_res: InvitationResponse = parse_body(res.into_body()).await;
    assert!(indef_res.expires_at.is_none());
    let indef_token = indef_res.token.expect("expected invite token");

    // 4. List invitations includes indefinite invite
    let list_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let list: Vec<InvitationResponse> = parse_body(res.into_body()).await;
    assert!(list.iter().any(|inv| inv.id == indef_res.id && inv.expires_at.is_none()));

    // 5. User accepts indefinite invitation
    let user_email = format!("invitee_{}@example.com", Uuid::new_v4());
    let accept_req = Request::builder()
        .method("POST")
        .uri("/api/v1/invitations/accept")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": user_email,
                "name": "Indefinite Invitee",
                "password": "Password123!",
                "invitation_token": indef_token
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(accept_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 6. Create custom future expiration date invitation
    let future_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
        .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "role": "admin",
                "expires_at": "2030-01-01T00:00:00Z"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(future_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let future_res: InvitationResponse = parse_body(res.into_body()).await;
    assert!(future_res.expires_at.is_some());
}

#[tokio::test]
async fn test_join_workspace_via_invitation_token() {
    let app = setup_app().await;
    let db_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://root:root@localhost:5432/api_lab?sslmode=disable".into());
    let pool = PgPoolOptions::new().max_connections(2).connect(&db_url).await.unwrap();

    let email_owner = format!("ws_owner_{}@example.com", Uuid::new_v4());
    let email_joiner = format!("ws_joiner_{}@example.com", Uuid::new_v4());

    // 1. Register Owner
    let reg_owner = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email_owner,
                "name": "Workspace Owner",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_owner).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let owner_auth: AuthResponse = parse_body(res.into_body()).await;
    let owner_token = owner_auth.token;
    let owner_ws = owner_auth.workspace.unwrap();

    // 2. Register Joiner
    let reg_joiner = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email_joiner,
                "name": "Workspace Joiner",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_joiner).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let joiner_auth: AuthResponse = parse_body(res.into_body()).await;
    let joiner_token = joiner_auth.token;

    // 3. Owner creates invitation
    let invite_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{}/invitations", owner_ws.id))
        .header(header::AUTHORIZATION, format!("Bearer {owner_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "role": "developer", "expires_in_days": 7 }).to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(invite_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let invite_body: InvitationResponse = parse_body(res.into_body()).await;
    let valid_token = invite_body.token.unwrap();

    // 4. Joiner sends invalid format token -> 400
    let bad_format_req = Request::builder()
        .method("POST")
        .uri("/api/v1/workspaces/join")
        .header(header::AUTHORIZATION, format!("Bearer {joiner_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "token": "not-a-valid-token" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(bad_format_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // 5. Joiner sends non-existent 64-hex token -> 400
    let fake_token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let not_found_req = Request::builder()
        .method("POST")
        .uri("/api/v1/workspaces/join")
        .header(header::AUTHORIZATION, format!("Bearer {joiner_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "token": fake_token }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(not_found_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // 6. Joiner joins successfully with valid token -> 200
    let join_req = Request::builder()
        .method("POST")
        .uri("/api/v1/workspaces/join")
        .header(header::AUTHORIZATION, format!("Bearer {joiner_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "token": valid_token }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(join_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let joined_ws: WorkspaceSummary = parse_body(res.into_body()).await;
    assert_eq!(joined_ws.id, owner_ws.id);
    assert_eq!(joined_ws.role, Role::Developer);

    // 7. Joining again with same token -> 400 (already accepted or member)
    let re_join_req = Request::builder()
        .method("POST")
        .uri("/api/v1/workspaces/join")
        .header(header::AUTHORIZATION, format!("Bearer {joiner_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "token": valid_token }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(re_join_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // 8. Verify Joiner's workspaces list contains Owner's workspace
    let list_req = Request::builder()
        .method("GET")
        .uri("/api/v1/workspaces")
        .header(header::AUTHORIZATION, format!("Bearer {joiner_token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ws_list: Vec<WorkspaceSummary> = parse_body(res.into_body()).await;
    assert!(ws_list.iter().any(|w| w.id == owner_ws.id));

    // 9. Verify Owner received joined notification
    let notifs_req = Request::builder()
        .method("GET")
        .uri("/api/v1/notifications")
        .header(header::AUTHORIZATION, format!("Bearer {owner_token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(notifs_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let notifs: Vec<NotificationItem> = parse_body(res.into_body()).await;
    assert!(notifs.iter().any(|n| n.title.contains("joined")));

    // 10. Expired token test
    let invite_req2 = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{}/invitations", owner_ws.id))
        .header(header::AUTHORIZATION, format!("Bearer {owner_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "role": "developer", "expires_in_days": 1 }).to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(invite_req2).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let invite2: InvitationResponse = parse_body(res.into_body()).await;
    let expired_token = invite2.token.unwrap();

    // Expire token in database directly
    sqlx::query!(
        "UPDATE invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1",
        invite2.id
    )
    .execute(&pool)
    .await
    .unwrap();

    // Joiner 2 tries to join with expired token
    let email_joiner2 = format!("ws_joiner2_{}@example.com", Uuid::new_v4());
    let reg_joiner2 = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email_joiner2,
                "name": "Workspace Joiner 2",
                "password": "Password123!"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_joiner2).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let joiner2_auth: AuthResponse = parse_body(res.into_body()).await;

    let expired_join_req = Request::builder()
        .method("POST")
        .uri("/api/v1/workspaces/join")
        .header(header::AUTHORIZATION, format!("Bearer {}", joiner2_auth.token))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "token": expired_token }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(expired_join_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn test_workflows_crud_same_workspace_and_blob_files() {
    let (app, pool) = setup_app_with_pool().await;

    // Register user with Workspace A
    let email = format!("wf_owner_{}@example.com", Uuid::new_v4());
    let reg_req = Request::builder()
        .method("POST")
        .uri("/api/v1/auth/register")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "email": email,
                "name": "Workflow Owner",
                "password": "Password123!",
                "workspace_name": "Workspace A"
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(reg_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let auth: AuthResponse = parse_body(res.into_body()).await;
    let token = auth.token;
    let ws_a = auth.workspace.unwrap().id;

    // Create Workspace B
    let ws_b_req = Request::builder()
        .method("POST")
        .uri("/api/v1/workspaces")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Workspace B" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(ws_b_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ws_b_val: Value = parse_body(res.into_body()).await;
    let ws_b: Uuid = ws_b_val["id"].as_str().unwrap().parse().unwrap();

    // Create Collection & HTTP Endpoint in Workspace A
    let coll_a_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_a}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Auth API" }).to_string()))
        .unwrap();
    let coll_a: Value = parse_body(app.clone().oneshot(coll_a_req).await.unwrap().into_body()).await;
    let coll_a_id = coll_a["id"].as_str().unwrap();

    let ep_a_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_a_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Register Step 1",
                "protocol": "http",
                "config": { "method": "POST", "url": "https://example.com/register" }
            })
            .to_string(),
        ))
        .unwrap();
    let ep_a: Value = parse_body(app.clone().oneshot(ep_a_req).await.unwrap().into_body()).await;
    let ep_a_id = ep_a["id"].as_str().unwrap().to_string();

    // Create Collection & Endpoint in Workspace B
    let coll_b_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_b}/collections"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Other WS API" }).to_string()))
        .unwrap();
    let coll_b: Value = parse_body(app.clone().oneshot(coll_b_req).await.unwrap().into_body()).await;
    let coll_b_id = coll_b["id"].as_str().unwrap();

    let ep_b_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_b_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Foreign Endpoint",
                "protocol": "http",
                "config": { "method": "GET", "url": "https://example.com/foreign" }
            })
            .to_string(),
        ))
        .unwrap();
    let ep_b: Value = parse_body(app.clone().oneshot(ep_b_req).await.unwrap().into_body()).await;
    let ep_b_id = ep_b["id"].as_str().unwrap().to_string();

    // 1. Workspace endpoints picker only returns Workspace A endpoints
    let picker_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{ws_a}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(picker_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ws_eps: Vec<WorkspaceEndpointSummary> = parse_body(res.into_body()).await;
    assert_eq!(ws_eps.len(), 1);
    assert_eq!(ws_eps[0].id.to_string(), ep_a_id);

    // 2. Reject creating workflow in Workspace A that references Workspace B endpoint
    let bad_wf_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_a}/workflows"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Cross Workspace Attempt",
                "definition": {
                    "schema_version": 1,
                    "nodes": [
                        { "id": "n1", "type": "http_request", "position": { "x": 0, "y": 0 }, "data": { "label": "Bad", "endpoint_id": ep_b_id } }
                    ],
                    "edges": []
                }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(bad_wf_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // 3. Create valid workflow in Workspace A
    let create_wf_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_a}/workflows"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "Registration Flow",
                "description": "End-to-end KYC registration",
                "definition": {
                    "schema_version": 1,
                    "nodes": [
                        { "id": "n1", "type": "http_request", "position": { "x": 100, "y": 100 }, "data": { "label": "Step 1", "endpoint_id": ep_a_id } }
                    ],
                    "edges": []
                }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(create_wf_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let wf_detail: WorkflowDetailResponse = parse_body(res.into_body()).await;
    let wf_id = wf_detail.workflow.id;
    assert_eq!(wf_detail.workflow.version, 1);

    // 4. Upload exact 512 KB (524,288 bytes) blob file -> succeeds
    let boundary = "----ApiLabTestBoundary";
    let exact_bytes = vec![0x42u8; MAX_WORKFLOW_FILE_BYTES];
    let mut body_bytes = Vec::new();
    body_bytes.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"kyc.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    body_bytes.extend_from_slice(&exact_bytes);
    body_bytes.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let upload_ok_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workflows/{wf_id}/files"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(body_bytes))
        .unwrap();
    let res = app.clone().oneshot(upload_ok_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let file_meta: rust_core::models::WorkflowFileMeta = parse_body(res.into_body()).await;
    assert_eq!(file_meta.size_bytes as usize, MAX_WORKFLOW_FILE_BYTES);
    assert_eq!(file_meta.name, "kyc.bin");

    // 5. Download blob file & verify bytes + ETag 304
    let dl_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workflows/{wf_id}/files/{}/content", file_meta.id))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(dl_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let etag = res.headers().get(header::ETAG).unwrap().to_str().unwrap().to_string();
    let downloaded = res.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(downloaded.as_ref(), exact_bytes.as_slice());

    let dl_304_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workflows/{wf_id}/files/{}/content", file_meta.id))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::IF_NONE_MATCH, etag)
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(dl_304_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_MODIFIED);

    // 6. Upload 512 KB + 1 byte -> 413 Payload Too Large
    let over_bytes = vec![0x42u8; MAX_WORKFLOW_FILE_BYTES + 1];
    let mut over_body = Vec::new();
    over_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"too_big.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    over_body.extend_from_slice(&over_bytes);
    over_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let upload_over_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workflows/{wf_id}/files"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(over_body))
        .unwrap();
    let res = app.clone().oneshot(upload_over_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 7. Update workflow referencing the uploaded file + verify optimistic lock conflict (409)
    let update_ok_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/workflows/{wf_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "version": 1,
                "definition": {
                    "schema_version": 1,
                    "nodes": [
                        { "id": "n1", "type": "http_request", "position": { "x": 100, "y": 100 }, "data": { "label": "Step 1", "endpoint_id": ep_a_id, "binary_file_id": file_meta.id } }
                    ],
                    "edges": []
                }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(update_ok_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated: WorkflowDetailResponse = parse_body(res.into_body()).await;
    assert_eq!(updated.workflow.version, 2);

    let stale_update_req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/v1/workflows/{wf_id}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "version": 1, "name": "Stale" }).to_string()))
        .unwrap();
    let res = app.clone().oneshot(stale_update_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);

    // 8. Duplicate workflow clones files & remaps workflow_file_id
    let dup_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workflows/{wf_id}/duplicate"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(dup_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let dup: WorkflowDetailResponse = parse_body(res.into_body()).await;
    assert_eq!(dup.files.len(), 1);
    assert_ne!(dup.files[0].id, file_meta.id);
    let remapped_ref = dup.workflow.definition["nodes"][0]["data"]["binary_file_id"]
        .as_str()
        .unwrap();
    assert_eq!(remapped_ref, dup.files[0].id.to_string());

    // 9. Record workflow run (omitted workflow_version -> falls back to current DB version 2)
    let run_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workflows/{wf_id}/runs"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "mode": "test",
                "status": "passed",
                "total_steps": 1,
                "passed_assertions": 2,
                "failed_assertions": 0,
                "duration_ms": 145,
                "summary": { "steps": [] }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(run_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let run_1: rust_core::models::WorkflowRun = parse_body(res.into_body()).await;
    assert_eq!(run_1.workflow_version, Some(2));
    assert!(!run_1.workflow_is_draft);
    assert_eq!(
        run_1.triggered_by_user.as_ref().map(|u| u.name.as_str()),
        Some("Workflow Owner")
    );

    // 10. Create environment & record a second run with explicit version, draft flag, environment snapshot, and client version
    let env_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workspaces/{ws_a}/environments"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "name": "Staging" }).to_string()))
        .unwrap();
    let env_val: Value = parse_body(app.clone().oneshot(env_req).await.unwrap().into_body()).await;
    let env_id = env_val["id"].as_str().unwrap();

    let run2_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/workflows/{wf_id}/runs"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "mode": "test",
                "status": "failed",
                "total_steps": 2,
                "passed_assertions": 1,
                "failed_assertions": 1,
                "duration_ms": 320,
                "workflow_version": 2,
                "workflow_is_draft": true,
                "environment_id": env_id,
                "environment_name": "Staging",
                "client_version": "0.9.12",
                "summary": { "steps": [{ "nodeId": "n1", "nodeLabel": "Step 1", "status": "failed", "durationMs": 320, "error": "HTTP 500", "assertionsPassed": 1, "assertionsFailed": 1 }] }
            })
            .to_string(),
        ))
        .unwrap();
    let res = app.clone().oneshot(run2_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let run_2: rust_core::models::WorkflowRun = parse_body(res.into_body()).await;
    assert_eq!(run_2.workflow_version, Some(2));
    assert!(run_2.workflow_is_draft);
    assert_eq!(run_2.environment_name.as_deref(), Some("Staging"));
    assert_eq!(run_2.client_version.as_deref(), Some("0.9.12"));

    // Verify GET /workflows/{wf_id}/runs returns joined user and metadata
    let list_runs_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workflows/{wf_id}/runs"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_runs_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let runs: Vec<rust_core::models::WorkflowRun> = parse_body(res.into_body()).await;
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].id, run_2.id);
    assert_eq!(
        runs[0].triggered_by_user.as_ref().map(|u| u.name.as_str()),
        Some("Workflow Owner")
    );
    assert_eq!(runs[0].environment_name.as_deref(), Some("Staging"));
    assert_eq!(runs[0].client_version.as_deref(), Some("0.9.12"));

    // Verify list summary reflects last_run_status, last_run_version, last_run_is_draft, last_run_by_name
    let list_wf_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{ws_a}/workflows"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(list_wf_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let list: Vec<WorkflowSummary> = parse_body(res.into_body()).await;
    let found = list.iter().find(|w| w.id == wf_id).unwrap();
    assert_eq!(found.file_count, 1);
    assert_eq!(found.last_run_status.as_deref(), Some("failed"));
    assert_eq!(found.last_run_version, Some(2));
    assert!(found.last_run_is_draft);
    assert_eq!(found.last_run_by_name.as_deref(), Some("Workflow Owner"));

    // 11. Soft-delete single run & soft-clear remaining runs (rows remain auditable in PostgreSQL)
    let del_run_req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/v1/workflows/{wf_id}/runs/{}", run_2.id))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(del_run_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Deleting the same run a second time returns 404 and preserves original audit fields
    let del_run_again = Request::builder()
        .method("DELETE")
        .uri(format!("/api/v1/workflows/{wf_id}/runs/{}", run_2.id))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(del_run_again).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // Summary now falls back to run_1 (passed) since run_2 is soft-deleted
    let list_wf_mid = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{ws_a}/workflows"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let list_mid: Vec<WorkflowSummary> =
        parse_body(app.clone().oneshot(list_wf_mid).await.unwrap().into_body()).await;
    let found_mid = list_mid.iter().find(|w| w.id == wf_id).unwrap();
    assert_eq!(found_mid.last_run_status.as_deref(), Some("passed"));

    let clear_runs_req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/v1/workflows/{wf_id}/runs"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(clear_runs_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let clear_body: Value = parse_body(res.into_body()).await;
    assert_eq!(clear_body["deleted"].as_u64(), Some(1));

    let list_runs_after = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workflows/{wf_id}/runs"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let runs_after: Vec<rust_core::models::WorkflowRun> =
        parse_body(app.clone().oneshot(list_runs_after).await.unwrap().into_body()).await;
    assert!(runs_after.is_empty());

    // Summary last_run_status is now None when all runs are soft-deleted
    let list_wf_after = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{ws_a}/workflows"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let list_after: Vec<WorkflowSummary> =
        parse_body(app.clone().oneshot(list_wf_after).await.unwrap().into_body()).await;
    let found_after = list_after.iter().find(|w| w.id == wf_id).unwrap();
    assert_eq!(found_after.last_run_status, None);

    // Audit directly in PostgreSQL: both runs still exist with deleted_at, deleted_by, and distinct delete_reason
    let audit_rows: Vec<(Uuid, Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>, Option<String>)> =
        sqlx::query_as(
            "SELECT id, deleted_at, deleted_by, delete_reason FROM workflow_runs WHERE workflow_id = $1",
        )
        .bind(wf_id)
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(audit_rows.len(), 2);
    let audit_run_2 = audit_rows.iter().find(|r| r.0 == run_2.id).unwrap();
    assert!(audit_run_2.1.is_some());
    assert_eq!(audit_run_2.2, Some(auth.user.id));
    assert_eq!(audit_run_2.3.as_deref(), Some("deleted"));
    let audit_run_1 = audit_rows.iter().find(|r| r.0 == run_1.id).unwrap();
    assert!(audit_run_1.1.is_some());
    assert_eq!(audit_run_1.2, Some(auth.user.id));
    assert_eq!(audit_run_1.3.as_deref(), Some("cleared"));

    // 12. Verify folder_path & collection_type classification on workspace endpoints
    let swagger_root_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_a_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "name": "Manager", "swagger_url": "http://localhost/swagger.json" }).to_string(),
        ))
        .unwrap();
    let swagger_root: Value =
        parse_body(app.clone().oneshot(swagger_root_req).await.unwrap().into_body()).await;
    let swagger_root_id = swagger_root["id"].as_str().unwrap();

    let child_folder_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_a_id}/folders"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "name": "Sessions", "parent_folder_id": swagger_root_id }).to_string(),
        ))
        .unwrap();
    let child_folder: Value =
        parse_body(app.clone().oneshot(child_folder_req).await.unwrap().into_body()).await;
    let child_folder_id = child_folder["id"].as_str().unwrap();

    let nested_ep_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/collections/{coll_a_id}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "name": "RevokeAll",
                "protocol": "http",
                "folder_id": child_folder_id,
                "config": { "method": "POST", "url": "http://localhost/manager/api/v1/sessions/revoke-all" }
            })
            .to_string(),
        ))
        .unwrap();
    let nested_ep: Value =
        parse_body(app.clone().oneshot(nested_ep_req).await.unwrap().into_body()).await;
    let nested_ep_id = nested_ep["id"].as_str().unwrap();

    let picker_after_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/workspaces/{ws_a}/endpoints"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let ws_eps_after: Vec<WorkspaceEndpointSummary> =
        parse_body(app.clone().oneshot(picker_after_req).await.unwrap().into_body()).await;
    let nested = ws_eps_after
        .iter()
        .find(|e| e.id.to_string() == nested_ep_id)
        .unwrap();
    assert_eq!(nested.folder_path, vec!["Manager", "Sessions"]);
    assert_eq!(nested.collection_type, rust_core::models::CollectionType::Swagger);
}

#[tokio::test]
async fn test_workspace_overview_counts_members_and_activity() {
    let app = setup_app().await;
    let owner_email = format!("ov_owner_{}@example.com", Uuid::new_v4());
    let member_email = format!("ov_member_{}@example.com", Uuid::new_v4());

    // Owner registers (gets a personal workspace)
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/register")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "email": owner_email, "name": "Overview Owner", "password": "Password123!" })
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let owner: AuthResponse = parse_body(res.into_body()).await;
    let owner_token = owner.token;
    let ws_id = owner.workspace.unwrap().id;

    // Add a collection so counts and activity move
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/workspaces/{ws_id}/collections"))
                .header(header::AUTHORIZATION, format!("Bearer {owner_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "name": "Overview API" }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Second member joins via invitation
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
                .header(header::AUTHORIZATION, format!("Bearer {owner_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "role": "developer", "expires_in_days": 7 }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let invite: InvitationResponse = parse_body(res.into_body()).await;
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/invitations/accept")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "email": member_email,
                        "name": "Overview Member",
                        "password": "Password123!",
                        "invitation_token": invite.token.unwrap()
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Overview as owner
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/v1/workspaces/overview")
                .header(header::AUTHORIZATION, format!("Bearer {owner_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let list: Vec<WorkspaceOverview> = parse_body(res.into_body()).await;
    let ov = list.iter().find(|w| w.id == ws_id).expect("owner workspace in overview");

    assert_eq!(ov.role, Role::Admin);
    assert_eq!(ov.member_count, 2);
    let names: Vec<&str> = ov.members.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(names, vec!["Overview Owner", "Overview Member"], "ordered by join date");
    assert!(ov.members.iter().all(|m| !m.avatar.is_empty()));
    assert_eq!(ov.collection_count, 1);
    assert_eq!(ov.endpoint_count, 0);
    assert!(ov.last_activity_at >= ov.created_at);

    // Unauthenticated request is rejected
    let res = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/v1/workspaces/overview")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

async fn register_for_test(app: &axum::Router, prefix: &str, name: &str) -> AuthResponse {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/register")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "email": format!("{prefix}_{}@example.com", Uuid::new_v4()),
                        "name": name,
                        "password": "Password123!"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    parse_body(res.into_body()).await
}

async fn post_invite(app: &axum::Router, token: &str, ws_id: Uuid, body: Value) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn list_invites(app: &axum::Router, token: &str, ws_id: Uuid) -> Vec<InvitationResponse> {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/v1/workspaces/{ws_id}/invitations"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    parse_body(res.into_body()).await
}

#[tokio::test]
async fn test_invitation_codes_are_viewable_custom_and_expired_stay_listed() {
    let (app, pool) = setup_app_with_pool().await;
    let owner = register_for_test(&app, "inv_owner", "Code Owner").await;
    let ws_id = owner.workspace.unwrap().id;

    // Generated code is returned and stays visible in the list afterwards
    let res = post_invite(&app, &owner.token, ws_id, json!({ "role": "developer" })).await;
    assert_eq!(res.status(), StatusCode::OK);
    let generated: InvitationResponse = parse_body(res.into_body()).await;
    let generated_code = generated.token.clone().unwrap();
    assert_eq!(generated_code.len(), 64);

    // Custom code (unique per run) is accepted and trimmed
    let custom = format!("team-{}", &Uuid::new_v4().simple().to_string()[..10]);
    let res = post_invite(
        &app,
        &owner.token,
        ws_id,
        json!({ "role": "admin", "code": format!("  {custom}  "), "never_expires": true }),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let custom_inv: InvitationResponse = parse_body(res.into_body()).await;
    assert_eq!(custom_inv.token.as_deref(), Some(custom.as_str()));
    assert_eq!(custom_inv.expires_at, None);

    // Same custom code again is rejected
    let res = post_invite(&app, &owner.token, ws_id, json!({ "role": "developer", "code": custom })).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // Invalid custom code is rejected
    let res = post_invite(&app, &owner.token, ws_id, json!({ "role": "developer", "code": "bad code" })).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // Expire the generated one: it must still be listed, with its code, until revoked
    sqlx::query!(
        "UPDATE invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1",
        generated.id
    )
    .execute(&pool)
    .await
    .unwrap();

    let listed = list_invites(&app, &owner.token, ws_id).await;
    let exp = listed.iter().find(|i| i.id == generated.id).expect("expired code still listed");
    assert_eq!(exp.token.as_deref(), Some(generated_code.as_str()));
    assert!(exp.expires_at.unwrap() < chrono::Utc::now());
    assert_eq!(exp.inviter_name.as_deref(), Some("Code Owner"));
    assert!(listed.iter().any(|i| i.id == custom_inv.id));

    // A second user joins with the custom code
    let joiner = register_for_test(&app, "inv_joiner", "Code Joiner").await;
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/workspaces/join")
                .header(header::AUTHORIZATION, format!("Bearer {}", joiner.token))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "token": custom }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Codes are reusable: the used code stays listed and active, with its use count
    let listed = list_invites(&app, &owner.token, ws_id).await;
    let used = listed.iter().find(|i| i.id == custom_inv.id).expect("used code still listed");
    assert_eq!(used.state, rust_core::models::InvitationState::Active);
    assert_eq!(used.use_count, 1);
    assert!(used.last_used_at.is_some());

    // Joins from the old single-use flow (migrated) count toward the total.
    sqlx::query!("UPDATE invitations SET legacy_use_count = 1 WHERE id = $1", custom_inv.id)
        .execute(&pool)
        .await
        .unwrap();
    let listed = list_invites(&app, &owner.token, ws_id).await;
    assert_eq!(listed.iter().find(|i| i.id == custom_inv.id).unwrap().use_count, 2);

    // Deleting the expired one removes it for good
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/v1/workspaces/{ws_id}/invitations/{}", generated.id))
                .header(header::AUTHORIZATION, format!("Bearer {}", owner.token))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let listed = list_invites(&app, &owner.token, ws_id).await;
    assert!(listed.iter().all(|i| i.id != generated.id), "deleted code is gone");
    assert!(listed.iter().any(|i| i.id == custom_inv.id));
    let remaining = sqlx::query_scalar!("SELECT COUNT(*) FROM invitations WHERE id = $1", generated.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining, Some(0), "row is removed from the database");
}

async fn send_json(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(t) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn join_with_code(app: &axum::Router, token: &str, code: &str) -> (StatusCode, Value) {
    send_json(app, "POST", "/api/v1/workspaces/join", Some(token), json!({ "token": code })).await
}

fn unique_code(prefix: &str) -> String {
    format!("{prefix}-{}", &Uuid::new_v4().simple().to_string()[..12])
}

#[tokio::test]
async fn test_invitation_code_is_reusable_and_safe() {
    let app = setup_app().await;
    let owner = register_for_test(&app, "reuse_owner", "Reuse Owner").await;
    let ws_id = owner.workspace.unwrap().id;
    let code = unique_code("reuse");

    let res = post_invite(&app, &owner.token, ws_id, json!({ "role": "developer", "code": code })).await;
    assert_eq!(res.status(), StatusCode::OK);
    let inv: InvitationResponse = parse_body(res.into_body()).await;

    // Two different existing users join with the same code.
    let a = register_for_test(&app, "reuse_a", "Reuse A").await;
    let b = register_for_test(&app, "reuse_b", "Reuse B").await;
    assert_eq!(join_with_code(&app, &a.token, &code).await.0, StatusCode::OK);
    assert_eq!(join_with_code(&app, &b.token, &code).await.0, StatusCode::OK);

    // A third person registers with the same code.
    let (status, body) = send_json(
        &app,
        "POST",
        "/api/v1/invitations/accept",
        None,
        json!({
            "email": format!("reuse_c_{}@example.com", Uuid::new_v4()),
            "name": "Reuse C",
            "password": "Password123!",
            "invitation_token": code,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let listed = list_invites(&app, &owner.token, ws_id).await;
    let row = listed.iter().find(|i| i.id == inv.id).unwrap();
    assert_eq!(row.use_count, 3);
    assert_eq!(row.state, rust_core::models::InvitationState::Active);

    // The owner (an admin) using a developer code is refused and keeps the admin role.
    let (status, _) = join_with_code(&app, &owner.token, &code).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, ws_list) = send_json(&app, "GET", "/api/v1/workspaces", Some(&owner.token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let own = ws_list
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == json!(ws_id))
        .expect("owner still in workspace");
    assert_eq!(own["role"], "admin");

    // Registering with an email that already has an account is refused
    // (no session for an existing account without its password).
    let (status, ws_owner_me) = send_json(&app, "GET", "/api/v1/auth/me", Some(&a.token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let a_email = ws_owner_me["email"].as_str().or(ws_owner_me["user"]["email"].as_str()).unwrap().to_string();
    let (status, body) = send_json(
        &app,
        "POST",
        "/api/v1/invitations/accept",
        None,
        json!({
            "email": a_email,
            "name": "Impostor",
            "password": "WrongPassword!",
            "invitation_token": code,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body.get("token").is_none());

    // Deleted codes stop working; people who joined with them stay members.
    let (status, _) = send_json(
        &app,
        "DELETE",
        &format!("/api/v1/workspaces/{ws_id}/invitations/{}", inv.id),
        Some(&owner.token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let d = register_for_test(&app, "reuse_d", "Reuse D").await;
    assert_eq!(join_with_code(&app, &d.token, &code).await.0, StatusCode::BAD_REQUEST);
    let (status, members) =
        send_json(&app, "GET", &format!("/api/v1/workspaces/{ws_id}/members"), Some(&owner.token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(members.as_array().unwrap().len(), 4, "owner + three joiners remain");
    assert!(list_invites(&app, &owner.token, ws_id).await.iter().all(|i| i.id != inv.id));

    // Deleting twice is a 404.
    let (status, _) = send_json(
        &app,
        "DELETE",
        &format!("/api/v1/workspaces/{ws_id}/invitations/{}", inv.id),
        Some(&owner.token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn test_invitation_code_can_be_edited() {
    let (app, pool) = setup_app_with_pool().await;
    let owner = register_for_test(&app, "edit_owner", "Edit Owner").await;
    let ws_id = owner.workspace.unwrap().id;
    let old_code = unique_code("old");
    let new_code = unique_code("new");
    let taken_code = unique_code("taken");

    let res = post_invite(&app, &owner.token, ws_id, json!({ "role": "developer", "code": old_code })).await;
    let inv: InvitationResponse = parse_body(res.into_body()).await;
    let res = post_invite(&app, &owner.token, ws_id, json!({ "role": "developer", "code": taken_code })).await;
    let taken: InvitationResponse = parse_body(res.into_body()).await;
    let uri = format!("/api/v1/workspaces/{ws_id}/invitations/{}", inv.id);

    // Change the code text: old code stops working, new one works.
    let (status, body) = send_json(&app, "PATCH", &uri, Some(&owner.token), json!({ "code": new_code })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let edited: InvitationResponse = serde_json::from_value(body).unwrap();
    assert_eq!(edited.token.as_deref(), Some(new_code.as_str()));
    assert_eq!(edited.role, Role::Developer);
    assert!(edited.updated_at.is_some());
    let j1 = register_for_test(&app, "edit_j1", "Edit J1").await;
    assert_eq!(join_with_code(&app, &j1.token, &old_code).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(join_with_code(&app, &j1.token, &new_code).await.0, StatusCode::OK);

    // A code already used by another invitation is rejected.
    let (status, _) = send_json(&app, "PATCH", &uri, Some(&owner.token), json!({ "code": taken_code })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // Invalid input / nothing to change / past date are rejected.
    for bad in [json!({ "code": "bad code" }), json!({}), json!({ "expires_at": "2020-01-01T00:00:00Z" })] {
        let (status, _) = send_json(&app, "PATCH", &uri, Some(&owner.token), bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    // Expire it, then extend the expiry: it becomes active again.
    sqlx::query!("UPDATE invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1", inv.id)
        .execute(&pool)
        .await
        .unwrap();
    let j2 = register_for_test(&app, "edit_j2", "Edit J2").await;
    assert_eq!(join_with_code(&app, &j2.token, &new_code).await.0, StatusCode::BAD_REQUEST);
    let (status, body) =
        send_json(&app, "PATCH", &uri, Some(&owner.token), json!({ "expires_at": "2099-01-01T00:00:00Z" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let edited: InvitationResponse = serde_json::from_value(body).unwrap();
    assert_eq!(edited.state, rust_core::models::InvitationState::Active);
    assert_eq!(join_with_code(&app, &j2.token, &new_code).await.0, StatusCode::OK);

    // Never expires.
    let (status, body) = send_json(&app, "PATCH", &uri, Some(&owner.token), json!({ "never_expires": true })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["expires_at"].is_null());
    assert_eq!(body["use_count"], 2);

    // Non-admins cannot edit.
    let (status, _) = send_json(&app, "PATCH", &uri, Some(&j1.token), json!({ "never_expires": true })).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Deleted codes can no longer be edited.
    let taken_uri = format!("/api/v1/workspaces/{ws_id}/invitations/{}", taken.id);
    let (status, _) = send_json(&app, "DELETE", &taken_uri, Some(&owner.token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) =
        send_json(&app, "PATCH", &taken_uri, Some(&owner.token), json!({ "code": unique_code("again") })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Unknown invitation id.
    let (status, _) = send_json(
        &app,
        "PATCH",
        &format!("/api/v1/workspaces/{ws_id}/invitations/{}", Uuid::new_v4()),
        Some(&owner.token),
        json!({ "never_expires": true }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
