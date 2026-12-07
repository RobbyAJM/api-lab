use std::collections::HashMap;
use std::sync::Arc;
use crate::collab::CollabHub;
use rust_core::dto::{PresenceEvent, PresenceUser, ServerTwoFactorConfig, WsSyncEvent};
use sqlx::PgPool;
use tokio::sync::{broadcast, RwLock};
use uuid::Uuid;

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub encryption_key: String,
    pub two_factor_config: ServerTwoFactorConfig,
    pub tx_ws: broadcast::Sender<WsSyncEvent>,
    pub tx_presence: broadcast::Sender<PresenceEvent>,
    pub presence: Arc<RwLock<HashMap<Uuid, HashMap<Uuid, PresenceUser>>>>,
    /// Real-time collaborative workflow editing rooms.
    pub collab: Arc<CollabHub>,
}

pub type SharedState = Arc<AppState>;
