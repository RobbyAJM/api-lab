//! Desktop logging: daily rolling log file, runtime level switch, panic capture, and
//! forwarding of Rust events to the webview so they show up in the DevTools console.
//!
//! Everything here except the Tauri commands in `lib.rs` is plain Rust and unit-tested
//! without launching the app.

use std::cell::Cell;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{Builder as RollingBuilder, Rotation};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::{fmt, reload, EnvFilter, Layer, Registry};

use crate::redact::{redact_json, redact_text};

pub const LOG_FILE_PREFIX: &str = "api-lab";
pub const LOG_FILE_SUFFIX: &str = "log";
pub const MAX_LOG_FILES: usize = 14;
/// Target used for entries that originate in the web frontend.
pub const WEB_TARGET: &str = "web";
/// Tauri event name used to forward Rust log entries to the webview.
pub const FORWARD_EVENT: &str = "log://entry";
/// Upper bounds so a misbehaving caller cannot bloat a single log line.
pub const MAX_MESSAGE_CHARS: usize = 4_000;
pub const MAX_FIELDS_CHARS: usize = 8_000;
pub const MAX_FRONTEND_BATCH: usize = 200;
pub const MAX_TAIL_LINES: usize = 200;
const TAIL_READ_BYTES: u64 = 512 * 1024;

/// Crates that are far too chatty at `debug`/`info` for a user-facing log.
const NOISY_CRATES: &[&str] = &[
    "hyper", "hyper_util", "h2", "tower", "rustls", "tonic", "reqwest", "tao", "wry", "mio",
];

#[derive(Debug, thiserror::Error)]
pub enum LoggingError {
    #[error("could not create log directory {path}: {source}")]
    CreateDir { path: PathBuf, source: io::Error },
    #[error("could not open rolling log file: {0}")]
    Appender(#[from] tracing_appender::rolling::InitError),
    #[error("a global tracing subscriber is already installed: {0}")]
    AlreadyInitialized(#[from] tracing_subscriber::util::TryInitError),
    #[error("could not change the log level: {0}")]
    Reload(#[from] reload::Error),
}

/// Directive string for the global filter.
#[must_use]
pub fn filter_directives(verbose: bool) -> String {
    let (base, noisy) = if verbose { ("debug", "info") } else { ("info", "warn") };
    let mut out = String::from(base);
    for krate in NOISY_CRATES {
        out.push(',');
        out.push_str(krate);
        out.push('=');
        out.push_str(noisy);
    }
    out
}

/// Keeps the file writer alive and allows switching the level at runtime.
pub struct LoggingHandle {
    _guard: WorkerGuard,
    reload: reload::Handle<EnvFilter, Registry>,
}

impl LoggingHandle {
    pub fn set_verbose(&self, verbose: bool) -> Result<(), LoggingError> {
        self.reload
            .modify(|filter| *filter = EnvFilter::new(filter_directives(verbose)))?;
        Ok(())
    }
}

/// Installs the global subscriber: rolling file + (debug builds) stderr + webview forwarding.
pub fn init_logging(dir: &Path, verbose: bool) -> Result<LoggingHandle, LoggingError> {
    fs::create_dir_all(dir).map_err(|source| LoggingError::CreateDir {
        path: dir.to_path_buf(),
        source,
    })?;

    let appender = RollingBuilder::new()
        .rotation(Rotation::DAILY)
        .filename_prefix(LOG_FILE_PREFIX)
        .filename_suffix(LOG_FILE_SUFFIX)
        .max_log_files(MAX_LOG_FILES)
        .build(dir)?;
    let (writer, guard) = tracing_appender::non_blocking(appender);

    let (filter, reload_handle) = reload::Layer::new(EnvFilter::new(filter_directives(verbose)));

    let file_layer = fmt::layer()
        .with_writer(RedactingMakeWriter(writer))
        .with_ansi(false)
        .with_target(true);

    let stderr_layer = if cfg!(debug_assertions) {
        Some(fmt::layer().with_writer(RedactingMakeWriter(io::stderr)).with_target(true))
    } else {
        None
    };

    tracing_subscriber::registry()
        .with(filter)
        .with(file_layer)
        .with(stderr_layer)
        .with(ForwardLayer)
        .try_init()?;

    Ok(LoggingHandle {
        _guard: guard,
        reload: reload_handle,
    })
}

/// Last line of defence: every formatted line is redacted before it reaches the file,
/// so a careless `tracing::info!("{headers:?}")` cannot leak a credential.
/// `fmt` formats an event into one buffer and writes it in a single call.
#[derive(Clone)]
pub struct RedactingMakeWriter<M>(pub M);

pub struct RedactingWriter<W>(W);

impl<W: Write> Write for RedactingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let text = String::from_utf8_lossy(buf);
        self.0.write_all(redact_text(&text).as_bytes())?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl<'a, M: MakeWriter<'a>> MakeWriter<'a> for RedactingMakeWriter<M> {
    type Writer = RedactingWriter<M::Writer>;

    fn make_writer(&'a self) -> Self::Writer {
        RedactingWriter(self.0.make_writer())
    }
}

/// Logs panics (message + location) before delegating to the previous hook.
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic payload".to_string());
        let thread = std::thread::current();
        tracing::error!(
            target: "panic",
            thread = thread.name().unwrap_or("unnamed"),
            %location,
            "panic: {}",
            redact_text(&payload)
        );
        previous(info);
    }));
}

