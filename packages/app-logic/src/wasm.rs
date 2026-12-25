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

// --- FIX ---

#[wasm_bindgen(js_name = fixRegisterDictionary)]
#[must_use]
pub fn fix_register_dictionary(json: &str) -> String {
    bridge::fix::fix_register_dictionary(json)
}

#[wasm_bindgen(js_name = fixDefaultConfig)]
#[must_use]
pub fn fix_default_config() -> String {
    bridge::fix::fix_default_config()
}

#[wasm_bindgen(js_name = fixNormalizeConfig)]
#[must_use]
pub fn fix_normalize_config(raw_json: &str) -> String {
    bridge::fix::fix_normalize_config(raw_json)
}

#[wasm_bindgen(js_name = fixFormatRaw)]
#[must_use]
pub fn fix_format_raw(raw: &str, delimiter: &str) -> String {
    bridge::fix::fix_format_raw(raw, delimiter)
}

#[wasm_bindgen(js_name = fixParseDraftFields)]
#[must_use]
pub fn fix_parse_draft_fields(raw: &str, mask_sensitive: bool) -> String {
    bridge::fix::fix_parse_draft_fields(raw, mask_sensitive)
}

#[wasm_bindgen(js_name = fixValidateDraft)]
#[must_use]
pub fn fix_validate_draft(raw: &str) -> String {
    bridge::fix::fix_validate_draft(raw)
}

#[wasm_bindgen(js_name = fixStatusMeta)]
#[must_use]
pub fn fix_status_meta(status: &str) -> String {
    bridge::fix::fix_status_meta(status)
}

#[wasm_bindgen(js_name = fixIsSessionActive)]
#[must_use]
pub fn fix_is_session_active(status: &str) -> bool {
    bridge::fix::fix_is_session_active(status)
}

#[wasm_bindgen(js_name = fixMessageTypeLabel)]
#[must_use]
pub fn fix_message_type_label(message_type: &str) -> String {
    bridge::fix::fix_message_type_label(message_type)
}

#[wasm_bindgen(js_name = fixFormatMessageName)]
#[must_use]
pub fn fix_format_message_name(name: &str) -> String {
    bridge::fix::fix_format_message_name(name)
}

#[wasm_bindgen(js_name = fixMessageSummary)]
#[must_use]
pub fn fix_message_summary(message_json: &str) -> String {
    bridge::fix::fix_message_summary(message_json)
}

#[wasm_bindgen(js_name = fixBeginStringLabel)]
#[must_use]
pub fn fix_begin_string_label(begin_string: &str) -> String {
    bridge::fix::fix_begin_string_label(begin_string)
}

#[wasm_bindgen(js_name = fixParseMessage)]
#[must_use]
pub fn fix_parse_message(handle: i32, fields_json: &str) -> String {
    bridge::fix::fix_parse_message(handle, fields_json)
}

#[wasm_bindgen(js_name = fixFormatFieldValue)]
#[must_use]
pub fn fix_format_field_value(handle: i32, definition_ref: &str, raw: &str) -> String {
    bridge::fix::fix_format_field_value(handle, definition_ref, raw)
}

#[wasm_bindgen(js_name = fixFieldReference)]
#[must_use]
pub fn fix_field_reference(handle: i32, request_json: &str) -> String {
    bridge::fix::fix_field_reference(handle, request_json)
}

#[wasm_bindgen(js_name = fixGroupEntrySummary)]
#[must_use]
pub fn fix_group_entry_summary(nodes_json: &str, group_name: &str) -> String {
    bridge::fix::fix_group_entry_summary(nodes_json, group_name)
}

#[wasm_bindgen(js_name = fixPopoverPosition)]
#[must_use]
pub fn fix_popover_position(request_json: &str) -> String {
    bridge::fix::fix_popover_position(request_json)
}

#[wasm_bindgen(js_name = fixTokenize)]
#[must_use]
pub fn fix_tokenize(raw: &str, handle: i32, defined_variables_json: &str) -> String {
    bridge::fix::fix_tokenize(raw, handle, defined_variables_json)
}

#[wasm_bindgen(js_name = fixTokenClassName)]
#[must_use]
pub fn fix_token_class_name(kind: &str, delimiter_kind: &str) -> String {
    bridge::fix::fix_token_class_name(kind, delimiter_kind)
}

