//! Reads Bruno collections in the OpenCollection format. [`super::bruno_files`] brings a
//! folder of files into the shape of a single file first.

use std::collections::BTreeSet;

use super::bruno_script::{assertion, commented, expression};
use super::model::{
    clean_name, listed, Collection, Environment, Example, Place, Protocol, Report, Variable,
};
use super::reader::{
    example, file_name, graphql_body, items, known_fields, method, number, push_variable, text,
    token_auth, Counts, ReadAuth, Reader, Scope, Target,
};
use super::request::{
    form_text, set_name_value_rows, url_without_query, Auth, BodyType, MultipartField, Request,
    Row, Scripts,
};
use crate::js::json::{self, Object, Value};
use crate::url_query::parse_query_pairs;

/// The part of an item that says what kind of request it is.
pub const REQUEST_KEYS: [&str; 4] = ["http", "graphql", "grpc", "websocket"];

/// Reads a collection with everything in one document.
pub fn read_collection(doc: &Value, to: &mut Target<'_>) -> Counts {
    let info = doc.get("info");
    let name = clean_name(
        &text(info.and_then(|i| i.get("name"))),
        "Imported collection",
        &mut *to.report,
    );
    let index = to.bundle.collections.len();
    let config = doc.get("config");
    let first = to.bundle.environments.len();
    let environments = read_environments(
        items(config.and_then(|c| c.get("environments"))),
        first,
        &mut *to.report,
    );

    to.report.path = vec![name.clone()];
    to.report.place = Place {
        collection: Some(index),
        ..Place::default()
    };
    known_fields(
        doc,
        &["info", "config", "items", "request", "docs"],
        // `extensions` holds Bruno's own settings, such as files to ignore.
        &["opencollection", "bundled", "extensions"],
        &mut *to.report,
    );
    let mut reader = Bruno {
        base: Reader {
            report: &mut *to.report,
            tool: "Bruno",
            collection: Collection {
                name,
                ..Collection::default()
            },
            variables: Vec::new(),
        },
        environments: &environments,
    };
    if let Some(config) = config {
        reader.config(config);
    }
    let request = doc.get("request");
    reader.base.variables = read_variables(
        items(request.and_then(|r| r.get("variables"))),
        reader.base.report,
    );
    let mut scope = Scope::default();
    reader.base.collection.settings = reader.item_settings(doc, info, false, &mut scope);
    reader.children(items(doc.get("items")), &scope);

    let (collection, variables) = (reader.base.collection, reader.base.variables);
    let counts = Counts {
        requests: collection.endpoints.len(),
        variables: variables.len()
            + environments
                .iter()
                .map(|e| e.variables.len())
                .sum::<usize>(),
    };
    to.bundle.collections.push(collection);
    to.loose.collections.push((index, variables));
    to.bundle.environments.extend(environments);
    counts
}

/// Reads an environment file that was picked without its collection.
pub fn read_environment(doc: &Value, to: &mut Target<'_>) -> Counts {
    let first = to.bundle.environments.len();
    let environments = read_environments(std::slice::from_ref(doc), first, &mut *to.report);
    let variables = environments.iter().map(|e| e.variables.len()).sum();
    to.bundle.environments.extend(environments);
    Counts {
        requests: 0,
        variables,
    }
}

/// `first` is the position of the first one in the bundle.
fn read_environments(list: &[Value], first: usize, report: &mut Report) -> Vec<Environment> {
    let raw_name = |item: &Value| text(item.get("name"));
    let mut read: Vec<Environment> = list
        .iter()
        .enumerate()
        .map(|(at, item)| {
            let name = clean_name(&raw_name(item), "Imported environment", report);
            report.path = vec![name.clone()];
            report.place = Place {
                environment: Some(first + at),
                ..Place::default()
            };
            known_fields(
                item,
                &["name", "variables", "externalSecrets", "extends"],
                &["color", "description"],
                report,
            );
            let mut variables = read_variables(items(item.get("variables")), report);
            read_external(item.get("externalSecrets"), &mut variables, report);
            Environment { name, variables }
        })
        .collect();

    // An environment has the variables of those it extends.
    let own: Vec<Vec<Variable>> = read.iter().map(|e| e.variables.clone()).collect();
    for (at, environment) in read.iter_mut().enumerate() {
        let mut seen = BTreeSet::from([at]);
        let mut current = at;
        loop {
            let parent = text(list[current].get("extends"));
            if parent.is_empty() {
                break;
            }
            let next = list.iter().position(|item| raw_name(item) == parent);
            let Some(next) = next.filter(|next| seen.insert(*next)) else {
                report.path = vec![environment.name.clone()];
                report.place = Place {
                    environment: Some(first + at),
                    ..Place::default()
                };
                report.manual(
                    "environment_parent",
                    format!("It extends the environment \"{parent}\", which was not found. Add its variables."),
                );
                break;
            };
            for variable in &own[next] {
                if !environment.variables.iter().any(|v| v.key == variable.key) {
                    environment.variables.push(variable.clone());
                }
            }
            current = next;
        }
    }
    read
}