/// Formats an error with its full `source()` chain: `outer: middle: root`.
#[must_use]
pub fn format_error_chain(error: &(dyn std::error::Error + 'static)) -> String {
    let mut out = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !out.ends_with(&text) {
            out.push_str(": ");
            out.push_str(&text);
        }
        source = cause.source();
    }
    out
}

/// Records the outcome of a native runner command. Failures of the user's own target
/// (DNS, TLS, refused…) are `WARN`; successes are `DEBUG` (visible in verbose mode).
pub fn log_runner_outcome(command: &str, target: &str, error: Option<&str>, elapsed: Duration) {
    let target = redact_text(target);
    let duration_ms = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX);
    match error {
        Some(error) => tracing::warn!(
            command,
            %target,
            duration_ms,
            error = %redact_text(error),
            "runner command failed"
        ),
        None => tracing::debug!(command, %target, duration_ms, "runner command finished"),
    }
}

// ---------------------------------------------------------------------------------------
// Frontend entries
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct FrontendLogEntry {
    pub level: String,
    pub scope: String,
    pub message: String,
    #[serde(default)]
    pub fields: Option<Value>,
    #[serde(default)]
    pub ts: Option<String>,
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push_str("…[truncated]");
    out
}

/// Redacted, size-bounded parts of a frontend entry, ready to be written.
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedFrontendEntry {
    pub level: Level,
    pub scope: String,
    pub message: String,
    pub fields: Option<String>,
    pub client_ts: String,
}

#[must_use]
pub fn parse_level(level: &str) -> Level {
    match level.trim().to_ascii_lowercase().as_str() {
        "error" => Level::ERROR,
        "warn" | "warning" => Level::WARN,
        "debug" => Level::DEBUG,
        "trace" => Level::TRACE,
        _ => Level::INFO,
    }
}

#[must_use]
pub fn prepare_frontend_entry(entry: &FrontendLogEntry) -> PreparedFrontendEntry {
    let fields = entry
        .fields
        .as_ref()
        .filter(|v| !v.is_null() && v.as_object().is_none_or(|m| !m.is_empty()))
        .map(|v| truncate_chars(&redact_json(v).to_string(), MAX_FIELDS_CHARS));
    PreparedFrontendEntry {
        level: parse_level(&entry.level),
        scope: truncate_chars(&redact_text(entry.scope.trim()), 64),
        message: truncate_chars(&redact_text(&entry.message), MAX_MESSAGE_CHARS),
        fields,
        client_ts: entry.ts.clone().unwrap_or_default(),
    }
}

