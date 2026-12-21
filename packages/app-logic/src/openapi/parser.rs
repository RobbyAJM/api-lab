//! Swagger 2.0 / OpenAPI 3.x documents to services and endpoints, endpoint matching for the
//! request editor, and the editor's "generate sample" actions.

use std::collections::HashSet;

use crate::js::collate::locale_compare;
use crate::js::json::{self, JsMap, Object, Value};
use crate::js::trim;

use super::sample::{
    generate_param_value, generate_sample_from_schema, generate_sample_from_specification,
    generate_smart_string_sample, serialize_form_sample, serialize_multipart_sample,
};
use super::schema::{extract_swagger_specification, resolve_fully};
use super::types::{
    ParsedHttpEndpoint, ParsedSwaggerService, ParsedSwaggerSpec, SampleParamRow,
    SwaggerEndpointSpecification, SwaggerSampleParamsResult, SwaggerSamplePayloadResult,
};
use super::url::{
    convert_swagger_path_to_api_path, extract_url_pathname, http_origin, match_path_segments,
    normalize_base_url_template, split_swagger_url,
};

const HTTP_METHODS: [&str; 7] = ["get", "post", "put", "delete", "patch", "options", "head"];

fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// The first `servers[].url`, trimmed, when present.
fn first_server_url(doc: &Value) -> Option<&str> {
    let url = doc.get("servers")?.as_array()?.first()?.get("url")?;
    url.is_truthy().then(|| url.as_str().map_or("", trim))
}

/// `doc.basePath` (Swagger 2.0) or a relative first server URL (OpenAPI 3), no trailing slash.
fn spec_base_path(doc: &Value) -> String {
    let base_path = str_at(doc, "basePath")
        .map_or("", trim)
        .trim_end_matches('/');
    if !base_path.is_empty() {
        return if base_path.starts_with('/') {
            base_path.to_owned()
        } else {
            format!("/{base_path}")
        };
    }
    match first_server_url(doc) {
        Some(url) if url.starts_with('/') => url.trim_end_matches('/').to_owned(),
        _ => String::new(),
    }
}

/// `s.replace(/\/$/, '')`: drops one trailing slash.
fn drop_one_trailing_slash(s: &str) -> &str {
    s.strip_suffix('/').unwrap_or(s)
}

/// The API base URL from the document, the URL it was fetched from and an optional
/// folder-level Base URL override.
#[must_use]
pub fn derive_base_url(doc: &Value, source_url: &str, custom_base_url: Option<&str>) -> String {
    if let Some(custom) = custom_base_url.filter(|c| !trim(c).is_empty()) {
        let clean = normalize_base_url_template(custom);
        let base_path = spec_base_path(doc);
        if !base_path.is_empty() && !clean.ends_with(&base_path) {
            return format!("{clean}{base_path}");
        }
        return clean;
    }

    let mut origin = "http://localhost".to_owned();
    let trimmed_source = trim(source_url);
    if trimmed_source.starts_with("{{") {
        let (base, _) = split_swagger_url(trimmed_source);
        if !base.is_empty() {
            origin = base.trim_end_matches('/').to_owned();
        }
    } else if !trimmed_source.is_empty() {
        let lower = trimmed_source.to_ascii_lowercase();
        let parseable = if lower.starts_with("http://") || lower.starts_with("https://") {
            trimmed_source.to_owned()
        } else {
            format!("http://{trimmed_source}")
        };
        if let Some(parsed) = http_origin(&parseable) {
            origin = parsed;
        }
    }

    let base_path = str_at(doc, "basePath").unwrap_or("");
    if let Some(host) = doc.get("host").filter(|h| h.is_truthy()) {
        let scheme = doc
            .get("schemes")
            .and_then(Value::as_array)
            .and_then(|s| s.first())
            .filter(|s| s.is_truthy())
            .map(Value::to_display)
            .unwrap_or_else(|| {
                if trimmed_source.starts_with("https") {
                    "https"
                } else {
                    "http"
                }
                .to_owned()
            });
        return format!(
            "{scheme}://{}{}",
            host.to_display(),
            drop_one_trailing_slash(base_path)
        );
    }

    if let Some(server_url) = first_server_url(doc) {
        if server_url.starts_with("http://") || server_url.starts_with("https://") {
            return drop_one_trailing_slash(server_url).to_owned();
        }
        let joined = format!(
            "{origin}{}{server_url}",
            if server_url.starts_with('/') { "" } else { "/" }
        );
        return drop_one_trailing_slash(&joined).to_owned();
    }

    format!("{origin}{}", drop_one_trailing_slash(base_path))
}

