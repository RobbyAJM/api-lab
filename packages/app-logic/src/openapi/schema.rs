//! `$ref` resolution, schema type names and the endpoint "Specification" tab data.

use std::collections::HashSet;

use crate::js::json::{JsMap, Value};

use super::types::{SwaggerEndpointSpecification, SwaggerFieldSummary};

/// Resolves a `$ref` pointer like `#/definitions/Pet` or `#/components/schemas/Pet`.
#[must_use]
pub fn resolve_ref<'a>(reference: &str, root: &'a Value) -> Option<&'a Value> {
    if reference.is_empty() {
        return None;
    }
    let path = reference.strip_prefix("#/").unwrap_or(reference);
    let mut current = root;
    for part in path.split('/') {
        let part = part.replace("~1", "/").replace("~0", "~");
        current = current.member(&part)?;
    }
    Some(current)
}

/// Follows chained `$ref`s (up to 8) to the target schema.
#[must_use]
pub fn resolve_fully<'a>(schema: &'a Value, root: &'a Value) -> &'a Value {
    let mut current = schema;
    for _ in 0..=8 {
        if !current.is_truthy() || !current.is_object_like() {
            return current;
        }
        let Some(reference) = current.get("$ref").and_then(Value::non_empty_str) else {
            return current;
        };
        match resolve_ref(reference, root) {
            Some(resolved) if resolved.is_truthy() && !std::ptr::eq(resolved, current) => {
                current = resolved
            }
            _ => return current,
        }
    }
    current
}

/// The schema's `title`, or the last segment of its `$ref`.
#[must_use]
pub fn get_schema_type_name(schema: &Value) -> Option<String> {
    if let Some(title) = schema.get("title").and_then(Value::non_empty_str) {
        return Some(title.to_owned());
    }
    let reference = schema.get("$ref").and_then(Value::non_empty_str)?;
    reference
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// Inline `enum` on a property (or its array `items`); `$ref` enums are resolved elsewhere.
#[must_use]
pub fn resolve_inline_enum(prop: &Value) -> Option<Vec<String>> {
    if !prop.is_object_like() || prop.get("$ref").is_some_and(Value::is_truthy) {
        return None;
    }
    let values = match prop.get("enum").and_then(Value::as_array) {
        Some(values) => Some(values),
        None => prop
            .get("items")
            .filter(|items| items.is_truthy() && !items.get("$ref").is_some_and(Value::is_truthy))
            .and_then(|items| items.get("enum"))
            .and_then(Value::as_array),
    }?;
    (!values.is_empty()).then(|| values.iter().map(Value::to_display).collect())
}

/// A readable type for a property: `$ref` name, `T[]`, numeric format or JSON type.
#[must_use]
pub fn format_swagger_property_type(prop: &Value) -> String {
    if !prop.is_truthy() {
        return "string".to_owned();
    }
    if prop.get("oneOf").is_some_and(Value::is_truthy)
        || prop.get("x-oneof").is_some_and(Value::is_truthy)
    {
        return "OneOf".to_owned();
    }
    if prop.get("$ref").is_some_and(Value::is_truthy) {
        if let Some(name) = get_schema_type_name(prop) {
            return name;
        }
    }
    let items = prop.get("items").filter(|i| i.is_truthy());
    if prop.get("type").and_then(Value::as_str) == Some("array") || items.is_some() {
        return match items {
            Some(items) => format!("{}[]", format_swagger_property_type(items)),
            None => "array".to_owned(),
        };
    }
    if let Some(format) = prop.get("format").filter(|f| f.is_truthy()) {
        let f = format.to_display().to_lowercase();
        if ["int64", "int32", "uint64", "uint32", "float", "double"].contains(&f.as_str()) {
            return f;
        }
    }
    match prop.get("type").filter(|t| t.is_truthy()) {
        Some(Value::String(t)) if t == "integer" => "int32".to_owned(),
        Some(Value::String(t)) if t == "number" => "double".to_owned(),
        Some(t) => t.to_display(),
        None => "string".to_owned(),
    }
}

/// Collects `properties` and `required` across `allOf` (and array `items` when the
/// schema has no properties of its own), visiting each schema object once.
struct PropertyCollector<'a> {
    root: &'a Value,
    props: JsMap<&'a Value>,
    required: Vec<String>,
    seen: HashSet<*const Value>,
    follow_items: bool,
}

