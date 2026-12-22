//! Writes Postman v2.1 collections and environment files: the reverse of `postman.rs`.

use std::collections::HashMap;

use super::model::{Collection, Endpoint, Environment, Example, Folder, Place, Protocol, Report};
use super::request::{form_text, Auth, BodyType, MultipartField, Request, Row};
use crate::js::json::{self, Object, Value};
use crate::openapi::url::convert_swagger_path_to_api_path;
use crate::script_chain::{request_script, script_setting, Phase, Script};
use crate::url_query::{encode_query_param_component, parse_query_pairs};

const SCHEMA: &str = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

/// Methods Postman sends without their body unless told otherwise.
const PRUNED: [&str; 5] = ["GET", "COPY", "HEAD", "PURGE", "UNLOCK"];

/// An object with these entries, without those that are `None`.
fn object<const N: usize>(entries: [(&str, Option<Value>); N]) -> Value {
    Value::Object(
        entries
            .into_iter()
            .filter_map(|(key, value)| Some((key.to_owned(), value?)))
            .collect::<Object>(),
    )
}

fn some(text: &str) -> Option<Value> {
    Some(Value::from(text))
}

fn non_empty(text: &str) -> Option<Value> {
    Some(text).filter(|t| !t.is_empty()).map(Value::from)
}

fn flag(on: bool) -> Option<Value> {
    on.then_some(Value::Bool(true))
}

/// The text of the collection file. What Postman cannot hold is left out and reported.
#[must_use]
pub fn write_collection(collection: &Collection, report: &mut Report) -> String {
    let mut writer = Writer {
        collection,
        folders: HashMap::new(),
        endpoints: HashMap::new(),
        copied_headers: 0,
        report,
    };
    for (at, folder) in collection.folders.iter().enumerate() {
        writer.folders.entry(folder.parent).or_default().push(at);
    }
    for (at, endpoint) in collection.endpoints.iter().enumerate() {
        writer
            .endpoints
            .entry(endpoint.folder)
            .or_default()
            .push(at);
    }

    let place = Place {
        collection: Some(0),
        ..Place::default()
    };
    writer.at(vec![collection.name.clone()], place);
    let parts = writer.settings(&collection.settings);
    let items = writer.items(None, header_rows(&collection.settings).unwrap_or_default());
    if writer.copied_headers > 0 {
        let requests = writer.copied_headers;
        writer.at(vec![collection.name.clone()], place);
        writer.report.info(
            "headers_copied",
            format!("Postman has no default headers. Those of the collection and its folders were copied to {requests} request{}.", if requests == 1 { "" } else { "s" }),
        );
    }
    let doc = object([
        (
            "info",
            Some(object([
                ("name", some(&collection.name)),
                ("description", non_empty(&parts.description)),
                ("schema", some(SCHEMA)),
            ])),
        ),
        ("item", Some(Value::Array(items))),
        ("event", parts.events),
        ("auth", parts.auth),
    ]);
    text_of(&doc)
}

/// The text of an environment file.
#[must_use]
pub fn write_environment(environment: &Environment) -> String {
    let values = environment
        .variables
        .iter()
        .map(|v| {
            object([
                ("key", some(&v.key)),
                ("value", some(v.value.as_deref().unwrap_or_default())),
                (
                    "type",
                    some(if v.is_sensitive { "secret" } else { "default" }),
                ),
                ("enabled", Some(Value::Bool(true))),
            ])
        })
        .collect();
    text_of(&object([
        ("name", some(&environment.name)),
        ("values", Some(Value::Array(values))),
        ("_postman_variable_scope", some("environment")),
    ]))
}

fn text_of(doc: &Value) -> String {
    let mut text = json::stringify_pretty(doc, "  ");
    text.push('\n');
    text
}

/// What a collection and a folder have in common.
struct Parts {
    description: String,
    events: Option<Value>,
    auth: Option<Value>,
}

struct Writer<'a, 'r> {
    collection: &'a Collection,
    /// Positions by the folder they are in.
    folders: HashMap<Option<u32>, Vec<usize>>,
    endpoints: HashMap<Option<u32>, Vec<usize>>,
    /// Requests that got default headers.
    copied_headers: usize,
    report: &'r mut Report,
}

impl Writer<'_, '_> {
    fn at(&mut self, path: Vec<String>, place: Place) {
        self.report.path = path;
        self.report.place = place;
    }

