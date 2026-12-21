//! A JSON value with JavaScript object semantics, and `JSON.stringify`.
//!
//! JavaScript objects keep array-index keys (`"0"`, `"200"`) first in ascending order and
//! all other keys in insertion order; a repeated key keeps its first position and takes the
//! last value. OpenAPI documents rely on that order (paths, response codes), and bodies the
//! UI pretty-prints must come out byte-for-byte as `JSON.stringify(JSON.parse(x), null, 2)`.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;

use serde::de::{self, Deserialize, DeserializeOwned, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{Serialize, SerializeMap, SerializeSeq, Serializer};

use super::number::to_js_string;

/// A JSON value whose objects iterate in JavaScript property order.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Value {
    #[default]
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Object),
}

/// A map with JavaScript object property order: array-index keys first in ascending order,
/// then other keys in insertion order. A repeated key keeps its position, takes the value.
///
/// Index keys live in their own sorted list (found by binary search) and other keys in
/// insertion order, with a hash index once an object grows past a few dozen keys, so
/// building an object stays linear in its size like a JavaScript object.
#[derive(Debug, Clone)]
pub struct JsMap<V> {
    indexed: Vec<(u32, String, V)>,
    named: Vec<(String, V)>,
    /// Position in `named` by key; built once `named` grows past [`LOOKUP_FROM`].
    lookup: Option<HashMap<String, usize>>,
}

/// Below this many named keys a linear scan is faster than hashing.
const LOOKUP_FROM: usize = 32;

/// An ordered JSON object.
pub type Object = JsMap<Value>;

impl<V> Default for JsMap<V> {
    fn default() -> Self {
        Self {
            indexed: Vec::new(),
            named: Vec::new(),
            lookup: None,
        }
    }
}

impl<V: PartialEq> PartialEq for JsMap<V> {
    fn eq(&self, other: &Self) -> bool {
        self.indexed == other.indexed && self.named == other.named
    }
}

/// The numeric value of an array-index key (`"0"`, `"42"`, but not `"01"` or `"4294967295"`).
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: u64 = key.parse().ok()?;
    (n < u64::from(u32::MAX)).then_some(n as u32)
}

/// Where a key is, or would go.
enum Slot {
    Indexed(Result<usize, usize>),
    Named(Option<usize>),
}

impl<V> JsMap<V> {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn slot(&self, key: &str) -> Slot {
        match array_index(key) {
            Some(n) => Slot::Indexed(self.indexed.binary_search_by_key(&n, |(i, _, _)| *i)),
            None => Slot::Named(match &self.lookup {
                Some(lookup) => lookup.get(key).copied(),
                None => self.named.iter().position(|(k, _)| k == key),
            }),
        }
    }

    /// Sets `key` like a JavaScript property assignment.
    pub fn insert(&mut self, key: impl Into<String>, value: V) {
        let key = key.into();
        match self.slot(&key) {
            Slot::Indexed(Ok(at)) => self.indexed[at].2 = value,
            Slot::Indexed(Err(at)) => {
                let n = array_index(&key).unwrap_or_default();
                self.indexed.insert(at, (n, key, value));
            }
            Slot::Named(Some(at)) => self.named[at].1 = value,
            Slot::Named(None) => {
                if let Some(lookup) = &mut self.lookup {
                    lookup.insert(key.clone(), self.named.len());
                }
                self.named.push((key, value));
                if self.lookup.is_none() && self.named.len() > LOOKUP_FROM {
                    self.rebuild_lookup();
                }
            }
        }
    }

    fn rebuild_lookup(&mut self) {
        self.lookup = Some(
            self.named
                .iter()
                .enumerate()
                .map(|(i, (k, _))| (k.clone(), i))
                .collect(),
        );
    }

