//! Tells what kind of file the user picked.

use super::yaml;
use crate::js::json::{self, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    ApiLab,
    /// v2.1, or a collection that does not say.
    PostmanCollection21,
    PostmanCollection20,
    PostmanEnvironment,
    PostmanGlobals,
    Insomnia5,
    Insomnia4,
    /// A collection in the OpenCollection format.
    Bruno,
    BrunoEnvironment,
}

impl Format {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Format::ApiLab => "API Lab",
            Format::PostmanCollection21 => "Postman v2.1",
            Format::PostmanCollection20 => "Postman v2.0",
            Format::PostmanEnvironment => "Postman environment",
            Format::PostmanGlobals => "Postman globals",
            Format::Insomnia5 => "Insomnia v5",
            Format::Insomnia4 => "Insomnia v4",
            Format::Bruno => "Bruno",
            Format::BrunoEnvironment => "Bruno environment",
        }
    }
}

const SUPPORTED: &str =
    "API Lab imports its own files, Postman collections (v2.1 and v2.0) and environments, Insomnia exports (v5 and v4), and Bruno collections (.yml).";

const OLD_BRUNO: &str = "This Bruno collection is in the older .bru format. Open it in Bruno, choose Migrate to YML, and import its folder again.";

/// The format of a file and its parsed content.
///
/// # Errors
///
/// A message for the user: what the file is, or what is supported.
pub fn detect(text: &str) -> Result<(Format, Value), String> {
    let text = text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Err("The file is empty.".to_owned());
    }
    if !text.starts_with(['{', '[']) {
        return match yaml_format(text) {
            Some(format) => Ok((format, yaml::parse(text)?)),
            None => Err(not_json(text)),
        };
    }
    let doc =
        json::parse(text).map_err(|e| format!("The file is not valid JSON, or is cut off: {e}"))?;
    // The Postman API wraps what its app exports.
    let doc = match (doc.get("collection"), doc.get("environment")) {
        (Some(inner), _) if inner.get("item").is_some() => inner.clone(),
        (_, Some(inner)) if inner.get("values").is_some() => inner.clone(),
        _ => doc,
    };
    let format = classify(&doc)?;
    Ok((format, doc))
}

fn classify(doc: &Value) -> Result<Format, String> {
    let has = |key: &str| doc.get(key).is_some_and(|v| !v.is_null());
    let is_list = |key: &str| doc.get(key).is_some_and(|v| v.as_array().is_some());

    if doc.get("format").and_then(Value::as_str) == Some(super::api_lab::FORMAT) {
        return Ok(Format::ApiLab);
    }
    if is_list("item") && doc.get("info").is_some_and(|i| i.as_object().is_some()) {
        let schema = doc
            .get("info")
            .and_then(|i| i.get("schema"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        return if schema.contains("/v2.0") {
            Ok(Format::PostmanCollection20)
        } else if schema.is_empty() || schema.contains("/v2.") {
            Ok(Format::PostmanCollection21)
        } else {
            Err("This Postman collection version is not supported. Export the collection as v2.1 JSON.".to_owned())
        };
    }
    if is_list("values") && (has("name") || has("_postman_variable_scope")) {
        let scope = doc.get("_postman_variable_scope").and_then(Value::as_str);
        return Ok(if scope == Some("globals") {
            Format::PostmanGlobals
        } else {
            Format::PostmanEnvironment
        });
    }
    if doc
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|t| t.contains("insomnia"))
    {
        return Ok(Format::Insomnia5);
    }
    if has("opencollection") {
        return Ok(Format::Bruno);
    }
    if has("version") && doc.get("type").and_then(Value::as_str) == Some("collection") {
        return Err(OLD_BRUNO.to_owned());
    }
    if has("version") && is_list("items") {
        return Err("This is a JSON export of Bruno. Import the collection's folder instead, with its .yml files.".to_owned());
    }
    if has("__export_format") {
        let version = doc.get("__export_format").and_then(Value::as_f64);
        return if is_list("resources") && matches!(version, Some(3.0 | 4.0)) {
            Ok(Format::Insomnia4)
        } else {
            Err(
                "This Insomnia export version is not supported. Export the collection as v5 or v4."
                    .to_owned(),
            )
        };
    }
    if is_list("requests") && (is_list("order") || is_list("folders")) {
        return Err(
            "This is a Postman v1 collection. Export the collection as v2.1 JSON.".to_owned(),
        );
    }
    if is_list("collections") && is_list("environments") {
        return Err(
            "This is a Postman data backup. Export each collection as v2.1 JSON.".to_owned(),
        );
    }
    if has("openapi") || has("swagger") {
        return Err("This is an OpenAPI document. Use Generate Swagger on a collection to turn it into requests.".to_owned());
    }
    Err(format!("Unknown file. {SUPPORTED}"))
}

/// The format of a YAML file, by its top-level keys.
fn yaml_format(text: &str) -> Option<Format> {
    if is_other_yaml(text) {
        return Some(Format::Insomnia5);
    }
    let has = |key: &str| top_level(text, key).is_some();
    if has("opencollection") {
        Some(Format::Bruno)
    } else if has("variables") && has("name") && !has("info") {
        Some(Format::BrunoEnvironment)
    } else {
        None
    }
}

/// The rest of the line that starts with `key:`.
fn top_level<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    text.lines()
        .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))
}

/// A YAML file that says it is not part of a Bruno collection: Insomnia names its type.
pub fn is_other_yaml(text: &str) -> bool {
    text.lines()
        .any(|l| l.starts_with("type:") && l.contains("insomnia"))
}

/// Why a file that is not JSON cannot be read.
fn not_json(text: &str) -> String {
    let line = |start: &str| {
        text.lines()
            .take(50)
            .any(|l| l.trim_start().starts_with(start))
    };
    if line("openapi:") || line("swagger:") {
        return "This is an OpenAPI document. Use Generate Swagger on a collection to turn it into requests.".to_owned();
    }
    if top_level(text, "info").is_some()
        && super::bruno::REQUEST_KEYS
            .iter()
            .any(|key| top_level(text, key).is_some())
    {
        return "This is one request of a Bruno collection. Choose the folder of the collection instead.".to_owned();
    }
    if text.starts_with("meta {") || text.starts_with("vars {") {
        return OLD_BRUNO.to_owned();
    }
    if line("$kind:") {
        return "This is a Postman v3 collection. Export this collection as v2.1 JSON.".to_owned();
    }
    format!("Unknown file. {SUPPORTED}")
}
