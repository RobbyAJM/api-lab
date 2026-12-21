//! Workflow variables: persistent variable rules and write-backs, and the catalog of every
//! variable a workflow makes available.
//!
//! A variable is `temporary` unless its `type` is `persistent`. After a run, a persistent
//! variable takes the last value a script set for it; otherwise its rule (e.g. "increment by
//! N") is applied to the value the run started with.

use std::collections::HashMap;

use serde::Serialize;

use super::{display, get, non_empty, string, trimmed, truthy};
use crate::js::json::{Object, Value};
use crate::js::number::{round_to_precision, string_to_number, to_js_string, value_to_number};
use crate::js::trim;

fn is_persistent(item: &Value) -> bool {
    string(item.get("type")) == Some("persistent")
}

fn variable_type(item: &Value) -> &'static str {
    if is_persistent(item) {
        "persistent"
    } else {
        "temporary"
    }
}

/// `Number(rule.step)` of an increment rule, when it is a usable step.
fn increment_step(rule: Option<&Value>) -> Option<Result<f64, ()>> {
    let rule = rule.filter(|r| r.is_truthy())?;
    if string(rule.get("type")) != Some("increment") {
        return None;
    }
    let step = rule.get("step").map_or(f64::NAN, value_to_number);
    Some(if step.is_finite() && step != 0.0 {
        Ok(step)
    } else {
        Err(())
    })
}

/// `+N per run` / `-N per run` for an increment rule; `None` for no usable rule.
#[must_use]
pub fn describe_rule(rule: Option<&Value>) -> Option<String> {
    let step = increment_step(rule)?.ok()?;
    Some(if step > 0.0 {
        format!("+{} per run", to_js_string(step))
    } else {
        format!("{} per run", to_js_string(step))
    })
}

/// Applies a rule to a value, or says why it can't.
pub fn apply_rule(value: &str, rule: Option<&Value>) -> Result<String, String> {
    if !truthy(rule) {
        return Err("no rule".to_owned());
    }
    match increment_step(rule) {
        None => Err("unknown rule".to_owned()),
        Some(Err(())) => Err("step is 0".to_owned()),
        Some(Ok(step)) => {
            let text = trim(value);
            let current = if text.is_empty() {
                0.0
            } else {
                string_to_number(text)
            };
            if !current.is_finite() {
                return Err(format!("\"{value}\" is not a number"));
            }
            // Avoids binary float noise such as 0.1 + 0.2 = 0.30000000000000004.
            Ok(to_js_string(round_to_precision(current + step, 15)))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentUpdate {
    pub item_id: Value,
    pub key: String,
    pub previous: String,
    pub next: String,
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_node_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PersistentComputation {
    pub updates: Vec<PersistentUpdate>,
    pub warnings: Vec<String>,
}

struct Target<'a> {
    item: &'a Value,
    key: String,
    start_node_id: Option<String>,
}

/// Persistent variables in definition order (later duplicates of a key win), with lookups
/// by key per owner (`None` = workflow level).
struct Targets<'a> {
    all: Vec<Target<'a>>,
    by_owner: HashMap<(Option<String>, String), usize>,
}

fn collect_targets(definition: &Value) -> Targets<'_> {
    fn add<'a>(targets: &mut Targets<'a>, items: Option<&'a Value>, owner: Option<String>) {
        // Later duplicates of a key win within one owner's list.
        let mut own: Vec<Target<'a>> = Vec::new();
        for item in items.and_then(Value::as_array).into_iter().flatten() {
            if item.get("enabled") == Some(&Value::Bool(false)) || !is_persistent(item) {
                continue;
            }
            let Some(key) = trimmed(item.get("key")).filter(|k| !k.is_empty()) else {
                continue;
            };
            own.retain(|t| t.key != key);
            own.push(Target {
                item,
                key: key.to_owned(),
                start_node_id: owner.clone(),
            });
        }
        // A later Start node with the same id replaces the earlier one's lookups (but both
        // keep their variables), as a `Map` keyed by node id does.
        targets.by_owner.retain(|(o, _), _| *o != owner);
        for target in own {
            targets
                .by_owner
                .insert((owner.clone(), target.key.clone()), targets.all.len());
            targets.all.push(target);
        }
    }
    let mut targets = Targets {
        all: Vec::new(),
        by_owner: HashMap::new(),
    };
    add(&mut targets, definition.get("variables"), None);
    for node in definition
        .get("nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if string(node.get("type")) == Some("start") {
            add(
                &mut targets,
                get(node.get("data"), "variables"),
                Some(display(node.get("id"))),
            );
        }
    }
    targets
}

