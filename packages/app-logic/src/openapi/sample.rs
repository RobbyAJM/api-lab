//! Sample values for request bodies and parameters, from schemas and from the
//! "Specification" field lists.

use std::collections::HashSet;

use crate::js::json::{self, Object, Value};
use crate::js::uri::encode_uri_component;

use super::schema::resolve_ref;
use super::types::{SwaggerEndpointSpecification, SwaggerFieldSummary};

/// Lowercased name with `-` and `_` removed, for the name heuristics.
fn heuristic_name(name: Option<&str>) -> String {
    name.unwrap_or("").to_lowercase().replace(['-', '_'], "")
}

/// A plausible string for a property name or format.
#[must_use]
pub fn generate_smart_string_sample(
    property_name: Option<&str>,
    format: Option<&str>,
    enum_values: Option<&[Value]>,
) -> Value {
    if let Some(first) = enum_values.and_then(<[Value]>::first) {
        return Value::String(first.to_display());
    }
    let prop = heuristic_name(property_name);
    let has = |needle: &str| prop.contains(needle);
    let text = if format == Some("date-time") {
        "2026-10-30T12:00:00Z"
    } else if format == Some("date") {
        "2026-10-30"
    } else if format == Some("email") || has("email") {
        "user@example.com"
    } else if matches!(format, Some("uri" | "url"))
        || ["url", "uri", "link", "avatar", "website"]
            .iter()
            .any(|n| has(n))
    {
        "https://example.com/api"
    } else if format == Some("uuid") || has("uuid") {
        "123e4567-e89b-12d3-a456-426614174000"
    } else if has("phone") || has("mobile") {
        "+15550199"
    } else if ["password", "secret", "token", "apikey"]
        .iter()
        .any(|n| has(n))
    {
        "secret_token_123"
    } else if has("firstname") {
        "Jane"
    } else if has("lastname") {
        "Doe"
    } else if has("username") {
        "janedoe"
    } else if prop.ends_with("name") {
        "Sample Name"
    } else if has("title") {
        "Sample Title"
    } else if ["description", "summary", "content", "text"]
        .iter()
        .any(|n| has(n))
    {
        "Sample description text"
    } else if prop.ends_with("id") {
        "id_1001"
    } else if has("city") {
        "San Francisco"
    } else if has("country") {
        "United States"
    } else if has("zip") || has("postal") {
        "94103"
    } else if has("address") {
        "123 Market Street"
    } else if matches!(format, Some("byte" | "binary")) {
        "sample.txt"
    } else {
        return Value::String(match property_name.filter(|n| !n.is_empty()) {
            Some(name) => format!("{name}_sample"),
            None => "sample_value".to_owned(),
        });
    };
    Value::from(text)
}

/// A plausible number for a property name (`type`/`format` decide integer vs. decimal).
#[must_use]
pub fn generate_smart_number_sample(
    property_name: Option<&str>,
    kind: Option<&str>,
    format: Option<&str>,
    enum_values: Option<&[Value]>,
) -> Value {
    if let Some(Value::Number(first)) = enum_values.and_then(<[Value]>::first) {
        return Value::Number(*first);
    }
    let prop = heuristic_name(property_name);
    let has = |needle: &str| prop.contains(needle);
    let n = if has("page") {
        1.0
    } else if has("limit") || has("size") {
        20.0
    } else if has("status") || has("code") {
        200.0
    } else if has("port") {
        8080.0
    } else if has("year") {
        2026.0
    } else if has("month") {
        10.0
    } else if has("day") {
        30.0
    } else if ["count", "quantity", "total", "qty"].iter().any(|n| has(n)) {
        5.0
    } else if ["price", "amount", "cost", "fee", "balance", "rate"]
        .iter()
        .any(|n| has(n))
    {
        49.99
    } else if has("lat") {
        37.7749
    } else if has("lng") || has("lon") {
        -122.4194
    } else if prop.ends_with("id") {
        1001.0
    } else if kind == Some("integer") || matches!(format, Some("int32" | "int64")) {
        100.0
    } else {
        42.5
    };
    Value::Number(n)
}

