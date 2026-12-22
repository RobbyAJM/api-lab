//! Reads Insomnia v5 files; v4 exports are brought into the same shape first
//! ([`super::insomnia_v4`]).

use std::collections::{BTreeSet, HashSet};

use super::insomnia_text::{convert, convert_all};
use super::model::{
    clean_name, listed, Bundle, Collection, Environment, Example, Place, Protocol, Report, Variable,
};
use super::reader::{
    example, file_name, graphql_body, items, known_fields, method, number, push_variable, text,
    token_auth, ReadAuth, Reader, Scope,
};
use super::request::{
    form_text, set_name_value_rows, url_without_query, Auth, BodyType, MultipartField, Request,
    Row, Scripts,
};
use super::variables::Loose;
use crate::js::json::{self, Object, Value};
use crate::url_query::parse_query_pairs;

/// What every reader sees of the bundle while a file is read.
pub struct Target<'a> {
    pub bundle: &'a mut Bundle,
    pub loose: &'a mut Loose,
    pub report: &'a mut Report,
}

/// Requests and variables of one file.
#[derive(Debug, Default, Clone, Copy)]
pub struct Counts {
    pub requests: usize,
    pub variables: usize,
}

/// Fields that mean nothing outside of Insomnia.
const BOOKKEEPING: [&str; 13] = [
    "_type",
    "meta",
    "name",
    "color",
    "dataPropertyOrder",
    "environmentPropertyOrder",
    "environmentType",
    "disableUserAgentHeader",
    "konnectRouteKey",
    "konnectRouteId",
    "konnectManagedHeaderNames",
    "schema_version",
    "type",
];

/// Where Insomnia keeps vault secrets, encrypted, in an environment's data.
const VAULT: &str = "__insomnia_vault";

/// Reads a collection or design document.
pub fn read_collection(doc: &Value, to: &mut Target<'_>) -> Counts {
    let name = clean_name(
        &text(doc.get("name")),
        "Imported collection",
        &mut *to.report,
    );
    let index = to.bundle.collections.len();
    let environments = doc.get("environments");
    let base = read_base(environments, &name, index, &mut *to.report);
    let first = to.bundle.environments.len();
    let sub = read_sub_environments(environments, &base, first, &mut *to.report);

    to.report.path = vec![name.clone()];
    to.report.place = Place {
        collection: Some(index),
        ..Place::default()
    };
    known_fields(
        doc,
        &[
            "collection",
            "environments",
            "headers",
            "scripts",
            "authentication",
            "cookieJar",
            "certificates",
            "testSuites",
            "spec",
        ],
        &BOOKKEEPING,
        &mut *to.report,
    );
    let mut counts = Counts {
        requests: 0,
        variables: base.len() + sub.iter().map(|e| e.variables.len()).sum::<usize>(),
    };
    let mut reader = Insomnia {
        base: Reader {
            report: &mut *to.report,
            tool: "Insomnia",
            collection: Collection {
                name,
                ..Collection::default()
            },
            variables: base,
        },
        environments: &sub,
    };
    reader.rest_of_file(doc);
    let mut scope = Scope::default();
    reader.base.collection.settings = reader.item_settings(doc, &mut scope);
    reader.children(items(doc.get("collection")), &scope);

    let (collection, variables) = (reader.base.collection, reader.base.variables);
    counts.requests = collection.endpoints.len();
    to.bundle.collections.push(collection);
    to.loose.collections.push((index, variables));
    to.bundle.environments.extend(sub);
    counts
}

/// Reads a file with only environments. Its base joins every imported environment.
pub fn read_environments(doc: &Value, to: &mut Target<'_>) -> Counts {
    let environments = doc.get("environments");
    let first = to.bundle.environments.len();
    let name = clean_name(
        &text(doc.get("name")),
        "Imported environment",
        &mut *to.report,
    );
    to.report.path = vec![name.clone()];
    to.report.place.environment = Some(first);
    let has_sub = !items(environments.and_then(|e| e.get("subEnvironments"))).is_empty();
    if has_sub {
        // The base has no place of its own.
        to.report.place = Place::default();
    }
    let base = environments.map_or_else(Vec::new, |e| read_variables(e, "data", &mut *to.report));
    let sub = read_sub_environments(environments, &base, first, &mut *to.report);
    let counts = Counts {
        requests: 0,
        variables: base.len() + sub.iter().map(|e| e.variables.len()).sum::<usize>(),
    };
    if has_sub {
        to.loose.globals.extend(base);
        to.bundle.environments.extend(sub);
    } else {
        to.bundle.environments.push(Environment {
            name,
            variables: base,
        });
    }
    counts
}