    #[must_use]
    pub fn get(&self, key: &str) -> Option<&V> {
        match self.slot(key) {
            Slot::Indexed(Ok(at)) => Some(&self.indexed[at].2),
            Slot::Named(Some(at)) => Some(&self.named[at].1),
            _ => None,
        }
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        match self.slot(key) {
            Slot::Indexed(Ok(at)) => Some(&mut self.indexed[at].2),
            Slot::Named(Some(at)) => Some(&mut self.named[at].1),
            _ => None,
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        match self.slot(key) {
            Slot::Indexed(Ok(at)) => Some(self.indexed.remove(at).2),
            Slot::Named(Some(at)) => {
                let (_, value) = self.named.remove(at);
                if self.lookup.is_some() {
                    self.rebuild_lookup();
                }
                Some(value)
            }
            _ => None,
        }
    }

    #[must_use]
    pub fn contains_key(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.indexed
            .iter()
            .map(|(_, k, v)| (k, v))
            .chain(self.named.iter().map(|(k, v)| (k, v)))
    }

    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.iter().map(|(k, _)| k)
    }

    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.iter().map(|(_, v)| v)
    }

    /// The value at a position in property order.
    #[must_use]
    pub fn value_at(&self, index: usize) -> Option<&V> {
        match index.checked_sub(self.indexed.len()) {
            None => self.indexed.get(index).map(|(_, _, v)| v),
            Some(i) => self.named.get(i).map(|(_, v)| v),
        }
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.indexed.len() + self.named.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl<V> FromIterator<(String, V)> for JsMap<V> {
    fn from_iter<I: IntoIterator<Item = (String, V)>>(iter: I) -> Self {
        let mut map = JsMap::new();
        for (k, v) in iter {
            map.insert(k, v);
        }
        map
    }
}

impl From<&str> for Value {
    fn from(value: &str) -> Self {
        Value::String(value.to_owned())
    }
}

impl From<String> for Value {
    fn from(value: String) -> Self {
        Value::String(value)
    }
}

impl From<bool> for Value {
    fn from(value: bool) -> Self {
        Value::Bool(value)
    }
}

impl From<f64> for Value {
    fn from(value: f64) -> Self {
        Value::Number(value)
    }
}

impl From<Object> for Value {
    fn from(value: Object) -> Self {
        Value::Object(value)
    }
}

impl From<Vec<Value>> for Value {
    fn from(value: Vec<Value>) -> Self {
        Value::Array(value)
    }
}

impl Value {
    #[must_use]
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(s) => Some(s),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Number(n) => Some(*n),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_array(&self) -> Option<&Vec<Value>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_object(&self) -> Option<&Object> {
        match self {
            Value::Object(o) => Some(o),
            _ => None,
        }
    }

    pub fn as_object_mut(&mut self) -> Option<&mut Object> {
        match self {
            Value::Object(o) => Some(o),
            _ => None,
        }
    }

    #[must_use]
    pub fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }

    /// `value?.[key]` on an object; `None` for anything else.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.as_object().and_then(|o| o.get(key))
    }

    /// JavaScript truthiness.
    #[must_use]
    pub fn is_truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Number(n) => *n != 0.0 && !n.is_nan(),
            Value::String(s) => !s.is_empty(),
            Value::Array(_) | Value::Object(_) => true,
        }
    }

    /// `typeof`-style name used in messages.
    #[must_use]
    pub fn type_name(&self) -> &'static str {
        match self {
            Value::Null => "null",
            Value::Bool(_) => "boolean",
            Value::Number(_) => "number",
            Value::String(_) => "string",
            Value::Array(_) => "array",
            Value::Object(_) => "object",
        }
    }
}

impl Value {
    /// `String(value)`.
    #[must_use]
    pub fn to_display(&self) -> String {
        match self {
            Value::Null => "null".to_owned(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => to_js_string(*n),
            Value::String(s) => s.clone(),
            // `Array.prototype.toString` joins items, printing null as empty.
            Value::Array(items) => items
                .iter()
                .map(|v| {
                    if v.is_null() {
                        String::new()
                    } else {
                        v.to_display()
                    }
                })
                .collect::<Vec<_>>()
                .join(","),
            Value::Object(_) => "[object Object]".to_owned(),
        }
    }

    /// `typeof value === 'object' && value !== null` (arrays included).
    #[must_use]
    pub fn is_object_like(&self) -> bool {
        matches!(self, Value::Object(_) | Value::Array(_))
    }

    /// `Object.entries(value)`: object properties, array indices or string characters.
    #[must_use]
    pub fn entries(&self) -> Vec<(String, &Value)> {
        match self {
            Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), v)).collect(),
            Value::Array(a) => a
                .iter()
                .enumerate()
                .map(|(i, v)| (i.to_string(), v))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// `value[key]` for objects and arrays (index keys); `None` when absent.
    #[must_use]
    pub fn member(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(o) => o.get(key),
            Value::Array(a) => key
                .parse::<usize>()
                .ok()
                .filter(|_| array_index(key).is_some())
                .and_then(|i| a.get(i)),
            _ => None,
        }
    }

    /// The string value when this is a non-empty string.
    #[must_use]
    pub fn non_empty_str(&self) -> Option<&str> {
        self.as_str().filter(|s| !s.is_empty())
    }
}