/// Writes a frontend entry to the log under the `web` target (never forwarded back).
pub fn write_frontend_entry(entry: &FrontendLogEntry) {
    let p = prepare_frontend_entry(entry);
    let fields = p.fields.as_deref().unwrap_or("");
    macro_rules! emit {
        ($lvl:expr) => {
            tracing::event!(
                target: "web",
                $lvl,
                scope = %p.scope,
                client_ts = %p.client_ts,
                fields = %fields,
                "{}",
                p.message
            )
        };
    }
    match p.level {
        Level::ERROR => emit!(Level::ERROR),
        Level::WARN => emit!(Level::WARN),
        Level::DEBUG => emit!(Level::DEBUG),
        Level::TRACE => emit!(Level::TRACE),
        _ => emit!(Level::INFO),
    }
}

// ---------------------------------------------------------------------------------------
// Forwarding to the webview
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ForwardedEntry {
    pub level: String,
    pub target: String,
    pub message: String,
    pub fields: Map<String, Value>,
}

type ForwardSink = Box<dyn Fn(ForwardedEntry) + Send + Sync>;
static FORWARD_SINK: OnceLock<ForwardSink> = OnceLock::new();

thread_local! {
    static FORWARDING: Cell<bool> = const { Cell::new(false) };
}

/// Sets where forwarded entries go (the Tauri event emitter). Only the first call wins.
pub fn set_forward_sink(sink: ForwardSink) {
    let _ = FORWARD_SINK.set(sink);
}

#[derive(Default)]
struct FieldCollector {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl Visit for FieldCollector {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_string());
        } else {
            self.fields
                .insert(field.name().to_string(), Value::String(value.to_string()));
        }
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.fields.insert(field.name().to_string(), Value::from(value));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.fields.insert(field.name().to_string(), Value::from(value));
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.fields.insert(field.name().to_string(), Value::from(value));
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.fields.insert(
            field.name().to_string(),
            Value::String(format_error_chain(value)),
        );
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let text = format!("{value:?}");
        if field.name() == "message" {
            self.message = Some(text);
        } else {
            self.fields.insert(field.name().to_string(), Value::String(text));
        }
    }
}

/// Builds the entry forwarded to the webview, or `None` for frontend-originated events.
#[must_use]
pub fn build_forwarded_entry(
    level: &Level,
    target: &str,
    message: Option<String>,
    fields: Map<String, Value>,
) -> Option<ForwardedEntry> {
    if target == WEB_TARGET || target.starts_with("web::") {
        return None;
    }
    let fields = match redact_json(&Value::Object(fields)) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    Some(ForwardedEntry {
        level: level.as_str().to_ascii_lowercase(),
        target: target.to_string(),
        message: truncate_chars(&redact_text(message.as_deref().unwrap_or("")), MAX_MESSAGE_CHARS),
        fields,
    })
}

struct ForwardLayer;

impl<S: Subscriber> Layer<S> for ForwardLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let Some(sink) = FORWARD_SINK.get() else {
            return;
        };
        if FORWARDING.with(Cell::get) {
            return;
        }
        let meta = event.metadata();
        let mut collector = FieldCollector::default();
        event.record(&mut collector);
        let Some(entry) =
            build_forwarded_entry(meta.level(), meta.target(), collector.message, collector.fields)
        else {
            return;
        };
        FORWARDING.with(|f| f.set(true));
        sink(entry);
        FORWARDING.with(|f| f.set(false));
    }
}

// ---------------------------------------------------------------------------------------
// Log directory inspection (for the Diagnostics tab and "Copy diagnostics")
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LogFileInfo {
    pub name: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LogInfo {
    pub dir: String,
    pub current_file: Option<String>,
    pub files: Vec<LogFileInfo>,
    pub max_files: usize,
    pub verbose: bool,
}

fn is_log_file_name(name: &str) -> bool {
    name.starts_with(&format!("{LOG_FILE_PREFIX}."))
        && name.ends_with(&format!(".{LOG_FILE_SUFFIX}"))
}

/// Log files in `dir`, newest first (names embed `YYYY-MM-DD`, so name order is date order).
/// A missing directory yields an empty list.
pub fn list_log_files(dir: &Path) -> io::Result<Vec<LogFileInfo>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_log_file_name(&name) {
            continue;
        }
        let meta = entry.metadata()?;
        if meta.is_file() {
            files.push(LogFileInfo {
                name,
                size_bytes: meta.len(),
            });
        }
    }
    files.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(files)
}

