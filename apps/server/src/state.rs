use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use crate::collab::CollabHub;
use chrono::Utc;
use rust_core::dto::{PresenceEvent, PresenceUser, ServerTwoFactorConfig, WsSyncEvent};
use sqlx::PgPool;
use tokio::sync::{broadcast, RwLock};
use uuid::Uuid;

/// Broadcast when authenticated sessions are revoked so established WebSockets
/// can terminate immediately without waiting for the next workspace event.
#[derive(Clone, Debug)]
pub enum SessionRevocationEvent {
    /// All sessions for `user_id` except `keep_session_id` were revoked (e.g., 2FA enrollment).
    UserSessionsExcept { user_id: Uuid, keep_session_id: Uuid },
    /// All sessions for `user_id` were revoked (e.g., password reset).
    AllUserSessions { user_id: Uuid },
    /// A single session was revoked (e.g., logout).
    SingleSession { session_id: Uuid },
}

impl SessionRevocationEvent {
    pub fn affects(&self, user_id: Uuid, session_id: Uuid) -> bool {
        match *self {
            Self::UserSessionsExcept {
                user_id: uid,
                keep_session_id,
            } => uid == user_id && session_id != keep_session_id,
            Self::AllUserSessions { user_id: uid } => uid == user_id,
            Self::SingleSession { session_id: sid } => sid == session_id,
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub encryption_key: String,
    pub two_factor_config: ServerTwoFactorConfig,
    /// Optional injectable Unix-seconds clock used by TOTP verification in tests.
    /// Production always leaves this `None` and reads `Utc::now()`.
    pub totp_clock_override: Option<Arc<AtomicU64>>,
    pub tx_ws: broadcast::Sender<WsSyncEvent>,
    pub tx_presence: broadcast::Sender<PresenceEvent>,
    pub tx_session_revoked: broadcast::Sender<SessionRevocationEvent>,
    pub presence: Arc<RwLock<HashMap<Uuid, HashMap<Uuid, PresenceUser>>>>,
    /// Real-time collaborative workflow editing rooms.
    pub collab: Arc<CollabHub>,
}

impl AppState {
    pub fn unix_now_secs(&self) -> u64 {
        self.totp_clock_override
            .as_ref()
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or_else(|| Utc::now().timestamp().max(0) as u64)
    }
}

pub type SharedState = Arc<AppState>;
