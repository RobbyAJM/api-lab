//! Reads Postman collections (v2.1 and v2.0) and environment files.

use super::model::{clean_name, Collection, Environment, Example, Protocol, Report, Variable};
use super::reader::{
    self, example, file_name, items, method, number, push_variable, text, ReadAuth, Reader, Scope,
};
use super::request::{
    form_text, url_without_query, Auth, BodyType, MultipartField, Request, Row, Scripts,
};
use crate::js::json::{self, Object, Value};
use crate::url_query::parse_query_pairs;

/// Fields that identify or describe an item inside Postman and mean nothing elsewhere.
const BOOKKEEPING: [&str; 12] = [
    "id",
    "uid",
    "_postman_id",
    "_postman_isSubFolder",
    "_postman_previewlanguage",
    "_postman_previewtype",
    "_exporter_id",
    "_collection_link",
    "createdAt",
    "updatedAt",
    "owner",
    "name",
];

/// Reads one collection, and the variables that belong to it.
///
/// # Errors
///
/// When the document has no list of requests.
pub fn read_collection(
    doc: &Value,
    report: &mut Report,
) -> Result<(Collection, Vec<Variable>), String> {
    let items = doc
        .get("item")
        .and_then(Value::as_array)
        .ok_or("The collection has no list of requests (`item`).")?;
    let info = doc.get("info");
    let name = clean_name(
        &text(info.and_then(|i| i.get("name"))),
        "Imported collection",
        report,
    );
    report.path = vec![name.clone()];
    known_fields(
        doc,
        &[
            "info",
            "item",
            "event",
            "variable",
            "auth",
            "protocolProfileBehavior",
        ],
        report,
    );

    let mut reader = Reader {
        report,
        tool: "Postman",
        collection: Collection {
            name,
            ..Collection::default()
        },
        variables: Vec::new(),
    };
    let mut scope = Scope::default();
    reader.collection.settings = reader.item_settings(doc, info, &mut scope);
    reader.variables = reader.variable_list(doc.get("variable"));
    reader.children(items, &scope);
    Ok((reader.collection, reader.variables))
}

/// Reads an environment or globals file.
pub fn read_environment(doc: &Value, report: &mut Report) -> Environment {
    let name = clean_name(&text(doc.get("name")), "Imported environment", report);
    report.path = vec![name.clone()];
    let mut variables: Vec<Variable> = Vec::new();
    for item in doc
        .get("values")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let key = text(item.get("key")).trim().to_owned();
        if key.is_empty() {
            continue;
        }
        if item.get("enabled") == Some(&Value::Bool(false)) {
            report.info(
                "variable_disabled",
                format!("{key} is turned off in Postman and was not imported."),
            );
            continue;
        }
        push_variable(&mut variables, variable(key, item), report);
    }
    Environment { name, variables }
}

fn variable(key: String, item: &Value) -> Variable {
    Variable {
        key,
        value: item
            .get("value")
            .filter(|v| !v.is_null())
            .map(|v| text(Some(v))),
        is_sensitive: item.get("type").and_then(Value::as_str) == Some("secret"),
    }
}

