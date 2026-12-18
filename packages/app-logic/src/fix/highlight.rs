//! Syntax tokens for the raw FIX editor. The tokens cover every input character
//! (`tokens.map(t => t.text).join('') === raw`), so a highlighted backdrop stays aligned
//! with the textarea above it. Offsets are UTF-16 code units, as the editor counts them.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::dictionary::{FieldDefinition, FixDictionary};
use super::parsed::format_field_value;
use super::session::is_admin_message_type;
use super::text::{format_message_name, is_digits, utf16_len};
use super::SESSION_ENVELOPE_TAGS;
use crate::js::number::{string_to_number, to_js_string};
use crate::js::{trim, trim_end, trim_start};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelimiterKind {
    Pipe,
    Soh,
    EscapedSoh,
    CaretSoh,
    Newline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenKind {
    Delimiter,
    Equals,
    Whitespace,
    TagMsgType,
    TagEnvelope,
    TagGroupCounter,
    TagSensitive,
    TagBody,
    TagCustom,
    ValueMsgType,
    ValueMsgTypeAdmin,
    ValueEnvelope,
    ValueGroupCount,
    ValueSensitive,
    ValueEnum,
    ValueNumber,
    ValueTemporal,
    ValueText,
    Variable,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    pub kind: TokenKind,
    pub text: String,
    pub start: usize,
    pub end: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delimiter_kind: Option<DelimiterKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_tag: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_raw_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub var_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_defined: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
}

impl Token {
    fn new(kind: TokenKind, text: &str) -> Self {
        Self {
            kind,
            text: text.to_owned(),
            start: 0,
            end: 0,
            delimiter_kind: None,
            field_tag: None,
            field_raw_value: None,
            var_name: None,
            is_defined: None,
            error_reason: None,
        }
    }

    fn field(mut self, tag: Option<f64>, raw_value: &str) -> Self {
        self.field_tag = tag;
        self.field_raw_value = Some(raw_value.to_owned());
        self
    }

    fn error(mut self, reason: Option<String>) -> Self {
        self.error_reason = reason;
        self
    }
}

const NUMERIC_TYPES: [&str; 11] = [
    "int",
    "float",
    "Price",
    "PriceOffset",
    "Amt",
    "Qty",
    "Percentage",
    "SeqNum",
    "Length",
    "NumInGroup",
    "DayOfMonth",
];
const TEMPORAL_TYPES: [&str; 6] = [
    "UTCTimestamp",
    "UTCDateOnly",
    "UTCDate",
    "UTCTimeOnly",
    "LocalMktDate",
    "MonthYear",
];

fn is_sensitive(tag: f64) -> bool {
    tag == 554.0 || tag == 925.0
}

fn is_envelope(tag: f64) -> bool {
    SESSION_ENVELOPE_TAGS.iter().any(|&t| f64::from(t) == tag)
}

/// The delimiter that starts at the front of `rest`, if any.
fn delimiter_at(rest: &str) -> Option<(DelimiterKind, usize)> {
    let bytes = rest.as_bytes();
    match bytes.first()? {
        b'|' => Some((DelimiterKind::Pipe, 1)),
        1 => Some((DelimiterKind::Soh, 1)),
        b'\r' if bytes.get(1) == Some(&b'\n') => Some((DelimiterKind::Newline, 2)),
        b'\r' | b'\n' => Some((DelimiterKind::Newline, 1)),
        b'\\' if rest.starts_with("\\x01") => Some((DelimiterKind::EscapedSoh, 4)),
        b'^' if rest.starts_with("^A") => Some((DelimiterKind::CaretSoh, 2)),
        _ => None,
    }
}

/// Tokenizes raw FIX text. `defined_variables` names the `{{VARIABLES}}` the active
/// environment defines; `None` means no environment, so none are defined.
#[must_use]
pub fn tokenize(
    raw: &str,
    dictionary: Option<&FixDictionary>,
    defined_variables: &HashSet<String>,
) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut msg_types_seen = 0;
    let mut segment_start = 0;
    let mut cursor = 0;
    while cursor < raw.len() {
        if let Some((kind, len)) = delimiter_at(&raw[cursor..]) {
            if cursor > segment_start {
                msg_types_seen = tokenize_segment(
                    &raw[segment_start..cursor],
                    dictionary,
                    defined_variables,
                    msg_types_seen,
                    &mut tokens,
                );
            }
            let mut token = Token::new(TokenKind::Delimiter, &raw[cursor..cursor + len]);
            token.delimiter_kind = Some(kind);
            tokens.push(token);
            cursor += len;
            segment_start = cursor;
        } else {
            cursor += raw[cursor..].chars().next().map_or(1, char::len_utf8);
        }
    }
    if raw.len() > segment_start {
        tokenize_segment(
            &raw[segment_start..],
            dictionary,
            defined_variables,
            msg_types_seen,
            &mut tokens,
        );
    }

    let mut offset = 0;
    for token in &mut tokens {
        token.start = offset;
        offset += utf16_len(&token.text);
        token.end = offset;
    }
    tokens
}

