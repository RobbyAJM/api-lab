//! The FIX surface. A dictionary is registered once and then named by its handle; `-1`
//! stands for "no dictionary" where one is optional.

use std::borrow::Cow;
use std::collections::HashSet;
use std::rc::Rc;

use serde::Deserialize;

use super::{input, respond};
use crate::fix::builder::{self, Draft, GroupEntry, SchemaField, SchemaGroup, Scope, Tag};
use crate::fix::dictionary::{self, FieldDefinition, FixDictionary};
use crate::fix::highlight::{self, DelimiterKind, TokenKind};
use crate::fix::parsed::{self, Rect, SummaryField};
use crate::fix::session::{self, TranscriptMessage};
use crate::fix::text;
use crate::js::json::Value;
use crate::js::number::value_to_number;

fn optional_dictionary(handle: i32) -> Option<Rc<FixDictionary>> {
    dictionary::lookup(handle)
}

fn required_dictionary(handle: i32) -> Result<Rc<FixDictionary>, String> {
    dictionary::lookup(handle).ok_or_else(|| format!("Unknown FIX dictionary handle {handle}."))
}

/// A field definition argument: empty for none, a tag for the dictionary's own
/// definition, or a definition as JSON.
fn definition<'a>(
    dictionary: Option<&'a FixDictionary>,
    reference: &str,
) -> Result<Option<Cow<'a, FieldDefinition>>, String> {
    if reference.is_empty() {
        return Ok(None);
    }
    if text::is_digits(reference) {
        let tag = reference
            .parse::<u32>()
            .map_err(|e| format!("Invalid field reference: {e}"))?;
        return Ok(dictionary
            .and_then(|d| d.field_by_tag(tag))
            .map(Cow::Borrowed));
    }
    input::<FieldDefinition>(reference, "field definition").map(|d| Some(Cow::Owned(d)))
}

/// Registers a dictionary document and returns its handle.
#[must_use]
pub fn fix_register_dictionary(json: &str) -> String {
    respond(FixDictionary::from_json(json).map(dictionary::register))
}

// --- session ---

#[must_use]
pub fn fix_default_config() -> String {
    respond(Ok(session::default_endpoint_config()))
}

#[must_use]
pub fn fix_normalize_config(raw_json: &str) -> String {
    respond(
        super::single(raw_json, "FIX endpoint config")
            .map(|raw| session::normalize_endpoint_config(&raw)),
    )
}

#[must_use]
pub fn fix_format_raw(raw: &str, delimiter: &str) -> String {
    session::format_raw(raw, delimiter)
}

#[must_use]
pub fn fix_parse_draft_fields(raw: &str, mask_sensitive: bool) -> String {
    respond(session::parse_draft_fields(raw, mask_sensitive))
}

/// The validation error, or an empty string when the draft can be sent.
#[must_use]
pub fn fix_validate_draft(raw: &str) -> String {
    session::validate_draft(raw).unwrap_or_default()
}

#[must_use]
pub fn fix_status_meta(status: &str) -> String {
    respond(Ok(session::status_meta(Some(status))))
}

#[must_use]
pub fn fix_is_session_active(status: &str) -> bool {
    session::is_session_active(Some(status))
}

#[must_use]
pub fn fix_message_type_label(message_type: &str) -> String {
    session::message_type_label(message_type)
}

#[must_use]
pub fn fix_format_message_name(name: &str) -> String {
    text::format_message_name(name)
}

#[must_use]
pub fn fix_message_summary(message_json: &str) -> String {
    match input::<TranscriptMessage>(message_json, "FIX message") {
        Ok(message) => session::message_summary(&message),
        Err(_) => String::new(),
    }
}

#[must_use]
pub fn fix_begin_string_label(begin_string: &str) -> String {
    session::begin_string_label(begin_string)
}

// --- parsed messages ---

#[must_use]
pub fn fix_parse_message(handle: i32, fields_json: &str) -> String {
    respond((|| {
        let dictionary = required_dictionary(handle)?;
        let fields = input::<Vec<(String, String)>>(fields_json, "FIX fields")?;
        Ok(parsed::parse_for_display(&fields, &dictionary))
    })())
}

