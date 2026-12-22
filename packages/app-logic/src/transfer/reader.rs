//! What the readers of other tools' files share: building the folder tree, and the rules for
//! auth, headers, path variables and scripts that do not depend on the file format.

use super::model::{
    clean_name, Bundle, Collection, Endpoint, Environment, Example, Folder, Place, Protocol,
    Report, Variable, MAX_FOLDER_DEPTH, MAX_NAME_CHARS,
};
use super::prepare::UNMARKED_SECRET;
use super::request::{path_variable_names, supported_path_variables, Auth, Request, Row, Scripts};
use super::secrets::{literal, looks_secret};
use super::variables::Loose;
use crate::js::json::{self, Object, Value};
use sensitive_names::is_sensitive_query_name;

/// Methods the native sender knows.
const METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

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

/// What a folder passes down to the requests in it.
#[derive(Clone, Default)]
pub struct Scope {
    pub folder: Option<u32>,
    depth: usize,
    /// An API key that goes in the query, which API Lab has no inherited auth for.
    query_key: Option<Row>,
}

pub enum ReadAuth {
    Inherit,
    Header(Auth),
    /// An API key for the query string.
    Query(Row),
}

/// A folder whose content is being read; ends with [`Reader::close_folder`].
pub struct OpenFolder {
    outer: Place,
    /// Position in the collection; `None` when it was too deep and its content moved up.
    pub at: Option<usize>,
    pub scope: Scope,
}

/// A collection while it is read.
pub struct Reader<'r> {
    pub report: &'r mut Report,
    /// Name of the tool the file comes from, for messages.
    pub tool: &'static str,
    pub collection: Collection,
    /// Variables that belong to the collection.
    pub variables: Vec<Variable>,
}

