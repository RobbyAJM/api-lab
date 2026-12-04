//! In-memory rooms for real-time collaborative workflow editing.
//!
//! One [`Room`] per open workflow. All room state lives behind a `std::sync::Mutex` that is only
//! ever held for synchronous work (apply ops, bump `seq`, push to the broadcast channel), never
//! across an `.await`. Broadcasting while holding the lock guarantees that every subscriber
//! observes messages in exactly `seq` order, which is what makes op application deterministic.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rust_core::collab::{
    apply_ops, decode_client_message, encode_server_message, normalize_definition,
    validate_batch, CollabActivity, CollabClientMessage, CollabError, CollabParticipant, CollabServerMessage, CursorPosition, WorkflowOp, COLLAB_PROTOCOL_VERSION,
    MIN_CURSOR_INTERVAL_MS,
};
use serde_json::Value;
use tokio::sync::broadcast;
use uuid::Uuid;

const ROOM_CHANNEL_CAPACITY: usize = 1024;

/// A pre-serialized frame fanned out to every session of a room.
#[derive(Debug, Clone)]
pub struct Outbound {
    /// Session that caused the frame, if any.
    pub origin: Option<Uuid>,
    /// Whether the origin session should also receive the frame.
    pub echo: bool,
    pub payload: Arc<str>,
}

impl Outbound {
    /// Whether this frame should be delivered to `session_id`.
    #[must_use]
    pub fn is_for(&self, session_id: Uuid) -> bool {
        self.echo || self.origin != Some(session_id)
    }
}

/// Work to run after the last participant left a room with unsaved collaborative edits.
#[derive(Debug, Clone, PartialEq)]
pub struct PersistJob {
    pub workflow_id: Uuid,
    pub workspace_id: Uuid,
    pub expected_version: i32,
    pub definition: Value,
}

#[derive(Debug)]
struct RoomState {
    definition: Value,
    version: i32,
    seq: u64,
    participants: HashMap<Uuid, CollabParticipant>,
    /// Users whose ops changed the definition since the last save.
    editors_since_save: HashSet<Uuid>,
    last_cursor_at: HashMap<Uuid, Instant>,
    closed: bool,
}