#[wasm_bindgen(js_name = fixHoverInfo)]
#[must_use]
pub fn fix_hover_info(handle: i32, hit_json: &str) -> String {
    bridge::fix::fix_hover_info(handle, hit_json)
}

#[wasm_bindgen(js_name = fixRawIsMultiline)]
#[must_use]
pub fn fix_raw_is_multiline(raw: &str) -> bool {
    bridge::fix::fix_raw_is_multiline(raw)
}

#[wasm_bindgen(js_name = fixRawSingleLine)]
#[must_use]
pub fn fix_raw_single_line(raw: &str) -> String {
    bridge::fix::fix_raw_single_line(raw)
}

#[wasm_bindgen(js_name = fixRawMultiline)]
#[must_use]
pub fn fix_raw_multiline(raw: &str) -> String {
    bridge::fix::fix_raw_multiline(raw)
}

#[wasm_bindgen(js_name = fixRawEditorHeight)]
#[must_use]
pub fn fix_raw_editor_height(measured: f64, multiline: bool) -> f64 {
    bridge::fix::fix_raw_editor_height(measured, multiline)
}

#[wasm_bindgen(js_name = fixApplicationMessages)]
#[must_use]
pub fn fix_application_messages(handle: i32) -> String {
    bridge::fix::fix_application_messages(handle)
}

#[wasm_bindgen(js_name = fixSearchApplicationMessages)]
#[must_use]
pub fn fix_search_application_messages(handle: i32, query: &str) -> String {
    bridge::fix::fix_search_application_messages(handle, query)
}

#[wasm_bindgen(js_name = fixMessageSchema)]
#[must_use]
pub fn fix_message_schema(handle: i32, msg_type: &str) -> String {
    bridge::fix::fix_message_schema(handle, msg_type)
}

#[wasm_bindgen(js_name = fixEmptyDraft)]
#[must_use]
pub fn fix_empty_draft(handle: i32, msg_type: &str) -> String {
    bridge::fix::fix_empty_draft(handle, msg_type)
}

#[wasm_bindgen(js_name = fixEmptyGroupEntry)]
#[must_use]
pub fn fix_empty_group_entry(group_json: &str) -> String {
    bridge::fix::fix_empty_group_entry(group_json)
}

#[wasm_bindgen(js_name = fixNextEntryId)]
#[must_use]
pub fn fix_next_entry_id() -> String {
    bridge::fix::fix_next_entry_id()
}

#[wasm_bindgen(js_name = fixHydrateDraft)]
#[must_use]
pub fn fix_hydrate_draft(raw: &str, handle: i32) -> String {
    bridge::fix::fix_hydrate_draft(raw, handle)
}

#[wasm_bindgen(js_name = fixChangeMsgType)]
#[must_use]
pub fn fix_change_msg_type(draft_json: &str, msg_type: &str, handle: i32) -> String {
    bridge::fix::fix_change_msg_type(draft_json, msg_type, handle)
}

#[wasm_bindgen(js_name = fixSerializeDraft)]
#[must_use]
pub fn fix_serialize_draft(draft_json: &str, handle: i32) -> String {
    bridge::fix::fix_serialize_draft(draft_json, handle)
}

#[wasm_bindgen(js_name = fixValidateBuilderDraft)]
#[must_use]
pub fn fix_validate_builder_draft(draft_json: &str, handle: i32) -> String {
    bridge::fix::fix_validate_builder_draft(draft_json, handle)
}

#[wasm_bindgen(js_name = fixSearchAddable)]
#[must_use]
pub fn fix_search_addable(handle: i32, request_json: &str) -> String {
    bridge::fix::fix_search_addable(handle, request_json)
}

#[wasm_bindgen(js_name = fixEnvelopePreview)]
#[must_use]
pub fn fix_envelope_preview(request_json: &str) -> String {
    bridge::fix::fix_envelope_preview(request_json)
}

#[wasm_bindgen(js_name = fixIsIdLike)]
#[must_use]
pub fn fix_is_id_like(tag: f64, name: &str) -> bool {
    bridge::fix::fix_is_id_like(tag, name)
}