fn read_variables(list: &[Value], report: &mut Report) -> Vec<Variable> {
    let mut variables = Vec::new();
    let mut blank = Vec::new();
    let mut off = Vec::new();
    for item in list {
        let name = text(item.get("name")).trim().to_owned();
        if name.is_empty() {
            continue;
        }
        if item.get("disabled") == Some(&Value::Bool(true)) {
            off.push(name);
            continue;
        }
        if item.get("secret") == Some(&Value::Bool(true)) {
            blank.push(name.clone());
            let new = Variable {
                key: name,
                value: None,
                is_sensitive: true,
            };
            push_variable(&mut variables, new, report);
            continue;
        }
        let value = chosen(
            item.get("value"),
            "value",
            &format!("Variable {name}"),
            report,
        );
        let (value, nested) = typed(value);
        let mut add = |key: String, value: String| {
            let new = Variable {
                key,
                value: Some(value),
                is_sensitive: false,
            };
            push_variable(&mut variables, new, report);
        };
        add(name.clone(), value);
        if let Some(nested) = nested {
            flatten(&name, &nested, &mut add);
        }
    }
    if !off.is_empty() {
        report.info(
            "variable_disabled",
            format!(
                "Variables turned off in Bruno were not imported: {}.",
                listed(off.iter().map(String::as_str))
            ),
        );
    }
    warn_blank(&blank, report);
    variables
}

fn warn_blank(names: &[String], report: &mut Report) {
    if !names.is_empty() {
        report.manual(
            "value_left_out",
            format!(
                "Enter the values of {}: Bruno does not store secrets in its files.",
                listed(names.iter().map(String::as_str))
            ),
        );
    }
}

/// A plain value, or `{ type, data }`. The second part is set for an object.
fn typed(value: Option<&Value>) -> (String, Option<Value>) {
    let Some(data) = value.and_then(|v| v.get("data")) else {
        return (text(value), None);
    };
    let written = text(Some(data));
    let is_object = value.and_then(|v| v.get("type")).and_then(Value::as_str) == Some("object");
    let nested = is_object.then(|| json::parse(&written).ok()).flatten();
    (written, nested.filter(Value::is_object_like))
}

/// `{{user.name}}` reads a property of the variable `user`; here that is a variable too.
fn flatten(name: &str, value: &Value, add: &mut impl FnMut(String, String)) {
    let mut step = |key: &str, value: &Value| {
        let key = format!("{name}.{key}");
        add(key.clone(), text(Some(value)));
        flatten(&key, value, add);
    };
    match value {
        Value::Object(map) => map.iter().for_each(|(key, value)| step(key, value)),
        Value::Array(list) => list
            .iter()
            .enumerate()
            .for_each(|(at, value)| step(&at.to_string(), value)),
        _ => {}
    }
}

/// Secrets that Bruno fetches from a vault, used as `{{$secrets.name.key}}`.
fn read_external(external: Option<&Value>, variables: &mut Vec<Variable>, report: &mut Report) {
    let names: Vec<String> = items(external.and_then(|e| e.get("variables")))
        .iter()
        .map(|v| text(v.get("name")))
        .filter(|name| !name.is_empty())
        .collect();
    if names.is_empty() {
        return;
    }
    let kind = text(external.and_then(|e| e.get("type")));
    report.manual(
        "secret_provider",
        format!(
            "{} came from a secret manager ({kind}), which API Lab cannot ask. Enter the values.",
            listed(names.iter().map(String::as_str))
        ),
    );
    for key in names {
        let new = Variable {
            key,
            value: None,
            is_sensitive: true,
        };
        push_variable(variables, new, report);
    }
}

