//! Spec-aware completion for request body editors (gRPC JSON, HTTP JSON, multipart): caret
//! context detection in partial JSON, field and enum suggestions from the Specification-tab
//! model (reflection fields/schemas/enums or OpenAPI requestFields/schemas/enums), insertion
//! and caret geometry. Models arrive as the UI's JSON and are read with JavaScript semantics.

use serde::{Deserialize, Serialize};

use super::{ascii, is_space_unit, utf16_len, Utf16};
use crate::js::json::{quote, Object, Value};
use crate::js::{is_space, trim};

/// A suggestion as the completion menu shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CompletionItem {
    pub label: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

impl CompletionItem {
    #[must_use]
    pub fn new(label: impl Into<String>, kind: &'static str, detail: Option<String>) -> Self {
        Self {
            label: label.into(),
            kind,
            detail,
            signature: None,
            description: None,
            required: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Type resolution
// ---------------------------------------------------------------------------

/// A field type split into its base name and whether it is repeated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpecType {
    pub base: String,
    pub repeated: bool,
}

/// `repeated X`, `X[]` and `array` are repeated; the rest is the base type name.
#[must_use]
pub fn parse_spec_type(raw: &str) -> SpecType {
    let mut text = trim(raw);
    let mut repeated = false;
    if text.len() > 8
        && text
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("repeated"))
    {
        let rest = &text[8..];
        let after = rest.trim_start_matches(is_space);
        if after.len() < rest.len() {
            repeated = true;
            text = after;
        }
    }
    let mut base = text.to_owned();
    if let Some(stripped) = text.strip_suffix("[]") {
        repeated = true;
        base = trim(stripped).to_owned();
    }
    if base.to_lowercase() == "array" {
        return SpecType {
            base: String::new(),
            repeated: true,
        };
    }
    SpecType { base, repeated }
}

/// `field.type ?? field.field_type ?? ''`.
fn field_type(field: &Value) -> String {
    let raw = match field.get("type") {
        Some(t) if !t.is_null() => Some(t),
        _ => field.get("field_type").filter(|t| !t.is_null()),
    };
    raw.and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn non_empty(value: Option<&Value>) -> Option<&Vec<Value>> {
    value.and_then(Value::as_array).filter(|a| !a.is_empty())
}

fn field_name(field: &Value) -> Option<&str> {
    field.get("name").and_then(Value::as_str)
}

/// `pkg.Msg` → `Msg` (leading dot dropped).
fn short_name(name: &str) -> &str {
    let clean = name.strip_prefix('.').unwrap_or(name);
    match clean.rsplit('.').next() {
        Some(last) if !last.is_empty() => last,
        _ => clean,
    }
}

/// `record[key]` when it is truthy.
fn lookup<'a>(record: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    record.and_then(|r| r.get(key)).filter(|v| v.is_truthy())
}

fn style(model: &Value) -> &str {
    model
        .get("style")
        .and_then(Value::as_str)
        .unwrap_or("proto")
}

/// The fields of a field's message / object type.
#[must_use]
pub fn field_schema<'a>(field: &Value, model: &'a Value) -> Option<&'a Vec<Value>> {
    let base = parse_spec_type(&field_type(field)).base;
    let schemas = model.get("schemas").filter(|s| s.is_truthy());
    if schemas.is_none() || base.is_empty() || base == "OneOf" {
        return None;
    }
    let clean = base.strip_prefix('.').unwrap_or(&base);
    lookup(schemas, &base)
        .or_else(|| lookup(schemas, clean))
        .or_else(|| lookup(schemas, &format!(".{clean}")))
        .or_else(|| lookup(schemas, short_name(&base)))
        .and_then(Value::as_array)
}

