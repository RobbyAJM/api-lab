use axum::extract::{Path, State};
use axum::Json;
use rust_core::crypto::{decode_stored_value, encode_stored_value, recode_stored_value};
use rust_core::dto::{
    CreateEnvironmentDto, CreateVariableDto, SetLocalValueDto, UpdateEnvironmentDto,
    UpdateVariableDto, VariableResponse, WsSyncEvent,
};
use rust_core::models::Environment;
use serde_json::json;
use uuid::Uuid;

use crate::error::ApiError;
use crate::middleware::auth::{
    get_workspace_id_for_environment, get_workspace_role, AuthUser,
};
use crate::state::SharedState;

pub async fn list_environments(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<Environment>>, ApiError> {
    let _ = get_workspace_role(&state.pool, workspace_id, auth.user.id).await?;

    let rows = sqlx::query_as!(
        Environment,
        r#"
        SELECT id, workspace_id, name, is_default, created_at, updated_at
        FROM environments
        WHERE workspace_id = $1
        ORDER BY is_default DESC, name ASC
        "#,
        workspace_id
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(rows))
}

pub async fn create_environment(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<CreateEnvironmentDto>,
) -> Result<Json<Environment>, ApiError> {
    let _ = get_workspace_role(&state.pool, workspace_id, auth.user.id).await?;

    let name = dto.name.trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("environment name cannot be empty".into()));
    }

    let is_default = dto.is_default.unwrap_or(false);
    let env_id = Uuid::new_v4();

    let row = sqlx::query_as!(
        Environment,
        r#"
        INSERT INTO environments (id, workspace_id, name, is_default)
        VALUES ($1, $2, $3, $4)
        RETURNING id, workspace_id, name, is_default, created_at, updated_at
        "#,
        env_id,
        workspace_id,
        name,
        is_default
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "environment".into(),
        action: "create".into(),
        entity_id: env_id,
    });

    Ok(Json(row))
}

pub async fn update_environment(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateEnvironmentDto>,
) -> Result<Json<Environment>, ApiError> {
    let ws_id = get_workspace_id_for_environment(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

    let current = sqlx::query_as!(
        Environment,
        "SELECT id, workspace_id, name, is_default, created_at, updated_at FROM environments WHERE id = $1",
        id
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let new_name = dto.name.as_deref().unwrap_or(&current.name).trim().to_string();
    let new_default = dto.is_default.unwrap_or(current.is_default);

    let updated = sqlx::query_as!(
        Environment,
        r#"
        UPDATE environments
        SET name = $1, is_default = $2, updated_at = NOW()
        WHERE id = $3
        RETURNING id, workspace_id, name, is_default, created_at, updated_at
        "#,
        new_name,
        new_default,
        id
    )
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "environment".into(),
        action: "update".into(),
        entity_id: id,
    });

    Ok(Json(updated))
}

pub async fn delete_environment(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws_id = get_workspace_id_for_environment(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

    sqlx::query!("DELETE FROM environments WHERE id = $1", id)
        .execute(&state.pool)
        .await
        .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "environment".into(),
        action: "delete".into(),
        entity_id: id,
    });

    Ok(Json(json!({ "message": "environment deleted" })))
}

// === Variables ===

const DECRYPTION_FAILED: &str = "[DECRYPTION FAILED]";

/// Decodes a stored value for display; a broken ciphertext must not fail the whole list.
fn decode_for_display(stored: &str, sensitive: bool, key: &str) -> String {
    decode_stored_value(stored, sensitive, key).unwrap_or_else(|_| DECRYPTION_FAILED.into())
}

struct VariableRow {
    key: String,
    value_encrypted: String,
    is_sensitive: bool,
    workspace_id: Uuid,
}

async fn load_variable(pool: &sqlx::PgPool, id: Uuid) -> Result<VariableRow, ApiError> {
    sqlx::query_as!(
        VariableRow,
        r#"
        SELECT ev.key, ev.value_encrypted, ev.is_sensitive, e.workspace_id
        FROM environment_variables ev
        JOIN environments e ON ev.environment_id = e.id
        WHERE ev.id = $1
        "#,
        id
    )
    .fetch_optional(pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("variable not found".into()))
}