#[wasm_bindgen(js_name = fixTemporalKind)]
#[must_use]
pub fn fix_temporal_kind(kind: &str) -> String {
    bridge::fix::fix_temporal_kind(kind)
}

#[wasm_bindgen(js_name = fixFieldPlaceholder)]
#[must_use]
pub fn fix_field_placeholder(handle: i32, definition_ref: &str) -> String {
    bridge::fix::fix_field_placeholder(handle, definition_ref)
}

#[wasm_bindgen(js_name = fixEntrySummary)]
#[must_use]
pub fn fix_entry_summary(entry_json: &str, handle: i32) -> String {
    bridge::fix::fix_entry_summary(entry_json, handle)
}

// --- workflow ---

#[wasm_bindgen(js_name = workflowRunPayload)]
#[must_use]
pub fn workflow_run_payload(json: &str) -> String {
    bridge::workflow::workflow_run_payload(json)
}

#[wasm_bindgen(js_name = workflowParseRunSummary)]
#[must_use]
pub fn workflow_parse_run_summary(run_json: &str) -> String {
    bridge::workflow::workflow_parse_run_summary(run_json)
}

#[wasm_bindgen(js_name = workflowFormatRunDuration)]
#[must_use]
pub fn workflow_format_run_duration(duration_ms: f64) -> String {
    bridge::workflow::workflow_format_run_duration(duration_ms)
}

#[wasm_bindgen(js_name = workflowRunDelta)]
#[must_use]
pub fn workflow_run_delta(run_json: &str, previous_json: &str) -> String {
    bridge::workflow::workflow_run_delta(run_json, previous_json)
}

#[wasm_bindgen(js_name = workflowHistoryCopyText)]
#[must_use]
pub fn workflow_history_copy_text(run_json: &str) -> String {
    bridge::workflow::workflow_history_copy_text(run_json)
}

#[wasm_bindgen(js_name = workflowTargetLabel)]
#[must_use]
pub fn workflow_target_label(request_json: &str) -> String {
    bridge::workflow::workflow_target_label(request_json)
}

#[wasm_bindgen(js_name = workflowProtocols)]
#[must_use]
pub fn workflow_protocols(json: &str) -> String {
    bridge::workflow::workflow_protocols(json)
}

#[wasm_bindgen(js_name = workflowStepStatus)]
#[must_use]
pub fn workflow_step_status(step_json: &str) -> String {
    bridge::workflow::workflow_step_status(step_json)
}

#[wasm_bindgen(js_name = workflowFormatBytes)]
#[must_use]
pub fn workflow_format_bytes(bytes: f64) -> String {
    bridge::workflow::workflow_format_bytes(bytes)
}

#[wasm_bindgen(js_name = workflowOutputHeaders)]
#[must_use]
pub fn workflow_output_headers(output_json: &str) -> String {
    bridge::workflow::workflow_output_headers(output_json)
}

#[wasm_bindgen(js_name = workflowRequestHeaders)]
#[must_use]
pub fn workflow_request_headers(request_json: &str) -> String {
    bridge::workflow::workflow_request_headers(request_json)
}

#[wasm_bindgen(js_name = workflowConsoleVariableRows)]
#[must_use]
pub fn workflow_console_variable_rows(json: &str) -> String {
    bridge::workflow::workflow_console_variable_rows(json)
}

#[wasm_bindgen(js_name = workflowFailureAutoOpen)]
#[must_use]
pub fn workflow_failure_auto_open(json: &str) -> String {
    bridge::workflow::workflow_failure_auto_open(json)
}

#[wasm_bindgen(js_name = workflowDescribeRule)]
#[must_use]
pub fn workflow_describe_rule(rule_json: &str) -> String {
    bridge::workflow::workflow_describe_rule(rule_json)
}

#[wasm_bindgen(js_name = workflowApplyRule)]
#[must_use]
pub fn workflow_apply_rule(value: &str, rule_json: &str) -> String {
    bridge::workflow::workflow_apply_rule(value, rule_json)
}

#[wasm_bindgen(js_name = workflowPersistentUpdates)]
#[must_use]
pub fn workflow_persistent_updates(json: &str) -> String {
    bridge::workflow::workflow_persistent_updates(json)
}

