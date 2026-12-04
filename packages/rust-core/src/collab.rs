//! Real-time collaborative workflow editing: wire protocol and deterministic op semantics.
//!
//! # Conflict strategy
//!
//! The server is the single sequencer for a workflow "room". Every accepted op batch gets a
//! monotonically increasing `seq` and is applied to the authoritative definition in that order,
//! then broadcast (author included, as an acknowledgement). Every client applies the exact same
//! ops in the exact same order with the exact same pure function ([`apply_op`]), so all replicas
//! converge. Concurrent writes to the same node field resolve as *last writer (in server order)
//! wins*, at the granularity of a node field path (`["position"]`, `["data", "label"]`, ...),
//! so two people editing different fields of the same node never clobber each other.
//!
//! Structural rules that keep the result deterministic and well-formed:
//! - `node_set`/`node_unset` on a node that no longer exists is a no-op (delete wins over edit).
//! - `node_put` (add/replace a whole node) always applies, so an explicit re-add after delete works.
//! - `node_delete` cascades to edges touching the node and to child nodes whose `parentId` points
//!   at a deleted node (container / loop nodes).
//! - `edge_put` whose source or target node is missing is a no-op (no dangling connections).
//!
//! Nodes and edges are carried as opaque JSON objects, so new node types (including container
//! nodes with children) need no protocol changes.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;
use uuid::Uuid;

pub const COLLAB_PROTOCOL_VERSION: u32 = 1;
pub const MAX_OPS_PER_BATCH: usize = 512;
pub const MAX_PATH_DEPTH: usize = 4;
pub const MAX_CLIENT_MESSAGE_BYTES: usize = 512 * 1024;
pub const MAX_ID_LEN: usize = 128;
/// Server-side floor between two relayed cursor updates of one session.
pub const MIN_CURSOR_INTERVAL_MS: u64 = 30;
/// Field name used by container nodes to reference their parent node.
pub const PARENT_ID_FIELD: &str = "parentId";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum CollabError {
    #[error("message exceeds {MAX_CLIENT_MESSAGE_BYTES} bytes")]
    TooLarge,
    #[error("malformed message: {0}")]
    Malformed(String),
    #[error("invalid op: {0}")]
    InvalidOp(String),
    #[error("batch exceeds {MAX_OPS_PER_BATCH} ops")]
    TooManyOps,
}