/// `JSON.parse`. The error text is for display only.
pub fn parse(text: &str) -> Result<Value, String> {
    from_str(text)
}

/// The deepest nesting of arrays and objects [`from_str`] accepts. `JSON.parse` takes far
/// deeper input; this bound keeps the recursive Rust code that reads and writes values well
/// inside the 1 MiB WebAssembly stack. In the release build 2,000 levels still fit through
/// the deepest bridge paths and 3,000 overflowed (which breaks the module for every later
/// call), so 512 leaves about 4x headroom.
pub const MAX_DEPTH: usize = 512;

/// Deserializes JSON that `JSON.parse` would accept (up to [`MAX_DEPTH`] levels).
///
/// Unlike `serde_json::from_str` it does not stop at 128 levels, and a `\u` escape of an
/// unpaired UTF-16 surrogate (valid JSON, and what `JSON.stringify` writes for one) reads as
/// U+FFFD, the same character a JavaScript string with that unit becomes when it is passed
/// to WebAssembly, instead of failing the whole document.
pub fn from_str<T: DeserializeOwned>(text: &str) -> Result<T, String> {
    let text = prepare(text)?;
    let mut de = serde_json::Deserializer::from_str(&text);
    de.disable_recursion_limit();
    let value = T::deserialize(&mut de).map_err(|e| e.to_string())?;
    de.end().map_err(|e| e.to_string())?;
    Ok(value)
}

/// Checks nesting depth and replaces escapes of unpaired surrogates with `\uFFFD`.
fn prepare(text: &str) -> Result<Cow<'_, str>, String> {
    let bytes = text.as_bytes();
    let hex4 = |at: usize| -> Option<u16> {
        let digits = bytes.get(at..at + 4)?;
        let digits = std::str::from_utf8(digits).ok()?;
        u16::from_str_radix(digits, 16).ok()
    };
    let is_high = |u: u16| (0xD800..0xDC00).contains(&u);
    let is_low = |u: u16| (0xDC00..0xE000).contains(&u);
    let mut out: Option<String> = None;
    let mut copied = 0;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut i = 0;
    while i < bytes.len() {
        match (in_string, bytes[i]) {
            (true, b'"') => in_string = false,
            (true, b'\\') => {
                let unit = (bytes.get(i + 1) == Some(&b'u'))
                    .then(|| hex4(i + 2))
                    .flatten();
                match unit {
                    Some(u) if is_high(u) => {
                        let paired = bytes.get(i + 6..i + 8) == Some(b"\\u".as_slice())
                            && hex4(i + 8).is_some_and(is_low);
                        if paired {
                            i += 12;
                        } else {
                            let buf = out.get_or_insert_with(|| String::with_capacity(text.len()));
                            buf.push_str(&text[copied..i]);
                            buf.push_str("\\uFFFD");
                            i += 6;
                            copied = i;
                        }
                    }
                    Some(u) if is_low(u) => {
                        let buf = out.get_or_insert_with(|| String::with_capacity(text.len()));
                        buf.push_str(&text[copied..i]);
                        buf.push_str("\\uFFFD");
                        i += 6;
                        copied = i;
                    }
                    Some(_) => i += 6,
                    None => i += 2,
                }
                continue;
            }
            (true, _) => {}
            (false, b'"') => in_string = true,
            (false, b'[' | b'{') => {
                depth += 1;
                if depth > MAX_DEPTH {
                    return Err(format!(
                        "JSON nested deeper than {MAX_DEPTH} levels is not supported"
                    ));
                }
            }
            (false, b']' | b'}') => depth = depth.saturating_sub(1),
            (false, _) => {}
        }
        i += 1;
    }
    Ok(match out {
        Some(mut buf) => {
            buf.push_str(&text[copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(text),
    })
}

/// `JSON.stringify(value)` (no indentation).
#[must_use]
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_value(&mut out, value, None, "");
    out
}

/// `JSON.stringify(value, null, indent)`.
#[must_use]
pub fn stringify_pretty(value: &Value, indent: &str) -> String {
    let mut out = String::new();
    write_value(&mut out, value, (!indent.is_empty()).then_some(indent), "");
    out
}

/// A JSON string literal, as `JSON.stringify(text)` writes it.
#[must_use]
pub fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    write_string(&mut out, text);
    out
}