    /// The content of a folder, in the order it is shown. `headers` are the default ones there.
    fn items(&mut self, folder: Option<u32>, headers: Vec<Row>) -> Vec<Value> {
        let collection = self.collection;
        // Requests first where the order does not say: the sidebar shows them above folders.
        let mut order: Vec<(i32, bool, usize)> = Vec::new();
        for at in self.endpoints.remove(&folder).unwrap_or_default() {
            order.push((collection.endpoints[at].sort_order, false, at));
        }
        for at in self.folders.remove(&folder).unwrap_or_default() {
            order.push((collection.folders[at].sort_order, true, at));
        }
        order.sort_by_key(|&(sort_order, is_folder, _)| (sort_order, is_folder));
        order
            .into_iter()
            .filter_map(|(_, is_folder, at)| {
                if is_folder {
                    Some(self.folder(at, &headers))
                } else {
                    self.endpoint(at, &headers)
                }
            })
            .collect()
    }

    fn folder(&mut self, at: usize, headers: &[Row]) -> Value {
        let folder = &self.collection.folders[at];
        self.at(
            self.collection.folder_path(at),
            Place {
                collection: Some(0),
                folder: Some(folder.key),
                ..Place::default()
            },
        );
        let parts = self.settings(&folder.settings);
        if is_synced(folder) {
            self.report.info(
                "sync_source",
                "Postman gets the requests of this synced folder, but not where to sync them from.",
            );
        }
        // The nearest folder that has a list replaces the ones above.
        let own = header_rows(&folder.settings).unwrap_or_else(|| headers.to_vec());
        let items = self.items(Some(folder.key), own);
        object([
            ("name", some(&folder.name)),
            ("description", non_empty(&parts.description)),
            ("item", Some(Value::Array(items))),
            ("event", parts.events),
            ("auth", parts.auth),
        ])
    }

    fn settings(&mut self, settings: &Object) -> Parts {
        if settings
            .get("timeout_ms")
            .and_then(Value::as_f64)
            .is_some_and(|ms| ms > 0.0)
        {
            self.report.info(
                "timeout",
                "The timeout was left out: Postman has one for all requests, in its settings.",
            );
        }
        let value = Value::Object(settings.clone());
        Parts {
            description: settings
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            events: self.events(|phase| script_setting(Some(&value), phase)),
            auth: auth_value(&Auth::from_value(settings.get("auth"))),
        }
    }

    fn events(&mut self, script: impl Fn(Phase) -> Option<Script>) -> Option<Value> {
        let mut events = Vec::new();
        for (phase, listen, name) in [
            (Phase::PreRequest, Some("prerequest"), "Pre-request"),
            (Phase::BeforeResponse, None, "Before Response"),
            (Phase::PostResponse, Some("test"), "Post-response"),
        ] {
            let Some(script) = script(phase) else {
                continue;
            };
            let Some(listen) = listen else {
                self.report.lost(
                    "before_response",
                    "The Before Response script was left out: Postman has no such phase.",
                );
                continue;
            };
            if script.priority != 0.0 {
                self.report.manual(
                    "script_priority",
                    format!("The priority of the {name} script was left out. Postman always runs collection, then folder, then request scripts."),
                );
            }
            let bare = super::scripts::without_text(&script.code);
            for call in ["pm.context", "pm.request.bodyType", "pm.request.auth"] {
                if bare.contains(call) {
                    self.report.manual(
                        "script_api",
                        format!("The {name} script uses {call}, which Postman does not have."),
                    );
                }
            }
            let lines = script.code.split('\n').map(Value::from).collect();
            events.push(object([
                ("listen", some(listen)),
                (
                    "script",
                    Some(object([
                        ("type", some("text/javascript")),
                        ("exec", Some(Value::Array(lines))),
                    ])),
                ),
            ]));
        }
        Some(events).filter(|e| !e.is_empty()).map(Value::Array)
    }

    fn endpoint(&mut self, at: usize, headers: &[Row]) -> Option<Value> {
        let endpoint = &self.collection.endpoints[at];
        self.at(
            self.collection.endpoint_path(at),
            Place {
                collection: Some(0),
                folder: endpoint.folder,
                endpoint: Some(at),
                environment: None,
            },
        );
        match endpoint.protocol {
            Protocol::Http => Some(self.request(endpoint, headers)),
            Protocol::Grpc => {
                self.report.lost(
                    "protocol_unsupported",
                    "gRPC requests cannot be in a Postman v2.1 file. The request was left out.",
                );
                None
            }
            Protocol::Fix => {
                self.report.lost(
                    "protocol_unsupported",
                    "Postman has no FIX sessions. The request was left out.",
                );
                None
            }
        }
    }

