use std::collections::{HashMap, HashSet};

use axum::extract::{Multipart, Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use rust_core::dto::{
    default_workflow_definition, extract_referenced_endpoint_ids, extract_referenced_file_ids,
    remap_definition_file_ids, validate_workflow_file_size, CreateWorkflowDto,
    CreateWorkflowRunDto, UpdateWorkflowDto, WorkflowDetailResponse, WorkflowSummary,
    WorkspaceEndpointSummary, WsSyncEvent, MAX_FILES_PER_WORKFLOW, MAX_RUNS_PER_WORKFLOW,
    MAX_WORKFLOW_FILE_BYTES,
};
use rust_core::models::{Protocol, Workflow, WorkflowFileMeta, WorkflowRun};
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
        Self {
            id: row.id,
            workflow_id: row.workflow_id,
            workspace_id: row.workspace_id,
            triggered_by: row.triggered_by,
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
    let _ = get_workspace_role(&state.pool, workspace_id, auth.user.id).await?;

    let rows: Vec<WorkspaceEndpointRow> = sqlx::query_as(
        r#"
        SELECT e.id, e.collection_id, c.name AS collection_name, e.folder_id,
               e.name, e.protocol, e.config, e.sort_order, e.version, e.created_at, e.updated_at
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

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let protocol = Protocol::from_str_opt(&row.protocol)
            .ok_or_else(|| ApiError::Internal("corrupted endpoint protocol".into()))?;
        out.push(WorkspaceEndpointSummary {
            id: row.id,
            collection_id: row.collection_id,
            collection_name: row.collection_name,
            folder_id: row.folder_id,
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
    let _ = get_workspace_role(&state.pool, workspace_id, auth.user.id).await?;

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
            w.created_at,
            w.updated_at
        FROM workflows w
        LEFT JOIN (
            SELECT workflow_id, COUNT(*)::BIGINT AS cnt
            FROM workflow_files
            GROUP BY workflow_id
        ) f ON f.workflow_id = w.id
        LEFT JOIN LATERAL (
            SELECT status, started_at
            FROM workflow_runs r
            WHERE r.workflow_id = w.id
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
    let _ = get_workspace_role(&state.pool, workspace_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
        None => current.name,
    };
    let new_description = dto
        .description
        .map(|d| d.trim().to_string())
        .unwrap_or(current.description);
    let new_sort = dto.sort_order.unwrap_or(current.sort_order);
    let new_definition = match dto.definition {
        Some(def) => {
            validate_definition_references(&state.pool, ws_id, Some(id), &def).await?;
            def
        }
        None => current.definition,
    };
    let next_version = current.version + 1;

    let updated: WorkflowRow = sqlx::query_as(
        r#"
        UPDATE workflows
        SET name = $1, description = $2, definition = $3, sort_order = $4, version = $5, updated_at = NOW()
        WHERE id = $6
        RETURNING id, workspace_id, name, description, definition, sort_order, version, created_by, created_at, updated_at
        "#,
    )
    .bind(&new_name)
    .bind(&new_description)
    .bind(&new_definition)
    .bind(new_sort)
    .bind(next_version)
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

    let _ = state.tx_ws.send(WsSyncEvent {
        workspace_id: ws_id,
        entity: "workflow".into(),
        action: "update".into(),
        entity_id: id,
    });

    Ok(Json(WorkflowDetailResponse {
        workflow: updated.into(),
        files: file_rows.into_iter().map(Into::into).collect(),
    }))
}

pub async fn delete_workflow(
    auth: AuthUser,
    Path(id): Path<Uuid>,
    State(state): State<SharedState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws_id = get_workspace_id_for_workflow(&state.pool, id).await?;
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

    let rows: Vec<WorkflowRunRow> = sqlx::query_as(
        r#"
        SELECT id, workflow_id, workspace_id, triggered_by, mode, status,
               total_steps, passed_assertions, failed_assertions, duration_ms,
               summary, started_at, finished_at
        FROM workflow_runs
        WHERE workflow_id = $1
        ORDER BY started_at DESC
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
    let _ = get_workspace_role(&state.pool, ws_id, auth.user.id).await?;

    if dto.mode != "test" && dto.mode != "live" {
        return Err(ApiError::BadRequest("mode must be 'test' or 'live'".into()));
    }
    if !matches!(dto.status.as_str(), "passed" | "failed" | "stopped" | "error") {
        return Err(ApiError::BadRequest(
            "status must be one of: passed, failed, stopped, error".into(),
        ));
    }

    let run_id = Uuid::new_v4();
    let started_at = dto.started_at.unwrap_or_else(Utc::now);
    let finished_at = dto.finished_at.or_else(|| Some(Utc::now()));

    let row: WorkflowRunRow = sqlx::query_as(
        r#"
        INSERT INTO workflow_runs (
            id, workflow_id, workspace_id, triggered_by, mode, status,
            total_steps, passed_assertions, failed_assertions, duration_ms,
            summary, started_at, finished_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING id, workflow_id, workspace_id, triggered_by, mode, status,
                  total_steps, passed_assertions, failed_assertions, duration_ms,
                  summary, started_at, finished_at
        "#,
    )
    .bind(run_id)
    .bind(workflow_id)
    .bind(ws_id)
    .bind(auth.user.id)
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

    // Prune older runs beyond MAX_RUNS_PER_WORKFLOW to keep PostgreSQL compact
    let _ = sqlx::query(
        r#"
        DELETE FROM workflow_runs
        WHERE workflow_id = $1
          AND id NOT IN (
              SELECT id FROM workflow_runs
              WHERE workflow_id = $1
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

    Ok(Json(row.into()))
}
