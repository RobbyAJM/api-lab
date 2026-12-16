use std::collections::{HashMap, HashSet};

use axum::extract::{Multipart, Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use rust_core::dto::{
    default_workflow_definition, extract_referenced_endpoint_ids, extract_referenced_file_ids,
    is_grpc_folder_node, is_swagger_folder_node, normalize_optional_run_label,
    remap_definition_file_ids, resolve_endpoint_collection_type, resolve_folder_path,
    next_workflow_version, resolve_workflow_run_version, validate_workflow_file_size,
    workflow_content_changed, CreateWorkflowDto,
    CreateWorkflowRunDto, FolderHierarchyNode, UpdateWorkflowDto, WorkflowDetailResponse,
    WorkflowSummary, WorkspaceEndpointSummary, WsSyncEvent, MAX_FILES_PER_WORKFLOW,
    MAX_RUNS_PER_WORKFLOW, MAX_WORKFLOW_FILE_BYTES, MAX_WORKFLOW_RUN_SUMMARY_BYTES,
};
use rust_core::models::{Protocol, Workflow, WorkflowFileMeta, WorkflowRun, WorkflowRunUser};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::ApiError;
use crate::middleware::auth::{get_workspace_id_for_workflow, get_workspace_role, AuthUser};
use crate::state::SharedState;

#[derive(sqlx::FromRow)]
struct WorkflowRow {
    id: Uuid,
    workspace_id: Uuid,
    name: String,
    description: String,
    definition: serde_json::Value,
    sort_order: i32,
    version: i32,
    created_by: Option<Uuid>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl From<WorkflowRow> for Workflow {
    fn from(row: WorkflowRow) -> Self {
        Self {
            id: row.id,
            workspace_id: row.workspace_id,
            name: row.name,
            description: row.description,
            definition: row.definition,
            sort_order: row.sort_order,
            version: row.version,
            created_by: row.created_by,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

#[derive(sqlx::FromRow)]
struct WorkflowFileMetaRow {
    id: Uuid,
    workflow_id: Uuid,
    workspace_id: Uuid,
    name: String,
    content_type: String,
    size_bytes: i32,
    sha256: String,
    created_by: Option<Uuid>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl From<WorkflowFileMetaRow> for WorkflowFileMeta {
    fn from(row: WorkflowFileMetaRow) -> Self {
        Self {
            id: row.id,
            workflow_id: row.workflow_id,
            workspace_id: row.workspace_id,
            name: row.name,
            content_type: row.content_type,
            size_bytes: row.size_bytes,
            sha256: row.sha256,
            created_by: row.created_by,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

#[derive(sqlx::FromRow)]
struct WorkflowRunRow {
    id: Uuid,
    workflow_id: Uuid,
    workspace_id: Uuid,
    triggered_by: Option<Uuid>,
    triggered_by_name: Option<String>,
    triggered_by_email: Option<String>,
    triggered_by_avatar: Option<String>,
    workflow_version: Option<i32>,
    workflow_is_draft: bool,
    environment_id: Option<Uuid>,
    environment_name: Option<String>,
    client_version: Option<String>,
    mode: String,
    status: String,
    total_steps: i32,
    passed_assertions: i32,
    failed_assertions: i32,
    duration_ms: i32,
    summary: serde_json::Value,
    started_at: DateTime<Utc>,
    finished_at: Option<DateTime<Utc>>,
}

impl From<WorkflowRunRow> for WorkflowRun {
    fn from(row: WorkflowRunRow) -> Self {
        let triggered_by_user = match (
            row.triggered_by,
            row.triggered_by_name,
            row.triggered_by_email,
            row.triggered_by_avatar,
        ) {
            (Some(id), Some(name), Some(email), Some(avatar)) => Some(WorkflowRunUser {
                id,
                name,
                email,
                avatar,
            }),
            _ => None,
        };

        Self {
            id: row.id,
            workflow_id: row.workflow_id,
            workspace_id: row.workspace_id,
            triggered_by: row.triggered_by,
            triggered_by_user,
            workflow_version: row.workflow_version,
            workflow_is_draft: row.workflow_is_draft,
            environment_id: row.environment_id,
            environment_name: row.environment_name,
            client_version: row.client_version,
            mode: row.mode,
            status: row.status,
            total_steps: row.total_steps,
            passed_assertions: row.passed_assertions,
            failed_assertions: row.failed_assertions,
            duration_ms: row.duration_ms,
            summary: row.summary,
            started_at: row.started_at,
            finished_at: row.finished_at,
        }
    }
}

#[derive(sqlx::FromRow)]
struct WorkspaceEndpointRow {
    id: Uuid,
    collection_id: Uuid,
    collection_name: String,
    collection_settings: serde_json::Value,
    folder_id: Option<Uuid>,
    name: String,
    protocol: String,
    config: serde_json::Value,
    sort_order: i32,
    version: i32,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct WorkspaceFolderRow {
    id: Uuid,
    collection_id: Uuid,
    parent_folder_id: Option<Uuid>,
    name: String,
    grpc_url: Option<String>,
    swagger_url: Option<String>,
    settings: serde_json::Value,
}

#[derive(sqlx::FromRow)]
struct WorkflowSummaryRow {
    id: Uuid,
    workspace_id: Uuid,
    name: String,
    description: String,
    definition: serde_json::Value,
    sort_order: i32,
    version: i32,
    file_count: i64,
    last_run_status: Option<String>,
    last_run_at: Option<DateTime<Utc>>,
    last_run_version: Option<i32>,
    last_run_is_draft: Option<bool>,
    last_run_by_name: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

fn summarize_definition(definition: &serde_json::Value) -> (i64, Vec<String>) {
    let Some(nodes) = definition.get("nodes").and_then(|v| v.as_array()) else {
        return (0, Vec::new());
    };
    let mut protocols = Vec::new();
    let mut seen = HashSet::new();
    for node in nodes {
        let node_type = node.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let proto = match node_type {
            "http_request" => Some("http"),
            "grpc_unary" | "grpc_stream" => Some("grpc"),
            "fix_session" | "fix_send" => Some("fix"),
            _ => None,
        };
        if let Some(p) = proto {
            if seen.insert(p) {
                protocols.push(p.to_string());
            }
        }
    }
    (nodes.len() as i64, protocols)
}

async fn validate_definition_references(
    pool: &sqlx::PgPool,
    workspace_id: Uuid,
    workflow_id: Option<Uuid>,
    definition: &serde_json::Value,
) -> Result<(), ApiError> {
    let endpoint_ids = extract_referenced_endpoint_ids(definition).map_err(ApiError::Core)?;
    if !endpoint_ids.is_empty() {
        let matched: Vec<(Uuid,)> = sqlx::query_as(
            r#"
            SELECT e.id
            FROM endpoints e
            JOIN collections c ON e.collection_id = c.id
            WHERE e.id = ANY($1) AND c.workspace_id = $2
            "#,
        )
        .bind(&endpoint_ids)
        .bind(workspace_id)
        .fetch_all(pool)
        .await
        .map_err(ApiError::Database)?;

        if matched.len() != endpoint_ids.len() {
            return Err(ApiError::BadRequest(
                "all workflow request nodes must belong to the same workspace".into(),
            ));
        }
    }

    let file_ids = extract_referenced_file_ids(definition).map_err(ApiError::Core)?;
    if !file_ids.is_empty() {
        let Some(wf_id) = workflow_id else {
            return Err(ApiError::BadRequest(
                "cannot reference workflow files before the workflow is created".into(),
            ));
        };

        let matched: Vec<(Uuid,)> = sqlx::query_as(
            r#"
            SELECT id
            FROM workflow_files
            WHERE id = ANY($1) AND workflow_id = $2 AND workspace_id = $3
            "#,
        )
        .bind(&file_ids)
        .bind(wf_id)
        .bind(workspace_id)
        .fetch_all(pool)
        .await
        .map_err(ApiError::Database)?;

        if matched.len() != file_ids.len() {
            return Err(ApiError::BadRequest(
                "all referenced files must belong to this workflow".into(),
            ));
        }
    }

    Ok(())
}

// === Workspace Endpoints Picker ===

pub async fn list_workspace_endpoints(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<WorkspaceEndpointSummary>>, ApiError> {
    let _ = get_workspace_role(&state, workspace_id, auth.user.id).await?;

    let rows: Vec<WorkspaceEndpointRow> = sqlx::query_as(
        r#"
        SELECT e.id, e.collection_id, c.name AS collection_name, c.settings AS collection_settings,
               e.folder_id, e.name, e.protocol, e.config, e.sort_order, e.version, e.created_at, e.updated_at
        FROM endpoints e
        JOIN collections c ON e.collection_id = c.id
        WHERE c.workspace_id = $1
        ORDER BY c.sort_order ASC, c.name ASC, e.sort_order ASC, e.name ASC
        "#,
    )
    .bind(workspace_id)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let folder_rows: Vec<WorkspaceFolderRow> = sqlx::query_as(
        r#"
        SELECT cf.id, cf.collection_id, cf.parent_folder_id, cf.name,
               cf.grpc_url, cf.swagger_url, cf.settings
        FROM collection_folders cf
        JOIN collections c ON cf.collection_id = c.id
        WHERE c.workspace_id = $1
        "#,
    )
    .bind(workspace_id)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    // Build lookup map of folders and collection-level signals for type classification
    let mut folders_map: HashMap<Uuid, FolderHierarchyNode> = HashMap::with_capacity(folder_rows.len());
    let mut folder_collection_ids: Vec<(Uuid, Uuid)> = Vec::with_capacity(folder_rows.len());
    for f in folder_rows {
        folder_collection_ids.push((f.id, f.collection_id));
        folders_map.insert(
            f.id,
            FolderHierarchyNode {
                parent_folder_id: f.parent_folder_id,
                name: f.name,
                grpc_url: f.grpc_url,
                swagger_url: f.swagger_url,
                settings: f.settings,
            },
        );
    }

    let mut collection_settings_map: HashMap<Uuid, &serde_json::Value> = HashMap::new();
    let mut collection_all_grpc: HashMap<Uuid, bool> = HashMap::new();
    for row in &rows {
        collection_settings_map
            .entry(row.collection_id)
            .or_insert(&row.collection_settings);
        let is_grpc = row.protocol.eq_ignore_ascii_case("grpc");
        collection_all_grpc
            .entry(row.collection_id)
            .and_modify(|all| *all = *all && is_grpc)
            .or_insert(is_grpc);
    }

    let mut collection_has_swagger: HashSet<Uuid> = HashSet::new();
    let mut collection_has_grpc: HashSet<Uuid> = HashSet::new();
    let empty_settings = serde_json::json!({});
    for (folder_id, collection_id) in folder_collection_ids {
        if let Some(node) = folders_map.get(&folder_id) {
            let coll_settings = collection_settings_map
                .get(&collection_id)
                .copied()
                .unwrap_or(&empty_settings);
            if is_swagger_folder_node(folder_id, node, coll_settings) {
                collection_has_swagger.insert(collection_id);
            }
            if is_grpc_folder_node(folder_id, node, coll_settings) {
                collection_has_grpc.insert(collection_id);
            }
        }
    }

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let protocol = Protocol::from_str_opt(&row.protocol)
            .ok_or_else(|| ApiError::Internal("corrupted endpoint protocol".into()))?;
        let folder_path = resolve_folder_path(row.folder_id, &folders_map);
        let collection_type = resolve_endpoint_collection_type(
            row.folder_id,
            protocol,
            &row.config,
            &row.collection_settings,
            &folders_map,
            collection_has_swagger.contains(&row.collection_id),
            collection_has_grpc.contains(&row.collection_id),
            collection_all_grpc.get(&row.collection_id).copied().unwrap_or(false),
        );
        out.push(WorkspaceEndpointSummary {
            id: row.id,
            collection_id: row.collection_id,
            collection_name: row.collection_name,
            collection_type,
            folder_id: row.folder_id,
            folder_path,
            name: row.name,
            protocol,
            config: row.config,
            sort_order: row.sort_order,
            version: row.version,
            created_at: row.created_at,
            updated_at: row.updated_at,
        });
    }

    Ok(Json(out))
}

// === Workflows CRUD ===

pub async fn list_workflows(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<WorkflowSummary>>, ApiError> {
    let _ = get_workspace_role(&state, workspace_id, auth.user.id).await?;

    let rows: Vec<WorkflowSummaryRow> = sqlx::query_as(
        r#"
        SELECT
            w.id,
            w.workspace_id,
            w.name,
            w.description,
            w.definition,
            w.sort_order,
            w.version,
            COALESCE(f.cnt, 0) AS file_count,
            lr.status AS last_run_status,
            lr.started_at AS last_run_at,
            lr.workflow_version AS last_run_version,
            lr.workflow_is_draft AS last_run_is_draft,
            lr.triggered_by_name AS last_run_by_name,
            w.created_at,
            w.updated_at
        FROM workflows w
        LEFT JOIN (
            SELECT workflow_id, COUNT(*)::BIGINT AS cnt
            FROM workflow_files
            GROUP BY workflow_id
        ) f ON f.workflow_id = w.id
        LEFT JOIN LATERAL (
            SELECT r.status, r.started_at, r.workflow_version, r.workflow_is_draft,
                   u.name AS triggered_by_name
            FROM workflow_runs r
            LEFT JOIN users u ON r.triggered_by = u.id
            WHERE r.workflow_id = w.id AND r.deleted_at IS NULL
            ORDER BY r.started_at DESC
            LIMIT 1
        ) lr ON true
        WHERE w.workspace_id = $1
        ORDER BY w.sort_order ASC, w.name ASC
        "#,
    )
    .bind(workspace_id)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let summaries = rows
        .into_iter()
        .map(|row| {
            let (node_count, protocols) = summarize_definition(&row.definition);
            WorkflowSummary {
                id: row.id,
                workspace_id: row.workspace_id,
                name: row.name,
                description: row.description,
                sort_order: row.sort_order,
                version: row.version,
                node_count,
                protocols,
                file_count: row.file_count,
                last_run_status: row.last_run_status,
                last_run_at: row.last_run_at,
                last_run_version: row.last_run_version,
                last_run_is_draft: row.last_run_is_draft.unwrap_or(false),
                last_run_by_name: row.last_run_by_name,
                created_at: row.created_at,
                updated_at: row.updated_at,
            }
        })
        .collect();

    Ok(Json(summaries))
}

pub async fn create_workflow(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<CreateWorkflowDto>,
) -> Result<Json<WorkflowDetailResponse>, ApiError> {
    let _ = get_workspace_role(&state, workspace_id, auth.user.id).await?;

    let name = dto.name.trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("workflow name cannot be empty".into()));
    }

    let description = dto.description.unwrap_or_default().trim().to_string();
    let definition = dto.definition.unwrap_or_else(default_workflow_definition);

    validate_definition_references(&state.pool, workspace_id, None, &definition).await?;

    let workflow_id = Uuid::new_v4();
    let row: WorkflowRow = sqlx::query_as(
        r#"
        INSERT INTO workflows (id, workspace_id, name, description, definition, created_by)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        "#,
    )
    .bind(workflow_id)
    .bind(workspace_id)
    .bind(name)
    .bind(&description)
    .bind(&definition)
    .bind(auth.user.id)
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id,
        entity: "workflow".into(),
        action: "create".into(),
        entity_id: workflow_id,
    });

    Ok(Json(WorkflowDetailResponse {
        workflow: row.into(),
        files: Vec::new(),
    }))
}

pub async fn get_workflow(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<WorkflowDetailResponse>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let row: WorkflowRow = sqlx::query_as(
        r#"
        SELECT id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        FROM workflows
        WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let file_rows: Vec<WorkflowFileMetaRow> = sqlx::query_as(
        r#"
        SELECT id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, created_by, created_at, updated_at
        FROM workflow_files
        WHERE workflow_id = $1
        ORDER BY created_at ASC, name ASC
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(WorkflowDetailResponse {
        workflow: row.into(),
        files: file_rows.into_iter().map(Into::into).collect(),
    }))
}

pub async fn update_workflow(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<UpdateWorkflowDto>,
) -> Result<Json<WorkflowDetailResponse>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let current: WorkflowRow = sqlx::query_as(
        r#"
        SELECT id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        FROM workflows
        WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("workflow not found".into()))?;

    if let Some(expected_ver) = dto.version {
        if expected_ver != current.version {
            return Err(ApiError::Conflict(format!(
                "workflow version mismatch: expected {}, but server has {}",
                expected_ver, current.version
            )));
        }
    }

    let new_name = match dto.name {
        Some(n) => {
            let trimmed = n.trim();
            if trimmed.is_empty() {
                return Err(ApiError::BadRequest("workflow name cannot be empty".into()));
            }
            trimmed.to_string()
        }
        None => current.name.clone(),
    };
    let new_description = dto
        .description
        .map(|d| d.trim().to_string())
        .unwrap_or_else(|| current.description.clone());
    let new_sort = dto.sort_order.unwrap_or(current.sort_order);
    let new_definition = match dto.definition {
        Some(def) => {
            validate_definition_references(&state.pool, ws_id, Some(id), &def).await?;
            def
        }
        None => current.definition.clone(),
    };
    let content_changed = workflow_content_changed(
        &current.name,
        &current.description,
        &current.definition,
        &new_name,
        &new_description,
        &new_definition,
    );
    let next_version = next_workflow_version(current.version, content_changed);

    // Taken last, right before the write: refused while the live room holds unsaved edits; edits
    // the room accepts from here on are replayed onto the saved definition by `finish`.
    let guard = if dto.collab_guard {
        Some(
            state
                .collab
                .begin_guarded_save(id, current.version, Some(deferred_persist(&state)))
                .map_err(|refusal| ApiError::Conflict(refusal.to_string()))?,
        )
    } else {
        None
    };

    // `version = $8` makes the read-check-write atomic against a concurrent save.
    let updated: WorkflowRow = sqlx::query_as(
        r#"
        UPDATE workflows
        SET name = $1, description = $2, definition = $3, sort_order = $4, version = $5,
            updated_at = CASE WHEN $7 THEN NOW() ELSE updated_at END
        WHERE id = $6 AND version = $8
        RETURNING id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        "#,
    )
    .bind(&new_name)
    .bind(&new_description)
    .bind(&new_definition)
    .bind(new_sort)
    .bind(next_version)
    .bind(id)
    .bind(content_changed)
    .bind(current.version)
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| {
        ApiError::Conflict(format!(
            "workflow version mismatch: expected {}, but it changed while saving",
            current.version
        ))
    })?;

    // Live collab rooms only need to rebase when the persisted content (and version) moved.
    // Settled right after the commit, before any further fallible query, so a failed file
    // lookup never leaves the room on the old version.
    if content_changed {
        match guard {
            Some(guard) => guard.finish(updated.version, &updated.definition),
            None => state.collab.notify_saved(id, updated.version, &updated.definition),
        }
    }

    let file_rows: Vec<WorkflowFileMetaRow> = sqlx::query_as(
        r#"
        SELECT id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, created_by, created_at, updated_at
        FROM workflow_files
        WHERE workflow_id = $1
        ORDER BY created_at ASC, name ASC
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    // A no-op save (identical content and order) is not broadcast to collaborators
    if content_changed || new_sort != current.sort_order {
        let _ = state.tx_ws.send(WsSyncEvent {
            workspace_id: ws_id,
            entity: "workflow".into(),
            action: "update".into(),
            entity_id: id,
        });
    }
    Ok(Json(WorkflowDetailResponse {
        workflow: updated.into(),
        files: file_rows.into_iter().map(Into::into).collect(),
    }))
}

/// Persists, in the background, the edits of a room whose last participant left while a
/// guarded save was in flight (see [`crate::collab::GuardedSave`]).
fn deferred_persist(state: &SharedState) -> crate::collab::DeferredPersist<'static> {
    let state = state.clone();
    Box::new(move |job| crate::handlers::workflow_collab::spawn_persist(&state, job))
}

/// Saves the definition of a collaborative room that closed with unsaved multi-user edits.
/// Uses the same validation, optimistic version check, version bump and sync broadcast as
/// [`update_workflow`]. Returns the new version, or `None` when the workflow changed meanwhile
/// (someone saved through REST) and the room state was therefore stale.
pub async fn persist_collab_definition(
    state: &SharedState,
    job: crate::collab::PersistJob,
) -> Result<Option<i32>, ApiError> {
    validate_definition_references(
        &state.pool,
        job.workspace_id,
        Some(job.workflow_id),
        &job.definition,
    )
    .await?;

    let row: Option<(i32,)> = sqlx::query_as(
        r#"
        UPDATE workflows
        SET definition = $1, version = version + 1, updated_at = NOW()
        WHERE id = $2 AND version = $3
        RETURNING version
        "#,
    )
    .bind(&job.definition)
    .bind(job.workflow_id)
    .bind(job.expected_version)
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let Some((version,)) = row else {
        return Ok(None);
    };
    // A room loading this workflow right now must not install the version just replaced.
    state.collab.note_persisted(job.workflow_id);

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: job.workspace_id,
        entity: "workflow".into(),
        action: "update".into(),
        entity_id: job.workflow_id,
    });
    Ok(Some(version))
}

pub async fn delete_workflow(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    sqlx::query("DELETE FROM workflows WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await
        .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow".into(),
        action: "delete".into(),
        entity_id: id,
    });

    Ok(Json(json!({ "message": "workflow deleted" })))
}

#[derive(sqlx::FromRow)]
struct WorkflowFileCopyRow {
    id: Uuid,
    name: String,
    content_type: String,
    size_bytes: i32,
    sha256: String,
    data: Vec<u8>,
}

pub async fn duplicate_workflow(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<WorkflowDetailResponse>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;

    let source: WorkflowRow = sqlx::query_as(
        r#"
        SELECT id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        FROM workflows
        WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("workflow not found".into()))?;

    let source_files: Vec<WorkflowFileCopyRow> = sqlx::query_as(
        r#"
        SELECT id, name, content_type, size_bytes, sha256, data
        FROM workflow_files
        WHERE workflow_id = $1
        ORDER BY created_at ASC
        "#,
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let mut id_map = HashMap::with_capacity(source_files.len());
    for file in &source_files {
        id_map.insert(file.id, Uuid::new_v4());
    }

    let cloned_definition = remap_definition_file_ids(&source.definition, &id_map);
    let new_workflow_id = Uuid::new_v4();
    let new_name = format!("{} (Copy)", source.name);

    let inserted: WorkflowRow = sqlx::query_as(
        r#"
        INSERT INTO workflows (id, workspace_id, name, description, definition, sort_order, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        "#,
    )
    .bind(new_workflow_id)
    .bind(ws_id)
    .bind(&new_name)
    .bind(&source.description)
    .bind(&cloned_definition)
    .bind(source.sort_order)
    .bind(auth.user.id)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::Database)?;

    let mut cloned_files = Vec::with_capacity(source_files.len());
    for file in source_files {
        let Some(&new_file_id) = id_map.get(&file.id) else {
            continue;
        };
        let file_meta: WorkflowFileMetaRow = sqlx::query_as(
            r#"
            INSERT INTO workflow_files (id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, data, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, created_by, created_at, updated_at
            "#,
        )
        .bind(new_file_id)
        .bind(new_workflow_id)
        .bind(ws_id)
        .bind(&file.name)
        .bind(&file.content_type)
        .bind(file.size_bytes)
        .bind(&file.sha256)
        .bind(&file.data)
        .bind(auth.user.id)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::Database)?;
        cloned_files.push(file_meta.into());
    }

    tx.commit().await.map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow".into(),
        action: "create".into(),
        entity_id: new_workflow_id,
    });

    Ok(Json(WorkflowDetailResponse {
        workflow: inserted.into(),
        files: cloned_files,
    }))
}

// === Workflow Files (PostgreSQL BYTEA Blob Storage, Max 512 KB) ===

pub async fn list_workflow_files(
    auth: AuthUser,
    Path(workflow_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<WorkflowFileMeta>>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let rows: Vec<WorkflowFileMetaRow> = sqlx::query_as(
        r#"
        SELECT id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, created_by, created_at, updated_at
        FROM workflow_files
        WHERE workflow_id = $1
        ORDER BY created_at ASC, name ASC
        "#,
    )
    .bind(workflow_id)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

pub async fn upload_workflow_file(
    auth: AuthUser,
    Path(workflow_id): Path<Uuid>,
    State(state): State<SharedState>,
    mut multipart: Multipart,
) -> Result<Json<WorkflowFileMeta>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let (existing_count,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*)::BIGINT FROM workflow_files WHERE workflow_id = $1",
    )
    .bind(workflow_id)
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    if existing_count >= MAX_FILES_PER_WORKFLOW {
        return Err(ApiError::BadRequest(format!(
            "workflow has reached the maximum of {MAX_FILES_PER_WORKFLOW} stored files"
        )));
    }

    let mut file_name: Option<String> = None;
    let mut content_type: Option<String> = None;
    let mut data: Option<Vec<u8>> = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| ApiError::BadRequest(format!("invalid multipart upload: {e}")))?
    {
        let field_name = field.name().unwrap_or("").to_string();
        if field_name == "file" || field.file_name().is_some() {
            if let Some(fname) = field.file_name() {
                let sanitized = fname.trim();
                if !sanitized.is_empty() {
                    file_name = Some(sanitized.to_string());
                }
            }
            if let Some(ct) = field.content_type() {
                let trimmed = ct.trim();
                if !trimmed.is_empty() {
                    content_type = Some(trimmed.to_string());
                }
            }

            let bytes = field.bytes().await.map_err(|e| {
                let msg = e.to_string();
                if msg.to_ascii_lowercase().contains("length limit") {
                    ApiError::PayloadTooLarge(format!(
                        "file exceeds maximum allowed size of {MAX_WORKFLOW_FILE_BYTES} bytes (512 KB)"
                    ))
                } else {
                    ApiError::BadRequest(format!("failed to read uploaded file: {e}"))
                }
            })?;

            if bytes.len() > MAX_WORKFLOW_FILE_BYTES {
                return Err(ApiError::PayloadTooLarge(format!(
                    "file size ({} bytes) exceeds maximum allowed size of {MAX_WORKFLOW_FILE_BYTES} bytes (512 KB)",
                    bytes.len()
                )));
            }
            validate_workflow_file_size(bytes.len()).map_err(ApiError::Core)?;
            data = Some(bytes.to_vec());
            break;
        }
    }

    let raw_bytes = data.ok_or_else(|| ApiError::BadRequest("missing 'file' multipart field".into()))?;
    let final_name = file_name
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "upload.bin".to_string());
    let final_name = if final_name.len() > 255 {
        final_name.chars().take(255).collect()
    } else {
        final_name
    };
    let final_content_type = content_type.unwrap_or_else(|| "application/octet-stream".to_string());
    let size_bytes = i32::try_from(raw_bytes.len())
        .map_err(|_| ApiError::PayloadTooLarge("file exceeds 512 KB limit".into()))?;

    let mut hasher = Sha256::new();
    hasher.update(&raw_bytes);
    let sha256 = hex::encode(hasher.finalize());

    let file_id = Uuid::new_v4();
    let row: WorkflowFileMetaRow = sqlx::query_as(
        r#"
        INSERT INTO workflow_files (id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, data, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING id, workflow_id, workspace_id, name, content_type, size_bytes, sha256, created_by, created_at, updated_at
        "#,
    )
    .bind(file_id)
    .bind(workflow_id)
    .bind(ws_id)
    .bind(&final_name)
    .bind(&final_content_type)
    .bind(size_bytes)
    .bind(&sha256)
    .bind(&raw_bytes)
    .bind(auth.user.id)
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow_file".into(),
        action: "create".into(),
        entity_id: workflow_id,
    });

    Ok(Json(row.into()))
}