fn includes_multipart(list: Option<&Value>) -> bool {
    list.and_then(Value::as_array).is_some_and(|items| {
        items
            .iter()
            .any(|c| c.as_str().is_some_and(|c| c.contains("multipart")))
    })
}

/// The sample body of an operation and the body type it implies.
fn operation_body(
    operation: &Value,
    doc: &Value,
    params: &[&Value],
) -> (Value, &'static str, bool) {
    let mut sample = Value::Null;
    let mut has_body = false;
    let mut body_type = "none";
    let mut form_data = Vec::new();

    for p in params {
        match str_at(p, "in") {
            Some("body") if p.get("schema").is_some_and(Value::is_truthy) => {
                has_body = true;
                body_type = "json";
                let name = p
                    .get("name")
                    .filter(|n| n.is_truthy())
                    .map(Value::to_display);
                sample = generate_sample_from_schema(
                    p.get("schema").unwrap_or(&Value::Null),
                    doc,
                    &HashSet::new(),
                    0,
                    name.as_deref(),
                );
            }
            Some("formData") if p.get("name").is_some_and(Value::is_truthy) => form_data.push(*p),
            _ => {}
        }
    }

    if !form_data.is_empty() {
        has_body = true;
        let multipart = form_data.iter().any(|p| str_at(p, "type") == Some("file"))
            || includes_multipart(operation.get("consumes"))
            || includes_multipart(doc.get("consumes"));
        body_type = if multipart { "multipart" } else { "form" };
        let mut form = Object::new();
        for p in form_data {
            let name = p.get("name").map(Value::to_display).unwrap_or_default();
            let value = if let Some(example) = p.get("example") {
                example.clone()
            } else if let Some(default) = p.get("default") {
                default.clone()
            } else {
                let generated =
                    generate_sample_from_schema(p, doc, &HashSet::new(), 0, Some(&name));
                if generated.is_truthy() {
                    generated
                } else if str_at(p, "type") == Some("file") {
                    Value::from("sample.txt")
                } else {
                    generate_smart_string_sample(Some(&name), None, None)
                }
            };
            form.insert(name, value);
        }
        sample = Value::Object(form);
    }

    if !has_body {
        if let Some(request_body) = operation
            .get("requestBody")
            .filter(|b| b.is_truthy() && b.is_object_like())
        {
            let content = resolve_fully(request_body, doc)
                .get("content")
                .filter(|c| c.is_truthy() && c.is_object_like());
            if let Some(content) = content {
                let schema_of = |media: &str| {
                    content
                        .get(media)
                        .and_then(|c| c.get("schema"))
                        .filter(|s| s.is_truthy())
                };
                let known = [
                    ("application/json", "json"),
                    ("multipart/form-data", "multipart"),
                    ("application/x-www-form-urlencoded", "form"),
                ];
                let picked = known
                    .iter()
                    .find_map(|(media, kind)| schema_of(media).map(|s| (s, *kind)))
                    .or_else(|| {
                        let (first_key, first) = content.entries().into_iter().next()?;
                        let schema = first.get("schema").filter(|s| s.is_truthy())?;
                        let kind = if first_key.contains("form") || first_key.contains("urlencoded")
                        {
                            "form"
                        } else if first_key.contains("multipart") {
                            "multipart"
                        } else {
                            "json"
                        };
                        Some((schema, kind))
                    });
                if let Some((schema, kind)) = picked {
                    has_body = true;
                    body_type = kind;
                    sample = generate_sample_from_schema(schema, doc, &HashSet::new(), 0, None);
                }
            }
        }
    }

    (sample, body_type, has_body)
}