#[wasm_bindgen(js_name = workflowFormatPersistentUpdate)]
#[must_use]
pub fn workflow_format_persistent_update(
    key: &str,
    previous: &str,
    next: &str,
    reason: &str,
) -> String {
    bridge::workflow::workflow_format_persistent_update(key, previous, next, reason)
}

#[wasm_bindgen(js_name = workflowVariableCatalog)]
#[must_use]
pub fn workflow_variable_catalog(json: &str) -> String {
    bridge::workflow::workflow_variable_catalog(json)
}

#[wasm_bindgen(js_name = workflowPathSuggestions)]
#[must_use]
pub fn workflow_path_suggestions(output_json: &str) -> String {
    bridge::workflow::workflow_path_suggestions(output_json)
}

#[wasm_bindgen(js_name = workflowRankPaths)]
#[must_use]
pub fn workflow_rank_paths(json: &str) -> String {
    bridge::workflow::workflow_rank_paths(json)
}

#[wasm_bindgen(js_name = workflowVariableNameForPath)]
#[must_use]
pub fn workflow_variable_name_for_path(path: &str) -> String {
    bridge::workflow::workflow_variable_name_for_path(path)
}

#[wasm_bindgen(js_name = workflowAutoLayout)]
#[must_use]
pub fn workflow_auto_layout(json: &str) -> String {
    bridge::workflow::workflow_auto_layout(json)
}

#[wasm_bindgen(js_name = specJsonContext)]
#[must_use]
pub fn spec_json_context(text: &str, cursor: u32) -> String {
    bridge::editor::spec_json_context(text, cursor)
}

#[wasm_bindgen(js_name = specRegisterModel)]
#[must_use]
pub fn spec_register_model(model_json: &str) -> String {
    bridge::editor::spec_register_model(model_json)
}

#[wasm_bindgen(js_name = specReleaseModel)]
pub fn spec_release_model(handle: u32) {
    bridge::editor::spec_release_model(handle);
}

#[wasm_bindgen(js_name = specJsonCompletions)]
#[must_use]
pub fn spec_json_completions(model: u32, context_json: &str) -> String {
    bridge::editor::spec_json_completions(model, context_json)
}

#[wasm_bindgen(js_name = specFlatFieldNames)]
#[must_use]
pub fn spec_flat_field_names(model: u32, query: &str, existing_json: &str) -> String {
    bridge::editor::spec_flat_field_names(model, query, existing_json)
}

#[wasm_bindgen(js_name = specFlatEnumValues)]
#[must_use]
pub fn spec_flat_enum_values(model: u32, field: &str) -> String {
    bridge::editor::spec_flat_enum_values(model, field)
}

#[wasm_bindgen(js_name = specFilterLabels)]
#[must_use]
pub fn spec_filter_labels(labels_json: &str, query: &str, limit: u32) -> String {
    bridge::editor::spec_filter_labels(labels_json, query, limit)
}

#[wasm_bindgen(js_name = specApplyJsonCompletion)]
#[must_use]
pub fn spec_apply_json_completion(text: &str, context_json: &str, label: &str) -> String {
    bridge::editor::spec_apply_json_completion(text, context_json, label)
}

#[wasm_bindgen(js_name = specCaretLineColumn)]
#[must_use]
pub fn spec_caret_line_column(text: &str, offset: u32, tab_size: u32) -> String {
    bridge::editor::spec_caret_line_column(text, offset, tab_size)
}

#[wasm_bindgen(js_name = specGrpcModel)]
#[must_use]
pub fn spec_grpc_model(input_json: &str) -> String {
    bridge::editor::spec_grpc_model(input_json)
}

#[wasm_bindgen(js_name = specModelFromSample)]
#[must_use]
pub fn spec_model_from_sample(json: &str) -> String {
    bridge::editor::spec_model_from_sample(json)
}

#[wasm_bindgen(js_name = scriptCatalog)]
#[must_use]
pub fn script_catalog() -> String {
    bridge::editor::script_catalog()
}

#[wasm_bindgen(js_name = scriptCompletions)]
#[must_use]
pub fn script_completions(text: &str, cursor: u32, options_json: &str) -> String {
    bridge::editor::script_completions(text, cursor, options_json)
}