/// `false` for names that suggest a negative flag, otherwise `true`.
#[must_use]
pub fn generate_smart_boolean_sample(property_name: Option<&str>) -> bool {
    let prop = property_name.unwrap_or("").to_lowercase();
    !(prop.contains("delete") || prop.contains("disable") || prop.contains("archived"))
}

/// Generates a sample JSON value from a schema. `visited` breaks recursive `$ref`s.
#[must_use]
pub fn generate_sample_from_schema(
    schema: &Value,
    root: &Value,
    visited: &HashSet<String>,
    depth: usize,
    property_name: Option<&str>,
) -> Value {
    if !schema.is_truthy() || depth > 8 {
        return Value::Null;
    }
    let child = |sub: &Value, name: Option<&str>| {
        generate_sample_from_schema(sub, root, visited, depth + 1, name)
    };

    if let Some(reference) = schema.get("$ref").and_then(Value::non_empty_str) {
        if visited.contains(reference) {
            return Value::Object(Object::new());
        }
        let Some(resolved) = resolve_ref(reference, root).filter(|r| r.is_truthy()) else {
            return Value::Object(Object::new());
        };
        let mut next = visited.clone();
        next.insert(reference.to_owned());
        return generate_sample_from_schema(resolved, root, &next, depth + 1, property_name);
    }

    if let Some(all_of) = schema.get("allOf").and_then(Value::as_array) {
        let mut merged = Object::new();
        for sub in all_of {
            if let Value::Object(sample) = child(sub, property_name) {
                for (k, v) in sample.iter() {
                    merged.insert(k.clone(), v.clone());
                }
            }
        }
        if let Some(properties) = schema
            .get("properties")
            .filter(|p| p.is_truthy() && p.is_object_like())
        {
            for (name, prop) in properties.entries() {
                let sample = child(prop, Some(&name));
                merged.insert(name, sample);
            }
        }
        return Value::Object(merged);
    }

    for key in ["oneOf", "anyOf"] {
        if let Some(first) = schema
            .get(key)
            .and_then(Value::as_array)
            .and_then(|b| b.first())
        {
            return child(first, property_name);
        }
    }

    // OpenAPI 3.1 type arrays: the first non-null type.
    let kind: Option<&Value> = match schema.get("type") {
        Some(Value::Array(types)) => {
            let found = types.iter().find(|t| t.as_str() != Some("null"));
            found.filter(|t| t.is_truthy()).or_else(|| types.first())
        }
        other => other,
    };
    let kind_str = kind.and_then(Value::as_str);

    if let Some(example) = schema.get("example") {
        return example.clone();
    }
    if let Some(default) = schema.get("default") {
        return default.clone();
    }

    let additional = schema.get("additionalProperties").filter(|a| a.is_truthy());
    if kind_str == Some("object")
        || schema.get("properties").is_some_and(Value::is_truthy)
        || additional.is_some()
    {
        let mut obj = Object::new();
        if let Some(properties) = schema.get("properties").filter(|p| p.is_truthy()) {
            for (name, prop) in properties.entries() {
                let sample = child(prop, Some(&name));
                obj.insert(name, sample);
            }
        }
        if obj.is_empty() {
            if let Some(additional) = additional {
                let value = if additional.is_object_like() {
                    child(additional, Some("sample_key"))
                } else {
                    Value::from("sample_value")
                };
                obj.insert("sample_key", value);
            }
        }
        return Value::Object(obj);
    }

    let items = schema.get("items").filter(|i| i.is_truthy());
    if kind_str == Some("array") || items.is_some() {
        return Value::Array(match items {
            Some(items) => match child(items, property_name) {
                Value::Null => Vec::new(),
                sample => vec![sample],
            },
            None => Vec::new(),
        });
    }

    let format = schema.get("format").and_then(Value::as_str);
    let enum_values = schema
        .get("enum")
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    match kind_str {
        Some("string") => return generate_smart_string_sample(property_name, format, enum_values),
        Some("integer" | "number") => {
            return generate_smart_number_sample(property_name, kind_str, format, enum_values)
        }
        Some("boolean") => return Value::Bool(generate_smart_boolean_sample(property_name)),
        _ => {}
    }
    if let Some(first) = enum_values.and_then(<[Value]>::first) {
        return first.clone();
    }
    generate_smart_string_sample(property_name, None, None)
}