/// Parameter rows `[name, default, description?]`.
fn param_row(p: &Value, name: String) -> Vec<String> {
    let default = p.get("default").map(Value::to_display).unwrap_or_default();
    match p.get("description").filter(|d| d.is_truthy()) {
        Some(description) => vec![name, default, description.to_display()],
        None => vec![name, default],
    }
}

/// Parses a Swagger 2.0 or OpenAPI 3.x document into services (by first tag) and endpoints.
#[must_use]
pub fn parse_swagger_spec(
    doc: &Value,
    source_url: &str,
    custom_base_url: Option<&str>,
) -> ParsedSwaggerSpec {
    let info = doc.get("info");
    let info_value = |key: &str, fallback: &str| {
        info.and_then(|i| i.get(key))
            .filter(|v| v.is_truthy())
            .cloned()
            .unwrap_or_else(|| Value::from(fallback))
    };
    let title = info_value("title", "Swagger API");
    let version = info_value("version", "1.0");
    let base_url = derive_base_url(doc, source_url, custom_base_url);
    let base_path = spec_base_path(doc);
    let normalized_custom_base = custom_base_url
        .filter(|c| !trim(c).is_empty())
        .map(normalize_base_url_template)
        .unwrap_or_default();

    let mut services: Vec<ParsedSwaggerService> = Vec::new();
    let mut total_endpoints = 0;
    let empty = Value::Null;
    let paths = doc.get("paths").filter(|p| p.is_truthy()).unwrap_or(&empty);

    for (path_key, path_item) in paths.entries() {
        if !path_item.is_truthy() || !path_item.is_object_like() {
            continue;
        }
        let common: Vec<&Value> = path_item
            .get("parameters")
            .and_then(Value::as_array)
            .map(|a| a.iter().collect())
            .unwrap_or_default();

        for (method_key, operation) in path_item.entries() {
            let lower_method = method_key.to_lowercase();
            if !HTTP_METHODS.contains(&lower_method.as_str())
                || !operation.is_truthy()
                || !operation.is_object_like()
            {
                continue;
            }
            let tag = operation
                .get("tags")
                .and_then(Value::as_array)
                .and_then(|t| t.first())
                .map_or_else(|| "Default".to_owned(), Value::to_display);

            let mut all_params = common.clone();
            if let Some(op_params) = operation.get("parameters").and_then(Value::as_array) {
                all_params.extend(op_params.iter());
            }

            let mut query_params = Vec::new();
            let mut path_variables = Vec::new();
            let mut headers = JsMap::new();
            let mut header_descriptions = JsMap::new();
            for p in &all_params {
                if !p.is_truthy() || !p.is_object_like() {
                    continue;
                }
                let Some(name) = p
                    .get("name")
                    .filter(|n| n.is_truthy())
                    .map(Value::to_display)
                else {
                    continue;
                };
                match str_at(p, "in") {
                    Some("path") => path_variables.push(param_row(p, name)),
                    Some("query") => query_params.push(param_row(p, name)),
                    Some("header") => {
                        headers.insert(
                            name.clone(),
                            p.get("default").map(Value::to_display).unwrap_or_default(),
                        );
                        if let Some(description) = p.get("description").filter(|d| d.is_truthy()) {
                            header_descriptions.insert(name, description.to_display());
                        }
                    }
                    _ => {}
                }
            }
            let object_params: Vec<&Value> = all_params
                .iter()
                .copied()
                .filter(|p| p.is_truthy() && p.is_object_like())
                .collect();
            let (sample, body_type, has_body) = operation_body(operation, doc, &object_params);

            let normalized_path = convert_swagger_path_to_api_path(&path_key);
            let raw_path = if path_key.starts_with('/') {
                path_key.clone()
            } else {
                format!("/{path_key}")
            };
            let name = match operation.get("operationId").filter(|o| o.is_truthy()) {
                Some(op_id) => trim(&op_id.to_display()).to_owned(),
                None => trim(&raw_path).to_owned(),
            };
            let path_with_slash = if normalized_path.starts_with('/') {
                normalized_path.clone()
            } else {
                format!("/{normalized_path}")
            };
            let route_path = if !base_path.is_empty()
                && (normalized_custom_base.is_empty()
                    || !normalized_custom_base.ends_with(&base_path))
            {
                format!("{base_path}{path_with_slash}")
            } else {
                path_with_slash.clone()
            };

            let body = if !has_body || sample.is_null() {
                String::new()
            } else {
                match body_type {
                    "multipart" => json::stringify_pretty(
                        &Value::Array(serialize_multipart_sample(&sample)),
                        "  ",
                    ),
                    "form" => serialize_form_sample(&sample),
                    _ => json::stringify_pretty(&sample, "  "),
                }
            };

            let endpoint = ParsedHttpEndpoint {
                name,
                method: lower_method.to_uppercase(),
                path: normalized_path,
                route_path: Some(route_path),
                full_url: format!("{base_url}{path_with_slash}"),
                service_tag: tag.clone(),
                operation_id: operation.get("operationId").cloned(),
                summary: operation.get("summary").cloned(),
                description: operation.get("description").cloned(),
                query_params,
                path_variables: Some(path_variables),
                headers,
                header_descriptions: Some(header_descriptions),
                body_type: body_type.to_owned(),
                body,
                specification: Some(extract_swagger_specification(operation, doc, &all_params)),
            };

            match services.iter_mut().find(|s| s.name == tag) {
                Some(service) => service.endpoints.push(endpoint),
                None => services.push(ParsedSwaggerService {
                    name: tag,
                    endpoints: vec![endpoint],
                }),
            }
            total_endpoints += 1;
        }
    }

    services.sort_by(|a, b| locale_compare(&a.name, &b.name));
    ParsedSwaggerSpec {
        title,
        version,
        base_url,
        services,
        total_endpoints,
    }
}

