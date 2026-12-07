use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use crate::collab::CollabHub;
use chrono::Utc;
use rust_core::dto::{PresenceEvent, PresenceUser, ServerTwoFactorConfig, WsSyncEvent};
use sqlx::PgPool;
use tokio::sync::{broadcast, RwLock};
use uuid::Uuid;

/// Broadcast when one or more authenticated sessions are deleted so established
/// WebSockets bound to those exact session IDs terminate immediately without
/// affecting sessions created after the commit.
#[derive(Clone, Debug)]
pub struct SessionRevocationEvent {
    pub session_ids: Vec<Uuid>,
}

impl SessionRevocationEvent {
    pub fn single(session_id: Uuid) -> Self {
        Self {
            session_ids: vec![session_id],
        }
    }

    pub fn from_ids(session_ids: Vec<Uuid>) -> Self {
        Self { session_ids }
    }

    pub fn affects(&self, session_id: Uuid) -> bool {
        self.session_ids.contains(&session_id)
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