impl Reader<'_> {
    fn children(&mut self, items: &[Value], scope: &Scope) {
        for (index, item) in items.iter().enumerate() {
            let sort_order = i32::try_from(index).unwrap_or(i32::MAX);
            let raw_name = text(item.get("name"));
            if let Some(children) = item.get("item").and_then(Value::as_array) {
                self.folder(item, &raw_name, children, sort_order, scope);
            } else if let Some(request) = item.get("request").filter(|r| !r.is_null()) {
                self.request(item, &raw_name, request, sort_order, scope);
            } else {
                self.skipped(&raw_name, "item_unreadable", "This entry has no request.");
            }
        }
    }

    fn folder(
        &mut self,
        item: &Value,
        raw_name: &str,
        children: &[Value],
        sort_order: i32,
        scope: &Scope,
    ) {
        let mut folder = self.open_folder(raw_name, sort_order, scope);
        known_fields(
            item,
            &[
                "item",
                "description",
                "event",
                "variable",
                "auth",
                "protocolProfileBehavior",
            ],
            self.report,
        );

        if let Some(at) = folder.at {
            let settings = self.item_settings(item, Some(item), &mut folder.scope);
            self.collection.folders[at].settings = settings;
        }
        for variable in self.variable_list(item.get("variable")) {
            self.folder_variable(variable);
        }
        self.children(children, &folder.scope);
        self.close_folder(&folder);
    }

    fn request(
        &mut self,
        item: &Value,
        raw_name: &str,
        raw: &Value,
        sort_order: i32,
        scope: &Scope,
    ) {
        self.endpoint(raw_name, sort_order, scope, |reader| {
            reader.request_config(item, raw, scope)
        });
    }

    fn request_config(
        &mut self,
        item: &Value,
        raw: &Value,
        scope: &Scope,
    ) -> (Protocol, Object, Option<Example>) {
        known_fields(
            item,
            &[
                "request",
                "response",
                "description",
                "event",
                "variable",
                "protocolProfileBehavior",
            ],
            self.report,
        );
        let request = self.http_request(item, raw, scope);
        let example = self.examples(item.get("response"));
        for variable in self.variable_list(item.get("variable")) {
            self.folder_variable(variable);
        }
        (Protocol::Http, request.into_config(), example)
    }

    fn http_request(&mut self, item: &Value, raw: &Value, scope: &Scope) -> Request {
        // A request may be just its URL.
        let is_url = raw.as_str().is_some();
        let field = |key: &str| if is_url { None } else { raw.get(key) };
        if !is_url {
            known_fields(
                raw,
                &[
                    "url",
                    "method",
                    "header",
                    "body",
                    "auth",
                    "description",
                    "proxy",
                    "certificate",
                ],
                self.report,
            );
        }

        let mut request = Request {
            method: method(field("method"), self.report),
            description: description(field("description").or_else(|| item.get("description"))),
            scripts: self.events(item.get("event")),
            ..Request::default()
        };
        self.url(if is_url { Some(raw) } else { field("url") }, &mut request);
        self.set_headers(header_rows(field("header")), &mut request);
        self.body(field("body"), &mut request);
        let auth = self.auth(field("auth"), false);
        Self::set_auth(auth, scope, &mut request);

        if field("proxy").is_some_and(is_active) {
            self.report.manual(
                "proxy",
                "The request uses its own proxy, which API Lab cannot set.",
            );
        }
        if field("certificate").is_some_and(is_active) {
            self.report.manual(
                "certificate",
                "The request uses a client certificate, which API Lab cannot send.",
            );
        }
        self.behaviour(item.get("protocolProfileBehavior"));
        request
    }

    fn url(&mut self, url: Option<&Value>, request: &mut Request) {
        let raw = match url {
            Some(Value::String(raw)) => raw.clone(),
            Some(object) if object.as_object().is_some() => object
                .get("raw")
                .and_then(Value::as_str)
                .filter(|raw| !raw.trim().is_empty())
                .map_or_else(|| assemble_url(object), str::to_owned),
            _ => String::new(),
        };
        let raw = raw.trim();
        let listed: Vec<Row> = name_value_rows(url.and_then(|u| u.get("query")));
        request.query = if listed.is_empty() {
            parse_query_pairs(raw)
                .into_iter()
                .map(|(name, value)| Row::new(name, value))
                .collect()
        } else {
            // The file has these as typed: escapes and `+` are not decoded yet.
            listed
                .into_iter()
                .map(|row| Row {
                    name: crate::url_query::decode_query_component(&row.name),
                    value: crate::url_query::decode_query_component(&row.value),
                    ..row
                })
                .collect()
        };
        self.drop_unnamed_query(request);
        let values = name_value_rows(url.and_then(|u| u.get("variable")));
        self.set_path(&url_without_query(raw), &values, request);
    }

    fn body(&mut self, body: Option<&Value>, request: &mut Request) {
        let Some(body) = body.filter(|b| b.as_object().is_some()) else {
            return;
        };
        known_fields(
            body,
            &[
                "mode",
                "raw",
                "urlencoded",
                "formdata",
                "file",
                "graphql",
                "options",
                "disabled",
            ],
            self.report,
        );
        let mode = text(body.get("mode"));
        if body.get("disabled") == Some(&Value::Bool(true)) {
            self.report.info(
                "body_disabled",
                "The body is turned off in Postman and was not imported.",
            );
            return;
        }
        match mode.as_str() {
            "" | "none" => {}
            "raw" => raw_body(body, request),
            "urlencoded" => self.form_body(body, request),
            "formdata" => self.multipart_body(body, request),
            "file" => {
                request.body_type = BodyType::Binary;
                let file = body.get("file");
                if let Some(content) = file
                    .and_then(|f| f.get("content"))
                    .and_then(Value::as_str)
                    .filter(|c| !c.is_empty())
                {
                    request.body_type = BodyType::Text;
                    content.clone_into(&mut request.body);
                } else {
                    let name = file_name(file.and_then(|f| f.get("src")));
                    self.missing_body_file(&name);
                }
            }
            "graphql" => {
                self.graphql_as_json();
                request.body_type = BodyType::Json;
                request.body = graphql_body(body.get("graphql"));
            }
            other => self.report.lost(
                "body_unsupported",
                format!("Body type \"{other}\" is not supported; the body was left out."),
            ),
        }
    }

    fn form_body(&mut self, body: &Value, request: &mut Request) {
        request.body_type = BodyType::Form;
        let rows = match body.get("urlencoded") {
            // An older form: the encoded text itself.
            Some(Value::String(encoded)) => {
                encoded.clone_into(&mut request.body);
                return;
            }
            other => name_value_rows(other),
        };
        request.body = form_text(&self.enabled_form_rows(rows));
    }

    fn multipart_body(&mut self, body: &Value, request: &mut Request) {
        request.body_type = BodyType::Multipart;
        let list = body.get("formdata");
        self.dropped_descriptions(&name_value_rows(list));
        for row in items(list) {
            let name = text(row.get("key"));
            let content_type = text(row.get("contentType"));
            let src = row.get("src");
            if row.get("type").and_then(Value::as_str) != Some("file") && src.is_none() {
                request.multipart.push(MultipartField {
                    name,
                    value: text(row.get("value")),
                    enabled: row.get("disabled") != Some(&Value::Bool(true)),
                    filename: None,
                    content_type,
                });
                continue;
            }
            // One field per file. They stay off until the user picks the file.
            let files: Vec<String> = match src {
                Some(Value::Array(paths)) if !paths.is_empty() => {
                    paths.iter().map(|p| file_name(Some(p))).collect()
                }
                other => vec![file_name(other)],
            };
            for filename in files {
                self.missing_field_file(&name, &filename);
                request.multipart.push(MultipartField {
                    name: name.clone(),
                    value: String::new(),
                    enabled: false,
                    filename: Some(filename).filter(|f| !f.is_empty()),
                    content_type: content_type.clone(),
                });
            }
        }
    }

    /// `is_shared`: the auth of a collection or folder.
    fn auth(&mut self, auth: Option<&Value>, is_shared: bool) -> ReadAuth {
        let Some(auth) = auth.filter(|a| a.as_object().is_some()) else {
            return ReadAuth::Inherit;
        };
        let kind = text(auth.get("type"));
        let attribute = |name: &str| auth_attribute(auth.get(&kind), name);
        let on = |name: &str| attribute(name).unwrap_or_default();
        match kind.as_str() {
            "" => ReadAuth::Inherit,
            "noauth" => ReadAuth::Header(Auth::None),
            "bearer" => ReadAuth::Header(Auth::Bearer { token: on("token") }),
            "basic" => ReadAuth::Header(Auth::Basic {
                username: on("username"),
                password: on("password"),
            }),
            "apikey" => {
                let (name, value) = (on("key"), on("value"));
                if on("in") != "query" {
                    return ReadAuth::Header(Auth::Custom { name, value });
                }
                self.query_api_key(name, value, is_shared)
            }
            "oauth2" => {
                let prefix = attribute("headerPrefix").unwrap_or_else(|| "Bearer".to_owned());
                self.oauth2(
                    on("accessToken"),
                    on("addTokenTo") == "queryParams",
                    &prefix,
                )
            }
            other => {
                let name = match other {
                    "awsv4" => "AWS Signature",
                    "digest" => "Digest",
                    "hawk" => "Hawk",
                    "ntlm" => "NTLM",
                    "oauth1" => "OAuth 1.0",
                    "edgegrid" => "Akamai EdgeGrid",
                    "jwt" => "JWT Bearer",
                    "asap" => "ASAP",
                    unknown => unknown,
                };
                self.unsupported_auth(name)
            }
        }
    }

    /// Settings of the collection or a folder; `scope` takes what its requests inherit.
    fn item_settings(
        &mut self,
        item: &Value,
        described: Option<&Value>,
        scope: &mut Scope,
    ) -> Object {
        let auth = self.auth(item.get("auth"), true);
        let scripts = self.events(item.get("event"));
        let description = description(described.and_then(|d| d.get("description")));
        self.behaviour(item.get("protocolProfileBehavior"));
        self.settings(auth, description, scripts, scope)
    }

    fn events(&mut self, events: Option<&Value>) -> Scripts {
        let mut scripts = Scripts::default();
        for event in events.and_then(Value::as_array).into_iter().flatten() {
            let script = event.get("script");
            let code = match script.and_then(|s| s.get("exec")).or(script) {
                Some(Value::Array(lines)) => lines
                    .iter()
                    .map(|l| text(Some(l)))
                    .collect::<Vec<_>>()
                    .join("\n"),
                Some(Value::String(code)) => code.clone(),
                _ => String::new(),
            };
            let listen = text(event.get("listen"));
            if script.and_then(|s| s.get("src")).is_some_and(is_active) {
                self.report.lost(
                    "script_external",
                    format!("The {listen} script is in a separate file, which the collection does not contain."),
                );
            }
            if code.trim().is_empty() {
                continue;
            }
            if event.get("disabled") == Some(&Value::Bool(true)) {
                self.report.info(
                    "script_disabled",
                    format!("The {listen} script is turned off in Postman and was not imported."),
                );
                continue;
            }
            let (target, phase) = match listen.as_str() {
                "prerequest" => (&mut scripts.pre_request, "Pre-request"),
                "test" => (&mut scripts.post_response, "Post-response"),
                other => {
                    self.report.lost(
                        "script_unsupported",
                        format!("Scripts for \"{other}\" are not supported."),
                    );
                    continue;
                }
            };
            self.check_script(phase, &code);
            if !target.is_empty() {
                target.push('\n');
            }
            target.push_str(&code);
        }
        scripts
    }

    fn variable_list(&mut self, list: Option<&Value>) -> Vec<Variable> {
        let mut out = Vec::new();
        for item in list.and_then(Value::as_array).into_iter().flatten() {
            let key = Some(text(item.get("key")))
                .filter(|k| !k.trim().is_empty())
                .unwrap_or_else(|| text(item.get("id")));
            let key = key.trim().to_owned();
            if key.is_empty() {
                continue;
            }
            if item.get("disabled") == Some(&Value::Bool(true)) {
                self.report.info(
                    "variable_disabled",
                    format!("{key} is turned off in Postman and was not imported."),
                );
                continue;
            }
            push_variable(&mut out, variable(key, item), self.report);
        }
        out
    }

    fn examples(&mut self, responses: Option<&Value>) -> Option<Example> {
        let examples = items(responses)
            .iter()
            .map(|response| (text(response.get("name")), read_example(response)));
        self.first_example(examples)
    }

    /// Request options that change what is sent.
    fn behaviour(&mut self, options: Option<&Value>) {
        let Some(options) = options.and_then(Value::as_object) else {
            return;
        };
        for (name, value) in options.iter() {
            let is = |expected: bool| *value == Value::Bool(expected);
            let detail = match name.as_str() {
                // API Lab always sends the body the request has.
                "disableBodyPruning" => continue,
                "followRedirects" if is(true) => continue,
                "strictSSL" if is(true) => continue,
                "followRedirects" => {
                    "Postman does not follow redirects here; API Lab does.".to_owned()
                }
                "strictSSL" => {
                    "Postman skips certificate checks here; API Lab always checks them.".to_owned()
                }
                "disabledSystemHeaders" => {
                    let names: Vec<&str> = value
                        .as_object()
                        .into_iter()
                        .flat_map(Object::iter)
                        .filter(|(_, off)| off.is_truthy())
                        .map(|(name, _)| name.as_str())
                        .collect();
                    if names.is_empty() {
                        continue;
                    }
                    format!(
                        "Automatic headers are turned off in Postman ({}); API Lab may send them.",
                        names.join(", ")
                    )
                }
                _ if is(false) => continue,
                other => format!("The Postman setting \"{other}\" has no equivalent."),
            };
            self.report.manual("request_setting", detail);
        }
    }
}

