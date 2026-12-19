//! The global script chain: collection, folder and request scripts for one phase, resolved
//! into run order. Every script in the chain runs: higher `priority` first, and equal
//! priority runs collection → outer folder → inner folder → request.
//!
//! Also the stored forms these scripts live in: `settings.scripts` on collections and folders,
//! the request's own `*_script` keys and `script_priorities` in an endpoint config, and the
//! settings dialogs' editable form.

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::js::json::{Object, Value};
use crate::js::number::{string_to_number, to_js_string, value_to_number};
use crate::js::trim;

/// A script phase, in run order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    PreRequest,
    BeforeResponse,
    PostResponse,
}

pub const PHASES: [Phase; 3] = [
    Phase::PreRequest,
    Phase::BeforeResponse,
    Phase::PostResponse,
];

impl Phase {
    #[must_use]
    pub fn from_key(key: &str) -> Option<Phase> {
        PHASES.into_iter().find(|p| p.key() == key)
    }

    #[must_use]
    pub const fn key(self) -> &'static str {
        match self {
            Phase::PreRequest => "pre_request",
            Phase::BeforeResponse => "before_response",
            Phase::PostResponse => "post_response",
        }
    }

    /// Endpoint config key holding the request's own script for this phase.
    #[must_use]
    pub const fn config_key(self) -> &'static str {
        match self {
            Phase::PreRequest => "pre_request_script",
            Phase::BeforeResponse => "before_response_script",
            Phase::PostResponse => "post_response_script",
        }
    }
}

/// Source id of the request's own script in a chain entry.
pub const REQUEST_SOURCE_ID: &str = "request";

/// Where a chain entry comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceType {
    Collection,
    Folder,
    Request,
}

impl SourceType {
    const fn key(self) -> &'static str {
        match self {
            SourceType::Collection => "collection",
            SourceType::Folder => "folder",
            SourceType::Request => "request",
        }
    }
}

/// One script of a chain.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// `<sourceType>:<sourceId>:<phase>`, stable across runs (a workflow node disables a script by it).
    pub id: String,
    pub source_type: SourceType,
    pub source_id: String,
    pub source_name: String,
    pub code: String,
    pub priority: f64,
    /// Hierarchy depth: collection 0, root folder 1, …, the request last.
    pub depth: usize,
}

/// `<sourceType>:<sourceId>:<phase>`.
#[must_use]
pub fn entry_id(source_type: SourceType, source_id: &str, phase: Phase) -> String {
    format!("{}:{source_id}:{}", source_type.key(), phase.key())
}

/// `Number.isInteger(n) ? n || 0 : 0`.
fn integer_or_zero(n: f64) -> f64 {
    if n.is_finite() && n.fract() == 0.0 && n != 0.0 {
        n
    } else {
        0.0
    }
}

/// A priority as an integer (negatives run after the default 0). Non-integers, empty
/// input and anything non-numeric are 0.
#[must_use]
pub fn normalize_priority(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(n)) => integer_or_zero(*n),
        Some(Value::String(s)) if !trim(s).is_empty() => integer_or_zero(string_to_number(trim(s))),
        _ => 0.0,
    }
}

/// `value?.[key]` for a value read from JSON: strings and numbers have no such properties.
fn prop<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|v| v.member(key))
}

/// A script stored in collection or folder settings.
#[derive(Debug, Clone, PartialEq)]
pub struct Script {
    pub code: String,
    pub priority: f64,
}

/// The script for `phase` in collection / folder settings, if it has code.
#[must_use]
pub fn script_setting(settings: Option<&Value>, phase: Phase) -> Option<Script> {
    let raw = prop(prop(settings, "scripts"), phase.key())
        .filter(|v| v.is_truthy() && v.is_object_like())?;
    let code = raw
        .member("code")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if trim(code).is_empty() {
        return None;
    }
    Some(Script {
        code: code.to_owned(),
        priority: normalize_priority(raw.member("priority")),
    })
}

fn text_or(value: Option<&Value>, fallback: &str) -> String {
    value
        .filter(|v| v.is_truthy())
        .map_or_else(|| fallback.to_owned(), Value::to_display)
}

