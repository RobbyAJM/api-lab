//! The response viewer: sizes, times, status badges, friendly errors, `{{VAR}}`
//! substitution and the copied trace.

use serde::Deserialize;

use super::{input, ok, respond};
use crate::js::json::Value;
use crate::response::{self, Separators, TraceInput};

/// The UI locale's digit separators, as `Intl.NumberFormat` reports them.
#[derive(Deserialize)]
struct SeparatorsInput {
    group: String,
    decimal: String,
}

impl SeparatorsInput {
    fn view(&self) -> Separators<'_> {
        Separators {
            group: &self.group,
            decimal: &self.decimal,
        }
    }
}

#[must_use]
pub fn response_format_size(bytes: f64) -> String {
    response::format_size(bytes)
}

#[must_use]
pub fn response_format_elapsed(ms: f64) -> String {
    response::format_elapsed(ms)
}

#[must_use]
pub fn response_status_colors(code: f64) -> String {
    ok(&response::http_status_colors(code))
}

/// `status_text`: empty for none.
#[must_use]
pub fn response_status_badge(protocol: &str, code: f64, status_text: &str) -> String {
    ok(&response::status_badge(
        protocol,
        &Value::Number(code),
        Some(status_text),
    ))
}

/// `raw_message`: empty for none.
#[must_use]
pub fn response_grpc_status_label(code: f64, raw_message: &str) -> String {
    response::grpc_status_label(&Value::Number(code), Some(raw_message))
}

#[must_use]
pub fn response_friendly_error(error: &str, status_code: Option<f64>) -> String {
    let code = status_code.map(Value::Number);
    ok(&response::friendly_error(error, code.as_ref()))
}

/// `variables_json`: an object of name → value, or `null`.
#[must_use]
pub fn response_substitute_variables(text: &str, variables_json: &str) -> String {
    respond(
        input::<Value>(variables_json, "variables")
            .map(|vars| response::substitute_variables(text, Some(&vars))),
    )
}

#[must_use]
pub fn response_address_from_error(raw: &str) -> String {
    ok(&response::address_from_error(raw))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceBodyInput {
    #[serde(default)]
    body: Option<Value>,
    #[serde(default)]
    body_type: Option<Value>,
    separators: SeparatorsInput,
}

/// `{ body, bodyType, separators }`.
#[must_use]
pub fn response_trace_body(input_json: &str) -> String {
    respond(input::<TraceBodyInput>(input_json, "trace body").map(|i| {
        response::trace_body(
            i.body.as_ref(),
            i.body_type.as_ref().and_then(Value::as_str),
            i.separators.view(),
        )
    }))
}

#[derive(Deserialize)]
struct CopyTraceInput {
    protocol: String,
    config: Value,
    #[serde(default)]
    response: Option<Value>,
    #[serde(default)]
    executed: Option<Value>,
    #[serde(default)]
    variables: Option<Value>,
    now: String,
    separators: SeparatorsInput,
}

/// `{ protocol, config, response?, executed?, variables?, now, separators }`.
#[must_use]
pub fn response_copy_trace(input_json: &str) -> String {
    respond(input::<CopyTraceInput>(input_json, "trace").map(|i| {
        response::copy_trace(&TraceInput {
            protocol: &i.protocol,
            config: &i.config,
            response: i.response.as_ref(),
            executed: i.executed.as_ref(),
            variables: i.variables.as_ref(),
            now: &i.now,
            separators: i.separators.view(),
        })
    }))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct BodyState {
    body: Option<String>,
    body_type: Option<String>,
}

#[derive(Deserialize)]
struct BeforeScriptsInput {
    before: BodyState,
    sent: BodyState,
}

/// `{ before: { body?, body_type? }, sent: { body?, body_type? } }`.
#[must_use]
pub fn response_body_before_scripts(input_json: &str) -> String {
    respond(
        input::<BeforeScriptsInput>(input_json, "request bodies").map(|i| {
            response::body_before_scripts(
                i.before.body.as_deref(),
                i.before.body_type.as_deref(),
                i.sent.body.as_deref(),
                i.sent.body_type.as_deref(),
            )
        }),
    )
}

/// Empty strings for a missing header or URL.
#[must_use]
pub fn response_file_name(content_disposition: &str, content_type: &str, url: &str) -> String {
    response::response_file_name(content_disposition, content_type, url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap_or_default()
    }

    #[test]
    fn decodes_inputs_and_wraps_results() {
        assert_eq!(response_format_size(2048.0), "2.0 KB");
        assert_eq!(
            parsed(&response_status_badge("grpc", 14.0, ""))["value"]["label"],
            "14 UNAVAILABLE"
        );
        assert_eq!(response_grpc_status_label(42.0, ""), "CODE_42");
        assert_eq!(
            response_file_name("", "image/png", "http://h/a"),
            "a.png"
        );
        let friendly = parsed(&response_friendly_error("boom", None));
        assert_eq!(
            friendly["value"],
            serde_json::json!({"title": "Execution Error", "summary": "boom"})
        );
        assert_eq!(
            parsed(&response_substitute_variables("{{a}}", r#"{"A":"1"}"#))["value"],
            "1"
        );
        assert_eq!(
            parsed(&response_substitute_variables("{{a}}", "null"))["value"],
            "{{a}}"
        );
        assert_eq!(
            parsed(&response_substitute_variables("x", "{"))["ok"],
            false
        );
        assert_eq!(
            parsed(&response_address_from_error("no address"))["value"],
            serde_json::Value::Null
        );
        let body = r#"{"body":"{\"filename\":\"a\",\"filesize\":1234567}","bodyType":"binary","separators":{"group":".","decimal":","}}"#;
        assert_eq!(
            parsed(&response_trace_body(body))["value"],
            "  filename=\"a\", filesize=1.18 MB (1.234.567 bytes)"
        );
        let trace = r#"{"protocol":"grpc","config":{"server_address":"h:1"},"now":"T","separators":{"group":",","decimal":"."}}"#;
        assert_eq!(
            parsed(&response_copy_trace(trace))["value"],
            "Endpoint: h:1\nProtocol: gRPC\nTime: T\nStatus: 14 UNAVAILABLE\nRequest Body:\n  (empty)\nRequest Header:\n  (none)"
        );
        assert_eq!(
            parsed(&response_copy_trace(r#"{"protocol":"http"}"#))["ok"],
            false
        );
        let before = r#"{"before":{"body":"a","body_type":"json"},"sent":{"body":"b"}}"#;
        assert_eq!(
            parsed(&response_body_before_scripts(before))["value"],
            serde_json::json!({"bodyBeforeScripts": "a", "bodyTypeBeforeScripts": "json"})
        );
        assert_eq!(
            parsed(&response_body_before_scripts(r#"{"before":{},"sent":{}}"#))["value"],
            serde_json::json!({})
        );
    }
}
