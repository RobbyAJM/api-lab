//! Saved workflow runs: the sanitized `POST /workflows/:id/runs` payload, reading a stored
//! summary back, durations, run-to-run deltas and the copyable Markdown report.

use serde::Serialize;

use super::console::step_status_summary;
use super::{
    coalesce, compare_utf16, display, get, join_values, non_empty, number, slice_utf16, string,
    trimmed, truthy, upper,
};
use crate::fix::text::utf16_len;
use crate::js::json::{Object, Value};
use crate::js::number::{js_max, js_round, to_fixed, to_js_string};
use crate::js::trim;

pub const MAX_SAVED_HISTORY_STEPS: usize = 50;
const MAX_STEP_ERROR_CHARS: usize = 500;
const MAX_FAILED_ASSERTIONS_PER_STEP: usize = 5;

/// Trims `value` and caps it at `max_len` UTF-16 units (ending in `…`); empty is `None`.
fn clamp_string(value: Option<&str>, max_len: usize) -> Option<String> {
    let trimmed = trim(value?);
    if trimmed.is_empty() {
        return None;
    }
    if utf16_len(trimmed) <= max_len {
        Some(trimmed.to_owned())
    } else {
        Some(format!("{}…", slice_utf16(trimmed, max_len - 1)))
    }
}

/// A secret-free target label for persisted history: HTTP without query or fragment,
/// gRPC `service/method`, FIX `host:port · sender → target`.
#[must_use]
pub fn sanitize_step_target_label(request: Option<&Value>) -> Option<String> {
    let request = request.filter(|r| truthy(Some(r)))?;
    match string(request.get("protocol")) {
        Some("http") => {
            let method = upper(non_empty(request.get("method")).unwrap_or("GET"));
            let url = trim(non_empty(request.get("url")).unwrap_or(""));
            if url.is_empty() {
                return Some(method);
            }
            let cut = [url.find('?'), url.find('#')]
                .into_iter()
                .flatten()
                .min()
                .unwrap_or(url.len());
            clamp_string(Some(&format!("{method} {}", &url[..cut])), 180)
        }
        Some("grpc") => {
            let rpc: Vec<String> = [request.get("service"), request.get("grpc_method")]
                .into_iter()
                .filter(|v| truthy(*v))
                .map(display)
                .collect();
            let rpc = rpc.join("/");
            let target = if rpc.is_empty() {
                if truthy(request.get("server_address")) {
                    display(request.get("server_address"))
                } else {
                    String::new()
                }
            } else {
                rpc
            };
            let label = if target.is_empty() {
                "gRPC".to_owned()
            } else {
                format!("gRPC {target}")
            };
            clamp_string(Some(&label), 180)
        }
        Some("fix") => {
            let host_port = if truthy(request.get("fix_host")) {
                let port = if truthy(request.get("fix_port")) {
                    format!(":{}", display(request.get("fix_port")))
                } else {
                    String::new()
                };
                format!("{}{port}", display(request.get("fix_host")))
            } else {
                String::new()
            };
            let sender = request.get("sender_comp_id");
            let target = request.get("target_comp_id");
            let comps = if truthy(sender) || truthy(target) {
                let or_unknown = |v: Option<&Value>| {
                    if truthy(v) {
                        display(v)
                    } else {
                        "?".to_owned()
                    }
                };
                format!("{} → {}", or_unknown(sender), or_unknown(target))
            } else {
                String::new()
            };
            let joined = [host_port, comps]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            let label = if joined.is_empty() {
                "FIX".to_owned()
            } else {
                format!("FIX {joined}")
            };
            clamp_string(Some(&label), 180)
        }
        _ => None,
    }
}

fn protocol_of_node_type(node_type: Option<&str>) -> Option<&'static str> {
    match node_type? {
        "http_request" => Some("http"),
        "grpc_unary" | "grpc_stream" => Some("grpc"),
        "fix_session" | "fix_send" => Some("fix"),
        _ => None,
    }
}

fn infer_step_protocol(step: &Value) -> Option<String> {
    let request_protocol = get(step.get("request"), "protocol");
    if truthy(request_protocol) {
        return Some(display(request_protocol));
    }
    if let Some(p @ ("http" | "grpc" | "fix")) = string(get(step.get("output"), "protocol")) {
        return Some(p.to_owned());
    }
    protocol_of_node_type(string(step.get("nodeType"))).map(str::to_owned)
}

