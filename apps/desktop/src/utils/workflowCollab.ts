/**
 * Real-time collaborative workflow editing — client protocol & pure state reducers.
 *
 * Mirrors `packages/rust-core/src/collab.rs`. The server sequences op batches; every replica
 * applies the same ops in the same order with `applyWorkflowOp`, so all canvases converge.
 * Conflicts resolve as last-writer-wins (server order) per node field path; delete wins over
 * a concurrent edit; connections to missing nodes are dropped.
 *
 * Local edits are optimistic: the client keeps `confirmed` (server state at `seq`) plus
 * `pending` (own batches not yet acknowledged). The canvas shows `pending` rebased onto
 * `confirmed`, so remote edits never wipe out in-flight local edits.
 */
import type { PresenceUser, WorkflowDefinition, WorkflowNode } from '@api-lab/api-types';

export const COLLAB_PROTOCOL_VERSION = 1;
export const COLLAB_CURSOR_INTERVAL_MS = 50;
export const COLLAB_FLUSH_INTERVAL_MS = 50;
export const COLLAB_ACTIVITY_TTL_MS = 1500;
export const COLLAB_CURSOR_STALE_MS = 30_000;
export const COLLAB_PING_INTERVAL_MS = 15_000;
export const COLLAB_PARENT_ID_FIELD = 'parentId';
const MAX_PATH_DEPTH = 4;

type Json = unknown;
type JsonObject = Record<string, Json>;

export type WorkflowOp =
  | { op: 'node_put'; node: JsonObject }
  | { op: 'node_set'; id: string; path: string[]; value: Json }
  | { op: 'node_unset'; id: string; path: string[] }
  | { op: 'node_delete'; id: string }
  | { op: 'edge_put'; edge: JsonObject }
  | { op: 'edge_delete'; id: string }
  | { op: 'settings_set'; key: string; value: Json }
  | { op: 'settings_unset'; key: string }
  | { op: 'root_set'; key: string; value: Json }
  | { op: 'root_unset'; key: string };

export interface CursorPosition {
  x: number;
  y: number;
}

export type ActivityKind = 'moving' | 'resizing' | 'editing' | 'selecting' | 'connecting' | 'other';

export interface CollabActivity {
  kind: ActivityKind;
  node_id?: string;
}

export interface CollabParticipant {
  session_id: string;
  user_id: string;
  name: string;
  email: string;
  avatar: string;
  activity?: CollabActivity | null;
  cursor?: CursorPosition | null;
}

export type CollabClientMessage =
  | { type: 'ops'; batch_id: string; ops: WorkflowOp[] }
  | { type: 'cursor'; position: CursorPosition | null }
  | { type: 'activity'; activity: CollabActivity | null }
  | { type: 'resync' }
  | { type: 'ping' };

export type CollabServerMessage =
  | {
      type: 'welcome';
      protocol: number;
      session_id: string;
      seq: number;
      version: number;
      definition: WorkflowDefinition;
      participants: CollabParticipant[];
    }
  | { type: 'snapshot'; seq: number; version: number; definition: WorkflowDefinition; reason: string }
  | { type: 'participant_joined'; participant: CollabParticipant }
  | { type: 'participant_updated'; participant: CollabParticipant }
  | { type: 'participant_left'; session_id: string; user_id: string }
  | { type: 'ops'; seq: number; session_id: string; user_id: string; batch_id: string; ops: WorkflowOp[] }
  | { type: 'rejected'; batch_id: string; reason: string }
  | { type: 'cursor'; session_id: string; user_id: string; position: CursorPosition | null }
  | { type: 'saved'; seq: number; version: number }
  | { type: 'pong' }
  | { type: 'error'; message: string };

const SERVER_TYPES = new Set([
  'welcome',
  'snapshot',
  'participant_joined',
  'participant_updated',
  'participant_left',
  'ops',
  'rejected',
  'cursor',
  'saved',
  'pong',
  'error',
]);

// ---------------------------------------------------------------------------
// Encode / decode
// ---------------------------------------------------------------------------

export function encodeCollabMessage(msg: CollabClientMessage): string {
  return JSON.stringify(msg);
}

