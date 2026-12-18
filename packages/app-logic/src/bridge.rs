//! The string-in, JSON-out surface the WebAssembly exports wrap.
//!
//! Every call returns `{"ok":true,"value":...}` or `{"ok":false,"error":"..."}`, so the
//! TypeScript side can rethrow errors as `Error`s without wasm-bindgen error types. Inputs
//! that are records arrive as JSON text. These functions are native Rust and tested here;
//! [`crate::wasm`] only forwards to them.

use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::curl;

fn ok<T: Serialize>(value: &T) -> String {
    match serde_json::to_string(value) {
        Ok(json) => format!(r#"{{"ok":true,"value":{json}}}"#),
        Err(e) => err(&format!("Could not serialize the result: {e}")),
    }
}

fn err(message: &str) -> String {
    serde_json::json!({ "ok": false, "error": message }).to_string()
}

fn respond<T: Serialize>(result: Result<T, String>) -> String {
    match result {
        Ok(value) => ok(&value),
        Err(e) => err(&e),
    }
}

fn input<T: DeserializeOwned>(json: &str, what: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|e| format!("Invalid {what}: {e}"))
}

#[must_use]
pub fn curl_looks_like_command(text: &str) -> bool {
    curl::looks_like_curl_command(text)
}

#[must_use]
pub fn curl_tokenize(text: &str) -> String {
    respond(curl::tokenize_shell_command(text))
}

#[must_use]
pub fn curl_parse(text: &str) -> String {
    respond(curl::parse_curl_command(text))
}

#[must_use]
pub fn curl_encode_data_urlencode(arg: &str) -> String {
    curl::encode_curl_data_urlencode(arg)
}

#[must_use]
pub fn curl_shell_quote(value: &str) -> String {
    curl::shell_quote(value)
}

/// `query_params_json`: `[[name, value], ...]`.
#[must_use]
pub fn curl_url(url: &str, query_params_json: &str) -> String {
    respond(
        input::<Vec<(String, String)>>(query_params_json, "query params")
            .map(|params| curl::curl_url(url, &params)),
    )
}

/// `sources_json`: `[[[name, value], ...], ...]`, earliest first.
#[must_use]
pub fn curl_merge_headers(sources_json: &str) -> String {
    respond(
        input::<Vec<Vec<(String, String)>>>(sources_json, "header sources").map(|sources| {
            let slices: Vec<&[(String, String)]> = sources.iter().map(Vec::as_slice).collect();
            curl::merge_headers(&slices)
        }),
    )
}

/// `request_json`: a [`curl::CurlExportRequest`]; `extra_headers_json`: `[[name, value], ...]`.
#[must_use]
pub fn curl_build_command(request_json: &str, extra_headers_json: &str) -> String {
    respond((|| {
        let request: curl::CurlExportRequest = input(request_json, "request")?;
        let extra: Vec<(String, String)> = input(extra_headers_json, "extra headers")?;
        curl::build_curl_command(&request, &extra)
    })())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn wraps_values_and_errors() {
        assert_eq!(
            parsed(&curl_tokenize("curl 'a b'")),
            serde_json::json!({"ok": true, "value": ["curl", "a b"]})
        );
        assert_eq!(
            parsed(&curl_tokenize("curl 'a")),
            serde_json::json!({"ok": false, "error": "Unterminated single quote"})
        );
        assert_eq!(
            parsed(&curl_parse("curl https://x"))["value"]["method"],
            "GET"
        );
        assert!(curl_looks_like_command("curl x"));
    }

    #[test]
    fn decodes_record_inputs() {
        assert_eq!(
            parsed(&curl_url("https://x?a=1", r#"[["q","a b"]]"#))["value"],
            "https://x?q=a%20b"
        );
        assert_eq!(
            parsed(&curl_merge_headers(
                r#"[[["A","1"],["b","2"]],[["a","3"]]]"#
            ))["value"],
            serde_json::json!([["a", "3"], ["b", "2"]])
        );
        let cmd = parsed(&curl_build_command(
            r#"{"method":"post","url":"https://x","headers":[],"query_params":[],"body":"a=1","body_type":"form"}"#,
            "[]",
        ));
        assert_eq!(cmd["value"], "curl -X POST 'https://x' \\\n  -H 'Content-Type: application/x-www-form-urlencoded' \\\n  --data-raw 'a=1'");
        assert_eq!(parsed(&curl_build_command("{", "[]"))["ok"], false);
    }
}