fn id_of(value: Option<&Value>) -> String {
    value
        .map(Value::to_display)
        .unwrap_or_else(|| "undefined".to_owned())
}

/// Indices of the folders from the root down to `folder_id`. Stops at a missing parent or a
/// cycle; with duplicate ids the last folder wins.
#[must_use]
pub fn folder_ancestry(folders: &[Value], folder_id: Option<&str>) -> Vec<usize> {
    let Some(folder_id) = folder_id.filter(|id| !id.is_empty()) else {
        return Vec::new();
    };
    let by_id: HashMap<String, usize> = folders
        .iter()
        .enumerate()
        .map(|(i, f)| (id_of(f.member("id")), i))
        .collect();
    let mut visited = HashSet::new();
    let mut chain = Vec::new();
    let mut current = by_id.get(folder_id).copied();
    while let Some(index) = current {
        let id = id_of(folders[index].member("id"));
        if !visited.insert(id) {
            break;
        }
        chain.push(index);
        current = folders[index]
            .member("parent_folder_id")
            .filter(|p| p.is_truthy())
            .and_then(|p| by_id.get(&p.to_display()).copied());
    }
    chain.reverse();
    chain
}

/// Every script that runs for `phase` on a request in `folder_id`, in run order. Scripts
/// with no code are skipped.
#[must_use]
pub fn resolve(
    collection: Option<&Value>,
    folders: &[Value],
    folder_id: Option<&str>,
    request_script: Option<&Value>,
    phase: Phase,
) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut push =
        |source_type, source_id: String, source_name: String, code: &str, priority: f64, depth| {
            entries.push(Entry {
                id: entry_id(source_type, &source_id, phase),
                source_type,
                source_id,
                source_name,
                code: code.to_owned(),
                priority,
                depth,
            });
        };

    let collection = collection.filter(|c| c.is_truthy());
    if let Some(script) = collection.and_then(|c| script_setting(c.member("settings"), phase)) {
        let c = collection.unwrap_or(&Value::Null);
        push(
            SourceType::Collection,
            id_of(c.member("id")),
            text_or(c.member("name"), "Collection"),
            &script.code,
            script.priority,
            0,
        );
    }

    let ancestry = folder_ancestry(folders, folder_id);
    for (depth, &index) in ancestry.iter().enumerate() {
        let folder = &folders[index];
        if let Some(script) = script_setting(folder.member("settings"), phase) {
            push(
                SourceType::Folder,
                id_of(folder.member("id")),
                text_or(folder.member("name"), "Folder"),
                &script.code,
                script.priority,
                depth + 1,
            );
        }
    }

    let request = request_script.filter(|r| r.is_truthy());
    if let Some(code) = prop(request, "code")
        .and_then(Value::as_str)
        .filter(|c| !trim(c).is_empty())
    {
        let priority = normalize_priority(prop(request, "priority"));
        push(
            SourceType::Request,
            REQUEST_SOURCE_ID.to_owned(),
            "Request".to_owned(),
            code,
            priority,
            ancestry.len() + 1,
        );
    }

    // Stable: entries are already in depth order.
    entries.sort_by(|a, b| {
        b.priority
            .total_cmp(&a.priority)
            .then(a.depth.cmp(&b.depth))
    });
    entries
}

