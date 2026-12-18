//! FIX session helpers: endpoint configuration, raw draft parsing and validation, and the
//! labels the transcript shows.

use serde::{Deserialize, Serialize};

use super::text::{format_message_name, is_digits};
use crate::js::json::Value;
use crate::js::number::value_to_number;
use crate::js::trim;

/// Session-level message types the native runner sends itself.
pub const ADMIN_MESSAGE_TYPES: [&str; 7] = ["0", "1", "2", "3", "4", "5", "A"];

#[must_use]
pub fn is_admin_message_type(msg_type: &str) -> bool {
    ADMIN_MESSAGE_TYPES.contains(&msg_type)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StunnelConfig {
    pub executable: String,
    pub local_host: String,
    pub local_port: String,
    pub ca_file: String,
    pub client_cert_file: String,
    pub client_key_file: String,
    pub verify_peer: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EndpointConfig {
    pub host: String,
    pub port: String,
    pub begin_string: String,
    pub sender_comp_id: String,
    pub target_comp_id: String,
    pub heartbeat_seconds: i64,
    pub username: String,
    pub password: String,
    pub reset_seq_num_on_logon: bool,
    pub transport: String,
    pub stunnel: StunnelConfig,
    pub message_draft: String,
}

const TRANSPORTS: [&str; 3] = ["direct", "stunnel_managed", "stunnel_external"];

/// The persisted configuration of a new FIX endpoint.
#[must_use]
pub fn default_endpoint_config() -> EndpointConfig {
    EndpointConfig {
        host: "127.0.0.1".into(),
        port: "9876".into(),
        begin_string: "FIX.4.4".into(),
        sender_comp_id: "CLIENT".into(),
        target_comp_id: "SERVER".into(),
        heartbeat_seconds: 30,
        username: String::new(),
        password: String::new(),
        reset_seq_num_on_logon: true,
        transport: "direct".into(),
        stunnel: StunnelConfig {
            executable: String::new(),
            local_host: "127.0.0.1".into(),
            local_port: String::new(),
            ca_file: String::new(),
            client_cert_file: String::new(),
            client_key_file: String::new(),
            verify_peer: true,
        },
        message_draft: "35=D|11=ORDER-1|55=AAPL|54=1|38=10|40=2".into(),
    }
}

/// A complete configuration from a stored one: unknown and missing values fall back to
/// the defaults.
#[must_use]
pub fn normalize_endpoint_config(raw: &Value) -> EndpointConfig {
    let defaults = default_endpoint_config();
    let config = |key: &str| raw.get(key).filter(|_| raw.is_truthy());
    let text = |value: Option<&Value>, fallback: &str| {
        value.and_then(Value::as_str).unwrap_or(fallback).to_owned()
    };
    let stunnel_value = config("stunnel").filter(|s| s.is_truthy());
    let stunnel = |key: &str| stunnel_value.and_then(|s| s.get(key));
    let heartbeat = config("heartbeat_seconds").map_or(f64::NAN, value_to_number);
    let transport = config("transport")
        .and_then(Value::as_str)
        .filter(|t| TRANSPORTS.contains(t));

    EndpointConfig {
        host: text(config("host"), &defaults.host),
        port: text(config("port"), &defaults.port),
        begin_string: text(config("begin_string"), &defaults.begin_string),
        sender_comp_id: text(config("sender_comp_id"), &defaults.sender_comp_id),
        target_comp_id: text(config("target_comp_id"), &defaults.target_comp_id),
        heartbeat_seconds: if heartbeat.is_finite() && (1.0..=3600.0).contains(&heartbeat) {
            heartbeat.trunc() as i64
        } else {
            defaults.heartbeat_seconds
        },
        username: text(config("username"), &defaults.username),
        password: text(config("password"), &defaults.password),
        reset_seq_num_on_logon: config("reset_seq_num_on_logon") != Some(&Value::Bool(false)),
        transport: transport.map_or(defaults.transport, str::to_owned),
        stunnel: StunnelConfig {
            executable: text(stunnel("executable"), &defaults.stunnel.executable),
            local_host: text(stunnel("local_host"), &defaults.stunnel.local_host),
            local_port: text(stunnel("local_port"), &defaults.stunnel.local_port),
            ca_file: text(stunnel("ca_file"), &defaults.stunnel.ca_file),
            client_cert_file: text(
                stunnel("client_cert_file"),
                &defaults.stunnel.client_cert_file,
            ),
            client_key_file: text(
                stunnel("client_key_file"),
                &defaults.stunnel.client_key_file,
            ),
            verify_peer: stunnel("verify_peer") != Some(&Value::Bool(false)),
        },
        message_draft: text(config("message_draft"), &defaults.message_draft),
    }
}

/// Replaces SOH, `\x01`, `^A` and line breaks with `delimiter`.
fn normalize_delimiters(raw: &str, delimiter: &str) -> String {
    raw.replace('\u{1}', delimiter)
        .replace("\\x01", delimiter)
        .replace("^A", delimiter)
        .replace("\r\n", delimiter)
        .replace('\n', delimiter)
}

/// SOH-delimited FIX text for display: every delimiter becomes `delimiter`, runs of it
/// collapse and a trailing one is dropped.
#[must_use]
pub fn format_raw(raw: &str, delimiter: &str) -> String {
    let normalized = normalize_delimiters(raw, delimiter);
    if delimiter.is_empty() {
        return normalized;
    }
    let mut out = String::with_capacity(normalized.len());
    let mut rest = normalized.as_str();
    while let Some(at) = rest.find(delimiter) {
        out.push_str(&rest[..at]);
        out.push_str(delimiter);
        rest = &rest[at + delimiter.len()..];
        while let Some(after) = rest.strip_prefix(delimiter) {
            rest = after;
        }
    }
    out.push_str(rest);
    if let Some(without) = out.strip_suffix(delimiter) {
        out.truncate(without.len());
    }
    out
}

/// Tag/value pairs of a draft. Credentials (554, 925) are masked unless
/// `mask_sensitive` is false.
///
/// # Errors
/// The message the editor shows for a field without `=` or with a non-numeric tag.
pub fn parse_draft_fields(
    raw: &str,
    mask_sensitive: bool,
) -> Result<Vec<(String, String)>, String> {
    let normalized = normalize_delimiters(raw, "|");
    let mut fields = Vec::new();
    for part in normalized.split('|') {
        let trimmed = trim(part);
        if trimmed.is_empty() {
            continue;
        }
        let separator = trimmed
            .find('=')
            .filter(|&at| at > 0)
            .ok_or_else(|| format!("Field \"{trimmed}\" is missing '='."))?;
        let tag = trim(&trimmed[..separator]);
        if !is_digits(tag) {
            return Err(format!("Tag \"{tag}\" must be numeric."));
        }
        let value = &trimmed[separator + 1..];
        let sensitive = tag == "554" || tag == "925";
        fields.push((
            tag.to_owned(),
            if mask_sensitive && sensitive {
                "********".to_owned()
            } else {
                value.to_owned()
            },
        ));
    }
    Ok(fields)
}

/// Why an application message draft cannot be sent, if it cannot.
#[must_use]
pub fn validate_draft(raw: &str) -> Option<String> {
    if trim(raw).is_empty() {
        return Some("Enter a FIX message before sending.".into());
    }
    let fields = match parse_draft_fields(raw, true) {
        Ok(fields) => fields,
        Err(e) => return Some(e),
    };
    let message_types: Vec<&str> = fields
        .iter()
        .filter(|(tag, _)| tag == "35")
        .map(|(_, value)| value.as_str())
        .collect();
    match message_types.as_slice() {
        [] => Some("Message is missing MsgType tag 35.".into()),
        [msg_type] if trim(msg_type).is_empty() => Some("MsgType cannot be empty.".into()),
        [msg_type] if is_admin_message_type(msg_type) => {
            Some("Administrative FIX messages are managed automatically by the session.".into())
        }
        [_] => None,
        _ => Some("Message contains more than one MsgType tag 35.".into()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusMeta {
    pub label: &'static str,
    pub class_name: &'static str,
    pub dot_class_name: &'static str,
    pub active: bool,
}

const AMBER: &str = "text-amber-300 bg-amber-950/50 border-amber-800/60";
const AMBER_DOT: &str = "bg-amber-400 animate-pulse";

/// Display state and styling for a session status.
#[must_use]
pub fn status_meta(status: Option<&str>) -> StatusMeta {
    let meta = |label, class_name, dot_class_name, active| StatusMeta {
        label,
        class_name,
        dot_class_name,
        active,
    };
    match status {
        Some("logged_on") => meta(
            "Logged On",
            "text-emerald-300 bg-emerald-950/50 border-emerald-800/60",
            "bg-emerald-400",
            true,
        ),
        Some("connecting") => meta("Connecting", AMBER, AMBER_DOT, true),
        Some("transport_ready") => meta("Transport Ready", AMBER, AMBER_DOT, true),
        Some("logon_sent") => meta("Logon Sent", AMBER, AMBER_DOT, true),
        Some("disconnecting") => meta("Disconnecting", AMBER, AMBER_DOT, true),
        Some("error") => meta(
            "Session Error",
            "text-red-300 bg-red-950/40 border-red-800/60",
            "bg-red-400",
            false,
        ),
        Some("disconnected") => meta(
            "Disconnected",
            "text-zinc-400 bg-zinc-900 border-zinc-700/70",
            "bg-zinc-500",
            false,
        ),
        _ => meta(
            "Idle",
            "text-zinc-500 bg-zinc-900 border-zinc-800",
            "bg-zinc-600",
            false,
        ),
    }
}

/// Whether a status is a live native session.
#[must_use]
pub fn is_session_active(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("connecting" | "transport_ready" | "logon_sent" | "logged_on" | "disconnecting")
    )
}

/// The readable name of common MsgTypes; others pass through.
#[must_use]
pub fn message_type_label(message_type: &str) -> String {
    let label = match message_type {
        "0" => "Heartbeat",
        "1" => "Test Request",
        "2" => "Resend Request",
        "3" => "Reject",
        "4" => "Sequence Reset",
        "5" => "Logout",
        "A" => "Logon",
        "D" => "New Order Single",
        "F" => "Order Cancel Request",
        "G" => "Order Cancel/Replace",
        "8" => "Execution Report",
        "9" => "Order Cancel Reject",
        "R" => "Quote Request",
        "S" => "Quote",
        "V" => "Market Data Request",
        "W" => "Market Data Snapshot",
        "X" => "Market Data Incremental Refresh",
        "Y" => "Market Data Request Reject",
        "AE" => "Trade Capture Report",
        _ => message_type,
    };
    label.to_owned()
}

/// A MsgType label from the dictionary's message name, else the built-in labels.
#[must_use]
pub fn resolve_message_type_label(message_type: &str, dictionary_name: Option<&str>) -> String {
    if message_type.is_empty() {
        return String::new();
    }
    dictionary_name.map_or_else(|| message_type_label(message_type), format_message_name)
}

/// The fields of a transcript message that its summary reads.
#[derive(Debug, Clone, Deserialize)]
pub struct TranscriptMessage {
    #[serde(default)]
    pub is_admin: bool,
    #[serde(default)]
    pub message_type: String,
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub fields: Vec<(String, String)>,
}

/// The one-line transcript summary of a message.
#[must_use]
pub fn message_summary(message: &TranscriptMessage) -> String {
    let label = message_type_label(&message.message_type);
    if message.is_admin {
        return match message.message_type.as_str() {
            "A" if message.direction == "out" => "Logon request".into(),
            "A" => "Logon acknowledged".into(),
            "5" => "Logout".into(),
            "1" => "Test Request".into(),
            "0" => "Heartbeat".into(),
            _ => label,
        };
    }
    // `new Map(fields)`: the last value of a tag wins.
    let field = |tag: &str| {
        message
            .fields
            .iter()
            .rev()
            .find(|(t, _)| t == tag)
            .map(|(_, v)| v.as_str())
            .filter(|v| !v.is_empty())
    };
    match field("11")
        .or_else(|| field("37"))
        .or_else(|| field("17"))
        .or_else(|| field("112"))
    {
        Some(identifier) => format!("{label} · {identifier}"),
        None => label,
    }
}

/// A short badge label for a BeginString: `FIX.4.4` → `FIX 4.4`.
#[must_use]
pub fn begin_string_label(begin_string: &str) -> String {
    let value = trim(begin_string);
    if value.is_empty() {
        return "FIX".into();
    }
    // `/^FIXT?\.(.+)$/i`
    let lower = value.to_ascii_lowercase();
    let prefix = if lower.starts_with("fixt.") {
        4
    } else if lower.starts_with("fix.") {
        3
    } else {
        return value.to_owned();
    };
    let version = &value[prefix + 1..];
    if version.is_empty() || version.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return value.to_owned();
    }
    format!("{} {version}", value[..prefix].to_uppercase())
}
