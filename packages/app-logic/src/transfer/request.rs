//! An HTTP request between a file format and the config the HTTP editor saves
//! (`httpConfigFromDraft` in `requestPipeline.ts`).

use crate::js::json::{self, Object, Value};
use crate::url_query::{encode_query_param_component, parse_query_pairs};

/// A row of a key/value table: `[name, value, description, enabled]` in a config.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Row {
    pub name: String,
    pub value: String,
    pub description: String,
    pub enabled: bool,
}

impl Row {
    #[must_use]
    pub fn new(name: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            value: value.into(),
            description: String::new(),
            enabled: true,
        }
    }

    #[must_use]
    pub fn is_named(&self) -> bool {
        !self.name.trim().is_empty()
    }

    fn to_value(&self) -> Value {
        Value::Array(vec![
            self.name.as_str().into(),
            self.value.as_str().into(),
            self.description.as_str().into(),
            self.enabled.into(),
        ])
    }

    fn from_value(value: &Value) -> Option<Self> {
        let cells = value.as_array()?;
        let text = |i: usize| {
            cells
                .get(i)
                .filter(|v| !v.is_null())
                .map(Value::to_display)
                .unwrap_or_default()
        };
        Some(Self {
            name: text(0),
            value: text(1),
            description: text(2),
            enabled: cells.get(3) != Some(&Value::Bool(false)),
        })
    }
}

fn rows_value(rows: &[Row]) -> Value {
    Value::Array(
        rows.iter()
            .filter(|r| r.is_named())
            .map(Row::to_value)
            .collect(),
    )
}

/// The rows of a config key such as `query_params`.
#[must_use]
pub fn rows_from(value: Option<&Value>) -> Vec<Row> {
    value
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(Row::from_value).collect())
        .unwrap_or_default()
}

/// `url` with its query replaced by the enabled rows, as the URL bar shows it.
#[must_use]
pub fn url_with_query(url: &str, rows: &[Row]) -> String {
    let (rest, fragment) = url.split_at(url.find('#').unwrap_or(url.len()));
    let base = rest.split('?').next().unwrap_or_default();
    let query = rows
        .iter()
        .filter(|r| r.enabled && r.is_named())
        .map(|r| {
            format!(
                "{}={}",
                encode_query_param_component(r.name.trim()),
                encode_query_param_component(&r.value)
            )
        })
        .collect::<Vec<_>>()
        .join("&");
    if query.is_empty() {
        format!("{base}{fragment}")
    } else {
        format!("{base}?{query}{fragment}")
    }
}