/// Chains for every phase, with the entries a workflow node switched off removed.
#[must_use]
pub fn resolve_all(
    collection: Option<&Value>,
    folders: &[Value],
    folder_id: Option<&str>,
    request_scripts: Option<&Value>,
    disabled_ids: &[String],
) -> Vec<(Phase, Vec<Entry>)> {
    let disabled: HashSet<&str> = disabled_ids.iter().map(String::as_str).collect();
    PHASES
        .iter()
        .map(|&phase| {
            let mut chain = resolve(
                collection,
                folders,
                folder_id,
                prop(request_scripts, phase.key()),
                phase,
            );
            chain.retain(|entry| !disabled.contains(entry.id.as_str()));
            (phase, chain)
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Request-level helpers (endpoint config)
// ---------------------------------------------------------------------------

/// `script_priorities` of an endpoint config, keeping integers only (negatives included).
#[must_use]
pub fn priorities(config: Option<&Value>) -> Vec<(Phase, f64)> {
    let Some(raw) =
        prop(config, "script_priorities").filter(|v| v.is_truthy() && v.is_object_like())
    else {
        return Vec::new();
    };
    PHASES
        .iter()
        .filter_map(|&phase| {
            let v = raw.member(phase.key())?;
            if v.is_null() || matches!(v, Value::String(s) if s.is_empty()) {
                return None;
            }
            let n = value_to_number(v);
            (n.is_finite() && n.fract() == 0.0).then_some((phase, if n == 0.0 { 0.0 } else { n }))
        })
        .collect()
}

fn priorities_object(list: &[(Phase, f64)]) -> Object {
    let mut out = Object::new();
    for &(phase, n) in list {
        out.insert(phase.key(), Value::Number(n));
    }
    out
}

/// `{ ...config }` for a config read from JSON.
fn object_copy(config: Option<&Value>) -> Object {
    match config {
        Some(Value::Object(o)) => o.clone(),
        Some(v @ Value::Array(_)) => v
            .entries()
            .into_iter()
            .map(|(k, v)| (k, v.clone()))
            .collect(),
        _ => Object::new(),
    }
}

/// Priority of the request's own script for `phase` (default 0).
#[must_use]
pub fn request_priority(config: Option<&Value>, phase: Phase) -> f64 {
    priorities(config)
        .into_iter()
        .find(|(p, _)| *p == phase)
        .map_or(0.0, |(_, n)| n)
}

/// The config's `script_priorities` with `phase` set: 0 or an invalid priority removes the
/// phase, and `None` means the key goes (nothing is left).
#[must_use]
pub fn with_request_priority(
    config: Option<&Value>,
    phase: Phase,
    priority: Option<&Value>,
) -> Option<Object> {
    let mut list = priorities_object(&priorities(config));
    let n = normalize_priority(priority);
    if n == 0.0 {
        list.remove(phase.key());
    } else {
        list.insert(phase.key(), Value::Number(n));
    }
    (!list.is_empty()).then_some(list)
}

/// `script_priorities` rebuilt from `priorities`: zeros dropped, `None` when nothing is left.
#[must_use]
pub fn with_priorities(priorities: Option<&Value>) -> Option<Object> {
    let mut current: Option<Object> = None;
    for phase in PHASES {
        if let Some(value) = prop(priorities, phase.key()) {
            let mut config = Object::new();
            if let Some(list) = current.take() {
                config.insert("script_priorities", Value::Object(list));
            }
            current = with_request_priority(Some(&Value::Object(config)), phase, Some(value));
        }
    }
    current
}

/// The request's own script for `phase` (the legacy `post_request_script` too).
#[must_use]
pub fn request_script(config: Option<&Value>, phase: Phase) -> Option<Script> {
    let usable = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .filter(|c| !trim(c).is_empty())
            .map(str::to_owned)
    };
    let mut code = usable(prop(config, phase.config_key()));
    if phase == Phase::PostResponse && code.is_none() {
        code = usable(prop(config, "post_request_script"));
    }
    Some(Script {
        code: code?,
        priority: request_priority(config, phase),
    })
}

// ---------------------------------------------------------------------------
// Settings form (collection / folder settings dialogs)
// ---------------------------------------------------------------------------

/// The editable form of one phase: priority is the raw input text, so a half-typed `-` survives.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct FormEntry {
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub priority: Value,
}

/// The settings dialog's script form, one entry per phase.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Form {
    #[serde(default)]
    pub pre_request: Option<FormEntry>,
    #[serde(default)]
    pub before_response: Option<FormEntry>,
    #[serde(default)]
    pub post_response: Option<FormEntry>,
}

impl Form {
    #[must_use]
    pub fn entry(&self, phase: Phase) -> Option<&FormEntry> {
        match phase {
            Phase::PreRequest => self.pre_request.as_ref(),
            Phase::BeforeResponse => self.before_response.as_ref(),
            Phase::PostResponse => self.post_response.as_ref(),
        }
    }
}