#[wasm_bindgen(js_name = scriptApplyCompletion)]
#[must_use]
pub fn script_apply_completion(
    text: &str,
    start: u32,
    end: u32,
    label: &str,
    is_method: bool,
    signature: &str,
) -> String {
    bridge::editor::script_apply_completion(text, start, end, label, is_method, signature)
}

#[wasm_bindgen(js_name = scriptDictionary)]
#[must_use]
pub fn script_dictionary() -> String {
    bridge::editor::script_dictionary()
}

#[wasm_bindgen(js_name = scriptDictionaryFilter)]
#[must_use]
pub fn script_dictionary_filter(query: &str, protocol: &str) -> String {
    bridge::editor::script_dictionary_filter(query, protocol)
}

#[wasm_bindgen(js_name = scriptDictionaryEntryMarkdown)]
#[must_use]
pub fn script_dictionary_entry_markdown(entry_json: &str, heading_level: u32) -> String {
    bridge::editor::script_dictionary_entry_markdown(entry_json, heading_level)
}

#[wasm_bindgen(js_name = scriptDictionarySectionMarkdown)]
#[must_use]
pub fn script_dictionary_section_markdown(section_json: &str, heading_level: u32) -> String {
    bridge::editor::script_dictionary_section_markdown(section_json, heading_level)
}

#[wasm_bindgen(js_name = scriptDictionaryMarkdown)]
#[must_use]
pub fn script_dictionary_markdown() -> String {
    bridge::editor::script_dictionary_markdown()
}

#[wasm_bindgen(js_name = scriptDictionaryEntryLabel)]
#[must_use]
pub fn script_dictionary_entry_label(signature: &str, recipe: bool) -> String {
    bridge::editor::script_dictionary_entry_label(signature, recipe)
}

#[wasm_bindgen(js_name = scriptDictionaryScope)]
#[must_use]
pub fn script_dictionary_scope(phases_json: &str, protocols_json: &str) -> String {
    bridge::editor::script_dictionary_scope(phases_json, protocols_json)
}

#[wasm_bindgen(js_name = responseFormatSize)]
#[must_use]
pub fn response_format_size(bytes: f64) -> String {
    bridge::response::response_format_size(bytes)
}

#[wasm_bindgen(js_name = responseFormatElapsed)]
#[must_use]
pub fn response_format_elapsed(ms: f64) -> String {
    bridge::response::response_format_elapsed(ms)
}

#[wasm_bindgen(js_name = responseStatusColors)]
#[must_use]
pub fn response_status_colors(code: f64) -> String {
    bridge::response::response_status_colors(code)
}

#[wasm_bindgen(js_name = responseStatusBadge)]
#[must_use]
pub fn response_status_badge(protocol: &str, code: f64, status_text: &str) -> String {
    bridge::response::response_status_badge(protocol, code, status_text)
}

#[wasm_bindgen(js_name = responseGrpcStatusLabel)]
#[must_use]
pub fn response_grpc_status_label(code: f64, raw_message: &str) -> String {
    bridge::response::response_grpc_status_label(code, raw_message)
}

#[wasm_bindgen(js_name = responseFriendlyError)]
#[must_use]
pub fn response_friendly_error(error: &str, status_code: Option<f64>) -> String {
    bridge::response::response_friendly_error(error, status_code)
}

#[wasm_bindgen(js_name = variablesTokens)]
#[must_use]
pub fn variables_tokens(text: &str) -> String {
    bridge::variables::variables_tokens(text)
}

#[wasm_bindgen(js_name = variablesSubstitute)]
#[must_use]
pub fn variables_substitute(text: &str, variables_json: &str) -> String {
    bridge::variables::variables_substitute(text, variables_json)
}

#[wasm_bindgen(js_name = variablesReplaceIn)]
#[must_use]
pub fn variables_replace_in(
    text: &str,
    variables_json: &str,
    now_ms: f64,
    random: &[u8],
) -> String {
    bridge::variables::variables_replace_in(text, variables_json, now_ms, random)
}

#[wasm_bindgen(js_name = variablesRead)]
#[must_use]
pub fn variables_read(name: &str, variables_json: &str) -> String {
    bridge::variables::variables_read(name, variables_json)
}