impl<'a> PropertyCollector<'a> {
    fn new(root: &'a Value, follow_items: bool) -> Self {
        Self {
            root,
            props: JsMap::new(),
            required: Vec::new(),
            seen: HashSet::new(),
            follow_items,
        }
    }

    fn collect(&mut self, schema: &'a Value) {
        if !schema.is_truthy()
            || !schema.is_object_like()
            || !self.seen.insert(std::ptr::from_ref(schema))
        {
            return;
        }
        let fully = resolve_fully(schema, self.root);
        if let Some(all_of) = fully.get("allOf").and_then(Value::as_array) {
            for sub in all_of {
                self.collect(sub);
            }
        }
        let properties = fully
            .get("properties")
            .filter(|p| p.is_truthy() && p.is_object_like());
        if let Some(properties) = properties {
            for (name, prop) in properties.entries() {
                self.props.insert(name, prop);
            }
        }
        if let Some(required) = fully.get("required").and_then(Value::as_array) {
            self.required
                .extend(required.iter().filter_map(Value::as_str).map(str::to_owned));
        }
        if self.follow_items {
            let has_own_props = properties.is_some_and(|p| !p.entries().is_empty());
            if let Some(items) = fully.get("items").filter(|i| i.is_truthy()) {
                if !has_own_props {
                    self.collect(items);
                }
            }
        }
    }
}

fn field_with_extras(
    name: &str,
    prop: &Value,
    kind: String,
    required: bool,
    enum_values: Option<Vec<String>>,
) -> SwaggerFieldSummary {
    let mut field = SwaggerFieldSummary::new(name, kind);
    field.required = Some(required);
    field.description = prop.get("description").cloned();
    field.example = prop.get("example").cloned();
    field.default = prop.get("default").cloned();
    field.enum_values = enum_values.filter(|e| !e.is_empty());
    field
}

/// The first content entry by preferred media types, else the first one.
fn pick_content<'a>(content: &'a Value, preferred: &[&str]) -> Option<&'a Value> {
    preferred
        .iter()
        .find_map(|m| content.get(m).filter(|c| c.is_truthy()))
        .or_else(|| content.entries().into_iter().next().map(|(_, v)| v))
}

/// Parameter name as JavaScript would use it as a key.
fn param_name(p: &Value) -> Option<String> {
    p.get("name")
        .filter(|n| n.is_truthy())
        .map(Value::to_display)
}

