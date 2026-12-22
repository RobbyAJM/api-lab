//! Reads Postman collections (v2.1 and v2.0) and environment files.

use super::model::{
    clean_name, Collection, Endpoint, Environment, Example, Folder, Protocol, Report, Variable,
    MAX_FOLDER_DEPTH,
};
use super::prepare::UNMARKED_SECRET;
use super::request::{
    form_text, path_variable_names, supported_path_variables, url_without_query, Auth, BodyType,
    MultipartField, Request, Row, Scripts,
};
use super::secrets::{literal, looks_secret};
use crate::js::json::{self, Object, Value};
use crate::url_query::parse_query_pairs;
use sensitive_names::is_sensitive_query_name;

/// Methods the native sender knows.
const METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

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
        collection: Collection {
            name,
            ..Collection::default()
        },
        variables: Vec::new(),
    };
    let mut scope = Scope::default();
    reader.collection.settings = reader.settings(doc, info, &mut scope);
    reader.variables = reader.variable_list(doc.get("variable"));
    reader.items(items, &scope);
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

/// Adds a variable; a repeated key keeps the later value, as in Postman.
fn push_variable(variables: &mut Vec<Variable>, new: Variable, report: &mut Report) {
    if !new.is_sensitive && looks_secret(&new.key, new.value.as_deref().unwrap_or_default()) {
        report.manual(
            UNMARKED_SECRET,
            format!("{} looks like a secret but is not marked as one. Import it as sensitive, or everyone in the workspace can read its value.", new.key),
        );
    }
    if let Some(old) = variables.iter_mut().find(|v| v.key == new.key) {
        if old.value != new.value {
            report.manual(
                "variable_repeated",
                format!(
                    "{} is listed more than once; the last value was kept.",
                    new.key
                ),
            );
        }
        *old = new;
    } else {
        variables.push(new);
    }
}

/// What a folder passes down to the requests in it.
#[derive(Clone, Default)]
struct Scope {
    folder: Option<u32>,
    depth: usize,
    /// An API key that goes in the query, which API Lab has no inherited auth for.
    query_key: Option<Row>,
}

struct Reader<'r> {
    report: &'r mut Report,
    collection: Collection,
    variables: Vec<Variable>,
}