#[wasm_bindgen(js_name = variablesReferencedNames)]
#[must_use]
pub fn variables_referenced_names(text: &str, variables_json: &str) -> String {
    bridge::variables::variables_referenced_names(text, variables_json)
}

#[wasm_bindgen(js_name = variablesFreezeBuiltins)]
#[must_use]
pub fn variables_freeze_builtins(
    value_json: &str,
    variables_json: &str,
    now_ms: f64,
    random: &[u8],
) -> String {
    bridge::variables::variables_freeze_builtins(value_json, variables_json, now_ms, random)
}

#[wasm_bindgen(js_name = variablesBuiltins)]
#[must_use]
pub fn variables_builtins() -> String {
    bridge::variables::variables_builtins()
}

#[wasm_bindgen(js_name = responseAddressFromError)]
#[must_use]
pub fn response_address_from_error(raw: &str) -> String {
    bridge::response::response_address_from_error(raw)
}

#[wasm_bindgen(js_name = responseTraceBody)]
#[must_use]
pub fn response_trace_body(input_json: &str) -> String {
    bridge::response::response_trace_body(input_json)
}

#[wasm_bindgen(js_name = responseCopyTrace)]
#[must_use]
pub fn response_copy_trace(input_json: &str) -> String {
    bridge::response::response_copy_trace(input_json)
}

#[wasm_bindgen(js_name = responseBodyBeforeScripts)]
#[must_use]
pub fn response_body_before_scripts(input_json: &str) -> String {
    bridge::response::response_body_before_scripts(input_json)
}

#[wasm_bindgen(js_name = responseFileName)]
#[must_use]
pub fn response_file_name(content_disposition: &str, content_type: &str, url: &str) -> String {
    bridge::response::response_file_name(content_disposition, content_type, url)
}

#[wasm_bindgen(js_name = scriptChainFolderAncestry)]
#[must_use]
pub fn script_chain_folder_ancestry(folders_json: &str, folder_id: Option<String>) -> String {
    bridge::script_chain::script_chain_folder_ancestry(folders_json, folder_id)
}

#[wasm_bindgen(js_name = scriptChainResolve)]
#[must_use]
pub fn script_chain_resolve(input_json: &str) -> String {
    bridge::script_chain::script_chain_resolve(input_json)
}

#[wasm_bindgen(js_name = scriptChainResolveAll)]
#[must_use]
pub fn script_chain_resolve_all(input_json: &str) -> String {
    bridge::script_chain::script_chain_resolve_all(input_json)
}

#[wasm_bindgen(js_name = scriptChainPreview)]
#[must_use]
pub fn script_chain_preview(input_json: &str) -> String {
    bridge::script_chain::script_chain_preview(input_json)
}

#[wasm_bindgen(js_name = scriptChainNormalizePriority)]
#[must_use]
pub fn script_chain_normalize_priority(value_json: &str) -> String {
    bridge::script_chain::script_chain_normalize_priority(value_json)
}

#[wasm_bindgen(js_name = scriptChainPriorities)]
#[must_use]
pub fn script_chain_priorities(config_json: &str) -> String {
    bridge::script_chain::script_chain_priorities(config_json)
}

#[wasm_bindgen(js_name = scriptChainWithRequestPriority)]
#[must_use]
pub fn script_chain_with_request_priority(
    config_json: &str,
    phase_name: &str,
    priority_json: &str,
) -> String {
    bridge::script_chain::script_chain_with_request_priority(config_json, phase_name, priority_json)
}

#[wasm_bindgen(js_name = scriptChainWithPriorities)]
#[must_use]
pub fn script_chain_with_priorities(priorities_json: &str) -> String {
    bridge::script_chain::script_chain_with_priorities(priorities_json)
}

#[wasm_bindgen(js_name = scriptChainRequestScript)]
#[must_use]
pub fn script_chain_request_script(config_json: &str, phase_name: &str) -> String {
    bridge::script_chain::script_chain_request_script(config_json, phase_name)
}

#[wasm_bindgen(js_name = scriptChainFormFromSettings)]
#[must_use]
pub fn script_chain_form_from_settings(settings_json: &str) -> String {
    bridge::script_chain::script_chain_form_from_settings(settings_json)
}