fn read_base(
    environments: Option<&Value>,
    collection: &str,
    index: usize,
    report: &mut Report,
) -> Vec<Variable> {
    let Some(base) = environments.filter(|e| e.as_object().is_some()) else {
        return Vec::new();
    };
    report.path = vec![collection.to_owned(), "Base Environment".to_owned()];
    report.place = Place {
        collection: Some(index),
        ..Place::default()
    };
    read_variables(base, "data", report)
}

fn read_sub_environments(
    environments: Option<&Value>,
    base: &[Variable],
    first: usize,
    report: &mut Report,
) -> Vec<Environment> {
    let list = items(environments.and_then(|e| e.get("subEnvironments")));
    list.iter()
        .enumerate()
        .map(|(at, item)| {
            let name = clean_name(&text(item.get("name")), "Imported environment", report);
            report.path = vec![name.clone()];
            report.place = Place {
                environment: Some(first + at),
                ..Place::default()
            };
            let mut variables = read_variables(item, "data", report);
            for variable in &mut variables {
                use_base_value(variable, base, report);
            }
            Environment { name, variables }
        })
        .collect()
}

/// `url: "{{ _.url }}/v2"` adds to the value of the base environment; here it would be a
/// variable that needs itself.
fn use_base_value(variable: &mut Variable, base: &[Variable], report: &mut Report) {
    let itself = format!("{{{{{}}}}}", variable.key);
    let Some(value) = variable.value.as_mut().filter(|v| v.contains(&itself)) else {
        return;
    };
    let old = base
        .iter()
        .find(|b| b.key == variable.key)
        .and_then(|b| b.value.as_deref())
        .filter(|old| !old.contains(&itself));
    if let Some(old) = old {
        *value = value.replace(&itself, old);
    } else {
        report.manual(
            "variable_self",
            format!(
                "Change the value of {}: it contains the variable itself.",
                variable.key
            ),
        );
    }
}

/// The variables of an environment or a folder. `data` is the key of the JSON form.
fn read_variables(item: &Value, data: &str, report: &mut Report) -> Vec<Variable> {
    let confidential: HashSet<String> = items(item.get("confidentialKeys"))
        .iter()
        .map(|k| text(Some(k)))
        .collect();
    let mut found = Found {
        variables: Vec::new(),
        odd: BTreeSet::new(),
        blank: Vec::new(),
    };
    let pairs = items(item.get("kvPairData"));
    let values = item.get(data).and_then(Value::as_object);
    let is_table = item.get("environmentType").and_then(Value::as_str) == Some("kv")
        || values.is_none_or(Object::is_empty);
    if is_table && !pairs.is_empty() {
        for pair in pairs {
            let name = text(pair.get("name")).trim().to_owned();
            if name.is_empty() {
                continue;
            }
            if pair.get("enabled") == Some(&Value::Bool(false)) {
                report.info(
                    "variable_disabled",
                    format!("{name} is turned off in Insomnia and was not imported."),
                );
                continue;
            }
            let is_secret = pair.get("isConfidential") == Some(&Value::Bool(true))
                || confidential.contains(&name);
            let value = pair.get("value").cloned().unwrap_or(Value::Null);
            match pair.get("type").and_then(Value::as_str) {
                Some("secret") => found.vault(&name, report),
                Some("json") => {
                    let parsed = json::parse(&text(Some(&value))).unwrap_or(value);
                    found.flatten(&name, &parsed, is_secret, report);
                }
                _ => found.flatten(&name, &value, is_secret, report),
            }
        }
    } else {
        for (name, value) in values.into_iter().flat_map(Object::iter) {
            if name == VAULT {
                for secret in value.as_object().into_iter().flat_map(Object::keys) {
                    found.vault(secret, report);
                }
            } else {
                found.flatten(name.trim(), value, confidential.contains(name), report);
            }
        }
    }
    warn_templates(&found.odd, report);
    if !found.blank.is_empty() {
        report.manual(
            "value_left_out",
            format!(
                "Enter the values of {}: Insomnia does not export them readable.",
                listed(found.blank.iter().map(String::as_str))
            ),
        );
    }
    found.variables
}

