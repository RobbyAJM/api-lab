//! Run console values: step status labels, byte sizes, header rows, the variables table and
//! the failure auto-open decision.

use serde::Serialize;

use super::{coalesce, display, get, join_values, string, truthy, upper};
use crate::js::collate::locale_compare;
use crate::js::json::{Object, Value};
use crate::js::number::{js_max, js_round, to_fixed, to_js_string, value_to_number};

/// `formatBytes`: `B`, `KB` (1 decimal) or `MB` (2 decimals); `None` for invalid sizes.
#[must_use]
pub fn format_bytes(bytes: Option<f64>) -> Option<String> {
    let bytes = bytes.filter(|b| b.is_finite() && *b >= 0.0)?;
    Some(if bytes < 1024.0 {
        format!("{} B", to_js_string(bytes))
    } else if bytes < 1024.0 * 1024.0 {
        format!("{} KB", to_fixed(bytes / 1024.0, 1))
    } else {
        format!("{} MB", to_fixed(bytes / (1024.0 * 1024.0), 2))
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepStatusSummary {
    pub status_label: String,
    pub status_code_label: Option<Value>,
    pub tone: &'static str,
    pub duration_label: String,
    pub size_label: Option<String>,
}

/// Status, status code, duration and size labels of one step.
#[must_use]
pub fn step_status_summary(step: &Value) -> StepStatusSummary {
    let out = step.get("output").filter(|o| o.is_truthy());
    let field = |key: &str| get(out, key);
    let mut status_code_label = None;
    if out.is_some() {
        let protocol = string(field("protocol"));
        let suffix = |key: &str| {
            if truthy(field(key)) {
                format!(" {}", display(field(key)))
            } else {
                String::new()
            }
        };
        if protocol == Some("http") && field("status_code").is_some() {
            status_code_label = Some(Value::from(format!(
                "{}{}",
                display(field("status_code")),
                suffix("status_text")
            )));
        } else if protocol == Some("grpc") && field("status_code").is_some() {
            status_code_label = Some(Value::from(format!(
                "gRPC {}{}",
                display(field("status_code")),
                suffix("status_message")
            )));
        } else if truthy(field("status_text")) {
            status_code_label = field("status_text").cloned();
        }
    }
    let tone = match string(step.get("status")) {
        Some("passed") => "pass",
        Some("failed") => "fail",
        _ => "neutral",
    };
    let duration = coalesce(field("response_time_ms"), step.get("durationMs"));
    let duration = duration.map_or(f64::NAN, value_to_number);
    let size = field("response_size_bytes").and_then(Value::as_f64);
    StepStatusSummary {
        status_label: upper(&display(step.get("status"))),
        status_code_label,
        tone,
        duration_label: format!("{}ms", to_js_string(js_max(0.0, js_round(duration)))),
        size_label: format_bytes(size),
    }
}

/// `Object.entries(source)` as `[key, text]` rows sorted by key (`localeCompare`); array
/// values are joined with `, `. Several cookies in one `Set-Cookie` value (one per line, see
/// `HttpExecutionResponse.headers`) get a row each.
#[must_use]
pub fn header_entries(source: Option<&Value>) -> Vec<(String, String)> {
    let Some(source) = source.filter(|s| s.is_object_like()) else {
        return Vec::new();
    };
    let mut rows: Vec<(String, String)> = source
        .entries()
        .into_iter()
        .flat_map(|(key, value)| {
            let text = match value {
                Value::Array(items) => join_values(items, ", "),
                Value::Null => String::new(),
                other => other.to_display(),
            };
            if key.eq_ignore_ascii_case("set-cookie") {
                text.split('\n')
                    .map(|cookie| (key.clone(), cookie.to_owned()))
                    .collect()
            } else {
                vec![(key, text)]
            }
        })
        .collect();
    rows.sort_by(|a, b| locale_compare(&a.0, &b.0));
    rows
}

/// Response headers (or gRPC metadata) of a step output.
#[must_use]
pub fn output_header_entries(output: Option<&Value>) -> Vec<(String, String)> {
    let output = output.filter(|o| o.is_truthy());
    header_entries(coalesce(get(output, "headers"), get(output, "metadata")))
}

/// Request headers (or gRPC metadata) of a step request snapshot.
#[must_use]
pub fn request_header_entries(request: Option<&Value>) -> Vec<(String, String)> {
    let request = request.filter(|r| r.is_truthy());
    let key = if string(get(request, "protocol")) == Some("grpc") {
        "metadata"
    } else {
        "headers"
    };
    header_entries(get(request, key))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleVariableRow {
    pub row_id: String,
    pub key: String,
    pub value: Value,
    pub scope: Value,
    pub source: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synced_to_environment: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_node_label: Option<Value>,
}

/// The Variables tab: one row per entry (Start-scoped entries keep their own value) plus
/// plain variables no entry covers; environment rows first, then by key and Start label.
#[must_use]
pub fn console_variable_rows(
    variables: &Object,
    entries: &Object,
    filter: &str,
) -> Vec<ConsoleVariableRow> {
    let covered: Vec<String> = entries
        .iter()
        .map(|(entry_key, entry)| {
            non_empty_display(entry.get("key")).unwrap_or_else(|| entry_key.clone())
        })
        .collect();
    let mut row_ids: Vec<String> = entries.keys().cloned().collect();
    for key in variables.keys() {
        if !covered.contains(key) && !row_ids.contains(key) {
            row_ids.push(key.clone());
        }
    }

    let mut rows = Vec::new();
    for row_id in row_ids {
        let entry = entries.get(&row_id);
        let key = non_empty_display(get(entry, "key")).unwrap_or_else(|| row_id.clone());
        let scope = coalesce(get(entry, "scope"), None)
            .cloned()
            .unwrap_or_else(|| Value::from("local"));
        if filter != "all" && scope.as_str() != Some(filter) {
            continue;
        }
        let scoped = truthy(get(entry, "startNodeId"));
        let value = if scoped {
            coalesce(get(entry, "value"), None)
        } else {
            coalesce(variables.get(&key), get(entry, "value"))
        };
        let source = get(entry, "source").filter(|s| s.is_truthy());
        let label = get(entry, "startNodeLabel").filter(|l| scoped && l.is_truthy());
        rows.push(ConsoleVariableRow {
            row_id,
            key,
            value: value.cloned().unwrap_or_else(|| Value::from("")),
            scope,
            source: source.cloned().unwrap_or_else(|| Value::from("Workflow")),
            synced_to_environment: get(entry, "syncedToEnvironment").cloned(),
            start_node_label: label.cloned(),
        });
    }

    rows.sort_by(|a, b| {
        // Environment rows first. (The TS comparator is only consistent for the two real
        // scopes; other scope values compare as equal here so the order stays total.)
        let env = |row: &ConsoleVariableRow| row.scope.as_str() == Some("environment");
        if env(a) != env(b) {
            return if env(a) {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        locale_compare(&a.key, &b.key).then_with(|| {
            let label = |row: &ConsoleVariableRow| {
                row.start_node_label
                    .as_ref()
                    .map(Value::to_display)
                    .unwrap_or_default()
            };
            locale_compare(&label(a), &label(b))
        })
    });
    rows
}

/// `String(value || fallback)` when the value is truthy.
fn non_empty_display(value: Option<&Value>) -> Option<String> {
    value.filter(|v| v.is_truthy()).map(Value::to_display)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoOpenDecision {
    pub should_open: bool,
    pub auto_open_key: Option<String>,
    pub failed_step_id: Value,
}

/// Whether the console should open on a failing step; `last_key` keeps a manually closed
/// console closed for the same failure. `steps` are newest first.
#[must_use]
pub fn failure_auto_open(runtime: &Value, last_key: Option<&str>) -> AutoOpenDecision {
    let none = AutoOpenDecision {
        should_open: false,
        auto_open_key: None,
        failed_step_id: Value::Null,
    };
    let status = string(runtime.get("status"));
    if status == Some("idle") {
        return none;
    }
    let empty = Vec::new();
    let steps = runtime
        .get("steps")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let is_failed = |s: &&Value| string(s.get("status")) == Some("failed");
    let root_failed = steps.iter().rev().find(is_failed);
    let newest_failed = steps.iter().find(is_failed);
    let run_failed = matches!(status, Some("failed" | "error"));
    if !run_failed && root_failed.is_none() {
        return none;
    }
    let live = string(runtime.get("mode")) == Some("live");
    let target = if live {
        newest_failed.or(root_failed)
    } else {
        root_failed
    };
    let target_id = target.and_then(|t| t.get("id"));
    let first = |candidates: &[Option<&Value>]| {
        candidates
            .iter()
            .find_map(|v| coalesce(*v, None))
            .map_or_else(|| "fail".to_owned(), Value::to_display)
    };
    let key = if live {
        format!(
            "live:{}",
            first(&[target_id, runtime.get("runId"), runtime.get("startedAt")])
        )
    } else {
        format!(
            "run:{}",
            first(&[runtime.get("runId"), runtime.get("startedAt"), target_id])
        )
    };
    AutoOpenDecision {
        should_open: last_key != Some(key.as_str()),
        auto_open_key: Some(key),
        failed_step_id: coalesce(target_id, None).cloned().unwrap_or(Value::Null),
    }
}