/** Parses a server frame; returns null for anything that isn't a known protocol message. */
export function decodeCollabMessage(raw: unknown): CollabServerMessage | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.type !== 'string' || !SERVER_TYPES.has(parsed.type)) {
    return null;
  }
  const msg = parsed as CollabServerMessage;
  if ((msg.type === 'ops' && !Array.isArray(msg.ops)) || (msg.type === 'welcome' && !Array.isArray(msg.participants))) {
    return null;
  }
  return msg;
}

export function buildCollabUrl(wsBase: string, workflowId: string, token: string): string {
  return `${wsBase}/workflows/${encodeURIComponent(workflowId)}/collab?token=${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Structural JSON equality; `undefined` object members count as absent (JSON semantics). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!jsonEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function idOf(v: unknown): string | undefined {
  return isObject(v) && typeof v.id === 'string' ? v.id : undefined;
}

const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128;

export function isValidOp(op: WorkflowOp): boolean {
  switch (op.op) {
    case 'node_put':
      return isObject(op.node) && validId(op.node.id);
    case 'node_set':
    case 'node_unset':
      return (
        validId(op.id) &&
        Array.isArray(op.path) &&
        op.path.length > 0 &&
        op.path.length <= MAX_PATH_DEPTH &&
        op.path[0] !== 'id' &&
        op.path.every((s) => typeof s === 'string' && s.length > 0)
      );
    case 'node_delete':
    case 'edge_delete':
      return validId(op.id);
    case 'edge_put':
      return (
        isObject(op.edge) &&
        validId(op.edge.id) &&
        typeof op.edge.source === 'string' &&
        typeof op.edge.target === 'string'
      );
    case 'settings_set':
    case 'settings_unset':
      return typeof op.key === 'string' && op.key.length > 0;
    case 'root_set':
    case 'root_unset':
      return typeof op.key === 'string' && !['', 'nodes', 'edges', 'settings'].includes(op.key);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Op application (copy-on-write; untouched nodes/edges keep their object identity)
// ---------------------------------------------------------------------------

function withPath(target: unknown, path: string[], value: unknown): JsonObject {
  const base: JsonObject = isObject(target) ? { ...target } : {};
  const [head, ...rest] = path;
  base[head] = rest.length === 0 ? value : withPath(base[head], rest, value);
  return base;
}

function getPath(target: unknown, path: string[]): { found: boolean; value: unknown } {
  let cur: unknown = target;
  for (const seg of path) {
    if (!isObject(cur) || !(seg in cur) || cur[seg] === undefined) return { found: false, value: undefined };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}

function withoutPath(target: JsonObject, path: string[]): JsonObject {
  const [head, ...rest] = path;
  const copy: JsonObject = { ...target };
  if (rest.length === 0) {
    delete copy[head];
  } else {
    copy[head] = withoutPath(copy[head] as JsonObject, rest);
  }
  return copy;
}

function collectDeletedIds(nodes: readonly unknown[], root: string): Set<string> {
  const deleted = new Set([root]);
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const node of nodes) {
      const id = idOf(node);
      if (id && !deleted.has(id) && isObject(node) && node[COLLAB_PARENT_ID_FIELD] === parent) {
        deleted.add(id);
        queue.push(id);
      }
    }
  }
  return deleted;
}

/** Applies one op. Returns the same definition object when the op is a no-op. */
export function applyWorkflowOp(def: WorkflowDefinition, op: WorkflowOp): WorkflowDefinition {
  if (!isValidOp(op)) return def;
  const nodes = (Array.isArray(def.nodes) ? def.nodes : []) as unknown as JsonObject[];
  const edges = (Array.isArray(def.edges) ? def.edges : []) as unknown as JsonObject[];
  const withNodes = (next: JsonObject[]) => ({ ...def, nodes: next as unknown as WorkflowNode[] });
  const withEdges = (next: JsonObject[]) => ({ ...def, edges: next as unknown as WorkflowDefinition['edges'] });

  switch (op.op) {
    case 'node_put': {
      const idx = nodes.findIndex((n) => idOf(n) === op.node.id);
      if (idx === -1) return withNodes([...nodes, op.node]);
      if (jsonEqual(nodes[idx], op.node)) return def;
      const next = nodes.slice();
      next[idx] = op.node;
      return withNodes(next);
    }
    case 'node_set': {
      const idx = nodes.findIndex((n) => idOf(n) === op.id);
      if (idx === -1) return def;
      const current = getPath(nodes[idx], op.path);
      if (current.found && jsonEqual(current.value, op.value)) return def;
      const next = nodes.slice();
      next[idx] = withPath(nodes[idx], op.path, op.value);
      return withNodes(next);
    }
    case 'node_unset': {
      const idx = nodes.findIndex((n) => idOf(n) === op.id);
      if (idx === -1) return def;
      const parent = getPath(nodes[idx], op.path.slice(0, -1));
      const last = op.path[op.path.length - 1];
      if (!parent.found || !isObject(parent.value) || !(last in parent.value)) return def;
      const next = nodes.slice();
      next[idx] = withoutPath(nodes[idx], op.path);
      return withNodes(next);
    }
    case 'node_delete': {
      if (!nodes.some((n) => idOf(n) === op.id)) return def;
      const deleted = collectDeletedIds(nodes, op.id);
      const touches = (e: JsonObject) =>
        deleted.has(e.source as string) || deleted.has(e.target as string);
      return {
        ...def,
        nodes: nodes.filter((n) => !deleted.has(idOf(n) ?? '')) as unknown as WorkflowNode[],
        edges: edges.filter((e) => !touches(e)) as unknown as WorkflowDefinition['edges'],
      };
    }
    case 'edge_put': {
      const ids = new Set(nodes.map(idOf));
      if (!ids.has(op.edge.source as string) || !ids.has(op.edge.target as string)) return def;
      const idx = edges.findIndex((e) => idOf(e) === op.edge.id);
      if (idx === -1) return withEdges([...edges, op.edge]);
      if (jsonEqual(edges[idx], op.edge)) return def;
      const next = edges.slice();
      next[idx] = op.edge;
      return withEdges(next);
    }
    case 'edge_delete': {
      if (!edges.some((e) => idOf(e) === op.id)) return def;
      return withEdges(edges.filter((e) => idOf(e) !== op.id));
    }
    case 'settings_set': {
      const settings = (isObject(def.settings) ? def.settings : {}) as JsonObject;
      if (op.key in settings && jsonEqual(settings[op.key], op.value)) return def;
      return { ...def, settings: { ...settings, [op.key]: op.value } };
    }
    case 'settings_unset': {
      const settings = def.settings as JsonObject | undefined;
      if (!isObject(settings) || !(op.key in settings)) return def;
      const next = { ...settings };
      delete next[op.key];
      return { ...def, settings: next };
    }
    case 'root_set': {
      const root = def as unknown as JsonObject;
      if (op.key in root && jsonEqual(root[op.key], op.value)) return def;
      return { ...def, [op.key]: op.value };
    }
    case 'root_unset': {
      const root = def as unknown as JsonObject;
      if (!(op.key in root)) return def;
      const next = { ...root };
      delete next[op.key];
      return next as unknown as WorkflowDefinition;
    }
  }
}

export function applyWorkflowOps(def: WorkflowDefinition, ops: readonly WorkflowOp[]): WorkflowDefinition {
  let cur = def;
  for (const op of ops) cur = applyWorkflowOp(cur, op);
  return cur;
}

// ---------------------------------------------------------------------------
// Diff: editor state change -> minimal ops (field-level, so LWW stays fine-grained)
// ---------------------------------------------------------------------------

function diffObjectKeys(
  prev: JsonObject,
  next: JsonObject,
  skip: (key: string) => boolean,
  onSet: (key: string, value: Json) => void,
  onUnset: (key: string) => void
): void {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    if (skip(key)) continue;
    const a = prev[key];
    const b = next[key];
    if (b === undefined) {
      if (a !== undefined) onUnset(key);
    } else if (!jsonEqual(a, b)) {
      onSet(key, b);
    }
  }
}

function plain<T>(v: T): T {
  // Drop `undefined` members so ops survive the JSON round-trip identically on every replica.
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export function diffWorkflowDefinitions(prev: WorkflowDefinition, next: WorkflowDefinition): WorkflowOp[] {
  if (prev === next) return [];
  const nodeOps: WorkflowOp[] = [];
  const edgeDeletes: WorkflowOp[] = [];
  const edgePuts: WorkflowOp[] = [];
  const nodeDeletes: WorkflowOp[] = [];
  const tailOps: WorkflowOp[] = [];

  const prevNodes = new Map((prev.nodes || []).map((n) => [n.id, n as unknown as JsonObject]));
  const nextNodes = new Map((next.nodes || []).map((n) => [n.id, n as unknown as JsonObject]));
  if (prev.nodes !== next.nodes) {
    for (const [id, node] of nextNodes) {
      const before = prevNodes.get(id);
      if (!before) {
        nodeOps.push({ op: 'node_put', node: plain(node) });
        continue;
      }
      if (before === node) continue;
      if (before.type !== node.type) {
        nodeOps.push({ op: 'node_put', node: plain(node) });
        continue;
      }
      diffObjectKeys(
        before,
        node,
        (k) => k === 'id',
        (key, value) => {
          if (key === 'data' && isObject(before.data) && isObject(value)) {
            diffObjectKeys(
              before.data,
              value,
              () => false,
              (dk, dv) => nodeOps.push({ op: 'node_set', id, path: ['data', dk], value: plain(dv) }),
              (dk) => nodeOps.push({ op: 'node_unset', id, path: ['data', dk] })
            );
          } else {
            nodeOps.push({ op: 'node_set', id, path: [key], value: plain(value) });
          }
        },
        (key) => nodeOps.push({ op: 'node_unset', id, path: [key] })
      );
    }
    for (const id of prevNodes.keys()) {
      if (!nextNodes.has(id)) nodeDeletes.push({ op: 'node_delete', id });
    }
  }

  if (prev.edges !== next.edges) {
    const prevEdges = new Map((prev.edges || []).map((e) => [e.id, e]));
    const nextEdges = new Map((next.edges || []).map((e) => [e.id, e]));
    for (const id of prevEdges.keys()) {
      if (!nextEdges.has(id)) edgeDeletes.push({ op: 'edge_delete', id });
    }
    for (const [id, edge] of nextEdges) {
      const before = prevEdges.get(id);
      if (before !== edge && !jsonEqual(before, edge)) {
        edgePuts.push({ op: 'edge_put', edge: plain(edge) as unknown as JsonObject });
      }
    }
  }

  if (prev.settings !== next.settings) {
    diffObjectKeys(
      (prev.settings || {}) as JsonObject,
      (next.settings || {}) as JsonObject,
      () => false,
      (key, value) => tailOps.push({ op: 'settings_set', key, value: plain(value) }),
      (key) => tailOps.push({ op: 'settings_unset', key })
    );
  }

  diffObjectKeys(
    prev as unknown as JsonObject,
    next as unknown as JsonObject,
    (k) => k === 'nodes' || k === 'edges' || k === 'settings',
    (key, value) => tailOps.push({ op: 'root_set', key, value: plain(value) }),
    (key) => tailOps.push({ op: 'root_unset', key })
  );

  // Nodes before edges (edge_put needs both ends), node deletes after edges.
  return [...nodeOps, ...edgeDeletes, ...edgePuts, ...nodeDeletes, ...tailOps];
}

// ---------------------------------------------------------------------------
// Sync state reducer (optimistic local edits rebased on server order)
// ---------------------------------------------------------------------------

export interface PendingBatch {
  batchId: string;
  ops: WorkflowOp[];
}

export interface CollabSyncState {
  confirmed: WorkflowDefinition;
  seq: number;
  pending: PendingBatch[];
  visible: WorkflowDefinition;
}

export function createCollabSyncState(definition: WorkflowDefinition, seq = 0): CollabSyncState {
  return { confirmed: definition, seq, pending: [], visible: definition };
}

function rebase(confirmed: WorkflowDefinition, pending: PendingBatch[]): WorkflowDefinition {
  let cur = confirmed;
  for (const b of pending) cur = applyWorkflowOps(cur, b.ops);
  return cur;
}

/** Records a local edit. `batch` is null when nothing changed. */
export function commitLocalChange(
  state: CollabSyncState,
  nextVisible: WorkflowDefinition,
  batchId: string
): { state: CollabSyncState; batch: PendingBatch | null } {
  const ops = diffWorkflowDefinitions(state.visible, nextVisible);
  if (ops.length === 0) {
    return { state: nextVisible === state.visible ? state : { ...state, visible: nextVisible }, batch: null };
  }
  const batch = { batchId, ops };
  return { state: { ...state, pending: [...state.pending, batch], visible: nextVisible }, batch };
}

export interface ReceiveOpsResult {
  state: CollabSyncState;
  /** True when a seq gap was detected; the caller must request a resync. */
  needsResync: boolean;
}

export function receiveRemoteOps(
  state: CollabSyncState,
  msg: { seq: number; session_id: string; batch_id: string; ops: WorkflowOp[] },
  mySessionId: string | null
): ReceiveOpsResult {
  if (msg.seq <= state.seq) return { state, needsResync: false };
  if (msg.seq !== state.seq + 1) return { state, needsResync: true };
  const confirmed = applyWorkflowOps(state.confirmed, msg.ops);
  let pending = state.pending;
  if (mySessionId !== null && msg.session_id === mySessionId) {
    pending = pending.filter((b) => b.batchId !== msg.batch_id);
  }
  // Fast path: our own head batch acknowledged with nothing else in flight -> keep the editor's
  // object so the canvas doesn't re-render.
  const visible =
    pending.length === 0 && pending !== state.pending && jsonEqual(confirmed, state.visible)
      ? state.visible
      : rebase(confirmed, pending);
  return { state: { confirmed, seq: msg.seq, pending, visible }, needsResync: false };
}

/**
 * Resets onto a server snapshot. With `adoptLocal` (we are alone in the room and hold an unsaved
 * local draft) the local view is kept and re-expressed as one batch against the snapshot;
 * otherwise in-flight batches are rebased onto the snapshot. Returns batches to (re)send.
 */
export function receiveSnapshot(
  state: CollabSyncState,
  definition: WorkflowDefinition,
  seq: number,
  options: { adoptLocal: boolean; batchId: string }
): { state: CollabSyncState; resend: PendingBatch[] } {
  if (options.adoptLocal) {
    const ops = diffWorkflowDefinitions(definition, state.visible);
    const pending = ops.length > 0 ? [{ batchId: options.batchId, ops }] : [];
    return {
      state: { confirmed: definition, seq, pending, visible: pending.length > 0 ? state.visible : definition },
      resend: pending,
    };
  }
  const visible = rebase(definition, state.pending);
  return {
    state: {
      confirmed: definition,
      seq,
      pending: state.pending,
      visible: jsonEqual(visible, state.visible) ? state.visible : visible,
    },
    resend: state.pending,
  };
}

/** A REST save consumed one server seq; returns the definition the save corresponds to. */
export function receiveSaved(
  state: CollabSyncState,
  seq: number
): { state: CollabSyncState; needsResync: boolean; savedDefinition: WorkflowDefinition } {
  if (seq <= state.seq) return { state, needsResync: false, savedDefinition: state.confirmed };
  if (seq !== state.seq + 1) return { state, needsResync: true, savedDefinition: state.confirmed };
  return { state: { ...state, seq }, needsResync: false, savedDefinition: state.confirmed };
}

export function rejectBatch(state: CollabSyncState, batchId: string): CollabSyncState {
  const pending = state.pending.filter((b) => b.batchId !== batchId);
  if (pending.length === state.pending.length) return state;
  return { ...state, pending, visible: rebase(state.confirmed, pending) };
}

// ---------------------------------------------------------------------------
// Participants & cursors
// ---------------------------------------------------------------------------

export interface RemoteCursor {
  sessionId: string;
  userId: string;
  position: CursorPosition;
  updatedAt: number;
}

export interface CollabPresenceState {
  participants: CollabParticipant[];
  cursors: Record<string, RemoteCursor>;
}

export const EMPTY_COLLAB_PRESENCE: CollabPresenceState = { participants: [], cursors: {} };

function upsertParticipant(list: CollabParticipant[], p: CollabParticipant): CollabParticipant[] {
  return [...list.filter((x) => x.session_id !== p.session_id), p];
}

/** Applies presence-related server messages. Own session is excluded from cursors. */
export function reducePresence(
  state: CollabPresenceState,
  msg: CollabServerMessage,
  mySessionId: string | null,
  now: number
): CollabPresenceState {
  switch (msg.type) {
    case 'welcome': {
      const cursors: Record<string, RemoteCursor> = {};
      for (const p of msg.participants) {
        if (p.session_id !== msg.session_id && p.cursor) {
          cursors[p.session_id] = { sessionId: p.session_id, userId: p.user_id, position: p.cursor, updatedAt: now };
        }
      }
      return { participants: msg.participants, cursors };
    }
    case 'participant_joined':
    case 'participant_updated':
      return { ...state, participants: upsertParticipant(state.participants, msg.participant) };
    case 'participant_left': {
      const cursors = { ...state.cursors };
      delete cursors[msg.session_id];
      return { participants: state.participants.filter((p) => p.session_id !== msg.session_id), cursors };
    }
    case 'cursor': {
      if (msg.session_id === mySessionId) return state;
      const cursors = { ...state.cursors };
      if (msg.position && Number.isFinite(msg.position.x) && Number.isFinite(msg.position.y)) {
        cursors[msg.session_id] = { sessionId: msg.session_id, userId: msg.user_id, position: msg.position, updatedAt: now };
      } else {
        delete cursors[msg.session_id];
      }
      return { ...state, cursors };
    }
    default:
      return state;
  }
}

export function pruneStaleCursors(state: CollabPresenceState, now: number, maxAgeMs = COLLAB_CURSOR_STALE_MS): CollabPresenceState {
  let changed = false;
  const cursors: Record<string, RemoteCursor> = {};
  for (const [k, c] of Object.entries(state.cursors)) {
    if (now - c.updatedAt <= maxAgeMs) cursors[k] = c;
    else changed = true;
  }
  return changed ? { ...state, cursors } : state;
}

/** Other users in the room as presence users (one per user, sorted by name). */
export function collabParticipantsToPresenceUsers(
  participants: CollabParticipant[],
  currentUserId?: string | null
): PresenceUser[] {
  const byUser = new Map<string, PresenceUser>();
  for (const p of participants) {
    if (currentUserId && p.user_id === currentUserId) continue;
    byUser.set(p.user_id, { user_id: p.user_id, name: p.name, email: p.email, avatar: p.avatar });
  }
  return Array.from(byUser.values()).sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Canvas coordinates
// ---------------------------------------------------------------------------

export interface ViewportTransform {
  x: number;
  y: number;
  zoom: number;
}

/** Flow (canvas) coordinates -> pixel offset inside the canvas container. */
export function flowToContainerPoint(p: CursorPosition, vp: ViewportTransform): CursorPosition {
  return { x: p.x * vp.zoom + vp.x, y: p.y * vp.zoom + vp.y };
}

/** Pixel offset inside the canvas container -> flow (canvas) coordinates. */
export function containerToFlowPoint(p: CursorPosition, vp: ViewportTransform): CursorPosition {
  const zoom = vp.zoom || 1;
  return { x: (p.x - vp.x) / zoom, y: (p.y - vp.y) / zoom };
}

/** Client (window) coordinates -> flow coordinates, given the container's bounding rect. */
export function clientToFlowPoint(
  client: { clientX: number; clientY: number },
  rect: { left: number; top: number },
  vp: ViewportTransform
): CursorPosition {
  return containerToFlowPoint({ x: client.clientX - rect.left, y: client.clientY - rect.top }, vp);
}

export function isPointInBounds(p: CursorPosition, size: { width: number; height: number }, margin = 0): boolean {
  return p.x >= -margin && p.y >= -margin && p.x <= size.width + margin && p.y <= size.height + margin;
}

// ---------------------------------------------------------------------------
// Identity colours & activity labels
// ---------------------------------------------------------------------------

/** Distinct hues that read on the mineral dark canvas; label text on them is dark. */
export const COLLAB_USER_COLORS = [
  '#38bdf8',
  '#a78bfa',
  '#f472b6',
  '#34d399',
  '#fb923c',
  '#facc15',
  '#60a5fa',
  '#f87171',
] as const;

/** Stable colour per user id (FNV-1a hash), identical across sessions and machines. */
export function collabColorForUser(userId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < userId.length; i++) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return COLLAB_USER_COLORS[hash % COLLAB_USER_COLORS.length];
}

const NODE_TYPE_LABELS: Record<string, string> = {
  start: 'Start',
  http_request: 'HTTP Request',
  grpc_unary: 'gRPC Request',
  grpc_stream: 'gRPC Stream',
  fix_session: 'FIX Session',
  fix_send: 'FIX Send',
  note: 'Note',
};

export function describeNode(node: Pick<WorkflowNode, 'type' | 'data'> | undefined): string {
  if (!node) return 'a node';
  const label = typeof node.data?.label === 'string' ? node.data.label.trim() : '';
  if (label) return label;
  return NODE_TYPE_LABELS[node.type] ?? String(node.type).replace(/_/g, ' ');
}

const ACTIVITY_VERBS: Record<ActivityKind, string> = {
  moving: 'moving',
  resizing: 'resizing',
  editing: 'editing',
  selecting: 'on',
  connecting: 'connecting',
  other: 'on',
};

/** e.g. "moving Login", "editing HTTP Request", "connecting Login". */
export function formatCollabActivity(
  activity: CollabActivity | null | undefined,
  nodes: readonly WorkflowNode[]
): string | null {
  if (!activity) return null;
  const verb = ACTIVITY_VERBS[activity.kind] ?? 'on';
  if (!activity.node_id) return activity.kind === 'connecting' ? 'connecting nodes' : null;
  const node = nodes.find((n) => n.id === activity.node_id);
  if (!node) return null;
  return `${verb} ${describeNode(node)}`;
}

/** Infers what the local user is doing from the ops they just produced. */
export function activityFromOps(ops: readonly WorkflowOp[]): CollabActivity | null {
  let fallback: CollabActivity | null = null;
  for (const op of ops) {
    if (op.op === 'node_set' || op.op === 'node_unset') {
      const head = op.path[0];
      if (head === 'position') return { kind: 'moving', node_id: op.id };
      if (head === 'width' || head === 'height') return { kind: 'resizing', node_id: op.id };
      fallback ??= { kind: 'editing', node_id: op.id };
    } else if (op.op === 'edge_put') {
      fallback ??= { kind: 'connecting', node_id: op.edge.target as string };
    }
  }
  return fallback;
}

/** Activity to advertise: a recent op-derived activity wins over selection/inspector state. */
export function resolveLocalActivity(params: {
  opActivity: CollabActivity | null;
  opActivityAt: number;
  now: number;
  selectedNodeId: string | null;
  inspectorOpen: boolean;
  ttlMs?: number;
}): CollabActivity | null {
  const ttl = params.ttlMs ?? COLLAB_ACTIVITY_TTL_MS;
  if (params.opActivity && params.now - params.opActivityAt <= ttl) return params.opActivity;
  if (params.selectedNodeId) {
    return { kind: params.inspectorOpen ? 'editing' : 'selecting', node_id: params.selectedNodeId };
  }
  return null;
}

export function sameActivity(a: CollabActivity | null | undefined, b: CollabActivity | null | undefined): boolean {
  return (a?.kind ?? null) === (b?.kind ?? null) && (a?.node_id ?? null) === (b?.node_id ?? null);
}

/** Exponential reconnect backoff capped at 15s. */
export function collabReconnectDelay(attempt: number): number {
  return Math.min(15_000, 500 * 2 ** Math.max(0, Math.min(attempt, 5)));
}

let batchCounter = 0;
export function nextCollabBatchId(): string {
  batchCounter = (batchCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${Date.now().toString(36)}-${batchCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
