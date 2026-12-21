//! Renders an HTTP request as a cURL command. Mirrors what the native runner sends:
//! - non-empty `query_params` replace the URL's own query string;
//! - JSON and form bodies get a Content-Type when none is set;
//! - multipart text fields become `--form-string` (sent as typed, even with a leading `@` or
//!   `<`), file fields `-F name=@file`; binary bodies `--data-binary @file`.
//!
//! File contents are never inlined: file parts reference the file name.

use serde::Deserialize;

use crate::js::{json, number::to_js_string};
use crate::url_query::encode_query_param_component;

/// The request fields a cURL command needs. Headers are `[name, value]` pairs so their
/// order survives the trip from JavaScript.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct CurlExportRequest {
    #[serde(default)]
    pub method: Option<String>,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub query_params: Vec<(String, String)>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub body_type: Option<String>,
}

/// POSIX shell single-quoting.
#[must_use]
pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// The URL with `query_params` (when any) replacing its query; the `#fragment` stays last.
#[must_use]
pub fn curl_url(url: &str, query_params: &[(String, String)]) -> String {
    if query_params.is_empty() {
        return url.to_owned();
    }
    let (before_hash, fragment) = match url.find('#') {
        Some(hash) => (&url[..hash], &url[hash..]),
        None => (url, ""),
    };
    let base = before_hash.split('?').next().unwrap_or("");
    let query = query_params
        .iter()
        .map(|(k, v)| {
            format!(
                "{}={}",
                encode_query_param_component(k),
                encode_query_param_component(v)
            )
        })
        .collect::<Vec<_>>()
        .join("&");
    format!("{base}?{query}{fragment}")
}

/// An HTTP method token (RFC 9110).
fn is_method_token(method: &str) -> bool {
    !method.is_empty()
        && method
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b))
}

/// Headers merged by case-insensitive name: later sources win and keep their spelling, at
/// the position the name first appeared.
#[must_use]
pub fn merge_headers(sources: &[&[(String, String)]]) -> Vec<(String, String)> {
    let mut merged: Vec<(String, String, String)> = Vec::new();
    for source in sources {
        for (name, value) in *source {
            let lower = name.to_lowercase();
            match merged.iter_mut().find(|(l, ..)| *l == lower) {
                Some(slot) => {
                    slot.1 = name.clone();
                    slot.2 = value.clone();
                }
                None => merged.push((lower, name.clone(), value.clone())),
            }
        }
    }
    merged
        .into_iter()
        .map(|(_, name, value)| (name, value))
        .collect()
}

/// A field value as JavaScript's template literal would print it.
fn template_string(value: Option<&json::Value>) -> String {
    match value {
        None | Some(json::Value::Null) => String::new(),
        Some(json::Value::String(s)) => s.clone(),
        Some(json::Value::Number(n)) => to_js_string(*n),
        Some(json::Value::Bool(b)) => b.to_string(),
        Some(other) => json::stringify(other),
    }
}

fn multipart_args(body: &str) -> Vec<(String, String)> {
    let Ok(parsed) = json::parse(body) else {
        return vec![("--data-raw".to_owned(), shell_quote(body))];
    };
    let parts = parsed.as_array().cloned().unwrap_or_default();
    let mut args = Vec::new();
    for part in &parts {
        let name = part.get("name").and_then(json::Value::as_str).unwrap_or("");
        let disabled = part.get("enabled") == Some(&json::Value::Bool(false));
        if disabled || crate::js::trim(name).is_empty() {
            continue;
        }
        match part.get("filename").filter(|f| f.is_truthy()) {
            Some(filename) => {
                let kind = part
                    .get("content_type")
                    .filter(|t| t.is_truthy())
                    .map(|t| format!(";type={}", template_string(Some(t))))
                    .unwrap_or_default();
                let filename = template_string(Some(filename));
                args.push((
                    "-F".to_owned(),
                    shell_quote(&format!("{name}=@{filename}{kind}")),
                ));
            }
            None => {
                // -F would read `@path` or `<path` values from disk; --form-string sends them as typed.
                let value = template_string(part.get("value"));
                args.push((
                    "--form-string".to_owned(),
                    shell_quote(&format!("{name}={value}")),
                ));
            }
        }
    }
    args
}

fn binary_args(body: &str) -> (String, String) {
    let filename = json::parse(body)
        .ok()
        .and_then(|v| v.get("filename").filter(|f| f.is_truthy()).cloned());
    match filename {
        Some(filename) => (
            "--data-binary".to_owned(),
            shell_quote(&format!("@{}", template_string(Some(&filename)))),
        ),
        None => ("--data-binary".to_owned(), shell_quote(body)),
    }
}

/// Builds the command. `extra_headers` go before the request's own (e.g. the header its
/// auth produces); request headers with the same name win.
pub fn build_curl_command(
    req: &CurlExportRequest,
    extra_headers: &[(String, String)],
) -> Result<String, String> {
    let raw_method = req
        .method
        .as_deref()
        .filter(|m| !m.is_empty())
        .unwrap_or("GET");
    let method = raw_method.to_uppercase();
    if !is_method_token(&method) {
        return Err(format!(
            "\"{}\" is not a valid HTTP method.",
            req.method.as_deref().unwrap_or("")
        ));
    }
    let body_type = req.body_type.as_deref().unwrap_or("json");
    let body = req
        .body
        .as_deref()
        .filter(|b| body_type != "none" && !b.is_empty());
    let mut headers = merge_headers(&[extra_headers, &req.headers]);
    let auto = match body_type {
        "json" => Some("application/json"),
        "form" => Some("application/x-www-form-urlencoded"),
        _ => None,
    };
    if let (Some(_), Some(auto)) = (body, auto) {
        if !headers
            .iter()
            .any(|(h, _)| h.to_lowercase() == "content-type")
        {
            headers.push(("Content-Type".to_owned(), auto.to_owned()));
        }
    }

    let method_part = if method == "GET" && body.is_none() {
        String::new()
    } else if method.bytes().all(|b| b.is_ascii_uppercase()) {
        format!("-X {method} ")
    } else {
        format!("-X {} ", shell_quote(&method))
    };
    let mut lines = vec![format!(
        "curl {method_part}{}",
        shell_quote(&curl_url(&req.url, &req.query_params))
    )];
    for (name, value) in &headers {
        lines.push(format!("-H {}", shell_quote(&format!("{name}: {value}"))));
    }
    if let Some(body) = body {
        let args = match body_type {
            "multipart" => multipart_args(body),
            "binary" => vec![binary_args(body)],
            _ => vec![("--data-raw".to_owned(), shell_quote(body))],
        };
        lines.extend(
            args.into_iter()
                .map(|(flag, value)| format!("{flag} {value}")),
        );
    }
    Ok(lines.join(" \\\n  "))
}