/// A single edit on a workflow definition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WorkflowOp {
    /// Adds a node, or replaces the node with the same id in place.
    NodePut { node: Value },
    /// Sets a field of an existing node, e.g. `["position"]` or `["data", "label"]`.
    NodeSet { id: String, path: Vec<String>, value: Value },
    /// Removes a field of an existing node.
    NodeUnset { id: String, path: Vec<String> },
    /// Deletes a node, its descendants (via `parentId`) and every edge touching them.
    NodeDelete { id: String },
    /// Adds an edge, or replaces the edge with the same id.
    EdgePut { edge: Value },
    EdgeDelete { id: String },
    SettingsSet { key: String, value: Value },
    SettingsUnset { key: String },
    /// Sets another top-level definition key (e.g. `variables`).
    RootSet { key: String, value: Value },
    RootUnset { key: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct CursorPosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Moving,
    Resizing,
    Editing,
    Selecting,
    Connecting,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CollabActivity {
    pub kind: ActivityKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CollabParticipant {
    pub session_id: Uuid,
    pub user_id: Uuid,
    pub name: String,
    pub email: String,
    pub avatar: String,
    #[serde(default)]
    pub activity: Option<CollabActivity>,
    #[serde(default)]
    pub cursor: Option<CursorPosition>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CollabClientMessage {
    Ops { batch_id: String, ops: Vec<WorkflowOp> },
    Cursor { position: Option<CursorPosition> },
    Activity { activity: Option<CollabActivity> },
    Resync,
    Ping,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CollabServerMessage {
    Welcome {
        protocol: u32,
        session_id: Uuid,
        seq: u64,
        version: i32,
        definition: Value,
        participants: Vec<CollabParticipant>,
    },
    Snapshot {
        seq: u64,
        version: i32,
        definition: Value,
        reason: String,
    },
    ParticipantJoined { participant: CollabParticipant },
    ParticipantUpdated { participant: CollabParticipant },
    ParticipantLeft { session_id: Uuid, user_id: Uuid },
    Ops {
        seq: u64,
        session_id: Uuid,
        user_id: Uuid,
        batch_id: String,
        ops: Vec<WorkflowOp>,
    },
    Rejected { batch_id: String, reason: String },
    Cursor {
        session_id: Uuid,
        user_id: Uuid,
        position: Option<CursorPosition>,
    },
    Saved { seq: u64, version: i32 },
    Pong,
    Error { message: String },
}

/// Parses and validates a client frame.
pub fn decode_client_message(text: &str) -> Result<CollabClientMessage, CollabError> {
    if text.len() > MAX_CLIENT_MESSAGE_BYTES {
        return Err(CollabError::TooLarge);
    }
    let msg: CollabClientMessage =
        serde_json::from_str(text).map_err(|e| CollabError::Malformed(e.to_string()))?;
    match &msg {
        CollabClientMessage::Ops { batch_id, ops } => {
            if batch_id.is_empty() || batch_id.len() > MAX_ID_LEN {
                return Err(CollabError::Malformed("invalid batch_id".into()));
            }
            validate_batch(ops)?;
        }
        CollabClientMessage::Cursor { position: Some(p) } => {
            if !p.x.is_finite() || !p.y.is_finite() {
                return Err(CollabError::Malformed("cursor must be finite".into()));
            }
        }
        _ => {}
    }
    Ok(msg)
}

pub fn encode_server_message(msg: &CollabServerMessage) -> Result<String, serde_json::Error> {
    serde_json::to_string(msg)
}

pub fn validate_batch(ops: &[WorkflowOp]) -> Result<(), CollabError> {
    if ops.len() > MAX_OPS_PER_BATCH {
        return Err(CollabError::TooManyOps);
    }
    ops.iter().try_for_each(validate_op)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_LEN
}

fn object_id(value: &Value) -> Option<&str> {
    value.get("id").and_then(Value::as_str)
}

pub fn validate_op(op: &WorkflowOp) -> Result<(), CollabError> {
    let invalid = |m: &str| Err(CollabError::InvalidOp(m.to_string()));
    match op {
        WorkflowOp::NodePut { node } => {
            if !node.is_object() || !object_id(node).is_some_and(valid_id) {
                return invalid("node_put requires an object with a string id");
            }
        }
        WorkflowOp::NodeSet { id, path, .. } | WorkflowOp::NodeUnset { id, path } => {
            if !valid_id(id) {
                return invalid("invalid node id");
            }
            if path.is_empty() || path.len() > MAX_PATH_DEPTH {
                return invalid("path depth out of range");
            }
            if path[0] == "id" || path.iter().any(|seg| seg.is_empty()) {
                return invalid("path cannot target id or empty segments");
            }
        }
        WorkflowOp::NodeDelete { id } | WorkflowOp::EdgeDelete { id } => {
            if !valid_id(id) {
                return invalid("invalid id");
            }
        }
        WorkflowOp::EdgePut { edge } => {
            let ok = edge.is_object()
                && object_id(edge).is_some_and(valid_id)
                && edge.get("source").and_then(Value::as_str).is_some()
                && edge.get("target").and_then(Value::as_str).is_some();
            if !ok {
                return invalid("edge_put requires id, source and target strings");
            }
        }
        WorkflowOp::SettingsSet { key, .. } | WorkflowOp::SettingsUnset { key } => {
            if key.is_empty() {
                return invalid("empty settings key");
            }
        }
        WorkflowOp::RootSet { key, .. } | WorkflowOp::RootUnset { key } => {
            if matches!(key.as_str(), "" | "nodes" | "edges" | "settings") {
                return invalid("root key must not be nodes, edges or settings");
            }
        }
    }
    Ok(())
}

/// Makes sure `def` is an object with `nodes` and `edges` arrays.
pub fn normalize_definition(def: &mut Value) {
    if !def.is_object() {
        *def = Value::Object(Map::new());
    }
    if let Some(obj) = def.as_object_mut() {
        for key in ["nodes", "edges"] {
            if !obj.get(key).is_some_and(Value::is_array) {
                obj.insert(key.to_string(), Value::Array(Vec::new()));
            }
        }
    }
}

fn array_mut<'a>(def: &'a mut Value, key: &str) -> Option<&'a mut Vec<Value>> {
    def.get_mut(key).and_then(Value::as_array_mut)
}

fn object_field_mut<'a>(def: &'a mut Value, key: &str) -> Option<&'a mut Map<String, Value>> {
    let obj = def.as_object_mut()?;
    let entry = obj
        .entry(key.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    entry.as_object_mut()
}

fn put_by_id(list: &mut Vec<Value>, item: &Value) -> bool {
    let Some(id) = object_id(item) else {
        return false;
    };
    match list.iter_mut().find(|v| object_id(v) == Some(id)) {
        Some(existing) => {
            if existing == item {
                return false;
            }
            *existing = item.clone();
        }
        None => list.push(item.clone()),
    }
    true
}

fn set_path(target: &mut Value, path: &[String], value: &Value) -> bool {
    let Some((last, parents)) = path.split_last() else {
        return false;
    };
    let mut cursor = target;
    for seg in parents {
        if !cursor.is_object() {
            *cursor = Value::Object(Map::new());
        }
        let Some(obj) = cursor.as_object_mut() else {
            return false;
        };
        cursor = obj
            .entry(seg.clone())
            .or_insert_with(|| Value::Object(Map::new()));
    }
    if !cursor.is_object() {
        *cursor = Value::Object(Map::new());
    }
    let Some(obj) = cursor.as_object_mut() else {
        return false;
    };
    if obj.get(last) == Some(value) {
        return false;
    }
    obj.insert(last.clone(), value.clone());
    true
}

fn unset_path(target: &mut Value, path: &[String]) -> bool {
    let Some((last, parents)) = path.split_last() else {
        return false;
    };
    let mut cursor = target;
    for seg in parents {
        match cursor.get_mut(seg) {
            Some(next) => cursor = next,
            None => return false,
        }
    }
    cursor
        .as_object_mut()
        .is_some_and(|obj| obj.remove(last).is_some())
}

fn collect_deleted_ids(nodes: &[Value], root: &str) -> Vec<String> {
    let mut deleted = vec![root.to_string()];
    let mut frontier = 0;
    while frontier < deleted.len() {
        let parent = deleted[frontier].clone();
        for node in nodes {
            let is_child = node.get(PARENT_ID_FIELD).and_then(Value::as_str) == Some(parent.as_str());
            if let (true, Some(id)) = (is_child, object_id(node)) {
                if !deleted.iter().any(|d| d == id) {
                    deleted.push(id.to_string());
                }
            }
        }
        frontier += 1;
    }
    deleted
}

/// Applies one op to `def` in place. Returns `true` when the definition changed.
/// Invalid or obsolete ops (e.g. editing a deleted node) are deterministic no-ops.
pub fn apply_op(def: &mut Value, op: &WorkflowOp) -> bool {
    if validate_op(op).is_err() {
        return false;
    }
    normalize_definition(def);
    match op {
        WorkflowOp::NodePut { node } => array_mut(def, "nodes").is_some_and(|n| put_by_id(n, node)),
        WorkflowOp::NodeSet { id, path, value } => array_mut(def, "nodes")
            .and_then(|nodes| nodes.iter_mut().find(|n| object_id(n) == Some(id)))
            .is_some_and(|node| set_path(node, path, value)),
        WorkflowOp::NodeUnset { id, path } => array_mut(def, "nodes")
            .and_then(|nodes| nodes.iter_mut().find(|n| object_id(n) == Some(id)))
            .is_some_and(|node| unset_path(node, path)),
        WorkflowOp::NodeDelete { id } => {
            let Some(nodes) = array_mut(def, "nodes") else {
                return false;
            };
            if !nodes.iter().any(|n| object_id(n) == Some(id)) {
                return false;
            }
            let deleted = collect_deleted_ids(nodes, id);
            let is_deleted = |v: &str| deleted.iter().any(|d| d == v);
            nodes.retain(|n| !object_id(n).is_some_and(is_deleted));
            if let Some(edges) = array_mut(def, "edges") {
                edges.retain(|e| {
                    let touches = |k: &str| e.get(k).and_then(Value::as_str).is_some_and(is_deleted);
                    !touches("source") && !touches("target")
                });
            }
            true
        }
        WorkflowOp::EdgePut { edge } => {
            let endpoint_exists = |key: &str, nodes: &[Value]| {
                let id = edge.get(key).and_then(Value::as_str);
                nodes.iter().any(|n| object_id(n).is_some() && object_id(n) == id)
            };
            let nodes = def.get("nodes").and_then(Value::as_array).cloned().unwrap_or_default();
            if !endpoint_exists("source", &nodes) || !endpoint_exists("target", &nodes) {
                return false;
            }
            array_mut(def, "edges").is_some_and(|e| put_by_id(e, edge))
        }
        WorkflowOp::EdgeDelete { id } => array_mut(def, "edges").is_some_and(|edges| {
            let before = edges.len();
            edges.retain(|e| object_id(e) != Some(id));
            edges.len() != before
        }),
        WorkflowOp::SettingsSet { key, value } => object_field_mut(def, "settings")
            .is_some_and(|s| {
                if s.get(key) == Some(value) {
                    return false;
                }
                s.insert(key.clone(), value.clone());
                true
            }),
        WorkflowOp::SettingsUnset { key } => def
            .get_mut("settings")
            .and_then(Value::as_object_mut)
            .is_some_and(|s| s.remove(key).is_some()),
        WorkflowOp::RootSet { key, value } => def.as_object_mut().is_some_and(|obj| {
            if obj.get(key) == Some(value) {
                return false;
            }
            obj.insert(key.clone(), value.clone());
            true
        }),
        WorkflowOp::RootUnset { key } => def
            .as_object_mut()
            .is_some_and(|obj| obj.remove(key).is_some()),
    }
}

/// Applies ops in order; returns how many changed the definition.
pub fn apply_ops(def: &mut Value, ops: &[WorkflowOp]) -> usize {
    ops.iter().filter(|op| apply_op(def, op)).count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Value {
        json!({
            "schema_version": 1,
            "nodes": [
                {"id": "a", "type": "start", "position": {"x": 0, "y": 0}, "data": {"label": "Start"}},
                {"id": "b", "type": "http_request", "position": {"x": 200, "y": 0}, "data": {"label": "Login"}}
            ],
            "edges": [{"id": "e1", "source": "a", "target": "b"}],
            "settings": {"stop_on_failure": true}
        })
    }

    fn set(id: &str, path: &[&str], value: Value) -> WorkflowOp {
        WorkflowOp::NodeSet {
            id: id.into(),
            path: path.iter().map(|s| s.to_string()).collect(),
            value,
        }
    }

    #[test]
    fn decodes_and_encodes_round_trip() {
        let text = r#"{"type":"ops","batch_id":"b1","ops":[{"op":"node_set","id":"a","path":["data","label"],"value":"X"},{"op":"edge_delete","id":"e1"}]}"#;
        let msg = decode_client_message(text).expect("valid");
        let CollabClientMessage::Ops { batch_id, ops } = msg else {
            panic!("expected ops");
        };
        assert_eq!(batch_id, "b1");
        assert_eq!(ops.len(), 2);

        let server = CollabServerMessage::Ops {
            seq: 3,
            session_id: Uuid::nil(),
            user_id: Uuid::nil(),
            batch_id,
            ops,
        };
        let encoded = encode_server_message(&server).expect("encode");
        let back: CollabServerMessage = serde_json::from_str(&encoded).expect("decode");
        assert_eq!(back, server);
        assert!(encoded.contains(r#""type":"ops""#));
        assert!(encoded.contains(r#""op":"node_set""#));
    }

    #[test]
    fn rejects_malformed_and_oversized_messages() {
        assert!(matches!(decode_client_message("{"), Err(CollabError::Malformed(_))));
        assert!(matches!(
            decode_client_message(r#"{"type":"nope"}"#),
            Err(CollabError::Malformed(_))
        ));
        let big = "x".repeat(MAX_CLIENT_MESSAGE_BYTES + 1);
        assert_eq!(decode_client_message(&big), Err(CollabError::TooLarge));
        let bad_op = r#"{"type":"ops","batch_id":"b","ops":[{"op":"node_set","id":"a","path":["id"],"value":1}]}"#;
        assert!(matches!(decode_client_message(bad_op), Err(CollabError::InvalidOp(_))));
        let bad_root = r#"{"type":"ops","batch_id":"b","ops":[{"op":"root_set","key":"nodes","value":[]}]}"#;
        assert!(matches!(decode_client_message(bad_root), Err(CollabError::InvalidOp(_))));
        let ops: Vec<WorkflowOp> = (0..=MAX_OPS_PER_BATCH)
            .map(|_| WorkflowOp::EdgeDelete { id: "e".into() })
            .collect();
        assert_eq!(validate_batch(&ops), Err(CollabError::TooManyOps));
    }

    #[test]
    fn unknown_activity_kind_decodes_as_other() {
        let msg = decode_client_message(r#"{"type":"activity","activity":{"kind":"dancing"}}"#)
            .expect("valid");
        assert_eq!(
            msg,
            CollabClientMessage::Activity {
                activity: Some(CollabActivity { kind: ActivityKind::Other, node_id: None })
            }
        );
    }

    #[test]
    fn node_set_is_field_level_last_writer_wins() {
        let mut def = base();
        // Two concurrent edits on different fields both survive.
        apply_op(&mut def, &set("b", &["data", "label"], json!("Sign in")));
        apply_op(&mut def, &set("b", &["position"], json!({"x": 5, "y": 6})));
        // Same field: later op (in server order) wins.
        apply_op(&mut def, &set("b", &["data", "label"], json!("Auth")));
        assert_eq!(def["nodes"][1]["data"]["label"], json!("Auth"));
        assert_eq!(def["nodes"][1]["position"], json!({"x": 5, "y": 6}));
    }

    #[test]
    fn delete_wins_over_concurrent_edit_and_cascades_edges() {
        let mut def = base();
        assert!(apply_op(&mut def, &WorkflowOp::NodeDelete { id: "b".into() }));
        assert!(!apply_op(&mut def, &set("b", &["data", "label"], json!("late"))));
        assert_eq!(def["nodes"].as_array().map(Vec::len), Some(1));
        assert_eq!(def["edges"].as_array().map(Vec::len), Some(0));
        // Dangling edge cannot be re-added.
        let edge = json!({"id": "e2", "source": "a", "target": "b"});
        assert!(!apply_op(&mut def, &WorkflowOp::EdgePut { edge }));
    }

    #[test]
    fn delete_cascades_to_container_children() {
        let mut def = base();
        apply_op(&mut def, &WorkflowOp::NodePut {
            node: json!({"id": "loop", "type": "loop", "position": {"x": 0, "y": 0}, "data": {"label": "Loop"}}),
        });
        apply_op(&mut def, &WorkflowOp::NodePut {
            node: json!({"id": "c1", "type": "delay", "parentId": "loop", "position": {"x": 0, "y": 0}, "data": {"label": "C"}}),
        });
        apply_op(&mut def, &WorkflowOp::NodePut {
            node: json!({"id": "c2", "type": "delay", "parentId": "c1", "position": {"x": 0, "y": 0}, "data": {"label": "D"}}),
        });
        apply_op(&mut def, &WorkflowOp::EdgePut { edge: json!({"id": "e9", "source": "b", "target": "c1"}) });
        apply_op(&mut def, &WorkflowOp::NodeDelete { id: "loop".into() });
        let ids: Vec<&str> = def["nodes"].as_array().map(|n| n.iter().filter_map(object_id).collect()).unwrap_or_default();
        assert_eq!(ids, vec!["a", "b"]);
        assert_eq!(def["edges"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn put_replaces_in_place_and_reports_noops() {
        let mut def = base();
        let node = def["nodes"][0].clone();
        assert!(!apply_op(&mut def, &WorkflowOp::NodePut { node }));
        let replaced = json!({"id": "a", "type": "start", "position": {"x": 1, "y": 1}, "data": {"label": "S"}});
        assert!(apply_op(&mut def, &WorkflowOp::NodePut { node: replaced.clone() }));
        assert_eq!(def["nodes"][0], replaced);
        assert!(apply_op(&mut def, &WorkflowOp::NodeUnset { id: "a".into(), path: vec!["data".into(), "label".into()] }));
        assert!(def["nodes"][0]["data"].get("label").is_none());
    }

    #[test]
    fn settings_and_root_ops() {
        let mut def = base();
        assert!(apply_op(&mut def, &WorkflowOp::SettingsSet { key: "animate_edges".into(), value: json!(false) }));
        assert!(!apply_op(&mut def, &WorkflowOp::SettingsSet { key: "animate_edges".into(), value: json!(false) }));
        assert!(apply_op(&mut def, &WorkflowOp::SettingsUnset { key: "stop_on_failure".into() }));
        assert!(apply_op(&mut def, &WorkflowOp::RootSet { key: "variables".into(), value: json!([{"key": "k"}]) }));
        assert_eq!(def["settings"], json!({"animate_edges": false}));
        assert_eq!(def["variables"][0]["key"], json!("k"));
    }

    #[test]
    fn two_replicas_converge_when_applying_server_order() {
        // Client A moves "b" while client B renames it and deletes the edge; the server orders
        // B's batch first. Both replicas and the server apply the same sequence.
        let batch_b = vec![
            set("b", &["data", "label"], json!("Renamed")),
            WorkflowOp::EdgeDelete { id: "e1".into() },
        ];
        let batch_a = vec![set("b", &["position"], json!({"x": 999, "y": 1}))];
        let mut server = base();
        let mut replica_a = base();
        let mut replica_b = base();
        for def in [&mut server, &mut replica_a, &mut replica_b] {
            apply_ops(def, &batch_b);
            apply_ops(def, &batch_a);
        }
        assert_eq!(server, replica_a);
        assert_eq!(server, replica_b);
        assert_eq!(server["nodes"][1]["data"]["label"], json!("Renamed"));
        assert_eq!(server["nodes"][1]["position"]["x"], json!(999));
    }

    #[test]
    fn normalizes_garbage_definitions() {
        let mut def = json!("garbage");
        assert!(apply_op(&mut def, &WorkflowOp::NodePut { node: json!({"id": "n"}) }));
        assert_eq!(def["edges"], json!([]));
    }
}
