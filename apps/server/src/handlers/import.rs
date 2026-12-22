//! `POST /workspaces/{workspace_id}/import`: creates the collections and environments of an
//! imported file in one transaction.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, State};
use axum::Json;
use rust_core::crypto::encode_stored_value;
use rust_core::dto::{
    ImportCollectionDto, ImportCounts, ImportDto, ImportEndpointDto, ImportEnvironmentDto,
    ImportFolderDto, ImportResponse, ImportedCollection, ImportedItem, WsSyncEvent,
};
use rust_core::models::Protocol;
use serde_json::{json, Value};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::error::ApiError;
use crate::middleware::auth::{get_workspace_role, AuthUser};
use crate::state::SharedState;

/// Largest request body of this route.
pub const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_ENDPOINTS: usize = 5_000;
pub const MAX_FOLDERS: usize = 1_000;
pub const MAX_FOLDER_DEPTH: usize = 20;
/// Collections and environments, and variables per environment.
pub const MAX_CONTAINERS: usize = 200;
pub const MAX_VARIABLES: usize = 5_000;

const MAX_NAME_CHARS: usize = 255;
/// Rows per INSERT.
const CHUNK: usize = 500;

pub async fn import(
    auth: AuthUser,
    Path(workspace_id): Path<Uuid>,
    State(state): State<SharedState>,
    Json(dto): Json<ImportDto>,
) -> Result<Json<ImportResponse>, ApiError> {
    let _ = get_workspace_role(&state, workspace_id, auth.user.id).await?;
    validate(&dto).map_err(ApiError::BadRequest)?;

    let mut tx = state.pool.begin().await.map_err(ApiError::Database)?;
    let mut counts = ImportCounts::default();

    let mut taken = names(&mut tx, Names::Collections, workspace_id).await?;
    let mut collections = Vec::with_capacity(dto.collections.len());
    for collection in dto.collections {
        let name = free_name(&collection.name, &mut taken);
        collections.push(
            insert_collection(
                &mut tx,
                workspace_id,
                auth.user.id,
                name,
                collection,
                &mut counts,
            )
            .await?,
        );
    }

    let mut taken = names(&mut tx, Names::Environments, workspace_id).await?;
    let mut environments = Vec::with_capacity(dto.environments.len());
    for environment in dto.environments {
        let name = free_name(&environment.name, &mut taken);
        environments.push(
            insert_environment(
                &mut tx,
                workspace_id,
                auth.user.id,
                &state.encryption_key,
                name,
                environment,
                &mut counts,
            )
            .await?,
        );
    }
    tx.commit().await.map_err(ApiError::Database)?;

    // One event per collection and environment: clients reload its content with it.
    for (entity, id) in collections
        .iter()
        .map(|c| ("collection", c.id))
        .chain(environments.iter().map(|e| ("environment", e.id)))
    {
        let _ = state.tx_ws.send(WsSyncEvent {
            workspace_id,
            entity: entity.into(),
            action: "create".into(),
            entity_id: id,
        });
    }

    Ok(Json(ImportResponse {
        collections,
        environments,
        counts,
    }))
}

async fn insert_collection(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    user_id: Uuid,
    name: String,
    collection: ImportCollectionDto,
    counts: &mut ImportCounts,
) -> Result<ImportedCollection, ApiError> {
    let id = Uuid::new_v4();
    sqlx::query!(
        "INSERT INTO collections (id, workspace_id, name, settings) VALUES ($1, $2, $3, $4)",
        id,
        workspace_id,
        name,
        collection.settings.unwrap_or_else(|| json!({}))
    )
    .execute(&mut **tx)
    .await
    .map_err(ApiError::Database)?;

    let folder_ids: HashMap<u32, Uuid> = collection
        .folders
        .iter()
        .map(|f| (f.key, Uuid::new_v4()))
        .collect();
    insert_folders(tx, id, &collection.folders, &folder_ids).await?;
    let endpoint_ids = insert_endpoints(tx, id, &collection.endpoints, &folder_ids).await?;
    counts.examples += insert_examples(
        tx,
        workspace_id,
        user_id,
        &collection.endpoints,
        &endpoint_ids,
    )
    .await?;
    counts.collections += 1;
    counts.folders += collection.folders.len();
    counts.endpoints += endpoint_ids.len();
    Ok(ImportedCollection {
        id,
        name,
        endpoint_ids,
    })
}