    fn request(&mut self, endpoint: &Endpoint, defaults: &[Row]) -> Value {
        let mut request = Request::from_config(&endpoint.config);
        only_last_enabled(&mut request.headers);
        self.add_defaults(&mut request, defaults);
        let body = self.body(&mut request);
        let config = Value::Object(endpoint.config.clone());
        let events = self.events(|phase| request_script(Some(&config), phase));
        let behaviour = (body.is_some() && PRUNED.contains(&request.method.as_str()))
            .then(|| object([("disableBodyPruning", Some(Value::Bool(true)))]));
        let value = object([
            ("method", some(&request.method)),
            (
                "header",
                Some(Value::Array(
                    request
                        .headers
                        .iter()
                        .filter(|r| r.is_named())
                        .map(|r| row_value(r, r.value.clone()))
                        .collect(),
                )),
            ),
            ("body", body),
            ("auth", auth_value(&request.auth)),
            ("url", Some(url_value(&request))),
            ("description", non_empty(&request.description)),
        ]);
        let examples = endpoint
            .example
            .iter()
            .map(|example| example_value(example, &value))
            .collect();
        object([
            ("name", some(&endpoint.name)),
            ("event", events),
            ("protocolProfileBehavior", behaviour),
            ("request", Some(value)),
            ("response", Some(Value::Array(examples))),
        ])
    }

    /// Adds the default headers the request does not set, as the sender does.
    fn add_defaults(&mut self, request: &mut Request, defaults: &[Row]) {
        let mut added = false;
        for row in defaults.iter().filter(|r| r.enabled && r.is_named()) {
            if request.header(&row.name).is_none() {
                request.headers.push(row.clone());
                added = true;
            }
        }
        self.copied_headers += usize::from(added);
    }

    fn body(&mut self, request: &mut Request) -> Option<Value> {
        let raw = |text: &str, language: &str| {
            object([
                ("mode", some("raw")),
                ("raw", some(text)),
                (
                    "options",
                    Some(object([(
                        "raw",
                        Some(object([("language", some(language))])),
                    )])),
                ),
            ])
        };
        match request.body_type {
            BodyType::None => None,
            BodyType::Json | BodyType::Text | BodyType::Form if request.body.is_empty() => None,
            BodyType::Json => {
                if has_json_comments(&request.body) {
                    self.report.manual(
                        "json_comments",
                        "The JSON body has comments. API Lab removes them when it sends the request; check that your Postman version does too.",
                    );
                }
                Some(raw(&request.body, "json"))
            }
            BodyType::Text => Some(raw(&request.body, text_language(request))),
            BodyType::Form => Some(match form_rows(&request.body) {
                Some(rows) => object([
                    ("mode", some("urlencoded")),
                    (
                        "urlencoded",
                        Some(Value::Array(
                            rows.iter()
                                .map(|r| {
                                    object([
                                        ("key", some(&r.name)),
                                        ("value", some(&r.value)),
                                        ("type", some("text")),
                                    ])
                                })
                                .collect(),
                        )),
                    ),
                ]),
                // Not a list of fields, such as one variable with the whole body.
                None => {
                    if request.header("content-type").is_none() {
                        request.headers.push(Row::new(
                            "Content-Type",
                            "application/x-www-form-urlencoded",
                        ));
                    }
                    raw(&request.body, "text")
                }
            }),
            BodyType::Multipart => Some(object([
                ("mode", some("formdata")),
                (
                    "formdata",
                    Some(Value::Array(
                        request
                            .multipart
                            .iter()
                            .map(|field| self.multipart_field(field))
                            .collect(),
                    )),
                ),
            ])),
            BodyType::Binary => {
                let name = json::parse(&request.body)
                    .ok()
                    .and_then(|file| Some(file.get("filename")?.as_str()?.to_owned()))
                    .unwrap_or_default();
                self.file_left_out("The body's file", &name);
                Some(object([
                    ("mode", some("file")),
                    ("file", Some(object([("src", non_empty(&name))]))),
                ]))
            }
        }
    }

