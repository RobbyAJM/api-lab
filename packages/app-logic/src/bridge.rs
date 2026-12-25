//! The string-in, JSON-out surface the WebAssembly exports wrap.
//!
//! Every call returns `{"ok":true,"value":...}` or `{"ok":false,"error":"..."}`, so the
//! TypeScript side can rethrow errors as `Error`s without wasm-bindgen error types. Inputs
//! that are records arrive as JSON text. These functions are native Rust and tested here;
//! [`crate::wasm`] only forwards to them.

pub mod editor;
pub mod fix;
pub mod response;
pub mod script_chain;
pub mod sidebar;
pub mod transfer;
pub mod variables;
pub mod version;
pub mod workflow;

use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::curl;
use crate::js::json::{self, Value};
use crate::openapi::parser::{self as openapi, CurrentRow, EndpointRoute, SampleContext};
use crate::openapi::types::{ParsedHttpEndpoint, SwaggerEndpointSpecification};
use crate::openapi::url as openapi_url;
use crate::sync::folders::Folder;
use crate::sync::{grpc, identity, payload, swagger};

fn ok<T: Serialize>(value: &T) -> String {
    match serde_json::to_string(value) {
        Ok(json) => format!(r#"{{"ok":true,"value":{json}}}"#),
        Err(e) => err(&format!("Could not serialize the result: {e}")),
    }
}

fn err(message: &str) -> String {
    serde_json::json!({ "ok": false, "error": message }).to_string()
}

fn respond<T: Serialize>(result: Result<T, String>) -> String {
    match result {
        Ok(value) => ok(&value),
        Err(e) => err(&e),
    }
}

fn input<T: DeserializeOwned>(json: &str, what: &str) -> Result<T, String> {
    crate::js::json::from_str(json).map_err(|e| format!("Invalid {what}: {e}"))
}

#[must_use]
pub fn curl_looks_like_command(text: &str) -> bool {
    curl::looks_like_curl_command(text)
}

#[must_use]
pub fn curl_tokenize(text: &str) -> String {
    respond(curl::tokenize_shell_command(text))
}

#[must_use]
pub fn curl_parse(text: &str) -> String {
    respond(curl::parse_curl_command(text))
}

#[must_use]
pub fn curl_encode_data_urlencode(arg: &str) -> String {
    curl::encode_curl_data_urlencode(arg)
}

#[must_use]
pub fn curl_shell_quote(value: &str) -> String {
    curl::shell_quote(value)
}

/// `query_params_json`: `[[name, value], ...]`.
#[must_use]
pub fn curl_url(url: &str, query_params_json: &str) -> String {
    respond(
        input::<Vec<(String, String)>>(query_params_json, "query params")
            .map(|params| curl::curl_url(url, &params)),
    )
}

/// `sources_json`: `[[[name, value], ...], ...]`, earliest first.
#[must_use]
pub fn curl_merge_headers(sources_json: &str) -> String {
    respond(
        input::<Vec<Vec<(String, String)>>>(sources_json, "header sources").map(|sources| {
            let slices: Vec<&[(String, String)]> = sources.iter().map(Vec::as_slice).collect();
            curl::merge_headers(&slices)
        }),
    )
}

/// `request_json`: a [`curl::CurlExportRequest`]; `extra_headers_json`: `[[name, value], ...]`.
#[must_use]
pub fn curl_build_command(request_json: &str, extra_headers_json: &str) -> String {
    respond((|| {
        let request: curl::CurlExportRequest = input(request_json, "request")?;
        let extra: Vec<(String, String)> = input(extra_headers_json, "extra headers")?;
        curl::build_curl_command(&request, &extra)
    })())
}

/// A Swagger/OpenAPI document as JSON text; `null` or empty text means none.
fn document(json_text: &str) -> Result<Option<Value>, String> {
    if json_text.trim().is_empty() {
        return Ok(None);
    }
    let doc = json::parse(json_text).map_err(|e| format!("Invalid document: {e}"))?;
    Ok((!doc.is_null()).then_some(doc))
}

#[must_use]
pub fn openapi_parse_spec(doc_json: &str, source_url: &str, custom_base_url: &str) -> String {
    respond((|| {
        let doc = document(doc_json)?.unwrap_or(Value::Null);
        Ok(openapi::parse_swagger_spec(
            &doc,
            source_url,
            Some(custom_base_url),
        ))
    })())
}

/// Matches against routes `[[name, operationId | null, method, fullUrl, path], ...]` (in
/// service order) and returns the matching index, or -1.
#[must_use]
pub fn openapi_find_route(routes_json: &str, method: &str, url: &str, endpoint_name: &str) -> i32 {
    type Row = (String, Option<String>, String, String, String);
    let Ok(rows) = crate::js::json::from_str::<Vec<Row>>(routes_json) else {
        return -1;
    };
    let routes: Vec<EndpointRoute<'_>> = rows
        .iter()
        .map(
            |(name, operation_id, method, full_url, path)| EndpointRoute {
                name,
                operation_id: operation_id.as_deref(),
                method,
                full_url,
                path,
            },
        )
        .collect();
    openapi::find_matching_route(&routes, method, url, endpoint_name)
        .and_then(|i| i32::try_from(i).ok())
        .unwrap_or(-1)
}

/// What the editor's "generate sample" actions send (the document travels separately).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleRequest {
    method: String,
    url: String,
    endpoint_name: String,
    #[serde(default)]
    source_url: Option<String>,
    #[serde(default)]
    matched: Option<ParsedHttpEndpoint>,
    #[serde(default)]
    specification: Option<SwaggerEndpointSpecification>,
    #[serde(default)]
    target_body_type: Option<String>,
    #[serde(default)]
    current_params: Vec<Vec<Value>>,
    #[serde(default)]
    current_path_vars: Vec<Vec<Value>>,
}