/// Builds the response for one variable as seen by `user_id` (shared value + their local value).
async fn variable_response_for_user(
    state: &SharedState,
    id: Uuid,
    user_id: Uuid,
) -> Result<VariableResponse, ApiError> {
    let r = sqlx::query!(
        r#"
        SELECT ev.id, ev.environment_id, ev.key, ev.value_encrypted, ev.is_sensitive,
               ev.created_at, ev.updated_at,
               lv.value_encrypted AS "local_value_encrypted?"
        FROM environment_variables ev
        LEFT JOIN environment_variable_local_values lv
               ON lv.variable_id = ev.id AND lv.user_id = $2
        WHERE ev.id = $1
        "#,
        id,
        user_id
    )
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("variable not found".into()))?;

    Ok(VariableResponse {
        id: r.id,
        environment_id: r.environment_id,
        key: r.key,
        value: decode_for_display(&r.value_encrypted, r.is_sensitive, &state.encryption_key),
        is_sensitive: r.is_sensitive,
        local_value: r
            .local_value_encrypted
            .map(|lv| decode_for_display(&lv, r.is_sensitive, &state.encryption_key)),
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

fn broadcast_variable(state: &SharedState, workspace_id: Uuid, action: &str, id: Uuid) {
    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "variable".into(),
        action: action.into(),
        entity_id: id,
    });
}