/// Computes the write-back of persistent variables after a run. `definition` is the one the
/// run started with; `script_sets` are `pm.workflow.variables.set` calls in order.
#[must_use]
pub fn compute_persistent_updates(
    definition: &Value,
    script_sets: &[Value],
) -> PersistentComputation {
    let targets = collect_targets(definition);
    let mut script_values: HashMap<usize, String> = HashMap::new();
    for set in script_sets {
        let Some(key) = trimmed(set.get("key")).filter(|k| !k.is_empty()) else {
            continue;
        };
        let own = non_empty(set.get("startNodeId")).and_then(|start| {
            targets
                .by_owner
                .get(&(Some(start.to_owned()), key.to_owned()))
        });
        let target = own.or_else(|| targets.by_owner.get(&(None, key.to_owned())));
        if let Some(&index) = target {
            let value = super::coalesce(set.get("value"), None)
                .map(Value::to_display)
                .unwrap_or_default();
            script_values.insert(index, value);
        }
    }

    let mut updates = Vec::new();
    let mut warnings = Vec::new();
    for (index, target) in targets.all.iter().enumerate() {
        let previous = string(target.item.get("value"))
            .unwrap_or_default()
            .to_owned();
        let update = |next: String, reason| PersistentUpdate {
            item_id: target.item.get("id").cloned().unwrap_or(Value::Null),
            key: target.key.clone(),
            previous: previous.clone(),
            next,
            reason,
            start_node_id: target.start_node_id.clone(),
        };
        if let Some(next) = script_values.get(&index) {
            if *next != previous {
                updates.push(update(next.clone(), "script"));
            }
            continue;
        }
        if !truthy(target.item.get("rule")) {
            continue;
        }
        match apply_rule(&previous, target.item.get("rule")) {
            Ok(next) if next != previous => updates.push(update(next, "rule")),
            Ok(_) => {}
            Err(reason) if reason != "step is 0" => {
                warnings.push(format!("Rule for \"{}\" skipped: {reason}", target.key));
            }
            Err(_) => {}
        }
    }
    PersistentComputation { updates, warnings }
}

/// One line per update for the run console.
#[must_use]
pub fn format_persistent_update(key: &str, previous: &str, next: &str, reason: &str) -> String {
    let how = if reason == "script" {
        "set by script"
    } else {
        "rule"
    };
    let previous = if previous.is_empty() {
        "<empty>"
    } else {
        previous
    };
    format!("{key}: {previous} → {next} ({how})")
}

// --- catalog ---

/// Where a catalog entry's definition item lives: the workflow's `variables` (`node_index`
/// `None`) or those of the Start node at `node_index` in `nodes`, at `index`. The wrapper
/// hands back the caller's own item.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_index: Option<usize>,
    pub index: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub id: String,
    pub key: String,
    pub origin: &'static str,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    pub pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub defined_value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_node_id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_node_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_detail: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_ref: Option<ItemRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogGroup {
    pub id: String,
    pub origin: &'static str,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<Value>,
    pub entries: Vec<CatalogEntry>,
}

const EXTRACTING_NODE_TYPES: [&str; 5] = [
    "http_request",
    "grpc_unary",
    "grpc_stream",
    "fix_session",
    "transform",
];
const FINISHED_STATUSES: [&str; 4] = ["passed", "failed", "listening", "stopped"];