/// The values of a field's enum: its own `enum`, or the model's enum for its type.
#[must_use]
pub fn field_enum(field: &Value, model: &Value) -> Option<Vec<String>> {
    let strings = |values: &Vec<Value>| values.iter().map(Value::to_display).collect::<Vec<_>>();
    if let Some(own) = field
        .get("enum")
        .and_then(Value::as_array)
        .filter(|e| !e.is_empty())
    {
        return Some(strings(own));
    }
    let base = parse_spec_type(&field_type(field)).base;
    let enums = model.get("enums").filter(|e| e.is_truthy());
    if enums.is_none() || base.is_empty() {
        return None;
    }
    if let Some(hit) = non_empty(lookup(enums, &base).or_else(|| lookup(enums, short_name(&base))))
    {
        return Some(strings(hit));
    }
    if base.to_lowercase() == "enum" {
        if let Some(own) = field_name(field).and_then(|name| non_empty(lookup(enums, name))) {
            return Some(strings(own));
        }
    }
    None
}

const GENERIC_ENUM_BASES: [&str; 6] = ["", "enum", "string", "integer", "int32", "number"];

/// The type badge: `int32`, `enum Side`, `message Order`, `repeated string`, `object[]`.
#[must_use]
pub fn format_field_type(field: &Value, model: &Value) -> String {
    let proto = style(model) == "proto";
    let SpecType { base, repeated } = parse_spec_type(&field_type(field));
    let label = if base == "OneOf" {
        "oneof".to_owned()
    } else if field_enum(field, model).is_some() {
        if GENERIC_ENUM_BASES.contains(&base.as_str()) {
            "enum".to_owned()
        } else {
            format!("enum {}", short_name(&base))
        }
    } else if field_schema(field, model).is_some() {
        format!(
            "{} {}",
            if proto { "message" } else { "object" },
            short_name(&base)
        )
    } else if !base.is_empty() {
        base.clone()
    } else if repeated {
        "any".to_owned()
    } else {
        "string".to_owned()
    };
    match (repeated, proto) {
        (false, _) => label,
        (true, true) => format!("repeated {label}"),
        (true, false) => format!("{label}[]"),
    }
}

/// One step of a JSON path: an object key or an array index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PathSegment {
    Index(usize),
    Key(String),
}

/// Fields inside the object at `path` (array indices are transparent).
#[must_use]
pub fn fields_at_path<'a>(model: &'a Value, path: &[PathSegment]) -> Option<&'a Vec<Value>> {
    let mut fields = model.get("fields").and_then(Value::as_array);
    for segment in path {
        let PathSegment::Key(key) = segment else {
            continue;
        };
        let field = fields?
            .iter()
            .find(|f| field_name(f) == Some(key.as_str()))?;
        fields = Some(field_schema(field, model)?);
    }
    fields
}

/// The field whose value lives at `path` (trailing array indices ignored).
#[must_use]
pub fn field_at_path<'a>(model: &'a Value, path: &[PathSegment]) -> Option<&'a Value> {
    let end = path
        .iter()
        .rposition(|s| matches!(s, PathSegment::Key(_)))?
        + 1;
    let PathSegment::Key(name) = &path[end - 1] else {
        return None;
    };
    fields_at_path(model, &path[..end - 1])?
        .iter()
        .find(|f| field_name(f) == Some(name.as_str()))
}

// ---------------------------------------------------------------------------
// Matching & suggestion building
// ---------------------------------------------------------------------------

/// 0 = prefix match, 1 = substring match, `None` = no match. Case-insensitive.
#[must_use]
pub fn rank_match(label: &str, query: &str) -> Option<u8> {
    if query.is_empty() {
        return Some(0);
    }
    let (label, query) = (label.to_lowercase(), query.to_lowercase());
    if label.starts_with(&query) {
        Some(0)
    } else if label.contains(&query) {
        Some(1)
    } else {
        None
    }
}

/// Indices of the labels matching `query`: prefix matches first, then substring matches,
/// each in input order, at most `limit`. Nothing when the only match is exactly `query`.
#[must_use]
pub fn filter_labels<S: AsRef<str>>(labels: &[S], query: &str, limit: usize) -> Vec<usize> {
    let mut ranked: Vec<(u8, usize)> = labels
        .iter()
        .enumerate()
        .filter_map(|(i, label)| rank_match(label.as_ref(), query).map(|rank| (rank, i)))
        .collect();
    ranked.sort_unstable();
    if ranked.len() == 1 && labels[ranked[0].1].as_ref() == query {
        return Vec::new();
    }
    ranked.into_iter().take(limit).map(|(_, i)| i).collect()
}