#[derive(sqlx::FromRow)]
struct WorkflowFileContentRow {
    name: String,
    content_type: String,
    sha256: String,
    data: Vec<u8>,
}

pub async fn download_workflow_file(
    auth: AuthUser,
    Path((workflow_id, file_id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    State(state): State<SharedState>,
) -> Result<Response, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let row: WorkflowFileContentRow = sqlx::query_as(
        r#"
        SELECT name, content_type, sha256, data
        FROM workflow_files
        WHERE id = $1 AND workflow_id = $2
        "#,
    )
    .bind(file_id)
    .bind(workflow_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("workflow file not found".into()))?;

    let etag_value = format!("\"{}\"", row.sha256);
    if let Some(if_none_match) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if if_none_match.trim() == etag_value || if_none_match.trim() == row.sha256 {
            let mut resp_headers = HeaderMap::new();
            if let Ok(etag_hdr) = HeaderValue::from_str(&etag_value) {
                resp_headers.insert(header::ETAG, etag_hdr);
            }
            return Ok((StatusCode::NOT_MODIFIED, resp_headers).into_response());
        }
    }

    let mut resp_headers = HeaderMap::new();
    let ct = HeaderValue::from_str(&row.content_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    resp_headers.insert(header::CONTENT_TYPE, ct);
    if let Ok(etag_hdr) = HeaderValue::from_str(&etag_value) {
        resp_headers.insert(header::ETAG, etag_hdr);
    }
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    let safe_filename = row.name.replace(['"', '\\', '\r', '\n'], "_");
    if let Ok(cd) = HeaderValue::from_str(&format!("inline; filename=\"{safe_filename}\"")) {
        resp_headers.insert(header::CONTENT_DISPOSITION, cd);
    }

    Ok((StatusCode::OK, resp_headers, row.data).into_response())
}

pub async fn delete_workflow_file(
    auth: AuthUser,
    Path((workflow_id, file_id)): Path<(Uuid, Uuid)>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let result = sqlx::query("DELETE FROM workflow_files WHERE id = $1 AND workflow_id = $2")
        .bind(file_id)
        .bind(workflow_id)
        .execute(&state.pool)
        .await
        .map_err(ApiError::Database)?;

    if result.rows_affected() == 0 {
        return Err(ApiError::NotFound("workflow file not found".into()));
    }

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow_file".into(),
        action: "delete".into(),
        entity_id: workflow_id,
    });

    Ok(Json(json!({ "message": "workflow file deleted" })))
}