fn tokenize_segment(
    segment: &str,
    dictionary: Option<&FixDictionary>,
    defined_variables: &HashSet<String>,
    msg_types_seen: usize,
    tokens: &mut Vec<Token>,
) -> usize {
    let content = trim(segment);
    if content.is_empty() {
        tokens.push(Token::new(TokenKind::Whitespace, segment));
        return msg_types_seen;
    }
    let lead = segment.len() - trim_start(segment).len();
    let trail = segment.len() - trim_end(segment).len();
    if lead > 0 {
        tokens.push(Token::new(TokenKind::Whitespace, &segment[..lead]));
    }

    let mut seen = msg_types_seen;
    match content.find('=') {
        None | Some(0) => {
            let reason = if content.starts_with('=') {
                "FIX tag before \"=\" cannot be empty.".to_owned()
            } else {
                format!("Field \"{content}\" is missing '='.")
            };
            tokens.push(Token::new(TokenKind::Error, content).error(Some(reason)));
        }
        Some(eq) => {
            let tag_text = &content[..eq];
            let tag_trimmed = trim(tag_text);
            let value = &content[eq + 1..];
            if is_digits(tag_trimmed) {
                seen = field_tokens(
                    tag_text,
                    value,
                    string_to_number(tag_trimmed),
                    dictionary,
                    defined_variables,
                    seen,
                    tokens,
                );
            } else {
                tokens.push(
                    Token::new(TokenKind::Error, tag_text)
                        .error(Some(format!("Tag \"{tag_trimmed}\" must be numeric."))),
                );
                tokens.push(Token::new(TokenKind::Equals, "="));
                value_tokens(
                    value,
                    TokenKind::ValueText,
                    None,
                    value,
                    None,
                    defined_variables,
                    tokens,
                );
            }
        }
    }

    if trail > 0 {
        tokens.push(Token::new(
            TokenKind::Whitespace,
            &segment[segment.len() - trail..],
        ));
    }
    seen
}

fn field_tokens(
    tag_text: &str,
    value: &str,
    tag: f64,
    dictionary: Option<&FixDictionary>,
    defined_variables: &HashSet<String>,
    msg_types_seen: usize,
    tokens: &mut Vec<Token>,
) -> usize {
    let definition = dictionary.and_then(|d| d.field_by_number(tag));
    let is_msg_type = tag == 35.0;
    let mut seen = msg_types_seen;
    let mut duplicate = false;
    let mut empty = false;
    let mut admin = false;
    if is_msg_type {
        seen += 1;
        duplicate = seen > 1;
        let msg_type = trim(value);
        empty = msg_type.is_empty();
        if !empty {
            let category = dictionary
                .and_then(|d| d.message_by_msg_type(msg_type))
                .map(|m| m.category.as_str());
            admin = is_admin_message_type(msg_type) || category == Some("admin");
        }
    }

    let error = if duplicate {
        Some("Message contains more than one MsgType tag 35.")
    } else if empty {
        Some("MsgType (tag 35) cannot be empty.")
    } else if admin {
        Some("Administrative FIX messages are managed automatically by the session.")
    } else {
        None
    }
    .map(str::to_owned);

    let tag_kind = if duplicate || empty {
        TokenKind::Error
    } else {
        tag_kind(tag, definition, dictionary.is_some())
    };
    tokens.push(
        Token::new(tag_kind, tag_text)
            .field(Some(tag), value)
            .error(error.clone()),
    );
    tokens.push(Token::new(TokenKind::Equals, "=").field(Some(tag), value));

    let value_kind = if duplicate {
        TokenKind::Error
    } else if is_msg_type {
        if admin {
            TokenKind::ValueMsgTypeAdmin
        } else {
            TokenKind::ValueMsgType
        }
    } else {
        value_kind(tag, value, definition)
    };
    value_tokens(
        value,
        value_kind,
        Some(tag),
        value,
        error,
        defined_variables,
        tokens,
    );
    seen
}

fn tag_kind(tag: f64, definition: Option<&FieldDefinition>, has_dictionary: bool) -> TokenKind {
    if tag == 35.0 {
        TokenKind::TagMsgType
    } else if is_envelope(tag) {
        TokenKind::TagEnvelope
    } else if is_sensitive(tag) {
        TokenKind::TagSensitive
    } else if definition.is_some_and(FieldDefinition::group_counter) {
        TokenKind::TagGroupCounter
    } else if definition.is_some() || !has_dictionary {
        TokenKind::TagBody
    } else {
        TokenKind::TagCustom
    }
}