/// `filter_labels` over items, keeping the matches.
#[must_use]
pub fn filter_items(items: Vec<CompletionItem>, query: &str) -> Vec<CompletionItem> {
    let labels: Vec<&str> = items.iter().map(|i| i.label.as_str()).collect();
    let keep = filter_labels(&labels, query, 50);
    let mut slots: Vec<Option<CompletionItem>> = items.into_iter().map(Some).collect();
    keep.into_iter().filter_map(|i| slots[i].take()).collect()
}

fn field_items(model: &Value, fields: &[Value], taken: &[&str]) -> Vec<CompletionItem> {
    fields
        .iter()
        .filter_map(|field| {
            let name = field.get("name").filter(|n| n.is_truthy())?;
            let label = name.to_display();
            if name.as_str().is_some_and(|n| taken.contains(&n)) {
                return None;
            }
            let mut item =
                CompletionItem::new(label, "field", Some(format_field_type(field, model)));
            item.description = field
                .get("description")
                .filter(|d| d.is_truthy())
                .map(Value::to_display);
            item.required = field
                .get("required")
                .filter(|r| r.is_truthy())
                .map(|_| true);
            Some(item)
        })
        .collect()
}

fn enum_items(model: &Value, field: Option<&Value>) -> Vec<CompletionItem> {
    let Some(field) = field else {
        return Vec::new();
    };
    let Some(values) = field_enum(field, model) else {
        return Vec::new();
    };
    let base = parse_spec_type(&field_type(field)).base;
    let detail = if GENERIC_ENUM_BASES.contains(&base.as_str()) {
        "enum"
    } else {
        short_name(&base)
    };
    values
        .into_iter()
        .map(|v| CompletionItem::new(v, "enum", Some(detail.to_owned())))
        .collect()
}

/// A caret context as the TypeScript side holds it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JsonContext {
    #[serde(rename = "key", rename_all = "camelCase")]
    Key {
        path: Vec<PathSegment>,
        prefix: String,
        replace_start: usize,
        replace_end: usize,
        existing_keys: Vec<String>,
    },
    #[serde(rename = "value", rename_all = "camelCase")]
    Value {
        path: Vec<PathSegment>,
        key: Option<String>,
        prefix: String,
        replace_start: usize,
        replace_end: usize,
    },
}

/// Suggestions for the JSON editor at a caret context.
#[must_use]
pub fn json_completions(model: &Value, ctx: &JsonContext) -> Vec<CompletionItem> {
    match ctx {
        JsonContext::Key {
            path,
            prefix,
            existing_keys,
            ..
        } => {
            let Some(fields) = fields_at_path(model, path) else {
                return Vec::new();
            };
            let taken: Vec<&str> = existing_keys.iter().map(String::as_str).collect();
            filter_items(field_items(model, fields, &taken), prefix)
        }
        JsonContext::Value { path, prefix, .. } => {
            filter_items(enum_items(model, field_at_path(model, path)), prefix)
        }
    }
}

/// Field-name suggestions for flat key/value editors (multipart forms).
#[must_use]
pub fn flat_field_names(model: &Value, query: &str, existing: &[String]) -> Vec<CompletionItem> {
    let taken: Vec<&str> = existing
        .iter()
        .map(String::as_str)
        .filter(|n| *n != query)
        .collect();
    let fields = model
        .get("fields")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    filter_items(field_items(model, fields, &taken), query)
}

/// Enum values of a top-level field (multipart / form value cells).
#[must_use]
pub fn flat_enum_values(model: &Value, field: &str) -> Vec<CompletionItem> {
    if field.is_empty() {
        return Vec::new();
    }
    enum_items(
        model,
        field_at_path(model, &[PathSegment::Key(field.to_owned())]),
    )
}

// ---------------------------------------------------------------------------
// JSON caret context (tolerant of partial / invalid JSON, comments, {{VARS}})
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum ObjectState {
    Key,
    Colon,
    Value,
    Comma,
}

enum Frame {
    Object {
        state: ObjectState,
        key: Option<String>,
        keys: Vec<String>,
        segment: Option<PathSegment>,
    },
    Array {
        value: bool,
        index: usize,
        segment: Option<PathSegment>,
    },
}