/// `Filled when <label> runs`.
#[must_use]
pub fn pending_note(label: &str) -> String {
    format!("Filled when {label} runs")
}

fn node_label(node: &Value) -> String {
    trimmed(get(node.get("data"), "label"))
        .filter(|l| !l.is_empty())
        .map_or_else(|| display(node.get("type")), str::to_owned)
}

fn own(map: Option<&Value>, key: &str) -> Option<Value> {
    map.and_then(Value::as_object)
        .and_then(|m| m.get(key))
        .cloned()
}

fn defined_entries(
    items: Option<&Value>,
    origin: &'static str,
    group_id: &str,
    last_run: impl Fn(&str) -> Option<Value>,
    source: Option<(&Value, &str, usize)>,
) -> Vec<CatalogEntry> {
    let mut out = Vec::new();
    for (index, item) in items
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if item.get("enabled") == Some(&Value::Bool(false)) {
            continue;
        }
        let Some(key) = trimmed(item.get("key")).filter(|k| !k.is_empty()) else {
            continue;
        };
        let kind = variable_type(item);
        let defined = super::coalesce(item.get("value"), None)
            .cloned()
            .unwrap_or_else(|| Value::from(""));
        let run_value = last_run(key);
        // Persistent values are written back after a run, so the definition is current.
        let value = match &run_value {
            Some(v) if kind == "temporary" => v.clone(),
            _ => defined.clone(),
        };
        out.push(CatalogEntry {
            id: format!("{group_id}:{}", display(item.get("id"))),
            key: key.to_owned(),
            origin,
            kind,
            last_run_value: run_value.filter(|v| *v != value),
            value: Some(value),
            pending: false,
            note: None,
            defined_value: Some(defined),
            source_node_id: source.map(|(id, _, _)| id.clone()),
            source_node_label: source.map(|(_, label, _)| label.to_owned()),
            source_path: None,
            source_detail: None,
            item_ref: Some(ItemRef {
                node_index: source.map(|(_, _, i)| i),
                index,
            }),
            rule: Some(if kind == "persistent" {
                super::coalesce(item.get("rule"), None)
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            }),
        });
    }
    out
}

