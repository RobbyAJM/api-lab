//! Pure pieces of the `api-lab-mcp` stdio sidecar.
//!
//! The release desktop exe is a GUI-subsystem app on Windows, so it has no usable stdio.
//! Stdio-only MCP clients launch this small binary instead. It reads the discovery file the
//! running app writes (`mcp.json` in the app config dir), then forwards each newline-delimited
//! JSON-RPC message from stdin to the app's Streamable HTTP endpoint and writes the answers
//! to stdout.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};

/// Tauri `identifier` of the desktop app (`apps/desktop/src-tauri/tauri.conf.json`).
pub const APP_IDENTIFIER: &str = "com.apilab.desktop";
pub const DISCOVERY_FILE: &str = "mcp.json";
/// Overrides the config dir (tests, portable installs).
pub const CONFIG_DIR_ENV: &str = "API_LAB_CONFIG_DIR";

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Discovery {
    pub url: String,
    pub port: u16,
    pub pid: u32,
    pub token_file: String,
}

#[derive(Debug, thiserror::Error)]
pub enum BridgeError {
    #[error("API Lab is not running, or MCP is turned off in Settings > MCP")]
    NotRunning,
    #[error("could not read the API Lab MCP token: {0}")]
    Token(String),
    #[error("API Lab MCP request failed: {0}")]
    Http(String),
}

/// Same directory Tauri's `app_config_dir()` resolves to on each platform.
#[must_use]
pub fn config_dir(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(dir) = env(CONFIG_DIR_ENV).filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    let base = if cfg!(windows) {
        env("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        env("HOME").map(|h| Path::new(&h).join("Library").join("Application Support"))
    } else {
        env("XDG_CONFIG_HOME")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| env("HOME").map(|h| Path::new(&h).join(".config")))
    };
    base.map(|b| b.join(APP_IDENTIFIER))
}

pub fn read_discovery(dir: &Path) -> Result<Discovery, BridgeError> {
    let text = std::fs::read_to_string(dir.join(DISCOVERY_FILE)).map_err(|_| BridgeError::NotRunning)?;
    serde_json::from_str(&text).map_err(|_| BridgeError::NotRunning)
}

pub fn read_token(discovery: &Discovery) -> Result<String, BridgeError> {
    std::fs::read_to_string(&discovery.token_file)
        .map(|t| t.trim().to_owned())
        .map_err(|e| BridgeError::Token(e.to_string()))
}

/// The `id` of a JSON-RPC request, or `None` for notifications and responses.
#[must_use]
pub fn request_id(message: &Value) -> Option<Value> {
    if message.get("method").is_some() {
        message.get("id").cloned()
    } else {
        None
    }
}

/// A JSON-RPC error answer for a request we could not forward.
#[must_use]
pub fn error_response(id: Value, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32603, "message": message }
    })
}

/// Splits an HTTP response body into the JSON-RPC messages to print.
/// Handles plain JSON (one message or a batch) and `text/event-stream` bodies.
#[must_use]
pub fn messages_from_body(content_type: &str, body: &str) -> Vec<Value> {
    if content_type.starts_with("text/event-stream") {
        return parse_sse_data(body)
            .iter()
            .filter_map(|data| serde_json::from_str::<Value>(data).ok())
            .collect();
    }
    match serde_json::from_str::<Value>(body) {
        Ok(Value::Array(items)) => items,
        Ok(value) => vec![value],
        Err(_) => Vec::new(),
    }
}

/// The `data` payload of every SSE event (multi-line data joined with `\n`).
#[must_use]
pub fn parse_sse_data(body: &str) -> Vec<String> {
    let mut events = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in body.lines() {
        if line.is_empty() {
            if !current.is_empty() {
                events.push(current.join("\n"));
                current.clear();
            }
        } else if let Some(data) = line.strip_prefix("data:") {
            current.push(data.strip_prefix(' ').unwrap_or(data));
        }
    }
    if !current.is_empty() {
        events.push(current.join("\n"));
    }
    events.retain(|e| !e.trim().is_empty());
    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_dir_prefers_override() {
        let env = |k: &str| (k == CONFIG_DIR_ENV).then(|| "/tmp/x".to_owned());
        assert_eq!(config_dir(&env), Some(PathBuf::from("/tmp/x")));
    }

    #[test]
    fn config_dir_uses_platform_base() {
        let env = |k: &str| match k {
            "APPDATA" => Some("C:\\Users\\u\\AppData\\Roaming".to_owned()),
            "HOME" => Some("/home/u".to_owned()),
            _ => None,
        };
        let dir = config_dir(&env).unwrap();
        assert!(dir.ends_with(APP_IDENTIFIER));
    }

    #[test]
    fn request_ids() {
        assert_eq!(request_id(&json!({"id": 3, "method": "ping"})), Some(json!(3)));
        assert_eq!(request_id(&json!({"method": "notifications/initialized"})), None);
        assert_eq!(request_id(&json!({"id": 3, "result": {}})), None);
    }

    #[test]
    fn sse_bodies_are_split_into_messages() {
        let body = "id: 1\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n: keepalive\n\ndata: {\"jsonrpc\":\"2.0\",\n data: \"method\":\"x\"}\n\n";
        let messages = messages_from_body("text/event-stream", body);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["id"], 1);
        assert_eq!(parse_sse_data("data: a\ndata: b\n\n"), vec!["a\nb"]);
    }

    #[test]
    fn json_bodies_and_batches() {
        assert_eq!(messages_from_body("application/json", r#"{"id":1}"#), vec![json!({"id":1})]);
        assert_eq!(messages_from_body("application/json", r#"[{"id":1},{"id":2}]"#).len(), 2);
        assert!(messages_from_body("application/json", "").is_empty());
    }

    #[test]
    fn error_response_shape() {
        let e = error_response(json!(9), "down");
        assert_eq!(e["id"], 9);
        assert_eq!(e["error"]["message"], "down");
    }

    #[test]
    fn missing_discovery_means_not_running() {
        let dir = std::env::temp_dir().join("api-lab-mcp-bridge-none");
        assert!(matches!(read_discovery(&dir), Err(BridgeError::NotRunning)));
    }
}