pub fn log_info(dir: &Path, verbose: bool) -> io::Result<LogInfo> {
    let files = list_log_files(dir)?;
    Ok(LogInfo {
        dir: dir.to_string_lossy().into_owned(),
        current_file: files.first().map(|f| f.name.clone()),
        files,
        max_files: MAX_LOG_FILES,
        verbose,
    })
}

/// Last `lines` lines of a file, reading at most the final 512 KiB.
pub fn tail_lines(path: &Path, lines: usize) -> io::Result<Vec<String>> {
    let lines = lines.min(MAX_TAIL_LINES);
    if lines == 0 {
        return Ok(Vec::new());
    }
    let mut file = fs::File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(TAIL_READ_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    let mut all: Vec<&str> = text.lines().collect();
    if start > 0 && !all.is_empty() {
        all.remove(0); // first line is probably partial
    }
    let skip = all.len().saturating_sub(lines);
    Ok(all[skip..].iter().map(|s| (*s).to_string()).collect())
}

/// Tail of the newest log file in `dir` (empty when there is none yet).
pub fn tail_newest(dir: &Path, lines: usize) -> io::Result<Vec<String>> {
    match list_log_files(dir)?.first() {
        Some(file) => tail_lines(&dir.join(&file.name), lines),
        None => Ok(Vec::new()),
    }
}

// ---------------------------------------------------------------------------------------
// Persisted "verbose logging" preference
// ---------------------------------------------------------------------------------------

#[derive(Debug, Default, Serialize, Deserialize)]
struct LoggingPrefs {
    #[serde(default)]
    verbose: bool,
}

/// Missing or unreadable file → not verbose.
#[must_use]
pub fn read_verbose_flag(path: &Path) -> bool {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<LoggingPrefs>(&text).ok())
        .is_some_and(|prefs| prefs.verbose)
}