pub async fn list_variables(
    auth: AuthUser,
    Path(environment_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<VariableResponse>>, ApiError> {
    let ws_id = get_workspace_id_for_environment(&state.pool, environment_id).await?;
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

    // Only the caller's own local value is ever joined.
    let rows = sqlx::query!(
        r#"
        SELECT ev.id, ev.environment_id, ev.key, ev.value_encrypted, ev.is_sensitive,
               ev.created_at, ev.updated_at,
               lv.value_encrypted AS "local_value_encrypted?"
        FROM environment_variables ev
        LEFT JOIN environment_variable_local_values lv
               ON lv.variable_id = ev.id AND lv.user_id = $2
        WHERE ev.environment_id = $1
        ORDER BY ev.key ASC
        "#,
        environment_id,
        auth.user.id
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let key = &state.encryption_key;
    let result = rows
        .into_iter()
        .map(|r| VariableResponse {
            id: r.id,
            environment_id: r.environment_id,
            key: r.key,
            value: decode_for_display(&r.value_encrypted, r.is_sensitive, key),
            is_sensitive: r.is_sensitive,
            local_value: r
                .local_value_encrypted
                .map(|lv| decode_for_display(&lv, r.is_sensitive, key)),
            created_at: r.created_at,
            updated_at: r.updated_at,
        })
        .collect();

    Ok(Json(result))
}

pub async fn create_variable(
    auth: AuthUser,
    Path(environment_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<CreateVariableDto>,
) -> Result<Json<VariableResponse>, ApiError> {
    let ws_id = get_workspace_id_for_environment(&state.pool, environment_id).await?;
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

    let key = dto.key.trim();
    if key.is_empty() {
        return Err(ApiError::BadRequest("variable key cannot be empty".into()));
    }

    let stored_val = encode_stored_value(&dto.value, dto.is_sensitive, &state.encryption_key)?;
    let stored_local = dto
        .local_value
        .as_deref()
        .map(|lv| encode_stored_value(lv, dto.is_sensitive, &state.encryption_key))
        .transpose()?;

    let var_id = Uuid::new_v4();
    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;
    sqlx::query!(
        r#"
        INSERT INTO environment_variables (id, environment_id, key, value_encrypted, is_sensitive)
        VALUES ($1, $2, $3, $4, $5)
        "#,
        var_id,
        environment_id,
        key,
        stored_val,
        dto.is_sensitive
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    if let Some(stored_local) = stored_local {
        sqlx::query!(
            r#"
            INSERT INTO environment_variable_local_values (variable_id, user_id, value_encrypted)
            VALUES ($1, $2, $3)
            "#,
            var_id,
            auth.user.id,
            stored_local
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
    }
    tx.commit().await.map_err(ApiError::Database)?;

    broadcast_variable(&state, ws_id, "create", var_id);

    Ok(Json(variable_response_for_user(&state, var_id, auth.user.id).await?))
}

pub async fn update_variable(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateVariableDto>,
) -> Result<Json<VariableResponse>, ApiError> {
    let var = load_variable(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, var.workspace_id, auth.user.id).await?;

    let is_sensitive = dto.is_sensitive.unwrap_or(var.is_sensitive);
    let key = dto.key.as_deref().unwrap_or(&var.key).trim().to_string();
    if key.is_empty() {
        return Err(ApiError::BadRequest("variable key cannot be empty".into()));
    }

    let plain_val = match dto.value {
        Some(v) => v,
        None => decode_stored_value(&var.value_encrypted, var.is_sensitive, &state.encryption_key)?,
    };
    let stored_val = encode_stored_value(&plain_val, is_sensitive, &state.encryption_key)?;

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;
    sqlx::query!(
        r#"
        UPDATE environment_variables
        SET key = $1, value_encrypted = $2, is_sensitive = $3, updated_at = NOW()
        WHERE id = $4
        "#,
        key,
        stored_val,
        is_sensitive,
        id
    )
    .execute(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    // The sensitivity flag covers every user's local value too: re-encode them all.
    if is_sensitive != var.is_sensitive {
        let locals = sqlx::query!(
            r#"
            SELECT user_id, value_encrypted
            FROM environment_variable_local_values
            WHERE variable_id = $1
            FOR UPDATE
            "#,
            id
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(ApiError::Database)?;

        for lv in locals {
            let recoded = recode_stored_value(
                &lv.value_encrypted,
                var.is_sensitive,
                is_sensitive,
                &state.encryption_key,
            )?;
            sqlx::query!(
                r#"
                UPDATE environment_variable_local_values
                SET value_encrypted = $1, updated_at = NOW()
                WHERE variable_id = $2 AND user_id = $3
                "#,
                recoded,
                id,
                lv.user_id
            )
            .execute(&mut *tx)
            .await
            .map_err(ApiError::Database)?;
        }
    }
    tx.commit().await.map_err(ApiError::Database)?;

    broadcast_variable(&state, var.workspace_id, "update", id);

    Ok(Json(variable_response_for_user(&state, id, auth.user.id).await?))
}

pub async fn delete_variable(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let var = load_variable(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, var.workspace_id, auth.user.id).await?;

    sqlx::query!("DELETE FROM environment_variables WHERE id = $1", id)
        .execute(&state.pool)
        .await
        .map_err(ApiError::Database)?;

    broadcast_variable(&state, var.workspace_id, "delete", id);

    Ok(Json(json!({ "message": "variable deleted" })))
}

// === Local values (private per user; never broadcast to the workspace) ===

pub async fn set_local_value(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<SetLocalValueDto>,
) -> Result<Json<VariableResponse>, ApiError> {
    let var = load_variable(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, var.workspace_id, auth.user.id).await?;

    let stored = encode_stored_value(&dto.value, var.is_sensitive, &state.encryption_key)?;
    sqlx::query!(
        r#"
        INSERT INTO environment_variable_local_values (variable_id, user_id, value_encrypted)
        VALUES ($1, $2, $3)
        ON CONFLICT (variable_id, user_id)
        DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()
        "#,
        id,
        auth.user.id,
        stored
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(variable_response_for_user(&state, id, auth.user.id).await?))
}

pub async fn clear_local_value(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<VariableResponse>, ApiError> {
    let var = load_variable(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, var.workspace_id, auth.user.id).await?;

    sqlx::query!(
        "DELETE FROM environment_variable_local_values WHERE variable_id = $1 AND user_id = $2",
        id,
        auth.user.id
    )
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(variable_response_for_user(&state, id, auth.user.id).await?))
}