#[derive(Debug)]
pub struct Room {
    pub workflow_id: Uuid,
    pub workspace_id: Uuid,
    tx: broadcast::Sender<Outbound>,
    state: Mutex<RoomState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitError {
    RoomClosed,
    Invalid(String),
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A poisoned room only means another session panicked mid-update; the JSON state is still
    // structurally valid, so keep serving instead of cascading the panic.
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Room {
    fn new(workflow_id: Uuid, workspace_id: Uuid, mut definition: Value, version: i32) -> Self {
        normalize_definition(&mut definition);
        let (tx, _) = broadcast::channel(ROOM_CHANNEL_CAPACITY);
        Self {
            workflow_id,
            workspace_id,
            tx,
            state: Mutex::new(RoomState {
                definition,
                version,
                seq: 0,
                participants: HashMap::new(),
                editors_since_save: HashSet::new(),
                last_cursor_at: HashMap::new(),
                closed: false,
            }),
        }
    }

    fn broadcast(&self, origin: Option<Uuid>, echo: bool, msg: &CollabServerMessage) {
        match encode_server_message(msg) {
            Ok(text) => {
                // No receivers is fine: the room may be momentarily empty.
                let _ = self.tx.send(Outbound { origin, echo, payload: Arc::from(text) });
            }
            Err(err) => tracing::error!("failed to encode collab message: {err}"),
        }
    }

    /// Full state snapshot for (re)synchronising a client.
    #[must_use]
    pub fn snapshot(&self, reason: &str) -> CollabServerMessage {
        let st = lock(&self.state);
        CollabServerMessage::Snapshot {
            seq: st.seq,
            version: st.version,
            definition: st.definition.clone(),
            reason: reason.to_string(),
        }
    }

    #[must_use]
    pub fn participants(&self) -> Vec<CollabParticipant> {
        let st = lock(&self.state);
        sorted_participants(&st)
    }

    #[must_use]
    pub fn seq(&self) -> u64 {
        lock(&self.state).seq
    }

    #[must_use]
    pub fn definition(&self) -> Value {
        lock(&self.state).definition.clone()
    }

    /// Sequences and applies an op batch, then broadcasts it to everyone (author included).
    pub fn submit_ops(
        &self,
        session_id: Uuid,
        batch_id: &str,
        ops: Vec<WorkflowOp>,
    ) -> Result<u64, SubmitError> {
        validate_batch(&ops).map_err(|e| SubmitError::Invalid(e.to_string()))?;
        let mut st = lock(&self.state);
        if st.closed {
            return Err(SubmitError::RoomClosed);
        }
        let Some(user_id) = st.participants.get(&session_id).map(|p| p.user_id) else {
            return Err(SubmitError::Invalid("session is not in this room".into()));
        };
        if apply_ops(&mut st.definition, &ops) > 0 {
            st.editors_since_save.insert(user_id);
        }
        st.seq += 1;
        let seq = st.seq;
        self.broadcast(
            Some(session_id),
            true,
            &CollabServerMessage::Ops {
                seq,
                session_id,
                user_id,
                batch_id: batch_id.to_string(),
                ops,
            },
        );
        Ok(seq)
    }

    /// Relays a cursor update unless the session is sending faster than the throttle allows.
    /// Returns whether the update was relayed.
    pub fn update_cursor(&self, session_id: Uuid, position: Option<CursorPosition>, now: Instant) -> bool {
        let mut st = lock(&self.state);
        let Some(user_id) = st.participants.get(&session_id).map(|p| p.user_id) else {
            return false;
        };
        // Hiding the cursor is never throttled so a stale pointer can't linger.
        if position.is_some() {
            if let Some(prev) = st.last_cursor_at.get(&session_id) {
                if now.saturating_duration_since(*prev) < Duration::from_millis(MIN_CURSOR_INTERVAL_MS) {
                    return false;
                }
            }
        }
        st.last_cursor_at.insert(session_id, now);
        if let Some(p) = st.participants.get_mut(&session_id) {
            p.cursor = position;
        }
        self.broadcast(
            Some(session_id),
            false,
            &CollabServerMessage::Cursor { session_id, user_id, position },
        );
        true
    }

    pub fn update_activity(&self, session_id: Uuid, activity: Option<CollabActivity>) {
        let mut st = lock(&self.state);
        let Some(p) = st.participants.get_mut(&session_id) else {
            return;
        };
        if p.activity == activity {
            return;
        }
        p.activity = activity;
        let participant = p.clone();
        self.broadcast(
            Some(session_id),
            false,
            &CollabServerMessage::ParticipantUpdated { participant },
        );
    }

    /// Dispatches one client text frame. Returns a direct reply for the sender, if any;
    /// everything meant for other participants goes through the room broadcast.
    pub fn handle_client_text(
        &self,
        session_id: Uuid,
        text: &str,
        now: Instant,
    ) -> Option<CollabServerMessage> {
        let msg = match decode_client_message(text) {
            Ok(msg) => msg,
            Err(CollabError::InvalidOp(reason)) | Err(CollabError::Malformed(reason)) => {
                // Surface a rejected batch by id when we can still read it.
                let batch_id = serde_json::from_str::<Value>(text)
                    .ok()
                    .and_then(|v| v.get("batch_id").and_then(Value::as_str).map(str::to_string));
                return Some(match batch_id {
                    Some(batch_id) => CollabServerMessage::Rejected { batch_id, reason },
                    None => CollabServerMessage::Error { message: reason },
                });
            }
            Err(err) => return Some(CollabServerMessage::Error { message: err.to_string() }),
        };
        match msg {
            CollabClientMessage::Ops { batch_id, ops } => {
                match self.submit_ops(session_id, &batch_id, ops) {
                    Ok(_) => None,
                    Err(SubmitError::Invalid(reason)) => {
                        Some(CollabServerMessage::Rejected { batch_id, reason })
                    }
                    Err(SubmitError::RoomClosed) => Some(CollabServerMessage::Error {
                        message: "room closed".into(),
                    }),
                }
            }
            CollabClientMessage::Cursor { position } => {
                self.update_cursor(session_id, position, now);
                None
            }
            CollabClientMessage::Activity { activity } => {
                self.update_activity(session_id, activity);
                None
            }
            CollabClientMessage::Resync => Some(self.snapshot("resync")),
            CollabClientMessage::Ping => Some(CollabServerMessage::Pong),
        }
    }

    /// Records a save done through the REST save path and tells every client.
    pub fn mark_saved(&self, version: i32, saved_definition: &Value) {
        let mut st = lock(&self.state);
        if st.closed {
            return;
        }
        st.version = version;
        st.editors_since_save.clear();
        st.seq += 1;
        let seq = st.seq;
        let mut saved = saved_definition.clone();
        normalize_definition(&mut saved);
        if saved != st.definition {
            // Someone saved a definition that differs from the live room state (e.g. a client
            // that was offline). The save is authoritative: reset everyone onto it.
            st.definition = saved;
            let msg = CollabServerMessage::Snapshot {
                seq,
                version,
                definition: st.definition.clone(),
                reason: "saved".into(),
            };
            self.broadcast(None, true, &msg);
        } else {
            self.broadcast(None, true, &CollabServerMessage::Saved { seq, version });
        }
    }
}

fn sorted_participants(st: &RoomState) -> Vec<CollabParticipant> {
    let mut list: Vec<CollabParticipant> = st.participants.values().cloned().collect();
    list.sort_by(|a, b| a.name.cmp(&b.name).then(a.session_id.cmp(&b.session_id)));
    list
}

/// A joined session: its room, its subscription and the welcome frame to send first.
pub struct JoinedSession {
    pub room: Arc<Room>,
    pub rx: broadcast::Receiver<Outbound>,
    pub welcome: CollabServerMessage,
}

#[derive(Debug, Default)]
pub struct CollabHub {
    rooms: Mutex<HashMap<Uuid, Arc<Room>>>,
}

impl CollabHub {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn room(&self, workflow_id: Uuid) -> Option<Arc<Room>> {
        lock(&self.rooms).get(&workflow_id).cloned()
    }

    #[must_use]
    pub fn room_count(&self) -> usize {
        lock(&self.rooms).len()
    }

    /// Joins (creating if needed) the room of `workflow_id`. `load` fetches the persisted
    /// `(definition, version)` and is only awaited when the room doesn't exist yet; no lock is
    /// held while it runs.
    pub async fn join<F, Fut, E>(
        &self,
        workflow_id: Uuid,
        workspace_id: Uuid,
        participant: CollabParticipant,
        load: F,
    ) -> Result<JoinedSession, E>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<(Value, i32), E>>,
    {
        let mut loaded: Option<(Value, i32)> = None;
        let mut load = Some(load);
        loop {
            if let Some(joined) = self.try_join(workflow_id, workspace_id, &participant, &mut loaded) {
                return Ok(joined);
            }
            // Room missing: load outside of any lock, then retry (another session may win the
            // race to create it, in which case our load is simply discarded).
            match load.take() {
                Some(f) => loaded = Some(f().await?),
                None => {
                    // Already loaded but lost a create race against a closing room; loop again.
                    tokio::task::yield_now().await;
                }
            }
        }
    }

    fn try_join(
        &self,
        workflow_id: Uuid,
        workspace_id: Uuid,
        participant: &CollabParticipant,
        loaded: &mut Option<(Value, i32)>,
    ) -> Option<JoinedSession> {
        let mut rooms = lock(&self.rooms);
        let room = match rooms.get(&workflow_id) {
            Some(r) => r.clone(),
            None => {
                let (definition, version) = loaded.take()?;
                let r = Arc::new(Room::new(workflow_id, workspace_id, definition, version));
                rooms.insert(workflow_id, r.clone());
                r
            }
        };
        // Lock order is always rooms map -> room state.
        let mut st = lock(&room.state);
        if st.closed {
            rooms.remove(&workflow_id);
            return None;
        }
        // Subscribe under the state lock so nothing broadcast after the welcome is missed.
        let rx = room.tx.subscribe();
        st.participants.insert(participant.session_id, participant.clone());
        let welcome = CollabServerMessage::Welcome {
            protocol: COLLAB_PROTOCOL_VERSION,
            session_id: participant.session_id,
            seq: st.seq,
            version: st.version,
            definition: st.definition.clone(),
            participants: sorted_participants(&st),
        };
        room.broadcast(
            Some(participant.session_id),
            false,
            &CollabServerMessage::ParticipantJoined { participant: participant.clone() },
        );
        drop(st);
        Some(JoinedSession { room: room.clone(), rx, welcome })
    }

    /// Removes a session. When the room becomes empty it is closed and dropped; if it holds
    /// unsaved edits made by two or more different users, a [`PersistJob`] is returned so the
    /// shared work is saved even though no single client "owns" it.
    pub fn leave(&self, room: &Arc<Room>, session_id: Uuid) -> Option<PersistJob> {
        let mut rooms = lock(&self.rooms);
        let mut st = lock(&room.state);
        let removed = st.participants.remove(&session_id)?;
        st.last_cursor_at.remove(&session_id);
        room.broadcast(
            Some(session_id),
            false,
            &CollabServerMessage::ParticipantLeft { session_id, user_id: removed.user_id },
        );
        if !st.participants.is_empty() {
            return None;
        }
        st.closed = true;
        if rooms.get(&room.workflow_id).is_some_and(|r| Arc::ptr_eq(r, room)) {
            rooms.remove(&room.workflow_id);
        }
        (st.editors_since_save.len() >= 2).then(|| PersistJob {
            workflow_id: room.workflow_id,
            workspace_id: room.workspace_id,
            expected_version: st.version,
            definition: st.definition.clone(),
        })
    }

    /// Hook for the REST save path.
    pub fn notify_saved(&self, workflow_id: Uuid, version: i32, definition: &Value) {
        if let Some(room) = self.room(workflow_id) {
            room.mark_saved(version, definition);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn participant(name: &str, user_id: Uuid) -> CollabParticipant {
        CollabParticipant {
            session_id: Uuid::new_v4(),
            user_id,
            name: name.into(),
            email: format!("{name}@example.com"),
            avatar: String::new(),
            activity: None,
            cursor: None,
        }
    }

    fn initial() -> (Value, i32) {
        (
            json!({"schema_version": 1, "nodes": [{"id": "a", "type": "start", "position": {"x": 0, "y": 0}, "data": {"label": "Start"}}], "edges": []}),
            7,
        )
    }

    async fn join(hub: &CollabHub, wf: Uuid, p: &CollabParticipant) -> JoinedSession {
        hub.join(wf, Uuid::nil(), p.clone(), || async { Ok::<_, ()>(initial()) })
            .await
            .expect("join")
    }

    fn recv_msg(rx: &mut broadcast::Receiver<Outbound>, me: Uuid) -> Option<CollabServerMessage> {
        loop {
            match rx.try_recv() {
                Ok(out) if out.is_for(me) => {
                    return serde_json::from_str(&out.payload).ok();
                }
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    }

    fn set_label(label: &str) -> Vec<WorkflowOp> {
        vec![WorkflowOp::NodeSet {
            id: "a".into(),
            path: vec!["data".into(), "label".into()],
            value: json!(label),
        }]
    }

    #[tokio::test]
    async fn join_and_leave_broadcast_presence() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let mut a = join(&hub, wf, &alice).await;
        let CollabServerMessage::Welcome { participants, version, .. } = &a.welcome else {
            panic!("expected welcome");
        };
        assert_eq!(participants.len(), 1);
        assert_eq!(*version, 7);

        let b = join(&hub, wf, &bob).await;
        let CollabServerMessage::Welcome { participants, .. } = &b.welcome else {
            panic!("expected welcome");
        };
        assert_eq!(participants.len(), 2);
        assert!(matches!(
            recv_msg(&mut a.rx, alice.session_id),
            Some(CollabServerMessage::ParticipantJoined { participant }) if participant.session_id == bob.session_id
        ));

        assert_eq!(hub.leave(&b.room, bob.session_id), None);
        assert!(matches!(
            recv_msg(&mut a.rx, alice.session_id),
            Some(CollabServerMessage::ParticipantLeft { session_id, .. }) if session_id == bob.session_id
        ));
        assert_eq!(hub.room_count(), 1);
        assert_eq!(hub.leave(&a.room, alice.session_id), None);
        assert_eq!(hub.room_count(), 0);
    }

    #[tokio::test]
    async fn ops_are_sequenced_and_broadcast_in_order_to_all() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let mut a = join(&hub, wf, &alice).await;
        let mut b = join(&hub, wf, &bob).await;
        let _ = recv_msg(&mut a.rx, alice.session_id); // bob joined

        assert_eq!(a.room.submit_ops(alice.session_id, "a1", set_label("A")), Ok(1));
        assert_eq!(b.room.submit_ops(bob.session_id, "b1", set_label("B")), Ok(2));

        for (rx, me) in [(&mut a.rx, alice.session_id), (&mut b.rx, bob.session_id)] {
            let mut replica = initial().0;
            let mut seqs = Vec::new();
            while let Some(msg) = recv_msg(rx, me) {
                if let CollabServerMessage::Ops { seq, ops, .. } = msg {
                    seqs.push(seq);
                    apply_ops(&mut replica, &ops);
                }
            }
            assert_eq!(seqs, vec![1, 2]);
            // Last writer in server order wins and every replica matches the server.
            normalize_definition(&mut replica);
            assert_eq!(replica, a.room.definition());
            assert_eq!(replica["nodes"][0]["data"]["label"], json!("B"));
        }
    }

    #[tokio::test]
    async fn reconnect_gets_full_state_and_rejects_bad_batches() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        let b = join(&hub, wf, &bob).await;
        a.room.submit_ops(alice.session_id, "a1", set_label("Edited")).expect("ok");
        // Bob drops and reconnects with a new session: the welcome carries the live state.
        hub.leave(&b.room, bob.session_id);
        let bob2 = participant("bob", bob.user_id);
        let b2 = join(&hub, wf, &bob2).await;
        let CollabServerMessage::Welcome { seq, definition, .. } = &b2.welcome else {
            panic!("expected welcome");
        };
        assert_eq!(*seq, 1);
        assert_eq!(definition["nodes"][0]["data"]["label"], json!("Edited"));

        let too_many = (0..600).map(|_| WorkflowOp::EdgeDelete { id: "x".into() }).collect();
        assert!(matches!(a.room.submit_ops(alice.session_id, "big", too_many), Err(SubmitError::Invalid(_))));
        assert!(matches!(
            a.room.submit_ops(Uuid::new_v4(), "ghost", set_label("x")),
            Err(SubmitError::Invalid(_))
        ));
        assert_eq!(a.room.seq(), 1);
    }

    #[tokio::test]
    async fn cursor_updates_are_throttled_and_not_echoed() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let mut a = join(&hub, wf, &alice).await;
        let mut b = join(&hub, wf, &bob).await;
        while recv_msg(&mut a.rx, alice.session_id).is_some() {}
        let t0 = Instant::now();
        let pos = Some(CursorPosition { x: 10.0, y: 20.0 });
        assert!(a.room.update_cursor(alice.session_id, pos, t0));
        assert!(!a.room.update_cursor(alice.session_id, pos, t0 + Duration::from_millis(5)));
        assert!(a.room.update_cursor(alice.session_id, None, t0 + Duration::from_millis(6)));
        assert!(a.room.update_cursor(alice.session_id, pos, t0 + Duration::from_millis(100)));
        assert!(recv_msg(&mut a.rx, alice.session_id).is_none(), "own cursor must not echo");
        let mut count = 0;
        while let Some(msg) = recv_msg(&mut b.rx, bob.session_id) {
            if matches!(msg, CollabServerMessage::Cursor { .. }) {
                count += 1;
            }
        }
        assert_eq!(count, 3);
    }

    #[tokio::test]
    async fn persists_only_multi_user_unsaved_edits_on_close() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        let b = join(&hub, wf, &bob).await;
        a.room.submit_ops(alice.session_id, "a1", set_label("A")).expect("ok");
        b.room.submit_ops(bob.session_id, "b1", set_label("B")).expect("ok");
        assert_eq!(hub.leave(&a.room, alice.session_id), None);
        let job = hub.leave(&b.room, bob.session_id).expect("persist job");
        assert_eq!(job.expected_version, 7);
        assert_eq!(job.definition["nodes"][0]["data"]["label"], json!("B"));

        // Single-user edits stay a local draft (pre-collab behaviour): nothing persisted.
        let solo = participant("solo", Uuid::new_v4());
        let s = join(&hub, wf, &solo).await;
        s.room.submit_ops(solo.session_id, "s1", set_label("S")).expect("ok");
        assert_eq!(hub.leave(&s.room, solo.session_id), None);
    }

    #[tokio::test]
    async fn rest_save_marks_room_saved_or_resets_divergent_state() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let mut a = join(&hub, wf, &alice).await;
        let current = a.room.definition();
        hub.notify_saved(wf, 8, &current);
        assert!(matches!(
            recv_msg(&mut a.rx, alice.session_id),
            Some(CollabServerMessage::Saved { version: 8, seq: 1 })
        ));
        let other = json!({"nodes": [], "edges": []});
        hub.notify_saved(wf, 9, &other);
        assert!(matches!(
            recv_msg(&mut a.rx, alice.session_id),
            Some(CollabServerMessage::Snapshot { version: 9, .. })
        ));
        assert_eq!(a.room.definition()["nodes"], json!([]));
    }

