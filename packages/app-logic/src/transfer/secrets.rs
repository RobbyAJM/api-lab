//! Recognises values that should not be shared, and finds them in requests and settings.

use sensitive_names::{is_sensitive_name, is_sensitive_query_name};

use super::model::{Collection, Folder, Protocol};
use super::request::{
    header_rows, query_rows, rows_from, set_name_value_rows, set_query, url_with_query, Row,
};
use crate::js::json::{Object, Value};

/// Whether `text` is nothing but `{{variables}}` and separators, which reveal no value.
#[must_use]
pub fn is_template_only(text: &str) -> bool {
    let mut end = 0;
    let mut any = false;
    for token in template::tokens(text) {
        if text[end..token.start].contains(char::is_alphanumeric) {
            return false;
        }
        end = token.end;
        any = true;
    }
    any && !text[end..].contains(char::is_alphanumeric)
}

/// Whether a variable holds a secret, judging by its name: not when the value is empty,
/// another variable, an address, a number or a boolean. Nested values have names such as
/// `db.pass`, so the last part counts by itself too.
#[must_use]
pub fn looks_secret(name: &str, value: &str) -> bool {
    let value = value.trim();
    let last = name.rsplit('.').next().unwrap_or(name);
    (is_sensitive_name(name) || is_sensitive_name(last))
        && literal(value).is_some()
        && !value.contains("://")
        && value.parse::<f64>().is_err()
}

/// First words of an `Authorization` value that are not part of the secret.
const SCHEMES: &[&str] = &[
    "bearer", "basic", "token", "apikey", "api-key", "key", "jwt", "oauth", "digest",
];

/// The secret of a value in a place meant for secrets, after what may stay (`Bearer `).
/// `None` when there is nothing to hide: empty, a boolean or only `{{variables}}`.
#[must_use]
pub fn literal(value: &str) -> Option<(&str, &str)> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || is_template_only(trimmed)
        || matches!(trimmed.to_ascii_lowercase().as_str(), "true" | "false")
    {
        return None;
    }
    let start = value.len() - value.trim_start().len();
    if let Some(space) = trimmed.find(' ') {
        let (scheme, rest) = trimmed.split_at(space);
        let secret = rest.trim_start();
        let is_scheme = scheme.chars().all(char::is_alphabetic) && is_template_only(secret);
        if is_scheme {
            return None;
        }
        if SCHEMES.contains(&scheme.to_ascii_lowercase().as_str()) {
            let at = start + trimmed.len() - secret.len();
            return Some((&value[..at], secret));
        }
    }
    Some(("", trimmed))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A field of an auth setting.
    Auth,
    Header,
    /// The value is encoded as in a URL.
    Query,
    /// `:name` in the path.
    Path,
    /// `https://user:password@host`
    UrlPassword,
    FixPassword,
}

/// A text in a place meant for secrets. It may be empty or a `{{variable}}`.
#[derive(Debug, Clone, Copy)]
pub struct Slot<'a> {
    pub kind: Kind,
    /// Name of the header or parameter, or of the auth field.
    pub name: &'a str,
    pub value: &'a str,
}

/// Returns the text to put in the slot, or `None` to leave it.
pub type Visitor<'v> = dyn FnMut(Slot<'_>) -> Option<String> + 'v;

/// Visits every slot of a collection: its settings, its folders and its requests.
pub fn visit_collection(collection: &mut Collection, visit: &mut Visitor<'_>) {
    visit_settings(&mut collection.settings, visit);
    for folder in &mut collection.folders {
        visit_folder(folder, visit);
    }
    for endpoint in &mut collection.endpoints {
        visit_config(endpoint.protocol, &mut endpoint.config, visit);
    }
}

pub(super) fn visit_folder(folder: &mut Folder, visit: &mut Visitor<'_>) {
    for text in [&mut folder.grpc_url, &mut folder.swagger_url]
        .into_iter()
        .flatten()
    {
        if let Some(new) = visit_url(text, visit) {
            *text = new;
        }
    }
    visit_settings(&mut folder.settings, visit);
}