fn frame_path(stack: &[Frame]) -> Vec<PathSegment> {
    stack
        .iter()
        .filter_map(|f| match f {
            Frame::Object { segment, .. } | Frame::Array { segment, .. } => segment.clone(),
        })
        .collect()
}

fn child_segment(stack: &[Frame]) -> Option<PathSegment> {
    match stack.last()? {
        Frame::Object { key, .. } => Some(PathSegment::Key(key.clone().unwrap_or_default())),
        Frame::Array { index, .. } => Some(PathSegment::Index(*index)),
    }
}

fn mark_value_consumed(stack: &mut [Frame]) {
    match stack.last_mut() {
        Some(Frame::Object { state, .. }) => {
            *state = if *state == ObjectState::Key {
                ObjectState::Colon
            } else {
                ObjectState::Comma
            };
        }
        Some(Frame::Array { value, .. }) => *value = false,
        None => {}
    }
}

/// Skips the string opening at `i`: its end (exclusive) and whether it was closed.
fn scan_string(text: &Utf16, i: usize) -> (usize, bool) {
    let mut j = i + 1;
    while j < text.len() {
        match ascii(text.at(j)) {
            Some(b'\\') => j += 2,
            Some(b'"') => return (j + 1, true),
            Some(b'\n') => return (j, false),
            _ => j += 1,
        }
    }
    (text.len(), false)
}

/// `JSON.parse` of a string literal given as UTF-16 units (quotes included).
pub fn parse_string_literal(units: &[u16]) -> Result<String, String> {
    let error = || "Unexpected token in JSON".to_owned();
    if units.len() < 2 || units[0] != u16::from(b'"') || units[units.len() - 1] != u16::from(b'"') {
        return Err(error());
    }
    let body = &units[1..units.len() - 1];
    let mut out: Vec<u16> = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        let unit = body[i];
        if unit < 0x20 || unit == u16::from(b'"') {
            return Err(error());
        }
        if unit != u16::from(b'\\') {
            out.push(unit);
            i += 1;
            continue;
        }
        let escaped = ascii(body.get(i + 1).copied()).ok_or_else(error)?;
        let simple = match escaped {
            b'"' => Some(b'"'),
            b'\\' => Some(b'\\'),
            b'/' => Some(b'/'),
            b'b' => Some(0x08),
            b'f' => Some(0x0C),
            b'n' => Some(b'\n'),
            b'r' => Some(b'\r'),
            b't' => Some(b'\t'),
            _ => None,
        };
        if let Some(byte) = simple {
            out.push(u16::from(byte));
            i += 2;
        } else if escaped == b'u' {
            let hex = body.get(i + 2..i + 6).ok_or_else(error)?;
            let text = String::from_utf16(hex).map_err(|_| error())?;
            if !text.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(error());
            }
            out.push(u16::from_str_radix(&text, 16).map_err(|_| error())?);
            i += 6;
        } else {
            return Err(error());
        }
    }
    Ok(String::from_utf16_lossy(&out))
}

fn safe_unquote(units: &[u16]) -> String {
    parse_string_literal(units).unwrap_or_else(|_| {
        let quoted = units.len() > 1 && units[units.len() - 1] == u16::from(b'"');
        let end = if quoted { units.len() - 1 } else { units.len() };
        String::from_utf16_lossy(&units[1.min(end)..end])
    })
}

/// Keys of the current object after `from`, up to its closing brace.
///
/// # Errors
/// A key whose string literal is not valid JSON (as `JSON.parse` would throw).
pub fn object_keys_after(text: &Utf16, from: usize) -> Result<Vec<String>, String> {
    let mut keys = Vec::new();
    let mut depth = 0_usize;
    let mut i = from;
    while i < text.len() {
        let ch = ascii(text.at(i));
        if ch == Some(b'/') && text.is(i + 1, b'/') {
            i = text.index_of("\n", i).map_or(text.len(), |nl| nl + 1);
            continue;
        }
        if ch == Some(b'/') && text.is(i + 1, b'*') {
            i = text
                .index_of("*/", i + 2)
                .map_or(text.len(), |close| close + 2);
            continue;
        }
        match ch {
            Some(b'"') => {
                let (end, closed) = scan_string(text, i);
                if depth == 0 && closed && colon_follows(text, end) {
                    keys.push(parse_string_literal(text.units(i, end))?);
                }
                i = end;
                continue;
            }
            Some(b'{' | b'[') => depth += 1,
            Some(b'}' | b']') => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            _ => {}
        }
        i += 1;
    }
    Ok(keys)
}