#[must_use]
pub fn fix_format_field_value(handle: i32, definition_ref: &str, raw: &str) -> String {
    respond((|| {
        let dictionary = required_dictionary(handle)?;
        let definition = definition(Some(&dictionary), definition_ref)?;
        Ok(parsed::format_field_value(
            &dictionary,
            definition.as_deref(),
            raw,
        ))
    })())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReferenceRequest {
    tag: Value,
    current_value: Option<String>,
    group_context: Option<String>,
    message_name: Option<String>,
}

#[must_use]
pub fn fix_field_reference(handle: i32, request_json: &str) -> String {
    respond((|| {
        let dictionary = required_dictionary(handle)?;
        let request = input::<ReferenceRequest>(request_json, "field reference request")?;
        Ok(parsed::field_reference(
            &dictionary,
            value_to_number(&request.tag),
            request.current_value.as_deref(),
            request.group_context.as_deref(),
            request.message_name.as_deref(),
        ))
    })())
}

/// `nodes_json`: parsed nodes; field nodes carry `tag`, `value` and `definition`.
#[must_use]
pub fn fix_group_entry_summary(nodes_json: &str, group_name: &str) -> String {
    respond((|| {
        let nodes = super::values(nodes_json, "FIX nodes")?;
        let fields = nodes
            .iter()
            .filter(|n| n.get("kind").and_then(Value::as_str) == Some("field"))
            .map(|n| serde_json::from_str::<SummaryField>(&crate::js::json::stringify(n)))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Invalid FIX nodes: {e}"))?;
        Ok(parsed::group_entry_summary(&fields, group_name))
    })())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PopoverRequest {
    anchor: Rect,
    viewport: Viewport,
    preferred_width: f64,
    preferred_max_height: f64,
}

#[derive(Deserialize)]
struct Viewport {
    width: f64,
    height: f64,
}

#[must_use]
pub fn fix_popover_position(request_json: &str) -> String {
    respond(
        input::<PopoverRequest>(request_json, "popover request").map(|r| {
            parsed::popover_position(
                r.anchor,
                r.viewport.width,
                r.viewport.height,
                r.preferred_width,
                r.preferred_max_height,
            )
        }),
    )
}

// --- raw editor ---

/// `defined_variables_json`: names of the `{{VARIABLES}}` the environment defines.
#[must_use]
pub fn fix_tokenize(raw: &str, handle: i32, defined_variables_json: &str) -> String {
    respond((|| {
        let defined: HashSet<String> = if defined_variables_json.is_empty() {
            HashSet::new()
        } else {
            input(defined_variables_json, "variable names")?
        };
        let dictionary = optional_dictionary(handle);
        Ok(highlight::tokenize(raw, dictionary.as_deref(), &defined))
    })())
}

/// The classes of a token kind (`delimiter_kind` may be empty).
#[must_use]
pub fn fix_token_class_name(kind: &str, delimiter_kind: &str) -> String {
    let quoted = |s: &str| format!("\"{s}\"");
    let Ok(kind) = serde_json::from_str::<TokenKind>(&quoted(kind)) else {
        return String::new();
    };
    let delimiter = serde_json::from_str::<DelimiterKind>(&quoted(delimiter_kind)).ok();
    highlight::token_class_name(kind, delimiter).to_owned()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HoverHit {
    tag: Option<f64>,
    value: Option<String>,
    error_reason: Option<String>,
}

#[must_use]
pub fn fix_hover_info(handle: i32, hit_json: &str) -> String {
    respond(input::<HoverHit>(hit_json, "hover hit").map(|hit| {
        let dictionary = optional_dictionary(handle);
        highlight::hover_info(
            hit.tag,
            hit.value.as_deref(),
            hit.error_reason.as_deref(),
            dictionary.as_deref(),
        )
    }))
}

#[must_use]
pub fn fix_raw_is_multiline(raw: &str) -> bool {
    highlight::is_multiline(raw)
}

#[must_use]
pub fn fix_raw_single_line(raw: &str) -> String {
    highlight::as_single_line(raw)
}

#[must_use]
pub fn fix_raw_multiline(raw: &str) -> String {
    highlight::as_multiline(raw)
}

#[must_use]
pub fn fix_raw_editor_height(measured: f64, multiline: bool) -> f64 {
    highlight::raw_editor_height(measured, multiline)
}

// --- message builder ---

#[must_use]
pub fn fix_application_messages(handle: i32) -> String {
    respond(required_dictionary(handle).map(|d| builder::application_messages(&d)))
}

#[must_use]
pub fn fix_search_application_messages(handle: i32, query: &str) -> String {
    respond(required_dictionary(handle).map(|d| builder::search_application_messages(&d, query)))
}

/// The schema, or `null` for an unknown MsgType.
#[must_use]
pub fn fix_message_schema(handle: i32, msg_type: &str) -> String {
    respond(
        required_dictionary(handle)
            .map(|d| builder::message_schema(&d, msg_type).map(|s| (*s).clone())),
    )
}

#[must_use]
pub fn fix_empty_draft(handle: i32, msg_type: &str) -> String {
    respond(required_dictionary(handle).map(|d| builder::empty_draft(&d, msg_type)))
}

#[must_use]
pub fn fix_empty_group_entry(group_json: &str) -> String {
    respond(
        input::<SchemaGroup>(group_json, "group schema").map(|g| builder::empty_group_entry(&g)),
    )
}

#[must_use]
pub fn fix_next_entry_id() -> String {
    builder::next_entry_id()
}

#[must_use]
pub fn fix_hydrate_draft(raw: &str, handle: i32) -> String {
    let dictionary = optional_dictionary(handle);
    respond(Ok(builder::hydrate_from_raw(raw, dictionary.as_deref())))
}

#[must_use]
pub fn fix_change_msg_type(draft_json: &str, msg_type: &str, handle: i32) -> String {
    respond((|| {
        let dictionary = required_dictionary(handle)?;
        let draft = input::<Draft>(draft_json, "FIX draft")?;
        Ok(builder::change_msg_type(&draft, msg_type, &dictionary))
    })())
}

#[must_use]
pub fn fix_serialize_draft(draft_json: &str, handle: i32) -> String {
    respond(input::<Draft>(draft_json, "FIX draft").map(|draft| {
        let dictionary = optional_dictionary(handle);
        builder::serialize(&draft, dictionary.as_deref())
    }))
}

#[must_use]
pub fn fix_validate_builder_draft(draft_json: &str, handle: i32) -> String {
    respond(input::<Draft>(draft_json, "FIX draft").map(|draft| {
        let dictionary = optional_dictionary(handle);
        builder::validate(&draft, dictionary.as_deref())
    }))
}

#[derive(Deserialize)]
struct ScopeInput {
    #[serde(default)]
    fields: Vec<SchemaField>,
    #[serde(default)]
    groups: Vec<SchemaGroup>,
}

/// `request_json`: `{ scope: { fields, groups }, fieldTags, groupTags, query }`.
#[must_use]
pub fn fix_search_addable(handle: i32, request_json: &str) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Request {
        scope: ScopeInput,
        #[serde(default)]
        field_tags: Vec<Tag>,
        #[serde(default)]
        group_tags: Vec<Tag>,
        #[serde(default)]
        query: String,
    }
    respond((|| {
        let dictionary = required_dictionary(handle)?;
        let request = input::<Request>(request_json, "member search")?;
        let field_tags: HashSet<Tag> = request.field_tags.into_iter().collect();
        let group_tags: HashSet<Tag> = request.group_tags.into_iter().collect();
        let scope = Scope {
            fields: &request.scope.fields,
            groups: &request.scope.groups,
        };
        Ok(builder::search_addable_members(
            scope,
            &dictionary,
            &field_tags,
            &group_tags,
            &request.query,
        ))
    })())
}

/// `request_json`: `{ config: { begin_string, sender_comp_id, target_comp_id }, stripped }`.
#[must_use]
pub fn fix_envelope_preview(request_json: &str) -> String {
    respond((|| {
        let request = super::single(request_json, "envelope request")?;
        let config = |key: &str| {
            request
                .get("config")
                .and_then(|c| c.get(key))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let stripped: Vec<(Tag, String)> = match request.get("stripped") {
            Some(stripped) => input(&crate::js::json::stringify(stripped), "envelope fields")?,
            None => Vec::new(),
        };
        Ok(builder::envelope_preview(
            &config("begin_string"),
            &config("sender_comp_id"),
            &config("target_comp_id"),
            &stripped,
        ))
    })())
}

#[must_use]
pub fn fix_is_id_like(tag: f64, name: &str) -> bool {
    builder::is_id_like_field(tag, Some(name).filter(|n| !n.is_empty()))
}

/// The quick-fill kind, or an empty string.
#[must_use]
pub fn fix_temporal_kind(kind: &str) -> String {
    builder::temporal_kind(Some(kind).filter(|k| !k.is_empty()))
        .unwrap_or_default()
        .to_owned()
}

#[must_use]
pub fn fix_field_placeholder(handle: i32, definition_ref: &str) -> String {
    let dictionary = optional_dictionary(handle);
    match definition(dictionary.as_deref(), definition_ref) {
        Ok(definition) => builder::field_placeholder(definition.as_deref()),
        Err(_) => builder::field_placeholder(None),
    }
}

#[must_use]
pub fn fix_entry_summary(entry_json: &str, handle: i32) -> String {
    match input::<GroupEntry>(entry_json, "group entry") {
        Ok(entry) => builder::entry_summary(&entry, optional_dictionary(handle).as_deref()),
        Err(_) => "Empty entry".into(),
    }
}