/// Some values can have several titled variants, of which one is selected.
fn chosen<'v>(
    value: Option<&'v Value>,
    key: &str,
    what: &str,
    report: &mut Report,
) -> Option<&'v Value> {
    let Some(variants) = value.and_then(Value::as_array) else {
        return value;
    };
    if variants.len() > 1 {
        report.info(
            "variants",
            format!(
                "{what} has {} variants in Bruno. Only the selected one was imported.",
                variants.len()
            ),
        );
    }
    variants
        .iter()
        .find(|v| v.get("selected") == Some(&Value::Bool(true)))
        .or_else(|| variants.first())
        .and_then(|v| v.get(key))
}

struct Bruno<'r> {
    base: Reader<'r>,
    /// The environments of the collection, which a folder's variables win over in Bruno.
    environments: &'r [Environment],
}

impl Bruno<'_> {
    fn config(&mut self, config: &Value) {
        let report = &mut *self.base.report;
        known_fields(
            config,
            &["environments", "protobuf", "proxy", "clientCertificates"],
            &[],
            report,
        );
        if !items(config.get("clientCertificates")).is_empty() {
            report.manual(
                "certificate",
                "The collection uses its own certificates, which API Lab cannot use.",
            );
        }
        let proxy = config.get("proxy");
        let uses_proxy = proxy
            .and_then(|p| p.get("config"))
            .is_some_and(Value::is_truthy)
            && proxy.and_then(|p| p.get("disabled")) != Some(&Value::Bool(true));
        if uses_proxy {
            report.manual(
                "proxy",
                "The collection has its own proxy, which API Lab cannot use.",
            );
        }
        if config.get("protobuf").is_some_and(Value::is_truthy) {
            report.info(
                "grpc_schema",
                "The proto files were not imported. API Lab asks the server, which needs gRPC reflection turned on.",
            );
        }
    }

    fn children(&mut self, list: &[Value], scope: &Scope) {
        for (index, item) in in_order(list).into_iter().enumerate() {
            let sort_order = i32::try_from(index).unwrap_or(i32::MAX);
            let info = item.get("info");
            let name = text(info.and_then(|i| i.get("name")));
            let kind = match text(info.and_then(|i| i.get("type"))) {
                kind if kind.is_empty() => text(item.get("type")),
                kind => kind,
            };
            let has = |key: &str| item.get(key).is_some_and(|v| !v.is_null());
            if is_folder(item) {
                self.folder(item, &name, sort_order, scope);
            } else if has("http") || has("graphql") {
                self.base.endpoint(&name, sort_order, scope, |base| {
                    http_config(base, item, scope)
                });
            } else if has("grpc") {
                self.base
                    .endpoint(&name, sort_order, scope, |base| grpc_config(base, item));
            } else {
                let what = match kind.as_str() {
                    "websocket" => "WebSocket requests are not supported.",
                    _ if has("websocket") => "WebSocket requests are not supported.",
                    "script" => "Script files are not supported.",
                    "app" => "Bruno apps are not supported.",
                    _ => {
                        self.base
                            .skipped(&name, "item_unreadable", "This entry has no request.");
                        continue;
                    }
                };
                self.base.skipped(&name, "protocol_unsupported", what);
            }
        }
    }

    fn folder(&mut self, item: &Value, name: &str, sort_order: i32, scope: &Scope) {
        let mut folder = self.base.open_folder(name, sort_order, scope);
        known_fields(
            item,
            &["info", "items", "request", "docs"],
            &["type"],
            self.base.report,
        );
        if let Some(at) = folder.at {
            let settings = self.item_settings(item, item.get("info"), true, &mut folder.scope);
            self.base.collection.folders[at].settings = settings;
        }
        let request = item.get("request");
        let variables = read_variables(
            items(request.and_then(|r| r.get("variables"))),
            self.base.report,
        );
        self.base.folder_variables(variables, self.environments);
        self.children(items(item.get("items")), &folder.scope);
        self.base.close_folder(&folder);
    }

    /// Auth, headers, scripts and description of the collection or a folder.
    fn item_settings(
        &mut self,
        item: &Value,
        info: Option<&Value>,
        is_folder: bool,
        scope: &mut Scope,
    ) -> Object {
        let description = description(item, info);
        warn_tags(info, self.base.report);
        let request = item.get("request");
        let field = |key: &str| request.and_then(|r| r.get(key));
        if let Some(request) = request {
            known_fields(
                request,
                &[
                    "headers",
                    "metadata",
                    "auth",
                    "variables",
                    "actions",
                    "scripts",
                    "settings",
                ],
                &[],
                self.base.report,
            );
        }
        let auth = match read_auth(&mut self.base, field("auth"), true) {
            // In Bruno a folder without auth does not stop that of the collection.
            ReadAuth::Header(Auth::None) if is_folder && !is_unsupported(field("auth")) => {
                ReadAuth::Inherit
            }
            auth => auth,
        };
        let mut rows = rows(field("headers"));
        rows.extend(self::rows(field("metadata")));
        let headers: Vec<Value> = rows
            .into_iter()
            .filter(Row::is_named)
            .map(|row| {
                let mut header = Object::new();
                header.insert("key", Value::from(row.name.trim()));
                header.insert("value", Value::from(row.value));
                header.insert("enabled", Value::Bool(row.enabled));
                if !row.description.is_empty() {
                    header.insert("description", Value::from(row.description));
                }
                Value::Object(header)
            })
            .collect();
        let scripts = read_scripts(&mut self.base, request);
        for kind in ["http", "graphql"] {
            read_settings(&mut self.base, field("settings").and_then(|s| s.get(kind)));
        }
        let mut settings = self.base.settings(auth, description, scripts, scope);
        if !headers.is_empty() {
            settings.insert("headers", Value::Array(headers));
        }
        settings
    }
}