/// `/^-?\d+(?:\.\d+)?$/`
fn is_plain_number(text: &str) -> bool {
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    match unsigned.split_once('.') {
        Some((int, frac)) => is_digits(int) && is_digits(frac),
        None => is_digits(unsigned),
    }
}

fn value_kind(tag: f64, value: &str, definition: Option<&FieldDefinition>) -> TokenKind {
    if is_envelope(tag) {
        return TokenKind::ValueEnvelope;
    }
    if is_sensitive(tag) {
        return TokenKind::ValueSensitive;
    }
    if definition.is_some_and(FieldDefinition::group_counter) {
        return TokenKind::ValueGroupCount;
    }
    if let Some(definition) = definition.filter(|_| !value.is_empty()) {
        if definition.enum_value(value).is_some()
            || (definition.kind == "Boolean" && (value == "Y" || value == "N"))
        {
            return TokenKind::ValueEnum;
        }
        if TEMPORAL_TYPES.contains(&definition.kind.as_str()) {
            return TokenKind::ValueTemporal;
        }
        if NUMERIC_TYPES.contains(&definition.kind.as_str()) && is_plain_number(trim(value)) {
            return TokenKind::ValueNumber;
        }
    }
    TokenKind::ValueText
}

/// Splits `text` around `{{NAME}}` references (`/\{\{([A-Za-z0-9_]+)\}\}/g`): pieces of
/// plain text and variable names.
fn split_variables(text: &str) -> Vec<(&str, Option<&str>)> {
    let mut parts = Vec::new();
    let mut last = 0;
    let mut search = 0;
    while let Some(found) = text[search..].find("{{") {
        let open = search + found;
        let name_start = open + 2;
        let name_len = text[name_start..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        let close = name_start + name_len;
        if name_len > 0 && text[close..].starts_with("}}") {
            if open > last {
                parts.push((&text[last..open], None));
            }
            parts.push((&text[open..close + 2], Some(&text[name_start..close])));
            last = close + 2;
            search = last;
        } else {
            search = open + 1;
        }
    }
    if last < text.len() {
        parts.push((&text[last..], None));
    }
    parts
}

fn value_tokens(
    value: &str,
    kind: TokenKind,
    tag: Option<f64>,
    raw_value: &str,
    error: Option<String>,
    defined_variables: &HashSet<String>,
    tokens: &mut Vec<Token>,
) {
    for (text, variable) in split_variables(value) {
        let token = match variable {
            Some(name) => {
                let mut token = Token::new(TokenKind::Variable, text).field(tag, raw_value);
                token.var_name = Some(name.to_owned());
                token.is_defined = Some(defined_variables.contains(name));
                token
            }
            None => Token::new(kind, text)
                .field(tag, raw_value)
                .error(error.clone()),
        };
        tokens.push(token);
    }
}

/// The classes of a token's kind. Variables are styled by the shared variable highlighter.
#[must_use]
pub fn token_class_name(kind: TokenKind, delimiter: Option<DelimiterKind>) -> &'static str {
    match kind {
        TokenKind::Delimiter => match delimiter {
            Some(DelimiterKind::Soh | DelimiterKind::EscapedSoh | DelimiterKind::CaretSoh) => {
                "text-amber-400 bg-amber-950/65 ring-1 ring-inset ring-amber-800/60 rounded-[2px]"
            }
            _ => "text-zinc-600",
        },
        TokenKind::Equals => "text-zinc-600",
        TokenKind::Whitespace => "text-zinc-200",
        TokenKind::TagMsgType => "text-blue-400 font-semibold",
        TokenKind::ValueMsgType => "text-blue-200 font-semibold bg-blue-950/55 ring-1 ring-inset ring-blue-800/60 rounded-[2px]",
        TokenKind::ValueMsgTypeAdmin => "text-red-200 font-semibold bg-red-950/60 ring-1 ring-inset ring-red-800/70 rounded-[2px]",
        TokenKind::TagEnvelope => "text-sky-400/70",
        TokenKind::ValueEnvelope => "text-zinc-500",
        TokenKind::TagGroupCounter => "text-amber-400 font-semibold",
        TokenKind::ValueGroupCount => "text-amber-200 font-semibold",
        TokenKind::TagSensitive => "text-amber-400",
        TokenKind::ValueSensitive => "text-amber-300/80",
        TokenKind::TagBody => "text-cyan-400",
        TokenKind::TagCustom => "text-zinc-400",
        TokenKind::ValueEnum => "text-teal-300",
        TokenKind::ValueNumber => "text-sky-200",
        TokenKind::ValueTemporal => "text-indigo-300",
        TokenKind::ValueText => "text-zinc-100",
        TokenKind::Variable => "",
        TokenKind::Error => "text-red-300 bg-red-950/55 underline decoration-red-400/80 decoration-wavy underline-offset-2",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<f64>,
    pub name: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub is_envelope: bool,
    pub is_group_counter: bool,
    pub is_sensitive: bool,
    pub is_unknown_tag: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dictionary_version: Option<String>,
}

/// Tooltip data for a hovered field or syntax error.
#[must_use]
pub fn hover_info(
    tag: Option<f64>,
    raw_value: Option<&str>,
    error_reason: Option<&str>,
    dictionary: Option<&FixDictionary>,
) -> HoverInfo {
    let version = dictionary.map(|d| d.version().to_owned());
    let Some(tag) = tag.filter(|t| t.fract() == 0.0 && *t > 0.0) else {
        return HoverInfo {
            tag: None,
            name: "Invalid FIX Field".into(),
            kind: None,
            raw_value: raw_value.map(str::to_owned),
            value_label: None,
            enum_description: None,
            description: None,
            is_envelope: false,
            is_group_counter: false,
            is_sensitive: false,
            is_unknown_tag: false,
            error_reason: Some(
                error_reason
                    .filter(|r| !r.is_empty())
                    .unwrap_or("Malformed FIX field.")
                    .to_owned(),
            ),
            dictionary_version: version,
        };
    };

    let definition = dictionary.and_then(|d| d.field_by_number(tag));
    let mut value_label = None;
    let mut enum_description = None;
    if let (Some(value), Some(dictionary)) = (raw_value.filter(|v| !v.is_empty()), dictionary) {
        if tag == 35.0 {
            value_label = dictionary
                .message_by_msg_type(value)
                .map(|m| format_message_name(&m.name));
        } else {
            let formatted = format_field_value(dictionary, definition, value);
            if formatted.is_enum && formatted.label.as_deref().is_some_and(|l| !l.is_empty()) {
                value_label = formatted.label;
                enum_description = formatted.enum_description;
            }
        }
    }

    let tag_text = to_js_string(tag);
    HoverInfo {
        tag: Some(tag),
        name: match (definition, dictionary) {
            (Some(d), _) if !d.name.is_empty() => d.name.clone(),
            (_, Some(_)) => format!("Custom tag {tag_text}"),
            _ => format!("Tag {tag_text}"),
        },
        kind: definition.map(|d| d.kind.clone()),
        raw_value: raw_value.map(str::to_owned),
        value_label,
        enum_description,
        description: definition.and_then(|d| d.description.clone()),
        is_envelope: is_envelope(tag),
        is_group_counter: definition.is_some_and(FieldDefinition::group_counter),
        is_sensitive: is_sensitive(tag),
        is_unknown_tag: dictionary.is_some() && definition.is_none(),
        error_reason: error_reason.map(str::to_owned),
        dictionary_version: version,
    }
}

/// Whether the trimmed text has fields on several lines.
#[must_use]
pub fn is_multiline(raw: &str) -> bool {
    trim(raw).contains('\n')
}

/// The non-empty `tag=value` parts between any FIX delimiters, trimmed.
fn split_parts(raw: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut cursor = 0;
    while cursor < raw.len() {
        if let Some((_, len)) = delimiter_at(&raw[cursor..]) {
            parts.push(&raw[start..cursor]);
            cursor += len;
            start = cursor;
        } else {
            cursor += raw[cursor..].chars().next().map_or(1, char::len_utf8);
        }
    }
    parts.push(&raw[start..]);
    parts
        .into_iter()
        .map(trim)
        .filter(|p| !p.is_empty())
        .collect()
}

/// Any FIX delimiters as one `|`-delimited line.
#[must_use]
pub fn as_single_line(raw: &str) -> String {
    split_parts(raw).join("|")
}

/// Any FIX delimiters as one `tag=value` per line.
#[must_use]
pub fn as_multiline(raw: &str) -> String {
    split_parts(raw).join("\n")
}

pub const RAW_MIN_HEIGHT_PX: f64 = 58.0;
pub const RAW_SINGLE_MAX_HEIGHT_PX: f64 = 168.0;
pub const RAW_MULTILINE_MAX_HEIGHT_PX: f64 = 240.0;

/// The auto-growing raw editor's height, clamped.
#[must_use]
pub fn raw_editor_height(measured: f64, multiline: bool) -> f64 {
    let max = if multiline {
        RAW_MULTILINE_MAX_HEIGHT_PX
    } else {
        RAW_SINGLE_MAX_HEIGHT_PX
    };
    let measured = if measured.is_finite() {
        measured.ceil()
    } else {
        RAW_MIN_HEIGHT_PX
    };
    RAW_MIN_HEIGHT_PX.max(max.min(measured))
}