/// `url.split('?')[0]` without trailing slashes.
fn url_without_query(url: &str) -> &str {
    url.split('?').next().unwrap_or("").trim_end_matches('/')
}

fn path_or_root(path: &str) -> &str {
    let stripped = path.trim_end_matches('/');
    if stripped.is_empty() {
        "/"
    } else {
        stripped
    }
}

/// What endpoint matching reads from a parsed endpoint.
#[derive(Debug, Clone, Copy)]
pub struct EndpointRoute<'a> {
    pub name: &'a str,
    pub operation_id: Option<&'a str>,
    pub method: &'a str,
    pub full_url: &'a str,
    pub path: &'a str,
}

impl<'a> From<&'a ParsedHttpEndpoint> for EndpointRoute<'a> {
    fn from(ep: &'a ParsedHttpEndpoint) -> Self {
        Self {
            name: &ep.name,
            operation_id: ep.operation_id.as_ref().and_then(Value::as_str),
            method: &ep.method,
            full_url: &ep.full_url,
            path: &ep.path,
        }
    }
}

/// Finds the operation an editor request corresponds to, as an index into `routes`: a
/// unique name/operationId for the method, then the full URL, the path, the static full
/// path, path templates, and a unique name of any method.
#[must_use]
pub fn find_matching_route(
    routes: &[EndpointRoute<'_>],
    method: &str,
    url: &str,
    endpoint_name: &str,
) -> Option<usize> {
    let upper = method.to_uppercase();
    let same_method: Vec<usize> = (0..routes.len())
        .filter(|&i| routes[i].method.to_uppercase() == upper)
        .collect();
    // A name only identifies an operation when exactly one carries it: combined specs
    // reuse short operationIds (`List`, `Get`) across services.
    let is_named =
        |r: &EndpointRoute<'_>| r.operation_id == Some(endpoint_name) || r.name == endpoint_name;
    let unique_by_name = |candidates: &mut dyn Iterator<Item = usize>| {
        let mut hits = candidates.filter(|&i| is_named(&routes[i]));
        match (hits.next(), hits.next()) {
            (Some(hit), None) => Some(hit),
            _ => None,
        }
    };
    let find = |pred: &dyn Fn(&EndpointRoute<'_>) -> bool| {
        same_method.iter().copied().find(|&i| pred(&routes[i]))
    };

    let clean_url = url_without_query(url);
    let pathname = extract_url_pathname(url);
    unique_by_name(&mut same_method.iter().copied())
        .or_else(|| find(&|r| url_without_query(r.full_url) == clean_url))
        .or_else(|| find(&|r| path_or_root(r.path) == pathname))
        .or_else(|| find(&|r| path_or_root(&extract_url_pathname(r.full_url)) == pathname))
        .or_else(|| find(&|r| match_path_segments(&extract_url_pathname(r.full_url), &pathname)))
        .or_else(|| find(&|r| match_path_segments(r.path, &pathname)))
        .or_else(|| unique_by_name(&mut (0..routes.len())))
}

/// [`find_matching_route`] over a parsed spec's endpoints.
#[must_use]
pub fn find_matching_swagger_endpoint<'a>(
    parsed: &'a ParsedSwaggerSpec,
    method: &str,
    url: &str,
    endpoint_name: &str,
) -> Option<&'a ParsedHttpEndpoint> {
    let endpoints: Vec<&ParsedHttpEndpoint> =
        parsed.services.iter().flat_map(|s| &s.endpoints).collect();
    let routes: Vec<EndpointRoute<'_>> = endpoints
        .iter()
        .map(|ep| EndpointRoute::from(*ep))
        .collect();
    find_matching_route(&routes, method, url, endpoint_name).map(|i| endpoints[i])
}

