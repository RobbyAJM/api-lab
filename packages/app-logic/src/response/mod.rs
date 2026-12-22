//! Response viewer logic: sizes and times, status badges, friendly gRPC / transport errors,
//! `{{VAR}}` substitution and the plain-text trace copied from the response viewer.

mod file_name;
#[cfg(test)]
mod tests;

pub use file_name::response_file_name;

use serde::Serialize;

use crate::js::json::{stringify, stringify_pretty, Value};
use crate::js::number::{js_round, to_fixed, to_js_string};
use crate::js::trim;
use crate::openapi::url::normalize_substituted_http_url;

/// `1.5 KB`, `512 B`, `2.00 MB`; `0 B` for nothing, negatives and NaN.
#[must_use]
pub fn format_size(bytes: f64) -> String {
    if bytes.is_nan() || bytes <= 0.0 {
        return "0 B".to_owned();
    }
    if bytes < 1024.0 {
        return format!("{} B", to_js_string(bytes));
    }
    if bytes < 1024.0 * 1024.0 {
        return format!(
            "{} KB",
            to_fixed(bytes / 1024.0, usize::from(bytes < 10240.0))
        );
    }
    format!("{} MB", to_fixed(bytes / (1024.0 * 1024.0), 2))
}

/// `250 ms`, `1.5s`, `12s`; `0 ms` for nothing, negatives and NaN.
#[must_use]
pub fn format_elapsed(ms: f64) -> String {
    if ms.is_nan() || ms <= 0.0 {
        return "0 ms".to_owned();
    }
    if ms < 1000.0 {
        return format!("{} ms", to_js_string(js_round(ms)));
    }
    if ms < 10000.0 {
        return format!("{}s", to_fixed(ms / 1000.0, 1));
    }
    format!("{}s", to_fixed(ms / 1000.0, 0))
}

/// Badge and dot classes by status tier: 2xx green, 3xx blue, 4xx amber, 5xx red.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusColors {
    pub badge_class: &'static str,
    pub dot_class: &'static str,
}

#[must_use]
pub fn http_status_colors(code: f64) -> StatusColors {
    let (badge_class, dot_class) = if (200.0..300.0).contains(&code) {
        (
            "bg-emerald-950/60 text-emerald-400 border border-emerald-800/60",
            "bg-emerald-400",
        )
    } else if (300.0..400.0).contains(&code) {
        (
            "bg-blue-950/60 text-blue-400 border border-blue-800/60",
            "bg-blue-400",
        )
    } else if (400.0..500.0).contains(&code) {
        (
            "bg-amber-950/60 text-amber-400 border border-amber-800/60",
            "bg-amber-400",
        )
    } else if code >= 500.0 {
        (
            "bg-red-950/60 text-red-400 border border-red-800/60",
            "bg-red-400",
        )
    } else {
        (
            "bg-zinc-800 text-zinc-300 border border-zinc-700",
            "bg-zinc-400",
        )
    };
    StatusColors {
        badge_class,
        dot_class,
    }
}

/// A status label and its tone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusBadge {
    pub label: String,
    pub is_success: bool,
    pub is_warning: bool,
    pub is_error: bool,
}

/// gRPC status names by code.
pub const GRPC_STATUS_NAMES: [&str; 17] = [
    "OK",
    "CANCELLED",
    "UNKNOWN",
    "INVALID_ARGUMENT",
    "DEADLINE_EXCEEDED",
    "NOT_FOUND",
    "ALREADY_EXISTS",
    "PERMISSION_DENIED",
    "RESOURCE_EXHAUSTED",
    "FAILED_PRECONDITION",
    "ABORTED",
    "OUT_OF_RANGE",
    "UNIMPLEMENTED",
    "INTERNAL",
    "UNAVAILABLE",
    "DATA_LOSS",
    "UNAUTHENTICATED",
];

