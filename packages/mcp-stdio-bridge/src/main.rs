//! `api-lab-mcp`: stdio ⇄ Streamable HTTP proxy to the running API Lab desktop app.
//! Stdout carries only JSON-RPC; diagnostics go to stderr.
//!
//! - Answers to POSTs and the server's own messages (list-change notifications, on the
//!   session's GET stream) all go to stdout through one writer.
//! - When the app restarts, the server forgets the session (404). The sidecar replays the
//!   client's `initialize` once to get a new session, reopens the GET stream, and retries.
//! - The token is sent only while the app process named in the discovery file runs.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use mcp_stdio_bridge::{
    config_dir, error_response, messages_from_body, process_alive, read_discovery, read_token, request_id,
    BridgeError, Discovery, SseStream,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

struct Proxy {
    client: reqwest::Client,
    /// The server's session id, once `initialize` answered.
    session: Mutex<Option<String>>,
    /// The client's `initialize`, replayed when the app restarted.
    initialize: Mutex<Option<Value>>,
    /// One recovery at a time, so concurrent calls cannot bring back an old session.
    recovery: tokio::sync::Mutex<()>,
    out: mpsc::UnboundedSender<Value>,
}

#[tokio::main]
async fn main() {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let proxy = Arc::new(Proxy {
        client: reqwest::Client::new(),
        session: Mutex::new(None),
        initialize: Mutex::new(None),
        recovery: tokio::sync::Mutex::new(()),
        out: out_tx,
    });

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
        let is_initialize = method(&message) == Some("initialize");
        let task = tokio::spawn(Arc::clone(&proxy).forward(message));
        if is_initialize {
            let _ = task.await;
        } else {
            in_flight.push(task);
        }
    }
    for task in in_flight {
        let _ = task.await;
    }
    drop(proxy);
    let _ = writer.await;
}

fn method(message: &Value) -> Option<&str> {
    message.get("method").and_then(Value::as_str)
}

impl Proxy {
    fn session(&self) -> Option<String> {
        self.session.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn set_session(&self, id: Option<String>) {
        *self.session.lock().unwrap_or_else(|e| e.into_inner()) = id;
    }

    async fn forward(self: Arc<Self>, message: Value) {
        let id = request_id(&message);
        if method(&message) == Some("initialize") {
            *self.initialize.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.clone());
        }
        let result = match self.post(&message).await {
            Err(BridgeError::SessionExpired(stale)) => match Arc::clone(&self).recover(&stale).await {
                Ok(()) => self.post(&message).await,
                Err(e) => Err(e),
            },
            other => other,
        };
        match result {
            Ok(replies) => {
                if method(&message) == Some("notifications/initialized") {
                    Arc::clone(&self).listen();
                }
                for reply in replies {
                    let _ = self.out.send(reply);
                }
            }
            Err(error) => {
                eprintln!("api-lab-mcp: {error}");
                if let Some(id) = id {
                    let _ = self.out.send(error_response(id, &error.to_string()));
                }
            }
        }
    }

    /// Starts a new session after the app restarted: replays `initialize` (its answer is the
    /// client's old one, so it is not printed), confirms it, and reopens the GET stream.
    async fn recover(self: Arc<Self>, stale: &str) -> Result<(), BridgeError> {
        let _one_at_a_time = self.recovery.lock().await;
        if self.session().as_deref() != Some(stale) {
            return Ok(()); // Another call already recovered.
        }
        self.set_session(None);
        let initialize = self
            .initialize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| BridgeError::Http("the session ended before it was initialized".to_owned()))?;
        let mut replay = initialize;
        replay["id"] = json!("api-lab-mcp-reinitialize");
        self.post(&replay).await?;
        self.post(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await?;
        eprintln!("api-lab-mcp: API Lab restarted; reconnected with a new session");
        Arc::clone(&self).listen();
        Ok(())
    }

    /// Where to send, after checking that the app that wrote the discovery file still runs.
    fn target(&self) -> Result<(Discovery, String), BridgeError> {
        // Re-read discovery every time: the app may have started, restarted or changed port.
        let dir = config_dir(&|k| std::env::var(k).ok()).ok_or(BridgeError::NotRunning)?;
        let discovery = read_discovery(&dir)?;
        if !process_alive(discovery.pid) {
            return Err(BridgeError::NotRunning);
        }
        let token = read_token(&discovery)?;
        Ok((discovery, token))
    }

    async fn post(&self, message: &Value) -> Result<Vec<Value>, BridgeError> {
        let (discovery, token) = self.target()?;
        let mut request = self
            .client
            .post(&discovery.url)
            .bearer_auth(token)
            .header("Accept", "application/json, text/event-stream")
            .json(message);
        let session_id = self.session();
        if let Some(id) = &session_id {
            request = request.header("Mcp-Session-Id", id);
        }

        let response = request.send().await.map_err(|e| {
            if e.is_connect() {
                BridgeError::NotRunning
            } else {
                BridgeError::Http(e.to_string())
            }
        })?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            if let Some(stale) = session_id {
                return Err(BridgeError::SessionExpired(stale));
            }
        }
        if let Some(id) = response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            self.set_session(Some(id.to_owned()));
        }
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

    /// Keeps the session's GET stream open and prints what the server sends on it
    /// (`notifications/tools/list_changed`, `notifications/resources/list_changed`). Ends when
    /// the session changes; a new session starts its own listener.
    fn listen(self: Arc<Self>) {
        let Some(session) = self.session() else { return };
        tokio::spawn(async move {
            loop {
                if self.session().as_deref() != Some(session.as_str()) {
                    return;
                }
                match self.target() {
                    Ok((discovery, token)) => {
                        let response = self
                            .client
                            .get(&discovery.url)
                            .bearer_auth(token)
                            .header("Accept", "text/event-stream")
                            .header("Mcp-Session-Id", &session)
                            .send()
                            .await;
                        match response {
                            Ok(mut response) if response.status().is_success() => {
                                let mut sse = SseStream::default();
                                while let Ok(Some(chunk)) = response.chunk().await {
                                    for message in sse.push(&chunk) {
                                        let _ = self.out.send(message);
                                    }
                                }
                            }
                            // Session gone (the next call recovers) or no GET support.
                            Ok(response)
                                if matches!(
                                    response.status(),
                                    reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED
                                ) =>
                            {
                                return;
                            }
                            _ => {}
                        }
                    }
                    Err(BridgeError::NotRunning) => {}
                    Err(e) => eprintln!("api-lab-mcp: notification stream: {e}"),
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }
}