#[wasm_bindgen(js_name = scriptChainBuildSettings)]
#[must_use]
pub fn script_chain_build_settings(form_json: &str) -> String {
    bridge::script_chain::script_chain_build_settings(form_json)
}

#[wasm_bindgen(js_name = scriptChainPriorityInputText)]
#[must_use]
pub fn script_chain_priority_input_text(draft: Option<String>, stored: Option<f64>) -> String {
    bridge::script_chain::script_chain_priority_input_text(draft, stored)
}

#[wasm_bindgen(js_name = sidebarFolderIdPath)]
#[must_use]
pub fn sidebar_folder_id_path(folders_json: &str, folder_id: Option<String>) -> String {
    bridge::sidebar::sidebar_folder_id_path(folders_json, folder_id)
}

#[wasm_bindgen(js_name = sidebarRevealPlan)]
#[must_use]
pub fn sidebar_reveal_plan(
    collection_id: &str,
    folders_json: &str,
    folder_id: Option<String>,
) -> String {
    bridge::sidebar::sidebar_reveal_plan(collection_id, folders_json, folder_id)
}

#[wasm_bindgen(js_name = sidebarValidateRename)]
#[must_use]
pub fn sidebar_validate_rename(value: &str, current_name: &str) -> String {
    bridge::sidebar::sidebar_validate_rename(value, current_name)
}

#[wasm_bindgen(js_name = sidebarDuplicateName)]
#[must_use]
pub fn sidebar_duplicate_name(name: &str, sibling_names_json: &str, now: f64) -> String {
    bridge::sidebar::sidebar_duplicate_name(name, sibling_names_json, now)
}

#[wasm_bindgen(js_name = sidebarDuplicatePlacement)]
#[must_use]
pub fn sidebar_duplicate_placement(
    siblings_json: &str,
    original_id: &str,
    copy_name: &str,
) -> String {
    bridge::sidebar::sidebar_duplicate_placement(siblings_json, original_id, copy_name)
}

#[wasm_bindgen(js_name = sidebarBreadcrumbMenu)]
#[must_use]
pub fn sidebar_breadcrumb_menu(
    segment_json: &str,
    folders_json: &str,
    endpoint_folder_id: Option<String>,
) -> String {
    bridge::sidebar::sidebar_breadcrumb_menu(segment_json, folders_json, endpoint_folder_id)
}

#[wasm_bindgen(js_name = transferRead)]
#[must_use]
pub fn transfer_read(files_json: &str) -> String {
    bridge::transfer::transfer_read(files_json)
}

#[wasm_bindgen(js_name = transferFolderFiles)]
#[must_use]
pub fn transfer_folder_files(paths_json: &str) -> String {
    bridge::transfer::transfer_folder_files(paths_json)
}

#[wasm_bindgen(js_name = transferPrepare)]
#[must_use]
pub fn transfer_prepare(bundle_json: &str, choice_json: &str, warnings_json: &str) -> String {
    bridge::transfer::transfer_prepare(bundle_json, choice_json, warnings_json)
}

#[wasm_bindgen(js_name = transferExportCollection)]
#[must_use]
pub fn transfer_export_collection(collection_json: &str, options_json: &str) -> String {
    bridge::transfer::transfer_export_collection(collection_json, options_json)
}

#[wasm_bindgen(js_name = transferExportEnvironment)]
#[must_use]
pub fn transfer_export_environment(environment_json: &str, options_json: &str) -> String {
    bridge::transfer::transfer_export_environment(environment_json, options_json)
}

#[wasm_bindgen(js_name = transferReport)]
#[must_use]
pub fn transfer_report(title: &str, warnings_json: &str) -> String {
    bridge::transfer::transfer_report(title, warnings_json)
}

#[wasm_bindgen(js_name = versionServerMismatch)]
#[must_use]
pub fn version_server_mismatch(app: &str, server: &str, min_server: &str) -> String {
    bridge::version::version_server_mismatch(app, server, min_server)
}

#[wasm_bindgen(js_name = versionUpdateWarning)]
#[must_use]
pub fn version_update_warning(update: &str, min_server: &str, server: &str) -> String {
    bridge::version::version_update_warning(update, min_server, server)
}