/// `/^\s*:/.test(text.slice(end, end + 64))`.
fn colon_follows(text: &Utf16, end: usize) -> bool {
    let window = text.units(end, end + 64);
    window.iter().find(|&&u| !is_space_unit(u)) == Some(&u16::from(b':'))
}

/// `[^\s{}[\]:,"/]`.
fn is_bare_word(unit: u16) -> bool {
    !is_space_unit(unit)
        && !matches!(
            ascii(Some(unit)),
            Some(b'{' | b'}' | b'[' | b']' | b':' | b',' | b'"' | b'/')
        )
}

/// `[A-Za-z0-9_$.\-]`.
fn is_ident_char(unit: Option<u16>) -> bool {
    ascii(unit).is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$' | b'.' | b'-'))
}

/// Length of a `{{NAME}}` template variable at `i` (within 256 units), if one starts there.
fn template_var_len(text: &Utf16, i: usize) -> Option<usize> {
    let window = text.units(i, i + 256);
    let brace = |k: usize, c: u8| window.get(k) == Some(&u16::from(c));
    if !(brace(0, b'{') && brace(1, b'{')) {
        return None;
    }
    let mut k = 2;
    while k < window.len()
        && !is_space_unit(window[k])
        && !matches!(ascii(Some(window[k])), Some(b'{' | b'}'))
    {
        k += 1;
    }
    (brace(k, b'}') && brace(k + 1, b'}')).then_some(k + 2)
}

struct Analyzer<'a> {
    text: &'a Utf16,
    cursor: usize,
    stack: Vec<Frame>,
}

impl Analyzer<'_> {
    fn gap_context(&self) -> Result<Option<JsonContext>, String> {
        let cursor = self.cursor;
        Ok(match self.stack.last() {
            Some(Frame::Object {
                state: ObjectState::Key,
                keys,
                ..
            }) => {
                let mut existing = keys.clone();
                existing.extend(object_keys_after(self.text, cursor)?);
                Some(JsonContext::Key {
                    path: frame_path(&self.stack),
                    prefix: String::new(),
                    replace_start: cursor,
                    replace_end: cursor,
                    existing_keys: existing,
                })
            }
            Some(Frame::Object {
                state: ObjectState::Value,
                key,
                ..
            }) => {
                let mut path = frame_path(&self.stack);
                path.push(PathSegment::Key(key.clone().unwrap_or_default()));
                Some(JsonContext::Value {
                    path,
                    key: key.clone(),
                    prefix: String::new(),
                    replace_start: cursor,
                    replace_end: cursor,
                })
            }
            Some(Frame::Array {
                value: true, index, ..
            }) => {
                let mut path = frame_path(&self.stack);
                let owner = path.iter().rev().find_map(|s| match s {
                    PathSegment::Key(k) => Some(k.clone()),
                    PathSegment::Index(_) => None,
                });
                path.push(PathSegment::Index(*index));
                Some(JsonContext::Value {
                    path,
                    key: owner,
                    prefix: String::new(),
                    replace_start: cursor,
                    replace_end: cursor,
                })
            }
            _ => None,
        })
    }

    fn token_context(
        &self,
        start: usize,
        end: usize,
        typed: String,
    ) -> Result<Option<JsonContext>, String> {
        let Some(mut ctx) = self.gap_context()? else {
            return Ok(None);
        };
        match &mut ctx {
            JsonContext::Key {
                prefix,
                replace_start,
                replace_end,
                existing_keys,
                ..
            } => {
                *prefix = typed;
                *replace_start = start;
                *replace_end = end;
                if let Some(Frame::Object { keys, .. }) = self.stack.last() {
                    let mut existing = keys.clone();
                    existing.extend(object_keys_after(self.text, end)?);
                    *existing_keys = existing;
                }
            }
            JsonContext::Value {
                prefix,
                replace_start,
                replace_end,
                ..
            } => {
                *prefix = typed;
                *replace_start = start;
                *replace_end = end;
            }
        }
        Ok(Some(ctx))
    }

    fn take_key_or_value(&mut self, key: String) {
        if let Some(Frame::Object {
            state: state @ ObjectState::Key,
            key: current,
            keys,
            ..
        }) = self.stack.last_mut()
        {
            *current = Some(key.clone());
            keys.push(key);
            *state = ObjectState::Colon;
        } else {
            mark_value_consumed(&mut self.stack);
        }
    }
}