/// `GRPC_STATUS_NAMES[code]`: the name of a code given as a number or numeric string.
fn grpc_status_name(code: &Value) -> Option<&'static str> {
    let key = match code {
        Value::Number(n) => to_js_string(*n),
        Value::String(s) => s.clone(),
        _ => return None,
    };
    GRPC_STATUS_NAMES
        .iter()
        .enumerate()
        .find(|(i, _)| i.to_string() == key)
        .map(|(_, name)| *name)
}

fn is_zero(code: &Value) -> bool {
    matches!(code, Value::Number(n) if *n == 0.0)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The canonical name of a gRPC status, else a short single-line server message, else `CODE_n`.
#[must_use]
pub fn grpc_status_label(code: &Value, raw_message: Option<&str>) -> String {
    if is_zero(code) {
        return "OK".to_owned();
    }
    if let Some(name) = grpc_status_name(code) {
        return name.to_owned();
    }
    if let Some(message) = raw_message.filter(|m| !m.is_empty()) {
        if utf16_len(message) <= 24 && !message.contains('\n') && !message.contains('{') {
            return message.to_owned();
        }
    }
    format!("CODE_{}", code.to_display())
}

/// `200 OK` for HTTP, `14 UNAVAILABLE` for gRPC, with its tone.
#[must_use]
pub fn status_badge(protocol: &str, code: &Value, status_text: Option<&str>) -> StatusBadge {
    let text = status_text.filter(|t| !t.is_empty());
    if protocol == "http" {
        let n = crate::js::number::value_to_number(code);
        let label = match text {
            Some(t) => format!("{} {t}", code.to_display()),
            None => code.to_display(),
        };
        return StatusBadge {
            label: trim(&label).to_owned(),
            is_success: (200.0..300.0).contains(&n),
            is_warning: (300.0..400.0).contains(&n),
            is_error: n >= 400.0 || is_zero(code),
        };
    }
    let label = format!("{} {}", code.to_display(), grpc_status_label(code, text));
    StatusBadge {
        label: trim(&label).to_owned(),
        is_success: is_zero(code),
        is_warning: false,
        is_error: !is_zero(code),
    }
}

/// An error as the response viewer explains it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FriendlyError {
    pub title: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

/// Recognizes refused connections, DNS failures, timeouts and TLS failures; anything else
/// keeps its first line (120 characters at most) under the gRPC status name, if any.
#[must_use]
pub fn friendly_error(error: &str, status_code: Option<&Value>) -> FriendlyError {
    let trimmed = trim(error);
    let lower = trimmed.to_lowercase();
    let known = |title: &str, summary: &str| FriendlyError {
        title: title.to_owned(),
        summary: summary.to_owned(),
        details: Some(trimmed.to_owned()),
    };
    let any = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    if any(&[
        "connectionrefused",
        "actively refused",
        "failed to connect",
        "os error 10061",
        "os error 111",
        "econnrefused",
    ]) {
        return known(
            "Connection Refused",
            "Unable to reach the gRPC server. Target host actively refused the connection.",
        );
    }
    if any(&["failed to lookup address", "nodename nor servname provided"]) {
        return known(
            "Host Unreachable",
            "Could not resolve the specified server address.",
        );
    }
    if any(&["timed out", "deadline exceeded"])
        || status_code.is_some_and(|c| matches!(c, Value::Number(n) if *n == 4.0))
    {
        return known(
            "Deadline Exceeded",
            "Request timed out waiting for the server to respond.",
        );
    }
    if any(&["tls", "certificate", "ssl"]) {
        return known(
            "TLS Handshake Failed",
            "TLS connection failed. Check if server expects plaintext or requires valid certificates.",
        );
    }
    let first_line = trimmed.split('\n').next().unwrap_or_default();
    let summary = if utf16_len(first_line) > 120 {
        let units: Vec<u16> = first_line.encode_utf16().take(120).collect();
        format!("{}...", String::from_utf16_lossy(&units))
    } else {
        first_line.to_owned()
    };
    let title = status_code
        .and_then(grpc_status_name)
        .unwrap_or("Execution Error")
        .to_owned();
    let details = (utf16_len(trimmed) > utf16_len(&summary)).then(|| trimmed.to_owned());
    let summary = if summary.is_empty() {
        "An unexpected error occurred during execution.".to_owned()
    } else {
        summary
    };
    FriendlyError {
        title,
        summary,
        details,
    }
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

/// `[\w.-]`.
fn is_var_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')
}

/// JavaScript `\s` for one char.
fn is_js_space(c: char) -> bool {
    crate::js::is_space(c)
}

/// Every `{{ NAME }}` token: its byte range and name.
fn template_tokens(text: &str) -> Vec<(usize, usize, &str)> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if !(bytes[i] == b'{' && bytes[i + 1] == b'{') {
            i += 1;
            continue;
        }
        let rest = &text[i + 2..];
        let after_space = rest.trim_start_matches(is_js_space);
        let name_len = after_space
            .find(|c: char| !is_var_char(c))
            .unwrap_or(after_space.len());
        let name = &after_space[..name_len];
        let tail = after_space[name_len..].trim_start_matches(is_js_space);
        if !name.is_empty() && tail.starts_with("}}") {
            let end = text.len() - tail.len() + 2;
            out.push((i, end, name));
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

fn replace_tokens(text: &str, mut replace: impl FnMut(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (start, end, name) in template_tokens(text) {
        out.push_str(&text[last..start]);
        match replace(name) {
            Some(value) => out.push_str(&value),
            None => out.push_str(&text[start..end]),
        }
        last = end;
    }
    out.push_str(&text[last..]);
    out
}

/// Replaces `{{NAME}}` tokens from `variables` (exact name first, then case-insensitive, in
/// the map's order). Unknown names stay as they are.
#[must_use]
pub fn substitute_variables(text: &str, variables: Option<&Value>) -> String {
    let Some(Value::Object(vars)) = variables else {
        return text.to_owned();
    };
    if text.is_empty() || vars.is_empty() {
        return text.to_owned();
    }
    replace_tokens(text, |name| {
        if let Some(value) = vars.get(name) {
            return Some(value.to_display());
        }
        let lower = name.to_lowercase();
        vars.iter()
            .find(|(k, _)| k.to_lowercase() == lower)
            .map(|(_, v)| v.to_display())
    })
}

/// `String(value ?? '')`-style text of a value passed where a string is expected.
fn text_of(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(v) => v.to_display(),
    }
}

// ---------------------------------------------------------------------------
// Transport errors
// ---------------------------------------------------------------------------

const ADDRESS_LEADS: [&str; 5] = [
    "tcp connect error",
    "connect error",
    "failed to connect to",
    "target machine",
    "failed to connect",
];

fn is_word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// `\b` at byte `i`.
fn boundary(bytes: &[u8], i: usize) -> bool {
    let before = i > 0 && is_word(bytes[i - 1]);
    let after = i < bytes.len() && is_word(bytes[i]);
    before != after
}

/// Length of `IPv4:port` at `start`, trying 3-digit groups before shorter ones like the regex.
fn ipv4_port_len(bytes: &[u8], start: usize) -> Option<usize> {
    // `(?:\d{1,3}\.){3}\d{1,3}:\d+`, with backtracking over the 1–3 digit groups.
    fn group(bytes: &[u8], i: usize, groups_left: usize) -> Option<usize> {
        let digits = bytes[i..]
            .iter()
            .take(3)
            .take_while(|b| b.is_ascii_digit())
            .count();
        for take in (1..=digits).rev() {
            let j = i + take;
            if groups_left > 0 {
                if bytes.get(j) == Some(&b'.') {
                    if let Some(end) = group(bytes, j + 1, groups_left - 1) {
                        return Some(end);
                    }
                }
            } else if bytes.get(j) == Some(&b':') {
                let port = bytes[j + 1..]
                    .iter()
                    .take_while(|b| b.is_ascii_digit())
                    .count();
                if port > 0 {
                    return Some(j + 1 + port);
                }
            }
        }
        None
    }
    group(bytes, start, 3).map(|end| end - start)
}

/// An address alternative at `i`: `IPv4:port`, `localhost:port` or `[IPv6]:port`.
fn address_at(bytes: &[u8], i: usize) -> Option<usize> {
    if boundary(bytes, i) {
        if let Some(len) = ipv4_port_len(bytes, i) {
            return Some(len);
        }
        if bytes.len() >= i + 10 && bytes[i..i + 10].eq_ignore_ascii_case(b"localhost:") {
            let port = bytes[i + 10..]
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if port > 0 {
                return Some(10 + port);
            }
        }
    }
    if bytes.get(i) == Some(&b'[') {
        let inside = bytes[i + 1..]
            .iter()
            .take_while(|b| b.is_ascii_hexdigit() || **b == b':')
            .count();
        // The bracket run is greedy; a shorter run cannot be followed by `]`.
        let close = i + 1 + inside;
        if inside > 0 && bytes.get(close) == Some(&b']') && bytes.get(close + 1) == Some(&b':') {
            let port = bytes[close + 2..]
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if port > 0 {
                return Some(close + 2 + port - i);
            }
        }
    }
    None
}

/// The address in a socket error such as `tcp connect error: 10.0.0.5:50051`: after a
/// connect phrase (non-digits in between), else the first `IPv4:port` anywhere.
#[must_use]
pub fn address_from_error(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    for start in 0..bytes.len() {
        for lead in ADDRESS_LEADS {
            let end = start + lead.len();
            if end > bytes.len() || !bytes[start..end].eq_ignore_ascii_case(lead.as_bytes()) {
                continue;
            }
            // `\D*?`: the shortest run of non-digits before an address.
            let mut i = end;
            loop {
                if let Some(len) = address_at(bytes, i) {
                    return Some(raw[i..i + len].to_owned());
                }
                if i >= bytes.len() || bytes[i].is_ascii_digit() {
                    break;
                }
                i += 1;
            }
        }
    }
    (0..bytes.len()).find_map(|i| {
        (boundary(bytes, i))
            .then(|| ipv4_port_len(bytes, i))
            .flatten()
            .map(|len| raw[i..i + len].to_owned())
    })
}

// ---------------------------------------------------------------------------
// Copy trace
// ---------------------------------------------------------------------------

/// Digit separators of the UI locale, for `Number.prototype.toLocaleString`.
#[derive(Debug, Clone, Copy)]
pub struct Separators<'a> {
    pub group: &'a str,
    pub decimal: &'a str,
}

/// English separators.
pub const EN_SEPARATORS: Separators<'static> = Separators {
    group: ",",
    decimal: ".",
};