/// `application/x-www-form-urlencoded` text for a sample object.
#[must_use]
pub fn serialize_form_sample(sample: &Value) -> String {
    if !sample.is_truthy() || !sample.is_object_like() {
        return String::new();
    }
    let mut entries = Vec::new();
    for (key, value) in sample.entries() {
        let key = encode_uri_component(&key);
        match value {
            Value::Null => {}
            Value::Array(items) => {
                for item in items {
                    let text = if item.is_null() {
                        String::new()
                    } else {
                        item.to_display()
                    };
                    entries.push(format!("{key}={}", encode_uri_component(&text)));
                }
            }
            Value::Object(_) => entries.push(format!(
                "{key}={}",
                encode_uri_component(&json::stringify(value))
            )),
            _ => entries.push(format!(
                "{key}={}",
                encode_uri_component(&value.to_display())
            )),
        }
    }
    entries.join("&")
}

/// Multipart fields for a sample object; values that look like files become file fields.
#[must_use]
pub fn serialize_multipart_sample(sample: &Value) -> Vec<Value> {
    if !sample.is_truthy() || !sample.is_object_like() {
        return Vec::new();
    }
    sample
        .entries()
        .into_iter()
        .map(|(name, value)| {
            let text = if value.is_null() {
                String::new()
            } else {
                value.to_display()
            };
            let lower = name.to_lowercase();
            let is_file = [".txt", ".png", ".jpg", ".pdf"]
                .iter()
                .any(|ext| text.ends_with(ext))
                || lower.contains("file")
                || lower.contains("upload");
            let mut field = Object::new();
            field.insert("name", Value::String(name));
            field.insert(
                "value",
                Value::String(if is_file { String::new() } else { text.clone() }),
            );
            field.insert("enabled", Value::Bool(true));
            if is_file {
                field.insert(
                    "filename",
                    Value::String(if text.is_empty() {
                        "sample.txt".to_owned()
                    } else {
                        text
                    }),
                );
                field.insert("content_type", Value::from("text/plain"));
            }
            Value::Object(field)
        })
        .collect()
}

fn short_type_name(base: &str) -> &str {
    match base.rsplit('.').next() {
        Some(short) if !short.is_empty() => short,
        _ => base,
    }
}

fn non_empty<T>(list: Option<&Vec<T>>) -> Option<&Vec<T>> {
    list.filter(|l| !l.is_empty())
}