/// `url` without its query; the fragment stays.
#[must_use]
pub fn url_without_query(url: &str) -> String {
    url_with_query(url, &[])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BodyType {
    #[default]
    None,
    Json,
    Text,
    Form,
    Multipart,
    Binary,
}

impl BodyType {
    const ALL: [(BodyType, &'static str); 6] = [
        (BodyType::None, "none"),
        (BodyType::Json, "json"),
        (BodyType::Text, "text"),
        (BodyType::Form, "form"),
        (BodyType::Multipart, "multipart"),
        (BodyType::Binary, "binary"),
    ];

    #[must_use]
    pub fn key(self) -> &'static str {
        Self::ALL
            .iter()
            .find(|(t, _)| *t == self)
            .map_or("none", |(_, key)| key)
    }

    /// A config without a body type is read as JSON, like the editor does.
    fn from_key(key: Option<&str>) -> Self {
        let Some(key) = key.filter(|k| !k.is_empty()) else {
            return BodyType::Json;
        };
        Self::ALL
            .iter()
            .find(|(_, k)| *k == key)
            .map_or(BodyType::None, |(t, _)| *t)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MultipartField {
    pub name: String,
    pub value: String,
    pub enabled: bool,
    /// Set for a file field.
    pub filename: Option<String>,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Auth {
    #[default]
    Inherit,
    None,
    Bearer {
        token: String,
    },
    Basic {
        username: String,
        password: String,
    },
    Custom {
        name: String,
        value: String,
    },
}

impl Auth {
    #[must_use]
    pub fn to_object(&self) -> Object {
        let pairs: Vec<(&str, &str)> = match self {
            Auth::Inherit => vec![("auth_type", "inherit")],
            Auth::None => vec![("auth_type", "none")],
            Auth::Bearer { token } => vec![("auth_type", "bearer"), ("token", token)],
            Auth::Basic { username, password } => vec![
                ("auth_type", "basic"),
                ("username", username),
                ("password", password),
            ],
            Auth::Custom { name, value } => vec![
                ("auth_type", "custom"),
                ("header_name", name),
                ("header_value", value),
            ],
        };
        pairs
            .into_iter()
            .map(|(k, v)| (k.to_owned(), Value::from(v)))
            .collect()
    }

    /// Reads stored auth; missing or unknown auth inherits.
    #[must_use]
    pub fn from_value(value: Option<&Value>) -> Self {
        let text = |key: &str| {
            value
                .and_then(|v| v.get(key))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        match text("auth_type").to_lowercase().as_str() {
            "none" => Auth::None,
            "bearer" => Auth::Bearer {
                token: text("token"),
            },
            "basic" => Auth::Basic {
                username: text("username"),
                password: text("password"),
            },
            "custom" => Auth::Custom {
                name: text("header_name"),
                value: text("header_value"),
            },
            _ => Auth::Inherit,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Scripts {
    pub pre_request: String,
    pub post_response: String,
}

/// An HTTP request in the editor's terms.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Request {
    pub method: String,
    /// Without its query, which is in `query`.
    pub url: String,
    pub query: Vec<Row>,
    pub path_variables: Vec<Row>,
    pub headers: Vec<Row>,
    pub body_type: BodyType,
    /// The text of every body type except multipart.
    pub body: String,
    pub multipart: Vec<MultipartField>,
    pub auth: Auth,
    pub scripts: Scripts,
    /// The editor has no field for it; kept so that it survives an export.
    pub description: String,
}

impl Request {
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&Row> {
        self.headers
            .iter()
            .rev()
            .find(|h| h.enabled && h.name.trim().eq_ignore_ascii_case(name))
    }

    #[must_use]
    pub fn into_config(self) -> Object {
        let mut config = Object::new();
        config.insert("method", Value::from(self.method));
        set_query(&mut config, &self.url, &self.query);
        config.insert("path_variables", rows_value(&self.path_variables));
        set_headers(&mut config, &self.headers);
        config.insert("body_type", Value::from(self.body_type.key()));
        let body = if self.body_type == BodyType::Multipart {
            multipart_text(&self.multipart)
        } else {
            self.body
        };
        config.insert("body", Value::from(body));
        config.insert("auth", Value::Object(self.auth.to_object()));
        config.insert("pre_request_script", Value::from(self.scripts.pre_request));
        config.insert("before_response_script", Value::from(""));
        // The editors write both names.
        config.insert(
            "post_request_script",
            Value::from(self.scripts.post_response.as_str()),
        );
        config.insert(
            "post_response_script",
            Value::from(self.scripts.post_response),
        );
        if !self.description.is_empty() {
            config.insert("description", Value::from(self.description));
        }
        config
    }

    /// Reads a saved config the way the editor opens it (`httpDraftFromConfig`).
    #[must_use]
    pub fn from_config(config: &Object) -> Self {
        let text = |key: &str| {
            config
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let url = text("url");
        let body_type = BodyType::from_key(config.get("body_type").and_then(Value::as_str));
        let body = text("body");
        let post_response = Some(text("post_response_script"))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text("post_request_script"));
        Self {
            method: Some(text("method"))
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| "GET".to_owned()),
            query: query_rows(&url, &rows_from(config.get("query_params"))),
            url: url_without_query(&url),
            path_variables: rows_from(config.get("path_variables")),
            headers: header_rows(config, "headers"),
            multipart: if body_type == BodyType::Multipart {
                multipart_fields(&body)
            } else {
                Vec::new()
            },
            body_type,
            body: if body_type == BodyType::Multipart {
                String::new()
            } else {
                body
            },
            auth: Auth::from_value(config.get("auth")),
            scripts: Scripts {
                pre_request: text("pre_request_script"),
                post_response,
            },
            description: text("description"),
        }
    }
}

/// The query rows of a saved request: what the URL says, with the descriptions and disabled
/// rows of the table. A URL without a query leaves the table as it is.
#[must_use]
pub fn query_rows(url: &str, saved: &[Row]) -> Vec<Row> {
    if !url.contains('?') {
        return saved.to_vec();
    }
    let mut enabled: Vec<&Row> = saved.iter().filter(|r| r.enabled).collect();
    let pairs = parse_query_pairs(url);
    let agrees = pairs.len() == enabled.len()
        && pairs
            .iter()
            .zip(&enabled)
            .all(|((name, value), row)| *name == row.name && *value == row.value);
    if agrees {
        return saved.to_vec();
    }
    let mut rows: Vec<Row> = pairs
        .into_iter()
        .map(|(name, value)| {
            let description = enabled
                .iter()
                .position(|r| r.name == name)
                .map(|i| enabled.remove(i).description.clone())
                .unwrap_or_default();
            Row {
                description,
                ..Row::new(name, value)
            }
        })
        .collect();
    rows.extend(saved.iter().filter(|r| !r.enabled).cloned());
    rows
}

/// Writes the URL with its query, and the table that repeats it.
pub fn set_query(config: &mut Object, url: &str, rows: &[Row]) {
    config.insert("url", Value::from(url_with_query(url, rows)));
    config.insert("query_params", rows_value(rows));
}

/// Writes header rows the way the editor does: the ordered list, and the maps other readers use.
pub fn set_headers(config: &mut Object, rows: &[Row]) {
    set_name_value_rows(config, rows, "headers", "header");
}

/// [`set_headers`] for `headers` or `metadata` (`list` is the key, `prefix` that of the maps).
pub fn set_name_value_rows(config: &mut Object, rows: &[Row], list: &str, prefix: &str) {
    let mut values = Object::new();
    let mut descriptions = Object::new();
    let mut disabled = Object::new();
    for row in rows.iter().filter(|r| r.is_named()) {
        let name = row.name.trim();
        values.insert(name, Value::from(row.value.as_str()));
        if !row.description.trim().is_empty() {
            descriptions.insert(name, Value::from(row.description.trim()));
        }
        if !row.enabled {
            disabled.insert(name, Value::Bool(true));
        }
    }
    config.insert(list, Value::Object(values));
    config.insert(format!("{list}_list"), rows_value(rows));
    config.insert(
        format!("{prefix}_descriptions"),
        Value::Object(descriptions),
    );
    config.insert(format!("{prefix}_disabled"), Value::Object(disabled));
}

/// `headers_list` / `metadata_list`, or the older map with its side tables.
#[must_use]
pub fn header_rows(config: &Object, list: &str) -> Vec<Row> {
    if let Some(rows @ Value::Array(_)) = config.get(&format!("{list}_list")) {
        return rows_from(Some(rows));
    }
    let prefix = if list == "headers" { "header" } else { list };
    let side = |table: &str, name: &str| {
        config
            .get(&format!("{prefix}_{table}"))
            .and_then(|t| t.get(name))
    };
    config
        .get(list)
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .map(|(name, value)| Row {
                    name: name.clone(),
                    value: value.to_display(),
                    description: side("descriptions", name)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    enabled: !side("disabled", name).is_some_and(Value::is_truthy),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn multipart_text(fields: &[MultipartField]) -> String {
    let rows = fields
        .iter()
        .map(|field| {
            let mut row = Object::new();
            row.insert("name", Value::from(field.name.as_str()));
            row.insert("value", Value::from(field.value.as_str()));
            row.insert("enabled", Value::Bool(field.enabled));
            if let Some(filename) = &field.filename {
                row.insert("filename", Value::from(filename.as_str()));
                row.insert("data", Value::from(""));
            }
            if !field.content_type.is_empty() {
                row.insert("content_type", Value::from(field.content_type.as_str()));
            }
            Value::Object(row)
        })
        .collect();
    json::stringify(&Value::Array(rows))
}

pub(super) fn multipart_fields(body: &str) -> Vec<MultipartField> {
    let Ok(Value::Array(rows)) = json::parse(body) else {
        return Vec::new();
    };
    rows.iter()
        .map(|row| {
            let text = |key: &str| {
                row.get(key)
                    .filter(|v| !v.is_null())
                    .map(Value::to_display)
                    .unwrap_or_default()
            };
            MultipartField {
                name: text("name"),
                value: text("value"),
                enabled: row.get("enabled") != Some(&Value::Bool(false)),
                filename: Some(text("filename")).filter(|f| !f.is_empty()),
                content_type: text("content_type"),
            }
        })
        .collect()
}

/// `a=1&b=2` for a form body; `{{variables}}` stay as written.
#[must_use]
pub fn form_text(rows: &[Row]) -> String {
    rows.iter()
        .map(|r| {
            format!(
                "{}={}",
                encode_query_param_component(&r.name),
                encode_query_param_component(&r.value)
            )
        })
        .collect::<Vec<_>>()
        .join("&")
}

/// Gives every `:name` path segment a name API Lab can fill in (letters, digits and `_`).
/// Returns the URL and the renamed pairs, old name first.
#[must_use]
pub fn supported_path_variables(url: &str) -> (String, Vec<(String, String)>) {
    let start = match url.find("://") {
        Some(scheme) => url[scheme + 3..].find('/').map(|slash| scheme + 3 + slash),
        None => url.find('/'),
    };
    let Some(start) = start else {
        return (url.to_owned(), Vec::new());
    };
    let end = url[start..]
        .find(['?', '#'])
        .map_or(url.len(), |at| start + at);
    let is_supported = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let segments: Vec<&str> = url[start..end].split('/').collect();
    let mut taken: Vec<String> = segments
        .iter()
        .filter_map(|s| s.strip_prefix(':'))
        .filter(|name| name.chars().all(is_supported))
        .map(str::to_owned)
        .collect();
    let mut renamed: Vec<(String, String)> = Vec::new();
    let path = segments
        .iter()
        .map(|segment| {
            let Some(name) = segment.strip_prefix(':') else {
                return (*segment).to_owned();
            };
            if name.is_empty() || name.chars().all(is_supported) || name.contains("{{") {
                return (*segment).to_owned();
            }
            if let Some((_, new)) = renamed.iter().find(|(old, _)| old == name) {
                return format!(":{new}");
            }
            let clean: String = name
                .chars()
                .map(|c| if is_supported(c) { c } else { '_' })
                .collect();
            let mut new = clean.clone();
            let mut n = 2;
            while taken.contains(&new) {
                new = format!("{clean}_{n}");
                n += 1;
            }
            taken.push(new.clone());
            renamed.push((name.to_owned(), new.clone()));
            format!(":{new}")
        })
        .collect::<Vec<_>>()
        .join("/");
    (format!("{}{path}{}", &url[..start], &url[end..]), renamed)
}

/// The `:name` segments of a URL's path, in order, each once.
#[must_use]
pub fn path_variable_names(url: &str) -> Vec<String> {
    let after_host = match url.find("://") {
        Some(scheme) => url[scheme + 3..]
            .split_once('/')
            .map_or("", |(_, path)| path),
        None => url.split_once('/').map_or("", |(_, path)| path),
    };
    let path = after_host.split(['?', '#']).next().unwrap_or_default();
    let mut names: Vec<String> = Vec::new();
    for name in path.split('/').filter_map(|s| s.strip_prefix(':')) {
        if !name.is_empty() && !names.iter().any(|n| n == name) {
            names.push(name.to_owned());
        }
    }
    names
}