/// `n.toLocaleString()` for a byte count: groups of three, up to three fraction digits.
fn grouped(value: &Value, sep: Separators<'_>) -> String {
    let Value::Number(n) = value else {
        return value.to_display();
    };
    if n.is_nan() {
        return "NaN".to_owned();
    }
    if n.is_infinite() {
        return if *n < 0.0 {
            "-\u{221e}".to_owned()
        } else {
            "\u{221e}".to_owned()
        };
    }
    let fixed = to_fixed(n.abs(), 3);
    let (int, frac) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let frac = frac.trim_end_matches('0');
    let mut out = String::new();
    for (i, c) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            out.push_str(sep.group);
        }
        out.push(c);
    }
    if !frac.is_empty() {
        out.push_str(sep.decimal);
        out.push_str(frac);
    }
    if n.is_sign_negative() {
        format!("-{out}")
    } else {
        out
    }
}

/// `1.5 KB (1,536 bytes)` from base64 data or a declared size.
fn file_size(file: &Value, sep: Separators<'_>) -> String {
    if let Some(data) = file
        .get("data")
        .and_then(Value::as_str)
        .filter(|d| !d.is_empty())
    {
        let len = js_round(utf16_len(data) as f64 * 3.0 / 4.0);
        return format!(
            "{} ({} bytes)",
            format_size(len),
            grouped(&Value::Number(len), sep)
        );
    }
    let declared = |key| file.get(key).filter(|v| matches!(v, Value::Number(_)));
    if declared("filesize").is_some() || declared("size").is_some() {
        let size = match file.get("filesize") {
            Some(v) if !v.is_null() => v,
            _ => file.get("size").unwrap_or(&Value::Null),
        };
        let n = crate::js::number::value_to_number(size);
        return format!("{} ({} bytes)", format_size(n), grouped(size, sep));
    }
    "0 B (0 bytes)".to_owned()
}