fn generate_field_value(
    field: &SwaggerFieldSummary,
    spec: &SwaggerEndpointSpecification,
    visited: &HashSet<String>,
    depth: usize,
) -> Value {
    if depth > 6 {
        return Value::Null;
    }
    let raw_type = crate::js::trim(if field.kind.is_empty() {
        "string"
    } else {
        &field.kind
    });
    let is_array = raw_type.ends_with("[]");
    let base = crate::js::trim(raw_type.strip_suffix("[]").unwrap_or(raw_type));
    let name = Some(field.name.as_str());

    let single = || -> Value {
        if let Some(example) = &field.example {
            return example.clone();
        }
        if let Some(default) = &field.default {
            return default.clone();
        }
        let enums = spec.enums.as_ref();
        let enum_values = non_empty(field.enum_values.as_ref())
            .or_else(|| enums.and_then(|e| non_empty(e.get(base))))
            .or_else(|| enums.and_then(|e| non_empty(e.get(short_type_name(base)))))
            .or_else(|| enums.and_then(|e| non_empty(e.get(&field.name))));
        if let Some(first) = enum_values.and_then(|e| e.first()) {
            return Value::String(first.clone());
        }
        let lower = base.to_lowercase();
        if ["int32", "int64", "uint32", "uint64", "integer"].contains(&lower.as_str()) {
            return generate_smart_number_sample(name, Some("integer"), None, None);
        }
        if ["double", "float", "number"].contains(&lower.as_str()) {
            return generate_smart_number_sample(name, Some("number"), None, None);
        }
        if lower == "boolean" {
            return Value::Bool(generate_smart_boolean_sample(name));
        }
        let schemas = spec.schemas.as_ref().filter(|_| !base.is_empty());
        let schema_fields =
            schemas.and_then(|s| s.get(base).or_else(|| s.get(short_type_name(base))));
        if let Some(schema_fields) = schema_fields {
            if visited.contains(base) {
                return Value::Object(Object::new());
            }
            let mut next = visited.clone();
            next.insert(base.to_owned());
            let mut obj = Object::new();
            for sub in schema_fields {
                obj.insert(
                    sub.name.clone(),
                    generate_field_value(sub, spec, &next, depth + 1),
                );
            }
            return Value::Object(obj);
        }
        generate_smart_string_sample(name, None, None)
    };

    if is_array {
        Value::Array(vec![single()])
    } else {
        single()
    }
}

/// A sample request object built from the specification's request fields.
#[must_use]
pub fn generate_sample_from_specification(spec: &SwaggerEndpointSpecification) -> Value {
    let mut obj = Object::new();
    for field in &spec.request_fields {
        obj.insert(
            field.name.clone(),
            generate_field_value(field, spec, &HashSet::new(), 0),
        );
    }
    Value::Object(obj)
}

/// `p[key]` when it is present (`!== undefined`).
fn present<'a>(p: &'a Value, key: &str) -> Option<&'a Value> {
    p.get(key)
}

fn non_blank_text(value: Option<&Value>) -> Option<String> {
    let text = value?.to_display();
    (!crate::js::trim(&text).is_empty()).then_some(text)
}

/// SameValueZero for the JSON values `Array.prototype.includes` can match (objects never do).
fn same_primitive(a: &Value, b: &Value) -> bool {
    !a.is_object_like() && a == b
}

