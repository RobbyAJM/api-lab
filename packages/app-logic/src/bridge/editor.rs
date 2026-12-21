//! The editor surface: spec-aware JSON completion, script completion and the Script
//! Dictionary. Offsets are UTF-16 code units, as the editors count them.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use serde::Deserialize;

use super::{input, respond};
use crate::editor::dictionary::{self, EntryView, SectionView, SCRIPT_DICTIONARY};
use crate::editor::script::{self, Entry};
use crate::editor::spec::{self, JsonContext};
use crate::js::json::Value;

fn usize_of(n: u32) -> usize {
    usize::try_from(n).unwrap_or(usize::MAX)
}

/// The caret context in a JSON body, or `null`.
#[must_use]
pub fn spec_json_context(text: &str, cursor: u32) -> String {
    respond(spec::analyze_json_context(text, usize_of(cursor)))
}

thread_local! {
    /// Spec models by handle: a model is parsed once and reused on every keystroke.
    static MODELS: RefCell<(u32, HashMap<u32, Rc<Value>>)> = RefCell::new((0, HashMap::new()));
}

/// Parses a spec model and keeps it; returns its handle.
#[must_use]
pub fn spec_register_model(model_json: &str) -> String {
    respond(input::<Value>(model_json, "spec model").map(|model| {
        MODELS.with(|models| {
            let (next, map) = &mut *models.borrow_mut();
            *next = next.wrapping_add(1);
            map.insert(*next, Rc::new(model));
            *next
        })
    }))
}

/// Forgets a registered model. Unknown handles are ignored.
pub fn spec_release_model(handle: u32) {
    MODELS.with(|models| models.borrow_mut().1.remove(&handle));
}

fn with_model<T>(handle: u32, f: impl FnOnce(&Value) -> T) -> Result<T, String> {
    let model = MODELS.with(|models| models.borrow().1.get(&handle).cloned());
    model
        .map(|m| f(&m))
        .ok_or_else(|| format!("Unknown spec model handle {handle}"))
}

/// Suggestions for a registered model at a caret context.
#[must_use]
pub fn spec_json_completions(model: u32, context_json: &str) -> String {
    respond(
        input::<JsonContext>(context_json, "completion context")
            .and_then(|ctx| with_model(model, |m| spec::json_completions(m, &ctx))),
    )
}

/// `existing_json`: field names already used.
#[must_use]
pub fn spec_flat_field_names(model: u32, query: &str, existing_json: &str) -> String {
    respond(
        input::<Vec<String>>(existing_json, "existing names").and_then(|existing| {
            with_model(model, |m| spec::flat_field_names(m, query, &existing))
        }),
    )
}

#[must_use]
pub fn spec_flat_enum_values(model: u32, field: &str) -> String {
    respond(with_model(model, |m| spec::flat_enum_values(m, field)))
}

/// `labels_json`: the labels of the items to filter; returns the kept indices, ranked.
#[must_use]
pub fn spec_filter_labels(labels_json: &str, query: &str, limit: u32) -> String {
    respond(
        input::<Vec<String>>(labels_json, "labels")
            .map(|labels| spec::filter_labels(&labels, query, usize_of(limit))),
    )
}

#[must_use]
pub fn spec_apply_json_completion(text: &str, context_json: &str, label: &str) -> String {
    respond(
        input::<JsonContext>(context_json, "completion context")
            .map(|ctx| spec::apply_json_completion(text, &ctx, label)),
    )
}

/// `[line, column]` of an offset.
#[must_use]
pub fn spec_caret_line_column(text: &str, offset: u32, tab_size: u32) -> String {
    let (line, column) = spec::caret_line_column(text, usize_of(offset), usize_of(tab_size));
    format!("[{line},{column}]")
}

/// The gRPC model from `{requestFields?, schemas?, samplePayload?, enums?}`, or `null`.
#[must_use]
pub fn spec_grpc_model(input_json: &str) -> String {
    respond(input::<Value>(input_json, "gRPC spec input").map(|i| spec::grpc_model(&i)))
}

