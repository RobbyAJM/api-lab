use axum::extract::{Path, State};
use axum::Json;
use chrono::Utc;
use rust_core::crypto::{decrypt_aes_gcm, encrypt_aes_gcm, generate_token_hex, hash_token_sha256};
use rust_core::dto::{
    CreateInvitationDto, CreateWorkspaceDto, InvitationResponse, JoinWorkspaceDto, MemberResponse,
    normalize_invitation_code, NotificationItem, PresenceEvent, UpdateInvitationDto,
    UpdateMemberRoleDto, UpdateWorkspaceDto, WorkspaceMemberPreview, WorkspaceOverview,
    WorkspaceSummary, WsSyncEvent, WORKSPACE_MEMBER_PREVIEW_LIMIT,
};
use std::collections::HashMap;
use rust_core::models::{InvitationState, InvitationStatus, Role};
use serde_json::json;
use uuid::Uuid;

use crate::error::ApiError;
use crate::middleware::auth::{get_workspace_role, require_workspace_role, AuthUser};
use crate::state::SharedState;

pub async fn list_workspaces(
    auth: AuthUser,
    State(state): State<SharedState>,
) -> Result<Json<Vec<WorkspaceSummary>>, ApiError> {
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

    let summaries = rows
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

    Ok(Json(summaries))
}

/// Groups `(workspace_id, member)` preview rows by workspace, keeping row order.
fn group_member_previews(
    rows: Vec<(Uuid, WorkspaceMemberPreview)>,
) -> HashMap<Uuid, Vec<WorkspaceMemberPreview>> {
    let mut map: HashMap<Uuid, Vec<WorkspaceMemberPreview>> = HashMap::new();
    for (workspace_id, member) in rows {
        map.entry(workspace_id).or_default().push(member);
    }
    map
}