async fn insert_folders(
    tx: &mut Transaction<'_, Postgres>,
    collection_id: Uuid,
    folders: &[ImportFolderDto],
    ids: &HashMap<u32, Uuid>,
) -> Result<(), ApiError> {
    // One statement for all: a foreign key is checked when the statement ends, so the
    // order of parents and children does not matter.
    if folders.is_empty() {
        return Ok(());
    }
    let url = |url: &Option<String>| {
        url.as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .map(str::to_owned)
    };
    let row_ids: Vec<Uuid> = folders.iter().map(|f| ids[&f.key]).collect();
    let parents: Vec<Option<Uuid>> = folders
        .iter()
        .map(|f| f.parent.and_then(|key| ids.get(&key).copied()))
        .collect();
    let names: Vec<String> = folders.iter().map(|f| f.name.trim().to_owned()).collect();
    let grpc_urls: Vec<Option<String>> = folders.iter().map(|f| url(&f.grpc_url)).collect();
    let swagger_urls: Vec<Option<String>> = folders.iter().map(|f| url(&f.swagger_url)).collect();
    let settings: Vec<Value> = folders
        .iter()
        .map(|f| f.settings.clone().unwrap_or_else(|| json!({})))
        .collect();
    let sort_orders: Vec<i32> = folders.iter().map(|f| f.sort_order).collect();
    sqlx::query!(
        r#"
        INSERT INTO collection_folders
            (id, collection_id, parent_folder_id, name, grpc_url, swagger_url, settings, sort_order)
        SELECT f.id, $1, f.parent, f.name, f.grpc_url, f.swagger_url, f.settings, f.sort_order
        FROM UNNEST($2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::jsonb[], $8::int[])
            AS f(id, parent, name, grpc_url, swagger_url, settings, sort_order)
        "#,
        collection_id,
        &row_ids,
        &parents as &[Option<Uuid>],
        &names,
        &grpc_urls as &[Option<String>],
        &swagger_urls as &[Option<String>],
        &settings,
        &sort_orders
    )
    .execute(&mut **tx)
    .await
    .map_err(ApiError::Database)?;
    Ok(())
}

async fn insert_endpoints(
    tx: &mut Transaction<'_, Postgres>,
    collection_id: Uuid,
    endpoints: &[ImportEndpointDto],
    folder_ids: &HashMap<u32, Uuid>,
) -> Result<Vec<Uuid>, ApiError> {
    let ids: Vec<Uuid> = endpoints.iter().map(|_| Uuid::new_v4()).collect();
    for (rows, ids) in endpoints.chunks(CHUNK).zip(ids.chunks(CHUNK)) {
        let folders: Vec<Option<Uuid>> = rows
            .iter()
            .map(|e| e.folder.and_then(|key| folder_ids.get(&key).copied()))
            .collect();
        let names: Vec<String> = rows.iter().map(|e| e.name.trim().to_owned()).collect();
        let protocols: Vec<String> = rows.iter().map(|e| e.protocol.clone()).collect();
        let configs: Vec<Value> = rows.iter().map(|e| e.config.clone()).collect();
        let sort_orders: Vec<i32> = rows.iter().map(|e| e.sort_order).collect();
        sqlx::query!(
            r#"
            INSERT INTO endpoints (id, collection_id, folder_id, name, protocol, config, sort_order, version)
            SELECT e.id, $1, e.folder, e.name, e.protocol, e.config, e.sort_order, 1
            FROM UNNEST($2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::jsonb[], $7::int[])
                AS e(id, folder, name, protocol, config, sort_order)
            "#,
            collection_id,
            ids,
            &folders as &[Option<Uuid>],
            &names,
            &protocols,
            &configs,
            &sort_orders
        )
        .execute(&mut **tx)
        .await
        .map_err(ApiError::Database)?;
    }
    Ok(ids)
}

