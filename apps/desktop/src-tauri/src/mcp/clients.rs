//! The MCP clients connected right now, so the app can tell them when lists change
//! (`notifications/tools/list_changed`, `notifications/resources/list_changed`).

use std::sync::{Mutex, MutexGuard};

use rmcp::service::{Peer, RoleServer};

/// Peers that finished `initialize`. Closed ones are dropped whenever the list is read.
#[derive(Default)]
pub struct Clients {
    peers: Mutex<Vec<Peer<RoleServer>>>,
}

/// Which list changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListChange {
    Tools,
    Resources,
}

impl Clients {
    pub fn add(&self, peer: Peer<RoleServer>) {
        let mut peers = self.lock();
        peers.retain(|p| !p.is_transport_closed());
        peers.push(peer);
    }

    /// Connected clients.
    #[must_use]
    pub fn count(&self) -> usize {
        self.live().len()
    }

    fn live(&self) -> Vec<Peer<RoleServer>> {
        let mut peers = self.lock();
        peers.retain(|p| !p.is_transport_closed());
        peers.clone()
    }

    /// Tells every connected client; returns how many got it. The lock is not held while
    /// sending.
    pub async fn notify(&self, change: ListChange) -> usize {
        let mut sent = 0;
        for peer in self.live() {
            let result = match change {
                ListChange::Tools => peer.notify_tool_list_changed().await,
                ListChange::Resources => peer.notify_resource_list_changed().await,
            };
            match result {
                Ok(()) => sent += 1,
                Err(error) => tracing::debug!(target: "mcp", %error, ?change, "could not notify an MCP client"),
            }
        }
        sent
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Peer<RoleServer>>> {
        self.peers.lock().unwrap_or_else(|e| e.into_inner())
    }
}