/// Workspaces the user belongs to, with member avatars, content counts and
/// last activity. Evaluated inside a single REPEATABLE READ snapshot against the
/// caller's current `users.totp_enabled` flag and each workspace's `require_2fa`
/// policy so member previews, counts, and activity timestamps are never disclosed
/// for workspaces that currently deny access.
pub async fn list_workspace_overviews(
    auth: AuthUser,
    State(state): State<SharedState>,
) -> Result<Json<Vec<WorkspaceOverview>>, ApiError> {
    let server_2fa_enabled = state.two_factor_config.enabled;
    let server_2fa_required = state.two_factor_config.required;

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;

    // Validate the caller's session inside the same REPEATABLE READ snapshot so a session
    // revoked or expired after extractor auth cannot read protected overviews or previews.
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

    let rows = sqlx::query!(
        r#"
        SELECT
            w.id,
            w.name,
            wm.role,
            w.require_2fa,
            w.created_at,
            wm.created_at AS joined_at,
            (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id) AS "member_count!",
            (SELECT COUNT(*) FROM collections c WHERE c.workspace_id = w.id) AS "collection_count!",
            (SELECT COUNT(*) FROM endpoints e JOIN collections c ON e.collection_id = c.id
                WHERE c.workspace_id = w.id) AS "endpoint_count!",
            (SELECT COUNT(*) FROM workflows f WHERE f.workspace_id = w.id) AS "workflow_count!",
            (SELECT COUNT(*) FROM environments v WHERE v.workspace_id = w.id) AS "environment_count!",
            GREATEST(
                w.updated_at,
                (SELECT MAX(c.updated_at) FROM collections c WHERE c.workspace_id = w.id),
                (SELECT MAX(e.updated_at) FROM endpoints e JOIN collections c ON e.collection_id = c.id
                    WHERE c.workspace_id = w.id),
                (SELECT MAX(f.updated_at) FROM workflows f WHERE f.workspace_id = w.id),
                (SELECT MAX(v.updated_at) FROM environments v WHERE v.workspace_id = w.id)
            ) AS "last_activity_at!"
        FROM workspace_members wm
        JOIN workspaces w ON wm.workspace_id = w.id
        JOIN users caller ON caller.id = wm.user_id
        WHERE wm.user_id = $1
          AND (
              NOT $2
              OR caller.totp_enabled = TRUE
              OR (NOT $3 AND w.require_2fa = FALSE)
          )
        ORDER BY w.name ASC
        "#,
        auth.user.id,
        server_2fa_enabled,
        server_2fa_required
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    if rows.is_empty() {
        tx.commit().await.map_err(ApiError::Database)?;
        return Ok(Json(Vec::new()));
    }

    let authorized_workspace_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let preview_rows = sqlx::query!(
        r#"
        SELECT t.workspace_id AS "workspace_id!", t.user_id AS "user_id!", t.name AS "name!", t.avatar AS "avatar!"
        FROM (
            SELECT wm.workspace_id, u.id AS user_id, u.name, u.avatar,
                   ROW_NUMBER() OVER (PARTITION BY wm.workspace_id ORDER BY wm.created_at ASC) AS rn
            FROM workspace_members wm
            JOIN users u ON u.id = wm.user_id
            WHERE wm.workspace_id = ANY($1)
        ) t
        WHERE t.rn <= $2
        ORDER BY t.workspace_id, t.rn
        "#,
        &authorized_workspace_ids,
        WORKSPACE_MEMBER_PREVIEW_LIMIT
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    let mut previews = group_member_previews(
        preview_rows
            .into_iter()
            .map(|r| {
                (
                    r.workspace_id,
                    WorkspaceMemberPreview { user_id: r.user_id, name: r.name, avatar: r.avatar },
                )
            })
            .collect(),
    );

    let overviews = rows
        .into_iter()
        .filter_map(|r| {
            let role = Role::from_str_opt(&r.role)?;
            Some(WorkspaceOverview {
                members: previews.remove(&r.id).unwrap_or_default(),
                id: r.id,
                name: r.name,
                role,
                require_2fa: r.require_2fa,
                created_at: r.created_at,
                joined_at: r.joined_at,
                member_count: r.member_count,
                collection_count: r.collection_count,
                endpoint_count: r.endpoint_count,
                workflow_count: r.workflow_count,
                environment_count: r.environment_count,
                last_activity_at: r.last_activity_at,
            })
        })
        .collect();

    Ok(Json(overviews))
}

pub async fn create_workspace(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<CreateWorkspaceDto>,
) -> Result<Json<WorkspaceSummary>, ApiError> {
    let name = dto.name.trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("workspace name cannot be empty".into()));
    }

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;
    let ws_id = Uuid::new_v4();

    sqlx::query!(
        "INSERT INTO workspaces (id, name) VALUES ($1, $2)",
        ws_id,
        name
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    sqlx::query!(
        "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
        ws_id,
        auth.user.id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    tx.commit().await.map_err(ApiError::Database)?;

    Ok(Json(WorkspaceSummary {
        id: ws_id,
        name: name.to_string(),
        role: Role::Admin,
        require_2fa: false,
    }))
}

pub async fn join_workspace(
    auth: AuthUser,
    State(state): State<SharedState>,
    Json(dto): Json<JoinWorkspaceDto>,
) -> Result<Json<WorkspaceSummary>, ApiError> {
    let token = normalize_invitation_code(&dto.token)
        .map_err(|_| ApiError::BadRequest("invalid invitation code format".into()))?;

    let token_hash = hash_token_sha256(&token);

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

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

    let existing_member = sqlx::query!(
        "SELECT id FROM workspace_members WHERE workspace_id = $1 AND user_id = $2",
        invite.workspace_id,
        auth.user.id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    if existing_member.is_some() {
        return Err(ApiError::BadRequest("user is already a member of this workspace".into()));
    }

    sqlx::query!(
        r#"
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES ($1, $2, $3)
        "#,
        invite.workspace_id,
        auth.user.id,
        assigned_role.as_str()
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // Codes are reusable: record who joined instead of closing the code.
    record_invitation_redemption(&mut tx, invite.id, auth.user.id).await?;

    let ws = sqlx::query!(
        "SELECT name, require_2fa FROM workspaces WHERE id = $1",
        invite.workspace_id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let notif_title = "Team member joined";
    let notif_message = format!("{} accepted your invitation to join {}", auth.user.name.trim(), ws.name);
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

    Ok(Json(WorkspaceSummary {
        id: invite.workspace_id,
        name: ws.name,
        role: assigned_role,
        require_2fa: ws.require_2fa,
    }))
}

pub async fn list_members(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<MemberResponse>>, ApiError> {
    // Requires being a member
    let _ = get_workspace_role(&state, workspace_id, auth.user.id).await?;

    let rows = sqlx::query!(
        r#"
        SELECT wm.id, wm.user_id, u.email, u.name, u.avatar, u.totp_enabled, wm.role, wm.created_at
        FROM workspace_members wm
        JOIN users u ON wm.user_id = u.id
        WHERE wm.workspace_id = $1
        ORDER BY wm.created_at ASC
        "#,
        workspace_id
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let members = rows
        .into_iter()
        .filter_map(|r| {
            Role::from_str_opt(&r.role).map(|role| MemberResponse {
                id: r.id,
                user_id: r.user_id,
                email: r.email,
                name: r.name,
                role,
                created_at: r.created_at,
                avatar: r.avatar,
                totp_enabled: r.totp_enabled,
            })
        })
        .collect();

    Ok(Json(members))
}

pub async fn update_member_role(
    auth: AuthUser,
    Path((workspace_id, member_id)): Path<(Uuid, Uuid)>,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateMemberRoleDto>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    let rows_affected = sqlx::query!(
        r#"
        UPDATE workspace_members
        SET role = $1, updated_at = NOW()
        WHERE id = $2 AND workspace_id = $3
        "#,
        dto.role.as_str(),
        member_id,
        workspace_id
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .rows_affected();

    if rows_affected == 0 {
        return Err(ApiError::NotFound("workspace member not found".into()));
    }

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "member".into(),
        action: "update".into(),
        entity_id: member_id,
    });

    Ok(Json(json!({ "message": "member role updated successfully" })))
}

pub async fn remove_member(
    auth: AuthUser,
    Path((workspace_id, member_id)): Path<(Uuid, Uuid)>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    let target = sqlx::query!(
        "SELECT user_id, role FROM workspace_members WHERE id = $1 AND workspace_id = $2",
        member_id,
        workspace_id
    )
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("member not found".into()))?;

    // If target is admin, make sure there is at least one other admin
    if target.role == "admin" {
        let admin_count = sqlx::query!(
            "SELECT COUNT(*) as count FROM workspace_members WHERE workspace_id = $1 AND role = 'admin'",
            workspace_id
        )
        .fetch_one(&state.pool)
        .await
        .map_err(ApiError::Database)?
        .count
        .unwrap_or(0);

        if admin_count <= 1 {
            return Err(ApiError::BadRequest("cannot remove the last admin of the workspace".into()));
        }
    }

    sqlx::query!(
        "DELETE FROM workspace_members WHERE id = $1 AND workspace_id = $2",
        member_id,
        workspace_id
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "member".into(),
        action: "delete".into(),
        entity_id: member_id,
    });

    Ok(Json(json!({ "message": "member removed successfully" })))
}

pub async fn create_invitation(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<CreateInvitationDto>,
) -> Result<Json<InvitationResponse>, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    let token = match dto.custom_code() {
        Ok(Some(code)) => code,
        Ok(None) => generate_token_hex(),
        Err(msg) => return Err(ApiError::BadRequest(msg.into())),
    };
    let token_hash = hash_token_sha256(&token);
    // Stored encrypted so admins can view and copy the code later.
    let token_encrypted = encrypt_aes_gcm(&token, &state.encryption_key)?;
    let expires_at = dto
        .resolve_expiry(Utc::now())
        .map_err(|e| ApiError::BadRequest(e.to_string()))?;
    let inv_id = Uuid::new_v4();

    let created_at = sqlx::query_scalar!(
        r#"
        INSERT INTO invitations (id, workspace_id, token_hash, token_encrypted, role, inviter_id, expires_at, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
        ON CONFLICT (token_hash) DO NOTHING
        RETURNING created_at
        "#,
        inv_id,
        workspace_id,
        token_hash,
        token_encrypted,
        dto.role.as_str(),
        auth.user.id,
        expires_at
    )
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(code_in_use)?;

    Ok(Json(InvitationResponse {
        id: inv_id,
        workspace_id,
        token: Some(token),
        role: dto.role,
        inviter_id: auth.user.id,
        expires_at,
        status: InvitationStatus::Pending,
        created_at,
        inviter_name: Some(auth.user.name.clone()),
        state: InvitationState::Active,
        use_count: 0,
        last_used_at: None,
        revoked_at: None,
        updated_at: None,
    }))
}

fn code_in_use() -> ApiError {
    ApiError::BadRequest("this invitation code is already in use; choose a different one".into())
}

/// Records that `user_id` joined through `invitation_id`. Codes are reusable,
/// so this replaces the old "mark accepted" step; a repeat join by the same
/// user (e.g. after being removed) just refreshes the timestamp.
pub(crate) async fn record_invitation_redemption(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    invitation_id: Uuid,
    user_id: Uuid,
) -> Result<(), ApiError> {
    sqlx::query!(
        r#"
        INSERT INTO invitation_redemptions (invitation_id, user_id)
        VALUES ($1, $2)
        ON CONFLICT (invitation_id, user_id) DO UPDATE SET redeemed_at = NOW()
        "#,
        invitation_id,
        user_id
    )
    .execute(&mut **tx)
    .await
    .map_err(ApiError::Database)?;
    Ok(())
}

/// Loads every invitation code of a workspace (newest first), or just `only_id`.
async fn fetch_invitations(
    state: &SharedState,
    workspace_id: Uuid,
    only_id: Option<Uuid>,
) -> Result<Vec<InvitationResponse>, ApiError> {
    let rows = sqlx::query!(
        r#"
        SELECT i.id, i.workspace_id, i.role, i.inviter_id, i.expires_at, i.created_at, i.status,
               i.token_encrypted, i.revoked_at, i.updated_at,
               u.name AS "inviter_name?",
               (COUNT(r.id) + i.legacy_use_count) AS "use_count!",
               MAX(r.redeemed_at) AS "last_used_at?"
        FROM invitations i
        LEFT JOIN users u ON u.id = i.inviter_id
        LEFT JOIN invitation_redemptions r ON r.invitation_id = i.id
        WHERE i.workspace_id = $1 AND ($2::uuid IS NULL OR i.id = $2)
        GROUP BY i.id, u.name
        ORDER BY i.created_at DESC
        "#,
        workspace_id,
        only_id
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let now = Utc::now();
    Ok(rows
        .into_iter()
        .filter_map(|r| {
            let role = Role::from_str_opt(&r.role)?;
            let status = InvitationStatus::from_str_opt(&r.status)?;
            // Codes from before encrypted storage existed come back as None.
            let token = r
                .token_encrypted
                .as_deref()
                .and_then(|enc| decrypt_aes_gcm(enc, &state.encryption_key).ok());
            Some(InvitationResponse {
                id: r.id,
                workspace_id: r.workspace_id,
                token,
                role,
                inviter_id: r.inviter_id,
                expires_at: r.expires_at,
                status,
                created_at: r.created_at,
                inviter_name: r.inviter_name,
                state: InvitationState::derive(status, r.expires_at, now),
                use_count: r.use_count,
                last_used_at: r.last_used_at,
                revoked_at: r.revoked_at,
                updated_at: r.updated_at,
            })
        })
        .collect())
}

/// Every invitation code of the workspace, expired ones included. Codes stay
/// usable until they expire or are deleted.
pub async fn list_invitations(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<InvitationResponse>>, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;
    Ok(Json(fetch_invitations(&state, workspace_id, None).await?))
}

/// Edits an existing code's text and/or expiry (role is fixed).
pub async fn update_invitation(
    auth: AuthUser,
    Path((workspace_id, id)): Path<(Uuid, Uuid)>,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateInvitationDto>,
) -> Result<Json<InvitationResponse>, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    let now = Utc::now();
    let edit = dto.resolve(now).map_err(|e| ApiError::BadRequest(e.into()))?;

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let row = sqlx::query!(
        "SELECT status, expires_at FROM invitations WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
        id,
        workspace_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("invitation not found".into()))?;

    let status = InvitationStatus::from_str_opt(&row.status)
        .ok_or_else(|| ApiError::Internal("corrupted invitation status".into()))?;
    if !InvitationState::derive(status, row.expires_at, now).is_editable() {
        return Err(ApiError::Conflict(
            "revoked or used invitation codes cannot be edited".into(),
        ));
    }

    if let Some(code) = &edit.code {
        let token_hash = hash_token_sha256(code);
        let token_encrypted = encrypt_aes_gcm(code, &state.encryption_key)?;
        sqlx::query!(
            "UPDATE invitations SET token_hash = $1, token_encrypted = $2, updated_at = NOW() WHERE id = $3",
            token_hash,
            token_encrypted,
            id
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| match &e {
            sqlx::Error::Database(db) if db.is_unique_violation() => code_in_use(),
            _ => ApiError::Database(e),
        })?;
    }

    if let Some(expires_at) = edit.expires_at {
        sqlx::query!(
            "UPDATE invitations SET expires_at = $1, updated_at = NOW() WHERE id = $2",
            expires_at,
            id
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
    }

    tx.commit().await.map_err(ApiError::Database)?;

    fetch_invitations(&state, workspace_id, Some(id))
        .await?
        .into_iter()
        .next()
        .map(Json)
        .ok_or_else(|| ApiError::NotFound("invitation not found".into()))
}

/// Permanently deletes an invitation code (and its redemption records). People
/// who already joined with it stay members.
pub async fn delete_invitation(
    auth: AuthUser,
    Path((workspace_id, id)): Path<(Uuid, Uuid)>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    let rows_affected = sqlx::query!(
        "DELETE FROM invitations WHERE id = $1 AND workspace_id = $2",
        id,
        workspace_id
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .rows_affected();

    if rows_affected == 0 {
        return Err(ApiError::NotFound("invitation not found".into()));
    }

    Ok(Json(json!({ "message": "invitation deleted" })))
}

pub async fn update_workspace(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateWorkspaceDto>,
) -> Result<Json<WorkspaceSummary>, ApiError> {
    let role = require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    if dto.require_2fa == Some(true) && !state.two_factor_config.enabled {
        return Err(ApiError::Forbidden(
            "two-factor authentication is disabled on this server".into(),
        ));
    }

    let next_name: Option<String> = match dto.name {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(ApiError::BadRequest("workspace name cannot be empty".into()));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    // Serialize enabling `require_2fa` against the admin concurrently disabling their own 2FA
    // by locking the same user row before checking `totp_enabled` and writing the policy.
    if dto.require_2fa == Some(true) {
        let admin_totp_enabled = sqlx::query_scalar!(
            "SELECT totp_enabled FROM users WHERE id = $1 FOR UPDATE",
            auth.user.id
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::Database)?;

        if !admin_totp_enabled {
            return Err(ApiError::BadRequest(
                "enable 2FA on your own account before requiring it for this workspace".into(),
            ));
        }
    }

    let updated = sqlx::query!(
        r#"
        UPDATE workspaces
        SET name = COALESCE($1, name),
            require_2fa = COALESCE($2, require_2fa),
            updated_at = NOW()
        WHERE id = $3
        RETURNING name, require_2fa
        "#,
        next_name,
        dto.require_2fa,
        workspace_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("workspace not found".into()))?;

    tx.commit().await.map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "workspace".into(),
        action: "update".into(),
        entity_id: workspace_id,
    });

    Ok(Json(WorkspaceSummary {
        id: workspace_id,
        name: updated.name,
        role,
        require_2fa: updated.require_2fa,
    }))
}

pub async fn delete_workspace(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<axum::http::StatusCode, ApiError> {
    require_workspace_role(&state, workspace_id, auth.user.id, Role::Admin).await?;

    sqlx::query!("DELETE FROM workspaces WHERE id = $1", workspace_id)
        .execute(&state.pool)
        .await
        .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "workspace".into(),
        action: "delete".into(),
        entity_id: workspace_id,
    });

    Ok(axum::http::StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preview(name: &str) -> WorkspaceMemberPreview {
        WorkspaceMemberPreview { user_id: Uuid::new_v4(), name: name.into(), avatar: "bottts:x".into() }
    }

    #[test]
    fn group_member_previews_groups_by_workspace_and_keeps_order() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let grouped = group_member_previews(vec![
            (a, preview("Ann")),
            (b, preview("Bob")),
            (a, preview("Amy")),
        ]);
        let names = |id: &Uuid| grouped[id].iter().map(|m| m.name.as_str()).collect::<Vec<_>>();
        assert_eq!(names(&a), vec!["Ann", "Amy"]);
        assert_eq!(names(&b), vec!["Bob"]);
    }

    #[test]
    fn group_member_previews_empty() {
        assert!(group_member_previews(Vec::new()).is_empty());
    }
}