/// The form from stored settings: missing phases are empty with priority "0".
#[must_use]
pub fn form_from_settings(settings: Option<&Value>) -> Form {
    let scripts = prop(settings, "scripts");
    let entry = |phase: Phase| {
        let raw = prop(scripts, phase.key());
        Some(FormEntry {
            code: prop(raw, "code")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            priority: Value::String(to_js_string(normalize_priority(prop(raw, "priority")))),
        })
    };
    Form {
        pre_request: entry(Phase::PreRequest),
        before_response: entry(Phase::BeforeResponse),
        post_response: entry(Phase::PostResponse),
    }
}

/// The stored `scripts` value: phases without code are dropped, `None` when none is left.
#[must_use]
pub fn build_settings(form: &Form) -> Option<Object> {
    let mut out = Object::new();
    for phase in PHASES {
        let Some(entry) = form.entry(phase).filter(|e| !trim(&e.code).is_empty()) else {
            continue;
        };
        let mut script = Object::new();
        script.insert("code", Value::String(entry.code.clone()));
        script.insert(
            "priority",
            Value::Number(normalize_priority(Some(&entry.priority))),
        );
        out.insert(phase.key(), Value::Object(script));
    }
    (!out.is_empty()).then_some(out)
}

/// Settings with `scripts` replaced from the form, every other key kept.
#[must_use]
pub fn with_settings(existing: Option<&Value>, form: &Form) -> Object {
    let mut next = object_copy(existing);
    match build_settings(form) {
        Some(scripts) => next.insert("scripts", Value::Object(scripts)),
        None => {
            next.remove("scripts");
        }
    }
    next
}

/// Phases with code, for the tab badge.
#[must_use]
pub fn count_configured(form: &Form) -> usize {
    PHASES
        .iter()
        .filter(|&&p| form.entry(p).is_some_and(|e| !trim(&e.code).is_empty()))
        .count()
}

/// Which settings dialog a chain preview is for.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Level {
    Collection,
    Folder {
        #[serde(rename = "folderId")]
        folder_id: String,
    },
}

/// Run order for one phase as a settings dialog shows it, with that level's unsaved form
/// applied. The request is left out: its scripts vary per request.
#[must_use]
pub fn preview(
    collection: Option<&Value>,
    folders: &[Value],
    level: &Level,
    draft: &Form,
    phase: Phase,
) -> Vec<Entry> {
    match level {
        Level::Collection => {
            let mut base = match collection.filter(|c| c.is_truthy()) {
                Some(c) => object_copy(Some(c)),
                None => {
                    let mut base = Object::new();
                    base.insert("id", Value::String(String::new()));
                    base.insert("name", Value::String("Collection".to_owned()));
                    base
                }
            };
            let settings = with_settings(base.get("settings"), draft);
            base.insert("settings", Value::Object(settings));
            // Only the collection's own script applies to every request.
            resolve(Some(&Value::Object(base)), &[], None, None, phase)
        }
        Level::Folder { folder_id } => {
            let draft_folders: Vec<Value> = folders
                .iter()
                .map(|folder| {
                    if folder.member("id").and_then(Value::as_str) != Some(folder_id.as_str()) {
                        return folder.clone();
                    }
                    let mut next = object_copy(Some(folder));
                    let settings = with_settings(folder.member("settings"), draft);
                    next.insert("settings", Value::Object(settings));
                    Value::Object(next)
                })
                .collect();
            resolve(collection, &draft_folders, Some(folder_id), None, phase)
        }
    }
}

/// The text a priority input shows: the draft while it still means the stored value (so `-`
/// or `-1` survive mid-typing), else the stored value.
#[must_use]
pub fn priority_input_text(draft: Option<&str>, stored: Option<f64>) -> String {
    let value = stored.unwrap_or(0.0);
    if let Some(draft) = draft {
        if normalize_priority(Some(&Value::String(draft.to_owned()))) == value {
            return draft.to_owned();
        }
    }
    to_js_string(value)
}
