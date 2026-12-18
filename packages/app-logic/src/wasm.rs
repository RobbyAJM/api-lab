//! WebAssembly exports. Each forwards to [`crate::bridge`], where the behaviour is tested.

use wasm_bindgen::prelude::wasm_bindgen;

use crate::bridge;

#[wasm_bindgen(js_name = curlLooksLikeCommand)]
#[must_use]
pub fn curl_looks_like_command(text: &str) -> bool {
    bridge::curl_looks_like_command(text)
}

#[wasm_bindgen(js_name = curlTokenize)]
#[must_use]
pub fn curl_tokenize(text: &str) -> String {
    bridge::curl_tokenize(text)
}

#[wasm_bindgen(js_name = curlParse)]
#[must_use]
pub fn curl_parse(text: &str) -> String {
    bridge::curl_parse(text)
}

#[wasm_bindgen(js_name = curlEncodeDataUrlencode)]
#[must_use]
pub fn curl_encode_data_urlencode(arg: &str) -> String {
    bridge::curl_encode_data_urlencode(arg)
}

#[wasm_bindgen(js_name = curlShellQuote)]
#[must_use]
pub fn curl_shell_quote(value: &str) -> String {
    bridge::curl_shell_quote(value)
}

#[wasm_bindgen(js_name = curlUrl)]
#[must_use]
pub fn curl_url(url: &str, query_params_json: &str) -> String {
    bridge::curl_url(url, query_params_json)
}

#[wasm_bindgen(js_name = curlMergeHeaders)]
#[must_use]
pub fn curl_merge_headers(sources_json: &str) -> String {
    bridge::curl_merge_headers(sources_json)
}

#[wasm_bindgen(js_name = curlBuildCommand)]
#[must_use]
pub fn curl_build_command(request_json: &str, extra_headers_json: &str) -> String {
    bridge::curl_build_command(request_json, extra_headers_json)
}

#[wasm_bindgen(js_name = openapiParseSpec)]
#[must_use]
pub fn openapi_parse_spec(doc_json: &str, source_url: &str, custom_base_url: &str) -> String {
    bridge::openapi_parse_spec(doc_json, source_url, custom_base_url)
}

#[wasm_bindgen(js_name = openapiFindRoute)]
#[must_use]
pub fn openapi_find_route(routes_json: &str, method: &str, url: &str, endpoint_name: &str) -> i32 {
    bridge::openapi_find_route(routes_json, method, url, endpoint_name)
}

#[wasm_bindgen(js_name = openapiSampleResult)]
#[must_use]
pub fn openapi_sample_result(request_json: &str, doc_json: &str) -> String {
    bridge::openapi_sample_result(request_json, doc_json)
}

#[wasm_bindgen(js_name = openapiSampleParams)]
#[must_use]
pub fn openapi_sample_params(request_json: &str, doc_json: &str) -> String {
    bridge::openapi_sample_params(request_json, doc_json)
}

#[wasm_bindgen(js_name = openapiNormalizeBaseUrlTemplate)]
#[must_use]
pub fn openapi_normalize_base_url_template(base_url: &str) -> String {
    bridge::openapi_normalize_base_url_template(base_url)
}

#[wasm_bindgen(js_name = openapiCombineUrl)]
#[must_use]
pub fn openapi_combine_url(base_url: &str, path: &str) -> String {
    bridge::openapi_combine_url(base_url, path)
}

#[wasm_bindgen(js_name = openapiSplitUrl)]
#[must_use]
pub fn openapi_split_url(swagger_url: &str) -> String {
    bridge::openapi_split_url(swagger_url)
}

#[wasm_bindgen(js_name = openapiNormalizeSubstitutedUrl)]
#[must_use]
pub fn openapi_normalize_substituted_url(raw_url: &str) -> String {
    bridge::openapi_normalize_substituted_url(raw_url)
}

#[wasm_bindgen(js_name = openapiUrlPathname)]
#[must_use]
pub fn openapi_url_pathname(url: &str) -> String {
    bridge::openapi_url_pathname(url)
}

#[wasm_bindgen(js_name = openapiMatchPathSegments)]
#[must_use]
pub fn openapi_match_path_segments(pattern: &str, actual: &str) -> bool {
    bridge::openapi_match_path_segments(pattern, actual)
}