/// Every variable a workflow makes available, grouped by origin, with its current value
/// (the last run's when known). `runtime`: `{variables, variableEntries, nodeStates}`.
#[must_use]
pub fn build_catalog(definition: &Value, runtime: Option<&Value>) -> Vec<CatalogGroup> {
    let empty = Object::new();
    let run_vars = get(runtime, "variables")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let run_entries = get(runtime, "variableEntries")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let nodes: &[Value] = definition
        .get("nodes")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let mut groups = Vec::new();

    groups.push(CatalogGroup {
        id: "workflow".to_owned(),
        origin: "workflow",
        label: "Workflow".to_owned(),
        node_id: None,
        entries: defined_entries(
            definition.get("variables"),
            "workflow",
            "workflow",
            |k| run_vars.get(k).cloned(),
            None,
        ),
    });

    for (node_index, node) in nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| string(n.get("type")) == Some("start"))
    {
        let label = node_label(node);
        let id = node.get("id").cloned().unwrap_or(Value::Null);
        let id_text = display(node.get("id"));
        let group_id = format!("start:{id_text}");
        let entries = defined_entries(
            get(node.get("data"), "variables"),
            "start",
            &group_id,
            |k| own(run_entries.get(&format!("{id_text}::{k}")), "value"),
            Some((&id, &label, node_index)),
        );
        groups.push(CatalogGroup {
            id: group_id,
            origin: "start",
            label,
            node_id: Some(id),
            entries,
        });
    }

    for node in nodes {
        let node_type = string(node.get("type")).unwrap_or_default();
        if !EXTRACTING_NODE_TYPES.contains(&node_type) {
            continue;
        }
        let data = node.get("data");
        if node_type == "transform" {
            let mode = non_empty(get(data, "transform_mode")).unwrap_or("map");
            if mode == "delay" || mode == "script" {
                continue;
            }
        }
        let extractors: Vec<&Value> = get(data, "extractors")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|r| {
                r.get("enabled") != Some(&Value::Bool(false))
                    && trimmed(r.get("variable")).is_some_and(|v| !v.is_empty())
            })
            .collect();
        if extractors.is_empty() {
            continue;
        }
        let label = node_label(node);
        let id_text = display(node.get("id"));
        let ran = string(get(get(get(runtime, "nodeStates"), &id_text), "status"))
            .is_some_and(|s| FINISHED_STATUSES.contains(&s));
        let raw_label = display(get(data, "label"));
        let sources = [
            format!("Extract · {raw_label}"),
            format!("Transform · {raw_label}"),
        ];
        let mut entries = Vec::new();
        for rule in extractors {
            let key = trimmed(rule.get("variable")).unwrap_or_default();
            let mut run_value: Option<Value> = None;
            for entry in run_entries.values() {
                let source = entry.get("source");
                if string(entry.get("key")) == Some(key)
                    && truthy(source)
                    && string(source).is_some_and(|s| sources.iter().any(|x| x == s))
                {
                    run_value = entry.get("value").cloned();
                }
            }
            if run_value.is_none() && ran {
                run_value = run_vars.get(key).cloned();
            }
            let note = match (&run_value, ran) {
                (Some(_), _) => None,
                (None, true) => Some(format!("Not found in the last {label} run")),
                (None, false) => Some(pending_note(&label)),
            };
            entries.push(CatalogEntry {
                id: format!("extract:{id_text}:{}", display(rule.get("id"))),
                key: key.to_owned(),
                origin: "extracted",
                kind: "temporary",
                pending: run_value.is_none(),
                value: Some(
                    super::coalesce(run_value.as_ref(), None)
                        .cloned()
                        .unwrap_or_else(|| Value::from("")),
                ),
                note,
                defined_value: None,
                last_run_value: None,
                source_node_id: node.get("id").cloned(),
                source_node_label: Some(label.clone()),
                source_path: trimmed(rule.get("source"))
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                source_detail: None,
                item_ref: None,
                rule: None,
            });
        }
        groups.push(CatalogGroup {
            id: format!("extract:{id_text}"),
            origin: "extracted",
            label,
            node_id: node.get("id").cloned(),
            entries,
        });
    }

    let known: Vec<String> = groups
        .iter()
        .flat_map(|g| g.entries.iter().map(|e| e.key.clone()))
        .collect();
    let mut seen: Vec<String> = Vec::new();
    let mut script_entries = Vec::new();
    for (entry_key, entry) in run_entries.iter() {
        let key = display(entry.get("key"));
        if string(entry.get("scope")) != Some("local")
            || known.contains(&key)
            || seen.contains(&key)
        {
            continue;
        }
        seen.push(key.clone());
        let source_label = string(entry.get("source"))
            .map(|s| s.split(" · ").skip(1).collect::<Vec<_>>().join(" · "))
            .filter(|s| !s.is_empty());
        let value = super::coalesce(run_vars.get(&key), entry.get("value")).cloned();
        script_entries.push(CatalogEntry {
            id: format!("script:{entry_key}"),
            key,
            origin: "script",
            kind: "temporary",
            value,
            pending: false,
            note: None,
            defined_value: None,
            last_run_value: None,
            source_node_id: None,
            source_node_label: source_label,
            source_path: None,
            source_detail: entry.get("source").cloned(),
            item_ref: None,
            rule: None,
        });
    }
    if !script_entries.is_empty() {
        groups.push(CatalogGroup {
            id: "script".to_owned(),
            origin: "script",
            label: "Set by scripts (last run)".to_owned(),
            node_id: None,
            entries: script_entries,
        });
    }

    groups.retain(|g| !g.entries.is_empty() || g.origin == "workflow" || g.origin == "start");
    groups
}