/// Builds the request/response field lists and the reachable DTO schemas and enums for
/// one operation.
#[must_use]
pub fn extract_swagger_specification(
    operation: &Value,
    doc: &Value,
    all_params: &[&Value],
) -> SwaggerEndpointSpecification {
    // 1. Request
    let mut request_type_name = None;
    let mut request_fields = Vec::new();

    let mut req_schema: Option<&Value> = all_params
        .iter()
        .find(|p| {
            p.get("in").and_then(Value::as_str) == Some("body")
                && p.get("schema").is_some_and(Value::is_truthy)
        })
        .and_then(|p| p.get("schema"));

    if req_schema.is_none() {
        if let Some(request_body) = operation.get("requestBody").filter(|b| b.is_truthy()) {
            let request_body = resolve_fully(request_body, doc);
            if let Some(content) = request_body
                .get("content")
                .filter(|c| c.is_truthy() && c.is_object_like())
            {
                let picked = pick_content(
                    content,
                    &[
                        "application/json",
                        "multipart/form-data",
                        "application/x-www-form-urlencoded",
                        "*/*",
                    ],
                );
                req_schema = picked
                    .and_then(|c| c.get("schema"))
                    .filter(|s| s.is_truthy());
            }
        }
    }

    if let Some(req_schema) = req_schema {
        let resolved = resolve_fully(req_schema, doc);
        request_type_name = Some(
            get_schema_type_name(req_schema)
                .or_else(|| get_schema_type_name(resolved))
                .unwrap_or_else(|| "RequestBody".to_owned()),
        );
        let mut collector = PropertyCollector::new(doc, true);
        collector.collect(resolved);
        for (name, prop) in collector.props.iter() {
            let required = collector.required.contains(name);
            request_fields.push(field_with_extras(
                name,
                prop,
                format_swagger_property_type(prop),
                required,
                resolve_inline_enum(prop),
            ));
        }
    } else {
        let form_data: Vec<&&Value> = all_params
            .iter()
            .filter(|p| {
                p.get("in").and_then(Value::as_str) == Some("formData") && param_name(p).is_some()
            })
            .collect();
        if !form_data.is_empty() {
            request_type_name = Some("FormData".to_owned());
            for p in form_data {
                let mut field = SwaggerFieldSummary::new(
                    param_name(p).unwrap_or_default(),
                    p.get("type")
                        .filter(|t| t.is_truthy())
                        .map_or_else(|| "string".to_owned(), Value::to_display),
                );
                field.required = Some(p.get("required").is_some_and(Value::is_truthy));
                field.description = p.get("description").cloned();
                request_fields.push(field);
            }
        } else if !all_params.is_empty() {
            let non_body: Vec<&&Value> = all_params
                .iter()
                .filter(|p| {
                    p.is_truthy()
                        && param_name(p).is_some()
                        && !matches!(
                            p.get("in").and_then(Value::as_str),
                            Some("body" | "formData")
                        )
                })
                .collect();
            if !non_body.is_empty() {
                request_type_name = Some("Parameters".to_owned());
                for p in non_body {
                    let enum_vals = p
                        .get("enum")
                        .and_then(Value::as_array)
                        .or_else(|| {
                            p.get("schema")
                                .and_then(|s| s.get("enum"))
                                .and_then(Value::as_array)
                        })
                        .map(|e| e.iter().map(Value::to_display).collect::<Vec<_>>());
                    let kind = if enum_vals.is_some() {
                        "enum".to_owned()
                    } else if let Some(t) = p.get("type").filter(|t| t.is_truthy()) {
                        t.to_display()
                    } else if let Some(schema) = p.get("schema").filter(|s| s.is_truthy()) {
                        format_swagger_property_type(schema)
                    } else {
                        "string".to_owned()
                    };
                    let mut field =
                        SwaggerFieldSummary::new(param_name(p).unwrap_or_default(), kind);
                    field.required = Some(p.get("required").is_some_and(Value::is_truthy));
                    field.description = p.get("description").cloned();
                    field.enum_values = enum_vals.filter(|e| !e.is_empty());
                    request_fields.push(field);
                }
            }
        }
    }

    // 2. Response
    let mut response_type_name = None;
    let mut response_fields = Vec::new();
    let empty = Value::Null;
    let responses = operation
        .get("responses")
        .filter(|r| r.is_truthy())
        .unwrap_or(&empty);
    let keys: Vec<String> = responses.entries().into_iter().map(|(k, _)| k).collect();
    let success_key = keys
        .iter()
        .find(|k| k.starts_with('2'))
        .cloned()
        .or_else(|| {
            if responses.get("default").is_some_and(Value::is_truthy) {
                Some("default".to_owned())
            } else {
                keys.first().cloned()
            }
        });
    if let Some(response) = success_key
        .as_deref()
        .and_then(|k| responses.member(k))
        .filter(|r| r.is_truthy())
    {
        let mut res_schema = response.get("schema").filter(|s| s.is_truthy());
        if res_schema.is_none() {
            if let Some(content) = response.get("content").filter(|c| c.is_truthy()) {
                res_schema = pick_content(content, &["application/json", "*/*"])
                    .and_then(|c| c.get("schema"))
                    .filter(|s| s.is_truthy());
            }
        }
        if let Some(res_schema) = res_schema {
            let resolved = resolve_fully(res_schema, doc);
            response_type_name = Some(
                get_schema_type_name(res_schema)
                    .or_else(|| get_schema_type_name(resolved))
                    .unwrap_or_else(|| "ResponseBody".to_owned()),
            );
            let mut collector = PropertyCollector::new(doc, true);
            collector.collect(resolved);
            for (name, prop) in collector.props.iter() {
                let mut field =
                    SwaggerFieldSummary::new(name.clone(), format_swagger_property_type(prop));
                field.required = Some(collector.required.contains(name));
                field.description = prop.get("description").cloned();
                response_fields.push(field);
            }
        }
    }

    // 3. Every definition schema (DTO drill-down) and standalone enum.
    let mut all_schemas: JsMap<Vec<SwaggerFieldSummary>> = JsMap::new();
    let mut all_enums: JsMap<Vec<String>> = JsMap::new();
    let defs = doc
        .get("definitions")
        .filter(|d| d.is_truthy())
        .or_else(|| {
            doc.get("components")
                .and_then(|c| c.get("schemas"))
                .filter(|s| s.is_truthy())
        })
        .unwrap_or(&empty);
    let definitions = defs.entries();

    for (name, def) in &definitions {
        if !def.is_truthy() || !def.is_object_like() {
            continue;
        }
        if let Some(values) = resolve_fully(def, doc)
            .get("enum")
            .and_then(Value::as_array)
        {
            if !values.is_empty() {
                all_enums.insert(name.clone(), values.iter().map(Value::to_display).collect());
            }
        }
    }

    for (name, def) in &definitions {
        if !def.is_truthy() || !def.is_object_like() {
            continue;
        }
        let mut collector = PropertyCollector::new(doc, false);
        collector.collect(resolve_fully(def, doc));
        let mut fields = Vec::new();
        for (prop_name, prop) in collector.props.iter() {
            let enum_vals = match prop.get("enum").and_then(Value::as_array) {
                Some(values) => Some(values.iter().map(Value::to_display).collect::<Vec<_>>()),
                None if prop.get("$ref").is_some_and(Value::is_truthy) => all_enums
                    .get(&get_schema_type_name(prop).unwrap_or_default())
                    .cloned(),
                None => None,
            };
            let kind = if enum_vals.is_some() && !prop.get("type").is_some_and(Value::is_truthy) {
                "enum".to_owned()
            } else {
                format_swagger_property_type(prop)
            };
            fields.push(field_with_extras(
                prop_name,
                prop,
                kind,
                collector.required.contains(prop_name),
                enum_vals,
            ));
        }
        all_schemas.insert(name.clone(), fields);
    }

    for field in request_fields.iter_mut().chain(response_fields.iter_mut()) {
        if field.enum_values.is_none() {
            if let Some(values) = all_enums.get(&field.kind) {
                field.enum_values = Some(values.clone());
            }
        }
    }

    // Keep only schemas and enums reachable from this operation (avoids huge payloads).
    let mut reachable_schemas: JsMap<Vec<SwaggerFieldSummary>> = JsMap::new();
    let mut reachable_enums: JsMap<Vec<String>> = JsMap::new();
    let mut queue: Vec<String> = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();

    let enqueue = |raw: Option<&str>, queue: &mut Vec<String>, visited: &HashSet<String>| {
        let Some(raw) = raw else { return };
        let base = crate::js::trim(raw.strip_suffix("[]").unwrap_or(raw));
        if base.is_empty() {
            return;
        }
        if !visited.contains(base) {
            queue.push(base.to_owned());
        }
        let short = base.rsplit('.').next().unwrap_or(base);
        if !short.is_empty() && short != base && !visited.contains(short) {
            queue.push(short.to_owned());
        }
    };

    enqueue(request_type_name.as_deref(), &mut queue, &visited);
    enqueue(response_type_name.as_deref(), &mut queue, &visited);
    for field in request_fields.iter().chain(&response_fields) {
        enqueue(Some(&field.kind), &mut queue, &visited);
    }

    while let Some(type_name) = queue.pop() {
        if !visited.insert(type_name.clone()) {
            continue;
        }
        if let Some(values) = all_enums.get(&type_name) {
            reachable_enums.insert(type_name.clone(), values.clone());
        }
        let matched_key = if all_schemas.contains_key(&type_name) {
            Some(type_name.clone())
        } else {
            all_schemas
                .keys()
                .find(|k| **k == type_name || k.rsplit('.').next() == Some(type_name.as_str()))
                .cloned()
        };
        if let Some(key) = matched_key {
            let fields = all_schemas.get(&key).cloned().unwrap_or_default();
            for field in &fields {
                enqueue(Some(&field.kind), &mut queue, &visited);
                if let Some(values) = field.enum_values.as_ref().filter(|v| !v.is_empty()) {
                    if !field.kind.is_empty() {
                        reachable_enums.insert(field.kind.clone(), values.clone());
                    }
                }
            }
            reachable_schemas.insert(key, fields);
        }
    }

    SwaggerEndpointSpecification {
        summary: operation.get("summary").cloned(),
        request_type_name,
        request_fields,
        response_type_name,
        response_fields,
        schemas: Some(reachable_schemas),
        enums: Some(reachable_enums),
    }
}