/// Settings of a collection or folder, including those of the specs it is synced from.
pub(super) fn visit_settings(settings: &mut Object, visit: &mut Visitor<'_>) {
    for key in ["auth", "spec_auth"] {
        visit_auth(settings.get_mut(key), visit);
    }
    if let Some(Value::Array(headers)) = settings.get_mut("headers") {
        for header in headers.iter_mut().filter_map(Value::as_object_mut) {
            let text = |key: &str| {
                header
                    .get(key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            let (name, value) = (text("key"), text("value"));
            if is_sensitive_name(&name) {
                if let Some(new) = visit(Slot {
                    kind: Kind::Header,
                    name: &name,
                    value: &value,
                }) {
                    header.insert("value", Value::from(new));
                }
            }
        }
    }
    visit_url_fields(settings, visit);
    for key in ["swagger_sources", "grpc_sources"] {
        let Some(sources) = settings.get_mut(key).and_then(Value::as_object_mut) else {
            continue;
        };
        let ids: Vec<String> = sources.keys().cloned().collect();
        for id in ids {
            if let Some(source) = sources.get_mut(&id).and_then(Value::as_object_mut) {
                visit_auth(source.get_mut("spec_auth"), visit);
                visit_url_fields(source, visit);
            }
        }
    }
}

fn visit_url_fields(object: &mut Object, visit: &mut Visitor<'_>) {
    for key in [
        "swagger_url",
        "base_url",
        "swagger_base_url",
        "swagger_path",
        "grpc_url",
        "server_address",
    ] {
        let Some(url) = object.get(key).and_then(Value::as_str) else {
            continue;
        };
        if let Some(new) = visit_url(url, visit) {
            object.insert(key, Value::from(new));
        }
    }
}

/// Every text of an auth setting except its type and names, whichever type is selected:
/// the fields of the other types may still hold what was typed before.
fn visit_auth(auth: Option<&mut Value>, visit: &mut Visitor<'_>) {
    let Some(auth) = auth.and_then(Value::as_object_mut) else {
        return;
    };
    let header_name = auth
        .get("header_name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let fields: Vec<String> = auth
        .keys()
        .filter(|k| !matches!(k.as_str(), "auth_type" | "username" | "header_name"))
        .cloned()
        .collect();
    for field in fields {
        let Some(value) = auth.get(&field).and_then(Value::as_str) else {
            continue;
        };
        let new = visit(Slot {
            kind: Kind::Auth,
            name: if field == "header_value" && !header_name.is_empty() {
                &header_name
            } else {
                &field
            },
            value,
        });
        if let Some(new) = new {
            auth.insert(field, Value::from(new));
        }
    }
}

/// The slots of a saved request.
pub fn visit_config(protocol: Protocol, config: &mut Object, visit: &mut Visitor<'_>) {
    visit_auth(config.get_mut("auth"), visit);
    match protocol {
        Protocol::Http => {
            visit_name_value_rows(config, "headers", "header", visit);
            visit_request_url(config, visit);
            visit_path_variables(config, visit);
        }
        Protocol::Grpc => {
            visit_name_value_rows(config, "metadata", "metadata", visit);
            visit_url_fields(config, visit);
        }
        Protocol::Fix => {
            if let Some(value) = config.get("password").and_then(Value::as_str) {
                if let Some(new) = visit(Slot {
                    kind: Kind::FixPassword,
                    name: "password",
                    value,
                }) {
                    config.insert("password", Value::from(new));
                }
            }
        }
    }
}

fn visit_name_value_rows(config: &mut Object, list: &str, prefix: &str, visit: &mut Visitor<'_>) {
    let mut rows = header_rows(config, list);
    let in_map = config
        .get(list)
        .and_then(Value::as_object)
        .is_some_and(|map| map.keys().any(|name| is_sensitive_name(name)));
    if !in_map && !rows.iter().any(|r| is_sensitive_name(&r.name)) {
        return;
    }
    for row in rows.iter_mut().filter(|r| is_sensitive_name(&r.name)) {
        if let Some(new) = visit(Slot {
            kind: Kind::Header,
            name: row.name.trim(),
            value: &row.value,
        }) {
            row.value = new;
        }
    }
    // The map repeats the list; both are written, so that neither keeps an old value.
    set_name_value_rows(config, &rows, list, prefix);
}

fn visit_request_url(config: &mut Object, visit: &mut Visitor<'_>) {
    let url = config
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let saved = rows_from(config.get("query_params"));
    let mut rows = query_rows(&url, &saved);
    let new_base = visit_user_info(&url, visit);
    let has_secret = rows
        .iter()
        .chain(&saved)
        .any(|r| is_sensitive_query_name(&r.name));
    if has_secret {
        visit_query_rows(&mut rows, visit);
        set_query(config, new_base.as_deref().unwrap_or(&url), &rows);
    } else if let Some(new) = new_base {
        config.insert("url", Value::from(new));
    }
}

fn visit_path_variables(config: &mut Object, visit: &mut Visitor<'_>) {
    let Some(Value::Array(rows)) = config.get_mut("path_variables") else {
        return;
    };
    for row in rows {
        let Value::Array(cells) = row else { continue };
        let text = |i: usize| cells.get(i).and_then(Value::as_str).unwrap_or_default();
        let new = if is_sensitive_name(text(0)) {
            visit(Slot {
                kind: Kind::Path,
                name: text(0),
                value: text(1),
            })
        } else {
            None
        };
        if let (Some(new), Some(cell)) = (new, cells.get_mut(1)) {
            *cell = Value::from(new);
        }
    }
}

fn visit_query_rows(rows: &mut [Row], visit: &mut Visitor<'_>) {
    for row in rows.iter_mut().filter(|r| is_sensitive_query_name(&r.name)) {
        let encoded = crate::url_query::encode_query_param_component(&row.value);
        if let Some(new) = visit(Slot {
            kind: Kind::Query,
            name: row.name.trim(),
            value: &encoded,
        }) {
            row.value = new;
        }
    }
}

/// The password and the query parameters of a URL that is not a request's own.
fn visit_url(url: &str, visit: &mut Visitor<'_>) -> Option<String> {
    let with_user = visit_user_info(url, visit);
    let base = with_user.as_deref().unwrap_or(url);
    let mut rows = query_rows(base, &[]);
    if !rows.iter().any(|r| is_sensitive_query_name(&r.name)) {
        return with_user;
    }
    visit_query_rows(&mut rows, visit);
    Some(url_with_query(base, &rows))
}

/// `https://user:password@host/…`
fn visit_user_info(url: &str, visit: &mut Visitor<'_>) -> Option<String> {
    let start = url.find("://")? + 3;
    let end = url[start..]
        .find(['/', '?', '#'])
        .map_or(url.len(), |at| start + at);
    let at = start + url[start..end].rfind('@')?;
    let colon = start + url[start..at].find(':')? + 1;
    let new = visit(Slot {
        kind: Kind::UrlPassword,
        name: "url_password",
        value: &url[colon..at],
    })?;
    Some(format!("{}{new}{}", &url[..colon], &url[at..]))
}
