use std::collections::{HashMap, HashSet};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

use crate::error::CoreError;
use crate::models::{
    CollectionType, InvitationState, InvitationStatus, Protocol, Role, Workflow, WorkflowFileMeta,
};

fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterDto {
    pub email: String,
    pub name: String,
    pub password: String,
    pub invitation_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginDto {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForgotPasswordDto {
    pub email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResetPasswordDto {
    pub token: String,
    pub new_password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserSummary {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    pub role: String,
    pub theme: String,
    pub avatar: String,
    #[serde(default)]
    pub totp_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProfileDto {
    pub name: Option<String>,
    pub avatar: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationItem {
    pub id: Uuid,
    pub user_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub title: String,
    pub message: String,
    pub category: String,
    pub read: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateNotificationDto {
    pub user_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub title: String,
    pub message: String,
    pub category: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateThemeDto {
    pub theme: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSummary {
    pub id: Uuid,
    pub name: String,
    pub role: Role,
    #[serde(default)]
    pub require_2fa: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthResponse {
    pub token: String,
    pub user: UserSummary,
    pub workspace: Option<WorkspaceSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerTwoFactorConfig {
    pub enabled: bool,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MfaChallengeResponse {
    pub mfa_required: bool,
    pub challenge_token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LoginResponse {
    Authenticated(AuthResponse),
    MfaChallenge(MfaChallengeResponse),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyLogin2faDto {
    pub challenge_token: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorSetupDto {
    pub current_password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorSetupResponse {
    pub secret: String,
    pub otpauth_uri: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorVerifySetupDto {
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorDisableDto {
    pub current_password: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorRegenerateCodesDto {
    pub current_password: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorRecoveryCodesResponse {
    pub recovery_codes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoFactorStatusResponse {
    pub server_enabled: bool,
    pub server_required: bool,
    pub enabled: bool,
    pub enabled_at: Option<DateTime<Utc>>,
    pub recovery_codes_remaining: i64,
    pub required_by_workspaces: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateWorkspaceDto {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateWorkspaceDto {
    pub name: Option<String>,
    pub require_2fa: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinWorkspaceDto {
    #[serde(alias = "invitation_token")]
    pub token: String,
}

/// A member shown as an avatar in the Workspaces overview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceMemberPreview {
    pub user_id: Uuid,
    pub name: String,
    pub avatar: String,
}

/// Per-workspace stats for the Workspaces tab (`GET /workspaces/overview`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceOverview {
    pub id: Uuid,
    pub name: String,
    pub role: Role,
    #[serde(default)]
    pub require_2fa: bool,
    pub created_at: DateTime<Utc>,
    /// When the requesting user joined this workspace.
    pub joined_at: DateTime<Utc>,
    pub member_count: i64,
    /// First few members by join date (at most `WORKSPACE_MEMBER_PREVIEW_LIMIT`).
    pub members: Vec<WorkspaceMemberPreview>,
    pub collection_count: i64,
    pub endpoint_count: i64,
    pub workflow_count: i64,
    pub environment_count: i64,
    /// Latest edit to the workspace or anything in it.
    pub last_activity_at: DateTime<Utc>,
}

/// How many member avatars the overview returns per workspace.
pub const WORKSPACE_MEMBER_PREVIEW_LIMIT: i64 = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemberResponse {
    pub id: Uuid,
    pub user_id: Uuid,
    pub email: String,
    pub name: String,
    pub role: Role,
    pub created_at: DateTime<Utc>,
    /// DiceBear avatar spec (e.g. `bottts:seed`).
    #[serde(default)]
    pub avatar: String,
    #[serde(default)]
    pub totp_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateMemberRoleDto {
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateInvitationDto {
    pub role: Role,
    pub expires_in_days: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub expires_at: Option<Option<DateTime<Utc>>>,
    pub never_expires: Option<bool>,
    /// Optional admin-chosen invitation code; a random one is generated when absent/blank.
    #[serde(default)]
    pub code: Option<String>,
}

/// Shortest custom invitation code accepted (codes can be used to register, so keep them guessable-resistant).
pub const INVITATION_CODE_MIN_LEN: usize = 8;
/// Longest invitation code accepted (generated codes are 64 hex chars).
pub const INVITATION_CODE_MAX_LEN: usize = 64;

/// Validates an invitation code (generated or custom): trimmed, 8–64 chars of
/// `A–Z a–z 0–9 - _`. Case-sensitive. Returns the trimmed code.
pub fn normalize_invitation_code(raw: &str) -> Result<String, &'static str> {
    let code = raw.trim();
    if code.len() < INVITATION_CODE_MIN_LEN {
        return Err("invitation code must be at least 8 characters");
    }
    if code.len() > INVITATION_CODE_MAX_LEN {
        return Err("invitation code must be at most 64 characters");
    }
    if !code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("invitation code may only contain letters, numbers, '-' and '_'");
    }
    Ok(code.to_string())
}

impl CreateInvitationDto {
    /// The custom code to use, if one was given (blank counts as none).
    pub fn custom_code(&self) -> Result<Option<String>, &'static str> {
        match self.code.as_deref().map(str::trim) {
            None | Some("") => Ok(None),
            Some(raw) => normalize_invitation_code(raw).map(Some),
        }
    }

    pub fn resolve_expiry(&self, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>, &'static str> {
        if self.never_expires.unwrap_or(false) || self.expires_at == Some(None) {
            return Ok(None);
        }

        if let Some(Some(exp)) = self.expires_at {
            if exp <= now {
                return Err("expiration date must be in the future");
            }
            return Ok(Some(exp));
        }

        if let Some(days) = self.expires_in_days {
            let clamped = days.clamp(1, 30);
            return Ok(Some(now + Duration::days(clamped)));
        }

        Ok(Some(now + Duration::days(7)))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvitationResponse {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub token: Option<String>,
    pub role: Role,
    pub inviter_id: Uuid,
    pub expires_at: Option<DateTime<Utc>>,
    pub status: InvitationStatus,
    pub created_at: DateTime<Utc>,
    /// Display name of the admin who created it (list endpoint only).
    #[serde(default)]
    pub inviter_name: Option<String>,
    /// Admin-facing state derived from `status` and `expires_at`.
    #[serde(default)]
    pub state: InvitationState,
    /// How many people have joined with this code.
    #[serde(default)]
    pub use_count: i64,
    #[serde(default)]
    pub last_used_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub revoked_at: Option<DateTime<Utc>>,
    /// Last time the code text or expiry was edited.
    #[serde(default)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// Edit an existing invitation code: its text and/or its expiry. Role is fixed.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateInvitationDto {
    /// New code text; absent or blank leaves the code unchanged.
    #[serde(default)]
    pub code: Option<String>,
    /// `Some(Some(t))` sets a new expiry, `Some(None)` (explicit null) clears it.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub expires_at: Option<Option<DateTime<Utc>>>,
    /// `true` clears the expiry (same as `expires_at: null`).
    pub never_expires: Option<bool>,
}

/// A validated invitation edit; `None` fields are left unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitationEdit {
    pub code: Option<String>,
    /// `Some(None)` = never expires, `Some(Some(t))` = expires at `t`.
    pub expires_at: Option<Option<DateTime<Utc>>>,
}

impl UpdateInvitationDto {
    /// Validates the edit against `now`. Errors when nothing would change,
    /// the code is malformed, or the new expiry is not in the future.
    pub fn resolve(&self, now: DateTime<Utc>) -> Result<InvitationEdit, &'static str> {
        let code = match self.code.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(raw) => Some(normalize_invitation_code(raw)?),
        };

        let expires_at = if self.never_expires == Some(true) {
            Some(None)
        } else {
            match self.expires_at {
                None => None,
                Some(None) => Some(None),
                Some(Some(exp)) if exp <= now => return Err("expiration date must be in the future"),
                Some(Some(exp)) => Some(Some(exp)),
            }
        };

        if code.is_none() && expires_at.is_none() {
            return Err("nothing to update: provide a new code or expiration");
        }
        Ok(InvitationEdit { code, expires_at })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateCollectionDto {
    pub name: String,
    pub settings: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCollectionDto {
    pub name: Option<String>,
    pub settings: Option<serde_json::Value>,
    pub sort_order: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateFolderDto {
    pub name: String,
    pub parent_folder_id: Option<Uuid>,
    pub grpc_url: Option<String>,
    pub swagger_url: Option<String>,
    pub settings: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateFolderDto {
    pub name: Option<String>,
    /// Omitted keeps the parent; `null` moves the folder to the collection root.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub parent_folder_id: Option<Option<Uuid>>,
    pub sort_order: Option<i32>,
    /// Omitted keeps the address; `null` clears it.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub grpc_url: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub swagger_url: Option<Option<String>>,
    pub settings: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateEndpointDto {
    pub name: String,
    pub protocol: Protocol,
    pub folder_id: Option<Uuid>,
    pub config: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchCreateEndpointsDto {
    pub endpoints: Vec<CreateEndpointDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateEndpointDto {
    pub name: Option<String>,
    /// Omitted keeps the folder; `null` moves the endpoint to the collection root.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub folder_id: Option<Option<Uuid>>,
    pub config: Option<serde_json::Value>,
    pub sort_order: Option<i32>,
    pub version: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum FixTransport {
    #[default]
    Direct,
    StunnelManaged,
    StunnelExternal,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct FixStunnelOptions {
    pub executable: String,
    pub local_host: String,
    pub local_port: String,
    pub ca_file: String,
    pub client_cert_file: String,
    pub client_key_file: String,
    pub verify_peer: bool,
}

impl Default for FixStunnelOptions {
    fn default() -> Self {
        Self {
            executable: String::new(),
            local_host: "127.0.0.1".to_string(),
            local_port: String::new(),
            ca_file: String::new(),
            client_cert_file: String::new(),
            client_key_file: String::new(),
            verify_peer: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct FixConnectRequest {
    pub host: String,
    pub port: String,
    pub begin_string: String,
    pub sender_comp_id: String,
    pub target_comp_id: String,
    pub heartbeat_seconds: u32,
    pub username: String,
    pub password: String,
    pub reset_seq_num_on_logon: bool,
    pub transport: FixTransport,
    pub stunnel: FixStunnelOptions,
}

impl Default for FixConnectRequest {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: "9876".to_string(),
            begin_string: "FIX.4.4".to_string(),
            sender_comp_id: "CLIENT".to_string(),
            target_comp_id: "SERVER".to_string(),
            heartbeat_seconds: 30,
            username: String::new(),
            password: String::new(),
            reset_seq_num_on_logon: true,
            transport: FixTransport::Direct,
            stunnel: FixStunnelOptions::default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixEventKind {
    State,
    Message,
    Transport,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixSessionStatus {
    Connecting,
    TransportReady,
    LogonSent,
    LoggedOn,
    Disconnecting,
    Disconnected,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixLogLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixDirection {
    In,
    Out,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FixSensitiveField {
    pub field_index: usize,
    pub tag: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FixMessageEvent {
    pub direction: FixDirection,
    pub raw: String,
    pub fields: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sensitive_fields: Vec<FixSensitiveField>,
    pub message_type: String,
    pub sequence_number: Option<u64>,
    pub is_admin: bool,
    pub timestamp: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FixSessionEvent {
    pub kind: FixEventKind,
    pub timestamp: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<FixSessionStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<FixLogLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<FixMessageEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateEnvironmentDto {
    pub name: String,
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateEnvironmentDto {
    pub name: Option<String>,
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateVariableDto {
    pub key: String,
    pub value: String,
    pub is_sensitive: bool,
    /// Optional private value for the creating user only.
    #[serde(default)]
    pub local_value: Option<String>,
}

/// Body of `PUT /variables/{id}/local-value`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetLocalValueDto {
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateVariableDto {
    pub key: Option<String>,
    pub value: Option<String>,
    pub is_sensitive: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VariableResponse {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub key: String,
    pub value: String,
    pub is_sensitive: bool,
    /// The calling user's private override; `None` = falls back to `value`.
    #[serde(default)]
    pub local_value: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveResponseDto {
    pub status_code: i32,
    pub response_headers: serde_json::Value,
    pub response_body: String,
    pub response_time_ms: i32,
    pub response_size_bytes: i64,
}

// Request execution DTOs
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpAuth {
    pub auth_type: String, // "none", "bearer", "basic", "custom"
    pub token: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub header_name: Option<String>,
    pub header_value: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpExecutionRequest {
    pub url: String,
    pub method: String,
    pub headers: HashMap<String, String>,
    pub query_params: Vec<(String, String)>,
    pub body: Option<String>,
    pub body_type: Option<String>, // "none", "json", "text", "form", "multipart", "binary"
    pub auth: Option<HttpAuth>,
    pub timeout_ms: Option<u64>,
    /// Follow redirects only within the original origin (scheme, host, port).
    /// Set when sending credentials that must not leak to another origin.
    #[serde(default)]
    pub same_origin_redirects: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpExecutionResponse {
    pub status_code: u16,
    pub status_text: String,
    pub response_time_ms: u64,
    /// Body size after undoing any `Content-Encoding`.
    pub response_size_bytes: usize,
    /// One value per name. Repeated headers are joined with `", "`, `Set-Cookie` with a newline.
    pub headers: HashMap<String, String>,
    pub body: String,
    /// Exact bytes of a binary body, as Base64; `body` is then only a lossy rendering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcExecutionRequest {
    pub server_address: String,
    pub service: String,
    pub method: String,
    pub metadata: HashMap<String, String>,
    pub payload: serde_json::Value,
    pub timeout_ms: Option<u64>,
    pub use_tls: Option<bool>,
    pub auth: Option<GrpcAuth>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcAuth {
    pub auth_type: String,
    pub token: Option<String>,
    pub header_name: Option<String>,
    pub header_value: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcExecutionResponse {
    pub status_code: i32,
    pub status_message: String,
    pub response_time_ms: u64,
    pub response_size_bytes: usize,
    pub metadata: HashMap<String, String>,
    pub body: serde_json::Value,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcReflectionRequest {
    pub server_address: String,
    pub use_tls: Option<bool>,
    /// Metadata sent with every reflection call (e.g. `authorization`).
    #[serde(default)]
    pub metadata: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct GrpcFieldSummary {
    pub name: String,
    pub field_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcMethodSummary {
    pub name: String,
    pub input_type: String,
    pub output_type: String,
    pub is_client_streaming: bool,
    pub is_server_streaming: bool,
    pub stream_type: String,
    #[serde(default)]
    pub request_fields: Vec<GrpcFieldSummary>,
    #[serde(default)]
    pub response_fields: Vec<GrpcFieldSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcServiceSummary {
    pub name: String,
    pub methods: Vec<GrpcMethodSummary>,
    #[serde(default)]
    pub schemas: HashMap<String, Vec<GrpcFieldSummary>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcReflectionResponse {
    pub services: Vec<GrpcServiceSummary>,
    #[serde(default)]
    pub schemas: HashMap<String, Vec<GrpcFieldSummary>>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcSamplePayloadRequest {
    pub server_address: String,
    pub service: String,
    pub method: String,
    pub use_tls: Option<bool>,
    /// Metadata sent with the reflection call used to build the sample.
    #[serde(default)]
    pub metadata: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrpcSamplePayloadResponse {
    pub payload: serde_json::Value,
    #[serde(default)]
    pub enums: HashMap<String, Vec<String>>,
    pub error: Option<String>,
}

// === Workflows ===

pub const MAX_WORKFLOW_FILE_BYTES: usize = 512 * 1024;
pub const MAX_FILES_PER_WORKFLOW: i64 = 20;
pub const MAX_RUNS_PER_WORKFLOW: i64 = 50;
pub const MAX_WORKFLOW_RUN_SUMMARY_BYTES: usize = 64 * 1024;

/// Canvas / runtime-only keys that never represent a meaningful workflow change.
const VOLATILE_WORKFLOW_KEYS: &[&str] = &[
    "viewport",
    "selected",
    "dragging",
    "measured",
    "positionAbsolute",
    "resizing",
    "liveState",
    "isMissingEndpoint",
    "nodeType",
    "updated_at",
    "created_at",
];

/// Geometry keys rounded to whole pixels so sub-pixel drags do not count as edits.
const ROUNDED_GEOMETRY_KEYS: &[&str] = &["x", "y", "width", "height"];

/// Returns a canonical copy of a workflow definition: volatile keys and `null` members are
/// dropped and geometry is rounded. Object key order is irrelevant for `Value` equality.
#[must_use]
pub fn canonicalize_workflow_definition(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (key, val) in map {
                if VOLATILE_WORKFLOW_KEYS.contains(&key.as_str()) || val.is_null() {
                    continue;
                }
                let canon = match val {
                    Value::Number(n) if ROUNDED_GEOMETRY_KEYS.contains(&key.as_str()) => n
                        .as_f64()
                        .map(|f| Value::from(f.round() as i64))
                        .unwrap_or_else(|| val.clone()),
                    _ => canonicalize_workflow_definition(val),
                };
                out.insert(key.clone(), canon);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_workflow_definition).collect()),
        other => other.clone(),
    }
}

/// True when the saved workflow content (name, description, canonical definition) differs.
#[must_use]
pub fn workflow_content_changed(
    current_name: &str,
    current_description: &str,
    current_definition: &serde_json::Value,
    next_name: &str,
    next_description: &str,
    next_definition: &serde_json::Value,
) -> bool {
    current_name.trim() != next_name.trim()
        || current_description.trim() != next_description.trim()
        || canonicalize_workflow_definition(current_definition)
            != canonicalize_workflow_definition(next_definition)
}

/// Next persisted version: only increments when the content actually changed.
#[must_use]
pub fn next_workflow_version(current_version: i32, content_changed: bool) -> i32 {
    if content_changed {
        current_version.saturating_add(1)
    } else {
        current_version
    }
}

/// Resolves the workflow version recorded for a run: prefers an explicit positive
/// version captured by the client at run start, falling back to the current DB version.
#[must_use]
pub fn resolve_workflow_run_version(requested: Option<i32>, current_db_version: i32) -> i32 {
    match requested {
        Some(ver) if ver > 0 => ver,
        _ => current_db_version.max(1),
    }
}

/// Trims and clamps an optional metadata label (e.g. environment name or client version).
#[must_use]
pub fn normalize_optional_run_label(raw: Option<&str>, max_len: usize) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || max_len == 0 {
        return None;
    }
    if trimmed.chars().count() <= max_len {
        Some(trimmed.to_string())
    } else {
        Some(trimmed.chars().take(max_len).collect())
    }
}

/// Lightweight folder node used to resolve parent folder paths and spec-managed collection types.
#[derive(Debug, Clone)]
pub struct FolderHierarchyNode {
    pub parent_folder_id: Option<Uuid>,
    pub name: String,
    pub grpc_url: Option<String>,
    pub swagger_url: Option<String>,
    pub settings: serde_json::Value,
}

fn has_non_empty_str(val: Option<&str>) -> bool {
    val.map(|s| !s.trim().is_empty()).unwrap_or(false)
}

#[must_use]
pub fn is_swagger_folder_node(
    folder_id: Uuid,
    folder: &FolderHierarchyNode,
    collection_settings: &serde_json::Value,
) -> bool {
    if has_non_empty_str(folder.swagger_url.as_deref()) {
        return true;
    }
    if has_non_empty_str(
        folder
            .settings
            .get("swagger_base_url")
            .and_then(|v| v.as_str()),
    ) {
        return true;
    }
    if let Some(src) = collection_settings
        .get("swagger_sources")
        .and_then(|v| v.as_object())
        .and_then(|sources| sources.get(&folder_id.to_string()))
    {
        if has_non_empty_str(src.get("swagger_url").and_then(|v| v.as_str()))
            || has_non_empty_str(src.get("base_url").and_then(|v| v.as_str()))
        {
            return true;
        }
    }
    false
}

#[must_use]
pub fn is_grpc_folder_node(
    folder_id: Uuid,
    folder: &FolderHierarchyNode,
    collection_settings: &serde_json::Value,
) -> bool {
    if has_non_empty_str(folder.grpc_url.as_deref()) {
        return true;
    }
    if let Some(src) = collection_settings
        .get("grpc_sources")
        .and_then(|v| v.as_object())
        .and_then(|sources| sources.get(&folder_id.to_string()))
    {
        if has_non_empty_str(src.get("server_address").and_then(|v| v.as_str())) {
            return true;
        }
    }
    false
}

/// Resolves the ordered parent folder path (root folder -> direct parent folder) for an endpoint.
/// Includes cycle protection so malformed parent references cannot loop infinitely.
#[must_use]
pub fn resolve_folder_path(
    folder_id: Option<Uuid>,
    folders: &HashMap<Uuid, FolderHierarchyNode>,
) -> Vec<String> {
    let Some(mut curr_id) = folder_id else {
        return Vec::new();
    };
    let mut visited = HashSet::new();
    let mut path = Vec::new();
    while visited.insert(curr_id) {
        let Some(node) = folders.get(&curr_id) else {
            break;
        };
        path.push(node.name.clone());
        match node.parent_folder_id {
            Some(parent_id) => curr_id = parent_id,
            None => break,
        }
    }
    path.reverse();
    path
}

/// Determines whether an endpoint's collection/folder ancestry represents a Swagger, gRPC, or Normal collection.
#[must_use]
#[allow(clippy::too_many_arguments)]
pub fn resolve_endpoint_collection_type(
    folder_id: Option<Uuid>,
    endpoint_protocol: Protocol,
    endpoint_config: &serde_json::Value,
    collection_settings: &serde_json::Value,
    folders: &HashMap<Uuid, FolderHierarchyNode>,
    collection_has_swagger_folder: bool,
    collection_has_grpc_folder: bool,
    collection_all_grpc: bool,
) -> CollectionType {
    if let Some(mut curr_id) = folder_id {
        let mut visited = HashSet::new();
        while visited.insert(curr_id) {
            let Some(node) = folders.get(&curr_id) else {
                break;
            };
            if is_swagger_folder_node(curr_id, node, collection_settings) {
                return CollectionType::Swagger;
            }
            if is_grpc_folder_node(curr_id, node, collection_settings) {
                return CollectionType::Grpc;
            }
            match node.parent_folder_id {
                Some(parent_id) => curr_id = parent_id,
                None => break,
            }
        }
    }

    if endpoint_config.get("specification").is_some_and(|v| !v.is_null()) {
        return CollectionType::Swagger;
    }

    if collection_has_swagger_folder && !collection_has_grpc_folder {
        return CollectionType::Swagger;
    }

    if (collection_has_grpc_folder && !collection_has_swagger_folder)
        || (collection_all_grpc && endpoint_protocol == Protocol::Grpc)
    {
        return CollectionType::Grpc;
    }

    CollectionType::Normal
}

#[must_use]
pub fn default_workflow_definition() -> serde_json::Value {
    serde_json::json!({
        "schema_version": 1,
        "nodes": [
            {
                "id": "node_start",
                "type": "start",
                "position": { "x": 80, "y": 160 },
                "data": {
                    "label": "Start",
                    "variables": [],
                    "stop_on_failure": true
                }
            }
        ],
        "edges": [],
        "variables": [],
        "settings": {
            "stop_on_failure": true,
            "animate_edges": true
        }
    })
}

pub fn validate_workflow_file_size(size_bytes: usize) -> Result<(), CoreError> {
    if size_bytes == 0 {
        return Err(CoreError::InvalidInput("file cannot be empty".into()));
    }
    if size_bytes > MAX_WORKFLOW_FILE_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "file size ({size_bytes} bytes) exceeds the maximum allowed size of {MAX_WORKFLOW_FILE_BYTES} bytes (512 KB)"
        )));
    }
    Ok(())
}

/// Extracts all unique `endpoint_id` UUIDs referenced by workflow graph nodes.
pub fn extract_referenced_endpoint_ids(
    definition: &serde_json::Value,
) -> Result<Vec<Uuid>, CoreError> {
    let Some(nodes) = definition.get("nodes").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };

    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for node in nodes {
        let endpoint_id_val = node
            .get("data")
            .and_then(|d| d.get("endpoint_id"))
            .or_else(|| node.get("endpoint_id"));

        if let Some(raw_id) = endpoint_id_val.and_then(|v| v.as_str()) {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed = Uuid::parse_str(trimmed).map_err(|_| {
                CoreError::InvalidInput(format!("invalid endpoint_id in workflow node: '{trimmed}'"))
            })?;
            if seen.insert(parsed) {
                ids.push(parsed);
            }
        }
    }
    Ok(ids)
}

/// Extracts all unique `workflow_file_id` UUIDs referenced anywhere in workflow node configs.
pub fn extract_referenced_file_ids(
    definition: &serde_json::Value,
) -> Result<Vec<Uuid>, CoreError> {
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    collect_file_ids_recursive(definition, &mut seen, &mut ids)?;
    Ok(ids)
}

fn collect_file_ids_recursive(
    value: &serde_json::Value,
    seen: &mut HashSet<Uuid>,
    out: &mut Vec<Uuid>,
) -> Result<(), CoreError> {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if k == "workflow_file_id" || k == "binary_file_id" || k == "file_id" {
                    if let Some(raw) = v.as_str() {
                        let trimmed = raw.trim();
                        if !trimmed.is_empty() {
                            let parsed = Uuid::parse_str(trimmed).map_err(|_| {
                                CoreError::InvalidInput(format!(
                                    "invalid workflow file id in workflow definition: '{trimmed}'"
                                ))
                            })?;
                            if seen.insert(parsed) {
                                out.push(parsed);
                            }
                        }
                    }
                } else {
                    collect_file_ids_recursive(v, seen, out)?;
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_file_ids_recursive(item, seen, out)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Remaps `workflow_file_id` / `file_id` references inside a workflow definition when duplicating a workflow.
#[must_use]
pub fn remap_definition_file_ids(
    definition: &serde_json::Value,
    id_map: &HashMap<Uuid, Uuid>,
) -> serde_json::Value {
    if id_map.is_empty() {
        return definition.clone();
    }
    remap_file_ids_recursive(definition, id_map)
}

fn remap_file_ids_recursive(
    value: &serde_json::Value,
    id_map: &HashMap<Uuid, Uuid>,
) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut next = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if (k == "workflow_file_id" || k == "binary_file_id" || k == "file_id")
                    && v.is_string()
                {
                    if let Some(mapped) = v
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s.trim()).ok())
                        .and_then(|old_id| id_map.get(&old_id))
                    {
                        next.insert(k.clone(), serde_json::Value::String(mapped.to_string()));
                        continue;
                    }
                }
                next.insert(k.clone(), remap_file_ids_recursive(v, id_map));
            }
            serde_json::Value::Object(next)
        }
        serde_json::Value::Array(arr) => serde_json::Value::Array(
            arr.iter()
                .map(|item| remap_file_ids_recursive(item, id_map))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateWorkflowDto {
    pub name: String,
    pub description: Option<String>,
    pub definition: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateWorkflowDto {
    pub name: Option<String>,
    pub description: Option<String>,
    pub definition: Option<serde_json::Value>,
    pub sort_order: Option<i32>,
    pub version: Option<i32>,
    /// Refuse the save (409) while the live collaboration room holds unsaved edits, and keep
    /// edits the room accepts while the save is in flight instead of resetting them away.
    /// Used by automated writers (MCP) that are not themselves in the room.
    #[serde(default)]
    pub collab_guard: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowSummary {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub name: String,
    pub description: String,
    pub sort_order: i32,
    pub version: i32,
    pub node_count: i64,
    pub protocols: Vec<String>,
    pub file_count: i64,
    pub last_run_status: Option<String>,
    pub last_run_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_version: Option<i32>,
    #[serde(default)]
    pub last_run_is_draft: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_by_name: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowDetailResponse {
    #[serde(flatten)]
    pub workflow: Workflow,
    pub files: Vec<WorkflowFileMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateWorkflowRunDto {
    pub mode: String,
    pub status: String,
    pub total_steps: i32,
    pub passed_assertions: i32,
    pub failed_assertions: i32,
    pub duration_ms: i32,
    pub summary: serde_json::Value,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub workflow_version: Option<i32>,
    #[serde(default)]
    pub workflow_is_draft: Option<bool>,
    #[serde(default)]
    pub environment_id: Option<Uuid>,
    #[serde(default)]
    pub environment_name: Option<String>,
    #[serde(default)]
    pub client_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceEndpointSummary {
    pub id: Uuid,
    pub collection_id: Uuid,
    pub collection_name: String,
    #[serde(default)]
    pub collection_type: CollectionType,
    pub folder_id: Option<Uuid>,
    #[serde(default)]
    pub folder_path: Vec<String>,
    pub name: String,
    pub protocol: Protocol,
    pub config: serde_json::Value,
    pub sort_order: i32,
    pub version: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

// WebSocket Event DTO
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct PresenceUserLocation {
    pub location_type: String, // "http", "grpc", "fix", "workflow", "settings", "workspace_settings", "members", "environments", "collection_settings", "folder_settings", "idle"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PresenceUser {
    pub user_id: Uuid,
    pub name: String,
    pub email: String,
    pub avatar: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_location: Option<PresenceUserLocation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum PresenceEvent {
    Join {
        workspace_id: Uuid,
        user: PresenceUser,
    },
    Leave {
        workspace_id: Uuid,
        user_id: Uuid,
    },
    Update {
        workspace_id: Uuid,
        user: PresenceUser,
    },
    Notification {
        workspace_id: Uuid,
        notification: serde_json::Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsSyncEvent {
    pub workspace_id: Uuid,
    pub entity: String, // "collection", "folder", "endpoint", "environment", "variable", "member", "saved_response"
    pub action: String, // "create", "update", "delete"
    pub entity_id: Uuid,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_dtos_tell_an_explicit_null_from_an_omitted_field() {
        let moved: UpdateFolderDto = serde_json::from_str(r#"{"parent_folder_id": null, "grpc_url": null}"#).expect("dto");
        assert_eq!(moved.parent_folder_id, Some(None));
        assert_eq!(moved.grpc_url, Some(None));
        assert_eq!(moved.swagger_url, None);
        let renamed: UpdateFolderDto = serde_json::from_str(r#"{"name": "x"}"#).expect("dto");
        assert_eq!(renamed.parent_folder_id, None);
        let endpoint: UpdateEndpointDto = serde_json::from_str(r#"{"folder_id": null}"#).expect("dto");
        assert_eq!(endpoint.folder_id, Some(None));
        let untouched: UpdateEndpointDto = serde_json::from_str("{}").expect("dto");
        assert_eq!(untouched.folder_id, None);
    }

    #[test]
    fn workflow_version_only_bumps_on_content_change() {
        let saved = serde_json::json!({
            "schema_version": 1,
            "nodes": [{"id": "n1", "type": "start", "position": {"x": 10.0, "y": 20.0}, "data": {"label": "Start"}}],
            "edges": [],
            "settings": {"stop_on_failure": true}
        });
        // Same content, different key order, volatile fields, sub-pixel position, nulls
        let same = serde_json::json!({
            "settings": {"stop_on_failure": true},
            "edges": [],
            "viewport": {"x": 4, "y": 2, "zoom": 1.2},
            "nodes": [{"data": {"label": "Start"}, "selected": true, "position": {"y": 20.3, "x": 9.8},
                       "type": "start", "id": "n1", "measured": {"width": 200}, "width": null}],
            "schema_version": 1
        });
        assert!(!workflow_content_changed("WF", "d", &saved, " WF ", "d ", &same));
        assert_eq!(next_workflow_version(4, false), 4);

        let moved = serde_json::json!({
            "schema_version": 1,
            "nodes": [{"id": "n1", "type": "start", "position": {"x": 60.0, "y": 20.0}, "data": {"label": "Start"}}],
            "edges": [],
            "settings": {"stop_on_failure": true}
        });
        assert!(workflow_content_changed("WF", "d", &saved, "WF", "d", &moved));
        assert!(workflow_content_changed("WF", "d", &saved, "WF2", "d", &saved));
        assert!(workflow_content_changed("WF", "d", &saved, "WF", "other", &saved));
        assert_eq!(next_workflow_version(4, true), 5);
        assert_eq!(next_workflow_version(i32::MAX, true), i32::MAX);
    }
    use chrono::TimeZone;

    #[test]
    fn test_invitation_expiry_resolution() {
        let now = Utc.with_ymd_and_hms(2026, 10, 27, 12, 0, 0).unwrap();

        // 1. Default (omitted) -> 7 days
        let dto: CreateInvitationDto = serde_json::from_str(r#"{"role":"developer"}"#).unwrap();
        assert_eq!(dto.resolve_expiry(now).unwrap(), Some(now + Duration::days(7)));

        // 2. Explicit null -> indefinite
        let dto: CreateInvitationDto = serde_json::from_str(r#"{"role":"developer","expires_at":null}"#).unwrap();
        assert_eq!(dto.resolve_expiry(now).unwrap(), None);

        // 3. never_expires: true -> indefinite
        let dto: CreateInvitationDto = serde_json::from_str(r#"{"role":"developer","never_expires":true}"#).unwrap();
        assert_eq!(dto.resolve_expiry(now).unwrap(), None);

        // 4. Specific future date
        let future = Utc.with_ymd_and_hms(2026, 11, 15, 0, 0, 0).unwrap();
        let dto: CreateInvitationDto = serde_json::from_str(
            r#"{"role":"developer","expires_at":"2026-11-15T00:00:00Z"}"#
        ).unwrap();
        assert_eq!(dto.resolve_expiry(now).unwrap(), Some(future));

        // 5. Past date -> Err
        let past = r#"{"role":"developer","expires_at":"2026-10-20T00:00:00Z"}"#;
        let dto: CreateInvitationDto = serde_json::from_str(past).unwrap();
        assert!(dto.resolve_expiry(now).is_err());

        // 6. expires_in_days
        let dto: CreateInvitationDto = serde_json::from_str(r#"{"role":"developer","expires_in_days":14}"#).unwrap();
        assert_eq!(dto.resolve_expiry(now).unwrap(), Some(now + Duration::days(14)));
    }

    #[test]
    fn test_presence_user_location_serialization() {
        let user_id = Uuid::new_v4();
        let endpoint_id = Uuid::new_v4();

        // 1. Without current location (backward compat)
        let json_without = format!(
            r#"{{"user_id":"{}","name":"Alice","email":"alice@example.com","avatar":"bottts:alice"}}"#,
            user_id
        );
        let user: PresenceUser = serde_json::from_str(&json_without).unwrap();
        assert_eq!(user.current_location, None);

        // 2. With HTTP location
        let user_with_loc = PresenceUser {
            user_id,
            name: "Alice".into(),
            email: "alice@example.com".into(),
            avatar: "bottts:alice".into(),
            current_location: Some(PresenceUserLocation {
                location_type: "http".into(),
                endpoint_id: Some(endpoint_id),
                workflow_id: None,
                name: Some("List Users".into()),
                method: Some("GET".into()),
            }),
        };
        let serialized = serde_json::to_string(&user_with_loc).unwrap();
        assert!(serialized.contains("location_type"));
        assert!(serialized.contains("List Users"));

        let deserialized: PresenceUser = serde_json::from_str(&serialized).unwrap();
        assert_eq!(deserialized, user_with_loc);
    }

    #[test]
    fn test_workflow_file_size_validation() {
        assert!(validate_workflow_file_size(0).is_err());
        assert!(validate_workflow_file_size(1).is_ok());
        assert!(validate_workflow_file_size(MAX_WORKFLOW_FILE_BYTES).is_ok());
        assert!(validate_workflow_file_size(MAX_WORKFLOW_FILE_BYTES + 1).is_err());
    }

    #[test]
    fn test_extract_and_remap_workflow_references() {
        let ep1 = Uuid::new_v4();
        let ep2 = Uuid::new_v4();
        let f1 = Uuid::new_v4();
        let f2 = Uuid::new_v4();
        let new_f1 = Uuid::new_v4();

        let def = serde_json::json!({
            "nodes": [
                { "id": "n1", "type": "http_request", "data": { "endpoint_id": ep1.to_string(), "multipart_files": [{ "workflow_file_id": f1.to_string() }] } },
                { "id": "n2", "type": "grpc_unary", "data": { "endpoint_id": ep2.to_string() } },
                { "id": "n3", "type": "http_request", "data": { "endpoint_id": ep1.to_string() } },
                { "id": "n4", "type": "file_asset", "data": { "workflow_file_id": f2.to_string() } }
            ]
        });

        let endpoints = extract_referenced_endpoint_ids(&def).unwrap();
        assert_eq!(endpoints, vec![ep1, ep2]);

        let files = extract_referenced_file_ids(&def).unwrap();
        assert_eq!(files, vec![f1, f2]);

        let mut map = HashMap::new();
        map.insert(f1, new_f1);
        let remapped = remap_definition_file_ids(&def, &map);
        let remapped_files = extract_referenced_file_ids(&remapped).unwrap();
        assert_eq!(remapped_files, vec![new_f1, f2]);

        let invalid_def = serde_json::json!({
            "nodes": [{ "id": "bad", "type": "http_request", "data": { "endpoint_id": "not-a-uuid" } }]
        });
        assert!(extract_referenced_endpoint_ids(&invalid_def).is_err());
    }

    #[test]
    fn test_workflow_definition_supports_redesigned_nodes_sizes_overrides_and_standalone_http() {
        let ep1 = Uuid::new_v4();
        let def = serde_json::json!({
            "schema_version": 1,
            "nodes": [
                {
                    "id": "n_start",
                    "type": "start",
                    "position": { "x": 60, "y": 180 },
                    "width": 256,
                    "height": 120,
                    "data": { "label": "Start", "trigger_type": "manual", "variables": [] }
                },
                {
                    "id": "n_standalone",
                    "type": "http_request",
                    "position": { "x": 380, "y": 180 },
                    "width": 320,
                    "height": 240,
                    "data": {
                        "label": "Standalone Echo",
                        "override_method": "POST",
                        "override_url": "https://httpbin.org/post",
                        "pre_script_mode": "override",
                        "override_pre_script": "console.log('pre');",
                        "post_script_mode": "disable"
                    }
                },
                {
                    "id": "n_bound",
                    "type": "http_request",
                    "position": { "x": 380, "y": 460 },
                    "data": { "label": "Bound HTTP", "endpoint_id": ep1.to_string() }
                },
                {
                    "id": "n_eval",
                    "type": "evaluate",
                    "position": { "x": 750, "y": 180 },
                    "width": 440,
                    "height": 340,
                    "data": { "label": "Evaluate", "evaluate_language": "ts", "evaluate_script": "pm.test('ok', () => {});" }
                },
                {
                    "id": "n_disp",
                    "type": "display",
                    "position": { "x": 1240, "y": 180 },
                    "width": 340,
                    "height": 230,
                    "data": { "label": "Display", "display_format": "auto" }
                },
                {
                    "id": "n_note",
                    "type": "note",
                    "position": { "x": 60, "y": 420 },
                    "width": 260,
                    "height": 140,
                    "data": { "label": "Note", "note_text": "Docs" }
                }
            ],
            "edges": [
                { "id": "e1", "source": "n_start", "target": "n_standalone", "sourceHandle": "next", "targetHandle": "in" },
                { "id": "e2", "source": "n_standalone", "target": "n_eval", "sourceHandle": "success", "targetHandle": "in" },
                { "id": "e3", "source": "n_eval", "target": "n_disp", "sourceHandle": "tests", "targetHandle": "in" }
            ]
        });

        let endpoints = extract_referenced_endpoint_ids(&def).unwrap();
        assert_eq!(endpoints, vec![ep1]);
        let files = extract_referenced_file_ids(&def).unwrap();
        assert!(files.is_empty());
    }

    #[test]
    fn test_workflow_run_metadata_helpers() {
        assert_eq!(resolve_workflow_run_version(Some(4), 6), 4);
        assert_eq!(resolve_workflow_run_version(Some(0), 6), 6);
        assert_eq!(resolve_workflow_run_version(Some(-1), 6), 6);
        assert_eq!(resolve_workflow_run_version(None, 3), 3);
        assert_eq!(resolve_workflow_run_version(None, 0), 1);

        assert_eq!(normalize_optional_run_label(None, 64), None);
        assert_eq!(normalize_optional_run_label(Some("   "), 64), None);
        assert_eq!(
            normalize_optional_run_label(Some("  Staging  "), 64),
            Some("Staging".to_string())
        );
        assert_eq!(
            normalize_optional_run_label(Some("abcdef"), 4),
            Some("abcd".to_string())
        );
    }

    #[test]
    fn test_resolve_folder_path_and_cycle_guard() {
        let root_id = Uuid::new_v4();
        let mid_id = Uuid::new_v4();
        let leaf_id = Uuid::new_v4();
        let cyc_a = Uuid::new_v4();
        let cyc_b = Uuid::new_v4();

        let mut folders = HashMap::new();
        folders.insert(
            root_id,
            FolderHierarchyNode {
                parent_folder_id: None,
                name: "Manager".into(),
                grpc_url: None,
                swagger_url: Some("http://localhost/swagger.json".into()),
                settings: serde_json::json!({}),
            },
        );
        folders.insert(
            mid_id,
            FolderHierarchyNode {
                parent_folder_id: Some(root_id),
                name: "Auth".into(),
                grpc_url: None,
                swagger_url: None,
                settings: serde_json::json!({}),
            },
        );
        folders.insert(
            leaf_id,
            FolderHierarchyNode {
                parent_folder_id: Some(mid_id),
                name: "Sessions".into(),
                grpc_url: None,
                swagger_url: None,
                settings: serde_json::json!({}),
            },
        );
        folders.insert(
            cyc_a,
            FolderHierarchyNode {
                parent_folder_id: Some(cyc_b),
                name: "A".into(),
                grpc_url: None,
                swagger_url: None,
                settings: serde_json::json!({}),
            },
        );
        folders.insert(
            cyc_b,
            FolderHierarchyNode {
                parent_folder_id: Some(cyc_a),
                name: "B".into(),
                grpc_url: None,
                swagger_url: None,
                settings: serde_json::json!({}),
            },
        );

        assert!(resolve_folder_path(None, &folders).is_empty());
        assert_eq!(resolve_folder_path(Some(root_id), &folders), vec!["Manager"]);
        assert_eq!(
            resolve_folder_path(Some(leaf_id), &folders),
            vec!["Manager", "Auth", "Sessions"]
        );
        // Cycle guard terminates cleanly without infinite loop
        assert_eq!(resolve_folder_path(Some(cyc_a), &folders), vec!["B", "A"]);

        // Inherited swagger type via root folder
        let swagger_type = resolve_endpoint_collection_type(
            Some(leaf_id),
            Protocol::Http,
            &serde_json::json!({}),
            &serde_json::json!({}),
            &folders,
            true,
            false,
            false,
        );
        assert_eq!(swagger_type, CollectionType::Swagger);

        // Pure gRPC collection without reflection folder still classifies as Grpc
        let grpc_type = resolve_endpoint_collection_type(
            None,
            Protocol::Grpc,
            &serde_json::json!({}),
            &serde_json::json!({}),
            &folders,
            false,
            false,
            true,
        );
        assert_eq!(grpc_type, CollectionType::Grpc);

        // Normal HTTP collection classifies as Normal
        let normal_type = resolve_endpoint_collection_type(
            None,
            Protocol::Http,
            &serde_json::json!({}),
            &serde_json::json!({}),
            &folders,
            false,
            false,
            false,
        );
        assert_eq!(normal_type, CollectionType::Normal);
    }

    #[test]
    fn invitation_code_validation() {
        assert_eq!(normalize_invitation_code("  team-2026_A  ").unwrap(), "team-2026_A");
        assert!(normalize_invitation_code("short").is_err());
        assert!(normalize_invitation_code("has space inside").is_err());
        assert!(normalize_invitation_code("emoji🙂code").is_err());
        assert!(normalize_invitation_code(&"a".repeat(65)).is_err());
        assert!(normalize_invitation_code(&"f".repeat(64)).is_ok(), "generated hex codes stay valid");
    }

    #[test]
    fn create_invitation_custom_code() {
        let dto: CreateInvitationDto = serde_json::from_str(r#"{"role":"developer"}"#).unwrap();
        assert_eq!(dto.custom_code().unwrap(), None);
        let dto: CreateInvitationDto =
            serde_json::from_str(r#"{"role":"developer","code":"   "}"#).unwrap();
        assert_eq!(dto.custom_code().unwrap(), None);
        let dto: CreateInvitationDto =
            serde_json::from_str(r#"{"role":"developer","code":" nutrade-qa "}"#).unwrap();
        assert_eq!(dto.custom_code().unwrap(), Some("nutrade-qa".into()));
        let dto: CreateInvitationDto =
            serde_json::from_str(r#"{"role":"developer","code":"bad code"}"#).unwrap();
        assert!(dto.custom_code().is_err());
    }

    #[test]
    fn update_invitation_resolve() {
        let now = Utc::now();
        let parse = |s: &str| serde_json::from_str::<UpdateInvitationDto>(s).unwrap();

        // Nothing to change.
        assert!(parse("{}").resolve(now).is_err());
        assert!(parse(r#"{"code":"  "}"#).resolve(now).is_err());
        assert!(parse(r#"{"never_expires":false}"#).resolve(now).is_err());

        // Code only (trimmed + validated).
        let edit = parse(r#"{"code":" team-2027 "}"#).resolve(now).unwrap();
        assert_eq!(edit, InvitationEdit { code: Some("team-2027".into()), expires_at: None });
        assert!(parse(r#"{"code":"bad code"}"#).resolve(now).is_err());
        assert!(parse(r#"{"code":"short"}"#).resolve(now).is_err());

        // Expiry only.
        let edit = parse(r#"{"never_expires":true}"#).resolve(now).unwrap();
        assert_eq!(edit.expires_at, Some(None));
        let edit = parse(r#"{"expires_at":null}"#).resolve(now).unwrap();
        assert_eq!(edit.expires_at, Some(None));
        let edit = parse(r#"{"expires_at":"2099-01-01T00:00:00Z"}"#).resolve(now).unwrap();
        assert!(matches!(edit.expires_at, Some(Some(_))));
        assert!(parse(r#"{"expires_at":"2020-01-01T00:00:00Z"}"#).resolve(now).is_err());
        // never_expires wins over a date.
        let edit = parse(r#"{"never_expires":true,"expires_at":"2020-01-01T00:00:00Z"}"#)
            .resolve(now)
            .unwrap();
        assert_eq!(edit.expires_at, Some(None));

        // Both at once.
        let edit = parse(r#"{"code":"team-2027","expires_at":"2099-01-01T00:00:00Z"}"#)
            .resolve(now)
            .unwrap();
        assert!(edit.code.is_some() && edit.expires_at.is_some());
    }

    #[test]
    fn invitation_state_derivation() {
        let now = Utc::now();
        let past = Some(now - Duration::days(1));
        let future = Some(now + Duration::days(1));
        use InvitationStatus as S;
        assert_eq!(InvitationState::derive(S::Pending, None, now), InvitationState::Active);
        assert_eq!(InvitationState::derive(S::Pending, future, now), InvitationState::Active);
        assert_eq!(InvitationState::derive(S::Pending, past, now), InvitationState::Expired);
        assert_eq!(InvitationState::derive(S::Pending, Some(now), now), InvitationState::Expired);
        assert_eq!(InvitationState::derive(S::Revoked, future, now), InvitationState::Revoked);
        assert_eq!(InvitationState::derive(S::Revoked, past, now), InvitationState::Revoked);
        assert_eq!(InvitationState::derive(S::Accepted, None, now), InvitationState::Used);
        assert!(InvitationState::Active.is_editable());
        assert!(InvitationState::Expired.is_editable());
        assert!(!InvitationState::Revoked.is_editable());
        assert!(!InvitationState::Used.is_editable());
        assert_eq!(InvitationStatus::from_str_opt("PENDING"), Some(S::Pending));
        assert_eq!(InvitationStatus::from_str_opt("nope"), None);
    }

    #[test]
    fn invitation_response_defaults_for_old_servers() {
        let raw = r#"{"id":"00000000-0000-0000-0000-000000000001","workspace_id":"00000000-0000-0000-0000-000000000002","token":null,"role":"developer","inviter_id":"00000000-0000-0000-0000-000000000003","expires_at":null,"status":"pending","created_at":"2026-01-01T00:00:00Z"}"#;
        let inv: InvitationResponse = serde_json::from_str(raw).unwrap();
        assert_eq!(inv.state, InvitationState::Active);
        assert_eq!(inv.use_count, 0);
        assert!(inv.last_used_at.is_none());
    }
}

/// Body of `POST /workspaces/{workspace_id}/import`: everything a file brings in, created
/// together or not at all.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ImportDto {
    #[serde(default)]
    pub collections: Vec<ImportCollectionDto>,
    #[serde(default)]
    pub environments: Vec<ImportEnvironmentDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportCollectionDto {
    pub name: String,
    pub settings: Option<serde_json::Value>,
    #[serde(default)]
    pub folders: Vec<ImportFolderDto>,
    #[serde(default)]
    pub endpoints: Vec<ImportEndpointDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportFolderDto {
    /// Identifies the folder inside this collection of this request only.
    pub key: u32,
    /// `key` of the folder it is in.
    pub parent: Option<u32>,
    pub name: String,
    pub grpc_url: Option<String>,
    pub swagger_url: Option<String>,
    pub settings: Option<serde_json::Value>,
    #[serde(default)]
    pub sort_order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportEndpointDto {
    /// `key` of the folder it is in.
    pub folder: Option<u32>,
    pub name: String,
    pub protocol: String,
    pub config: serde_json::Value,
    #[serde(default)]
    pub sort_order: i32,
    pub example: Option<ImportExampleDto>,
}

/// Becomes the endpoint's saved response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportExampleDto {
    pub status_code: i32,
    #[serde(default)]
    pub headers: serde_json::Value,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub response_time_ms: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportEnvironmentDto {
    pub name: String,
    #[serde(default)]
    pub variables: Vec<CreateVariableDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportResponse {
    /// In the order they were sent.
    pub collections: Vec<ImportedCollection>,
    pub environments: Vec<ImportedItem>,
    pub counts: ImportCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportedCollection {
    pub id: Uuid,
    /// Differs from the name sent when that one was taken.
    pub name: String,
    /// In the order they were sent.
    pub endpoint_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportedItem {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ImportCounts {
    pub collections: usize,
    pub folders: usize,
    pub endpoints: usize,
    pub examples: usize,
    pub environments: usize,
    pub variables: usize,
}