/// A sample value for a query or path parameter.
#[must_use]
pub fn generate_param_value(p: &Value) -> String {
    let schema = p.get("schema").filter(|s| s.is_truthy());
    let enum_list = p
        .get("enum")
        .and_then(Value::as_array)
        .or_else(|| schema.and_then(|s| s.get("enum")).and_then(Value::as_array));
    if let Some(enum_list) = enum_list.filter(|l| !l.is_empty()) {
        if let Some(default) = present(p, "default") {
            if enum_list.iter().any(|v| same_primitive(v, default)) {
                return default.to_display();
            }
        }
        return enum_list[0].to_display();
    }
    if let Some(text) = non_blank_text(present(p, "default"))
        .or_else(|| non_blank_text(present(p, "example")))
        .or_else(|| non_blank_text(schema.and_then(|s| present(s, "default"))))
    {
        return text;
    }

    let raw_name = p
        .get("name")
        .filter(|n| n.is_truthy())
        .map(Value::to_display);
    let name = heuristic_name(raw_name.as_deref());
    let pick = |key: &str| {
        p.get(key)
            .filter(|v| v.is_truthy())
            .or_else(|| schema.and_then(|s| s.get(key)).filter(|v| v.is_truthy()))
            .map(|v| v.to_display().to_lowercase())
            .unwrap_or_default()
    };
    let format = pick("format");
    let kind = pick("type");
    let has = |needle: &str| name.contains(needle);

    if ["uint64", "int64", "int32", "integer"].contains(&format.as_str()) || kind == "integer" {
        let n = if has("page") {
            "1"
        } else if has("limit") || has("size") {
            "20"
        } else if name.ends_with("id") {
            "1001"
        } else {
            "100"
        };
        return n.to_owned();
    }
    let text = if has("cursor") {
        "cur_1001"
    } else if has("email") {
        "user@example.com"
    } else if name.ends_with("id") {
        "1001"
    } else if has("limit") || has("size") {
        "20"
    } else if has("page") {
        "1"
    } else if has("date") {
        "2026-10-30"
    } else if has("query") || has("search") || has("keyword") {
        "test"
    } else if has("sort") || has("order") {
        "asc"
    } else {
        return format!("{}_sample", raw_name.as_deref().unwrap_or("param"));
    };
    text.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::json::parse;

    fn sample(schema: &str, root: &str) -> String {
        let root = parse(root).unwrap();
        let schema = parse(schema).unwrap();
        json::stringify(&generate_sample_from_schema(
            &schema,
            &root,
            &HashSet::new(),
            0,
            None,
        ))
    }

    #[test]
    fn smart_samples_follow_names_and_formats() {
        assert_eq!(
            generate_smart_string_sample(Some("user_email"), None, None),
            Value::from("user@example.com")
        );
        assert_eq!(
            generate_smart_string_sample(Some("x"), Some("date-time"), None),
            Value::from("2026-10-30T12:00:00Z")
        );
        assert_eq!(
            generate_smart_string_sample(Some("first-name"), None, None),
            Value::from("Jane")
        );
        assert_eq!(
            generate_smart_string_sample(Some("orderId"), None, None),
            Value::from("id_1001")
        );
        assert_eq!(
            generate_smart_string_sample(Some("color"), None, None),
            Value::from("color_sample")
        );
        assert_eq!(
            generate_smart_string_sample(None, None, None),
            Value::from("sample_value")
        );
        assert_eq!(
            generate_smart_string_sample(Some("x"), None, Some(&[Value::Number(3.0)])),
            Value::from("3")
        );
        assert_eq!(
            generate_smart_number_sample(Some("page_size"), None, None, None),
            Value::Number(1.0)
        );
        assert_eq!(
            generate_smart_number_sample(Some("price"), None, None, None),
            Value::Number(49.99)
        );
        assert_eq!(
            generate_smart_number_sample(Some("n"), Some("integer"), None, None),
            Value::Number(100.0)
        );
        assert_eq!(
            generate_smart_number_sample(Some("n"), None, None, None),
            Value::Number(42.5)
        );
        assert!(!generate_smart_boolean_sample(Some("isDeleted")));
        assert!(generate_smart_boolean_sample(Some("active")));
    }

    #[test]
    fn samples_schemas_with_refs_and_compositions() {
        let root = r##"{"definitions":{
            "Pet":{"type":"object","properties":{"id":{"type":"integer"},"name":{"type":"string"},"parent":{"$ref":"#/definitions/Pet"}}},
            "Tag":{"allOf":[{"$ref":"#/definitions/Base"}],"properties":{"label":{"type":"string","example":"red"}}},
            "Base":{"properties":{"createdAt":{"type":"string","format":"date-time"}}}}}"##;
        assert_eq!(
            sample(r##"{"$ref":"#/definitions/Pet"}"##, root),
            r#"{"id":1001,"name":"Sample Name","parent":{}}"#
        );
        assert_eq!(
            sample(r##"{"$ref":"#/definitions/Tag"}"##, root),
            r#"{"createdAt":"2026-10-30T12:00:00Z","label":"red"}"#
        );
        assert_eq!(sample(r##"{"$ref":"#/definitions/Missing"}"##, root), "{}");
        assert_eq!(
            sample(r#"{"oneOf":[{"type":"boolean"},{"type":"string"}]}"#, root),
            "true"
        );
        assert_eq!(sample(r#"{"type":["null","integer"]}"#, root), "100");
        assert_eq!(
            sample(
                r#"{"type":"object","additionalProperties":{"type":"integer"}}"#,
                root
            ),
            r#"{"sample_key":100}"#
        );
        assert_eq!(
            sample(r#"{"additionalProperties":true}"#, root),
            r#"{"sample_key":"sample_value"}"#
        );
        assert_eq!(
            sample(
                r#"{"type":"array","items":{"type":"string","enum":["a","b"]}}"#,
                root
            ),
            r#"["a"]"#
        );
        assert_eq!(sample(r#"{"type":"array"}"#, root), "[]");
        assert_eq!(sample(r#"{"enum":[7,8]}"#, root), "7");
        assert_eq!(sample(r#"{"type":"string","default":null}"#, root), "null");
        assert_eq!(sample("null", root), "null");
    }

    #[test]
    fn serializes_form_and_multipart_samples() {
        let value =
            parse(r#"{"a b":"x&y","list":[1,null],"obj":{"k":1},"skip":null,"n":2}"#).unwrap();
        assert_eq!(
            serialize_form_sample(&value),
            "a%20b=x%26y&list=1&list=&obj=%7B%22k%22%3A1%7D&n=2"
        );
        assert_eq!(serialize_form_sample(&Value::from("x")), "");
        let fields = serialize_multipart_sample(
            &parse(r#"{"note":"hi","avatarFile":"","doc":"a.pdf"}"#).unwrap(),
        );
        assert_eq!(
            json::stringify(&Value::Array(fields)),
            r#"[{"name":"note","value":"hi","enabled":true},{"name":"avatarFile","value":"","enabled":true,"filename":"sample.txt","content_type":"text/plain"},{"name":"doc","value":"","enabled":true,"filename":"a.pdf","content_type":"text/plain"}]"#
        );
    }

    #[test]
    fn samples_from_specification_fields() {
        let spec: SwaggerEndpointSpecification = serde_json::from_str(
            r#"{"requestFields":[
                {"name":"status","type":"Status"},
                {"name":"items","type":"pkg.Item[]"},
                {"name":"count","type":"int64"},
                {"name":"note","type":"string","example":null},
                {"name":"node","type":"Node"}],
              "schemas":{"Item":[{"name":"price","type":"double"},{"name":"on","type":"boolean"}],
                         "Node":[{"name":"next","type":"Node"}]},
              "enums":{"Status":["ACTIVE","OFF"]}}"#,
        )
        .unwrap();
        assert_eq!(
            json::stringify(&generate_sample_from_specification(&spec)),
            r#"{"status":"ACTIVE","items":[{"price":49.99,"on":true}],"count":5,"note":null,"node":{"next":{}}}"#
        );
    }

    #[test]
    fn param_values_prefer_enums_defaults_and_names() {
        let val = |p: &str| generate_param_value(&parse(p).unwrap());
        assert_eq!(
            val(r#"{"name":"sort","enum":["asc","desc"],"default":"desc"}"#),
            "desc"
        );
        assert_eq!(
            val(r#"{"name":"sort","schema":{"enum":[1,2]},"default":3}"#),
            "1"
        );
        assert_eq!(val(r#"{"name":"q","default":"  "}"#), "q_sample");
        assert_eq!(val(r#"{"name":"q","example":5}"#), "5");
        assert_eq!(val(r#"{"name":"q","schema":{"default":"x"}}"#), "x");
        assert_eq!(val(r#"{"name":"page_size","type":"integer"}"#), "1");
        assert_eq!(
            val(r#"{"name":"user_id","schema":{"format":"int64"}}"#),
            "1001"
        );
        assert_eq!(val(r#"{"name":"cursor"}"#), "cur_1001");
        assert_eq!(val(r#"{"name":"searchTerm"}"#), "test");
        assert_eq!(val(r#"{"name":"orderBy"}"#), "asc");
        assert_eq!(val(r#"{}"#), "param_sample");
    }
}