/// v2.1 stores auth attributes as `[{ key, value }]`, v2.0 as an object.
fn auth_attribute(attributes: Option<&Value>, name: &str) -> Option<String> {
    let value = match attributes? {
        Value::Array(list) => list
            .iter()
            .find(|a| a.get("key").and_then(Value::as_str) == Some(name))?
            .get("value"),
        object => object.get(name),
    };
    value.filter(|v| !v.is_null()).map(|v| text(Some(v)))
}

fn raw_body(body: &Value, request: &mut Request) {
    let language = text(
        body.get("options")
            .and_then(|o| o.get("raw"))
            .and_then(|r| r.get("language")),
    );
    request.body = text(body.get("raw"));
    let content_type = request
        .header("content-type")
        .map(|h| h.value.to_lowercase());
    let is_json = language == "json"
        || (matches!(language.as_str(), "" | "text")
            && content_type.as_ref().is_some_and(|c| c.contains("json")));
    if request.body.is_empty() && language.is_empty() {
        return;
    }
    request.body_type = if is_json {
        BodyType::Json
    } else {
        BodyType::Text
    };
    let implied = match language.as_str() {
        "xml" => "application/xml",
        "html" => "text/html",
        "javascript" => "application/javascript",
        _ => return,
    };
    if content_type.is_none() {
        request.headers.push(Row::new("Content-Type", implied));
    }
}

