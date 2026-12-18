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
    /// The users whose unsaved edits the definition holds (a recovered room keeps them).
    pub editors: Vec<Uuid>,
}

/// An op batch the room sequenced while a guarded save was in flight, kept so it can be
/// replayed onto the saved definition instead of being discarded by it.
#[derive(Debug, Clone)]
struct LoggedBatch {
    seq: u64,
    session_id: Uuid,
    user_id: Uuid,
    batch_id: String,
    ops: Vec<WorkflowOp>,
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
    /// Guarded saves in flight that will rebase this room when they commit.
    guard_holds: usize,
    /// Batches sequenced while `guard_holds > 0`.
    guard_log: Vec<LoggedBatch>,
    /// The last participant left while guarded saves were in flight: the room stays registered
    /// (closed to joins) until they settle, then its edits are rebased and persisted.
    close_pending: bool,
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

/// Why [`CollabHub::begin_guarded_save`] refused a save.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GuardRefusal {
    /// The live room holds edits that were acknowledged but not saved yet.
    #[error("workflow has unsaved collaborative edits; save or discard them in the editor first")]
    UnsavedEdits,
    /// The room already moved to another saved version.
    #[error("workflow version mismatch: expected {expected}, but the collaboration room has {room}")]
    VersionMoved { expected: i32, room: i32 },
    /// The room is closing behind another save and is about to persist its edits.
    #[error("the collaboration room is closing and saving its edits; retry in a moment")]
    Closing,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A poisoned room only means another session panicked mid-update; the JSON state is still
    // structurally valid, so keep serving instead of cascading the panic.
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Room {
    fn new(workflow_id: Uuid, workspace_id: Uuid, mut definition: Value, version: i32, guard_holds: usize) -> Self {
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
                guard_holds,
                guard_log: Vec::new(),
                close_pending: false,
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
        if st.guard_holds > 0 {
            st.guard_log.push(LoggedBatch {
                seq,
                session_id,
                user_id,
                batch_id: batch_id.to_string(),
                ops: ops.clone(),
            });
        }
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
        // Saves commit in version order, but their notifications can arrive out of order: an
        // older one must not move the room back to a version the database already replaced.
        if version < st.version {
            return;
        }
        // While a guarded save is in flight, the room's only edits are the batches it logged
        // (the guard refused unsaved ones). A newer save that does not hold them must not drop
        // them: they are replayed onto it, and the guard (now on an older version) skips its own
        // replay when it finishes.
        let replay = if st.guard_holds > 0 {
            let mut saved = saved_definition.clone();
            normalize_definition(&mut saved);
            if saved == st.definition { Vec::new() } else { st.guard_log.clone() }
        } else {
            Vec::new()
        };
        self.apply_save_locked(&mut st, version, saved_definition, replay);
    }

    /// Moves the room onto a saved definition, then replays `replay` (batches the room accepted
    /// after the save was based on it) on top so they stay unsaved edits instead of being lost.
    fn apply_save_locked(
        &self,
        st: &mut RoomState,
        version: i32,
        saved_definition: &Value,
        replay: Vec<LoggedBatch>,
    ) {
        st.version = version;
        st.editors_since_save.clear();
        st.seq += 1;
        let seq = st.seq;
        let mut saved = saved_definition.clone();
        normalize_definition(&mut saved);
        if saved != st.definition || !replay.is_empty() {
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
        for batch in replay {
            if apply_ops(&mut st.definition, &batch.ops) > 0 {
                st.editors_since_save.insert(batch.user_id);
            }
            st.seq += 1;
            let seq = st.seq;
            self.broadcast(
                Some(batch.session_id),
                true,
                &CollabServerMessage::Ops {
                    seq,
                    session_id: batch.session_id,
                    user_id: batch.user_id,
                    batch_id: batch.batch_id,
                    ops: batch.ops,
                },
            );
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
struct Rooms {
    map: HashMap<Uuid, Arc<Room>>,
    /// Guarded saves in flight per workflow; a room created meanwhile starts logging its ops.
    guards: HashMap<Uuid, usize>,
    /// Joins loading a workflow's persisted state outside the lock, and how many saves
    /// committed since: a room loaded before a save is reloaded instead of installed stale.
    loading: HashMap<Uuid, Loading>,
    /// Closed rooms whose edits are being persisted (a [`PersistJob`] handed out and not yet
    /// settled with [`CollabHub::persist_settled`]). Until then the workflow counts as closing:
    /// a guarded save is refused (it would move the version and the persist would discard the
    /// edits) and a join waits (it would load the state the persist is about to replace).
    persisting: HashMap<Uuid, usize>,
    /// Closed rooms whose persist failed: the next room of the workflow opens with these edits
    /// (as unsaved) when the persisted version is still the one they are based on.
    recovered: HashMap<Uuid, PersistJob>,
}

#[derive(Debug, Default)]
struct Loading {
    loaders: usize,
    saves: u64,
}

impl Rooms {
    fn begin_persist(&mut self, workflow_id: Uuid) {
        *self.persisting.entry(workflow_id).or_insert(0) += 1;
    }

    fn is_persisting(&self, workflow_id: Uuid) -> bool {
        self.persisting.contains_key(&workflow_id)
    }

    /// A save of `workflow_id` committed: loads in flight are stale.
    fn note_save(&mut self, workflow_id: Uuid) {
        if let Some(loading) = self.loading.get_mut(&workflow_id) {
            loading.saves += 1;
        }
    }

    fn begin_load(&mut self, workflow_id: Uuid) -> u64 {
        let loading = self.loading.entry(workflow_id).or_default();
        loading.loaders += 1;
        loading.saves
    }

    /// Ends one load; returns the save count it can be compared with.
    fn end_load(&mut self, workflow_id: Uuid) -> u64 {
        let Some(loading) = self.loading.get_mut(&workflow_id) else {
            return 0;
        };
        let saves = loading.saves;
        loading.loaders = loading.loaders.saturating_sub(1);
        if loading.loaders == 0 {
            self.loading.remove(&workflow_id);
        }
        saves
    }
}

/// What a closed room with multi-user unsaved edits needs persisted, if anything.
fn persist_job(room: &Room, st: &RoomState) -> Option<PersistJob> {
    (st.editors_since_save.len() >= 2).then(|| {
        let mut editors: Vec<Uuid> = st.editors_since_save.iter().copied().collect();
        editors.sort_unstable();
        PersistJob {
            workflow_id: room.workflow_id,
            workspace_id: room.workspace_id,
            expected_version: st.version,
            definition: st.definition.clone(),
            editors,
        }
    })
}

/// Receives the persist job of a room whose close waited for a guarded save.
pub type DeferredPersist<'a> = Box<dyn FnOnce(PersistJob) + Send + 'a>;

/// Result of one attempt to join a room.
enum JoinAttempt {
    Joined(JoinedSession),
    /// No room: load the persisted state (again) and retry.
    Load,
    /// The room is closing behind a guarded save: retry shortly.
    Wait,
}

/// A load of a workflow's persisted state, with the save count when it started.
struct Loaded {
    definition: Value,
    version: i32,
    saves: u64,
}

#[derive(Debug, Default)]
pub struct CollabHub {
    rooms: Mutex<Rooms>,
}

/// A save that must not discard edits the collaboration room acknowledged.
///
/// Taken right before the database write with [`CollabHub::begin_guarded_save`]: it is refused
/// while the room holds unsaved edits, and from then on the room logs every batch it accepts.
/// [`GuardedSave::finish`] moves the room onto the saved definition and replays those batches on
/// top, so an edit that lands while the save is in flight is kept as an unsaved edit. Dropping
/// the guard without finishing (the write failed) leaves the room untouched.
#[must_use = "finish the guarded save after the write commits"]
pub struct GuardedSave<'a> {
    hub: &'a CollabHub,
    workflow_id: Uuid,
    expected_version: i32,
    room: Option<Arc<Room>>,
    start_seq: u64,
    released: bool,
    on_close: Option<DeferredPersist<'a>>,
}

impl std::fmt::Debug for GuardedSave<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GuardedSave")
            .field("workflow_id", &self.workflow_id)
            .field("expected_version", &self.expected_version)
            .field("start_seq", &self.start_seq)
            .field("released", &self.released)
            .finish_non_exhaustive()
    }
}

impl GuardedSave<'_> {
    /// The write committed `definition` as `version`: rebase the live room onto it.
    pub fn finish(mut self, version: i32, definition: &Value) {
        self.release(Some((version, definition)));
    }

    fn release(&mut self, committed: Option<(i32, &Value)>) {
        if self.released {
            return;
        }
        self.released = true;
        let mut rooms = lock(&self.hub.rooms);
        if let Some(n) = rooms.guards.get_mut(&self.workflow_id) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                rooms.guards.remove(&self.workflow_id);
            }
        }
        if committed.is_some() {
            rooms.note_save(self.workflow_id);
        }
        // The room in the map is either the one held at begin, or one created since (which was
        // created with a hold for this guard and has logged every batch from seq 0).
        let Some(room) = rooms.map.get(&self.workflow_id).cloned() else {
            return;
        };
        let from = match &self.room {
            Some(held) if Arc::ptr_eq(held, &room) => self.start_seq,
            _ => 0,
        };
        let mut st = lock(&room.state);
        st.guard_holds = st.guard_holds.saturating_sub(1);
        let replay: Vec<LoggedBatch> = match committed {
            Some(_) => st.guard_log.iter().filter(|b| b.seq > from).cloned().collect(),
            None => Vec::new(),
        };
        if st.guard_holds == 0 {
            st.guard_log.clear();
        }
        // A room already on another version was loaded after this commit (or saved by someone
        // else): it is not based on the state this save replaced. A closing room still is: its
        // edits are rebased before it is persisted.
        if let Some((version, definition)) = committed {
            if (!st.closed || st.close_pending) && st.version == self.expected_version {
                room.apply_save_locked(&mut st, version, definition, replay);
            }
        }
        // The last participant left while saves were in flight: close the room now.
        if st.close_pending && st.guard_holds == 0 {
            st.close_pending = false;
            if rooms.map.get(&self.workflow_id).is_some_and(|r| Arc::ptr_eq(r, &room)) {
                rooms.map.remove(&self.workflow_id);
            }
            let job = persist_job(&room, &st);
            let persist = self.on_close.take();
            // Registered before the room leaves the lock: no save or join slips in between.
            if job.is_some() && persist.is_some() {
                rooms.begin_persist(self.workflow_id);
            }
            drop(st);
            drop(rooms);
            match (job, persist) {
                (Some(job), Some(persist)) => persist(job),
                (Some(job), None) => tracing::warn!(
                    "collab edits of {} were not persisted: no persist hook for the closing room",
                    job.workflow_id
                ),
                _ => {}
            }
        }
    }
}

