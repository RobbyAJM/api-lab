//! Extractor assist: the path suggestions offered when picking a value out of a sample
//! response, their ranking for a typed query, and the variable name a picked path suggests.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::{coalesce, get, non_empty, slice_utf16, string, truthy};
use crate::js::collate::locale_compare;
use crate::js::json::{self, Value};
use crate::js::{is_space, trim};

const MAX_DEPTH: usize = 6;
const MAX_ARRAY_ITEMS: usize = 3;
const MAX_SUGGESTIONS: usize = 250;
const PREVIEW_CHARS: usize = 72;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Body,
    Header,
    Metadata,
    Status,
    Fix,
}

impl Category {
    const fn priority(self) -> u32 {
        match self {
            Self::Fix => 4,
            Self::Body => 3,
            Self::Header | Self::Metadata => 2,
            Self::Status => 1,
        }
    }
}

/// One path offered for a sample response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSuggestion {
    pub path: String,
    pub leaf_key: String,
    pub category: Category,
    pub value_type: &'static str,
    pub preview_value: String,
}

/// The `ResponseValueType` of a JSON value.
#[must_use]
pub fn value_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// A one-line preview: quoted and clipped strings, counts for lists and objects.
#[must_use]
pub fn format_value_preview(value: Option<&Value>, max_chars: usize) -> String {
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(text)) => {
            let single_line = collapse_whitespace(text);
            let clipped = if single_line.encode_utf16().count() > max_chars {
                format!("{}…", slice_utf16(&single_line, max_chars))
            } else {
                single_line
            };
            format!("\"{clipped}\"")
        }
        Some(Value::Array(items)) => format!("[{} item{}]", items.len(), plural(items.len())),
        Some(Value::Object(object)) => format!("{{{} key{}}}", object.len(), plural(object.len())),
        Some(other) => other.to_display(),
    }
}