struct Found {
    variables: Vec<Variable>,
    odd: BTreeSet<String>,
    /// Secrets without a value.
    blank: Vec<String>,
}

impl Found {
    /// `{ a: { b: 1 } }` is used as `a.b` in Insomnia, and becomes the variable `a.b`.
    fn flatten(&mut self, name: &str, value: &Value, is_secret: bool, report: &mut Report) {
        if name.is_empty() {
            return;
        }
        match value {
            Value::Object(map) => {
                for (key, value) in map.iter() {
                    self.flatten(&format!("{name}.{key}"), value, is_secret, report);
                }
            }
            Value::Array(list) => {
                for (at, value) in list.iter().enumerate() {
                    self.flatten(&format!("{name}.{at}"), value, is_secret, report);
                }
            }
            value => {
                let value = convert(&text(Some(value)), &mut self.odd);
                let value = (!is_secret || !value.is_empty()).then_some(value);
                if value.is_none() {
                    self.blank.push(name.to_owned());
                }
                let new = Variable {
                    key: name.to_owned(),
                    value,
                    is_sensitive: is_secret,
                };
                push_variable(&mut self.variables, new, report);
            }
        }
    }

    /// Vault secrets are used as `vault.name`; the file has them encrypted, or not at all.
    fn vault(&mut self, name: &str, report: &mut Report) {
        let key = format!("vault.{name}");
        self.blank.push(key.clone());
        let new = Variable {
            key,
            value: None,
            is_sensitive: true,
        };
        push_variable(&mut self.variables, new, report);
    }
}

fn warn_templates(odd: &BTreeSet<String>, report: &mut Report) {
    if !odd.is_empty() {
        report.manual(
            "template_unsupported",
            format!(
                "Replace {}: API Lab sends it as text. Built-in variables such as {{{{$guid}}}} and {{{{$isoTimestamp}}}}, or a script, can do the same.",
                listed(odd.iter().map(String::as_str))
            ),
        );
    }
}

struct Insomnia<'r> {
    base: Reader<'r>,
    /// The environments of the same file, which a folder's variables win over in Insomnia.
    environments: &'r [Environment],
}

