use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use futures::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use rust_core::dto::{AuthResponse, ServerTwoFactorConfig};
use rust_core::totp::{compute_totp_for_step, decode_totp_secret_base32, TOTP_PERIOD_SECS};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt;
use uuid::Uuid;

/// Fixed mid-window timestamp (1_700_000_010 % 30 == 10) for deterministic TOTP testing.
const INITIAL_TEST_UNIX_SECS: u64 = 1_700_000_010;

async fn setup(cfg: ServerTwoFactorConfig) -> (axum::Router, sqlx::PgPool, Arc<AtomicU64>) {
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

    let clock = Arc::new(AtomicU64::new(INITIAL_TEST_UNIX_SECS));
    let (tx_ws, _) = broadcast::channel(100);
    let (tx_presence, _) = broadcast::channel(100);
    let (tx_session_revoked, _) = broadcast::channel(100);
    let state = Arc::new(AppState {
        pool: pool.clone(),
        encryption_key: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
        two_factor_config: cfg,
        totp_clock_override: Some(clock.clone()),
        tx_ws,
        tx_presence,
        tx_session_revoked,
        presence: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });
    (create_router(state), pool, clock)
}

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(uri);
    if let Some(t) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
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
    let val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, val)
}

async fn register_user(app: &axum::Router, tag: &str) -> (AuthResponse, String) {
    let email = format!("2fa-{tag}-{}@test.local", Uuid::new_v4());
    let (status, val) = call(
        app,
        "POST",
        "/api/v1/auth/register",
        None,
        Some(json!({
            "email": email,
            "name": format!("User {tag}"),
            "password": "password123",
            "workspace_name": format!("WS {tag}")
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "register failed: {val}");
    let auth: AuthResponse = serde_json::from_value(val).unwrap();
    (auth, email)
}

fn totp_for_clock(secret_b32: &str, clock: &AtomicU64) -> String {
    let secret = decode_totp_secret_base32(secret_b32).unwrap();
    let step = clock.load(Ordering::Relaxed) / TOTP_PERIOD_SECS;
    compute_totp_for_step(&secret, step).unwrap()
}

fn advance_totp_step(clock: &AtomicU64) {
    clock.fetch_add(TOTP_PERIOD_SECS, Ordering::Relaxed);
}

#[tokio::test]
async fn test_totp_enroll_login_replay_recovery_lockout_and_disable() {
    let (app, pool, clock) = setup(ServerTwoFactorConfig {
        enabled: true,
        required: false,
    })
    .await;

    // 1. Public config endpoint reports enabled=true, required=false
    let (status, cfg) = call(&app, "GET", "/api/v1/auth/2fa/config", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cfg["enabled"], true);
    assert_eq!(cfg["required"], false);

    // 2. Register user & create a second session to verify other sessions are revoked on 2FA enable
    let (auth, email) = register_user(&app, "enroll").await;
    assert!(!auth.user.totp_enabled);

    let (status, second_login) = call(
        &app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": email, "password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let second_token = second_login["token"].as_str().unwrap().to_string();

    // 3. Setup rejects wrong password
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&auth.token),
        Some(json!({ "current_password": "wrongpassword" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 4. Setup succeeds and returns secret + otpauth URI + SVG QR
    let (status, setup_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&auth.token),
        Some(json!({ "current_password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "setup failed: {setup_res}");
    let secret = setup_res["secret"].as_str().unwrap().to_string();
    assert!(setup_res["otpauth_uri"].as_str().unwrap().starts_with("otpauth://totp/"));
    assert!(setup_res["qr_svg"].as_str().unwrap().contains("<svg"));

    // 5. Invalid verify code does not activate 2FA
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&auth.token),
        Some(json!({ "code": "000000" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 6. Valid verify code at current deterministic step activates 2FA, returns 10 recovery codes, revokes other sessions
    let enroll_code = totp_for_clock(&secret, &clock);
    let (status, verify_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&auth.token),
        Some(json!({ "code": enroll_code })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "verify-setup failed: {verify_res}");
    let recovery_codes: Vec<String> = verify_res["recovery_codes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(recovery_codes.len(), 10);

    // Second session must be revoked; current session stays valid
    let (status, _) = call(&app, "GET", "/api/v1/auth/me", Some(&second_token), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, me) = call(&app, "GET", "/api/v1/auth/me", Some(&auth.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["user"]["totp_enabled"], true);
    assert_eq!(me["two_factor_config"]["enabled"], true);

    // 7. Login now returns MFA challenge instead of session token
    let (status, login_res) = call(
        &app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": email, "password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(login_res["mfa_required"], true);
    assert!(login_res.get("token").is_none());
    let challenge = login_res["challenge_token"].as_str().unwrap().to_string();

    // 8. Replaying enroll_code at the exact same clock step (still in window) MUST be rejected by replay protection
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/login/2fa",
        None,
        Some(json!({ "challenge_token": challenge, "code": enroll_code })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 9. Advance clock by one 30s step -> fresh TOTP code completes login
    advance_totp_step(&clock);
    let login_code = totp_for_clock(&secret, &clock);
    let (status, login_done) = call(
        &app,
        "POST",
        "/api/v1/auth/login/2fa",
        None,
        Some(json!({ "challenge_token": challenge, "code": login_code })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login/2fa failed: {login_done}");
    assert!(login_done["token"].as_str().is_some());
    assert_eq!(login_done["user"]["totp_enabled"], true);

    // 10. Recovery code login works once and is rejected on second use
    let (_, login_res2) = call(
        &app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": email, "password": "password123" })),
    )
    .await;
    let challenge2 = login_res2["challenge_token"].as_str().unwrap().to_string();
    let (status, rec_login) = call(
        &app,
        "POST",
        "/api/v1/auth/login/2fa",
        None,
        Some(json!({
            "challenge_token": challenge2,
            "code": recovery_codes[0].to_lowercase()
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "recovery login failed: {rec_login}");

    let (_, status_res) = call(&app, "GET", "/api/v1/auth/2fa/status", Some(&auth.token), None).await;
    assert_eq!(status_res["recovery_codes_remaining"], 9);

    // Reusing the same recovery code must fail and lock out after 5 attempts
    let (_, login_res3) = call(
        &app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": email, "password": "password123" })),
    )
    .await;
    let challenge3 = login_res3["challenge_token"].as_str().unwrap().to_string();
    for attempt in 1..=5 {
        let (st, _) = call(
            &app,
            "POST",
            "/api/v1/auth/login/2fa",
            None,
            Some(json!({ "challenge_token": challenge3, "code": recovery_codes[0] })),
        )
        .await;
        if attempt < 5 {
            assert_eq!(st, StatusCode::UNAUTHORIZED);
        } else {
            assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
        }
    }
    // Challenge is now deleted even if we supply an unused recovery code
    let (st, _) = call(
        &app,
        "POST",
        "/api/v1/auth/login/2fa",
        None,
        Some(json!({ "challenge_token": challenge3, "code": recovery_codes[1] })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 11. Advance clock -> regenerate recovery codes with fresh step
    advance_totp_step(&clock);
    let regen_code = totp_for_clock(&secret, &clock);
    let (status, regen_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/recovery-codes/regenerate",
        Some(&auth.token),
        Some(json!({ "current_password": "password123", "code": regen_code })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "regenerate failed: {regen_res}");
    let new_codes: Vec<String> = regen_res["recovery_codes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(new_codes.len(), 10);

    // 12. Disable 2FA using one of the new recovery codes
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/disable",
        Some(&auth.token),
        Some(json!({ "current_password": "password123", "code": new_codes[0] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Normal login works again without challenge
    let (status, normal_login) = call(
        &app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": email, "password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(normal_login["token"].as_str().is_some());
    assert!(normal_login.get("mfa_required").is_none());

    // Cleanup
    sqlx::query!("DELETE FROM users WHERE id = $1", auth.user.id)
        .execute(&pool)
        .await
        .ok();
}

#[tokio::test]
async fn test_workspace_require_2fa_policy_overview_atomic_rename_and_live_ws_eviction() {
    let (app, pool, clock) = setup(ServerTwoFactorConfig {
        enabled: true,
        required: false,
    })
    .await;

    // Bind ephemeral TCP server so we can also test live WebSocket eviction
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_app = app.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app).await;
    });

    let (admin, _) = register_user(&app, "ws-admin").await;
    let ws_id = admin.workspace.as_ref().unwrap().id;

    // Admin without 2FA cannot enable workspace require_2fa
    let (status, body) = call(
        &app,
        "PATCH",
        &format!("/api/v1/workspaces/{ws_id}"),
        Some(&admin.token),
        Some(json!({ "require_2fa": true })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "expected 400, got: {body}");

    // Invite a developer without 2FA
    let (status, inv) = call(
        &app,
        "POST",
        &format!("/api/v1/workspaces/{ws_id}/invitations"),
        Some(&admin.token),
        Some(json!({ "role": "developer" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "invite failed: {inv}");
    let inv_token = inv["token"].as_str().unwrap().to_string();

    let dev_email = format!("2fa-dev-{}@test.local", Uuid::new_v4());
    let (status, dev_res) = call(
        &app,
        "POST",
        "/api/v1/invitations/accept",
        None,
        Some(json!({
            "email": dev_email,
            "name": "Dev No2FA",
            "password": "password123",
            "invitation_token": inv_token
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "accept failed: {dev_res}");
    let dev: AuthResponse = serde_json::from_value(dev_res).unwrap();

    // Open a live workspace WebSocket for the unenrolled dev BEFORE 2FA becomes required
    let ws_url = format!("ws://{addr}/api/v1/workspaces/{ws_id}/ws?token={}", dev.token);
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url)
        .await
        .expect("connect live ws");
    // Drain initial presence_state message
    let first = tokio::time::timeout(Duration::from_secs(2), ws_stream.next())
        .await
        .expect("initial ws message");
    assert!(matches!(first, Some(Ok(Message::Text(_)))));

    // Admin enables 2FA on own account
    let (_, setup_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&admin.token),
        Some(json!({ "current_password": "password123" })),
    )
    .await;
    let admin_secret = setup_res["secret"].as_str().unwrap().to_string();
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&admin.token),
        Some(json!({ "code": totp_for_clock(&admin_secret, &clock) })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Admin enables require_2fa on the workspace
    let (status, ws_updated) = call(
        &app,
        "PATCH",
        &format!("/api/v1/workspaces/{ws_id}"),
        Some(&admin.token),
        Some(json!({ "require_2fa": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update ws failed: {ws_updated}");
    assert_eq!(ws_updated["require_2fa"], true);

    // Live WebSocket of unenrolled dev must be closed with code 4403
    let mut saw_4403 = false;
    for _ in 0..5 {
        match tokio::time::timeout(Duration::from_secs(2), ws_stream.next()).await {
            Ok(Some(Ok(Message::Close(Some(frame))))) => {
                assert_eq!(u16::from(frame.code), 4403);
                saw_4403 = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(saw_4403, "expected live WS to close with 4403 when require_2fa enabled");

    // Rename-only PATCH must preserve require_2fa = true
    let (status, ws_renamed) = call(
        &app,
        "PATCH",
        &format!("/api/v1/workspaces/{ws_id}"),
        Some(&admin.token),
        Some(json!({ "name": "WS Renamed" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ws_renamed["name"], "WS Renamed");
    assert_eq!(ws_renamed["require_2fa"], true);

    // Admin cannot disable their own 2FA while workspace requires it
    advance_totp_step(&clock);
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/disable",
        Some(&admin.token),
        Some(json!({ "current_password": "password123", "code": totp_for_clock(&admin_secret, &clock) })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Dev without 2FA can still list workspaces (discovery), seeing require_2fa = true
    let (status, ws_list) = call(&app, "GET", "/api/v1/workspaces", Some(&dev.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ws_list[0]["require_2fa"], true);

    // Workspace overview MUST omit the 2FA-required workspace for unenrolled dev (no member/activity leak)
    let (status, overviews) = call(
        &app,
        "GET",
        "/api/v1/workspaces/overview",
        Some(&dev.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(overviews.as_array().unwrap().len(), 0);

    // Admin creates a collection, endpoint, and saved response
    let (status, col_res) = call(
        &app,
        "POST",
        &format!("/api/v1/workspaces/{ws_id}/collections"),
        Some(&admin.token),
        Some(json!({ "name": "2FA Col" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create collection failed: {col_res}");
    let col_id = col_res["id"].as_str().unwrap().to_string();

    let (status, ep_res) = call(
        &app,
        "POST",
        &format!("/api/v1/collections/{col_id}/endpoints"),
        Some(&admin.token),
        Some(json!({
            "name": "Secret EP",
            "protocol": "http",
            "config": { "method": "GET", "url": "https://example.com" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create endpoint failed: {ep_res}");
    let ep_id = ep_res["id"].as_str().unwrap().to_string();

    let (status, sr_res) = call(
        &app,
        "PUT",
        &format!("/api/v1/endpoints/{ep_id}/saved-response"),
        Some(&admin.token),
        Some(json!({
            "status_code": 200,
            "response_headers": {},
            "response_body": "{\"secret\":true}",
            "response_time_ms": 12,
            "response_size_bytes": 15
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "put saved-response failed: {sr_res}");

    // Dev without 2FA is blocked from workspace resources AND existing saved responses with 403 TWO_FACTOR_REQUIRED
    let (status, blocked) = call(
        &app,
        "GET",
        &format!("/api/v1/workspaces/{ws_id}/collections"),
        Some(&dev.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(blocked["code"], "TWO_FACTOR_REQUIRED");

    let (status, blocked_sr) = call(
        &app,
        "GET",
        &format!("/api/v1/endpoints/{ep_id}/saved-response"),
        Some(&dev.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(blocked_sr["code"], "TWO_FACTOR_REQUIRED");

    // Admin sees member 2FA status via list_members
    let (status, members) = call(
        &app,
        "GET",
        &format!("/api/v1/workspaces/{ws_id}/members"),
        Some(&admin.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dev_member = members
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["user_id"] == dev.user.id.to_string())
        .unwrap();
    assert_eq!(dev_member["totp_enabled"], false);

    // Dev enrolls 2FA -> immediately unblocked on collections AND overview
    let (_, dev_setup) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&dev.token),
        Some(json!({ "current_password": "password123" })),
    )
    .await;
    let dev_secret = dev_setup["secret"].as_str().unwrap().to_string();
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&dev.token),
        Some(json!({ "code": totp_for_clock(&dev_secret, &clock) })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = call(
        &app,
        "GET",
        &format!("/api/v1/workspaces/{ws_id}/collections"),
        Some(&dev.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, sr_after) = call(
        &app,
        "GET",
        &format!("/api/v1/endpoints/{ep_id}/saved-response"),
        Some(&dev.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sr_after["status_code"], 200);

    let (status, overviews_after) = call(
        &app,
        "GET",
        "/api/v1/workspaces/overview",
        Some(&dev.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(overviews_after.as_array().unwrap().len(), 1);

    // Cleanup
    sqlx::query!("DELETE FROM workspaces WHERE id = $1", ws_id)
        .execute(&pool)
        .await
        .ok();
    sqlx::query!("DELETE FROM users WHERE id IN ($1, $2)", admin.user.id, dev.user.id)
        .execute(&pool)
        .await
        .ok();
}

#[tokio::test]
async fn test_server_2fa_disabled_and_server_2fa_required_modes() {
    // Mode A: API_LAB_2FA_ENABLED=false
    let (app_off, pool, _) = setup(ServerTwoFactorConfig {
        enabled: false,
        required: false,
    })
    .await;
    let (user_a, _) = register_user(&app_off, "srv-off").await;

    let (status, _) = call(
        &app_off,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&user_a.token),
        Some(json!({ "current_password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let ws_a = user_a.workspace.as_ref().unwrap().id;
    let (status, _) = call(
        &app_off,
        "PATCH",
        &format!("/api/v1/workspaces/{ws_a}"),
        Some(&user_a.token),
        Some(json!({ "require_2fa": true })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Mode B: API_LAB_2FA_ENABLED=true, API_LAB_2FA_REQUIRED=true
    let (app_req, _, clock_req) = setup(ServerTwoFactorConfig {
        enabled: true,
        required: true,
    })
    .await;
    let (user_b, _) = register_user(&app_req, "srv-req").await;
    let ws_b = user_b.workspace.as_ref().unwrap().id;

    // Even though workspace.require_2fa is false, server policy blocks access & hides overview
    let (status, blocked) = call(
        &app_req,
        "GET",
        &format!("/api/v1/workspaces/{ws_b}/collections"),
        Some(&user_b.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(blocked["code"], "TWO_FACTOR_REQUIRED");

    let (status, ov_blocked) = call(
        &app_req,
        "GET",
        "/api/v1/workspaces/overview",
        Some(&user_b.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ov_blocked.as_array().unwrap().len(), 0);

    // User can still enroll 2FA and then access the workspace
    let (_, setup_b) = call(
        &app_req,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&user_b.token),
        Some(json!({ "current_password": "password123" })),
    )
    .await;
    let secret_b = setup_b["secret"].as_str().unwrap().to_string();
    let (status, _) = call(
        &app_req,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&user_b.token),
        Some(json!({ "code": totp_for_clock(&secret_b, &clock_req) })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = call(
        &app_req,
        "GET",
        &format!("/api/v1/workspaces/{ws_b}/collections"),
        Some(&user_b.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Cannot disable 2FA when server requires it
    advance_totp_step(&clock_req);
    let (status, _) = call(
        &app_req,
        "POST",
        "/api/v1/auth/2fa/disable",
        Some(&user_b.token),
        Some(json!({ "current_password": "password123", "code": totp_for_clock(&secret_b, &clock_req) })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Cleanup
    sqlx::query!("DELETE FROM workspaces WHERE id IN ($1, $2)", ws_a, ws_b)
        .execute(&pool)
        .await
        .ok();
    sqlx::query!("DELETE FROM users WHERE id IN ($1, $2)", user_a.user.id, user_b.user.id)
        .execute(&pool)
        .await
        .ok();
}

#[tokio::test]
async fn test_enrollment_revokes_other_session_ws_and_collab_sockets_while_keeping_enrolling_session()
{
    let (app, pool, clock) = setup(ServerTwoFactorConfig {
        enabled: true,
        required: false,
    })
    .await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_app = app.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app).await;
    });

    // Session A registers and creates a workflow
    let (sess_a, email) = register_user(&app, "ws-rev").await;
    let ws_id = sess_a.workspace.as_ref().unwrap().id;

    let (status, wf_res) = call(
        &app,
        "POST",
        &format!("/api/v1/workspaces/{ws_id}/workflows"),
        Some(&sess_a.token),
        Some(json!({ "name": "Collab 2FA Test" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create workflow failed: {wf_res}");
    let wf_id = wf_res["id"].as_str().unwrap().to_string();

    // Session B logs in with the same account (password-only before 2FA)
    let (status, sess_b_res) = call(
        &app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": email, "password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let sess_b_token = sess_b_res["token"].as_str().unwrap().to_string();

    // Both Session A and Session B connect workspace WS and workflow collab WS
    let (mut ws_a, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/v1/workspaces/{ws_id}/ws?token={}",
        sess_a.token
    ))
    .await
    .expect("ws_a connect");
    let (mut ws_b, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/v1/workspaces/{ws_id}/ws?token={sess_b_token}"
    ))
    .await
    .expect("ws_b connect");
    let (mut collab_a, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/v1/workflows/{wf_id}/collab?token={}",
        sess_a.token
    ))
    .await
    .expect("collab_a connect");
    let (mut collab_b, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/v1/workflows/{wf_id}/collab?token={sess_b_token}"
    ))
    .await
    .expect("collab_b connect");

    // Drain initial presence_state / Welcome messages
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), ws_a.next()).await,
        Ok(Some(Ok(Message::Text(_))))
    ));
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), ws_b.next()).await,
        Ok(Some(Ok(Message::Text(_))))
    ));
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), collab_a.next()).await,
        Ok(Some(Ok(Message::Text(_))))
    ));
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), collab_b.next()).await,
        Ok(Some(Ok(Message::Text(_))))
    ));

    // Session A enrolls 2FA -> revokes Session B while keeping Session A active
    let (status, setup_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/setup",
        Some(&sess_a.token),
        Some(json!({ "current_password": "password123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let secret = setup_res["secret"].as_str().unwrap().to_string();

    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&sess_a.token),
        Some(json!({ "code": totp_for_clock(&secret, &clock) })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Session B's workspace WS must close immediately with 4401
    let mut ws_b_4401 = false;
    for _ in 0..5 {
        match tokio::time::timeout(Duration::from_secs(2), ws_b.next()).await {
            Ok(Some(Ok(Message::Close(Some(frame))))) => {
                assert_eq!(u16::from(frame.code), 4401);
                ws_b_4401 = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(ws_b_4401, "expected revoked session B workspace WS to close with 4401");

    // Session B's collab WS must also close immediately with 4401
    let mut collab_b_4401 = false;
    for _ in 0..5 {
        match tokio::time::timeout(Duration::from_secs(2), collab_b.next()).await {
            Ok(Some(Ok(Message::Close(Some(frame))))) => {
                assert_eq!(u16::from(frame.code), 4401);
                collab_b_4401 = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(collab_b_4401, "expected revoked session B collab WS to close with 4401");

    // Session A's workspace WS stays alive and still receives workspace events
    let (status, _) = call(
        &app,
        "PATCH",
        &format!("/api/v1/workspaces/{ws_id}"),
        Some(&sess_a.token),
        Some(json!({ "name": "Still Connected" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let mut ws_a_saw_update = false;
    for _ in 0..6 {
        match tokio::time::timeout(Duration::from_secs(2), ws_a.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) if txt.contains("\"entity\":\"workspace\"") => {
                ws_a_saw_update = true;
                break;
            }
            Ok(Some(Ok(Message::Close(frame)))) => {
                panic!("enrolling session A workspace WS should not close: {frame:?}");
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(ws_a_saw_update, "expected enrolling session A workspace WS to stay connected");

    // Session A's collab WS stays alive and responds to an application ping with pong
    collab_a
        .send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("send ping on collab_a");
    let mut saw_pong = false;
    for _ in 0..10 {
        match tokio::time::timeout(Duration::from_secs(2), collab_a.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                    if val.get("type").and_then(|t| t.as_str()) == Some("pong") {
                        saw_pong = true;
                        break;
                    }
                }
            }
            Ok(Some(Ok(Message::Close(frame)))) => {
                panic!("enrolling session A collab WS should not close: {frame:?}");
            }
            Ok(Some(Err(err))) => panic!("enrolling session A collab WS errored: {err}"),
            Ok(None) => panic!("enrolling session A collab WS reached EOF before pong"),
            Err(_) => panic!("timed out waiting for pong on enrolling session A collab WS"),
            Ok(Some(Ok(_))) => continue,
        }
    }
    assert!(saw_pong, "expected application pong on enrolling session A collab WS");

    // Cleanup
    sqlx::query!("DELETE FROM workspaces WHERE id = $1", ws_id)
        .execute(&pool)
        .await
        .ok();
    sqlx::query!("DELETE FROM users WHERE id = $1", sess_a.user.id)
        .execute(&pool)
        .await
        .ok();
}