async fn insert_examples(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    user_id: Uuid,
    endpoints: &[ImportEndpointDto],
    endpoint_ids: &[Uuid],
) -> Result<usize, ApiError> {
    let mut count = 0;
    for (endpoint, id) in endpoints.iter().zip(endpoint_ids) {
        let Some(example) = &endpoint.example else {
            continue;
        };
        let headers = if example.headers.is_object() {
            example.headers.clone()
        } else {
            json!({})
        };
        sqlx::query!(
            r#"
            INSERT INTO saved_responses (
                id, endpoint_id, workspace_id, created_by, status_code,
                response_headers, response_body, response_time_ms, response_size_bytes
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            "#,
            Uuid::new_v4(),
            id,
            workspace_id,
            user_id,
            example.status_code,
            headers,
            example.body,
            example.response_time_ms,
            i64::try_from(example.body.len()).unwrap_or(i64::MAX)
        )
        .execute(&mut **tx)
        .await
        .map_err(ApiError::Database)?;
        count += 1;
    }
    Ok(count)
}

async fn insert_environment(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    user_id: Uuid,
    encryption_key: &str,
    name: String,
    environment: ImportEnvironmentDto,
    counts: &mut ImportCounts,
) -> Result<ImportedItem, ApiError> {
    let id = Uuid::new_v4();
    sqlx::query!(
        "INSERT INTO environments (id, workspace_id, name, is_default) VALUES ($1, $2, $3, FALSE)",
        id,
        workspace_id,
        name
    )
    .execute(&mut **tx)
    .await
    .map_err(ApiError::Database)?;

    let mut ids = Vec::new();
    let mut keys = Vec::new();
    let mut values = Vec::new();
    let mut sensitive = Vec::new();
    let mut local_ids = Vec::new();
    let mut local_values = Vec::new();
    for variable in &environment.variables {
        let variable_id = Uuid::new_v4();
        let encode =
            |value: &str| encode_stored_value(value, variable.is_sensitive, encryption_key);
        ids.push(variable_id);
        keys.push(variable.key.trim().to_owned());
        values.push(encode(&variable.value)?);
        sensitive.push(variable.is_sensitive);
        if let Some(local) = &variable.local_value {
            local_ids.push(variable_id);
            local_values.push(encode(local)?);
        }
    }
    sqlx::query!(
        r#"
        INSERT INTO environment_variables (id, environment_id, key, value_encrypted, is_sensitive)
        SELECT v.id, $1, v.key, v.value, v.is_sensitive
        FROM UNNEST($2::uuid[], $3::text[], $4::text[], $5::bool[]) AS v(id, key, value, is_sensitive)
        "#,
        id,
        &ids,
        &keys,
        &values,
        &sensitive
    )
    .execute(&mut **tx)
    .await
    .map_err(ApiError::Database)?;
    sqlx::query!(
        r#"
        INSERT INTO environment_variable_local_values (variable_id, user_id, value_encrypted)
        SELECT v.id, $1, v.value FROM UNNEST($2::uuid[], $3::text[]) AS v(id, value)
        "#,
        user_id,
        &local_ids,
        &local_values
    )
    .execute(&mut **tx)
    .await
    .map_err(ApiError::Database)?;
    counts.environments += 1;
    counts.variables += ids.len();
    Ok(ImportedItem { id, name })
}

enum Names {
    Collections,
    Environments,
}

async fn names(
    tx: &mut Transaction<'_, Postgres>,
    of: Names,
    workspace_id: Uuid,
) -> Result<HashSet<String>, ApiError> {
    let names = match of {
        Names::Collections => {
            sqlx::query_scalar!(
                "SELECT name FROM collections WHERE workspace_id = $1",
                workspace_id
            )
            .fetch_all(&mut **tx)
            .await
        }
        Names::Environments => {
            sqlx::query_scalar!(
                "SELECT name FROM environments WHERE workspace_id = $1",
                workspace_id
            )
            .fetch_all(&mut **tx)
            .await
        }
    }
    .map_err(ApiError::Database)?;
    Ok(names.into_iter().collect())
}

/// `name`, or `name (2)`, `name (3)`, … when it is taken. The result is taken afterwards.
fn free_name(name: &str, taken: &mut HashSet<String>) -> String {
    let name = name.trim();
    let mut free = name.to_owned();
    let mut n = 2;
    while taken.contains(&free) {
        let suffix = format!(" ({n})");
        let keep = MAX_NAME_CHARS - suffix.len();
        free = name
            .chars()
            .take(keep)
            .collect::<String>()
            .trim_end()
            .to_owned()
            + &suffix;
        n += 1;
    }
    taken.insert(free.clone());
    free
}

/// Checks everything the database would refuse, or accept but should not.
///
/// The error names the item it is about.
fn validate(dto: &ImportDto) -> Result<(), String> {
    if dto.collections.is_empty() && dto.environments.is_empty() {
        return Err("nothing to import".into());
    }
    if dto.collections.len() + dto.environments.len() > MAX_CONTAINERS {
        return Err(format!(
            "an import can have {MAX_CONTAINERS} collections and environments"
        ));
    }
    let endpoints: usize = dto.collections.iter().map(|c| c.endpoints.len()).sum();
    if endpoints > MAX_ENDPOINTS {
        return Err(format!(
            "an import can have {MAX_ENDPOINTS} requests, this one has {endpoints}"
        ));
    }
    let folders: usize = dto.collections.iter().map(|c| c.folders.len()).sum();
    if folders > MAX_FOLDERS {
        return Err(format!(
            "an import can have {MAX_FOLDERS} folders, this one has {folders}"
        ));
    }
    for collection in &dto.collections {
        validate_collection(collection)?;
    }
    for environment in &dto.environments {
        validate_environment(environment)?;
    }
    Ok(())
}

fn validate_collection(collection: &ImportCollectionDto) -> Result<(), String> {
    let of = format!("collection \"{}\"", shown(&collection.name));
    validate_name(&collection.name, &of)?;
    validate_json(collection.settings.as_ref(), &of)?;

    let mut parents: HashMap<u32, Option<u32>> = HashMap::new();
    for folder in &collection.folders {
        let what = format!("folder \"{}\" in {of}", shown(&folder.name));
        validate_name(&folder.name, &what)?;
        validate_json(folder.settings.as_ref(), &what)?;
        validate_text(folder.grpc_url.as_deref(), 500, &what)?;
        validate_text(folder.swagger_url.as_deref(), 1000, &what)?;
        if parents.insert(folder.key, folder.parent).is_some() {
            return Err(format!("{what}: another folder has the same key"));
        }
    }
    for folder in &collection.folders {
        let what = || format!("folder \"{}\" in {of}", shown(&folder.name));
        let mut depth = 1;
        let mut parent = folder.parent;
        while let Some(key) = parent {
            depth += 1;
            if depth > collection.folders.len() + 1 {
                return Err(format!("{}: the folder is inside itself", what()));
            }
            parent = *parents
                .get(&key)
                .ok_or_else(|| format!("{}: its parent folder is missing", what()))?;
        }
        if depth > MAX_FOLDER_DEPTH {
            return Err(format!(
                "{}: folders can be {MAX_FOLDER_DEPTH} levels deep",
                what()
            ));
        }
    }

    for endpoint in &collection.endpoints {
        let what = format!("request \"{}\" in {of}", shown(&endpoint.name));
        validate_name(&endpoint.name, &what)?;
        if Protocol::from_str_opt(&endpoint.protocol).is_none() {
            return Err(format!(
                "{what}: unsupported protocol \"{}\"",
                shown(&endpoint.protocol)
            ));
        }
        if !endpoint.config.is_object() {
            return Err(format!("{what}: config must be an object"));
        }
        validate_json(Some(&endpoint.config), &what)?;
        if endpoint
            .folder
            .is_some_and(|key| !parents.contains_key(&key))
        {
            return Err(format!("{what}: its folder is missing"));
        }
        if let Some(example) = &endpoint.example {
            validate_text(Some(&example.body), usize::MAX, &what)?;
            validate_json(Some(&example.headers), &what)?;
        }
    }
    Ok(())
}

fn validate_environment(environment: &ImportEnvironmentDto) -> Result<(), String> {
    let of = format!("environment \"{}\"", shown(&environment.name));
    validate_name(&environment.name, &of)?;
    if environment.variables.len() > MAX_VARIABLES {
        return Err(format!("{of}: it can have {MAX_VARIABLES} variables"));
    }
    let mut keys = HashSet::new();
    for variable in &environment.variables {
        let key = variable.key.trim();
        let what = format!("variable \"{}\" in {of}", shown(key));
        validate_name(key, &what)?;
        validate_text(Some(&variable.value), usize::MAX, &what)?;
        validate_text(variable.local_value.as_deref(), usize::MAX, &what)?;
        if !keys.insert(key) {
            return Err(format!("{what}: it is listed twice"));
        }
    }
    Ok(())
}

fn validate_name(name: &str, what: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err(format!("{what}: the name is empty"));
    }
    validate_text(Some(name.trim()), MAX_NAME_CHARS, what)
}