    fn multipart_field(&mut self, field: &MultipartField) -> Value {
        let content_type = non_empty(&field.content_type);
        let disabled = flag(!field.enabled);
        let Some(filename) = &field.filename else {
            return object([
                ("key", some(&field.name)),
                ("value", some(&field.value)),
                ("type", some("text")),
                ("contentType", content_type),
                ("disabled", disabled),
            ]);
        };
        self.file_left_out(&format!("The file of field {}", field.name), filename);
        object([
            ("key", some(&field.name)),
            ("type", some("file")),
            ("src", some(filename)),
            ("contentType", content_type),
            ("disabled", disabled),
        ])
    }

    fn file_left_out(&mut self, what: &str, name: &str) {
        let name = if name.is_empty() {
            String::new()
        } else {
            format!(" ({name})")
        };
        self.report.manual(
            "file_missing",
            format!("{what}{name} is not in the export. Choose it again in Postman."),
        );
    }
}

fn is_synced(folder: &Folder) -> bool {
    folder.grpc_url.is_some()
        || folder.swagger_url.is_some()
        || folder
            .settings
            .get("swagger_base_url")
            .is_some_and(Value::is_truthy)
}

/// Default headers of a collection or folder; `None` when it has no list of its own.
fn header_rows(settings: &Object) -> Option<Vec<Row>> {
    let list = settings.get("headers")?.as_array()?;
    let text = |row: &Value, key: &str| {
        row.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    Some(
        list.iter()
            .map(|row| Row {
                name: text(row, "key"),
                value: text(row, "value"),
                description: text(row, "description"),
                enabled: row.get("enabled") != Some(&Value::Bool(false)),
            })
            .collect(),
    )
}

/// API Lab sends one header per name, the last one. Postman sends all that are on.
fn only_last_enabled(headers: &mut [Row]) {
    for at in 0..headers.len() {
        let is_repeated = headers[at + 1..].iter().any(|later| {
            later.enabled
                && later
                    .name
                    .trim()
                    .eq_ignore_ascii_case(headers[at].name.trim())
        });
        if is_repeated {
            headers[at].enabled = false;
        }
    }
}

fn row_value(row: &Row, value: String) -> Value {
    object([
        ("key", some(row.name.trim())),
        ("value", Some(Value::from(value))),
        ("description", non_empty(&row.description)),
        ("disabled", flag(!row.enabled)),
    ])
}

fn auth_value(auth: &Auth) -> Option<Value> {
    let attributes = |list: &[(&str, &str)]| {
        Value::Array(
            list.iter()
                .map(|(key, value)| {
                    object([
                        ("key", some(key)),
                        ("value", some(value)),
                        ("type", some("string")),
                    ])
                })
                .collect(),
        )
    };
    let typed = |kind: &str, list: &[(&str, &str)]| {
        let mut auth = Object::new();
        auth.insert("type", Value::from(kind));
        auth.insert(kind, attributes(list));
        Some(Value::Object(auth))
    };
    match auth {
        Auth::Inherit => None,
        Auth::Bearer { token } => {
            let token = token.trim();
            // API Lab accepts a token that repeats the scheme.
            let bare = match token.get(..7) {
                Some(start) if start.eq_ignore_ascii_case("bearer ") => token[7..].trim(),
                _ => token,
            };
            typed("bearer", &[("token", bare)])
        }
        Auth::Basic { username, password } => {
            typed("basic", &[("username", username), ("password", password)])
        }
        Auth::Custom { name, value } if !name.trim().is_empty() => typed(
            "apikey",
            &[("key", name.trim()), ("value", value), ("in", "header")],
        ),
        Auth::None | Auth::Custom { .. } => Some(object([("type", some("noauth"))])),
    }
}

/// The URL in parts: Postman builds the request from those, not from `raw`.
fn url_value(request: &Request) -> Value {
    let base = convert_swagger_path_to_api_path(request.url.trim());
    let (rest, hash) = match base.split_once('#') {
        Some((rest, hash)) => (rest, Some(hash)),
        None => (base.as_str(), None),
    };
    let (protocol, rest) = match rest.split_once("://") {
        Some((protocol, rest)) if !protocol.contains(['/', '{']) => (Some(protocol), rest),
        _ => (None, rest),
    };
    let (authority, path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, Some(path)),
        None => (rest, None),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            (host, Some(port))
        }
        _ => (authority, None),
    };
    let query: Vec<Value> = request
        .query
        .iter()
        .filter(|r| r.is_named())
        .map(|r| {
            object([
                ("key", some(&encode_query_param_component(r.name.trim()))),
                ("value", some(&encode_query_param_component(&r.value))),
                ("description", non_empty(&r.description)),
                ("disabled", flag(!r.enabled)),
            ])
        })
        .collect();
    let names = super::request::path_variable_names(&base);
    let variables: Vec<Value> = names
        .iter()
        .map(|name| {
            let saved = request.path_variables.iter().find(|r| r.name == *name);
            // A value that is off leaves `:name` in the URL.
            let value = match saved {
                Some(row) if !row.enabled => format!(":{name}"),
                Some(row) => row.value.clone(),
                None => String::new(),
            };
            object([
                ("key", some(name)),
                ("value", Some(Value::from(value))),
                (
                    "description",
                    saved.and_then(|row| non_empty(&row.description)),
                ),
            ])
        })
        .collect();
    let list = |text: &str, separator: char| {
        Value::Array(text.split(separator).map(Value::from).collect())
    };
    let raw = super::request::url_with_query(&base, &request.query);
    object([
        ("raw", some(&raw)),
        ("protocol", protocol.map(Value::from)),
        (
            "host",
            Some(host).filter(|h| !h.is_empty()).map(|h| list(h, '.')),
        ),
        ("port", port.map(Value::from)),
        ("path", path.map(|p| list(p, '/'))),
        ("hash", hash.map(Value::from)),
        (
            "query",
            Some(query).filter(|q| !q.is_empty()).map(Value::Array),
        ),
        (
            "variable",
            Some(variables).filter(|v| !v.is_empty()).map(Value::Array),
        ),
    ])
}