/// Where the editor's "generate sample" actions look things up.
pub struct SampleContext<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub endpoint_name: &'a str,
    pub doc: Option<&'a Value>,
    pub source_url: Option<&'a str>,
    pub matched: Option<ParsedHttpEndpoint>,
    pub specification: Option<SwaggerEndpointSpecification>,
}

impl SampleContext<'_> {
    /// The document and the URL it came from, when both are given.
    fn doc_and_source(&self) -> Option<(&Value, &str)> {
        let doc = self.doc.filter(|d| d.is_truthy())?;
        let source = self.source_url.filter(|s| !s.is_empty())?;
        Some((doc, source))
    }

    /// The matched endpoint, else the one the document's operations match.
    fn target_endpoint(&self) -> Option<ParsedHttpEndpoint> {
        if self.matched.is_some() {
            return self.matched.clone();
        }
        let (doc, source) = self.doc_and_source()?;
        let parsed = parse_swagger_spec(doc, source, None);
        find_matching_swagger_endpoint(&parsed, self.method, self.url, self.endpoint_name).cloned()
    }
}

/// `new URLSearchParams(text)` as an object (a repeated key keeps its last value).
fn form_body_to_object(text: &str) -> Value {
    let text = text.strip_prefix('?').unwrap_or(text);
    let mut form = Object::new();
    for part in text.split('&').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        form.insert(
            crate::url_query::decode_query_component(key),
            Value::String(crate::url_query::decode_query_component(value)),
        );
    }
    Value::Object(form)
}