fn type_suffix(file: &Value) -> String {
    file.get("content_type")
        .filter(|t| t.is_truthy())
        .map(|t| format!(", type={}", t.to_display()))
        .unwrap_or_default()
}

fn indent(text: &str) -> String {
    text.split('\n')
        .map(|l| format!("  {l}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// A request body for the trace: multipart and binary files show their name and size only.
#[must_use]
pub fn trace_body(body: Option<&Value>, body_type: Option<&str>, sep: Separators<'_>) -> String {
    let body = body.filter(|b| b.is_truthy());
    let Some(body) = body.filter(|_| body_type != Some("none")) else {
        return "  (empty)".to_owned();
    };
    let parsed = || match body {
        Value::String(text) => crate::js::json::parse(text).ok(),
        other => Some(other.clone()),
    };
    match body_type {
        Some("multipart") => {
            let fields = match body {
                Value::String(text) => crate::js::json::parse(text).unwrap_or(Value::Null),
                Value::Array(_) => body.clone(),
                _ => Value::Null,
            };
            let Some(fields) = fields.as_array().filter(|f| !f.is_empty()) else {
                return "  (empty multipart)".to_owned();
            };
            fields
                .iter()
                .map(|f| {
                    let name = f
                        .get("name")
                        .and_then(Value::as_str)
                        .map(trim)
                        .filter(|n| !n.is_empty())
                        .unwrap_or("(unnamed)");
                    if let Some(filename) = f.get("filename").filter(|n| n.is_truthy()) {
                        return format!(
                            "  - {name}: filename=\"{}\", filesize={}{}",
                            filename.to_display(),
                            file_size(f, sep),
                            type_suffix(f)
                        );
                    }
                    let value = match f.get("value") {
                        None | Some(Value::Null) => Value::String(String::new()),
                        Some(v) => v.clone(),
                    };
                    format!("  - {name}: {}", stringify(&value))
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Some("binary") => match parsed() {
            Some(file)
                if file.is_object_like() && file.get("filename").is_some_and(Value::is_truthy) =>
            {
                format!(
                    "  filename=\"{}\", filesize={}{}",
                    file.get("filename")
                        .map(Value::to_display)
                        .unwrap_or_default(),
                    file_size(&file, sep),
                    type_suffix(&file)
                )
            }
            _ => "  (binary data)".to_owned(),
        },
        Some("json") => match parsed() {
            Some(value) => indent(&stringify_pretty(&value, "  ")),
            None => indent(&body.to_display()),
        },
        _ => indent(&body.to_display()),
    }
}

/// `a || b` over optional values.
fn or<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    if a.is_some_and(Value::is_truthy) {
        a
    } else {
        b
    }
}

/// `a ?? b` over optional values.
fn coalesce<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    match a {
        Some(v) if !v.is_null() => Some(v),
        _ => b,
    }
}

fn path<'a>(value: Option<&'a Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().try_fold(value?, |v, k| v.get(k))
}

/// `  key: value` rows from an object, or `  (none)`.
fn key_value_rows(lines: &mut Vec<String>, map: Option<&Value>, variables: Option<&Value>) {
    let rows: Vec<String> = map
        .map(Value::entries)
        .unwrap_or_default()
        .into_iter()
        .filter(|(k, _)| !trim(k).is_empty())
        .map(|(k, v)| {
            format!(
                "  {}: {}",
                substitute_variables(&k, variables),
                substitute_variables(&text_of(Some(v)), variables)
            )
        })
        .collect();
    if rows.is_empty() {
        lines.push("  (none)".to_owned());
    } else {
        lines.extend(rows);
    }
}

/// What the copied trace is built from.
pub struct TraceInput<'a> {
    pub protocol: &'a str,
    /// The endpoint's effective config (the unsaved draft when there is one).
    pub config: &'a Value,
    pub response: Option<&'a Value>,
    pub executed: Option<&'a Value>,
    pub variables: Option<&'a Value>,
    /// `new Date().toISOString()` for traces without an execution time.
    pub now: &'a str,
    /// The UI locale's digit separators.
    pub separators: Separators<'a>,
}

/// The plain-text trace of a request and its outcome: endpoint, method, time, status,
/// body (files as name and size), params, headers or metadata, and error details.
#[must_use]
pub fn copy_trace(input: &TraceInput<'_>) -> String {
    let TraceInput {
        config,
        response,
        executed,
        variables,
        ..
    } = *input;
    let config = Some(config);
    let mut lines: Vec<String> = Vec::new();
    let error = path(response, &["error"]).filter(|e| e.is_truthy());
    let fallback_address = || address_from_error(&error.map(Value::to_display).unwrap_or_default());
    let time = or(path(executed, &["timestamp"]), None)
        .map_or_else(|| input.now.to_owned(), Value::to_display);

    if input.protocol == "http" {
        let http = path(executed, &["http"]);
        let raw_url = or(path(http, &["url"]), path(config, &["url"]))
            .filter(|v| v.is_truthy())
            .map_or_else(|| "https://httpbin.org/get".to_owned(), Value::to_display);
        let mut url = substitute_variables(&raw_url, variables);
        if url.contains("{{") {
            if let Some(address) = fallback_address() {
                url = replace_tokens(&url, |_| Some(address.clone()));
            }
        }
        if !url.contains("{{") {
            url = normalize_substituted_http_url(&url);
        }
        lines.push(format!("Endpoint: {url}"));
        let method = or(path(http, &["method"]), path(config, &["method"]))
            .filter(|v| v.is_truthy())
            .map_or_else(|| "GET".to_owned(), Value::to_display);
        lines.push(format!("HTTP Method: {}", method.to_uppercase()));
        lines.push(format!("Time: {time}"));

        let code = coalesce(path(response, &["status_code"]), None)
            .cloned()
            .unwrap_or(Value::Number(0.0));
        let status_text = path(response, &["status_text"])
            .filter(|t| t.is_truthy())
            .map(Value::to_display)
            .unwrap_or_else(|| {
                if is_zero(&code) {
                    "Execution Failed".to_owned()
                } else {
                    String::new()
                }
            });
        lines.push(format!(
            "Status: {}",
            status_badge("http", &code, Some(&status_text)).label
        ));

        lines.push("Request Body:".to_owned());
        let body = coalesce(path(http, &["body"]), path(config, &["body"]));
        let body_type = coalesce(path(http, &["bodyType"]), path(config, &["body_type"]));
        lines.push(trace_body(
            body,
            body_type.and_then(Value::as_str),
            input.separators,
        ));
        if let Some(before) = path(http, &["bodyBeforeScripts"]) {
            lines.push(String::new());
            lines.push("Request Body (before scripts):".to_owned());
            let before_type = coalesce(path(http, &["bodyTypeBeforeScripts"]), body_type);
            lines.push(trace_body(
                Some(before),
                before_type.and_then(Value::as_str),
                input.separators,
            ));
        }

        lines.push("Request Param:".to_owned());
        let params = or(
            path(http, &["queryParams"]),
            path(config, &["query_params"]),
        );
        let rows: Vec<String> = params
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .filter_map(|pair| {
                let key = pair.member("0").filter(|k| k.is_truthy())?.to_display();
                if trim(&key).is_empty() {
                    return None;
                }
                let value = text_of(pair.member("1"));
                Some(format!(
                    "  {}: {}",
                    substitute_variables(&key, variables),
                    substitute_variables(&value, variables)
                ))
            })
            .collect();
        if rows.is_empty() {
            lines.push("  (none)".to_owned());
        } else {
            lines.extend(rows);
        }

        lines.push("Request Header:".to_owned());
        key_value_rows(
            &mut lines,
            or(path(http, &["headers"]), path(config, &["headers"])),
            variables,
        );
    } else {
        let grpc = path(executed, &["grpc"]);
        let raw_server = or(
            path(grpc, &["serverAddress"]),
            path(config, &["server_address"]),
        )
        .filter(|v| v.is_truthy())
        .map(Value::to_display)
        .unwrap_or_default();
        let mut server = substitute_variables(&raw_server, variables);
        if server.contains("{{") {
            if let Some(address) = fallback_address() {
                server = address;
            }
        }
        lines.push(format!("Endpoint: {server}"));
        lines.push("Protocol: gRPC".to_owned());
        let service =
            or(path(grpc, &["service"]), path(config, &["service"])).filter(|v| v.is_truthy());
        let method =
            or(path(grpc, &["method"]), path(config, &["method"])).filter(|v| v.is_truthy());
        if let Some(service) = service {
            lines.push(format!("RPC Service: {}", service.to_display()));
        }
        if let Some(method) = method {
            lines.push(format!("RPC Method: {}", method.to_display()));
        }
        lines.push(format!("Time: {time}"));

        let code = coalesce(path(response, &["status_code"]), None)
            .cloned()
            .unwrap_or(Value::Number(14.0));
        let status_text = path(response, &["status_message"])
            .filter(|t| t.is_truthy())
            .map(Value::to_display)
            .unwrap_or_else(|| {
                if is_zero(&code) {
                    "OK"
                } else {
                    "Execution Failed"
                }
                .to_owned()
            });
        lines.push(format!(
            "Status: {}",
            status_badge("grpc", &code, Some(&status_text)).label
        ));

        lines.push("Request Body:".to_owned());
        match coalesce(path(grpc, &["payload"]), path(config, &["payload"])) {
            Some(Value::String(text)) => lines.push(indent(text)),
            Some(payload) if !payload.is_null() => {
                lines.push(indent(&stringify_pretty(payload, "  ")))
            }
            _ => lines.push("  (empty)".to_owned()),
        }

        lines.push("Request Header:".to_owned());
        key_value_rows(
            &mut lines,
            or(path(grpc, &["metadata"]), path(config, &["metadata"])),
            variables,
        );
    }

    if let Some(error) = error {
        let text = error.to_display();
        let friendly = friendly_error(&text, path(response, &["status_code"]));
        lines.push(format!("Error: {} - {}", friendly.title, friendly.summary));
        lines.push("Details:".to_owned());
        lines.push(friendly.details.filter(|d| !d.is_empty()).unwrap_or(text));
    }
    lines.join("\n")
}

/// Executed-request fields for the body before Pre-request scripts ran; empty when the
/// scripts left the body and body type unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyBeforeScripts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_before_scripts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_type_before_scripts: Option<String>,
}

#[must_use]
pub fn body_before_scripts(
    before_body: Option<&str>,
    before_type: Option<&str>,
    sent_body: Option<&str>,
    sent_type: Option<&str>,
) -> BodyBeforeScripts {
    if before_body.unwrap_or_default() == sent_body.unwrap_or_default() && before_type == sent_type
    {
        return BodyBeforeScripts::default();
    }
    BodyBeforeScripts {
        body_before_scripts: Some(before_body.unwrap_or_default().to_owned()),
        body_type_before_scripts: before_type.map(str::to_owned),
    }
}