fn write_string(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_value(out: &mut String, value: &Value, indent: Option<&str>, current: &str) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if n.is_finite() {
                out.push_str(&to_js_string(*n));
            } else {
                out.push_str("null");
            }
        }
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            let inner = indent.map(|i| format!("{current}{i}"));
            for (n, item) in items.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if let Some(inner) = &inner {
                    out.push('\n');
                    out.push_str(inner);
                }
                write_value(out, item, indent, inner.as_deref().unwrap_or(""));
            }
            if indent.is_some() {
                out.push('\n');
                out.push_str(current);
            }
            out.push(']');
        }
        Value::Object(object) => {
            if object.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push('{');
            let inner = indent.map(|i| format!("{current}{i}"));
            for (n, (key, item)) in object.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if let Some(inner) = &inner {
                    out.push('\n');
                    out.push_str(inner);
                }
                write_string(out, key);
                out.push(':');
                if indent.is_some() {
                    out.push(' ');
                }
                write_value(out, item, indent, inner.as_deref().unwrap_or(""));
            }
            if indent.is_some() {
                out.push('\n');
                out.push_str(current);
            }
            out.push('}');
        }
    }
}

impl Serialize for Value {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Value::Null => serializer.serialize_unit(),
            Value::Bool(b) => serializer.serialize_bool(*b),
            Value::Number(n) => {
                // Whole numbers go out without a fraction, as JavaScript prints them.
                if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
                    serializer.serialize_i64(*n as i64)
                } else {
                    serializer.serialize_f64(*n)
                }
            }
            Value::String(s) => serializer.serialize_str(s),
            Value::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Value::Object(object) => {
                let mut map = serializer.serialize_map(Some(object.len()))?;
                for (k, v) in object.iter() {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

impl<V: Serialize> Serialize for JsMap<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.len()))?;
        for (k, v) in self.iter() {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

struct JsMapVisitor<V>(std::marker::PhantomData<V>);

impl<'de, V: Deserialize<'de>> Visitor<'de> for JsMapVisitor<V> {
    type Value = JsMap<V>;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("an object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<JsMap<V>, A::Error> {
        let mut map = JsMap::new();
        while let Some((k, v)) = access.next_entry::<String, V>()? {
            map.insert(k, v);
        }
        Ok(map)
    }
}

impl<'de, V: Deserialize<'de>> Deserialize<'de> for JsMap<V> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<JsMap<V>, D::Error> {
        d.deserialize_map(JsMapVisitor(std::marker::PhantomData))
    }
}

struct ValueVisitor;

impl<'de> Visitor<'de> for ValueVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }

    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
        Ok(Value::Number(v as f64))
    }

    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
        Ok(Value::Number(v as f64))
    }

    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        Ok(Value::Number(v))
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.to_owned()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }

    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_none<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_some<D: Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
        Deserialize::deserialize(d)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut object = Object::new();
        while let Some((k, v)) = map.next_entry::<String, Value>()? {
            object.insert(k, v);
        }
        Ok(Value::Object(object))
    }
}