fn with_sample_context<T: Serialize>(
    request_json: &str,
    doc_json: &str,
    run: impl FnOnce(&SampleContext<'_>, &SampleRequest) -> T,
) -> String {
    respond((|| {
        let request: SampleRequest = input(request_json, "sample request")?;
        let doc = document(doc_json)?;
        let ctx = SampleContext {
            method: &request.method,
            url: &request.url,
            endpoint_name: &request.endpoint_name,
            doc: doc.as_ref(),
            source_url: request.source_url.as_deref(),
            matched: request.matched.clone(),
            specification: request.specification.clone(),
        };
        Ok(run(&ctx, &request))
    })())
}

#[must_use]
pub fn openapi_sample_result(request_json: &str, doc_json: &str) -> String {
    with_sample_context(request_json, doc_json, |ctx, request| {
        openapi::resolve_swagger_sample_result(ctx, request.target_body_type.as_deref())
    })
}

#[must_use]
pub fn openapi_sample_params(request_json: &str, doc_json: &str) -> String {
    with_sample_context(request_json, doc_json, |ctx, request| {
        let rows = |rows: &[Vec<Value>]| {
            rows.iter()
                .map(|r| CurrentRow::from_values(r))
                .collect::<Vec<_>>()
        };
        openapi::resolve_swagger_sample_params(
            ctx,
            &rows(&request.current_params),
            &rows(&request.current_path_vars),
        )
    })
}

#[must_use]
pub fn openapi_normalize_base_url_template(base_url: &str) -> String {
    openapi_url::normalize_base_url_template(base_url)
}

#[must_use]
pub fn openapi_combine_url(base_url: &str, path: &str) -> String {
    openapi_url::combine_swagger_url(base_url, path)
}

/// `[baseUrl, swaggerPath]` as a JSON array.
#[must_use]
pub fn openapi_split_url(swagger_url: &str) -> String {
    let (base, path) = openapi_url::split_swagger_url(swagger_url);
    serde_json::json!([base, path]).to_string()
}

#[must_use]
pub fn openapi_normalize_substituted_url(raw_url: &str) -> String {
    openapi_url::normalize_substituted_http_url(raw_url)
}

#[must_use]
pub fn openapi_url_pathname(url: &str) -> String {
    openapi_url::extract_url_pathname(url)
}

#[must_use]
pub fn openapi_match_path_segments(pattern: &str, actual: &str) -> bool {
    openapi_url::match_path_segments(pattern, actual)
}

/// A JSON array as values (`null` or empty text: none).
fn values(json_text: &str, what: &str) -> Result<Vec<Value>, String> {
    match document(json_text).map_err(|e| format!("Invalid {what}: {e}"))? {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(format!("Invalid {what}: expected an array")),
    }
}

/// Folders from JSON, read leniently (`id`, `name`, `parent_folder_id`).
fn folders(json_text: &str) -> Result<Vec<Folder>, String> {
    Ok(values(json_text, "folders")?
        .iter()
        .map(|f| Folder {
            id: identity::text(f, "id"),
            name: identity::text(f, "name"),
            parent_folder_id: f
                .get("parent_folder_id")
                .filter(|p| p.is_truthy())
                .map(Value::to_display),
        })
        .collect())
}

fn single(json_text: &str, what: &str) -> Result<Value, String> {
    Ok(document(json_text)
        .map_err(|e| format!("Invalid {what}: {e}"))?
        .unwrap_or(Value::Null))
}

/// Plans a Swagger folder sync. Request: `{ rootFolderId, folders, endpoints, spec }`.
/// Endpoints and operations in the plan are indices (operations in service order).
#[must_use]
pub fn sync_plan_swagger(request_json: &str) -> String {
    respond((|| {
        let request = single(request_json, "sync request")?;
        let field = |key: &str| request.get(key).map(json::stringify).unwrap_or_default();
        let root = request
            .get("rootFolderId")
            .map(Value::to_display)
            .unwrap_or_default();
        let spec: crate::openapi::types::ParsedSwaggerSpec = input(&field("spec"), "spec")?;
        let endpoints = values(&field("endpoints"), "endpoints")?;
        Ok(swagger::plan_swagger_sync(
            &root,
            &folders(&field("folders"))?,
            &endpoints,
            &spec,
        ))
    })())
}

/// Matches endpoints to spec operations; results are indices into both arrays.
#[must_use]
pub fn sync_match_swagger(endpoints_json: &str, fresh_json: &str) -> String {
    respond((|| {
        let endpoints = values(endpoints_json, "endpoints")?;
        let fresh: Vec<ParsedHttpEndpoint> = input(fresh_json, "operations")?;
        let fresh_refs: Vec<&ParsedHttpEndpoint> = fresh.iter().collect();
        Ok(swagger::match_swagger_endpoints(&endpoints, &fresh_refs))
    })())
}

#[must_use]
pub fn sync_reconcile_payload(current_json: &str, fresh_json: &str) -> String {
    respond((|| {
        let (updated, changed) = payload::reconcile_http_payload(
            &single(current_json, "payload")?,
            &single(fresh_json, "payload")?,
        );
        Ok(serde_json::json!({ "updatedPayload": updated, "changed": changed }))
    })())
}

#[must_use]
pub fn sync_payload_field_diff(old_json: &str, new_json: &str) -> String {
    respond((|| {
        Ok(payload::compute_payload_field_diff(
            &single(old_json, "payload")?,
            &single(new_json, "payload")?,
        ))
    })())
}

#[must_use]
pub fn sync_kept_folders_warning(kept_ids_json: &str, folders_json: &str) -> String {
    respond((|| {
        let ids: Vec<String> = input(kept_ids_json, "folder ids")?;
        Ok(swagger::kept_folders_warning(&ids, &folders(folders_json)?))
    })())
}

#[must_use]
pub fn identity_normalize_route_path(raw_path: &str) -> String {
    identity::normalize_route_path(raw_path)
}

#[must_use]
pub fn identity_http_key(method: &str, path: &str) -> String {
    identity::http_identity_key(Some(method), path)
}

#[must_use]
pub fn identity_grpc_key(service: &str, method: &str) -> String {
    identity::grpc_identity_key(Some(service), Some(method))
}

/// `[routePath, httpKey, grpcKey, customizationScore]` for one endpoint.
#[must_use]
pub fn identity_describe_endpoint(endpoint_json: &str, fallback_service: &str) -> String {
    respond((|| {
        let ep = single(endpoint_json, "endpoint")?;
        Ok(serde_json::json!([
            identity::endpoint_route_path(&ep),
            identity::http_endpoint_key(&ep),
            identity::grpc_endpoint_key(&ep, Some(fallback_service)),
            identity::customization_score(&ep),
        ]))
    })())
}

/// Indices of the endpoints from most to least preferred.
#[must_use]
pub fn identity_preference_order(endpoints_json: &str) -> String {
    respond((|| {
        let endpoints = values(endpoints_json, "endpoints")?;
        let all: Vec<usize> = (0..endpoints.len()).collect();
        Ok(identity::preference_order(&endpoints, &all))
    })())
}

#[must_use]
pub fn identity_find_duplicates(endpoints_json: &str, keys_json: &str) -> String {
    respond((|| {
        let endpoints = values(endpoints_json, "endpoints")?;
        let keys: Vec<String> = input(keys_json, "keys")?;
        Ok(identity::find_duplicate_endpoints(&endpoints, &keys))
    })())
}

#[must_use]
pub fn identity_merge_customizations(config_json: &str, duplicates_json: &str) -> String {
    respond((|| {
        let duplicates = values(duplicates_json, "endpoints")?;
        let all: Vec<usize> = (0..duplicates.len()).collect();
        let (config, merged_keys) =
            identity::merge_user_customizations(&single(config_json, "config")?, &duplicates, &all);
        Ok(serde_json::json!({ "config": config, "mergedKeys": merged_keys }))
    })())
}

#[must_use]
pub fn identity_route_similarity(a: &str, b: &str) -> f64 {
    identity::route_path_similarity(a, b)
}

/// Plans a gRPC Reflection sync. Request: `{ rootFolderId, folders, endpoints, services,
/// freshPayloads, targetServerAddress }`; endpoints and new services in the plan are indices.
#[must_use]
pub fn sync_plan_reflection(request_json: &str) -> String {
    respond((|| {
        let request = single(request_json, "sync request")?;
        let field = |key: &str| request.get(key).map(json::stringify).unwrap_or_default();
        let root = request
            .get("rootFolderId")
            .map(Value::to_display)
            .unwrap_or_default();
        let target = request.get("targetServerAddress").and_then(Value::as_str);
        let payloads = request.get("freshPayloads").cloned().unwrap_or(Value::Null);
        Ok(grpc::plan_reflection_sync(
            &root,
            &folders(&field("folders"))?,
            &values(&field("endpoints"), "endpoints")?,
            &values(&field("services"), "services")?,
            &payloads,
            target,
        ))
    })())
}

#[must_use]
pub fn sync_reconcile_grpc_payload(
    existing_json: &str,
    fresh_json: &str,
    map_fields_json: &str,
) -> String {
    respond((|| {
        let map_fields: std::collections::HashSet<String> = input(map_fields_json, "map fields")?;
        let (updated, changed) = grpc::reconcile_payload(
            &single(existing_json, "payload")?,
            &single(fresh_json, "payload")?,
            &map_fields,
        );
        Ok(serde_json::json!({ "updatedPayload": updated, "changed": changed }))
    })())
}

#[must_use]
pub fn sync_folder_dot_path(folder_id: &str, root_folder_id: &str, folders_json: &str) -> String {
    respond((|| {
        let folders = folders(folders_json)?;
        Ok(grpc::folder_dot_path(
            folder_id,
            root_folder_id,
            &grpc::folders_by_id(&folders),
        ))
    })())
}

/// Index of the service's folder, or -1.
#[must_use]
pub fn sync_find_service_folder(
    service_name: &str,
    root_folder_id: &str,
    folders_json: &str,
    endpoints_json: &str,
) -> String {
    respond((|| {
        let found = grpc::find_service_folder(
            service_name,
            root_folder_id,
            &folders(folders_json)?,
            &values(endpoints_json, "endpoints")?,
        );
        Ok(found.map_or(-1, |i| i64::try_from(i).unwrap_or(-1)))
    })())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn wraps_values_and_errors() {
        assert_eq!(
            parsed(&curl_tokenize("curl 'a b'")),
            serde_json::json!({"ok": true, "value": ["curl", "a b"]})
        );
        assert_eq!(
            parsed(&curl_tokenize("curl 'a")),
            serde_json::json!({"ok": false, "error": "Unterminated single quote"})
        );
        assert_eq!(
            parsed(&curl_parse("curl https://x"))["value"]["method"],
            "GET"
        );
        assert!(curl_looks_like_command("curl x"));
    }

    #[test]
    fn decodes_record_inputs() {
        assert_eq!(
            parsed(&curl_url("https://x?a=1", r#"[["q","a b"]]"#))["value"],
            "https://x?q=a%20b"
        );
        assert_eq!(
            parsed(&curl_merge_headers(
                r#"[[["A","1"],["b","2"]],[["a","3"]]]"#
            ))["value"],
            serde_json::json!([["a", "3"], ["b", "2"]])
        );
        let cmd = parsed(&curl_build_command(
            r#"{"method":"post","url":"https://x","headers":[],"query_params":[],"body":"a=1","body_type":"form"}"#,
            "[]",
        ));
        assert_eq!(cmd["value"], "curl -X POST 'https://x' \\\n  -H 'Content-Type: application/x-www-form-urlencoded' \\\n  --data-raw 'a=1'");
        assert_eq!(parsed(&curl_build_command("{", "[]"))["ok"], false);
    }

    #[test]
    fn openapi_round_trips_specs_and_samples() {
        let doc = r#"{"swagger":"2.0","host":"api.x.dev","paths":{"/users/{id}":{"get":{"operationId":"GetUser","tags":["Users"],
            "parameters":[{"in":"path","name":"id","type":"integer"},{"in":"query","name":"verbose","type":"boolean","default":false}]}}}}"#;
        let spec = parsed(&openapi_parse_spec(
            doc,
            "https://api.x.dev/swagger.json",
            "",
        ));
        assert_eq!(spec["ok"], true);
        let endpoint = &spec["value"]["services"][0]["endpoints"][0];
        assert_eq!(endpoint["fullUrl"], "https://api.x.dev/users/:id");
        assert_eq!(
            endpoint["queryParams"],
            serde_json::json!([["verbose", "false"]])
        );

        let routes = r#"[["GetUser","GetUser","GET","https://api.x.dev/users/:id","/users/:id"]]"#;
        assert_eq!(
            openapi_find_route(routes, "get", "{{BASE}}/users/7", "x"),
            0
        );
        assert_eq!(openapi_find_route(routes, "POST", "/users/7", "x"), -1);
        assert_eq!(openapi_find_route("{", "GET", "/", "x"), -1);

        let request = r#"{"method":"GET","url":"{{BASE}}/users/7","endpointName":"x","sourceUrl":"https://api.x.dev/swagger.json",
            "currentParams":[["verbose","true","",false]]}"#;
        let params = parsed(&openapi_sample_params(request, doc));
        assert_eq!(
            params["value"]["queryParams"],
            serde_json::json!([["verbose", "false", "", false]])
        );
        assert_eq!(
            params["value"]["pathVariables"],
            serde_json::json!([["id", "1001", "", true]])
        );
        assert_eq!(
            parsed(&openapi_sample_result(request, "null"))["value"],
            serde_json::Value::Null
        );
        assert_eq!(parsed(&openapi_parse_spec("{", "", ""))["ok"], false);
        assert_eq!(
            openapi_split_url("localhost:8080/docs"),
            r#"["localhost:8080","docs"]"#
        );
    }
}