#[derive(Deserialize)]
struct SampleInput {
    payload: Value,
    #[serde(default)]
    enums: Option<Value>,
    #[serde(default)]
    style: Option<String>,
}

/// `{payload, enums?, style?}` → a model derived from the sample.
#[must_use]
pub fn spec_model_from_sample(json: &str) -> String {
    respond(input::<SampleInput>(json, "sample input").map(|i| {
        spec::model_from_sample(
            &i.payload,
            i.enums.as_ref(),
            i.style.as_deref().unwrap_or("proto"),
        )
    }))
}

/// The built-in script API catalog.
#[must_use]
pub fn script_catalog() -> String {
    respond(Ok::<_, String>(script::builtin_catalog()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScriptOptions {
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    variable_names: Vec<String>,
    /// Replaces the built-in catalog when present.
    #[serde(default)]
    catalog: Option<Vec<Entry>>,
}

/// `options_json`: `{context?, variableNames?, catalog?}`. The result or `null`.
#[must_use]
pub fn script_completions(text: &str, cursor: u32, options_json: &str) -> String {
    respond(
        input::<ScriptOptions>(options_json, "script completion options").map(|o| {
            let catalog = o
                .catalog
                .as_deref()
                .unwrap_or_else(|| script::builtin_catalog());
            let context = o.context.as_deref().unwrap_or("any");
            script::completions(text, usize_of(cursor), context, &o.variable_names, catalog)
        }),
    )
}

/// Text and caret after accepting a suggestion. `signature`: the item's, or `()` when none.
#[must_use]
pub fn script_apply_completion(
    text: &str,
    start: u32,
    end: u32,
    label: &str,
    is_method: bool,
    signature: &str,
) -> String {
    respond(Ok::<_, String>(script::apply_completion(
        text,
        usize_of(start),
        usize_of(end),
        label,
        is_method,
        Some(signature),
    )))
}

/// The built-in Script Dictionary sections.
#[must_use]
pub fn script_dictionary() -> String {
    respond(Ok::<_, String>(SCRIPT_DICTIONARY))
}

/// Kept sections as `{section, entries: [index...] | null}` (`null` = notes-only, kept whole).
#[must_use]
pub fn script_dictionary_filter(query: &str, protocol: &str) -> String {
    let protocol = (!protocol.is_empty()).then_some(protocol);
    respond(Ok::<_, String>(dictionary::filter(
        SCRIPT_DICTIONARY,
        query,
        protocol,
    )))
}

#[must_use]
pub fn script_dictionary_entry_markdown(entry_json: &str, heading_level: u32) -> String {
    respond(
        input::<EntryView>(entry_json, "dictionary entry")
            .map(|e| dictionary::entry_markdown(&e, usize_of(heading_level))),
    )
}

#[must_use]
pub fn script_dictionary_section_markdown(section_json: &str, heading_level: u32) -> String {
    respond(
        input::<SectionView>(section_json, "dictionary section")
            .map(|s| dictionary::section_markdown(&s, usize_of(heading_level))),
    )
}

/// The built-in dictionary as one Markdown document.
#[must_use]
pub fn script_dictionary_markdown() -> String {
    dictionary::dictionary_markdown(&dictionary::builtin_views())
}

#[must_use]
pub fn script_dictionary_entry_label(signature: &str, recipe: bool) -> String {
    dictionary::entry_label(signature, recipe)
}

/// `phases_json` / `protocols_json`: string arrays.
#[must_use]
pub fn script_dictionary_scope(phases_json: &str, protocols_json: &str) -> String {
    respond((|| {
        let phases = input::<Vec<String>>(phases_json, "phases")?;
        let protocols = input::<Vec<String>>(protocols_json, "protocols")?;
        Ok(dictionary::format_scope(&phases, &protocols))
    })())
}