pub fn write_verbose_flag(path: &Path, verbose: bool) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let text = serde_json::to_string(&LoggingPrefs { verbose }).map_err(io::Error::other)?;
    fs::write(path, text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("api-lab-logging-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn filter_directives_quiet_noisy_crates() {
        let normal = filter_directives(false);
        assert!(normal.starts_with("info,"));
        assert!(normal.contains("hyper=warn"));
        let verbose = filter_directives(true);
        assert!(verbose.starts_with("debug,"));
        assert!(verbose.contains("hyper=info"));
        // Both must parse.
        let _ = EnvFilter::try_new(normal).unwrap();
        let _ = EnvFilter::try_new(verbose).unwrap();
    }

    #[derive(Debug)]
    struct Wrapped {
        msg: &'static str,
        source: Option<Box<dyn std::error::Error + 'static>>,
    }
    impl std::fmt::Display for Wrapped {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.msg)
        }
    }
    impl std::error::Error for Wrapped {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.source.as_deref()
        }
    }

    #[test]
    fn error_chain_includes_sources() {
        let err = Wrapped {
            msg: "request failed",
            source: Some(Box::new(Wrapped {
                msg: "tls handshake",
                source: Some(Box::new(io::Error::other("certificate expired"))),
            })),
        };
        assert_eq!(
            format_error_chain(&err),
            "request failed: tls handshake: certificate expired"
        );
    }

    #[test]
    fn redacting_writer_scrubs_whole_lines() {
        let mut out = Vec::new();
        {
            let mut w = RedactingWriter(&mut out);
            w.write_all(b"ERROR x: token=abc123 Authorization: Bearer abcdefgh12345678 status=500\n")
                .unwrap();
        }
        let text = String::from_utf8(out).unwrap();
        assert!(!text.contains("abc123"), "{text}");
        assert!(!text.contains("abcdefgh12345678"), "{text}");
        assert!(text.contains("status=500"), "{text}");
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn levels_parse_leniently() {
        assert_eq!(parse_level("ERROR"), Level::ERROR);
        assert_eq!(parse_level("warning"), Level::WARN);
        assert_eq!(parse_level("debug"), Level::DEBUG);
        assert_eq!(parse_level("nonsense"), Level::INFO);
    }

    #[test]
    fn frontend_entry_is_redacted_and_bounded() {
        let entry = FrontendLogEntry {
            level: "error".into(),
            scope: "api".into(),
            message: format!("failed with Bearer abcdefghijkl {}", "x".repeat(MAX_MESSAGE_CHARS)),
            fields: Some(serde_json::json!({ "status": 500, "token": "secret" })),
            ts: Some("2026-12-05T08:00:00.000Z".into()),
        };
        let p = prepare_frontend_entry(&entry);
        assert_eq!(p.level, Level::ERROR);
        assert!(!p.message.contains("abcdefghijkl"));
        assert!(p.message.ends_with("…[truncated]"));
        let fields = p.fields.unwrap();
        assert!(fields.contains("500"));
        assert!(!fields.contains("secret"));
        assert_eq!(p.client_ts, "2026-12-05T08:00:00.000Z");
    }

    #[test]
    fn frontend_entry_empty_fields_are_dropped() {
        let entry = FrontendLogEntry {
            level: "info".into(),
            scope: "app".into(),
            message: "hi".into(),
            fields: Some(serde_json::json!({})),
            ts: None,
        };
        assert_eq!(prepare_frontend_entry(&entry).fields, None);
    }

    #[test]
    fn forwarding_skips_web_target_and_redacts() {
        assert!(build_forwarded_entry(&Level::ERROR, "web", Some("x".into()), Map::new()).is_none());
        let mut fields = Map::new();
        fields.insert("authorization".into(), Value::String("Bearer abc".into()));
        fields.insert("status".into(), Value::from(502));
        let entry = build_forwarded_entry(
            &Level::WARN,
            "api_lab_desktop::http_runner",
            Some("upstream failed password=hunter22".into()),
            fields,
        )
        .unwrap();
        assert_eq!(entry.level, "warn");
        assert!(!entry.message.contains("hunter22"));
        assert_eq!(entry.fields["authorization"], "[redacted]");
        assert_eq!(entry.fields["status"], 502);
    }

    #[test]
    fn list_and_tail_log_files() {
        let dir = temp_dir("list");
        fs::write(dir.join("api-lab.2026-12-04.log"), "old\n").unwrap();
        let body: String = (1..=10).map(|i| format!("line {i}\n")).collect();
        fs::write(dir.join("api-lab.2026-12-05.log"), &body).unwrap();
        fs::write(dir.join("unrelated.txt"), "x").unwrap();

        let info = log_info(&dir, true).unwrap();
        assert_eq!(info.current_file.as_deref(), Some("api-lab.2026-12-05.log"));
        assert_eq!(info.files.len(), 2);
        assert_eq!(info.files[0].size_bytes, body.len() as u64);
        assert!(info.verbose);

        assert_eq!(tail_newest(&dir, 3).unwrap(), vec!["line 8", "line 9", "line 10"]);
        assert_eq!(tail_newest(&dir, 0).unwrap(), Vec::<String>::new());
        assert_eq!(tail_newest(&dir, 50).unwrap().len(), 10);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_dir_lists_nothing() {
        let dir = std::env::temp_dir().join(format!("api-lab-missing-{}", uuid::Uuid::new_v4()));
        assert!(list_log_files(&dir).unwrap().is_empty());
        assert!(tail_newest(&dir, 5).unwrap().is_empty());
    }

    #[test]
    fn verbose_flag_round_trip() {
        let dir = temp_dir("flag");
        let path = dir.join("nested").join("logging.json");
        assert!(!read_verbose_flag(&path));
        write_verbose_flag(&path, true).unwrap();
        assert!(read_verbose_flag(&path));
        write_verbose_flag(&path, false).unwrap();
        assert!(!read_verbose_flag(&path));
        fs::write(&path, "not json").unwrap();
        assert!(!read_verbose_flag(&path));
        fs::remove_dir_all(&dir).unwrap();
    }
}
