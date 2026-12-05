//! End-to-end check of the real subscriber writing to a rolling log file.
//! Lives in its own test binary because it installs the global tracing subscriber.

use std::fs;

use api_lab_desktop::logging::{self, FrontendLogEntry};

#[test]
fn writes_rust_and_frontend_entries_to_daily_file() {
    let dir = std::env::temp_dir().join(format!("api-lab-logfile-{}", uuid::Uuid::new_v4()));
    let handle = logging::init_logging(&dir, false).expect("logging initializes");

    tracing::error!(status = 502, "native failure Authorization: Bearer abcdefgh12345678");
    tracing::debug!("hidden while not verbose");
    logging::write_frontend_entry(&FrontendLogEntry {
        level: "warn".into(),
        scope: "api".into(),
        message: "request failed".into(),
        fields: Some(serde_json::json!({ "status": 500, "password": "hunter22" })),
        ts: Some("2026-12-05T00:00:00.000Z".into()),
    });

    handle.set_verbose(true).expect("level reloads");
    tracing::debug!("visible once verbose");

    drop(handle); // flushes the non-blocking writer

    let text = logging::tail_newest(&dir, 50).expect("tail").join("\n");
    assert!(text.contains("ERROR"), "{text}");
    assert!(text.contains("native failure"), "{text}");
    assert!(text.contains("WARN web"), "{text}");
    assert!(text.contains("scope=api"), "{text}");
    assert!(text.contains("visible once verbose"), "{text}");
    assert!(!text.contains("hidden while not verbose"), "{text}");
    assert!(!text.contains("hunter22"), "{text}");
    assert!(!text.contains("abcdefgh12345678"), "{text}");

    let info = logging::log_info(&dir, false).expect("info");
    let name = info.current_file.expect("a log file exists");
    assert!(name.starts_with("api-lab.") && name.ends_with(".log"), "{name}");

    let _ = fs::remove_dir_all(&dir);
}