fn graphql_body(graphql: Option<&Value>) -> String {
    let field = |key: &str| graphql.and_then(|g| g.get(key));
    let variables = match field("variables") {
        Some(Value::String(json)) => json.clone(),
        Some(object) if object.is_object_like() => json::stringify_pretty(object, "  "),
        _ => String::new(),
    };
    reader::graphql_body(
        &text(field("query")),
        &variables,
        &text(field("operationName")),
    )
}

fn read_example(response: &Value) -> Option<Example> {
    example(
        number(response.get("code")),
        &header_rows(response.get("header")),
        text(response.get("body")),
        number(response.get("responseTime")),
    )
}

/// Headers as rows, or as the text of a header block.
fn header_rows(headers: Option<&Value>) -> Vec<Row> {
    match headers {
        Some(Value::String(lines)) => lines
            .lines()
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| Row::new(name.trim(), value.trim()))
            .collect(),
        other => name_value_rows(other),
    }
}

/// `[{ key, value, description, disabled }]`, or an object of name → value.
fn name_value_rows(list: Option<&Value>) -> Vec<Row> {
    match list {
        Some(Value::Array(rows)) => rows
            .iter()
            .filter(|r| r.as_object().is_some())
            .map(|r| Row {
                name: Some(text(r.get("key")))
                    .filter(|k| !k.is_empty())
                    .unwrap_or_else(|| text(r.get("id"))),
                value: text(r.get("value")),
                description: description(r.get("description")),
                enabled: r.get("disabled") != Some(&Value::Bool(true)),
            })
            .collect(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(name, value)| Row::new(name.as_str(), text(Some(value))))
            .collect(),
        _ => Vec::new(),
    }
}

