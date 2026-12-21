//! The workflow surface: run history, console values and workflow variables. Records arrive
//! as the UI's JSON; the wrappers send only the fields these functions read.

use serde::{Deserialize, Serialize};

use super::{input, respond};
use crate::js::json::{Object, Value};
use crate::workflow::{console, extractor, history, layout, variables};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunPayloadInput {
    context: history::RunContext,
    result: Value,
    #[serde(default)]
    env_synced_keys: Option<Vec<String>>,
}

/// `{context, result, envSyncedKeys?}` → the `POST /workflows/:id/runs` body.
#[must_use]
pub fn workflow_run_payload(json: &str) -> String {
    respond(
        input::<RunPayloadInput>(json, "run payload input")
            .map(|i| history::build_run_payload(&i.context, &i.result, i.env_synced_keys)),
    )
}

#[must_use]
pub fn workflow_parse_run_summary(run_json: &str) -> String {
    respond(input::<Value>(run_json, "run").map(|run| history::parse_run_summary(&run)))
}

#[must_use]
pub fn workflow_format_run_duration(duration_ms: f64) -> String {
    history::format_run_duration(duration_ms)
}

/// `previous_json`: empty for no previous run.
#[must_use]
pub fn workflow_run_delta(run_json: &str, previous_json: &str) -> String {
    respond((|| {
        let run = input::<Value>(run_json, "run")?;
        let previous = if previous_json.is_empty() {
            None
        } else {
            Some(input::<Value>(previous_json, "previous run")?)
        };
        Ok(history::compute_run_delta(&run, previous.as_ref()))
    })())
}

#[must_use]
pub fn workflow_history_copy_text(run_json: &str) -> String {
    respond(input::<Value>(run_json, "run").map(|run| history::build_history_copy_text(&run)))
}

/// `request_json`: a step request snapshot or `null`.
#[must_use]
pub fn workflow_target_label(request_json: &str) -> String {
    respond(
        input::<Value>(request_json, "request")
            .map(|request| history::sanitize_step_target_label(Some(&request))),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProtocolsInput {
    steps: Vec<Value>,
    #[serde(default)]
    node_types: Option<Vec<Option<String>>>,
}

#[must_use]
pub fn workflow_protocols(json: &str) -> String {
    respond(
        input::<ProtocolsInput>(json, "protocols input")
            .map(|i| history::extract_protocols(&i.steps, i.node_types.as_deref())),
    )
}

#[must_use]
pub fn workflow_step_status(step_json: &str) -> String {
    respond(input::<Value>(step_json, "step").map(|step| console::step_status_summary(&step)))
}

/// `bytes`: NaN for none. Returns `null` for invalid sizes.
#[must_use]
pub fn workflow_format_bytes(bytes: f64) -> String {
    respond(Ok(console::format_bytes(Some(bytes))))
}

#[must_use]
pub fn workflow_output_headers(output_json: &str) -> String {
    respond(
        input::<Value>(output_json, "output")
            .map(|output| console::output_header_entries(Some(&output))),
    )
}

#[must_use]
pub fn workflow_request_headers(request_json: &str) -> String {
    respond(
        input::<Value>(request_json, "request")
            .map(|request| console::request_header_entries(Some(&request))),
    )
}

#[derive(Deserialize)]
struct VariableRowsInput {
    #[serde(default)]
    variables: Object,
    #[serde(default)]
    entries: Object,
    filter: String,
}

#[must_use]
pub fn workflow_console_variable_rows(json: &str) -> String {
    respond(
        input::<VariableRowsInput>(json, "variable rows input")
            .map(|i| console::console_variable_rows(&i.variables, &i.entries, &i.filter)),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoOpenInput {
    runtime: Value,
    last_key: Option<String>,
}

#[must_use]
pub fn workflow_failure_auto_open(json: &str) -> String {
    respond(
        input::<AutoOpenInput>(json, "auto-open input")
            .map(|i| console::failure_auto_open(&i.runtime, i.last_key.as_deref())),
    )
}

/// `rule_json`: the rule or `null`. Returns the description or `null`.
#[must_use]
pub fn workflow_describe_rule(rule_json: &str) -> String {
    respond(input::<Value>(rule_json, "rule").map(|rule| variables::describe_rule(Some(&rule))))
}

#[derive(Serialize)]
#[serde(untagged)]
enum RuleResult {
    Applied { ok: bool, value: String },
    Skipped { ok: bool, reason: String },
}

/// `{ok: true, value}` or `{ok: false, reason}`.
#[must_use]
pub fn workflow_apply_rule(value: &str, rule_json: &str) -> String {
    respond(input::<Value>(rule_json, "rule").map(|rule| {
        match variables::apply_rule(value, Some(&rule)) {
            Ok(value) => RuleResult::Applied { ok: true, value },
            Err(reason) => RuleResult::Skipped { ok: false, reason },
        }
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistentInput {
    definition: Value,
    #[serde(default)]
    script_sets: Vec<Value>,
}

#[must_use]
pub fn workflow_persistent_updates(json: &str) -> String {
    respond(
        input::<PersistentInput>(json, "persistent variables input")
            .map(|i| variables::compute_persistent_updates(&i.definition, &i.script_sets)),
    )
}

#[must_use]
pub fn workflow_format_persistent_update(
    key: &str,
    previous: &str,
    next: &str,
    reason: &str,
) -> String {
    variables::format_persistent_update(key, previous, next, reason)
}

#[derive(Deserialize)]
struct CatalogInput {
    definition: Value,
    #[serde(default)]
    runtime: Option<Value>,
}

#[must_use]
pub fn workflow_variable_catalog(json: &str) -> String {
    respond(
        input::<CatalogInput>(json, "catalog input")
            .map(|i| variables::build_catalog(&i.definition, i.runtime.as_ref())),
    )
}

/// A sample node output → its path suggestions.
#[must_use]
pub fn workflow_path_suggestions(output_json: &str) -> String {
    respond(
        input::<Value>(output_json, "sample output")
            .map(|output| extractor::path_suggestions(&output)),
    )
}

#[derive(Deserialize)]
struct RankPathsInput {
    suggestions: Vec<extractor::RankInput>,
    query: String,
}

/// `{suggestions, query}` → indices of the matching suggestions, best first.
#[must_use]
pub fn workflow_rank_paths(json: &str) -> String {
    respond(
        input::<RankPathsInput>(json, "path ranking input")
            .map(|i| extractor::rank_suggestions(&i.suggestions, &i.query)),
    )
}

#[must_use]
pub fn workflow_variable_name_for_path(path: &str) -> String {
    extractor::suggest_variable_name(path)
}

#[derive(Deserialize)]
struct AutoLayoutInput {
    nodes: Vec<layout::LayoutNode>,
    edges: Vec<layout::LayoutEdge>,
    #[serde(default)]
    options: layout::LayoutOptions,
    frame: layout::LoopFrame,
}

/// `{nodes, edges, options, frame}` → one update (or `null`) per node.
#[must_use]
pub fn workflow_auto_layout(json: &str) -> String {
    respond(
        input::<AutoLayoutInput>(json, "auto-layout input")
            .map(|i| layout::auto_layout(&i.nodes, &i.edges, i.options, i.frame)),
    )
}
