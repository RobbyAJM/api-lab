use axum::extract::State;
use axum::Json;
use chrono::{Duration, Utc};
use rust_core::crypto::{
    generate_default_avatar, generate_token_hex, hash_password, hash_token_sha256, verify_password,
};
use rust_core::dto::{
    AuthResponse, ForgotPasswordDto, LoginDto, LoginResponse, MfaChallengeResponse,
    NotificationItem, PresenceEvent, RegisterDto, ResetPasswordDto, ServerTwoFactorConfig,
    UpdateProfileDto, UpdateThemeDto, UserSummary, WorkspaceSummary,
};
use rust_core::models::{Role, User};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::error::ApiError;
use crate::handlers::two_factor::MFA_CHALLENGE_TTL_MINUTES;
use crate::middleware::auth::AuthUser;
use crate::state::{SessionRevocationEvent, SharedState};

#[derive(Debug, Deserialize)]
pub struct BootstrapRegisterDto {
    pub email: String,
    pub name: String,
    pub password: String,
    pub workspace_name: Option<String>,
}

pub async fn register(
    State(state): State<SharedState>,
    Json(dto): Json<BootstrapRegisterDto>,
) -> Result<Json<AuthResponse>, ApiError> {
    let email = dto.email.trim().to_lowercase();
    if email.is_empty() || !email.contains('@') {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    if dto.name.trim().is_empty() {
        return Err(ApiError::BadRequest("name cannot be empty".into()));
    }
    if dto.password.len() < 8 {
        return Err(ApiError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }

    // Check if user exists
    let existing = sqlx::query!("SELECT id FROM users WHERE email = $1", email)
        .fetch_optional(&state.pool)
        .await
        .map_err(ApiError::Database)?;
    if existing.is_some() {
        return Err(ApiError::Conflict("user with this email already exists".into()));
    }

    let password_hash = hash_password(&dto.password)?;
    let user_id = Uuid::new_v4();
    let avatar = generate_default_avatar();

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    // Create user
    sqlx::query!(
        r#"
        INSERT INTO users (id, email, name, password_hash, role, avatar)
        VALUES ($1, $2, $3, $4, 'admin', $5)
        "#,
        user_id,
        email,
        dto.name.trim(),
        password_hash,
        avatar
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Create default workspace for new user
    let workspace_id = Uuid::new_v4();
    let ws_name = dto
        .workspace_name
        .unwrap_or_else(|| format!("{}'s Workspace", dto.name.trim()));

    sqlx::query!(
        r#"
        INSERT INTO workspaces (id, name)
        VALUES ($1, $2)
        "#,
        workspace_id,
        ws_name
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Add user as admin to workspace
    sqlx::query!(
        r#"
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES ($1, $2, 'admin')
        "#,
        workspace_id,
        user_id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Create session
    let session_token = generate_token_hex();
    let token_hash = hash_token_sha256(&session_token);
    let expires_at = Utc::now() + Duration::days(30);

    sqlx::query!(
        r#"
        INSERT INTO sessions (user_id, token_hash, expires_at)
        VALUES ($1, $2, $3)
        "#,
        user_id,
        token_hash,
        expires_at
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    Ok(Json(AuthResponse {
        token: session_token,
        user: UserSummary {
            id: user_id,
            email,
            name: dto.name.trim().to_string(),
            role: "admin".into(),
            theme: "api-lab".into(),
            avatar,
            totp_enabled: false,
        },
        workspace: Some(WorkspaceSummary {
            id: workspace_id,
            name: ws_name,
            role: Role::Admin,
            require_2fa: false,
        }),
    }))
}

pub async fn accept_invitation(
    State(state): State<SharedState>,
    Json(dto): Json<RegisterDto>,
) -> Result<Json<AuthResponse>, ApiError> {
    let email = dto.email.trim().to_lowercase();
    if email.is_empty() || !email.contains('@') {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    if dto.name.trim().is_empty() {
        return Err(ApiError::BadRequest("name cannot be empty".into()));
    }
    if dto.password.len() < 8 {
        return Err(ApiError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }

    let token_hash = hash_token_sha256(dto.invitation_token.trim());

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    // Validate invitation
    let invite = sqlx::query!(
        r#"
        SELECT id, workspace_id, inviter_id, role, expires_at, status
        FROM invitations
        WHERE token_hash = $1
        FOR UPDATE
        "#,
        token_hash
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::BadRequest("invalid or expired invitation".into()))?;

    if invite.status != "pending" || invite.expires_at.map_or(false, |exp| exp <= Utc::now()) {
        return Err(ApiError::BadRequest("invitation has expired or is no longer valid".into()));
    }

    let assigned_role = Role::from_str_opt(&invite.role)
        .ok_or_else(|| ApiError::Internal("corrupted invitation role".into()))?;

    // This endpoint registers a new account. An existing account must sign in
    // first and join with the code; otherwise anyone holding a (reusable) code
    // could open a session for any registered email without its password.
    let existing_user = sqlx::query_scalar!("SELECT id FROM users WHERE email = $1", email)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
    if existing_user.is_some() {
        return Err(ApiError::Conflict(
            "an account with this email already exists; sign in, then join the workspace with this code".into(),
        ));
    }

    let user_id = Uuid::new_v4();
    let password_hash = hash_password(&dto.password)?;
    let avatar = generate_default_avatar();
    sqlx::query!(
        r#"
        INSERT INTO users (id, email, name, password_hash, role, avatar)
        VALUES ($1, $2, $3, $4, $5, $6)
        "#,
        user_id,
        email,
        dto.name.trim(),
        password_hash,
        assigned_role.as_str(),
        avatar
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Add user to workspace
    sqlx::query!(
        r#"
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES ($1, $2, $3)
        "#,
        invite.workspace_id,
        user_id,
        assigned_role.as_str()
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Codes are reusable: record who joined instead of closing the code.
    crate::handlers::workspaces::record_invitation_redemption(&mut tx, invite.id, user_id).await?;

    // Fetch workspace name
    let ws = sqlx::query!(
        "SELECT name, require_2fa FROM workspaces WHERE id = $1",
        invite.workspace_id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Create notification for inviter
    let notif_title = "Team member joined";
    let notif_message = format!("{} accepted your invitation to join {}", dto.name.trim(), ws.name);
    let notif_row = sqlx::query!(
        r#"
        INSERT INTO notifications (user_id, workspace_id, title, message, category)
        VALUES ($1, $2, $3, $4, 'direct')
        RETURNING id, user_id, workspace_id, title, message, category, read, created_at
        "#,
        invite.inviter_id,
        invite.workspace_id,
        notif_title,
        notif_message
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Create session
    let session_token = generate_token_hex();
    let sess_token_hash = hash_token_sha256(&session_token);
    let expires_at = Utc::now() + Duration::days(30);

    sqlx::query!(
        r#"
        INSERT INTO sessions (user_id, token_hash, expires_at)
        VALUES ($1, $2, $3)
        "#,
        user_id,
        sess_token_hash,
        expires_at
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    let notif_item = NotificationItem {
        id: notif_row.id,
        user_id: notif_row.user_id,
        workspace_id: notif_row.workspace_id,
        title: notif_row.title,
        message: notif_row.message,
        category: notif_row.category,
        read: notif_row.read,
        created_at: notif_row.created_at,
    };
    let _ = state.tx_presence.send(PresenceEvent::Notification {
        workspace_id: invite.workspace_id,
        notification: serde_json::to_value(&notif_item).unwrap_or_default(),
    });

    Ok(Json(AuthResponse {
        token: session_token,
        user: UserSummary {
            id: user_id,
            email,
            name: dto.name.trim().to_string(),
            role: assigned_role.as_str().into(),
            theme: "api-lab".into(),
            avatar,
            totp_enabled: false,
        },
        workspace: Some(WorkspaceSummary {
            id: invite.workspace_id,
            name: ws.name,
            role: assigned_role,
            require_2fa: ws.require_2fa,
        }),
    }))
}

pub async fn login(
    State(state): State<SharedState>,
    Json(dto): Json<LoginDto>,
) -> Result<Json<LoginResponse>, ApiError> {
    let email = dto.email.trim().to_lowercase();
    let user = sqlx::query_as!(
        User,
        r#"
        SELECT id, email, name, password_hash, role, theme, avatar, totp_enabled, created_at, updated_at
        FROM users
        WHERE email = $1
        "#,
        email
    )
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Unauthorized("invalid email or password".into()))?;

    let valid = verify_password(&dto.password, &user.password_hash)?;
    if !valid {
        return Err(ApiError::Unauthorized("invalid email or password".into()));
    }

    // Serialize session/challenge issuance against concurrent 2FA enrollment and password resets.
    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let locked_user = sqlx::query_as!(
        User,
        r#"
        SELECT id, email, name, password_hash, role, theme, avatar, totp_enabled, created_at, updated_at
        FROM users
        WHERE id = $1
        FOR UPDATE
        "#,
        user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Unauthorized("invalid email or password".into()))?;

    if locked_user.password_hash != user.password_hash {
        return Err(ApiError::Unauthorized("invalid email or password".into()));
    }

    // If 2FA is enabled on the server and active on the account, issue a short-lived MFA challenge.
    if state.two_factor_config.enabled && locked_user.totp_enabled {
        let challenge_token = generate_token_hex();
        let challenge_hash = hash_token_sha256(&challenge_token);
        let expires_at = Utc::now() + Duration::minutes(MFA_CHALLENGE_TTL_MINUTES);

        sqlx::query!(
            r#"
            INSERT INTO mfa_challenges (user_id, token_hash, expires_at)
            VALUES ($1, $2, $3)
            "#,
            locked_user.id,
            challenge_hash,
            expires_at
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;

        tx.commit().await.map_err(ApiError::Database)?;

        return Ok(Json(LoginResponse::MfaChallenge(MfaChallengeResponse {
            mfa_required: true,
            challenge_token,
            expires_at,
        })));
    }

    // Get primary workspace
    let ws = sqlx::query!(
        r#"
        SELECT w.id, w.name, wm.role, w.require_2fa
        FROM workspace_members wm
        JOIN workspaces w ON wm.workspace_id = w.id
        WHERE wm.user_id = $1
        ORDER BY wm.created_at ASC
        LIMIT 1
        "#,
        locked_user.id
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
    let token_hash = hash_token_sha256(&session_token);
    let expires_at = Utc::now() + Duration::days(30);

    sqlx::query!(
        r#"
        INSERT INTO sessions (user_id, token_hash, expires_at)
        VALUES ($1, $2, $3)
        "#,
        locked_user.id,
        token_hash,
        expires_at
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    Ok(Json(LoginResponse::Authenticated(AuthResponse {
        token: session_token,
        user: UserSummary {
            id: locked_user.id,
            email: locked_user.email,
            name: locked_user.name,
            role: locked_user.role,
            theme: locked_user.theme,
            avatar: locked_user.avatar,
            totp_enabled: locked_user.totp_enabled,
        },
        workspace: workspace_summary,
    })))
}

pub async fn logout(
    auth: AuthUser,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    sqlx::query!(
        "DELETE FROM sessions WHERE id = $1",
        auth.session_id
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state
        .tx_session_revoked
        .send(SessionRevocationEvent::single(auth.session_id));

    Ok(Json(json!({ "message": "logged out successfully" })))
}

pub async fn forgot_password(
    State(state): State<SharedState>,
    Json(dto): Json<ForgotPasswordDto>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let email = dto.email.trim().to_lowercase();
    let user_opt = sqlx::query!("SELECT id FROM users WHERE email = $1", email)
        .fetch_optional(&state.pool)
        .await
        .map_err(ApiError::Database)?;

    if let Some(user) = user_opt {
        let token = generate_token_hex();
        let token_hash = hash_token_sha256(&token);
        let expires_at = Utc::now() + Duration::hours(1);

        sqlx::query!(
            r#"
            INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
            VALUES ($1, $2, $3)
            "#,
            user.id,
            token_hash,
            expires_at
        )
        .execute(&state.pool)
        .await
        .map_err(ApiError::Database)?;

        // Dev mode inspection method: log to stdout
        tracing::info!(
            "[DEV-MAILER] Password reset link for {}: http://localhost:5173/reset-password?token={}",
            email,
            token
        );
        println!(
            "======================================================================\n\
            [DEV PASSWORD RESET]\n\
            Email: {}\n\
            Reset Token: {}\n\
            Reset Link: http://localhost:5173/reset-password?token={}\n\
            ======================================================================",
            email, token, token
        );
    }

    // Always return generic success to avoid email enumeration
    Ok(Json(json!({
        "message": "if the email is registered, a password reset link has been generated"
    })))
}

pub async fn reset_password(
    State(state): State<SharedState>,
    Json(dto): Json<ResetPasswordDto>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if dto.new_password.len() < 8 {
        return Err(ApiError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }

    let token_hash = hash_token_sha256(&dto.token);

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let record = sqlx::query!(
        r#"
        SELECT id, user_id, expires_at, used_at
        FROM password_reset_tokens
        WHERE token_hash = $1
        FOR UPDATE
        "#,
        token_hash
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::BadRequest("invalid or expired reset token".into()))?;

    if record.used_at.is_some() || record.expires_at <= Utc::now() {
        return Err(ApiError::BadRequest("token has expired or already been used".into()));
    }

    let new_hash = hash_password(&dto.new_password)?;

    // Update password and discard any unverified pending TOTP setup secret so a
    // pre-reset session cannot finalize enrollment after account recovery.
    sqlx::query!(
        r#"
        UPDATE users
        SET password_hash = $1,
            totp_secret_encrypted = CASE WHEN totp_enabled THEN totp_secret_encrypted ELSE NULL END,
            updated_at = NOW()
        WHERE id = $2
        "#,
        new_hash,
        record.user_id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    sqlx::query!(
        "UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1",
        record.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Invalidate all existing sessions and pending MFA challenges
    let revoked_session_ids = sqlx::query_scalar!(
        "DELETE FROM sessions WHERE user_id = $1 RETURNING id",
        record.user_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::Database)?;
    sqlx::query!("DELETE FROM mfa_challenges WHERE user_id = $1", record.user_id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    if !revoked_session_ids.is_empty() {
        let _ = state
            .tx_session_revoked
            .send(SessionRevocationEvent::from_ids(revoked_session_ids));
    }

    Ok(Json(json!({ "message": "password reset successfully" })))
}

#[derive(Serialize)]
pub struct MeResponse {
    pub user: UserSummary,
    pub workspaces: Vec<WorkspaceSummary>,
    pub two_factor_config: ServerTwoFactorConfig,
}

pub async fn get_me(
    auth: AuthUser,
    State(state): State<SharedState>,
) -> Result<Json<MeResponse>, ApiError> {
    let rows = sqlx::query!(
        r#"
        SELECT w.id, w.name, wm.role, w.require_2fa
        FROM workspace_members wm
        JOIN workspaces w ON wm.workspace_id = w.id
        WHERE wm.user_id = $1
        ORDER BY w.name ASC
        "#,
        auth.user.id
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let workspaces = rows
        .into_iter()
        .filter_map(|r| {
            Role::from_str_opt(&r.role).map(|role| WorkspaceSummary {
                id: r.id,
                name: r.name,
                role,
                require_2fa: r.require_2fa,
            })
        })
        .collect();

    Ok(Json(MeResponse {
        user: UserSummary {
            id: auth.user.id,
            email: auth.user.email,
            name: auth.user.name,
            role: auth.user.role,
            theme: auth.user.theme,
            avatar: auth.user.avatar,
            totp_enabled: auth.user.totp_enabled,
        },
        workspaces,
        two_factor_config: state.two_factor_config,
    }))
}

pub async fn update_theme(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateThemeDto>,
) -> Result<Json<UserSummary>, ApiError> {
    let theme = dto.theme.trim();
    if theme.is_empty() || theme.len() > 64 {
        return Err(ApiError::BadRequest("invalid theme identifier".into()));
    }

    let updated = sqlx::query!(
        r#"
        UPDATE users
        SET theme = $1, updated_at = NOW()
        WHERE id = $2
        RETURNING id, email, name, role, theme, avatar, totp_enabled
        "#,
        theme,
        auth.user.id
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(UserSummary {
        id: updated.id,
        email: updated.email,
        name: updated.name,
        role: updated.role,
        theme: updated.theme,
        avatar: updated.avatar,
        totp_enabled: updated.totp_enabled,
    }))
}

/// Upper bound for a stored avatar: a DiceBear 11 config as JSON (style +
/// render options). Mirrors `MAX_AVATAR_CONFIG_BYTES` in the desktop client.
pub const MAX_AVATAR_BYTES: usize = 8 * 1024;

/// Rejects avatar payloads that are too large or contain control characters.
/// The content is opaque to the server; clients parse and render it.
pub fn validate_avatar(avatar: &str) -> Result<(), ApiError> {
    if avatar.len() > MAX_AVATAR_BYTES {
        return Err(ApiError::PayloadTooLarge(format!(
            "avatar must be at most {MAX_AVATAR_BYTES} bytes"
        )));
    }
    if avatar.chars().any(char::is_control) {
        return Err(ApiError::BadRequest("avatar contains control characters".into()));
    }
    Ok(())
}

pub async fn update_profile(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateProfileDto>,
) -> Result<Json<UserSummary>, ApiError> {
    let new_name = dto
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&auth.user.name);
    let new_avatar = dto
        .avatar
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&auth.user.avatar);
    validate_avatar(new_avatar)?;

    let updated = sqlx::query!(
        r#"
        UPDATE users
        SET name = $1, avatar = $2, updated_at = NOW()
        WHERE id = $3
        RETURNING id, email, name, role, theme, avatar, totp_enabled
        "#,
        new_name,
        new_avatar,
        auth.user.id
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(UserSummary {
        id: updated.id,
        email: updated.email,
        name: updated.name,
        role: updated.role,
        theme: updated.theme,
        avatar: updated.avatar,
        totp_enabled: updated.totp_enabled,
    }))
}

#[cfg(test)]
mod avatar_tests {
    use super::*;

    #[test]
    fn accepts_legacy_and_json_avatars() {
        assert!(validate_avatar("bottts:api-lab").is_ok());
        assert!(validate_avatar(r#"{"v":1,"style":"lorelei","options":{"seed":"Felix"}}"#).is_ok());
    }

    #[test]
    fn rejects_oversized_avatars() {
        let big = "x".repeat(MAX_AVATAR_BYTES + 1);
        assert!(matches!(validate_avatar(&big), Err(ApiError::PayloadTooLarge(_))));
        assert!(validate_avatar(&"x".repeat(MAX_AVATAR_BYTES)).is_ok());
    }

    #[test]
    fn rejects_control_characters() {
        assert!(matches!(validate_avatar("a\u{0}b"), Err(ApiError::BadRequest(_))));
    }
}