impl Drop for GuardedSave<'_> {
    fn drop(&mut self) {
        self.release(None);
    }
}

impl CollabHub {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn room(&self, workflow_id: Uuid) -> Option<Arc<Room>> {
        lock(&self.rooms).map.get(&workflow_id).cloned()
    }

    #[must_use]
    pub fn room_count(&self) -> usize {
        lock(&self.rooms).map.len()
    }

    /// Joins (creating if needed) the room of `workflow_id`. `load` fetches the persisted
    /// `(definition, version)` and is only awaited when the room doesn't exist yet; no lock is
    /// held while it runs.
    pub async fn join<F, Fut, E>(
        &self,
        workflow_id: Uuid,
        workspace_id: Uuid,
        participant: CollabParticipant,
        mut load: F,
    ) -> Result<JoinedSession, E>
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = Result<(Value, i32), E>>,
    {
        let mut loaded: Option<Loaded> = None;
        loop {
            match self.try_join(workflow_id, workspace_id, &participant, &mut loaded) {
                JoinAttempt::Joined(joined) => return Ok(joined),
                // Room missing: load outside of any lock, then retry (another session may win
                // the race to create it, or a save may commit meanwhile: then it loads again).
                JoinAttempt::Load => {
                    let saves = lock(&self.rooms).begin_load(workflow_id);
                    match load().await {
                        Ok((definition, version)) => loaded = Some(Loaded { definition, version, saves }),
                        Err(err) => {
                            lock(&self.rooms).end_load(workflow_id);
                            return Err(err);
                        }
                    }
                }
                JoinAttempt::Wait => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        }
    }

    fn try_join(
        &self,
        workflow_id: Uuid,
        workspace_id: Uuid,
        participant: &CollabParticipant,
        loaded: &mut Option<Loaded>,
    ) -> JoinAttempt {
        let mut rooms = lock(&self.rooms);
        // A load this join made is settled here, whether it is installed or not.
        let fresh = loaded.take().and_then(|l| (rooms.end_load(workflow_id) == l.saves).then_some(l));
        let room = match rooms.map.get(&workflow_id) {
            Some(r) => r.clone(),
            // A closed room is still persisting its edits: what a load returns now is replaced.
            None if rooms.is_persisting(workflow_id) => return JoinAttempt::Wait,
            None => {
                let Some(Loaded { definition, version, .. }) = fresh else {
                    return JoinAttempt::Load;
                };
                let holds = rooms.guards.get(&workflow_id).copied().unwrap_or(0);
                let (definition, editors) = match rooms.recovered.remove(&workflow_id) {
                    // Edits a failed persist kept, still based on the persisted version.
                    Some(job) if job.expected_version == version => (job.definition, job.editors),
                    Some(job) => {
                        tracing::warn!(
                            "dropped recovered collab edits of {workflow_id}: based on v{}, but v{version} was saved since",
                            job.expected_version
                        );
                        (definition, Vec::new())
                    }
                    None => (definition, Vec::new()),
                };
                let r = Arc::new(Room::new(workflow_id, workspace_id, definition, version, holds));
                lock(&r.state).editors_since_save.extend(editors);
                rooms.map.insert(workflow_id, r.clone());
                r
            }
        };
        // Lock order is always rooms map -> room state.
        let mut st = lock(&room.state);
        if st.closed {
            if st.close_pending {
                return JoinAttempt::Wait;
            }
            rooms.map.remove(&workflow_id);
            return JoinAttempt::Load;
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
        JoinAttempt::Joined(JoinedSession { room: room.clone(), rx, welcome })
    }

    /// Removes a session. When the room becomes empty it is closed and dropped; if it holds
    /// unsaved edits made by two or more different users, a [`PersistJob`] is returned so the
    /// shared work is saved even though no single client "owns" it. The caller must report the
    /// end of that persist (success or failure) with [`CollabHub::persist_settled`].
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
        if st.guard_holds > 0 {
            // A guarded save is about to rebase this room: keep it (and its replay log) until
            // the save settles, which then persists the merged edits against the new version.
            st.close_pending = true;
            return None;
        }
        if rooms.map.get(&room.workflow_id).is_some_and(|r| Arc::ptr_eq(r, room)) {
            rooms.map.remove(&room.workflow_id);
        }
        let job = persist_job(room, &st);
        if job.is_some() {
            rooms.begin_persist(room.workflow_id);
        }
        job
    }

    /// A [`PersistJob`] could not be written: its edits are kept, and the next room of the
    /// workflow opens with them as unsaved edits (see [`CollabHub::join`]). Settles the persist.
    pub fn persist_failed(&self, job: PersistJob) {
        let workflow_id = job.workflow_id;
        lock(&self.rooms).recovered.insert(workflow_id, job);
        self.persist_settled(workflow_id);
    }

    /// A [`PersistJob`] of `workflow_id` finished, written or not: saves and joins go on.
    pub fn persist_settled(&self, workflow_id: Uuid) {
        let mut rooms = lock(&self.rooms);
        if let Some(n) = rooms.persisting.get_mut(&workflow_id) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                rooms.persisting.remove(&workflow_id);
            }
        }
    }

    /// Starts a save of `workflow_id` based on the persisted `expected_version` that must not
    /// replace edits the live room acknowledged. See [`GuardedSave`].
    ///
    /// `on_close` persists the room's edits if its last participant leaves while this save is
    /// in flight (the room closes once the save settles).
    pub fn begin_guarded_save<'a>(
        &'a self,
        workflow_id: Uuid,
        expected_version: i32,
        on_close: Option<DeferredPersist<'a>>,
    ) -> Result<GuardedSave<'a>, GuardRefusal> {
        let mut rooms = lock(&self.rooms);
        if rooms.is_persisting(workflow_id) {
            // A closed room's edits are being written against the current version.
            return Err(GuardRefusal::Closing);
        }
        if !rooms.map.contains_key(&workflow_id) && rooms.recovered.contains_key(&workflow_id) {
            // A failed persist's edits wait for the next room: a save now would discard them.
            return Err(GuardRefusal::UnsavedEdits);
        }
        let mut held = None;
        let mut start_seq = 0;
        if let Some(room) = rooms.map.get(&workflow_id).cloned() {
            let mut st = lock(&room.state);
            if st.close_pending {
                // Its last participant left while another save was in flight; once that settles
                // the room persists and closes. A save based on it now could replace those edits.
                return Err(GuardRefusal::Closing);
            }
            if !st.closed {
                if !st.editors_since_save.is_empty() {
                    return Err(GuardRefusal::UnsavedEdits);
                }
                if st.version != expected_version {
                    return Err(GuardRefusal::VersionMoved { expected: expected_version, room: st.version });
                }
                st.guard_holds += 1;
                start_seq = st.seq;
                drop(st);
                held = Some(room);
            }
        }
        *rooms.guards.entry(workflow_id).or_insert(0) += 1;
        Ok(GuardedSave {
            hub: self,
            workflow_id,
            expected_version,
            room: held,
            start_seq,
            released: false,
            on_close,
        })
    }

    /// Hook for the REST save path.
    pub fn notify_saved(&self, workflow_id: Uuid, version: i32, definition: &Value) {
        let room = {
            let mut rooms = lock(&self.rooms);
            rooms.note_save(workflow_id);
            rooms.map.get(&workflow_id).cloned()
        };
        if let Some(room) = room {
            room.mark_saved(version, definition);
        }
    }

    /// A closed room's edits were persisted as a new version: rooms loading meanwhile reload.
    pub fn note_persisted(&self, workflow_id: Uuid) {
        lock(&self.rooms).note_save(workflow_id);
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

    /// What an automated writer (MCP) saves: the persisted definition plus a node "b".
    fn with_node_b() -> Value {
        let (mut def, _) = initial();
        def["nodes"].as_array_mut().expect("nodes").push(
            json!({"id": "b", "type": "end", "position": {"x": 200, "y": 0}, "data": {"label": "End"}}),
        );
        def
    }

    fn drain(rx: &mut broadcast::Receiver<Outbound>, me: Uuid) -> Vec<CollabServerMessage> {
        std::iter::from_fn(|| recv_msg(rx, me)).collect()
    }

    #[tokio::test]
    async fn guarded_save_is_refused_over_acknowledged_unsaved_edits() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        // Clean room on the expected version: allowed.
        drop(hub.begin_guarded_save(wf, 7, None).expect("clean room"));
        assert!(matches!(
            hub.begin_guarded_save(wf, 6, None),
            Err(GuardRefusal::VersionMoved { expected: 6, room: 7 })
        ));
        // Acknowledged by the room, not saved anywhere yet.
        a.room.submit_ops(alice.session_id, "a1", set_label("Edited")).expect("ok");
        let refusal = hub.begin_guarded_save(wf, 7, None).expect_err("unsaved edits");
        assert_eq!(refusal, GuardRefusal::UnsavedEdits);
        assert!(refusal.to_string().contains("unsaved collaborative edits"));
        // Once saved the room is clean again.
        hub.notify_saved(wf, 8, &a.room.definition());
        assert!(hub.begin_guarded_save(wf, 8, None).is_ok());
    }

    #[tokio::test]
    async fn edit_acknowledged_while_a_guarded_save_is_in_flight_is_kept() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let mut a = join(&hub, wf, &alice).await;
        let _ = drain(&mut a.rx, alice.session_id);

        // The writer checked the room (clean) and is now writing to the database...
        let guard = hub.begin_guarded_save(wf, 7, None).expect("clean room");
        // ...when Alice's edit is acknowledged by the room.
        a.room.submit_ops(alice.session_id, "a1", set_label("Edited")).expect("ok");
        let _ = drain(&mut a.rx, alice.session_id);

        // The write commits version 8. A plain notify_saved would reset the room onto the saved
        // definition, dropping "Edited"; the guarded save replays it on top instead.
        guard.finish(8, &with_node_b());
        let def = a.room.definition();
        assert_eq!(def["nodes"][0]["data"]["label"], json!("Edited"));
        assert_eq!(def["nodes"][1]["id"], json!("b"));
        let msgs = drain(&mut a.rx, alice.session_id);
        assert!(
            matches!(&msgs[0], CollabServerMessage::Snapshot { version: 8, reason, definition, .. }
                if reason == "saved" && definition["nodes"][0]["data"]["label"] == json!("Start")),
            "{msgs:?}"
        );
        assert!(
            matches!(&msgs[1], CollabServerMessage::Ops { batch_id, session_id, .. }
                if batch_id == "a1" && *session_id == alice.session_id),
            "{msgs:?}"
        );
        assert_eq!(msgs.len(), 2);
        // The replayed edit is an unsaved edit again: the next guarded save is refused.
        assert_eq!(hub.begin_guarded_save(wf, 8, None).err(), Some(GuardRefusal::UnsavedEdits));
        assert!(lock(&a.room.state).guard_log.is_empty());
    }

    #[tokio::test]
    async fn guarded_save_without_edits_marks_saved_and_failed_write_changes_nothing() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let mut a = join(&hub, wf, &alice).await;
        let _ = drain(&mut a.rx, alice.session_id);

        // The write failed: the guard is dropped and the room is untouched.
        let guard = hub.begin_guarded_save(wf, 7, None).expect("clean room");
        a.room.submit_ops(alice.session_id, "a1", set_label("Edited")).expect("ok");
        drop(guard);
        assert_eq!(a.room.definition()["nodes"][0]["data"]["label"], json!("Edited"));
        assert!(lock(&a.room.state).guard_log.is_empty());
        assert_eq!(lock(&a.room.state).guard_holds, 0);
        hub.notify_saved(wf, 8, &a.room.definition());
        let _ = drain(&mut a.rx, alice.session_id);

        // Nothing happened meanwhile: same as a plain save.
        let guard = hub.begin_guarded_save(wf, 8, None).expect("clean room");
        let mut saved = a.room.definition();
        saved["nodes"][0]["data"]["label"] = json!("From MCP");
        guard.finish(9, &saved);
        let msgs = drain(&mut a.rx, alice.session_id);
        assert!(matches!(&msgs[..], [CollabServerMessage::Snapshot { version: 9, .. }]), "{msgs:?}");
        assert_eq!(a.room.definition()["nodes"][0]["data"]["label"], json!("From MCP"));
        assert!(hub.begin_guarded_save(wf, 9, None).is_ok());
    }

    #[tokio::test]
    async fn room_opened_while_a_guarded_save_is_in_flight_keeps_its_edits() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        // No room yet: the writer goes ahead.
        let guard = hub.begin_guarded_save(wf, 7, None).expect("no room");
        // A room opens from the not yet updated database row and takes an edit.
        let alice = participant("alice", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        a.room.submit_ops(alice.session_id, "a1", set_label("Edited")).expect("ok");
        guard.finish(8, &with_node_b());
        let def = a.room.definition();
        assert_eq!(def["nodes"][0]["data"]["label"], json!("Edited"));
        assert_eq!(def["nodes"][1]["id"], json!("b"));
        assert_eq!(lock(&a.room.state).version, 8);

        // A room opened after the commit already holds the saved row: left alone.
        let guard = hub.begin_guarded_save(Uuid::new_v4(), 1, None).expect("no room");
        drop(guard);
        assert_eq!(hub.room_count(), 1);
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
    async fn last_leave_during_a_guarded_save_persists_the_rebased_edits() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        let b = join(&hub, wf, &bob).await;

        let jobs = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&jobs);
        let guard = hub
            .begin_guarded_save(wf, 7, Some(Box::new(move |job| lock(&sink).push(job))))
            .expect("clean room");
        // Both edit while the save is in flight, then leave before it commits.
        a.room.submit_ops(alice.session_id, "a1", set_label("A")).expect("ok");
        b.room.submit_ops(bob.session_id, "b1", set_label("B")).expect("ok");
        assert_eq!(hub.leave(&a.room, alice.session_id), None);
        assert_eq!(hub.leave(&b.room, bob.session_id), None, "persisted once the save settles");
        assert_eq!(hub.room_count(), 1, "the room waits for the save");
        assert_eq!(hub.begin_guarded_save(wf, 7, None).err(), Some(GuardRefusal::Closing));

        let (saved, _) = initial();
        guard.finish(8, &saved);
        assert_eq!(hub.room_count(), 0);
        let jobs = lock(&jobs).clone();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].expected_version, 8, "based on the committed version");
        assert_eq!(jobs[0].definition["nodes"][0]["data"]["label"], json!("B"));

        // The room is gone, but its edits are still being written against v8: a save based on
        // v8 now would move the version and the persist would discard them.
        assert_eq!(hub.begin_guarded_save(wf, 8, None).err(), Some(GuardRefusal::Closing));
        hub.persist_settled(wf);
        assert!(hub.begin_guarded_save(wf, 8, None).is_ok());
    }

    #[tokio::test]
    async fn a_room_loaded_before_a_save_commits_is_loaded_again() {
        let hub = Arc::new(CollabHub::new());
        let wf = Uuid::new_v4();
        let p = participant("p", Uuid::new_v4());
        let loads = Arc::new(Mutex::new(0));
        let (counter, hub2) = (Arc::clone(&loads), Arc::clone(&hub));
        let joined = hub
            .join(wf, Uuid::nil(), p.clone(), move || {
                let (counter, hub2) = (Arc::clone(&counter), Arc::clone(&hub2));
                async move {
                    let mut n = lock(&counter);
                    *n += 1;
                    if *n == 1 {
                        // Read version 7, then a save commits version 8 before the room exists.
                        let (saved, _) = initial();
                        hub2.notify_saved(wf, 8, &saved);
                        return Ok::<_, ()>(initial());
                    }
                    let (definition, _) = initial();
                    Ok((definition, 8))
                }
            })
            .await
            .expect("joined");
        assert_eq!(*lock(&loads), 2);
        match joined.welcome {
            CollabServerMessage::Welcome { version, .. } => assert_eq!(version, 8),
            other => panic!("expected a welcome, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_join_waits_while_a_closed_room_persists() {
        let hub = Arc::new(CollabHub::new());
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let bob = participant("bob", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        let b = join(&hub, wf, &bob).await;
        a.room.submit_ops(alice.session_id, "a1", set_label("A")).expect("ok");
        b.room.submit_ops(bob.session_id, "b1", set_label("B")).expect("ok");
        assert_eq!(hub.leave(&a.room, alice.session_id), None);
        hub.leave(&b.room, bob.session_id).expect("persist job");

        let carol = participant("carol", Uuid::new_v4());
        let joining = {
            let hub = Arc::clone(&hub);
            tokio::spawn(async move { join(&hub, wf, &carol).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!joining.is_finished(), "the join waits for the persist");
        hub.persist_settled(wf);
        let joined = tokio::time::timeout(Duration::from_secs(2), joining)
            .await
            .expect("joined after the persist settled")
            .expect("join task");
        assert_eq!(joined.room.definition()["nodes"][0]["data"]["label"], json!("Start"));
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
        // Until the persist settles no save may move the version it is written against.
        assert_eq!(hub.begin_guarded_save(wf, 7, None).err(), Some(GuardRefusal::Closing));
        hub.persist_settled(wf);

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
    async fn an_older_save_notification_does_not_roll_the_room_back() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        let v9 = json!({"nodes": [], "edges": []});
        hub.notify_saved(wf, 9, &v9);
        let (v8, _) = initial();
        hub.notify_saved(wf, 8, &v8);
        assert_eq!(a.room.definition()["nodes"], json!([]), "v9 stays");
        assert!(hub.begin_guarded_save(wf, 9, None).is_ok(), "the room is on v9");
    }

    #[tokio::test]
    async fn a_newer_save_notifying_first_keeps_edits_logged_by_a_guarded_save() {
        let hub = CollabHub::new();
        let wf = Uuid::new_v4();
        let alice = participant("alice", Uuid::new_v4());
        let a = join(&hub, wf, &alice).await;
        let guard = hub.begin_guarded_save(wf, 7, None).expect("clean room");
        // Acknowledged while the guarded save (v8) is in flight.
        a.room.submit_ops(alice.session_id, "a1", set_label("Edited")).expect("ok");
        // Another save commits v9 from v8 (without the edit) and notifies before the guard.
        let (v9, _) = initial();
        hub.notify_saved(wf, 9, &v9);
        assert_eq!(a.room.definition()["nodes"][0]["data"]["label"], json!("Edited"), "replayed onto v9");
        let (v8, _) = initial();
        guard.finish(8, &v8);
        assert_eq!(a.room.definition()["nodes"][0]["data"]["label"], json!("Edited"), "still kept");
        assert_eq!(
            hub.begin_guarded_save(wf, 9, None).err(),
            Some(GuardRefusal::UnsavedEdits),
            "the edit is unsaved on v9"
        );
    }

    #[tokio::test]
    async fn a_failed_persist_reopens_its_edits_in_the_next_room() {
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
        assert_eq!(job.editors.len(), 2);
        hub.persist_failed(job);
        // No room yet: a save based on v7 would discard the kept edits.
        assert_eq!(hub.begin_guarded_save(wf, 7, None).err(), Some(GuardRefusal::UnsavedEdits));
        // The next room (still v7 in the database) opens with them, unsaved.
        let c = join(&hub, wf, &alice).await;
        assert_eq!(c.room.definition()["nodes"][0]["data"]["label"], json!("B"));
        assert_eq!(hub.begin_guarded_save(wf, 7, None).err(), Some(GuardRefusal::UnsavedEdits));
        assert_eq!(hub.leave(&c.room, alice.session_id).map(|j| j.definition["nodes"][0]["data"]["label"].clone()), Some(json!("B")));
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