/// `text.replace(/\s+/g, ' ')`.
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for ch in text.chars() {
        if is_space(ch) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

/// A response body as a value: objects as they are, JSON text parsed, blank text absent.
fn parse_json_safe(raw: Option<&Value>) -> Option<Value> {
    match raw? {
        Value::Null => None,
        Value::String(text) => {
            let text = trim(text);
            if text.is_empty() {
                None
            } else {
                json::parse(text).ok()
            }
        }
        other => Some(other.clone()),
    }
}

fn is_simple_identifier(key: &str) -> bool {
    let mut chars = key.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

/// `parent.key`, or `parent["key"]` when the key is not a plain identifier.
fn append_property(parent: &str, key: &str) -> String {
    if is_simple_identifier(key) {
        format!("{parent}.{key}")
    } else {
        let escaped = key.replace('\\', "\\\\").replace('"', "\\\"");
        format!("{parent}[\"{escaped}\"]")
    }
}

struct Collector {
    items: Vec<PathSuggestion>,
    seen: HashSet<String>,
}

impl Collector {
    fn full(&self) -> bool {
        self.items.len() >= MAX_SUGGESTIONS
    }

    fn push(
        &mut self,
        path: String,
        leaf_key: &str,
        category: Category,
        value_type: &'static str,
        preview: String,
    ) {
        if self.full() || self.seen.contains(&path) {
            return;
        }
        self.seen.insert(path.clone());
        self.items.push(PathSuggestion {
            path,
            leaf_key: leaf_key.to_owned(),
            category,
            value_type,
            preview_value: preview,
        });
    }

    fn push_body(&mut self, path: String, leaf_key: &str, value: &Value) {
        let preview = format_value_preview(Some(value), PREVIEW_CHARS);
        self.push(path, leaf_key, Category::Body, value_type(value), preview);
    }

    fn walk(&mut self, value: &Value, path: String, leaf_key: &str, depth: usize, root: &str) {
        if self.full() {
            return;
        }
        match value {
            Value::Array(items) => {
                if path != root {
                    self.push_body(path.clone(), leaf_key, value);
                }
                if depth < MAX_DEPTH {
                    for (index, item) in items.iter().take(MAX_ARRAY_ITEMS).enumerate() {
                        let leaf = if leaf_key.is_empty() {
                            format!("item_{index}")
                        } else {
                            leaf_key.to_owned()
                        };
                        self.walk(item, format!("{path}[{index}]"), &leaf, depth + 1, root);
                    }
                }
            }
            Value::Object(object) => {
                if path != root && object.is_empty() {
                    self.push(path, leaf_key, Category::Body, "object", "{}".to_owned());
                    return;
                }
                // Leaf values first, so they win the room left under the cap.
                let (nested, leaves): (Vec<_>, Vec<_>) = object
                    .iter()
                    .partition(|(_, child)| matches!(child, Value::Array(_) | Value::Object(_)));
                for (key, child) in leaves {
                    self.walk(child, append_property(&path, key), key, depth + 1, root);
                }
                for (key, child) in nested {
                    let child_path = append_property(&path, key);
                    if depth < MAX_DEPTH {
                        self.walk(child, child_path, key, depth + 1, root);
                    } else {
                        self.push_body(child_path, key, child);
                    }
                }
            }
            _ => self.push_body(path, leaf_key, value),
        }
    }

    fn push_map(&mut self, map: Option<&Value>, prefix: &str, category: Category) {
        let Some(map) = map.filter(|m| m.is_object_like()) else {
            return;
        };
        let mut entries = map.entries();
        entries.sort_by(|a, b| locale_compare(&a.0, &b.0));
        for (key, value) in entries {
            let preview = format_value_preview(Some(value), PREVIEW_CHARS);
            self.push(format!("{prefix}.{key}"), &key, category, "string", preview);
        }
    }
}

/// The paths a sample output offers: FIX tags, body fields, headers or metadata, status.
#[must_use]
pub fn path_suggestions(output: &Value) -> Vec<PathSuggestion> {
    let mut out = Collector {
        items: Vec::new(),
        seen: HashSet::new(),
    };
    let output = Some(output);

    let fix = get(output, "fix_message").filter(|m| m.is_truthy());
    if let Some(fix) = fix {
        let mut tag_counts: HashMap<String, usize> = HashMap::new();
        let fields = fix
            .get("fields")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        for field in fields {
            let tag = field
                .member("0")
                .map_or_else(|| "undefined".to_owned(), Value::to_display);
            let value = field.member("1");
            let count = tag_counts.entry(tag.clone()).or_insert(0);
            let path = if *count == 0 {
                format!("tag.{tag}")
            } else {
                format!("tag.{tag}[{count}]")
            };
            *count += 1;
            let preview = format_value_preview(value, PREVIEW_CHARS);
            out.push(
                path,
                &format!("tag_{tag}"),
                Category::Fix,
                "string",
                preview,
            );
        }
        if let Some(message_type) = fix.get("message_type").filter(|t| t.is_truthy()) {
            let preview = format_value_preview(Some(message_type), PREVIEW_CHARS);
            out.push(
                "msg_type".to_owned(),
                "msg_type",
                Category::Fix,
                "string",
                preview,
            );
        }
    }

    let body_text = get(output, "body_text");
    let parsed = parse_json_safe(coalesce(get(output, "body"), body_text));
    let root = if string(get(output, "protocol")) == Some("grpc") {
        "body"
    } else {
        "body.json"
    };
    match &parsed {
        Some(body @ (Value::Array(_) | Value::Object(_))) => {
            out.walk(body, root.to_owned(), "", 0, root)
        }
        _ => {
            if non_empty(body_text).is_some() {
                let preview = format_value_preview(body_text, PREVIEW_CHARS);
                out.push(
                    "body.text".to_owned(),
                    "body_text",
                    Category::Body,
                    "string",
                    preview,
                );
            }
        }
    }

    out.push_map(
        get(output, "headers").filter(|h| h.is_truthy()),
        "headers",
        Category::Header,
    );
    out.push_map(
        get(output, "metadata").filter(|m| m.is_truthy()),
        "metadata",
        Category::Metadata,
    );

    if let Some(code) = get(output, "status_code") {
        out.push(
            "status_code".to_owned(),
            "status_code",
            Category::Status,
            "number",
            code.to_display(),
        );
    }
    for key in ["status_text", "status_message"] {
        if truthy(get(output, key)) {
            let preview = format_value_preview(get(output, key), PREVIEW_CHARS);
            out.push(key.to_owned(), key, Category::Status, "string", preview);
        }
    }
    if let Some(time) = get(output, "response_time_ms") {
        out.push(
            "response_time_ms".to_owned(),
            "response_time_ms",
            Category::Status,
            "number",
            time.to_display(),
        );
    }
    out.items
}

/// What ranking reads of a suggestion.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankInput {
    pub path: String,
    pub leaf_key: String,
    pub category: Category,
    pub preview_value: String,
}

/// The indices of the suggestions matching `query`, best first: most tokens matched, then
/// score (leaf-key and body matches highest), then original order. Blank queries keep all.
#[must_use]
pub fn rank_suggestions(suggestions: &[RankInput], query: &str) -> Vec<usize> {
    let trimmed = trim(query).to_lowercase();
    if trimmed.is_empty() {
        return (0..suggestions.len()).collect();
    }
    let mut tokens: Vec<&str> = Vec::new();
    for token in trimmed.split(is_space).filter(|t| !t.is_empty()) {
        if !tokens.contains(&token) {
            tokens.push(token);
        }
    }

    let mut scored: Vec<(usize, u32, usize)> = Vec::new();
    for (index, item) in suggestions.iter().enumerate() {
        let path = item.path.to_lowercase();
        let leaf = item.leaf_key.to_lowercase();
        let preview = item.preview_value.to_lowercase();
        let mut matched = 0;
        let mut score = item.category.priority() * 2;
        if path == trimmed || leaf == trimmed {
            score += 120;
        } else if leaf.starts_with(&trimmed) {
            score += 70;
        } else if path.starts_with(&trimmed) {
            score += 50;
        }
        for token in &tokens {
            let (in_leaf, in_path, in_preview) = (
                leaf.contains(token),
                path.contains(token),
                preview.contains(token),
            );
            if !(in_leaf || in_path || in_preview) {
                continue;
            }
            matched += 1;
            if leaf == *token {
                score += 45;
            } else if leaf.starts_with(token) {
                score += 30;
            } else if in_leaf {
                score += 20;
            }
            if in_path {
                score += 12;
            }
            if in_preview {
                score += 5;
            }
        }
        if matched > 0 {
            scored.push((matched, score, index));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
    scored.into_iter().map(|(_, _, index)| index).collect()
}

/// Splits `a.b[0]["c d"]` into `a`, `b`, `0`, `c d`, like the workflow path resolver.
#[must_use]
pub fn parse_path_segments(path: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut index = 0;
    while index < path.len() {
        let ch = path[index..].chars().next().unwrap_or_default();
        match ch {
            '.' => {
                if !current.is_empty() {
                    segments.push(std::mem::take(&mut current));
                }
            }
            '[' => {
                if !current.is_empty() {
                    segments.push(std::mem::take(&mut current));
                }
                let Some(close) = path[index..].find(']').map(|i| index + i) else {
                    current.push_str(&path[index..]);
                    break;
                };
                let inner = trim(&path[index + 1..close]);
                let inner = inner.strip_prefix(['\'', '"']).unwrap_or(inner);
                let inner = inner.strip_suffix(['\'', '"']).unwrap_or(inner);
                if !inner.is_empty() {
                    segments.push(inner.to_owned());
                }
                index = close;
            }
            _ => current.push(ch),
        }
        index += ch.len_utf8();
    }
    if !current.is_empty() {
        segments.push(current);
    }
    segments
}

/// A snake_case variable name for a picked path (`body.json.data.accessToken` →
/// `access_token`, `headers.x-request-id` → `x_request_id`, `tag.270[1]` → `tag_270`).
#[must_use]
pub fn suggest_variable_name(path: &str) -> String {
    let trimmed = trim(path);
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(tag) = trimmed.strip_prefix("tag.") {
        let tag = strip_trailing_index(tag);
        return if tag.is_empty() {
            String::new()
        } else {
            format!("tag_{tag}")
        };
    }
    let segments: Vec<String> = parse_path_segments(trimmed)
        .into_iter()
        .filter(|s| !s.bytes().all(|b| b.is_ascii_digit()))
        .collect();
    let leaf = segments.last().map_or(trimmed, String::as_str);
    snake_case(leaf)
}

/// `text.replace(/\[.*\]$/, '')`: from the first `[` on the last line, when it ends in `]`.
fn strip_trailing_index(text: &str) -> &str {
    if !text.ends_with(']') {
        return text;
    }
    let line_start = text
        .rfind(['\n', '\r', '\u{2028}', '\u{2029}'])
        .map_or(0, |i| {
            i + text[i..].chars().next().map_or(1, char::len_utf8)
        });
    match text[line_start..].find('[') {
        Some(open) if line_start + open < text.len() - 1 => &text[..line_start + open],
        _ => text,
    }
}

/// camelCase splits, non-alphanumeric runs as `_`, outer `_` trimmed, lower case.
fn snake_case(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut split = String::with_capacity(text.len() + 4);
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        let next = chars.get(index + 1).copied();
        if (ch.is_ascii_lowercase() || ch.is_ascii_digit())
            && next.is_some_and(|n| n.is_ascii_uppercase())
        {
            split.push(ch);
            split.push('_');
            split.push(next.unwrap_or_default());
            index += 2;
        } else {
            split.push(ch);
            index += 1;
        }
    }
    let mut out = String::with_capacity(split.len());
    let mut in_run = false;
    for ch in split.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            in_run = false;
        } else if !in_run {
            out.push('_');
            in_run = true;
        }
    }
    out.trim_matches('_').to_ascii_lowercase()
}
