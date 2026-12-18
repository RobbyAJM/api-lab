//! Workflow logic that produces values for the desktop UI: run history payloads and
//! summaries, console labels and variable rows, persistent variable rules and the
//! variable catalog, extractor path suggestions and canvas auto-layout. Inputs are the UI's own JSON, read with JavaScript semantics
//! (truthiness, `String(value)`, `??`), so missing and `null` stay distinct.
//!
//! Functions that return views of the caller's objects (timeline groups, definition
//! updates) stay in TypeScript, where object identity is kept.

pub mod console;
pub mod extractor;
pub mod history;
pub mod layout;
pub mod variables;

#[cfg(test)]
mod tests;

use std::cmp::Ordering;

use crate::js::json::Value;
use crate::js::trim;

/// `value[key]` on an object (`None` when absent or not an object).
fn get<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|v| v.get(key))
}

/// JavaScript truthiness of an optional value (absent is `undefined`).
fn truthy(value: Option<&Value>) -> bool {
    value.is_some_and(Value::is_truthy)
}

/// The value when it is a string.
fn string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// The value when it is a non-empty string (a truthy string).
fn non_empty(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::non_empty_str)
}

/// The value when `typeof value === 'number'`.
fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64)
}

/// `${value}` in a template literal.
fn display(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), Value::to_display)
}

/// `a ?? b` for optional values: `null` and absent fall through.
fn coalesce<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    match a {
        Some(v) if !v.is_null() => Some(v),
        _ => b,
    }
}

/// `value.trim()` for strings; other values are not trimmed.
fn trimmed(value: Option<&Value>) -> Option<&str> {
    string(value).map(trim)
}

/// `String.prototype.toUpperCase`.
fn upper(text: &str) -> String {
    text.to_uppercase()
}

/// Compares strings by UTF-16 code units, like JavaScript's default `sort()`.
fn compare_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `text.slice(0, units)` in UTF-16 units, without splitting a surrogate pair.
fn slice_utf16(text: &str, units: usize) -> &str {
    let mut count = 0;
    for (index, ch) in text.char_indices() {
        count += ch.len_utf16();
        if count > units {
            return &text[..index];
        }
    }
    text
}

/// `Array.prototype.join(separator)`: `null` items print as empty.
fn join_values(items: &[Value], separator: &str) -> String {
    items
        .iter()
        .map(|v| {
            if v.is_null() {
                String::new()
            } else {
                v.to_display()
            }
        })
        .collect::<Vec<_>>()
        .join(separator)
}
