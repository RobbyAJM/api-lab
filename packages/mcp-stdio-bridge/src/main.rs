//! `api-lab-mcp`: stdio ⇄ Streamable HTTP proxy to the running API Lab desktop app.
//! Stdout carries only JSON-RPC; diagnostics go to stderr.

use std::sync::{Arc, Mutex};

use mcp_stdio_bridge::{
    config_dir, error_response, messages_from_body, read_discovery, read_token, request_id,
    BridgeError,
};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

type Session = Arc<Mutex<Option<String>>>;

#[tokio::main]
async fn main() {
    let client = reqwest::Client::new();
    let session: Session = Arc::new(Mutex::new(None));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();

    // One writer keeps stdout lines whole when answers arrive concurrently.
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(message) = out_rx.recv().await {
            let mut line = message.to_string();
            line.push('\n');
            if stdout.write_all(line.as_bytes()).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut in_flight = Vec::new();
    while let Ok(Some(line)) = lines.next_line().await {
        let line = line.trim().to_owned();
        if line.is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("api-lab-mcp: ignoring invalid JSON from client: {e}");
                continue;
            }
        };
        // `initialize` must finish first so later messages carry the session id.
        let is_initialize = message.get("method").and_then(Value::as_str) == Some("initialize");
        let task = tokio::spawn(forward(client.clone(), Arc::clone(&session), message, out_tx.clone()));
        if is_initialize {
            let _ = task.await;
        } else {
            in_flight.push(task);
        }
    }
    for task in in_flight {
        let _ = task.await;
    }
    drop(out_tx);
    let _ = writer.await;
}

async fn forward(client: reqwest::Client, session: Session, message: Value, out: mpsc::UnboundedSender<Value>) {
    let id = request_id(&message);
    match post(&client, &session, &message).await {
        Ok(replies) => {
            for reply in replies {
                let _ = out.send(reply);
            }
        }
        Err(error) => {
            eprintln!("api-lab-mcp: {error}");
            if let Some(id) = id {
                let _ = out.send(error_response(id, &error.to_string()));
            }
        }
    }
}

async fn post(client: &reqwest::Client, session: &Session, message: &Value) -> Result<Vec<Value>, BridgeError> {
    // Re-read discovery every time: the app may have started, restarted or changed port.
    let dir = config_dir(&|k| std::env::var(k).ok()).ok_or(BridgeError::NotRunning)?;
    let discovery = read_discovery(&dir)?;
    let token = read_token(&discovery)?;

    let mut request = client
        .post(&discovery.url)
        .bearer_auth(token)
        .header("Accept", "application/json, text/event-stream")
        .json(message);
    let session_id = session.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(id) = session_id {
        request = request.header("Mcp-Session-Id", id);
    }

    let response = request.send().await.map_err(|e| {
        if e.is_connect() {
            BridgeError::NotRunning
        } else {
            BridgeError::Http(e.to_string())
        }
    })?;
    if let Some(id) = response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
        *session.lock().unwrap_or_else(|e| e.into_inner()) = Some(id.to_owned());
    }
    let status = response.status();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let body = response.text().await.map_err(|e| BridgeError::Http(e.to_string()))?;
    if status == reqwest::StatusCode::ACCEPTED {
        return Ok(Vec::new());
    }
    if !status.is_success() {
        return Err(BridgeError::Http(format!("{status}: {}", body.trim())));
    }
    Ok(messages_from_body(&content_type, &body))
}