/// Whether the caret sits at a key or value position, with the JSON path of the
/// surrounding container, the typed prefix and the range to replace. `None` inside
/// comments and template variables, after complete values, and outside any container.
///
/// # Errors
/// A following key whose string literal is not valid JSON (as `JSON.parse` would throw).
pub fn analyze_json_context(text: &str, cursor: usize) -> Result<Option<JsonContext>, String> {
    let text = Utf16::new(text);
    let mut a = Analyzer {
        text: &text,
        cursor,
        stack: Vec::new(),
    };
    let mut i = 0;
    while i < text.len() {
        if i >= cursor {
            return a.gap_context();
        }
        let unit = text.at(i).unwrap_or_default();
        let ch = ascii(Some(unit));
        if is_space_unit(unit) {
            i += 1;
            continue;
        }
        if ch == Some(b'/') && text.is(i + 1, b'/') {
            let end = text.index_of("\n", i).unwrap_or(text.len());
            if cursor > i && cursor <= end {
                return Ok(None);
            }
            i = end;
            continue;
        }
        if ch == Some(b'/') && text.is(i + 1, b'*') {
            let end = text.index_of("*/", i + 2).map_or(text.len(), |c| c + 2);
            if cursor > i && cursor < end {
                return Ok(None);
            }
            i = end;
            continue;
        }
        if ch == Some(b'"') {
            let (end, closed) = scan_string(&text, i);
            let content_end = if closed { end - 1 } else { end };
            if cursor > i && cursor <= content_end {
                let replace_end = if closed {
                    end
                } else {
                    let mut e = cursor;
                    while e < text.len() && is_ident_char(text.at(e)) {
                        e += 1;
                    }
                    e
                };
                return a.token_context(i, replace_end, text.slice(i + 1, cursor));
            }
            if matches!(
                a.stack.last(),
                Some(Frame::Object {
                    state: ObjectState::Key,
                    ..
                })
            ) {
                a.take_key_or_value(safe_unquote(text.units(i, end)));
            } else {
                mark_value_consumed(&mut a.stack);
            }
            i = end;
            continue;
        }
        if ch == Some(b'{') {
            if let Some(len) = template_var_len(&text, i) {
                let end = i + len;
                if cursor > i && cursor < end {
                    return Ok(None);
                }
                mark_value_consumed(&mut a.stack);
                i = end;
                continue;
            }
        }
        match ch {
            Some(open @ (b'{' | b'[')) => {
                let segment = child_segment(&a.stack);
                match a.stack.last_mut() {
                    Some(Frame::Object { state, .. }) => *state = ObjectState::Comma,
                    Some(Frame::Array { value, .. }) => *value = false,
                    None => {}
                }
                a.stack.push(if open == b'{' {
                    Frame::Object {
                        state: ObjectState::Key,
                        key: None,
                        keys: Vec::new(),
                        segment,
                    }
                } else {
                    Frame::Array {
                        value: true,
                        index: 0,
                        segment,
                    }
                });
                i += 1;
            }
            Some(close @ (b'}' | b']')) => {
                while let Some(popped) = a.stack.pop() {
                    let matched = matches!(
                        (close, &popped),
                        (b'}', Frame::Object { .. }) | (b']', Frame::Array { .. })
                    );
                    if matched {
                        break;
                    }
                }
                i += 1;
            }
            Some(b':') => {
                if let Some(Frame::Object { state, .. }) = a.stack.last_mut() {
                    *state = ObjectState::Value;
                }
                i += 1;
            }
            Some(b',') => {
                match a.stack.last_mut() {
                    Some(Frame::Object { state, key, .. }) => {
                        *state = ObjectState::Key;
                        *key = None;
                    }
                    Some(Frame::Array { value, index, .. }) => {
                        *index += 1;
                        *value = true;
                    }
                    None => {}
                }
                i += 1;
            }
            _ if is_bare_word(unit) => {
                let mut end = i;
                while end < text.len() && text.at(end).is_some_and(is_bare_word) {
                    end += 1;
                }
                if cursor > i && cursor <= end {
                    return a.token_context(i, end, text.slice(i, cursor));
                }
                a.take_key_or_value(text.slice(i, end));
                i = end;
            }
            _ => i += 1,
        }
    }
    if i >= cursor {
        a.gap_context()
    } else {
        Ok(None)
    }
}