/// A URL object without `raw`.
fn assemble_url(url: &Value) -> String {
    let joined = |value: Option<&Value>, separator: &str| match value {
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| text(Some(p.get("value").unwrap_or(p))))
            .collect::<Vec<_>>()
            .join(separator),
        other => text(other),
    };
    let mut out = String::new();
    let protocol = text(url.get("protocol"));
    if !protocol.is_empty() {
        out.push_str(protocol.trim_end_matches("://"));
        out.push_str("://");
    }
    out.push_str(&joined(url.get("host"), "."));
    let port = text(url.get("port"));
    if !port.is_empty() {
        out.push(':');
        out.push_str(&port);
    }
    let path = joined(url.get("path"), "/");
    if !path.is_empty() {
        out.push('/');
        out.push_str(path.trim_start_matches('/'));
    }
    let hash = text(url.get("hash"));
    if !hash.is_empty() {
        out.push('#');
        out.push_str(&hash);
    }
    out
}

/// A description: text, or `{ content, type }`.
fn description(value: Option<&Value>) -> String {
    match value {
        Some(v) if v.as_object().is_some() => text(v.get("content")),
        other => text(other),
    }
}

/// Whether an optional object says anything.
fn is_active(value: &Value) -> bool {
    match value {
        Value::Object(map) => !map.is_empty() && map.get("disabled") != Some(&Value::Bool(true)),
        other => other.is_truthy(),
    }
}

fn known_fields(item: &Value, known: &[&str], report: &mut Report) {
    reader::known_fields(item, known, &BOOKKEEPING, report);
}