/// Unique protocols of the steps in order, else of the definition's nodes.
#[must_use]
pub fn extract_protocols(steps: &[Value], node_types: Option<&[Option<String>]>) -> Vec<String> {
    fn add(ordered: &mut Vec<String>, p: Option<String>) {
        if let Some(p) = p {
            if !ordered.contains(&p) {
                ordered.push(p);
            }
        }
    }
    let mut ordered: Vec<String> = Vec::new();
    for step in steps {
        add(&mut ordered, infer_step_protocol(step));
    }
    if ordered.is_empty() {
        for node_type in node_types.unwrap_or_default() {
            add(
                &mut ordered,
                protocol_of_node_type(node_type.as_deref()).map(str::to_owned),
            );
        }
    }
    ordered
}

/// What a run started with: the version, environment and the definition's shape.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunContext {
    pub workflow_version: Option<Value>,
    pub workflow_is_draft: Option<Value>,
    pub environment_id: Option<Value>,
    pub environment_name: Option<Value>,
    pub client_version: Option<Value>,
    /// `node.type` of each definition node, in order.
    pub node_types: Vec<Option<String>>,
    pub edge_count: usize,
    /// `definition.settings?.stop_on_failure`.
    pub stop_on_failure: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_label: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_type: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code_label: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_label: Option<String>,
    pub duration_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
    pub assertions_passed: f64,
    pub assertions_failed: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_assertions: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_index: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_node_id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_node_label: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_index: Option<Value>,
}

