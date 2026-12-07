use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::header::AUTHORIZATION;
use rust_core::crypto::hash_token_sha256;
use rust_core::models::{Role, User};
use uuid::Uuid;

use crate::error::ApiError;
use crate::state::{AppState, SharedState};

pub struct AuthUser {
    pub user: User,
    pub session_id: Uuid,
    pub session_token_hash: String,
}

impl FromRequestParts<SharedState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &SharedState,
    ) -> Result<Self, Self::Rejection> {
        let auth_header = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .ok_or_else(|| ApiError::Unauthorized("missing authorization header".into()))?;

        if !auth_header.starts_with("Bearer ") {
            return Err(ApiError::Unauthorized("invalid authorization scheme".into()));
        }

        let token = &auth_header["Bearer ".len()..];
        let token_hash = hash_token_sha256(token);

        let row = sqlx::query!(
            r#"
            SELECT s.id AS session_id, u.id, u.email, u.name, u.password_hash, u.role, u.theme, u.avatar, u.totp_enabled, u.created_at, u.updated_at
            FROM sessions s
            JOIN users u ON s.user_id = u.id
            WHERE s.token_hash = $1 AND s.expires_at > NOW()
            "#,
            token_hash
        )
        .fetch_optional(&state.pool)
        .await
        .map_err(ApiError::Database)?
        .ok_or_else(|| ApiError::Unauthorized("invalid or expired session".into()))?;

        let user = User {
            id: row.id,
            email: row.email,
            name: row.name,
            password_hash: row.password_hash,
            role: row.role,
            theme: row.theme,
            avatar: row.avatar,
            totp_enabled: row.totp_enabled,
            created_at: row.created_at,
            updated_at: row.updated_at,
        };

        Ok(AuthUser {
            user,
            session_id: row.session_id,
            session_token_hash: token_hash,
        })
    }
}

pub async fn get_workspace_role(
    state: &AppState,
    workspace_id: Uuid,
    user_id: Uuid,
) -> Result<Role, ApiError> {
    let row = sqlx::query!(
        r#"
        SELECT wm.role, w.require_2fa, u.totp_enabled
        FROM workspace_members wm
        JOIN workspaces w ON w.id = wm.workspace_id
        JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = $1 AND wm.user_id = $2
        "#,
        workspace_id,
        user_id
    )
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Forbidden("access to workspace denied".into()))?;

    if state.two_factor_config.enabled && !row.totp_enabled {
        if state.two_factor_config.required {
            return Err(ApiError::TwoFactorRequired(
                "two-factor authentication is required by this server".into(),
            ));
        }
        if row.require_2fa {
            return Err(ApiError::TwoFactorRequired(
                "two-factor authentication is required for this workspace".into(),
            ));
        }
    }

    Role::from_str_opt(&row.role)
        .ok_or_else(|| ApiError::Internal("corrupted role in database".into()))
}

/// Atomically verifies that `session_id` is still active and unexpired for `user_id`,
/// that `user_id` is still a member of `workspace_id`, and that 2FA policies are satisfied.
pub async fn verify_session_and_workspace_role(
    state: &AppState,
    workspace_id: Uuid,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<Role, ApiError> {
    let row = sqlx::query!(
        r#"
        SELECT
            u.totp_enabled,
            wm.role AS "role?",
            w.require_2fa AS "require_2fa?"
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = $1
        LEFT JOIN workspaces w ON w.id = wm.workspace_id
        WHERE s.id = $2 AND s.user_id = $3 AND s.expires_at > NOW()
        "#,
        workspace_id,
        session_id,
        user_id
    )
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Unauthorized("invalid or expired session".into()))?;

    let (Some(role_str), Some(require_2fa)) = (row.role, row.require_2fa) else {
        return Err(ApiError::Forbidden("access to workspace denied".into()));
    };

    if state.two_factor_config.enabled && !row.totp_enabled {
        if state.two_factor_config.required {
            return Err(ApiError::TwoFactorRequired(
                "two-factor authentication is required by this server".into(),
            ));
        }
        if require_2fa {
            return Err(ApiError::TwoFactorRequired(
                "two-factor authentication is required for this workspace".into(),
            ));
        }
    }

    Role::from_str_opt(&role_str)
        .ok_or_else(|| ApiError::Internal("corrupted role in database".into()))
}

pub async fn require_workspace_role(
    state: &AppState,
    workspace_id: Uuid,
    user_id: Uuid,
    minimum_role: Role,
) -> Result<Role, ApiError> {
    let role = get_workspace_role(state, workspace_id, user_id).await?;
    match (minimum_role, role) {
        (Role::Admin, Role::Developer) => {
            Err(ApiError::Forbidden("admin privileges required".into()))
        }
        _ => Ok(role),
    }
}

pub async fn get_workspace_id_for_collection(
    pool: &sqlx::PgPool,
    collection_id: Uuid,
) -> Result<Uuid, ApiError> {
    let row = sqlx::query!(
        "SELECT workspace_id FROM collections WHERE id = $1",
        collection_id
    )
    .fetch_optional(pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("collection not found".into()))?;

    Ok(row.workspace_id)
}

pub async fn get_workspace_id_for_endpoint(
    pool: &sqlx::PgPool,
    endpoint_id: Uuid,
) -> Result<Uuid, ApiError> {
    let row = sqlx::query!(
        r#"
        SELECT c.workspace_id 
        FROM endpoints e
        JOIN collections c ON e.collection_id = c.id
        WHERE e.id = $1
        "#,
        endpoint_id
    )
    .fetch_optional(pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("endpoint not found".into()))?;

    Ok(row.workspace_id)
}

pub async fn get_workspace_id_for_environment(
    pool: &sqlx::PgPool,
    environment_id: Uuid,
) -> Result<Uuid, ApiError> {
    let row = sqlx::query!(
        "SELECT workspace_id FROM environments WHERE id = $1",
        environment_id
    )
    .fetch_optional(pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("environment not found".into()))?;

    Ok(row.workspace_id)
}

pub async fn get_workspace_id_for_workflow(
    pool: &sqlx::PgPool,
    workflow_id: Uuid,
) -> Result<Uuid, ApiError> {
    let row: Option<(Uuid,)> = sqlx::query_as("SELECT workspace_id FROM workflows WHERE id = $1")
        .bind(workflow_id)
        .fetch_optional(pool)
        .await
        .map_err(ApiError::Database)?;

    row.map(|(workspace_id,)| workspace_id)
        .ok_or_else(|| ApiError::NotFound("workflow not found".into()))
}
