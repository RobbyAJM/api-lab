//! MCP settings, bearer token and the discovery file, all in the app config dir.
//!
//! - `mcp-settings.json`: `{ "enabled": bool, "port": u16 }` (the user's choice).
//! - `mcp-token`: the bearer token clients must send. Created on first enable.
//! - `mcp.json`: discovery for the `api-lab-mcp` stdio sidecar, written while the server
//!   runs and removed when it stops.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const SETTINGS_FILE: &str = "mcp-settings.json";
pub const TOKEN_FILE: &str = "mcp-token";
pub const DISCOVERY_FILE: &str = "mcp.json";
pub const DEFAULT_PORT: u16 = 47321;
/// Path the MCP endpoint is served under.
pub const MCP_PATH: &str = "/mcp";

const TOKEN_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct McpSettings {
    pub enabled: bool,
    pub port: u16,
    /// Write tools are hidden and refused until the user allows them.
    pub allow_write: bool,
    /// Delete tools are hidden and refused until allowed; each call still asks in the app.
    pub allow_destructive: bool,
}

impl McpSettings {
    #[must_use]
    pub fn permissions(&self) -> super::gate::Permissions {
        super::gate::Permissions {
            allow_write: self.allow_write,
            allow_destructive: self.allow_destructive,
        }
    }
}

impl Default for McpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            allow_write: false,
            allow_destructive: false,
        }
    }
}

/// What the stdio sidecar needs to reach the running server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Discovery {
    pub url: String,
    pub port: u16,
    pub pid: u32,
    pub token_file: String,
}

/// Every MCP file lives next to each other in the app config dir.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpPaths {
    pub settings: PathBuf,
    pub token: PathBuf,
    pub discovery: PathBuf,
}

impl McpPaths {
    #[must_use]
    pub fn in_dir(dir: &Path) -> Self {
        Self {
            settings: dir.join(SETTINGS_FILE),
            token: dir.join(TOKEN_FILE),
            discovery: dir.join(DISCOVERY_FILE),
        }
    }
}

#[must_use]
pub fn mcp_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}{MCP_PATH}")
}

/// Missing or unreadable settings fall back to the defaults (MCP off).
#[must_use]
pub fn read_settings(path: &Path) -> McpSettings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<McpSettings>(&text).ok())
        .map(sanitize)
        .unwrap_or_default()
}

pub fn write_settings(path: &Path, settings: &McpSettings) -> io::Result<()> {
    write_json(path, &sanitize(settings.clone()))
}

fn sanitize(mut settings: McpSettings) -> McpSettings {
    // Port 0 would bind a random port the user cannot configure clients for.
    if settings.port == 0 {
        settings.port = DEFAULT_PORT;
    }
    settings
}