    #[tokio::test]
    async fn concurrent_submitters_keep_a_gapless_total_order() {
        let hub = Arc::new(CollabHub::new());
        let wf = Uuid::new_v4();
        let observer = participant("observer", Uuid::new_v4());
        let mut obs = join(&hub, wf, &observer).await;
        let mut handles = Vec::new();
        for i in 0..8 {
            let hub = hub.clone();
            handles.push(tokio::spawn(async move {
                let p = participant(&format!("u{i}"), Uuid::new_v4());
                let s = join(&hub, wf, &p).await;
                for j in 0..20 {
                    let _ = s.room.submit_ops(p.session_id, &format!("{i}-{j}"), set_label(&format!("{i}-{j}")));
                }
                p.session_id
            }));
        }
        for h in handles {
            h.await.expect("task");
        }
        let mut seqs = Vec::new();
        let mut replica = initial().0;
        while let Some(msg) = recv_msg(&mut obs.rx, observer.session_id) {
            if let CollabServerMessage::Ops { seq, ops, .. } = msg {
                seqs.push(seq);
                apply_ops(&mut replica, &ops);
            }
        }
        assert_eq!(seqs, (1..=160).collect::<Vec<u64>>());
        normalize_definition(&mut replica);
        assert_eq!(replica, obs.room.definition());
    }
}