impl Insomnia<'_> {
    /// Parts of a file that API Lab has no place for.
    fn rest_of_file(&mut self, doc: &Value) {
        let cookies = items(doc.get("cookieJar").and_then(|jar| jar.get("cookies"))).len();
        if cookies > 0 {
            self.base.report.info(
                "cookies",
                format!("{cookies} stored cookies were not imported: API Lab has no cookie jar."),
            );
        }
        if !items(doc.get("certificates")).is_empty() {
            self.base.report.manual(
                "certificate",
                "The collection uses its own certificates, which API Lab cannot use.",
            );
        }
        let tests: usize = items(doc.get("testSuites"))
            .iter()
            .map(|suite| items(suite.get("tests")).len())
            .sum();
        if tests > 0 {
            self.base.report.lost(
                "unit_tests",
                format!("The test suites were not imported (tests: {tests}). Write them as post-response scripts with pm.test."),
            );
        }
        let spec = doc.get("spec");
        let has_text = |key: &str| spec.and_then(|s| s.get(key)).is_some_and(Value::is_truthy);
        if has_text("contents") || has_text("file") {
            self.base.report.info(
                "api_spec",
                "The OpenAPI document was not imported. Use Generate Swagger on a collection to turn it into requests.",
            );
        }
    }

    fn children(&mut self, list: &[Value], scope: &Scope) {
        for (index, item) in in_order(list).into_iter().enumerate() {
            let sort_order = i32::try_from(index).unwrap_or(i32::MAX);
            let name = text(item.get("name"));
            match kind(item) {
                Kind::Folder => self.folder(item, &name, sort_order, scope),
                Kind::Http => self.base.endpoint(&name, sort_order, scope, |base| {
                    http_config(base, item, scope)
                }),
                Kind::Grpc => self
                    .base
                    .endpoint(&name, sort_order, scope, |base| grpc_config(base, item)),
                Kind::Other(what) => self.base.skipped(
                    &name,
                    "protocol_unsupported",
                    format!("{what} requests are not supported."),
                ),
                Kind::Unknown => {
                    self.base
                        .skipped(&name, "item_unreadable", "This entry has no request.");
                }
            }
        }
    }

    fn folder(&mut self, item: &Value, name: &str, sort_order: i32, scope: &Scope) {
        let mut folder = self.base.open_folder(name, sort_order, scope);
        known_fields(
            item,
            &[
                "children",
                "scripts",
                "authentication",
                "environment",
                "headers",
                "kvPairData",
                "confidentialKeys",
                "settings",
            ],
            &BOOKKEEPING,
            self.base.report,
        );
        if let Some(at) = folder.at {
            let settings = self.item_settings(item, &mut folder.scope);
            self.base.collection.folders[at].settings = settings;
        }
        for new in read_variables(item, "environment", self.base.report) {
            let other = self
                .environments
                .iter()
                .flat_map(|e| &e.variables)
                .any(|v| v.key == new.key && v.value != new.value);
            if other {
                self.base.report.manual(
                    "folder_variable_conflict",
                    format!("{} has another value in this folder than in an environment. The folder's value was not imported.", new.key),
                );
            } else {
                self.base.folder_variable(new);
            }
        }
        self.children(items(item.get("children")), &folder.scope);
        self.base.close_folder(&folder);
    }

    /// Auth, headers, scripts and description of the collection or a folder.
    fn item_settings(&mut self, item: &Value, scope: &mut Scope) -> Object {
        let mut odd = BTreeSet::new();
        let auth = read_auth(&mut self.base, item.get("authentication"), true, &mut odd);
        let headers: Vec<Value> = rows(item.get("headers"), &mut odd)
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
        warn_templates(&odd, self.base.report);
        let scripts = read_scripts(&mut self.base, item.get("scripts"));
        let mut settings = self.base.settings(auth, description(item), scripts, scope);
        if !headers.is_empty() {
            settings.insert("headers", Value::Array(headers));
        }
        settings
    }
}