#[wasm_bindgen(js_name = syncPlanSwagger)]
#[must_use]
pub fn sync_plan_swagger(request_json: &str) -> String {
    bridge::sync_plan_swagger(request_json)
}

#[wasm_bindgen(js_name = syncMatchSwagger)]
#[must_use]
pub fn sync_match_swagger(endpoints_json: &str, fresh_json: &str) -> String {
    bridge::sync_match_swagger(endpoints_json, fresh_json)
}

#[wasm_bindgen(js_name = syncReconcilePayload)]
#[must_use]
pub fn sync_reconcile_payload(current_json: &str, fresh_json: &str) -> String {
    bridge::sync_reconcile_payload(current_json, fresh_json)
}

#[wasm_bindgen(js_name = syncPayloadFieldDiff)]
#[must_use]
pub fn sync_payload_field_diff(old_json: &str, new_json: &str) -> String {
    bridge::sync_payload_field_diff(old_json, new_json)
}

#[wasm_bindgen(js_name = syncKeptFoldersWarning)]
#[must_use]
pub fn sync_kept_folders_warning(kept_ids_json: &str, folders_json: &str) -> String {
    bridge::sync_kept_folders_warning(kept_ids_json, folders_json)
}

#[wasm_bindgen(js_name = identityNormalizeRoutePath)]
#[must_use]
pub fn identity_normalize_route_path(raw_path: &str) -> String {
    bridge::identity_normalize_route_path(raw_path)
}

#[wasm_bindgen(js_name = identityHttpKey)]
#[must_use]
pub fn identity_http_key(method: &str, path: &str) -> String {
    bridge::identity_http_key(method, path)
}

#[wasm_bindgen(js_name = identityGrpcKey)]
#[must_use]
pub fn identity_grpc_key(service: &str, method: &str) -> String {
    bridge::identity_grpc_key(service, method)
}

#[wasm_bindgen(js_name = identityDescribeEndpoint)]
#[must_use]
pub fn identity_describe_endpoint(endpoint_json: &str, fallback_service: &str) -> String {
    bridge::identity_describe_endpoint(endpoint_json, fallback_service)
}

#[wasm_bindgen(js_name = identityPreferenceOrder)]
#[must_use]
pub fn identity_preference_order(endpoints_json: &str) -> String {
    bridge::identity_preference_order(endpoints_json)
}

#[wasm_bindgen(js_name = identityFindDuplicates)]
#[must_use]
pub fn identity_find_duplicates(endpoints_json: &str, keys_json: &str) -> String {
    bridge::identity_find_duplicates(endpoints_json, keys_json)
}

#[wasm_bindgen(js_name = identityMergeCustomizations)]
#[must_use]
pub fn identity_merge_customizations(config_json: &str, duplicates_json: &str) -> String {
    bridge::identity_merge_customizations(config_json, duplicates_json)
}

#[wasm_bindgen(js_name = identityRouteSimilarity)]
#[must_use]
pub fn identity_route_similarity(a: &str, b: &str) -> f64 {
    bridge::identity_route_similarity(a, b)
}

#[wasm_bindgen(js_name = syncPlanReflection)]
#[must_use]
pub fn sync_plan_reflection(request_json: &str) -> String {
    bridge::sync_plan_reflection(request_json)
}

#[wasm_bindgen(js_name = syncReconcileGrpcPayload)]
#[must_use]
pub fn sync_reconcile_grpc_payload(
    existing_json: &str,
    fresh_json: &str,
    map_fields_json: &str,
) -> String {
    bridge::sync_reconcile_grpc_payload(existing_json, fresh_json, map_fields_json)
}

#[wasm_bindgen(js_name = syncFolderDotPath)]
#[must_use]
pub fn sync_folder_dot_path(folder_id: &str, root_folder_id: &str, folders_json: &str) -> String {
    bridge::sync_folder_dot_path(folder_id, root_folder_id, folders_json)
}

#[wasm_bindgen(js_name = syncFindServiceFolder)]
#[must_use]
pub fn sync_find_service_folder(
    service_name: &str,
    root_folder_id: &str,
    folders_json: &str,
    endpoints_json: &str,
) -> String {
    bridge::sync_find_service_folder(service_name, root_folder_id, folders_json, endpoints_json)
}