fn is_folder(item: &Value) -> bool {
    let kind = item.get("info").and_then(|i| i.get("type"));
    item.get("items").is_some_and(|v| !v.is_null())
        || kind.and_then(Value::as_str) == Some("folder")
}

/// Folders first, then by sequence number; without one, as listed.
fn in_order(list: &[Value]) -> Vec<&Value> {
    let sequence = |item: &Value| {
        item.get("info")
            .and_then(|i| i.get("seq"))
            .and_then(Value::as_f64)
            .unwrap_or(f64::INFINITY)
    };
    let mut out: Vec<&Value> = list.iter().collect();
    out.sort_by(|a, b| {
        is_folder(b)
            .cmp(&is_folder(a))
            .then(sequence(a).total_cmp(&sequence(b)))
    });
    out
}

/// Text, or `{ content, type }`.
fn prose(value: Option<&Value>) -> String {
    text(value.and_then(|v| v.get("content")).or(value))
}

/// The docs of an item, after its short description.
fn description(item: &Value, info: Option<&Value>) -> String {
    let short = info.map(|i| prose(i.get("description").or_else(|| i.get("summary"))));
    [short.unwrap_or_default(), prose(item.get("docs"))]
        .iter()
        .map(|t| t.trim())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn warn_tags(info: Option<&Value>, report: &mut Report) {
    let tags: Vec<String> = items(info.and_then(|i| i.get("tags")))
        .iter()
        .map(|t| text(Some(t)))
        .collect();
    if !tags.is_empty() {
        report.info(
            "tags",
            format!(
                "Tags were left out: {}.",
                listed(tags.iter().map(String::as_str))
            ),
        );
    }
}

/// `[{ name, value, description, disabled }]`.
fn row(item: &Value) -> Row {
    Row {
        name: text(item.get("name")),
        value: text(item.get("value")),
        description: prose(item.get("description")),
        enabled: item.get("disabled") != Some(&Value::Bool(true)),
    }
}

fn rows(list: Option<&Value>) -> Vec<Row> {
    items(list)
        .iter()
        .filter(|item| item.as_object().is_some())
        .map(row)
        .collect()
}

fn http_config(
    base: &mut Reader<'_>,
    item: &Value,
    scope: &Scope,
) -> (Protocol, Object, Option<Example>) {
    known_fields(
        item,
        &[
            "info", "http", "graphql", "runtime", "settings", "examples", "docs",
        ],
        &[],
        base.report,
    );
    let graphql = item.get("graphql").filter(|v| !v.is_null());
    let details = graphql.or_else(|| item.get("http")).unwrap_or(&Value::Null);
    known_fields(
        details,
        &["method", "url", "headers", "params", "body", "auth"],
        &[],
        base.report,
    );
    let info = item.get("info");
    warn_tags(info, base.report);
    let mut request = Request {
        method: if graphql.is_some() && text(details.get("method")).is_empty() {
            "POST".to_owned()
        } else {
            method(details.get("method"), base.report)
        },
        description: description(item, info),
        scripts: read_scripts(base, item.get("runtime")),
        ..Request::default()
    };

    let url = text(details.get("url")).trim().to_owned();
    let is_path = |p: &&Value| p.get("type").and_then(Value::as_str) == Some("path");
    let params = items(details.get("params"));
    request.query = params.iter().filter(|p| !is_path(p)).map(row).collect();
    // The table repeats the query of the URL.
    if !request.query.iter().any(|r| r.enabled) {
        let from_url = parse_query_pairs(&url)
            .into_iter()
            .map(|(name, value)| Row::new(name, value));
        request.query.splice(0..0, from_url);
    }
    base.drop_unnamed_query(&mut request);
    let values: Vec<Row> = params.iter().filter(is_path).map(row).collect();
    base.set_path(&url_without_query(&url), &values, &mut request);
    base.set_headers(rows(details.get("headers")), &mut request);
    let body = chosen(details.get("body"), "body", "The body", base.report);
    if let Some(body) = body.filter(|b| b.as_object().is_some()) {
        if graphql.is_some() {
            base.graphql_as_json();
            request.body_type = BodyType::Json;
            request.body = graphql_body(&text(body.get("query")), &text(body.get("variables")), "");
        } else {
            read_body(base, body, &mut request);
        }
    }
    let auth = read_auth(base, details.get("auth"), false);
    Reader::set_auth(auth, scope, &mut request);
    read_settings(base, item.get("settings"));
    warn_prompts(details, base.report);

    let examples = items(item.get("examples")).iter().map(|saved| {
        let response = saved.get("response");
        let field = |key: &str| response.and_then(|r| r.get(key));
        let body = field("body");
        let is_binary = body.and_then(|b| b.get("type")).and_then(Value::as_str) == Some("binary");
        let read = example(
            number(field("status")),
            &rows(field("headers")),
            text(body.and_then(|b| b.get("data"))),
            0,
        );
        (text(saved.get("name")), read.filter(|_| !is_binary))
    });
    let example = base.first_example(examples);
    (Protocol::Http, request.into_config(), example)
}

fn read_body(base: &mut Reader<'_>, body: &Value, request: &mut Request) {
    known_fields(body, &["type", "data"], &[], base.report);
    let kind = text(body.get("type"));
    let data = body.get("data");
    let mut content_type = "";
    match kind.as_str() {
        "form-urlencoded" => {
            request.body_type = BodyType::Form;
            request.body = form_text(&base.enabled_form_rows(rows(data)));
        }
        "multipart-form" => {
            request.body_type = BodyType::Multipart;
            // Its boundary is made when sending.
            request.headers.retain(|h| {
                !h.name.trim().eq_ignore_ascii_case("content-type")
                    || h.value.to_lowercase().contains("boundary=")
            });
            read_multipart(base, items(data), request);
        }
        "file" => {
            let files = items(data);
            let file = files
                .iter()
                .find(|f| f.get("selected") == Some(&Value::Bool(true)))
                .or_else(|| files.first());
            request.body_type = BodyType::Binary;
            base.missing_body_file(&file_name(file.and_then(|f| f.get("filePath"))));
            let mime = text(file.and_then(|f| f.get("contentType")));
            if !mime.is_empty() && request.header("content-type").is_none() {
                request.headers.push(Row::new("Content-Type", mime));
            }
        }
        "" | "none" => {}
        _ => {
            request.body = text(data);
            request.body_type = if kind == "json" {
                BodyType::Json
            } else {
                BodyType::Text
            };
            content_type = match kind.as_str() {
                // A JSON body gets its type by itself.
                "json" => "",
                "text" => "text/plain",
                "xml" => "application/xml",
                "sparql" => "application/sparql-query",
                other => {
                    base.report.manual(
                        "body_type",
                        format!(
                            "Check the body: its type \"{other}\" is unknown and it became text."
                        ),
                    );
                    ""
                }
            };
        }
    }
    if !content_type.is_empty() && request.header("content-type").is_none() {
        request.headers.push(Row::new("Content-Type", content_type));
    }
}

fn read_multipart(base: &mut Reader<'_>, fields: &[Value], request: &mut Request) {
    let described: Vec<Row> = fields.iter().map(row).collect();
    base.dropped_descriptions(&described);
    for (raw, field) in fields.iter().zip(described) {
        let content_type = text(raw.get("contentType"));
        if raw.get("type").and_then(Value::as_str) != Some("file") {
            let value = match raw.get("value").and_then(Value::as_array) {
                Some(list) if list.len() == 1 => text(list.first()),
                _ => field.value,
            };
            request.multipart.push(MultipartField {
                name: field.name,
                value,
                enabled: field.enabled,
                filename: None,
                content_type,
            });
            continue;
        }
        // One field can have several files.
        let single = raw.get("value").map(std::slice::from_ref);
        let paths = match raw.get("value").and_then(Value::as_array) {
            Some(list) if !list.is_empty() => list.as_slice(),
            Some(_) => &[Value::Null][..],
            None => single.unwrap_or(&[Value::Null]),
        };
        for path in paths {
            let filename = file_name(Some(path));
            base.missing_field_file(&field.name, &filename);
            request.multipart.push(MultipartField {
                name: field.name.clone(),
                value: String::new(),
                enabled: false,
                filename: Some(filename).filter(|f| !f.is_empty()),
                content_type: content_type.clone(),
            });
        }
    }
}

/// `{{?Name}}` asks for a value when the request is sent.
fn warn_prompts(details: &Value, report: &mut Report) {
    fn collect(value: &Value, found: &mut BTreeSet<String>) {
        match value {
            Value::String(text) => {
                for part in text.split("{{?").skip(1) {
                    if let Some((name, _)) = part.split_once("}}") {
                        found.insert(format!("{{{{?{name}}}}}"));
                    }
                }
            }
            Value::Array(list) => list.iter().for_each(|v| collect(v, found)),
            Value::Object(map) => map.iter().for_each(|(_, v)| collect(v, found)),
            _ => {}
        }
    }
    let mut found = BTreeSet::new();
    collect(details, &mut found);
    if !found.is_empty() {
        report.manual(
            "template_unsupported",
            format!(
                "Replace {}: API Lab does not ask for values when sending. Use a variable.",
                listed(found.iter().map(String::as_str))
            ),
        );
    }
}

fn is_unsupported(auth: Option<&Value>) -> bool {
    !matches!(
        auth_kind(auth).as_str(),
        "" | "none" | "inherit" | "basic" | "bearer" | "apikey" | "oauth2"
    )
}

/// `inherit`, or the type of `{ type, … }`; empty without auth.
fn auth_kind(auth: Option<&Value>) -> String {
    match auth {
        Some(Value::String(kind)) => kind.clone(),
        auth => text(auth.and_then(|a| a.get("type"))),
    }
}

fn read_auth(base: &mut Reader<'_>, auth: Option<&Value>, is_shared: bool) -> ReadAuth {
    let kind = auth_kind(auth);
    // Bruno's documentation also shows the values under the name of the type.
    let on = |key: &str| {
        let auth = auth?;
        auth.get(key).or_else(|| auth.get(&kind)?.get(key))
    };
    let name = match kind.as_str() {
        "inherit" => return ReadAuth::Inherit,
        "" | "none" => return ReadAuth::Header(Auth::None),
        "bearer" => return ReadAuth::Header(token_auth(text(on("token")), "Bearer")),
        "basic" => {
            return ReadAuth::Header(Auth::Basic {
                username: text(on("username")),
                password: text(on("password")),
            })
        }
        "apikey" => {
            let (name, value) = (text(on("key")), text(on("value")));
            return if text(on("placement")).starts_with("query") {
                base.query_api_key(name, value, is_shared)
            } else {
                ReadAuth::Header(Auth::Custom { name, value })
            };
        }
        "oauth2" => {
            let prefix = on("tokenConfig")
                .and_then(|c| c.get("placement"))
                .and_then(|p| p.get("header"))
                .map_or_else(|| "Bearer".to_owned(), |p| text(Some(p)));
            // The token itself is never in the file.
            return base.oauth2(String::new(), false, &prefix);
        }
        "digest" => "Digest",
        "ntlm" => "NTLM",
        "oauth1" => "OAuth 1.0",
        "awsv4" => "AWS Signature",
        "wsse" => "WSSE",
        "akamai-edgegrid" | "edgegrid" => "Akamai EdgeGrid",
        other => other,
    };
    base.unsupported_auth(name)
}

/// Request options that change what is sent.
fn read_settings(base: &mut Reader<'_>, settings: Option<&Value>) {
    let get = |key: &str| settings.and_then(|s| s.get(key));
    if get("encodeUrl") == Some(&Value::Bool(false)) {
        base.report.manual(
            "request_setting",
            "Bruno sends this URL as typed; API Lab encodes it.",
        );
    }
    if get("followRedirects") == Some(&Value::Bool(false)) {
        base.report.manual(
            "request_setting",
            "Bruno does not follow redirects here; API Lab does.",
        );
    }
    let omitted: Vec<String> = items(get("omitHeaders"))
        .iter()
        .map(|h| text(Some(h)))
        .collect();
    if !omitted.is_empty() {
        base.report.info(
            "request_setting",
            format!(
                "Bruno leaves out these headers here, API Lab may send them: {}.",
                listed(omitted.iter().map(String::as_str))
            ),
        );
    }
    if let Some(timeout) = get("timeout").and_then(Value::as_f64).filter(|n| *n > 0.0) {
        base.report.info(
            "request_setting",
            format!("Bruno stops waiting after {timeout} ms here. API Lab has one timeout for all requests."),
        );
    }
}

/// The scripts, assertions, actions and variables of a request (`runtime`), or of the
/// collection or a folder (`request`), whose variables are read elsewhere.
fn read_scripts(base: &mut Reader<'_>, runtime: Option<&Value>) -> Scripts {
    let field = |key: &str| items(runtime.and_then(|r| r.get(key)));
    let mut before: Vec<String> = Vec::new();
    let mut after: Vec<String> = Vec::new();
    // Only a request is inside of an endpoint, and has variables of its own.
    if base.report.place.endpoint.is_some() {
        for variable in read_variables(field("variables"), base.report) {
            before.push(format!(
                "pm.variables.set({}, {});",
                json::quote(&variable.key),
                json::quote(variable.value.as_deref().unwrap_or_default())
            ));
        }
        if !before.is_empty() {
            base.report.info(
                "request_variables",
                "Its variables are set in the pre-request script: API Lab has no variables per request.",
            );
        }
    }
    let mut by_hand: Vec<String> = Vec::new();
    for action in field("actions") {
        read_action(action, &mut before, &mut after, &mut by_hand);
    }
    let mut off = 0;
    for item in field("assertions") {
        if item.get("disabled") == Some(&Value::Bool(true)) {
            off += 1;
            continue;
        }
        let part = |key: &str| text(item.get(key));
        let (left, operator, value) = (part("expression"), part("operator"), part("value"));
        if let Some(code) = assertion(&left, &operator, &value) {
            after.push(code);
        } else {
            let shown = one_line(&format!("{left} {operator} {value}"));
            after.push(format!("// Assertion from Bruno: {shown}"));
            by_hand.push(shown);
        }
    }
    if off > 0 {
        base.report.info(
            "assertion_disabled",
            format!("Assertions turned off in Bruno were left out: {off}."),
        );
    }
    if !by_hand.is_empty() {
        base.report.manual(
            "assertion_by_hand",
            format!(
                "Write these as scripts with pm.test or pm.environment.set: {}.",
                listed(by_hand.iter().map(String::as_str))
            ),
        );
    }

    let mut commented_out: Vec<&str> = Vec::new();
    for script in field("scripts") {
        let code = text(script.get("code"));
        if code.trim().is_empty() {
            continue;
        }
        let kind = text(script.get("type"));
        let (list, phase) = match kind.as_str() {
            "before-request" | "grpc:before-call-start" | "grpc:before-message-send" | "hooks" => {
                (&mut before, "pre-request")
            }
            "tests" => (&mut after, "tests"),
            _ => (&mut after, "post-response"),
        };
        if let Some(comment) = commented(&code) {
            list.push(comment);
            if !commented_out.contains(&phase) {
                commented_out.push(phase);
            }
        } else {
            base.check_script(
                if phase == "pre-request" {
                    "Pre-request"
                } else {
                    "Post-response"
                },
                &code,
            );
            list.push(code);
        }
    }
    if !commented_out.is_empty() {
        base.report.manual(
            "script_bruno",
            format!(
                "Rewrite its scripts ({}) with pm.*: they use Bruno's own functions and were imported as comments, which do nothing.",
                commented_out.join(", ")
            ),
        );
    }
    Scripts {
        pre_request: before.join("\n\n"),
        post_response: after.join("\n\n"),
    }
}

/// `set-variable`: stores a part of the response in a variable.
fn read_action(
    action: &Value,
    before: &mut Vec<String>,
    after: &mut Vec<String>,
    by_hand: &mut Vec<String>,
) {
    if action.get("disabled") == Some(&Value::Bool(true)) {
        return;
    }
    let selector = text(action.get("selector").and_then(|s| s.get("expression")));
    let name = text(action.get("variable").and_then(|v| v.get("name")));
    let is_before = action.get("phase").and_then(Value::as_str) == Some("before-request");
    let code = expression(&selector).filter(|_| !is_before && !name.is_empty());
    if let Some(value) = code {
        after.push(format!(
            "pm.environment.set({}, {value});",
            json::quote(&name)
        ));
        return;
    }
    let shown = one_line(&format!("{name} = {selector}"));
    let list = if is_before { before } else { after };
    list.push(format!("// Variable from Bruno: {shown}"));
    by_hand.push(shown);
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn grpc_config(base: &mut Reader<'_>, item: &Value) -> (Protocol, Object, Option<Example>) {
    known_fields(
        item,
        &["info", "grpc", "runtime", "docs"],
        &["settings"],
        base.report,
    );
    let details = item.get("grpc").unwrap_or(&Value::Null);
    known_fields(
        details,
        &[
            "url",
            "method",
            "methodType",
            "protoFilePath",
            "metadata",
            "message",
            "auth",
        ],
        &[],
        base.report,
    );
    let info = item.get("info");
    warn_tags(info, base.report);
    let (address, use_tls) = grpc_address(text(details.get("url")).trim());
    let path = text(details.get("method"));
    let (service, method) = path
        .trim_start_matches('/')
        .rsplit_once('/')
        .unwrap_or(("", ""));
    let stream = match text(details.get("methodType")).as_str() {
        // One direction, whichever it is.
        "client-streaming" | "server-streaming" => "omni_stream",
        "bidi-streaming" => "bidi_stream",
        _ => "unary",
    };
    let message = chosen(
        details.get("message"),
        "message",
        "The message",
        base.report,
    );
    // Written as text, or as `{ message }`.
    let payload = text(message.and_then(|m| m.get("message")).or(message));
    let mut config = Object::new();
    config.insert("server_address", Value::from(address));
    config.insert("use_tls", Value::Bool(use_tls));
    config.insert("service", Value::from(service));
    config.insert("method", Value::from(method));
    config.insert("stream_type", Value::from(stream));
    config.insert(
        "payload",
        Value::from(if payload.trim().is_empty() {
            "{}".to_owned()
        } else {
            payload
        }),
    );
    set_name_value_rows(
        &mut config,
        &rows(details.get("metadata")),
        "metadata",
        "metadata",
    );
    let auth = match read_auth(base, details.get("auth"), false) {
        ReadAuth::Inherit => Auth::Inherit,
        ReadAuth::Header(auth) => auth,
        ReadAuth::Query(_) => {
            base.report.lost(
                "auth_unsupported",
                "gRPC has no query, so its API key was left out.",
            );
            Auth::None
        }
    };
    config.insert("auth", Value::Object(auth.to_object()));
    let scripts = read_scripts(base, item.get("runtime"));
    config.insert("pre_request_script", Value::from(scripts.pre_request));
    config.insert(
        "post_request_script",
        Value::from(scripts.post_response.as_str()),
    );
    config.insert("post_response_script", Value::from(scripts.post_response));
    let description = description(item, info);
    if !description.is_empty() {
        config.insert("description", Value::from(description));
    }
    warn_prompts(details, base.report);
    if method.is_empty() {
        base.report.manual("grpc_method", "Choose the gRPC method.");
    }
    if details.get("protoFilePath").is_some_and(Value::is_truthy) {
        base.report.info(
            "grpc_schema",
            "Bruno takes the schema from a proto file. API Lab asks the server, which needs gRPC reflection turned on.",
        );
    }
    (Protocol::Grpc, config, None)
}

/// Bruno uses TLS unless the address says otherwise or is this computer.
fn grpc_address(url: &str) -> (String, bool) {
    if let Some((scheme, host)) = url.split_once("://") {
        return if matches!(scheme, "grpcs" | "https") {
            (host.to_owned(), true)
        } else {
            // API Lab uses TLS for public hosts unless the address starts with this.
            (format!("http://{host}"), false)
        };
    }
    let is_local = url.contains("localhost") || url.contains("127.0.0.1");
    (url.to_owned(), !is_local && !url.is_empty())
}