enum Kind {
    Folder,
    Http,
    Grpc,
    Other(&'static str),
    Unknown,
}

fn kind(item: &Value) -> Kind {
    let has = |key: &str| item.get(key).is_some_and(|v| !v.is_null());
    // v4 says what it is; in v5 the ids start with it, unless the file was written by hand.
    match item.get("_type").and_then(Value::as_str) {
        Some("request_group") => return Kind::Folder,
        Some("request") => return Kind::Http,
        Some("grpc_request") => return Kind::Grpc,
        Some("websocket_request") => return Kind::Other("WebSocket"),
        Some("socketio_request") => return Kind::Other("Socket.IO"),
        _ => {}
    }
    let id = text(item.get("meta").and_then(|m| m.get("id")));
    if has("children") || id.starts_with("fld_") {
        Kind::Folder
    } else if has("method") || id.starts_with("req_") {
        Kind::Http
    } else if has("reflectionApi") || has("protoMethodName") || id.starts_with("greq_") {
        Kind::Grpc
    } else if has("eventListeners") || id.starts_with("socketio-req_") {
        Kind::Other("Socket.IO")
    } else if has("url") {
        Kind::Other("WebSocket")
    } else {
        Kind::Unknown
    }
}

/// Insomnia orders by sort key; without one for every item, the file's order counts.
fn in_order(list: &[Value]) -> Vec<&Value> {
    let key = |item: &Value| item.get("meta")?.get("sortKey")?.as_f64();
    let mut out: Vec<&Value> = list.iter().collect();
    if list.iter().all(|item| key(item).is_some()) {
        out.sort_by(|a, b| {
            key(a)
                .partial_cmp(&key(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    out
}

fn description(item: &Value) -> String {
    text(item.get("meta").and_then(|m| m.get("description")))
}

/// `[{ name, value, description, disabled }]`.
fn rows(list: Option<&Value>, odd: &mut BTreeSet<String>) -> Vec<Row> {
    items(list)
        .iter()
        .filter(|row| row.as_object().is_some())
        .map(|row| Row {
            name: convert(&text(row.get("name")), odd),
            value: convert(&text(row.get("value")), odd),
            description: text(row.get("description")),
            enabled: row.get("disabled") != Some(&Value::Bool(true)),
        })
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
            "url",
            "method",
            "body",
            "parameters",
            "headers",
            "authentication",
            "scripts",
            "settings",
            "pathParameters",
            "examples",
        ],
        &BOOKKEEPING,
        base.report,
    );
    let mut odd = BTreeSet::new();
    let mut request = Request {
        method: method(item.get("method"), base.report),
        description: description(item),
        scripts: read_scripts(base, item.get("scripts")),
        ..Request::default()
    };
    let url = convert(text(item.get("url")).trim(), &mut odd);
    request.query = parse_query_pairs(&url)
        .into_iter()
        .map(|(name, value)| Row::new(name, value))
        .collect();
    request.query.extend(rows(item.get("parameters"), &mut odd));
    base.drop_unnamed_query(&mut request);
    let values = rows(item.get("pathParameters"), &mut odd);
    base.set_path(&url_without_query(&url), &values, &mut request);
    base.set_headers(rows(item.get("headers"), &mut odd), &mut request);
    let body = item
        .get("body")
        .filter(|b| b.as_object().is_some())
        .map(|b| convert_all(b, &mut odd));
    if let Some(body) = body {
        read_body(base, &body, &mut request);
    }
    let auth = read_auth(base, item.get("authentication"), false, &mut odd);
    Reader::set_auth(auth, scope, &mut request);
    warn_templates(&odd, base.report);
    read_settings(base, item.get("settings"), &request);

    let examples = items(item.get("examples")).iter().map(|saved| {
        let response = saved.get("response");
        let field = |key: &str| response.and_then(|r| r.get(key));
        (
            text(saved.get("name")),
            example(
                number(field("statusCode")),
                // Received text, not templates.
                &rows_as_written(field("headers")),
                text(field("body")),
                0,
            ),
        )
    });
    let example = base.first_example(examples);
    (Protocol::Http, request.into_config(), example)
}

fn rows_as_written(list: Option<&Value>) -> Vec<Row> {
    items(list)
        .iter()
        .map(|row| Row::new(text(row.get("name")), text(row.get("value"))))
        .collect()
}

/// `body` with its templates converted.
fn read_body(base: &mut Reader<'_>, body: &Value, request: &mut Request) {
    known_fields(
        body,
        &["mimeType", "text", "params", "fileName"],
        &[],
        base.report,
    );
    let mime = text(body.get("mimeType")).trim().to_lowercase();
    let content = text(body.get("text"));
    let mut ignored = BTreeSet::new();
    let fields = rows(body.get("params"), &mut ignored);
    let file = file_name(body.get("fileName"));
    match mime.as_str() {
        "application/x-www-form-urlencoded" => {
            request.body_type = BodyType::Form;
            request.body = if fields.is_empty() {
                content
            } else {
                form_text(&base.enabled_form_rows(fields))
            };
        }
        "multipart/form-data" => {
            request.body_type = BodyType::Multipart;
            // Insomnia lists this header without the boundary, and replaces it when sending.
            request.headers.retain(|h| {
                !h.name.trim().eq_ignore_ascii_case("content-type")
                    || h.value.to_lowercase().contains("boundary=")
            });
            base.dropped_descriptions(&fields);
            for (field, raw) in fields.into_iter().zip(items(body.get("params"))) {
                let is_file = raw.get("type").and_then(Value::as_str) == Some("file");
                let filename = file_name(raw.get("fileName"));
                if is_file {
                    base.missing_field_file(&field.name, &filename);
                }
                request.multipart.push(MultipartField {
                    name: field.name,
                    value: if is_file { String::new() } else { field.value },
                    enabled: field.enabled && !is_file,
                    filename: Some(filename).filter(|f| is_file && !f.is_empty()),
                    content_type: String::new(),
                });
            }
        }
        "application/graphql" => {
            base.graphql_as_json();
            request.body_type = BodyType::Json;
            request.body = graphql(&content).unwrap_or(content);
        }
        _ if !file.is_empty() || mime == "application/octet-stream" && content.is_empty() => {
            request.body_type = BodyType::Binary;
            base.missing_body_file(&file);
        }
        _ if content.is_empty() => {}
        _ => {
            let content_type = request
                .header("content-type")
                .map_or_else(|| mime.clone(), |h| h.value.to_lowercase());
            request.body_type = if content_type.contains("json") {
                BodyType::Json
            } else {
                BodyType::Text
            };
            request.body = content;
            // A JSON body gets this one by itself.
            if !mime.is_empty()
                && mime != "application/json"
                && request.header("content-type").is_none()
            {
                request.headers.push(Row::new("Content-Type", mime));
            }
        }
    }
}

/// Insomnia stores a GraphQL request as the JSON it sends, on one line.
fn graphql(content: &str) -> Option<String> {
    let doc = json::parse(content).ok()?;
    let query = doc.get("query")?.as_str()?;
    let variables = match doc.get("variables") {
        Some(Value::String(json)) => json.clone(),
        Some(object) if object.is_object_like() => json::stringify_pretty(object, "  "),
        _ => String::new(),
    };
    Some(graphql_body(
        query,
        &variables,
        &text(doc.get("operationName")),
    ))
}

fn read_auth(
    base: &mut Reader<'_>,
    auth: Option<&Value>,
    is_shared: bool,
    odd: &mut BTreeSet<String>,
) -> ReadAuth {
    let Some(auth) = auth.filter(|a| a.as_object().is_some()) else {
        return ReadAuth::Inherit;
    };
    let auth = convert_all(auth, odd);
    let on = |key: &str| text(auth.get(key));
    let kind = on("type");
    if matches!(kind.as_str(), "" | "none") {
        return if kind.is_empty() {
            ReadAuth::Inherit
        } else {
            ReadAuth::Header(Auth::None)
        };
    }
    if auth.get("disabled") == Some(&Value::Bool(true)) {
        base.report.info(
            "auth_disabled",
            "Its authorization is turned off in Insomnia and was not imported.",
        );
        return ReadAuth::Header(Auth::None);
    }
    let name = match kind.as_str() {
        "bearer" => {
            let prefix = match on("prefix") {
                p if p.is_empty() => "Bearer".to_owned(),
                p if p == "NO_PREFIX" => String::new(),
                p => p,
            };
            return ReadAuth::Header(token_auth(on("token"), &prefix));
        }
        "basic" => {
            if auth.get("useISO88591") == Some(&Value::Bool(true)) {
                base.report.manual(
                    "auth_encoding",
                    "Insomnia sends this user name and password as ISO 8859-1; API Lab uses UTF-8. It matters only for characters such as é.",
                );
            }
            return ReadAuth::Header(Auth::Basic {
                username: on("username"),
                password: on("password"),
            });
        }
        "apikey" => {
            let (name, value) = (on("key"), on("value"));
            return match on("addTo").as_str() {
                "queryParams" => base.query_api_key(name, value, is_shared),
                "cookie" => ReadAuth::Header(Auth::Custom {
                    name: "Cookie".to_owned(),
                    value: format!("{name}={value}"),
                }),
                _ => ReadAuth::Header(Auth::Custom { name, value }),
            };
        }
        "oauth2" => {
            let prefix = match on("tokenPrefix") {
                p if p.is_empty() => "Bearer".to_owned(),
                p if p == "NO_PREFIX" => String::new(),
                p => p,
            };
            return base.oauth2(on("accessToken"), false, &prefix);
        }
        "digest" => "Digest",
        "ntlm" => "NTLM",
        "hawk" => "Hawk",
        "oauth1" => "OAuth 1.0",
        "iam" => "AWS Signature",
        "netrc" => "Netrc",
        "asap" => "ASAP",
        other => other,
    };
    base.unsupported_auth(name)
}

fn read_scripts(base: &mut Reader<'_>, scripts: Option<&Value>) -> Scripts {
    let mut read = |key: &str, phase: &str| {
        let code = text(scripts.and_then(|s| s.get(key)));
        if code.trim().is_empty() {
            return String::new();
        }
        let code = super::scripts::rename_root(&code, "insomnia", "pm");
        base.check_script(phase, &code);
        code
    };
    Scripts {
        pre_request: read("preRequest", "Pre-request"),
        post_response: read("afterResponse", "Post-response"),
    }
}

/// Request options that change what is sent.
fn read_settings(base: &mut Reader<'_>, settings: Option<&Value>, request: &Request) {
    let is = |key: &str, value: Value| settings.and_then(|s| s.get(key)) == Some(&value);
    if is("renderRequestBody", Value::Bool(false)) && request.body.contains("{{") {
        base.report.manual(
            "request_setting",
            "Insomnia sends this body without replacing variables; API Lab replaces them.",
        );
    }
    if is("encodeUrl", Value::Bool(false)) {
        base.report.manual(
            "request_setting",
            "Insomnia sends this URL as typed; API Lab encodes it.",
        );
    }
    if is("followRedirects", Value::from("off")) {
        base.report.manual(
            "request_setting",
            "Insomnia does not follow redirects here; API Lab does.",
        );
    }
}

fn grpc_config(base: &mut Reader<'_>, item: &Value) -> (Protocol, Object, Option<Example>) {
    known_fields(
        item,
        &[
            "url",
            "body",
            "metadata",
            "protoFileId",
            "protoMethodName",
            "reflectionApi",
            // v4 only: always there, never used for gRPC.
            "scripts",
            "settings",
        ],
        &BOOKKEEPING,
        base.report,
    );
    let mut odd = BTreeSet::new();
    let url = convert(text(item.get("url")).trim(), &mut odd);
    let (address, use_tls) = grpc_address(&url);
    let path = text(item.get("protoMethodName"));
    let (service, method) = path
        .trim_start_matches('/')
        .rsplit_once('/')
        .unwrap_or(("", ""));
    let payload = convert(
        &text(item.get("body").and_then(|b| b.get("text"))),
        &mut odd,
    );
    let mut config = Object::new();
    config.insert("server_address", Value::from(address));
    config.insert("use_tls", Value::Bool(use_tls));
    config.insert("service", Value::from(service));
    config.insert("method", Value::from(method));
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
        &rows(item.get("metadata"), &mut odd),
        "metadata",
        "metadata",
    );
    config.insert("auth", Value::Object(Auth::Inherit.to_object()));
    let description = description(item);
    if !description.is_empty() {
        config.insert("description", Value::from(description));
    }
    warn_templates(&odd, base.report);
    if method.is_empty() {
        base.report.manual("grpc_method", "Choose the gRPC method.");
    }
    let from_registry =
        item.get("reflectionApi").and_then(|r| r.get("enabled")) == Some(&Value::Bool(true));
    if from_registry || item.get("protoFileId").is_some_and(Value::is_truthy) {
        base.report.info(
            "grpc_schema",
            "Insomnia takes the schema from a proto file or registry. API Lab asks the server, which needs gRPC reflection turned on.",
        );
    }
    (Protocol::Grpc, config, None)
}

/// Insomnia uses TLS only for `grpcs://`. API Lab also uses it for any public host name,
/// unless the address starts with `http://`.
fn grpc_address(url: &str) -> (String, bool) {
    for scheme in ["grpcs://", "https://"] {
        if let Some(host) = url.strip_prefix(scheme) {
            return (host.to_owned(), true);
        }
    }
    let host = ["grpc://", "http://"]
        .iter()
        .find_map(|scheme| url.strip_prefix(scheme))
        .unwrap_or(url);
    let name = host.split(':').next().unwrap_or_default();
    let looks_public = name.contains('.') && name != "127.0.0.1" && name != "0.0.0.0";
    if looks_public && !name.contains("{{") {
        (format!("http://{host}"), false)
    } else {
        (host.to_owned(), false)
    }
}

/// Whether a file that is not a collection has environments, or what else it is.
///
/// # Errors
///
/// A message for the user.
pub fn check_type(kind: &str) -> Result<bool, String> {
    // `mcpClient.insomnia/5.0` has no `.rest`.
    let (what, version) = kind.split_once(".insomnia").unwrap_or((kind, ""));
    let version = version.trim_start_matches(".rest").trim_start_matches('/');
    if !version.starts_with("5.") {
        return Err(format!(
            "This Insomnia file has version {version}, which API Lab does not know. Export it as v5 or v4."
        ));
    }
    match what {
        "collection" | "spec" => Ok(false),
        "environment" => Ok(true),
        "mock" => Err("This is an Insomnia mock server, which API Lab cannot import.".to_owned()),
        "mcpClient" => {
            Err("This is an Insomnia MCP client, which API Lab cannot import.".to_owned())
        }
        other => Err(format!(
            "This Insomnia file is a \"{other}\", which API Lab cannot import."
        )),
    }
}