// ---------------------------------------------------------------------------
// Insertion & caret geometry
// ---------------------------------------------------------------------------

/// Text and caret after an edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Edit {
    pub text: String,
    pub cursor: usize,
}

/// Inserts a chosen suggestion: keys become `"name": `, enum values `"VALUE"`.
#[must_use]
pub fn apply_json_completion(text: &str, ctx: &JsonContext, label: &str) -> Edit {
    let units = Utf16::new(text);
    let (start, end, is_key) = match ctx {
        JsonContext::Key {
            replace_start,
            replace_end,
            ..
        } => (*replace_start, *replace_end, true),
        JsonContext::Value {
            replace_start,
            replace_end,
            ..
        } => (*replace_start, *replace_end, false),
    };
    let before = units.slice(0, start);
    let mut after_start = end.min(units.len());
    let quoted = quote(label);
    let inserted = if is_key {
        // An existing `:` (and one space or tab after it) is replaced by ours.
        let mut k = after_start;
        while units.at(k).is_some_and(is_space_unit) {
            k += 1;
        }
        if units.is(k, b':') {
            k += 1;
            if units.is(k, b' ') || units.is(k, b'\t') {
                k += 1;
            }
            after_start = k;
        }
        format!("{quoted}: ")
    } else {
        quoted
    };
    let after = units.slice(after_start, units.len());
    let cursor = utf16_len(&before) + utf16_len(&inserted);
    Edit {
        text: format!("{before}{inserted}{after}"),
        cursor,
    }
}

/// Zero-based line and column of `offset`, with tabs advancing to the next tab stop.
#[must_use]
pub fn caret_line_column(text: &str, offset: usize, tab_size: usize) -> (usize, usize) {
    let units = Utf16::new(text);
    let upto = units.units(0, offset);
    let line_start = upto
        .iter()
        .rposition(|&u| u == u16::from(b'\n'))
        .map_or(0, |p| p + 1);
    let line = upto.iter().filter(|&&u| u == u16::from(b'\n')).count();
    let mut column = 0;
    for ch in char::decode_utf16(upto[line_start..].iter().copied()) {
        column = match ch {
            Ok('\t') if tab_size > 0 => column + tab_size - column % tab_size,
            _ => column + 1,
        };
    }
    (line, column)
}

// ---------------------------------------------------------------------------
// Spec models
// ---------------------------------------------------------------------------

/// `snake_case-name` → `SnakeCaseName` (`Message` when nothing is left).
fn pascal(name: &str) -> String {
    let out: String = name
        .split(|c: char| c == '_' || c == '-' || is_space(c))
        .filter(|p| !p.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            let first = chars.next().unwrap_or_default();
            let head: String = if first.len_utf16() == 1 {
                first.to_uppercase().collect()
            } else {
                first.to_string()
            };
            head + chars.as_str()
        })
        .collect();
    if out.is_empty() {
        "Message".to_owned()
    } else {
        out
    }
}

struct SampleModel<'a> {
    enums: Option<&'a Object>,
    schemas: Object,
    used: Vec<String>,
}