impl Reader<'_> {
    pub fn open_folder(&mut self, raw_name: &str, sort_order: i32, scope: &Scope) -> OpenFolder {
        let key = u32::try_from(self.collection.folders.len()).unwrap_or(u32::MAX);
        let outer = self.report.place;
        self.report.place.folder = Some(key);
        self.report.path.push(label(raw_name, "Untitled folder"));
        let name = clean_name(raw_name, "Untitled folder", self.report);

        let mut scope = scope.clone();
        if scope.depth >= MAX_FOLDER_DEPTH {
            self.report.place = outer;
            self.report.manual(
                "folder_too_deep",
                format!("Folders can be {MAX_FOLDER_DEPTH} levels deep. The requests in this one were moved to the folder above it."),
            );
            return OpenFolder {
                outer,
                at: None,
                scope,
            };
        }
        let at = self.collection.folders.len();
        self.collection.folders.push(Folder {
            key,
            parent: scope.folder,
            name,
            sort_order,
            ..Folder::default()
        });
        scope.folder = Some(key);
        scope.depth += 1;
        OpenFolder {
            outer,
            at: Some(at),
            scope,
        }
    }

    pub fn close_folder(&mut self, folder: &OpenFolder) {
        self.report.path.pop();
        self.report.place = folder.outer;
    }

    /// Reads one request; warnings that `read` adds point to it.
    pub fn endpoint(
        &mut self,
        raw_name: &str,
        sort_order: i32,
        scope: &Scope,
        read: impl FnOnce(&mut Self) -> (Protocol, Object, Option<Example>),
    ) {
        let outer = self.report.place;
        self.report.place.endpoint = Some(self.collection.endpoints.len());
        self.report.path.push(label(raw_name, "Untitled request"));
        let name = clean_name(raw_name, "Untitled request", self.report);
        let (protocol, config, example) = read(self);
        self.collection.endpoints.push(Endpoint {
            folder: scope.folder,
            name,
            protocol,
            config,
            sort_order,
            example,
        });
        self.report.path.pop();
        self.report.place = outer;
    }

    /// Something in the tree that cannot become a request.
    pub fn skipped(&mut self, raw_name: &str, code: &'static str, detail: impl Into<String>) {
        self.report.path.push(label(raw_name, "Untitled item"));
        self.report.lost(code, detail);
        self.report.path.pop();
    }

    /// API Lab has no variables per folder: they join those of the collection.
    pub fn folder_variable(&mut self, new: Variable) {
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

    /// Folder variables in a tool where they win over `environments`.
    pub fn folder_variables(&mut self, variables: Vec<Variable>, environments: &[Environment]) {
        for new in variables {
            let differs = environments
                .iter()
                .flat_map(|e| &e.variables)
                .any(|v| v.key == new.key && v.value != new.value);
            if differs {
                self.report.manual(
                    "folder_variable_conflict",
                    format!("{} has another value in this folder than in an environment. The folder's value was not imported.", new.key),
                );
            } else {
                self.folder_variable(new);
            }
        }
    }

    /// Sets the URL (without its query) and a row for each path variable in it.
    pub fn set_path(&mut self, url: &str, values: &[Row], request: &mut Request) {
        let (base, renamed) = supported_path_variables(url);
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
                        // Other tools send an empty one too, so it is never off.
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

    /// Query rows without a name cannot be stored.
    pub fn drop_unnamed_query(&mut self, request: &mut Request) {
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
    }

    pub fn set_headers(&mut self, headers: Vec<Row>, request: &mut Request) {
        request.headers = headers;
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

    /// Form fields: only those turned on can be stored.
    pub fn enabled_form_rows(&mut self, rows: Vec<Row>) -> Vec<Row> {
        let (on, off): (Vec<Row>, Vec<Row>) = rows.into_iter().partition(|r| r.enabled);
        if !off.is_empty() {
            let names: Vec<&str> = off.iter().map(|r| r.name.as_str()).collect();
            self.report.info(
                "form_rows_disabled",
                format!(
                    "Form fields turned off in {} were left out: {}.",
                    self.tool,
                    names.join(", ")
                ),
            );
        }
        self.dropped_descriptions(&on);
        on
    }

    pub fn dropped_descriptions(&mut self, rows: &[Row]) {
        if rows.iter().any(|r| !r.description.trim().is_empty()) {
            self.report.info(
                "form_descriptions",
                "Descriptions of form fields were left out: API Lab has no place for them.",
            );
        }
    }

    pub fn missing_body_file(&mut self, name: &str) {
        self.report.manual(
            "file_missing",
            format!(
                "Choose the body's file{} again. {} does not export its content.",
                in_parentheses(name),
                self.tool
            ),
        );
    }

    pub fn missing_field_file(&mut self, field: &str, name: &str) {
        self.report.manual(
            "file_missing",
            format!(
                "Choose the file for field {field}{} again and turn the field on. {} does not export its content.",
                in_parentheses(name),
                self.tool
            ),
        );
    }

    pub fn graphql_as_json(&mut self) {
        self.report.info(
            "graphql_as_json",
            "The GraphQL query is sent as a JSON body.",
        );
    }

    /// An API key in the query. `is_shared`: the auth of a collection or folder.
    pub fn query_api_key(&mut self, name: String, value: String, is_shared: bool) -> ReadAuth {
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

    /// OAuth 2.0 keeps only the access token, sent as `prefix token`.
    pub fn oauth2(&mut self, token: String, in_query: bool, prefix: &str) -> ReadAuth {
        self.report.manual(
            "oauth2_token",
            if token.is_empty() {
                "OAuth 2.0 became an empty Bearer token: the file has no access token. API Lab does not request or refresh tokens."
            } else {
                "OAuth 2.0 became a Bearer token with the exported access token. API Lab does not request or refresh tokens."
            },
        );
        if in_query {
            return ReadAuth::Query(Row::new("access_token", token));
        }
        ReadAuth::Header(token_auth(token, prefix))
    }

    pub fn unsupported_auth(&mut self, name: &str) -> ReadAuth {
        self.report.lost(
            "auth_unsupported",
            format!("{name} authorization is not supported. Requests are sent without it."),
        );
        ReadAuth::Header(Auth::None)
    }

    /// Settings of the collection or a folder; `scope` takes what its requests inherit.
    pub fn settings(
        &mut self,
        auth: ReadAuth,
        description: String,
        scripts: Scripts,
        scope: &mut Scope,
    ) -> Object {
        let mut settings = Object::new();
        match auth {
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
        if !description.is_empty() {
            settings.insert("description", Value::from(description));
        }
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
        settings
    }

    /// Puts auth on a request, with the query key it inherits.
    pub fn set_auth(auth: ReadAuth, scope: &Scope, request: &mut Request) {
        match auth {
            ReadAuth::Header(auth) => request.auth = auth,
            ReadAuth::Query(row) => {
                request.auth = Auth::None;
                add_query_key(request, &row);
            }
            ReadAuth::Inherit => {
                if let Some(row) = &scope.query_key {
                    add_query_key(request, row);
                }
            }
        }
    }

    /// The first of a request's saved responses. `None` stands for a binary one.
    pub fn first_example(
        &mut self,
        examples: impl Iterator<Item = (String, Option<Example>)>,
    ) -> Option<Example> {
        let mut kept = None;
        let mut skipped = 0;
        for (name, example) in examples {
            let Some(example) = example else {
                self.report.info(
                    "example_binary",
                    format!(
                        "Example {} has a binary body and was left out.",
                        label(&name, "response")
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

    /// Names every call in a script that API Lab does not have.
    pub fn check_script(&mut self, phase: &str, code: &str) {
        for issue in super::scripts::check(code) {
            self.report.manual(
                "script_api",
                format!("{phase} script. {}", issue.describe()),
            );
        }
    }
}

/// `prefix token` in the Authorization header.
pub fn token_auth(token: String, prefix: &str) -> Auth {
    let prefix = prefix.trim();
    if prefix.eq_ignore_ascii_case("bearer") {
        Auth::Bearer { token }
    } else {
        Auth::Custom {
            name: "Authorization".to_owned(),
            value: format!("{prefix} {token}").trim().to_owned(),
        }
    }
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

/// Adds a variable; a repeated key keeps the later value, as other tools do.
pub fn push_variable(variables: &mut Vec<Variable>, new: Variable, report: &mut Report) {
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

pub fn method(value: Option<&Value>, report: &mut Report) -> String {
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

/// The JSON a GraphQL request is sent as. `variables` is text, so that `{{variables}}`
/// outside of quotes survive.
pub fn graphql_body(query: &str, variables: &str, operation: &str) -> String {
    let variables = match variables.trim() {
        "" => "{}",
        text => text,
    };
    let mut out = format!(
        "{{\n  \"query\": {},\n  \"variables\": {}",
        json::quote(query),
        variables.replace('\n', "\n  ")
    );
    if !operation.is_empty() {
        out.push_str(&format!(
            ",\n  \"operationName\": {}",
            json::quote(operation)
        ));
    }
    out.push_str("\n}");
    out
}

/// A saved response; `None` when its body is binary.
pub fn example(status: i32, rows: &[Row], body: String, time_ms: i32) -> Option<Example> {
    let mut headers = Object::new();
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
    (!is_binary).then_some(Example {
        status_code: if status == 0 { 200 } else { status },
        headers,
        body,
        response_time_ms: time_ms,
    })
}

/// A whole number the database can store, else 0.
pub fn number(value: Option<&Value>) -> i32 {
    value
        .and_then(Value::as_f64)
        .filter(|n| (0.0..=f64::from(i32::MAX)).contains(n))
        .map_or(0, |n| n as i32)
}

/// The text of a value; numbers and booleans as written, objects as JSON.
pub fn text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v @ (Value::Array(_) | Value::Object(_))) => json::stringify(v),
        Some(v) => v.to_display(),
    }
}

/// The items of a list; nothing when it is not one.
pub fn items(value: Option<&Value>) -> &[Value] {
    value
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

/// The last part of a path from any system.
pub fn file_name(path: Option<&Value>) -> String {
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

pub fn label(name: &str, fallback: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        fallback.to_owned()
    } else {
        name.chars().take(MAX_NAME_CHARS).collect()
    }
}

/// Reports fields a reader does not know, so nothing disappears silently. `known` is
/// what it reads, `bookkeeping` what means nothing outside of the tool.
pub fn known_fields(item: &Value, known: &[&str], bookkeeping: &[&str], report: &mut Report) {
    let unknown: Vec<&str> = item
        .as_object()
        .into_iter()
        .flat_map(Object::iter)
        .filter(|(key, value)| {
            !known.contains(&key.as_str())
                && !bookkeeping.contains(&key.as_str())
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