impl StepSummary {
    fn status_text(&self) -> Option<&str> {
        self.status.as_ref().and_then(Value::as_str)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RunPayload {
    pub mode: Option<Value>,
    pub status: Option<Value>,
    pub total_steps: Option<Value>,
    pub passed_assertions: Option<Value>,
    pub failed_assertions: Option<Value>,
    pub duration_ms: f64,
    pub started_at: Option<Value>,
    pub finished_at: Option<Value>,
    pub workflow_version: f64,
    pub workflow_is_draft: bool,
    pub environment_id: Value,
    pub environment_name: Option<String>,
    pub client_version: Option<String>,
    pub summary: RunSummaryPayload,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunSummaryPayload {
    pub steps: Vec<StepSummary>,
    pub meta: Object,
}

fn number_or_nan(value: Option<&Value>) -> f64 {
    value.map_or(f64::NAN, crate::js::number::value_to_number)
}

/// `Math.max(0, Math.round(value))`.
fn whole_ms(value: Option<&Value>) -> f64 {
    js_max(0.0, js_round(number_or_nan(value)))
}

/// Builds the sanitized, bounded run payload from what the run started with and its result.
/// `env_synced_keys`: the variables confirmed in the environment; `None` lists the keys the
/// run set.
#[must_use]
pub fn build_run_payload(
    context: &RunContext,
    result: &Value,
    env_synced_keys: Option<Vec<String>>,
) -> RunPayload {
    let empty = Vec::new();
    let steps = result
        .get("steps")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let mut summaries = Vec::new();
    let (mut passed, mut failed, mut skipped) = (0.0, 0.0, 0.0);
    let mut max_trigger_index = 0.0;
    let mut first_error: Option<(Option<Value>, Option<Value>, Option<String>)> = None;

    for step in steps {
        match string(step.get("status")) {
            Some("passed") => passed += 1.0,
            Some("failed") => failed += 1.0,
            Some("skipped") => skipped += 1.0,
            _ => {}
        }
        if let Some(index) = number(step.get("triggerIndex")) {
            if index > max_trigger_index {
                max_trigger_index = index;
            }
        }
        let assertions = step
            .get("assertions")
            .and_then(Value::as_array)
            .unwrap_or(&empty);
        let failed_items: Vec<&Value> = assertions
            .iter()
            .filter(|a| !truthy(a.get("passed")))
            .collect();
        let step_error: Option<Value> = if truthy(step.get("error")) {
            step.get("error").cloned()
        } else if truthy(get(step.get("output"), "error")) {
            get(step.get("output"), "error").cloned()
        } else if let Some(first) = failed_items.first() {
            if truthy(first.get("error")) {
                first.get("error").cloned()
            } else {
                Some(Value::from(format!(
                    "Assertion failed: {}",
                    display(first.get("name"))
                )))
            }
        } else {
            None
        };
        let error_text = step_error.as_ref().map(Value::to_display);

        if string(step.get("status")) == Some("failed")
            && first_error.as_ref().is_none_or(|e| e.2.is_none())
        {
            let message = error_text.as_deref().unwrap_or("Step failed");
            first_error = Some((
                step.get("nodeId").cloned(),
                step.get("nodeLabel").cloned(),
                clamp_string(Some(message), MAX_STEP_ERROR_CHARS),
            ));
        }

        if summaries.len() < MAX_SAVED_HISTORY_STEPS {
            let status_summary = step_status_summary(step);
            let failed_assertions = (!failed_items.is_empty()).then(|| {
                Value::Array(
                    failed_items
                        .iter()
                        .take(MAX_FAILED_ASSERTIONS_PER_STEP)
                        .map(|a| {
                            Value::from(
                                clamp_string(string(a.get("name")), 120)
                                    .unwrap_or_else(|| "Assertion".to_owned()),
                            )
                        })
                        .collect(),
                )
            });
            let start_node_label = step
                .get("startNodeLabel")
                .filter(|v| v.is_truthy())
                .map(|v| clamp_string(v.as_str(), 120).map(Value::from));
            summaries.push(StepSummary {
                node_id: step.get("nodeId").cloned(),
                node_label: step.get("nodeLabel").cloned(),
                node_type: step.get("nodeType").cloned(),
                protocol: infer_step_protocol(step).map(Value::from),
                status: step.get("status").cloned(),
                status_code_label: status_summary.status_code_label,
                target_label: sanitize_step_target_label(step.get("request")),
                duration_ms: whole_ms(step.get("durationMs")),
                error: clamp_string(error_text.as_deref(), MAX_STEP_ERROR_CHARS).map(Value::from),
                assertions_passed: (assertions.len() - failed_items.len()) as f64,
                assertions_failed: failed_items.len() as f64,
                failed_assertions,
                trigger_index: step.get("triggerIndex").cloned(),
                start_node_id: step.get("startNodeId").filter(|v| v.is_truthy()).cloned(),
                start_node_label: start_node_label.flatten(),
                loop_index: step
                    .get("loopIndex")
                    .filter(|v| v.as_f64().is_some())
                    .cloned(),
            });
        }
    }

    let protocols = extract_protocols(steps, Some(&context.node_types));
    let mut env_keys = env_synced_keys.unwrap_or_else(|| {
        result
            .get("environmentUpdates")
            .map(|u| u.entries().into_iter().map(|(k, _)| k).collect())
            .unwrap_or_default()
    });
    env_keys.sort_by(|a, b| compare_utf16(a, b));

    let mut meta = Object::new();
    meta.insert(
        "protocols",
        Value::Array(protocols.into_iter().map(Value::from).collect()),
    );
    meta.insert("nodeCount", Value::from(context.node_types.len() as f64));
    meta.insert("edgeCount", Value::from(context.edge_count as f64));
    meta.insert("passedSteps", Value::from(passed));
    meta.insert("failedSteps", Value::from(failed));
    meta.insert("skippedSteps", Value::from(skipped));
    meta.insert(
        "stopOnFailure",
        Value::from(context.stop_on_failure != Some(Value::Bool(false))),
    );
    if !env_keys.is_empty() {
        meta.insert(
            "envSyncedKeys",
            Value::Array(env_keys.into_iter().map(Value::from).collect()),
        );
    }
    if string(result.get("mode")) == Some("live") && max_trigger_index > 0.0 {
        meta.insert("triggerCount", Value::from(max_trigger_index));
    }
    if let Some((node_id, node_label, message)) = first_error {
        for (key, value) in [
            ("firstErrorNodeId", node_id),
            ("firstErrorNodeLabel", node_label),
            ("firstErrorMessage", message.map(Value::from)),
        ] {
            if let Some(value) = value {
                meta.insert(key, value);
            }
        }
    }

    let trimmed_or_null =
        |v: Option<&Value>| trimmed(v).filter(|s| !s.is_empty()).map(str::to_owned);
    RunPayload {
        mode: result.get("mode").cloned(),
        status: result.get("status").cloned(),
        total_steps: result.get("totalSteps").cloned(),
        passed_assertions: result.get("passedAssertions").cloned(),
        failed_assertions: result.get("failedAssertions").cloned(),
        duration_ms: whole_ms(result.get("durationMs")),
        started_at: result.get("startedAt").cloned(),
        finished_at: result.get("finishedAt").cloned(),
        workflow_version: js_max(1.0, number_or_nan(context.workflow_version.as_ref())),
        workflow_is_draft: truthy(context.workflow_is_draft.as_ref()),
        environment_id: coalesce(context.environment_id.as_ref(), None)
            .cloned()
            .unwrap_or(Value::Null),
        environment_name: trimmed_or_null(context.environment_name.as_ref()),
        client_version: trimmed_or_null(context.client_version.as_ref()),
        summary: RunSummaryPayload {
            steps: summaries,
            meta,
        },
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstFailure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<Value>,
    pub node_label: Value,
    pub message: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRunSummary {
    pub steps: Vec<StepSummary>,
    pub meta: Value,
    pub first_failure: Option<FirstFailure>,
    pub passed_steps: Value,
    pub failed_steps: Value,
    pub skipped_steps: Value,
    pub protocols: Vec<String>,
}

fn or_default(value: Option<&Value>, fallback: Option<&Value>, last: &str) -> String {
    if truthy(value) {
        display(value)
    } else if truthy(fallback) {
        display(fallback)
    } else {
        last.to_owned()
    }
}

/// Defensively reads a stored `workflow_runs.summary`, legacy or enriched.
#[must_use]
pub fn parse_run_summary(run: &Value) -> ParsedRunSummary {
    let empty_object = Value::Object(Object::new());
    let raw = run
        .get("summary")
        .filter(|s| s.is_object_like())
        .unwrap_or(&empty_object);
    let meta = raw
        .get("meta")
        .filter(|m| m.is_object_like())
        .unwrap_or(&empty_object);
    let empty = Vec::new();
    let raw_steps = raw.get("steps").and_then(Value::as_array).unwrap_or(&empty);

    let steps: Vec<StepSummary> = raw_steps
        .iter()
        .filter(|s| s.is_object_like())
        .map(|s| {
            let number_field = |key: &str| number(s.get(key)).unwrap_or(0.0);
            StepSummary {
                node_id: Some(Value::from(or_default(s.get("nodeId"), None, ""))),
                node_label: Some(Value::from(or_default(
                    s.get("nodeLabel"),
                    s.get("nodeId"),
                    "Step",
                ))),
                node_type: s.get("nodeType").cloned(),
                protocol: s.get("protocol").cloned(),
                status: Some(Value::from(or_default(s.get("status"), None, "passed"))),
                status_code_label: s
                    .get("statusCodeLabel")
                    .filter(|v| v.as_str().is_some())
                    .cloned(),
                target_label: string(s.get("targetLabel")).map(str::to_owned),
                duration_ms: number(s.get("durationMs"))
                    .filter(|n| n.is_finite())
                    .unwrap_or(0.0),
                error: s
                    .get("error")
                    .filter(|v| v.as_str().is_some_and(|e| !trim(e).is_empty()))
                    .cloned(),
                assertions_passed: number_field("assertionsPassed"),
                assertions_failed: number_field("assertionsFailed"),
                failed_assertions: s
                    .get("failedAssertions")
                    .filter(|v| v.as_array().is_some())
                    .cloned(),
                trigger_index: s
                    .get("triggerIndex")
                    .filter(|v| v.as_f64().is_some())
                    .cloned(),
                start_node_id: s
                    .get("startNodeId")
                    .filter(|v| v.non_empty_str().is_some())
                    .cloned(),
                start_node_label: s
                    .get("startNodeLabel")
                    .filter(|v| v.non_empty_str().is_some())
                    .cloned(),
                loop_index: s.get("loopIndex").filter(|v| v.as_f64().is_some()).cloned(),
            }
        })
        .collect();

    let count = |status: &str, key: &str| -> Value {
        meta.get(key)
            .filter(|v| v.as_f64().is_some())
            .cloned()
            .unwrap_or_else(|| {
                Value::from(
                    steps
                        .iter()
                        .filter(|s| s.status_text() == Some(status))
                        .count() as f64,
                )
            })
    };
    let passed_steps = count("passed", "passedSteps");
    let failed_steps = count("failed", "failedSteps");
    let skipped_steps = count("skipped", "skippedSteps");

    let first_failure =
        if truthy(meta.get("firstErrorMessage")) || truthy(meta.get("firstErrorNodeLabel")) {
            let or = |key: &str, fallback: &str| {
                meta.get(key)
                    .filter(|v| v.is_truthy())
                    .cloned()
                    .unwrap_or_else(|| Value::from(fallback))
            };
            Some(FirstFailure {
                node_id: meta.get("firstErrorNodeId").cloned(),
                node_label: or("firstErrorNodeLabel", "Step"),
                message: or("firstErrorMessage", "Failed"),
            })
        } else {
            steps
                .iter()
                .find(|s| s.status_text() == Some("failed") || s.error.is_some())
                .map(|s| FirstFailure {
                    node_id: s.node_id.clone().filter(Value::is_truthy),
                    node_label: s.node_label.clone().unwrap_or(Value::Null),
                    message: s.error.clone().unwrap_or_else(|| {
                        Value::from(if s.assertions_failed > 0.0 {
                            format!("{} assertion(s) failed", to_js_string(s.assertions_failed))
                        } else {
                            "Step failed".to_owned()
                        })
                    }),
                })
        };

    let mut protocols: Vec<String> = Vec::new();
    let mut add = |p: Option<&Value>| {
        if let Some(p @ ("http" | "grpc" | "fix")) = string(p) {
            if !protocols.iter().any(|q| q == p) {
                protocols.push(p.to_owned());
            }
        }
    };
    if let Some(list) = meta.get("protocols").and_then(Value::as_array) {
        for p in list {
            add(Some(p));
        }
    }
    for s in &steps {
        add(s.protocol.as_ref());
    }

    ParsedRunSummary {
        steps,
        meta: meta.clone(),
        first_failure,
        passed_steps,
        failed_steps,
        skipped_steps,
        protocols,
    }
}

/// Durations across sub-second, seconds, minutes and hours.
#[must_use]
pub fn format_run_duration(duration_ms: f64) -> String {
    if !duration_ms.is_finite() || duration_ms < 0.0 {
        return "0ms".to_owned();
    }
    let rounded = js_round(duration_ms);
    if rounded < 1000.0 {
        return format!("{}ms", to_js_string(rounded));
    }
    if rounded < 60_000.0 {
        let secs = rounded / 1000.0;
        return format!("{}s", to_fixed(secs, if secs >= 10.0 { 1 } else { 2 }));
    }
    let total_sec = (rounded / 1000.0).floor();
    let mins = (total_sec / 60.0).floor();
    let rem_sec = total_sec % 60.0;
    if mins < 60.0 {
        return if rem_sec > 0.0 {
            format!("{}m {}s", to_js_string(mins), to_js_string(rem_sec))
        } else {
            format!("{}m", to_js_string(mins))
        };
    }
    let hrs = (mins / 60.0).floor();
    let rem_min = mins % 60.0;
    if rem_min > 0.0 {
        format!("{}h {}m", to_js_string(hrs), to_js_string(rem_min))
    } else {
        format!("{}h", to_js_string(hrs))
    }
}

#[must_use]
pub fn is_run_failure_status(status: Option<&Value>) -> bool {
    matches!(string(status), Some("failed" | "error"))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDelta {
    pub duration_delta_ms: f64,
    pub duration_delta_label: String,
    pub is_slower: bool,
    pub status_transition: Option<&'static str>,
}

/// Duration difference and pass/fail transition against the previous run of the same mode.
#[must_use]
pub fn compute_run_delta(run: &Value, previous: Option<&Value>) -> Option<RunDelta> {
    let previous = previous.filter(|p| p.is_truthy())?;
    if run.get("mode") != previous.get("mode") {
        return None;
    }
    let delta = js_round(
        number_or_nan(run.get("duration_ms")) - number_or_nan(previous.get("duration_ms")),
    );
    let label = if delta == 0.0 {
        "±0ms".to_owned()
    } else {
        let sign = if delta > 0.0 {
            "+"
        } else if delta < 0.0 {
            "-"
        } else {
            ""
        };
        format!("{sign}{}", format_run_duration(delta.abs()))
    };
    let status = string(run.get("status"));
    let previous_status = string(previous.get("status"));
    let transition = if is_run_failure_status(previous.get("status")) && status == Some("passed") {
        Some("recovered")
    } else if previous_status == Some("passed") && is_run_failure_status(run.get("status")) {
        Some("regressed")
    } else {
        None
    };
    Some(RunDelta {
        duration_delta_ms: delta,
        duration_delta_label: label,
        is_slower: delta > 0.0,
        status_transition: transition,
    })
}

/// A concise, copy-ready Markdown report for a saved run.
#[must_use]
pub fn build_history_copy_text(run: &Value) -> String {
    let parsed = parse_run_summary(run);
    let version = if truthy(run.get("workflow_version")) {
        let draft = if truthy(run.get("workflow_is_draft")) {
            " (draft)"
        } else {
            ""
        };
        format!("v{}{draft}", display(run.get("workflow_version")))
    } else {
        "unknown".to_owned()
    };
    let user = run.get("triggered_by_user");
    let executor = if truthy(user) {
        format!(
            "{} <{}>",
            display(get(user, "name")),
            display(get(user, "email"))
        )
    } else {
        "Unknown user".to_owned()
    };
    let total_assertions =
        number_or_nan(run.get("passed_assertions")) + number_or_nan(run.get("failed_assertions"));
    let status_upper = upper(&display(run.get("status")));
    let environment = if truthy(run.get("environment_name")) {
        display(run.get("environment_name"))
    } else {
        "No environment".to_owned()
    };

    let mut lines = vec![
        format!("### Workflow Run — {status_upper}"),
        format!("- **Version:** {version}"),
        format!("- **Executed By:** {executor}"),
        format!("- **Mode:** {}", upper(&display(run.get("mode")))),
        format!("- **Environment:** {environment}"),
        format!(
            "- **Duration:** {}",
            format_run_duration(number_or_nan(run.get("duration_ms")))
        ),
        format!(
            "- **Steps:** {} ({} passed, {} failed)",
            display(run.get("total_steps")),
            parsed.passed_steps.to_display(),
            parsed.failed_steps.to_display()
        ),
        format!(
            "- **Assertions:** {}/{}",
            display(run.get("passed_assertions")),
            to_js_string(total_assertions)
        ),
        format!("- **Started:** {}", display(run.get("started_at"))),
    ];
    if truthy(run.get("finished_at")) {
        lines.push(format!(
            "- **Finished:** {}",
            display(run.get("finished_at"))
        ));
    }
    if truthy(run.get("client_version")) {
        lines.push(format!(
            "- **Client Version:** v{}",
            display(run.get("client_version"))
        ));
    }
    if !parsed.protocols.is_empty() {
        let list: Vec<String> = parsed.protocols.iter().map(|p| upper(p)).collect();
        lines.push(format!("- **Protocols:** {}", list.join(", ")));
    }
    if let Some(keys) = parsed.meta.get("envSyncedKeys").and_then(Value::as_array) {
        if !keys.is_empty() {
            lines.push(format!(
                "- **Env Vars Updated:** {}",
                join_values(keys, ", ")
            ));
        }
    }
    if let Some(failure) = &parsed.first_failure {
        lines.push(format!(
            "- **Root Cause:** [{}] {}",
            failure.node_label.to_display(),
            failure.message.to_display()
        ));
    }
    if !parsed.steps.is_empty() {
        lines.push(String::new());
        lines.push("#### Steps".to_owned());
        for (index, step) in parsed.steps.iter().enumerate() {
            let status = step.status_text().unwrap_or_default().to_owned();
            let icon = match status.as_str() {
                "passed" => "PASS".to_owned(),
                "failed" => "FAIL".to_owned(),
                other => upper(other),
            };
            let duration = format!("{}ms", to_js_string(step.duration_ms));
            let extra: Vec<String> = [
                step.target_label.clone().filter(|s| !s.is_empty()),
                step.status_code_label
                    .as_ref()
                    .filter(|v| v.is_truthy())
                    .map(Value::to_display),
                Some(duration),
            ]
            .into_iter()
            .flatten()
            .collect();
            let error = step
                .error
                .as_ref()
                .map(|e| format!(" — {}", e.to_display()))
                .unwrap_or_default();
            lines.push(format!(
                "{}. [{icon}] **{}** ({}){error}",
                index + 1,
                display(step.node_label.as_ref()),
                extra.join(" · ")
            ));
        }
    }
    lines.join("\n")
}