impl SampleModel<'_> {
    fn enum_for(&self, value: &Value) -> Option<String> {
        let Value::String(text) = value else {
            return None;
        };
        let mut hits = self.enums?.iter().filter(|(_, values)| match values {
            Value::Array(items) => items.iter().any(|v| v.as_str() == Some(text)),
            Value::String(s) => s.contains(text.as_str()),
            _ => false,
        });
        let first = hits.next()?;
        hits.next().is_none().then(|| first.0.clone())
    }

    fn describe(&mut self, name: &str, value: &Value, depth: usize) -> String {
        match value {
            Value::Array(items) => match items.first() {
                Some(first) => format!("{}[]", self.describe(name, first, depth)),
                None => "array".to_owned(),
            },
            Value::Object(object) => {
                let base = pascal(name);
                let mut type_name = base.clone();
                let mut n = 2;
                while self.used.contains(&type_name) {
                    type_name = format!("{base}{n}");
                    n += 1;
                }
                self.used.push(type_name.clone());
                let fields = if depth < 8 {
                    self.fields_of(object, depth + 1)
                } else {
                    Vec::new()
                };
                self.schemas.insert(type_name.clone(), Value::Array(fields));
                type_name
            }
            Value::Number(n) => if n.is_finite() && n.fract() == 0.0 {
                "int32"
            } else {
                "double"
            }
            .to_owned(),
            Value::Bool(_) => "bool".to_owned(),
            other => self.enum_for(other).unwrap_or_else(|| "string".to_owned()),
        }
    }

    fn fields_of(&mut self, object: &Object, depth: usize) -> Vec<Value> {
        object
            .iter()
            .map(|(key, value)| {
                let mut field = Object::new();
                field.insert("name", Value::String(key.clone()));
                field.insert("type", Value::String(self.describe(key, value, depth)));
                Value::Object(field)
            })
            .collect()
    }
}

/// A model derived from a sample payload: nested objects become synthetic schemas, and
/// strings found in exactly one known enum are typed as that enum. `enums` is left to the caller.
#[must_use]
pub fn model_from_sample(payload: &Value, enums: Option<&Value>, style: &str) -> Value {
    let mut model = SampleModel {
        enums: enums.and_then(Value::as_object),
        schemas: Object::new(),
        used: Vec::new(),
    };
    let fields = match payload {
        Value::Object(object) => model.fields_of(object, 0),
        _ => Vec::new(),
    };
    let mut out = Object::new();
    out.insert("fields", Value::Array(fields));
    out.insert("schemas", Value::Object(model.schemas));
    out.insert("style", Value::String(style.to_owned()));
    Value::Object(out)
}

/// The gRPC model: reflection fields and schemas, else one derived from the sample payload.
/// `None` when neither gives any field. `enums` is left to the caller.
#[must_use]
pub fn grpc_model(input: &Value) -> Option<Value> {
    let to_fields = |list: &Value| {
        Value::Array(
            list.as_array()
                .map(|fields| {
                    fields
                        .iter()
                        .map(|f| {
                            let mut field = Object::new();
                            if let Some(name) = f.get("name") {
                                field.insert("name", name.clone());
                            }
                            if let Some(kind) = f.get("field_type") {
                                field.insert("type", kind.clone());
                            }
                            Value::Object(field)
                        })
                        .collect()
                })
                .unwrap_or_default(),
        )
    };
    let request_fields = input.get("requestFields").filter(|f| f.is_truthy());
    if let Some(fields) = request_fields.filter(|f| f.as_array().is_some_and(|a| !a.is_empty())) {
        let mut schemas = Object::new();
        if let Some(source) = input.get("schemas").filter(|s| s.is_truthy()) {
            for (name, list) in source.entries() {
                schemas.insert(name, to_fields(list));
            }
        }
        let mut out = Object::new();
        out.insert("fields", to_fields(fields));
        out.insert("schemas", Value::Object(schemas));
        out.insert("style", Value::String("proto".to_owned()));
        return Some(out.into());
    }
    let sample = input
        .get("samplePayload")
        .filter(|p| p.is_truthy() && p.is_object_like())?;
    let enums = input.get("enums").filter(|e| e.is_truthy());
    let model = model_from_sample(sample, enums, "proto");
    let has_fields = model
        .get("fields")
        .and_then(Value::as_array)
        .is_some_and(|f| !f.is_empty());
    has_fields.then_some(model)
}
