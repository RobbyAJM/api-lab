use axum::extract::State;
use axum::Json;
use chrono::{Duration, Utc};
use rust_core::crypto::{
    decrypt_aes_gcm, encrypt_aes_gcm, generate_token_hex, hash_token_sha256, verify_password,
};
use rust_core::dto::{
    AuthResponse, ServerTwoFactorConfig, TwoFactorDisableDto, TwoFactorRecoveryCodesResponse,
    TwoFactorRegenerateCodesDto, TwoFactorSetupDto, TwoFactorSetupResponse,
    TwoFactorStatusResponse, TwoFactorVerifySetupDto, UserSummary, VerifyLogin2faDto,
    WorkspaceSummary,
};
use rust_core::models::Role;
use rust_core::totp::{
    build_otpauth_uri, generate_recovery_codes, generate_totp_secret_base32,
    normalize_recovery_code, render_qr_svg, verify_totp_code, RECOVERY_CODE_COUNT, TOTP_ISSUER,
};
use serde_json::json;

use crate::error::ApiError;
use crate::middleware::auth::AuthUser;
use crate::state::{SessionRevocationEvent, SharedState};

pub const MFA_CHALLENGE_TTL_MINUTES: i64 = 5;
pub const MFA_CHALLENGE_MAX_ATTEMPTS: i32 = 5;

fn ensure_server_2fa_enabled(state: &SharedState) -> Result<(), ApiError> {
    if !state.two_factor_config.enabled {
        return Err(ApiError::Forbidden(
            "two-factor authentication is disabled on this server".into(),
        ));
    }
    Ok(())
}

pub async fn get_config(
    State(state): State<SharedState>,
) -> Json<ServerTwoFactorConfig> {
    Json(state.two_factor_config)
}