impl Reader<'_> {
    fn items(&mut self, items: &[Value], scope: &Scope) {
        for (index, item) in items.iter().enumerate() {
            let sort_order = i32::try_from(index).unwrap_or(i32::MAX);
            let raw_name = text(item.get("name"));
            if let Some(children) = item.get("item").and_then(Value::as_array) {
                self.folder(item, &raw_name, children, sort_order, scope);
            } else if let Some(request) = item.get("request").filter(|r| !r.is_null()) {
                self.request(item, &raw_name, request, sort_order, scope);
            } else {
                self.report.path.push(label(&raw_name, "Untitled item"));
                self.report
                    .lost("item_unreadable", "This entry has no request.");
                self.report.path.pop();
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
        let key = u32::try_from(self.collection.folders.len()).unwrap_or(u32::MAX);
        let outer = self.report.place;
        self.report.place.folder = Some(key);
        self.report.path.push(label(raw_name, "Untitled folder"));
        let name = clean_name(raw_name, "Untitled folder", self.report);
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

        let mut inner = scope.clone();
        if scope.depth >= MAX_FOLDER_DEPTH {
            self.report.place = outer;
            self.report.manual(
                "folder_too_deep",
                format!("Folders can be {MAX_FOLDER_DEPTH} levels deep. The requests in this one were moved to the folder above it."),
            );
        } else {
            let at = self.collection.folders.len();
            self.collection.folders.push(Folder {
                key,
                parent: scope.folder,
                name,
                sort_order,
                ..Folder::default()
            });
            inner.folder = Some(key);
            inner.depth += 1;
            let settings = self.settings(item, Some(item), &mut inner);
            self.collection.folders[at].settings = settings;
        }
        for variable in self.variable_list(item.get("variable")) {
            self.folder_variable(variable);
        }
        self.items(children, &inner);
        self.report.path.pop();
        self.report.place = outer;
    }

    /// API Lab has no variables per folder: they join those of the collection.
    fn folder_variable(&mut self, new: Variable) {
        match self.variables.iter().find(|v| v.key == new.key) {
            None => self.variables.push(new),
            Some(old) if old.value == new.value => {}
            Some(_) => self.report.manual(
                "folder_variable_conflict",
                format!(
                    "{} has another value in this folder than in the rest of the collection. The folder's value was not imported.",
                    new.key
                ),
            ),
        }
    }

    fn request(
        &mut self,
        item: &Value,
        raw_name: &str,
        raw: &Value,
        sort_order: i32,
        scope: &Scope,
    ) {
        let outer = self.report.place;
        self.report.place.endpoint = Some(self.collection.endpoints.len());
        self.report.path.push(label(raw_name, "Untitled request"));
        let name = clean_name(raw_name, "Untitled request", self.report);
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
        let example = self.example(item.get("response"));
        for variable in self.variable_list(item.get("variable")) {
            self.folder_variable(variable);
        }
        self.collection.endpoints.push(Endpoint {
            folder: scope.folder,
            name,
            protocol: Protocol::Http,
            config: request.into_config(),
            sort_order,
            example,
        });
        self.report.path.pop();
        self.report.place = outer;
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
            scripts: self.scripts(item.get("event")),
            ..Request::default()
        };
        self.url(if is_url { Some(raw) } else { field("url") }, &mut request);
        self.headers(field("header"), &mut request);
        self.body(field("body"), &mut request);
        match self.auth(field("auth"), false) {
            ReadAuth::Header(auth) => request.auth = auth,
            ReadAuth::Query(row) => {
                request.auth = Auth::None;
                add_query_key(&mut request, &row);
            }
            ReadAuth::Inherit => {
                if let Some(row) = &scope.query_key {
                    add_query_key(&mut request, row);
                }
            }
        }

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
        if request
            .query
            .iter()
            .any(|r| !r.is_named() && !r.value.is_empty())
        {
            self.report.lost(
                "query_without_name",
                "A query parameter without a name was left out.",
            );
        }
        request.query.retain(Row::is_named);

        let (base, renamed) = supported_path_variables(&url_without_query(raw));
        let values: Vec<Row> = name_value_rows(url.and_then(|u| u.get("variable")));
        request.path_variables = path_variable_names(&base)
            .into_iter()
            .map(|name| {
                let original = renamed
                    .iter()
                    .find(|(_, new)| *new == name)
                    .map_or(name.as_str(), |(old, _)| old.as_str());
                values.iter().find(|row| row.name == original).map_or_else(
                    || Row::new(name.as_str(), ""),
                    |row| Row {
                        name: name.clone(),
                        // Postman sends an empty one too, so it is never off.
                        enabled: true,
                        ..row.clone()
                    },
                )
            })
            .collect();
        for (old, new) in &renamed {
            self.report.info(
                "path_variable_renamed",
                format!(
                    "Path variable :{old} is now :{new}. Names can have letters, digits and _."
                ),
            );
        }
        request.url = base;
    }

    fn headers(&mut self, headers: Option<&Value>, request: &mut Request) {
        request.headers = match headers {
            Some(Value::String(lines)) => lines
                .lines()
                .filter_map(|line| line.split_once(':'))
                .map(|(name, value)| Row::new(name.trim(), value.trim()))
                .collect(),
            other => name_value_rows(other),
        };
        request.headers.retain(Row::is_named);

        let mut repeated: Vec<&str> = Vec::new();
        for (i, header) in request.headers.iter().enumerate() {
            let same = |other: &Row| {
                other.enabled && other.name.trim().eq_ignore_ascii_case(header.name.trim())
            };
            if header.enabled
                && request.headers[..i].iter().any(same)
                && !repeated
                    .iter()
                    .any(|n| n.eq_ignore_ascii_case(header.name.trim()))
            {
                repeated.push(header.name.trim());
            }
        }
        for name in repeated {
            self.report.manual(
                "header_repeated",
                format!("Header {name} is set more than once. API Lab sends only the last one."),
            );
        }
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
                    self.report.manual(
                        "file_missing",
                        format!(
                            "Choose the body's file{} again. Postman does not export its content.",
                            in_parentheses(&name)
                        ),
                    );
                }
            }
            "graphql" => {
                self.report.info(
                    "graphql_as_json",
                    "The GraphQL query is sent as a JSON body.",
                );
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
        let (on, off): (Vec<Row>, Vec<Row>) = rows.into_iter().partition(|r| r.enabled);
        if !off.is_empty() {
            let names: Vec<&str> = off.iter().map(|r| r.name.as_str()).collect();
            self.report.info(
                "form_rows_disabled",
                format!(
                    "Form fields turned off in Postman were left out: {}.",
                    names.join(", ")
                ),
            );
        }
        self.dropped_descriptions(&on);
        request.body = form_text(&on);
    }

    fn dropped_descriptions(&mut self, rows: &[Row]) {
        if rows.iter().any(|r| !r.description.trim().is_empty()) {
            self.report.info(
                "form_descriptions",
                "Descriptions of form fields were left out: API Lab has no place for them.",
            );
        }
    }

    fn multipart_body(&mut self, body: &Value, request: &mut Request) {
        request.body_type = BodyType::Multipart;
        let list = body.get("formdata");
        let rows = list
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        self.dropped_descriptions(&name_value_rows(list));
        for row in rows {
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
                self.report.manual(
                    "file_missing",
                    format!(
                        "Choose the file for field {name}{} again and turn the field on. Postman does not export its content.",
                        in_parentheses(&filename)
                    ),
                );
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
                self.report.info(
                    "api_key_in_query",
                    if is_shared {
                        format!("API key {name} goes in the query. It was added to every request that uses this authorization.")
                    } else {
                        format!("API key {name} was added to the query parameters.")
                    },
                );
                // Secrets in a query are found by the parameter's name.
                if literal(&value).is_some() && !is_sensitive_query_name(&name) {
                    self.report.manual(
                        "api_key_visible",
                        format!("Everyone in the workspace can read the API key in the query parameter {name}. Move its value to a sensitive variable."),
                    );
                }
                ReadAuth::Query(Row::new(name, value))
            }
            "oauth2" => {
                let token = on("accessToken");
                self.report.manual(
                    "oauth2_token",
                    if token.is_empty() {
                        "OAuth 2.0 became an empty Bearer token: the file has no access token. API Lab does not request or refresh tokens."
                    } else {
                        "OAuth 2.0 became a Bearer token with the exported access token. API Lab does not request or refresh tokens."
                    },
                );
                if on("addTokenTo") == "queryParams" {
                    return ReadAuth::Query(Row::new("access_token", token));
                }
                let prefix = attribute("headerPrefix").unwrap_or_else(|| "Bearer".to_owned());
                let prefix = prefix.trim();
                ReadAuth::Header(if prefix.eq_ignore_ascii_case("bearer") {
                    Auth::Bearer { token }
                } else {
                    Auth::Custom {
                        name: "Authorization".to_owned(),
                        value: format!("{prefix} {token}").trim().to_owned(),
                    }
                })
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
                self.report.lost(
                    "auth_unsupported",
                    format!("{name} authorization is not supported. Requests are sent without it."),
                );
                ReadAuth::Header(Auth::None)
            }
        }
    }

    /// Settings of the collection or a folder; `scope` takes what its requests inherit.
    fn settings(&mut self, item: &Value, described: Option<&Value>, scope: &mut Scope) -> Object {
        let mut settings = Object::new();
        match self.auth(item.get("auth"), true) {
            ReadAuth::Inherit => {}
            ReadAuth::Header(auth) => {
                settings.insert("auth", Value::Object(auth.to_object()));
                scope.query_key = None;
            }
            ReadAuth::Query(row) => {
                settings.insert("auth", Value::Object(Auth::None.to_object()));
                scope.query_key = Some(row);
            }
        }
        let description = description(described.and_then(|d| d.get("description")));
        if !description.is_empty() {
            settings.insert("description", Value::from(description));
        }
        let scripts = self.scripts(item.get("event"));
        let mut stored = Object::new();
        for (phase, code) in [
            ("pre_request", scripts.pre_request),
            ("post_response", scripts.post_response),
        ] {
            if !code.trim().is_empty() {
                let mut script = Object::new();
                script.insert("code", Value::from(code));
                script.insert("priority", Value::Number(0.0));
                stored.insert(phase, Value::Object(script));
            }
        }
        if !stored.is_empty() {
            settings.insert("scripts", Value::Object(stored));
        }
        self.behaviour(item.get("protocolProfileBehavior"));
        settings
    }

    fn scripts(&mut self, events: Option<&Value>) -> Scripts {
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
            for issue in super::scripts::check(&code) {
                self.report.manual(
                    "script_api",
                    format!("{phase} script. {}", issue.describe()),
                );
            }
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

    fn example(&mut self, responses: Option<&Value>) -> Option<Example> {
        let responses = responses.and_then(Value::as_array)?;
        let mut kept = None;
        let mut skipped = 0;
        for response in responses {
            let Some(example) = read_example(response) else {
                self.report.info(
                    "example_binary",
                    format!(
                        "Example {} has a binary body and was left out.",
                        label(&text(response.get("name")), "response")
                    ),
                );
                continue;
            };
            if kept.is_none() {
                kept = Some(example);
            } else {
                skipped += 1;
            }
        }
        if skipped > 0 {
            self.report.info(
                "examples_extra",
                format!("A request keeps one saved response. The first example was imported; {skipped} more were left out."),
            );
        }
        kept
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

enum ReadAuth {
    Inherit,
    Header(Auth),
    /// An API key for the query string.
    Query(Row),
}

fn add_query_key(request: &mut Request, row: &Row) {
    let exists = request
        .query
        .iter()
        .any(|r| r.enabled && r.name.trim() == row.name.trim());
    if row.is_named() && !exists {
        request.query.push(row.clone());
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

fn method(value: Option<&Value>, report: &mut Report) -> String {
    let method = text(value).trim().to_uppercase();
    if method.is_empty() {
        return "GET".to_owned();
    }
    if !METHODS.contains(&method.as_str()) {
        report.manual(
            "method_unsupported",
            format!("API Lab cannot send {method} requests."),
        );
    }
    method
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
    // Text, so that `{{variables}}` outside of quotes survive.
    let variables = match field("variables") {
        Some(Value::String(json)) if !json.trim().is_empty() => json.trim().to_owned(),
        Some(object) if object.is_object_like() => json::stringify_pretty(object, "  "),
        _ => "{}".to_owned(),
    };
    let mut out = format!(
        "{{\n  \"query\": {},\n  \"variables\": {}",
        json::quote(&text(field("query"))),
        variables.replace('\n', "\n  ")
    );
    let operation = text(field("operationName"));
    if !operation.is_empty() {
        out.push_str(&format!(
            ",\n  \"operationName\": {}",
            json::quote(&operation)
        ));
    }
    out.push_str("\n}");
    out
}

fn read_example(response: &Value) -> Option<Example> {
    let mut headers = Object::new();
    let rows = match response.get("header") {
        Some(Value::String(lines)) => lines
            .lines()
            .filter_map(|l| l.split_once(':'))
            .map(|(name, value)| Row::new(name.trim(), value.trim()))
            .collect(),
        other => name_value_rows(other),
    };
    let mut content_type = String::new();
    for row in rows.iter().filter(|r| r.is_named()) {
        let name = row.name.trim();
        if name.eq_ignore_ascii_case("content-type") {
            content_type = row.value.to_lowercase();
        }
        // One value per name, joined like a live response.
        let separator = if name.eq_ignore_ascii_case("set-cookie") {
            "\n"
        } else {
            ", "
        };
        let joined = match headers.get(name).and_then(Value::as_str) {
            Some(first) => format!("{first}{separator}{}", row.value),
            None => row.value.clone(),
        };
        headers.insert(name, Value::from(joined));
    }
    let is_binary = ["image/", "audio/", "video/", "font/"]
        .iter()
        .any(|p| content_type.starts_with(p) && !content_type.contains("svg"))
        || ["octet-stream", "pdf", "zip"]
            .iter()
            .any(|p| content_type.contains(p));
    if is_binary {
        return None;
    }
    let number = |key: &str| {
        response
            .get(key)
            .and_then(Value::as_f64)
            .filter(|n| (0.0..=f64::from(i32::MAX)).contains(n))
            .map_or(0, |n| n as i32)
    };
    Some(Example {
        status_code: match number("code") {
            0 => 200,
            code => code,
        },
        headers,
        body: text(response.get("body")),
        response_time_ms: number("responseTime"),
    })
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

/// The text of a value; numbers and booleans as written, objects as JSON.
fn text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v @ (Value::Array(_) | Value::Object(_))) => json::stringify(v),
        Some(v) => v.to_display(),
    }
}

/// A description: text, or `{ content, type }`.
fn description(value: Option<&Value>) -> String {
    match value {
        Some(v) if v.as_object().is_some() => text(v.get("content")),
        other => text(other),
    }
}

/// The last part of a path from any system.
fn file_name(path: Option<&Value>) -> String {
    let path = text(path);
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_owned()
}

fn in_parentheses(name: &str) -> String {
    if name.is_empty() {
        String::new()
    } else {
        format!(" ({name})")
    }
}

fn label(name: &str, fallback: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        fallback.to_owned()
    } else {
        name.chars().take(super::model::MAX_NAME_CHARS).collect()
    }
}

/// Whether an optional object says anything.
fn is_active(value: &Value) -> bool {
    match value {
        Value::Object(map) => !map.is_empty() && map.get("disabled") != Some(&Value::Bool(true)),
        other => other.is_truthy(),
    }
}

/// Reports fields this reader does not know, so nothing disappears silently.
fn known_fields(item: &Value, known: &[&str], report: &mut Report) {
    let unknown: Vec<&str> = item
        .as_object()
        .into_iter()
        .flat_map(Object::iter)
        .filter(|(key, value)| {
            !known.contains(&key.as_str())
                && !BOOKKEEPING.contains(&key.as_str())
                && value.is_truthy()
        })
        .map(|(key, _)| key.as_str())
        .collect();
    if !unknown.is_empty() {
        report.info(
            "field_unknown",
            format!("Not imported, unknown to API Lab: {}.", unknown.join(", ")),
        );
    }
}
