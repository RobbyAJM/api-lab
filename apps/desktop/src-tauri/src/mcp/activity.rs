//! In-memory record of recent MCP tool calls, shown in Settings → MCP → Activity.
//! Every call is also written to the desktop log (target `mcp`), which persists.

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;

/// Calls kept in memory; older ones drop off.
pub const MAX_ENTRIES: usize = 200;
const MAX_ERROR_CHARS: usize = 300;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ActivityEntry {
    /// RFC 3339 UTC time the call finished.
    pub at: String,
    /// `clientInfo.name` from the MCP handshake, e.g. "claude-code".
    pub client: Option<String>,
    pub tool: String,
    pub ok: bool,
    pub elapsed_ms: u64,
    /// The error shown to the client, shortened.
    pub error: Option<String>,
}

impl ActivityEntry {
    #[must_use]
    pub fn new(client: Option<String>, tool: &str, error: Option<&str>, elapsed_ms: u64) -> Self {
        Self {
            at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            client,
            tool: tool.to_owned(),
            ok: error.is_none(),
            elapsed_ms,
            error: error.map(shorten),
        }
    }
}

fn shorten(message: &str) -> String {
    let mut chars = message.chars();
    let head: String = chars.by_ref().take(MAX_ERROR_CHARS).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

#[derive(Debug, Default)]
pub struct ActivityLog {
    entries: Mutex<VecDeque<ActivityEntry>>,
}

impl ActivityLog {
    pub fn record(&self, entry: ActivityEntry) {
        let mut entries = self.lock();
        if entries.len() == MAX_ENTRIES {
            entries.pop_front();
        }
        entries.push_back(entry);
    }

    /// Newest first, at most `limit`.
    #[must_use]
    pub fn recent(&self, limit: usize) -> Vec<ActivityEntry> {
        self.lock().iter().rev().take(limit).cloned().collect()
    }

    pub fn clear(&self) {
        self.lock().clear();
    }

    fn lock(&self) -> MutexGuard<'_, VecDeque<ActivityEntry>> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_newest_first_and_caps_size() {
        let log = ActivityLog::default();
        for i in 0..(MAX_ENTRIES + 5) {
            log.record(ActivityEntry::new(None, &format!("t{i}"), None, 1));
        }
        let recent = log.recent(usize::MAX);
        assert_eq!(recent.len(), MAX_ENTRIES);
        assert_eq!(recent[0].tool, format!("t{}", MAX_ENTRIES + 4));
        assert_eq!(recent.last().map(|e| e.tool.clone()), Some("t5".to_owned()));
        assert_eq!(log.recent(3).len(), 3);
        log.clear();
        assert!(log.recent(10).is_empty());
    }

    #[test]
    fn entry_fields() {
        let ok = ActivityEntry::new(Some("claude-code".into()), "ping", None, 4);
        assert!(ok.ok);
        assert_eq!(ok.error, None);
        assert!(ok.at.ends_with('Z'));
        let long = "x".repeat(500);
        let failed = ActivityEntry::new(None, "get_endpoint", Some(&long), 9);
        assert!(!failed.ok);
        let error = failed.error.unwrap();
        assert_eq!(error.chars().count(), MAX_ERROR_CHARS + 1);
        assert!(error.ends_with('…'));
    }
}