/// The fields of a form body, or `None` when writing them back would give another text.
fn form_rows(body: &str) -> Option<Vec<Row>> {
    let rows: Vec<Row> = parse_query_pairs(&format!("?{body}"))
        .into_iter()
        .map(|(name, value)| Row::new(name, value))
        .collect();
    let is_list = body.split('&').all(|part| {
        part.split_once('=')
            .is_some_and(|(name, _)| !name.is_empty())
    });
    let decoded = |text: &str| {
        parse_query_pairs(&format!("?{text}"))
            .into_iter()
            .collect::<Vec<_>>()
    };
    (is_list && !rows.is_empty() && decoded(&form_text(&rows)) == decoded(body)).then_some(rows)
}

/// The language Postman shows a text body in. It also decides the `Content-Type` Postman adds,
/// so it follows the one the request sets.
fn text_language(request: &Request) -> &'static str {
    let content_type = request
        .header("content-type")
        .map(|h| h.value.to_lowercase())
        .unwrap_or_default();
    ["xml", "html", "javascript"]
        .into_iter()
        .find(|language| content_type.contains(language))
        .unwrap_or("text")
}

/// Whether a body has `//` or `/* */` outside its strings.
fn has_json_comments(body: &str) -> bool {
    let mut in_string = false;
    let mut escaped = false;
    let mut before = ' ';
    for c in body.chars() {
        if in_string {
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => in_string = false,
                _ => {}
            }
        } else if before == '/' && matches!(c, '/' | '*') {
            return true;
        } else if c == '"' {
            in_string = true;
        }
        before = c;
    }
    false
}

fn example_value(example: &Example, request: &Value) -> Value {
    let mut content_type = String::new();
    let mut headers = Vec::new();
    for (name, value) in example.headers.iter() {
        let value = value.to_display();
        if name.eq_ignore_ascii_case("content-type") {
            content_type = value.to_lowercase();
        }
        // A live response joins its cookies with line breaks.
        if name.eq_ignore_ascii_case("set-cookie") {
            headers.extend(
                value
                    .lines()
                    .map(|cookie| object([("key", some(name)), ("value", some(cookie))])),
            );
        } else {
            headers.push(object([
                ("key", some(name)),
                ("value", Some(Value::from(value))),
            ]));
        }
    }
    let language = ["json", "xml", "html"]
        .into_iter()
        .find(|language| content_type.contains(language))
        .unwrap_or("text");
    object([
        ("name", some("Saved response")),
        ("originalRequest", Some(request.clone())),
        ("code", Some(Value::Number(f64::from(example.status_code)))),
        ("_postman_previewlanguage", some(language)),
        ("header", Some(Value::Array(headers))),
        ("cookie", Some(Value::Array(Vec::new()))),
        (
            "responseTime",
            (example.response_time_ms > 0)
                .then(|| Value::Number(f64::from(example.response_time_ms))),
        ),
        ("body", some(&example.body)),
    ])
}
