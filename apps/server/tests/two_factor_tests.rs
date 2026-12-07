use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use chrono::Utc;
use http_body_util::BodyExt;
use rust_core::dto::{AuthResponse, ServerTwoFactorConfig};
use rust_core::totp::{compute_totp_for_step, decode_totp_secret_base32, TOTP_PERIOD_SECS};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use std::sync::Arc;
use tokio::sync::broadcast;
use tower::ServiceExt;
use uuid::Uuid;

async fn setup(cfg: ServerTwoFactorConfig) -> (axum::Router, sqlx::PgPool) {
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
    let state = Arc::new(AppState {
        pool: pool.clone(),
        encryption_key: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
        two_factor_config: cfg,
        tx_ws,
        tx_presence,
        presence: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });
    (create_router(state), pool)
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

fn totp_at_offset(secret_b32: &str, step_offset: i64) -> String {
    let secret = decode_totp_secret_base32(secret_b32).unwrap();
    let now_step = (Utc::now().timestamp() as u64 / TOTP_PERIOD_SECS) as i64;
    compute_totp_for_step(&secret, (now_step + step_offset) as u64).unwrap()
}

#[tokio::test]
async fn test_totp_enroll_login_replay_recovery_lockout_and_disable() {
    let (app, pool) = setup(ServerTwoFactorConfig {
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

    // 6. Valid verify code activates 2FA, returns 10 recovery codes, revokes other sessions
    // Use step_offset = -1 so we still have step 0 and +1 available for subsequent TOTP checks!
    let code_prev = totp_at_offset(&secret, -1);
    let (status, verify_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/verify-setup",
        Some(&auth.token),
        Some(json!({ "code": code_prev })),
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

    // 8. Replaying code_prev (same step as verify-setup) is rejected
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/login/2fa",
        None,
        Some(json!({ "challenge_token": challenge, "code": code_prev })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 9. Fresh TOTP code (step 0) completes login
    let code_now = totp_at_offset(&secret, 0);
    let (status, login_done) = call(
        &app,
        "POST",
        "/api/v1/auth/login/2fa",
        None,
        Some(json!({ "challenge_token": challenge, "code": code_now })),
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

    // Reusing the same recovery code must fail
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

    // 11. Regenerate recovery codes with step +1
    let code_next = totp_at_offset(&secret, 1);
    let (status, regen_res) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/recovery-codes/regenerate",
        Some(&auth.token),
        Some(json!({ "current_password": "password123", "code": code_next })),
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
async fn test_workspace_require_2fa_policy_and_guardrails() {
    let (app, pool) = setup(ServerTwoFactorConfig {
        enabled: true,
        required: false,
    })
    .await;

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
        Some(json!({ "code": totp_at_offset(&admin_secret, -1) })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Admin can now enable require_2fa on the workspace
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

    // Admin cannot disable their own 2FA while workspace requires it
    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/auth/2fa/disable",
        Some(&admin.token),
        Some(json!({ "current_password": "password123", "code": totp_at_offset(&admin_secret, 0) })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Dev without 2FA can still list workspaces and /auth/me, seeing require_2fa = true
    let (status, ws_list) = call(&app, "GET", "/api/v1/workspaces", Some(&dev.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ws_list[0]["require_2fa"], true);

    // Dev without 2FA is blocked from workspace resources with 403 TWO_FACTOR_REQUIRED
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

    // Dev enrolls 2FA -> immediately unblocked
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
        Some(json!({ "code": totp_at_offset(&dev_secret, 0) })),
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
    let (app_off, pool) = setup(ServerTwoFactorConfig {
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
    let (app_req, _) = setup(ServerTwoFactorConfig {
        enabled: true,
        required: true,
    })
    .await;
    let (user_b, _) = register_user(&app_req, "srv-req").await;
    let ws_b = user_b.workspace.as_ref().unwrap().id;

    // Even though workspace.require_2fa is false, server policy blocks access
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
        Some(json!({ "code": totp_at_offset(&secret_b, -1) })),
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
    let (status, _) = call(
        &app_req,
        "POST",
        "/api/v1/auth/2fa/disable",
        Some(&user_b.token),
        Some(json!({ "current_password": "password123", "code": totp_at_offset(&secret_b, 0) })),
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