// === Workflow Run History ===

pub async fn list_workflow_runs(
    auth: AuthUser,
    Path(workflow_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<Vec<WorkflowRun>>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let rows: Vec<WorkflowRunRow> = sqlx::query_as(
        r#"
        SELECT r.id, r.workflow_id, r.workspace_id, r.triggered_by,
               u.name AS triggered_by_name,
               u.email AS triggered_by_email,
               u.avatar AS triggered_by_avatar,
               r.workflow_version, r.workflow_is_draft,
               r.environment_id, r.environment_name, r.client_version,
               r.mode, r.status,
               r.total_steps, r.passed_assertions, r.failed_assertions, r.duration_ms,
               r.summary, r.started_at, r.finished_at
        FROM workflow_runs r
        LEFT JOIN users u ON r.triggered_by = u.id
        WHERE r.workflow_id = $1 AND r.deleted_at IS NULL
        ORDER BY r.started_at DESC
        LIMIT $2
        "#,
    )
    .bind(workflow_id)
    .bind(MAX_RUNS_PER_WORKFLOW)
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

pub async fn create_workflow_run(
    auth: AuthUser,
    Path(workflow_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<CreateWorkflowRunDto>,
) -> Result<Json<WorkflowRun>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    if dto.mode != "test" && dto.mode != "live" {
        return Err(ApiError::BadRequest("mode must be 'test' or 'live'".into()));
    }
    if !matches!(dto.status.as_str(), "passed" | "failed" | "stopped" | "error") {
        return Err(ApiError::BadRequest(
            "status must be one of: passed, failed, stopped, error".into(),
        ));
    }

    let summary_size = serde_json::to_vec(&dto.summary).map(|v| v.len()).unwrap_or(0);
    if summary_size > MAX_WORKFLOW_RUN_SUMMARY_BYTES {
        return Err(ApiError::PayloadTooLarge(format!(
            "workflow run summary exceeds maximum allowed size of {MAX_WORKFLOW_RUN_SUMMARY_BYTES} bytes"
        )));
    }

    let (current_db_version,): (i32,) = sqlx::query_as(
        "SELECT version FROM workflows WHERE id = $1",
    )
    .bind(workflow_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::NotFound("workflow not found".into()))?;

    let workflow_version = resolve_workflow_run_version(dto.workflow_version, current_db_version);
    let workflow_is_draft = dto.workflow_is_draft.unwrap_or(false);
    let mut environment_name = normalize_optional_run_label(dto.environment_name.as_deref(), 255);
    let client_version = normalize_optional_run_label(dto.client_version.as_deref(), 64);

    // Validate optional environment_id belongs to this workspace; gracefully drop FK if missing/deleted mid-run
    let validated_environment_id = if let Some(env_id) = dto.environment_id {
        let matched_env: Option<(String,)> = sqlx::query_as(
            "SELECT name FROM environments WHERE id = $1 AND workspace_id = $2",
        )
        .bind(env_id)
        .bind(ws_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(ApiError::Database)?;

        if let Some((db_env_name,)) = matched_env {
            if environment_name.is_none() {
                environment_name = normalize_optional_run_label(Some(&db_env_name), 255);
            }
            Some(env_id)
        } else {
            None
        }
    } else {
        None
    };

    let run_id = Uuid::new_v4();
    let started_at = dto.started_at.unwrap_or_else(Utc::now);
    let finished_at = dto.finished_at.or_else(|| Some(Utc::now()));

    let row: WorkflowRunRow = sqlx::query_as(
        r#"
        INSERT INTO workflow_runs (
            id, workflow_id, workspace_id, triggered_by,
            workflow_version, workflow_is_draft, environment_id, environment_name, client_version,
            mode, status, total_steps, passed_assertions, failed_assertions, duration_ms,
            summary, started_at, finished_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
        RETURNING id, workflow_id, workspace_id, triggered_by,
                  NULL::VARCHAR AS triggered_by_name,
                  NULL::VARCHAR AS triggered_by_email,
                  NULL::VARCHAR AS triggered_by_avatar,
                  workflow_version, workflow_is_draft, environment_id, environment_name, client_version,
                  mode, status, total_steps, passed_assertions, failed_assertions, duration_ms,
                  summary, started_at, finished_at
        "#,
    )
    .bind(run_id)
    .bind(workflow_id)
    .bind(ws_id)
    .bind(auth.user.id)
    .bind(workflow_version)
    .bind(workflow_is_draft)
    .bind(validated_environment_id)
    .bind(&environment_name)
    .bind(&client_version)
    .bind(&dto.mode)
    .bind(&dto.status)
    .bind(dto.total_steps)
    .bind(dto.passed_assertions)
    .bind(dto.failed_assertions)
    .bind(dto.duration_ms)
    .bind(&dto.summary)
    .bind(started_at)
    .bind(finished_at)
    .fetch_one(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    // Soft-archive older active runs beyond MAX_RUNS_PER_WORKFLOW so all runs remain auditable in DB
    let _ = sqlx::query(
        r#"
        UPDATE workflow_runs
        SET deleted_at = NOW(),
            deleted_by = NULL,
            delete_reason = 'pruned'
        WHERE workflow_id = $1
          AND deleted_at IS NULL
          AND id NOT IN (
              SELECT id FROM workflow_runs
              WHERE workflow_id = $1 AND deleted_at IS NULL
              ORDER BY started_at DESC
              LIMIT $2
          )
        "#,
    )
    .bind(workflow_id)
    .bind(MAX_RUNS_PER_WORKFLOW)
    .execute(&state.pool)
    .await;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow_run".into(),
        action: "create".into(),
        entity_id: workflow_id,
    });

    let mut run: WorkflowRun = row.into();
    run.triggered_by_user = Some(WorkflowRunUser {
        id: auth.user.id,
        name: auth.user.name,
        email: auth.user.email,
        avatar: auth.user.avatar,
    });

    Ok(Json(run))
}

pub async fn delete_workflow_run(
    auth: AuthUser,
    Path((workflow_id, run_id)): Path<(Uuid, Uuid)>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let result = sqlx::query(
        r#"
        UPDATE workflow_runs
        SET deleted_at = NOW(),
            deleted_by = $3,
            delete_reason = 'deleted'
        WHERE id = $1 AND workflow_id = $2 AND deleted_at IS NULL
        "#,
    )
    .bind(run_id)
    .bind(workflow_id)
    .bind(auth.user.id)
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    if result.rows_affected() == 0 {
        return Err(ApiError::NotFound("workflow run not found".into()));
    }

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow_run".into(),
        action: "delete".into(),
        entity_id: workflow_id,
    });

    Ok(Json(json!({ "message": "workflow run deleted" })))
}

pub async fn clear_workflow_runs(
    auth: AuthUser,
    Path(workflow_id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = get_workspace_role(&state, ws_id, auth.user.id).await?;

    let result = sqlx::query(
        r#"
        UPDATE workflow_runs
        SET deleted_at = NOW(),
            deleted_by = $2,
            delete_reason = 'cleared'
        WHERE workflow_id = $1 AND deleted_at IS NULL
        "#,
    )
    .bind(workflow_id)
    .bind(auth.user.id)
    .execute(&state.pool)
    .await
    .map_err(ApiError::Database)?;

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow_run".into(),
        action: "delete".into(),
        entity_id: workflow_id,
    });

    Ok(Json(json!({
        "message": "workflow runs cleared",
        "deleted": result.rows_affected()
    })))
}