/// The sample body for the request editor, shaped for the target body type (or the
/// endpoint's own). `None` when nothing can be generated.
#[must_use]
pub fn resolve_swagger_sample_result(
    ctx: &SampleContext<'_>,
    target_body_type: Option<&str>,
) -> Option<SwaggerSamplePayloadResult> {
    let target = ctx.target_endpoint();
    let target_body_type = target_body_type.filter(|t| !t.is_empty());
    let detected = match target.as_ref().map(|t| t.body_type.as_str()) {
        Some("none") | None => "json".to_owned(),
        Some(other) => other.to_owned(),
    };
    let effective_spec = ctx
        .specification
        .as_ref()
        .or_else(|| target.as_ref().and_then(|t| t.specification.as_ref()));

    let mut sample: Option<Value> = None;
    if let Some(spec) = effective_spec.filter(|s| !s.request_fields.is_empty()) {
        sample = Some(generate_sample_from_specification(spec));
    }

    if sample.is_none() {
        if let Some(target) = target.as_ref() {
            if target_body_type.is_none()
                && !target.body.is_empty()
                && target.specification.is_none()
            {
                let multipart_fields = if target.body_type == "multipart" {
                    json::parse(&target.body).ok()
                } else {
                    None
                };
                return Some(SwaggerSamplePayloadResult {
                    body_type: detected,
                    body: target.body.clone(),
                    multipart_fields,
                });
            }
            if !target.body.is_empty() {
                sample = Some(if target.body_type == "form" {
                    form_body_to_object(&target.body)
                } else {
                    json::parse(&target.body).unwrap_or_else(|_| Value::String(target.body.clone()))
                });
            }
        }
    }

    if !sample.as_ref().is_some_and(Value::is_truthy) {
        if let Some(spec) = effective_spec {
            sample = Some(generate_sample_from_specification(spec));
        }
    }

    let sample = sample.filter(|s| s.is_truthy() && s.is_object_like())?;
    let final_type = match target_body_type {
        Some(t) if t != "none" => t.to_owned(),
        _ => detected,
    };

    match final_type.as_str() {
        "form" => Some(SwaggerSamplePayloadResult {
            body_type: "form".to_owned(),
            body: serialize_form_sample(&sample),
            multipart_fields: None,
        }),
        "multipart" => {
            let already_fields = match &sample {
                Value::Array(items) => items
                    .iter()
                    .all(|i| i.as_object().is_some_and(|o| o.contains_key("name"))),
                _ => false,
            };
            let fields = if already_fields {
                sample
            } else {
                Value::Array(serialize_multipart_sample(&sample))
            };
            Some(SwaggerSamplePayloadResult {
                body_type: "multipart".to_owned(),
                body: json::stringify_pretty(&fields, "  "),
                multipart_fields: Some(fields),
            })
        }
        _ => Some(SwaggerSamplePayloadResult {
            body_type: "json".to_owned(),
            body: json::stringify_pretty(&sample, "  "),
            multipart_fields: None,
        }),
    }
}

/// A row the editor already has: `[name, value, description?, enabled?]`.
#[derive(Debug, Clone, Default)]
pub struct CurrentRow {
    pub name: String,
    pub description: Option<String>,
    pub enabled: bool,
}

impl CurrentRow {
    /// Reads a row the way the TypeScript tuple is read (a missing `enabled` is enabled).
    #[must_use]
    pub fn from_values(row: &[Value]) -> Self {
        Self {
            name: row.first().map(Value::to_display).unwrap_or_default(),
            description: row.get(2).filter(|d| !d.is_null()).map(Value::to_display),
            enabled: row.get(3) != Some(&Value::Bool(false)),
        }
    }
}

fn param_object(name: &str) -> Value {
    let mut p = Object::new();
    p.insert("name", Value::from(name));
    Value::Object(p)
}

/// `[name, value, description || existing description || '', existing ? enabled : true]`
fn merge_row(
    name: String,
    value: String,
    description: Option<String>,
    current: &[CurrentRow],
) -> SampleParamRow {
    let existing = current.iter().find(|row| row.name == name);
    let description = description
        .filter(|d| !d.is_empty())
        .or_else(|| {
            existing
                .and_then(|e| e.description.clone())
                .filter(|d| !d.is_empty())
        })
        .unwrap_or_default();
    let enabled = existing.is_none_or(|e| e.enabled);
    (name, value, description, enabled)
}