pub async fn get_status(
    auth: AuthUser,
    State(state): State<SharedState>,
) -> Result<Json<TwoFactorStatusResponse>, ApiError> {
    let user_row = sqlx::query!(
        r#"
        SELECT totp_enabled, totp_enabled_at
        FROM users
        WHERE id = $1
        "#,
        auth.user.id
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let remaining = sqlx::query_scalar!(
        r#"
        SELECT COUNT(*) AS "count!"
        FROM user_recovery_codes
        WHERE user_id = $1 AND used_at IS NULL
        "#,
        auth.user.id
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let required_by_workspaces = sqlx::query_scalar!(
        r#"
        SELECT w.name
        FROM workspace_members wm
        JOIN workspaces w ON w.id = wm.workspace_id
        WHERE wm.user_id = $1 AND w.require_2fa = TRUE
        ORDER BY w.name ASC
        "#,
        auth.user.id
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(TwoFactorStatusResponse {
        server_enabled: state.two_factor_config.enabled,
        server_required: state.two_factor_config.required,
        enabled: user_row.totp_enabled,
        enabled_at: user_row.totp_enabled_at,
        recovery_codes_remaining: remaining,
        required_by_workspaces,
    }))
}

pub async fn setup(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<TwoFactorSetupDto>,
) -> Result<Json<TwoFactorSetupResponse>, ApiError> {
    ensure_server_2fa_enabled(&state)?;

    let valid_pwd = verify_password(&dto.current_password, &auth.user.password_hash)?;
    if !valid_pwd {
        return Err(ApiError::Unauthorized("invalid password".into()));
    }

    if auth.user.totp_enabled {
        return Err(ApiError::Conflict(
            "two-factor authentication is already enabled".into(),
        ));
    }

    let secret = generate_totp_secret_base32();
    let otpauth_uri = build_otpauth_uri(TOTP_ISSUER, &auth.user.email, &secret)?;
    let qr_svg = render_qr_svg(&otpauth_uri)?;
    let encrypted = encrypt_aes_gcm(&secret, &state.encryption_key)?;

    sqlx::query!(
        r#"
        UPDATE users
        SET totp_secret_encrypted = $1, updated_at = NOW()
        WHERE id = $2 AND totp_enabled = FALSE
        "#,
        encrypted,
        auth.user.id
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(TwoFactorSetupResponse {
        secret,
        otpauth_uri,
        qr_svg,
    }))
}

pub async fn verify_setup(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<TwoFactorVerifySetupDto>,
) -> Result<Json<TwoFactorRecoveryCodesResponse>, ApiError> {
    ensure_server_2fa_enabled(&state)?;

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let row = sqlx::query!(
        r#"
        SELECT totp_enabled, totp_secret_encrypted
        FROM users
        WHERE id = $1
        FOR UPDATE
        "#,
        auth.user.id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Revalidate the initiating session after locking the user row so a concurrent
    // password reset or logout cannot be raced to activate a pending factor.
    let session_active = sqlx::query_scalar!(
        "SELECT id FROM sessions WHERE id = $1 AND user_id = $2 AND expires_at > NOW()",
        auth.session_id,
        auth.user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?;
    if session_active.is_none() {
        return Err(ApiError::Unauthorized("invalid or expired session".into()));
    }

    if row.totp_enabled {
        return Err(ApiError::Conflict(
            "two-factor authentication is already enabled".into(),
        ));
    }

    let encrypted = row.totp_secret_encrypted.ok_or_else(|| {
        ApiError::BadRequest("two-factor setup has not been started".into())
    })?;
    let secret = decrypt_aes_gcm(&encrypted, &state.encryption_key)?;

    let matched_step = verify_totp_code(&secret, &dto.code, state.unix_now_secs(), None)?
        .ok_or_else(|| ApiError::BadRequest("invalid verification code".into()))?;

    sqlx::query!(
        r#"
        UPDATE users
        SET totp_enabled = TRUE,
            totp_enabled_at = NOW(),
            totp_last_used_step = $1,
            updated_at = NOW()
        WHERE id = $2
        "#,
        matched_step,
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    sqlx::query!(
        "DELETE FROM user_recovery_codes WHERE user_id = $1",
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let recovery_codes = generate_recovery_codes(RECOVERY_CODE_COUNT);
    for code in &recovery_codes {
        let code_hash = hash_token_sha256(&normalize_recovery_code(code));
        sqlx::query!(
            r#"
            INSERT INTO user_recovery_codes (user_id, code_hash)
            VALUES ($1, $2)
            "#,
            auth.user.id,
            code_hash
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
    }

    // Revoke all other sessions when activating 2FA; keep the current session active.
    let revoked_session_ids = sqlx::query_scalar!(
        "DELETE FROM sessions WHERE user_id = $1 AND id != $2 RETURNING id",
        auth.user.id,
        auth.session_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    if !revoked_session_ids.is_empty() {
        let _ = state
            .tx_session_revoked
            .send(SessionRevocationEvent::from_ids(revoked_session_ids));
    }

    Ok(Json(TwoFactorRecoveryCodesResponse { recovery_codes }))
}

pub async fn verify_login(
    State(state): State<SharedState>,
    Json(dto): Json<VerifyLogin2faDto>,
) -> Result<Json<AuthResponse>, ApiError> {
    ensure_server_2fa_enabled(&state)?;

    let raw_token = dto.challenge_token.trim();
    if raw_token.is_empty() {
        return Err(ApiError::BadRequest("missing challenge token".into()));
    }
    let token_hash = hash_token_sha256(raw_token);

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    // Look up the challenge owner without locking first, then lock `users` before
    // `mfa_challenges` so lock order matches `reset_password` and `disable` (avoiding deadlocks).
    let challenge_user_id = sqlx::query_scalar!(
        "SELECT user_id FROM mfa_challenges WHERE token_hash = $1",
        token_hash
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Unauthorized("invalid or expired 2FA challenge".into()))?;

    let user = sqlx::query!(
        r#"
        SELECT id, email, name, role, theme, avatar, totp_enabled, totp_secret_encrypted, totp_last_used_step
        FROM users
        WHERE id = $1
        FOR UPDATE
        "#,
        challenge_user_id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let challenge = sqlx::query!(
        r#"
        SELECT id, user_id, attempts, expires_at
        FROM mfa_challenges
        WHERE token_hash = $1 AND user_id = $2
        FOR UPDATE
        "#,
        token_hash,
        user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Unauthorized("invalid or expired 2FA challenge".into()))?;

    if challenge.expires_at <= Utc::now() {
        sqlx::query!("DELETE FROM mfa_challenges WHERE id = $1", challenge.id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::Database)?;
        tx.commit().await.map_err(ApiError::Database)?;
        return Err(ApiError::Unauthorized(
            "2FA challenge has expired; please sign in again".into(),
        ));
    }

    let secret_enc = match (user.totp_enabled, user.totp_secret_encrypted) {
        (true, Some(enc)) => enc,
        _ => {
            sqlx::query!("DELETE FROM mfa_challenges WHERE id = $1", challenge.id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::Database)?;
            tx.commit().await.map_err(ApiError::Database)?;
            return Err(ApiError::Unauthorized(
                "two-factor authentication is not active for this account".into(),
            ));
        }
    };

    let secret = decrypt_aes_gcm(&secret_enc, &state.encryption_key)?;
    let mut verified = false;

    if let Some(matched_step) =
        verify_totp_code(&secret, &dto.code, state.unix_now_secs(), user.totp_last_used_step)?
    {
        sqlx::query!(
            "UPDATE users SET totp_last_used_step = $1, updated_at = NOW() WHERE id = $2",
            matched_step,
            user.id
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
        verified = true;
    } else {
        let norm = normalize_recovery_code(&dto.code);
        if !norm.is_empty() {
            let code_hash = hash_token_sha256(&norm);
            let used = sqlx::query!(
                r#"
                UPDATE user_recovery_codes
                SET used_at = NOW()
                WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
                RETURNING id
                "#,
                user.id,
                code_hash
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::Database)?;

            if used.is_some() {
                verified = true;
            }
        }
    }

    if !verified {
        let next_attempts = challenge.attempts + 1;
        if next_attempts >= MFA_CHALLENGE_MAX_ATTEMPTS {
            sqlx::query!("DELETE FROM mfa_challenges WHERE id = $1", challenge.id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::Database)?;
            tx.commit().await.map_err(ApiError::Database)?;
            return Err(ApiError::TooManyRequests(
                "too many failed 2FA attempts; please sign in again".into(),
            ));
        }

        sqlx::query!(
            "UPDATE mfa_challenges SET attempts = $1 WHERE id = $2",
            next_attempts,
            challenge.id
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
        tx.commit().await.map_err(ApiError::Database)?;
        return Err(ApiError::Unauthorized("invalid authentication code".into()));
    }

    // Consume the challenge and issue a regular session
    sqlx::query!("DELETE FROM mfa_challenges WHERE id = $1", challenge.id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;

    let ws = sqlx::query!(
        r#"
        SELECT w.id, w.name, wm.role, w.require_2fa
        FROM workspace_members wm
        JOIN workspaces w ON wm.workspace_id = w.id
        WHERE wm.user_id = $1
        ORDER BY wm.created_at ASC
        LIMIT 1
        "#,
        user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let workspace_summary = ws.and_then(|w| {
        Role::from_str_opt(&w.role).map(|role| WorkspaceSummary {
            id: w.id,
            name: w.name,
            role,
            require_2fa: w.require_2fa,
        })
    });

    let session_token = generate_token_hex();
    let sess_token_hash = hash_token_sha256(&session_token);
    let expires_at = Utc::now() + Duration::days(30);

    sqlx::query!(
        r#"
        INSERT INTO sessions (user_id, token_hash, expires_at)
        VALUES ($1, $2, $3)
        "#,
        user.id,
        sess_token_hash,
        expires_at
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    Ok(Json(AuthResponse {
        token: session_token,
        user: UserSummary {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            theme: user.theme,
            avatar: user.avatar,
            totp_enabled: true,
        },
        workspace: workspace_summary,
    }))
}

pub async fn disable(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<TwoFactorDisableDto>,
) -> Result<Json<serde_json::Value>, ApiError> {
    ensure_server_2fa_enabled(&state)?;

    let valid_pwd = verify_password(&dto.current_password, &auth.user.password_hash)?;
    if !valid_pwd {
        return Err(ApiError::Unauthorized("invalid password".into()));
    }

    if state.two_factor_config.required {
        return Err(ApiError::Conflict(
            "two-factor authentication is required by this server and cannot be disabled".into(),
        ));
    }

    // Lock the user row before checking workspace 2FA requirements so this serializes
    // against an admin concurrently enabling `workspaces.require_2fa`.
    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let row = sqlx::query!(
        r#"
        SELECT totp_enabled, totp_secret_encrypted, totp_last_used_step
        FROM users
        WHERE id = $1
        FOR UPDATE
        "#,
        auth.user.id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let session_active = sqlx::query_scalar!(
        "SELECT id FROM sessions WHERE id = $1 AND user_id = $2 AND expires_at > NOW()",
        auth.session_id,
        auth.user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?;
    if session_active.is_none() {
        return Err(ApiError::Unauthorized("invalid or expired session".into()));
    }

    let requiring_workspaces = sqlx::query_scalar!(
        r#"
        SELECT w.name
        FROM workspace_members wm
        JOIN workspaces w ON w.id = wm.workspace_id
        WHERE wm.user_id = $1 AND w.require_2fa = TRUE
        ORDER BY w.name ASC
        "#,
        auth.user.id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    if !requiring_workspaces.is_empty() {
        return Err(ApiError::Conflict(format!(
            "cannot disable 2FA while you belong to workspace(s) that require it: {}",
            requiring_workspaces.join(", ")
        )));
    }

    let secret_enc = match (row.totp_enabled, row.totp_secret_encrypted) {
        (true, Some(enc)) => enc,
        _ => {
            return Err(ApiError::BadRequest(
                "two-factor authentication is not enabled".into(),
            ))
        }
    };

    let secret = decrypt_aes_gcm(&secret_enc, &state.encryption_key)?;
    let mut verified = verify_totp_code(
        &secret,
        &dto.code,
        state.unix_now_secs(),
        row.totp_last_used_step,
    )?
    .is_some();

    if !verified {
        let norm = normalize_recovery_code(&dto.code);
        if !norm.is_empty() {
            let code_hash = hash_token_sha256(&norm);
            let used = sqlx::query!(
                r#"
                SELECT id FROM user_recovery_codes
                WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
                "#,
                auth.user.id,
                code_hash
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::Database)?;
            if used.is_some() {
                verified = true;
            }
        }
    }

    if !verified {
        return Err(ApiError::Unauthorized("invalid authentication code".into()));
    }

    sqlx::query!(
        r#"
        UPDATE users
        SET totp_enabled = FALSE,
            totp_secret_encrypted = NULL,
            totp_enabled_at = NULL,
            totp_last_used_step = NULL,
            updated_at = NOW()
        WHERE id = $1
        "#,
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    sqlx::query!(
        "DELETE FROM user_recovery_codes WHERE user_id = $1",
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    sqlx::query!(
        "DELETE FROM mfa_challenges WHERE user_id = $1",
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    Ok(Json(json!({ "message": "two-factor authentication disabled" })))
}

pub async fn regenerate_recovery_codes(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<TwoFactorRegenerateCodesDto>,
) -> Result<Json<TwoFactorRecoveryCodesResponse>, ApiError> {
    ensure_server_2fa_enabled(&state)?;

    let valid_pwd = verify_password(&dto.current_password, &auth.user.password_hash)?;
    if !valid_pwd {
        return Err(ApiError::Unauthorized("invalid password".into()));
    }

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let row = sqlx::query!(
        r#"
        SELECT totp_enabled, totp_secret_encrypted, totp_last_used_step
        FROM users
        WHERE id = $1
        FOR UPDATE
        "#,
        auth.user.id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let session_active = sqlx::query_scalar!(
        "SELECT id FROM sessions WHERE id = $1 AND user_id = $2 AND expires_at > NOW()",
        auth.session_id,
        auth.user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?;
    if session_active.is_none() {
        return Err(ApiError::Unauthorized("invalid or expired session".into()));
    }

    let secret_enc = match (row.totp_enabled, row.totp_secret_encrypted) {
        (true, Some(enc)) => enc,
        _ => {
            return Err(ApiError::BadRequest(
                "two-factor authentication is not enabled".into(),
            ))
        }
    };

    let secret = decrypt_aes_gcm(&secret_enc, &state.encryption_key)?;
    let matched_step =
        verify_totp_code(&secret, &dto.code, state.unix_now_secs(), row.totp_last_used_step)?
            .ok_or_else(|| ApiError::Unauthorized("invalid authentication code".into()))?;

    sqlx::query!(
        "UPDATE users SET totp_last_used_step = $1, updated_at = NOW() WHERE id = $2",
        matched_step,
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    sqlx::query!(
        "DELETE FROM user_recovery_codes WHERE user_id = $1",
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let recovery_codes = generate_recovery_codes(RECOVERY_CODE_COUNT);
    for code in &recovery_codes {
        let code_hash = hash_token_sha256(&normalize_recovery_code(code));
        sqlx::query!(
            r#"
            INSERT INTO user_recovery_codes (user_id, code_hash)
            VALUES ($1, $2)
            "#,
            auth.user.id,
            code_hash
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
    }

    tx.commit().await.map_err(ApiError::Database)?;

    Ok(Json(TwoFactorRecoveryCodesResponse { recovery_codes }))
}