fn validate_text(text: Option<&str>, max: usize, what: &str) -> Result<(), String> {
    let Some(text) = text else { return Ok(()) };
    if max != usize::MAX && text.chars().count() > max {
        return Err(format!("{what}: a text is longer than {max} characters"));
    }
    if text.contains('\0') {
        return Err(format!("{what}: a text contains a NUL character"));
    }
    Ok(())
}

/// PostgreSQL cannot store a NUL character, in text or in JSON.
fn validate_json(value: Option<&Value>, what: &str) -> Result<(), String> {
    fn has_nul(value: &Value) -> bool {
        match value {
            Value::String(s) => s.contains('\0'),
            Value::Array(items) => items.iter().any(has_nul),
            Value::Object(map) => map.iter().any(|(k, v)| k.contains('\0') || has_nul(v)),
            _ => false,
        }
    }
    if value.is_some_and(has_nul) {
        return Err(format!("{what}: a text contains a NUL character"));
    }
    Ok(())
}

/// A name short enough for an error message.
fn shown(name: &str) -> String {
    name.trim().chars().take(80).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dto(value: Value) -> ImportDto {
        serde_json::from_value(value).unwrap()
    }

    fn error(value: Value) -> String {
        validate(&dto(value)).unwrap_err()
    }

    fn folder(key: u32, parent: Option<u32>) -> Value {
        json!({ "key": key, "parent": parent, "name": format!("F{key}") })
    }

    fn with_folders(folders: Vec<Value>) -> Value {
        json!({ "collections": [{ "name": "C", "folders": folders }] })
    }

    #[test]
    fn errors_name_the_item() {
        let endpoint = |more: Value| {
            let mut endpoint = json!({ "name": "R", "protocol": "http", "config": {} });
            endpoint
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            json!({ "collections": [{ "name": "C", "endpoints": [endpoint] }] })
        };
        let variables =
            |list: Value| json!({ "environments": [{ "name": "E", "variables": list }] });
        let cases = [
            (json!({}), "nothing to import"),
            (
                json!({ "collections": [{ "name": " " }] }),
                "collection \"\": the name is empty",
            ),
            (
                json!({ "collections": [{ "name": "n".repeat(256) }] }),
                "longer than 255",
            ),
            (
                endpoint(json!({ "name": "" })),
                "request \"\" in collection \"C\": the name is empty",
            ),
            (
                endpoint(json!({ "protocol": "ws" })),
                "request \"R\" in collection \"C\": unsupported protocol \"ws\"",
            ),
            (
                endpoint(json!({ "config": [] })),
                "config must be an object",
            ),
            (endpoint(json!({ "config": { "body": "a\0" } })), "NUL"),
            (endpoint(json!({ "folder": 3 })), "its folder is missing"),
            (
                with_folders(vec![folder(1, Some(9))]),
                "folder \"F1\" in collection \"C\": its parent folder is missing",
            ),
            (
                with_folders(vec![folder(1, Some(2)), folder(2, Some(1))]),
                "inside itself",
            ),
            (with_folders(vec![folder(1, Some(1))]), "inside itself"),
            (
                with_folders(vec![folder(1, None), folder(1, None)]),
                "same key",
            ),
            (
                with_folders((0..21_u32).map(|k| folder(k, k.checked_sub(1))).collect()),
                "20 levels deep",
            ),
            (
                with_folders((0..1001).map(|k| folder(k, None)).collect()),
                "1000 folders, this one has 1001",
            ),
            (
                variables(json!([{ "key": "", "value": "", "is_sensitive": false }])),
                "the name is empty",
            ),
            (
                variables(json!([
                    { "key": "a", "value": "", "is_sensitive": false },
                    { "key": " a", "value": "", "is_sensitive": false }
                ])),
                "variable \"a\" in environment \"E\": it is listed twice",
            ),
        ];
        for (value, expected) in cases {
            let error = error(value);
            assert!(error.contains(expected), "{error} / {expected}");
        }
    }

    #[test]
    fn accepts_children_before_their_parents() {
        let value = with_folders(vec![folder(5, Some(7)), folder(7, None)]);
        assert_eq!(validate(&dto(value)), Ok(()));
        let deepest = with_folders((0..20_u32).map(|k| folder(k, k.checked_sub(1))).collect());
        assert_eq!(validate(&dto(deepest)), Ok(()));
    }

    #[test]
    fn taken_names_get_a_number() {
        let mut taken: HashSet<String> = ["A".to_owned(), "A (2)".to_owned()].into();
        assert_eq!(free_name(" A ", &mut taken), "A (3)");
        assert_eq!(free_name("B", &mut taken), "B");
        assert_eq!(free_name("B", &mut taken), "B (2)");
        let long = "é".repeat(255);
        assert_eq!(free_name(&long, &mut taken), long);
        assert_eq!(free_name(&long, &mut taken).chars().count(), 255);
    }
}