/// Sample query and path parameters for the request editor, from the operation's
/// parameters, the matched endpoint, the specification fields, or the editor's own rows.
#[must_use]
pub fn resolve_swagger_sample_params(
    ctx: &SampleContext<'_>,
    current_params: &[CurrentRow],
    current_path_vars: &[CurrentRow],
) -> SwaggerSampleParamsResult {
    let target = ctx.target_endpoint();

    let mut op_params: Vec<&Value> = Vec::new();
    if let (Some((doc, _)), Some(ep)) = (ctx.doc_and_source(), target.as_ref()) {
        if let Some(paths) = doc.get("paths").filter(|p| p.is_truthy()) {
            let lower_method = ctx.method.to_lowercase();
            for (path_key, path_obj) in paths.entries() {
                if !path_obj.is_truthy() || !path_obj.is_object_like() {
                    continue;
                }
                let norm = convert_swagger_path_to_api_path(&path_key);
                if norm == ep.path || path_key == ep.path || ep.full_url.contains(&path_key) {
                    let operation = path_obj.get(&lower_method);
                    for list in [
                        path_obj.get("parameters"),
                        operation.and_then(|op| op.get("parameters")),
                    ] {
                        op_params.extend(list.and_then(Value::as_array).into_iter().flatten());
                    }
                    break;
                }
            }
        }
    }

    let mut query_params = Vec::new();
    let mut path_variables = Vec::new();

    if !op_params.is_empty() {
        for p in op_params {
            if !p.is_truthy() || !p.is_object_like() || !p.get("name").is_some_and(Value::is_truthy)
            {
                continue;
            }
            let value = generate_param_value(p);
            let description = p
                .get("description")
                .filter(|d| d.is_truthy())
                .map(Value::to_display);
            let name = p.get("name").map(Value::to_display).unwrap_or_default();
            match str_at(p, "in") {
                Some("query") => {
                    query_params.push(merge_row(name, value, description, current_params))
                }
                Some("path") => {
                    path_variables.push(merge_row(name, value, description, current_path_vars))
                }
                _ => {}
            }
        }
    } else if let Some(ep) = target.as_ref() {
        let rows = |rows: &[Vec<String>], current: &[CurrentRow]| -> Vec<SampleParamRow> {
            rows.iter()
                .map(|row| {
                    let name = row.first().cloned().unwrap_or_default();
                    let value = match row.get(1).filter(|d| !trim(d).is_empty()) {
                        Some(default) => default.clone(),
                        None => generate_param_value(&param_object(&name)),
                    };
                    merge_row(name, value, row.get(2).cloned(), current)
                })
                .collect()
        };
        query_params = rows(&ep.query_params, current_params);
        path_variables = rows(
            ep.path_variables.as_deref().unwrap_or_default(),
            current_path_vars,
        );
    } else if let Some(spec) = ctx
        .specification
        .as_ref()
        .filter(|s| !s.request_fields.is_empty())
    {
        for field in &spec.request_fields {
            let is_path = ctx.url.contains(&format!(":{}", field.name))
                || ctx.url.contains(&format!("{{{}}}", field.name));
            let mut p = Object::new();
            p.insert("name", Value::from(field.name.as_str()));
            p.insert("type", Value::from(field.kind.as_str()));
            let enum_values = field.enum_values.clone().or_else(|| {
                spec.enums
                    .as_ref()
                    .and_then(|e| e.get(&field.kind).cloned())
            });
            if let Some(values) = enum_values {
                p.insert(
                    "enum",
                    Value::Array(values.into_iter().map(Value::String).collect()),
                );
            }
            let value = generate_param_value(&Value::Object(p));
            let description = field
                .description
                .as_ref()
                .filter(|d| d.is_truthy())
                .map(Value::to_display);
            if is_path {
                path_variables.push(merge_row(
                    field.name.clone(),
                    value,
                    description,
                    current_path_vars,
                ));
            } else {
                query_params.push(merge_row(
                    field.name.clone(),
                    value,
                    description,
                    current_params,
                ));
            }
        }
    } else {
        let regenerate = |rows: &[CurrentRow]| -> Vec<SampleParamRow> {
            rows.iter()
                .map(|row| {
                    let value = generate_param_value(&param_object(&row.name));
                    (
                        row.name.clone(),
                        value,
                        row.description.clone().unwrap_or_default(),
                        row.enabled,
                    )
                })
                .collect()
        };
        query_params = regenerate(current_params);
        path_variables = regenerate(current_path_vars);
    }

    SwaggerSampleParamsResult {
        query_params,
        path_variables,
    }
}