impl<'de> Deserialize<'de> for Value {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
        d.deserialize_any(ValueVisitor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pretty_prints_like_json_stringify() {
        let v =
            parse(r#"{"name":"Jane","age":3,"tags":[],"o":{},"n":[1,2.50,{"a":null}]}"#).unwrap();
        assert_eq!(
            stringify_pretty(&v, "  "),
            "{\n  \"name\": \"Jane\",\n  \"age\": 3,\n  \"tags\": [],\n  \"o\": {},\n  \"n\": [\n    1,\n    2.5,\n    {\n      \"a\": null\n    }\n  ]\n}"
        );
        assert_eq!(
            stringify(&v),
            r#"{"name":"Jane","age":3,"tags":[],"o":{},"n":[1,2.5,{"a":null}]}"#
        );
    }

    #[test]
    fn keeps_javascript_property_order() {
        let v = parse(r#"{"b":1,"200":2,"a":3,"10":4,"01":5,"b":6}"#).unwrap();
        assert_eq!(stringify(&v), r#"{"10":4,"200":2,"b":6,"a":3,"01":5}"#);
    }

    #[test]
    fn escapes_strings_like_json_stringify() {
        assert_eq!(
            quote("a\"b\\c\n\u{1}\u{7f}é"),
            "\"a\\\"b\\\\c\\n\\u0001\u{7f}é\""
        );
        let v = parse(r#""\u0041\/""#).unwrap();
        assert_eq!(stringify(&v), r#""A/""#);
    }

    #[test]
    fn numbers_round_trip_through_serde_without_fractions() {
        let v = parse("[1, 1.0, 1e3, 0.5]").unwrap();
        assert_eq!(serde_json::to_string(&v).unwrap(), "[1,1,1000,0.5]");
        assert_eq!(stringify(&v), "[1,1,1000,0.5]");
    }

    #[test]
    fn rejects_invalid_json() {
        assert!(parse("{a:1}").is_err());
        assert!(parse("{{ID}}").is_err());
        assert!(parse("[1] x").is_err());
        assert!(parse(r#"["\ud800"#).is_err());
    }

    fn nested(depth: usize) -> String {
        format!(
            "{}0{}",
            r#"{"a":["#.repeat(depth / 2),
            "]}".repeat(depth / 2)
        )
    }

    #[test]
    fn reads_nesting_past_serde_default_up_to_the_limit() {
        let deep = nested(MAX_DEPTH);
        let value = parse(&deep).unwrap();
        assert_eq!(stringify(&value), deep);
        let error = parse(&nested(MAX_DEPTH + 2)).unwrap_err();
        assert!(
            error.contains(&format!("deeper than {MAX_DEPTH}")),
            "{error}"
        );
        // Brackets inside strings do not count.
        let text = format!(r#"["{}"]"#, "[".repeat(5000));
        assert!(parse(&text).is_ok());
    }

    #[test]
    fn reads_unpaired_surrogate_escapes_as_replacement_characters() {
        let read = |text: &str| parse(text).unwrap().as_array().unwrap()[0].clone();
        assert_eq!(read(r#"["a\ud800b"]"#), Value::from("a\u{FFFD}b"));
        assert_eq!(read(r#"["\udc00"]"#), Value::from("\u{FFFD}"));
        assert_eq!(
            read(r#"["\ud800\ud800\udc00"]"#),
            Value::from("\u{FFFD}\u{10000}")
        );
        assert_eq!(read(r#"["\ud83d\ude00"]"#), Value::from("\u{1F600}"));
        // An escaped backslash followed by "ud800" is plain text, not an escape.
        assert_eq!(read(r#"["\\ud800"]"#), Value::from("\\ud800"));
        let object = parse(r#"{"k\ud800":1}"#).unwrap();
        assert!(object.get("k\u{FFFD}").is_some());
    }

    #[test]
    fn large_objects_keep_order_and_find_keys() {
        let mut map: Object = JsMap::new();
        for i in 0..100 {
            map.insert(format!("k{i}"), Value::from(f64::from(i)));
        }
        map.insert("7", Value::from("seven"));
        map.insert("k5", Value::from("five"));
        map.insert("3", Value::from("three"));
        assert_eq!(map.len(), 102);
        assert_eq!(
            map.keys().take(4).cloned().collect::<Vec<_>>(),
            ["3", "7", "k0", "k1"]
        );
        assert_eq!(map.get("k5"), Some(&Value::from("five")));
        assert_eq!(map.value_at(7), Some(&Value::from("five")));
        assert_eq!(map.get("7"), Some(&Value::from("seven")));
        assert_eq!(map.remove("k1"), Some(Value::from(1.0)));
        assert_eq!(map.get("k99"), Some(&Value::from(99.0)));
        assert!(map.get("k1").is_none());
        map.insert("k1", Value::Null);
        assert_eq!(map.keys().last().map(String::as_str), Some("k1"));
        assert_eq!(map.remove("3"), Some(Value::from("three")));
        assert_eq!(map.keys().next().map(String::as_str), Some("7"));

        let text = format!(
            "{{{}}}",
            (0..50_000)
                .map(|i| format!(r#""key{i}":{i}"#))
                .collect::<Vec<_>>()
                .join(",")
        );
        let object = parse(&text).unwrap();
        assert_eq!(object.get("key49999"), Some(&Value::from(49_999.0)));
        assert_eq!(stringify(&object), text);
    }
}