/// A fresh 64-hex-char token (two v4 UUIDs, 244 random bits).
#[must_use]
pub fn generate_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[must_use]
pub fn is_valid_token(token: &str) -> bool {
    token.len() == TOKEN_LEN && token.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Reads the stored token, creating one when missing or malformed.
pub fn load_or_create_token(path: &Path) -> io::Result<String> {
    if let Ok(existing) = std::fs::read_to_string(path) {
        let existing = existing.trim();
        if is_valid_token(existing) {
            return Ok(existing.to_owned());
        }
    }
    rotate_token(path)
}

/// Writes and returns a new token; the previous one stops working.
pub fn rotate_token(path: &Path) -> io::Result<String> {
    let token = generate_token();
    write_text(path, &token)?;
    Ok(token)
}

pub fn write_discovery(path: &Path, discovery: &Discovery) -> io::Result<()> {
    write_json(path, discovery)
}

pub fn read_discovery(path: &Path) -> io::Result<Discovery> {
    let text = std::fs::read_to_string(path)?;
    serde_json::from_str(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn remove_discovery(path: &Path) {
    let _ = std::fs::remove_file(path);
}

/// Checks an `Authorization` header value against the token in constant time.
#[must_use]
pub fn bearer_matches(header: Option<&str>, expected: &str) -> bool {
    let Some(presented) = header.and_then(|h| h.strip_prefix("Bearer ")) else {
        return false;
    };
    constant_time_eq(presented.trim().as_bytes(), expected.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    write_text(path, &text)
}

/// Writes through a temp file and rename so readers never see a half-written file.
fn write_text(path: &Path, text: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    // A stale temp file may have broader permissions; never reuse it.
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    // Owner-only from the first byte on Unix: the token file grants MCP access. (On Windows
    // the per-user config directory's ACL already keeps other users out.)
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&tmp)?;
    io::Write::write_all(&mut file, text.as_bytes())?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join("api-lab-mcp-tests")
            .join(format!("{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn settings_default_when_missing_or_corrupt() {
        let dir = temp_dir("settings");
        let paths = McpPaths::in_dir(&dir);
        assert_eq!(read_settings(&paths.settings), McpSettings::default());
        std::fs::write(&paths.settings, "{not json").unwrap();
        assert_eq!(read_settings(&paths.settings), McpSettings::default());
    }

    #[test]
    fn settings_round_trip_and_port_zero_is_sanitized() {
        let dir = temp_dir("settings-rt");
        let paths = McpPaths::in_dir(&dir);
        write_settings(&paths.settings, &McpSettings { enabled: true, port: 5000, allow_write: true, ..McpSettings::default() }).unwrap();
        assert_eq!(read_settings(&paths.settings), McpSettings { enabled: true, port: 5000, allow_write: true, ..McpSettings::default() });
        std::fs::write(&paths.settings, r#"{"enabled":true,"port":0}"#).unwrap();
        assert_eq!(read_settings(&paths.settings).port, DEFAULT_PORT);
        std::fs::write(&paths.settings, r#"{"enabled":true}"#).unwrap();
        assert_eq!(read_settings(&paths.settings), McpSettings { enabled: true, ..McpSettings::default() });
    }

    #[test]
    fn token_is_created_once_and_rotates() {
        let dir = temp_dir("token");
        let paths = McpPaths::in_dir(&dir);
        let first = load_or_create_token(&paths.token).unwrap();
        assert!(is_valid_token(&first));
        assert_eq!(load_or_create_token(&paths.token).unwrap(), first);
        let rotated = rotate_token(&paths.token).unwrap();
        assert_ne!(rotated, first);
        assert_eq!(load_or_create_token(&paths.token).unwrap(), rotated);
    }

    #[test]
    fn malformed_token_is_replaced() {
        let dir = temp_dir("token-bad");
        let paths = McpPaths::in_dir(&dir);
        std::fs::write(&paths.token, "short").unwrap();
        let token = load_or_create_token(&paths.token).unwrap();
        assert!(is_valid_token(&token));
    }

    #[test]
    fn bearer_check() {
        let token = generate_token();
        assert!(bearer_matches(Some(&format!("Bearer {token}")), &token));
        assert!(!bearer_matches(Some(&format!("Bearer {token}x")), &token));
        assert!(!bearer_matches(Some(&format!("Basic {token}")), &token));
        assert!(!bearer_matches(Some("Bearer "), &token));
        assert!(!bearer_matches(None, &token));
    }

    #[test]
    fn discovery_round_trip() {
        let dir = temp_dir("discovery");
        let paths = McpPaths::in_dir(&dir);
        let discovery = Discovery {
            url: mcp_url(1234),
            port: 1234,
            pid: 42,
            token_file: paths.token.display().to_string(),
        };
        write_discovery(&paths.discovery, &discovery).unwrap();
        assert_eq!(read_discovery(&paths.discovery).unwrap(), discovery);
        remove_discovery(&paths.discovery);
        assert!(read_discovery(&paths.discovery).is_err());
    }

    #[test]
    fn url_shape() {
        assert_eq!(mcp_url(47321), "http://127.0.0.1:47321/mcp");
    }

    #[test]
    fn stale_temp_files_are_not_reused() {
        let dir = temp_dir("stale-tmp");
        let path = dir.join("token");
        std::fs::write(path.with_extension("tmp"), "junk").unwrap();
        let token = load_or_create_token(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap().trim(), token);
        assert!(!path.with_extension("tmp").exists());
    }

    #[cfg(unix)]
    #[test]
    fn token_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("token-mode");
        let path = dir.join("token");
        load_or_create_token(&path).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        rotate_token(&path).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
