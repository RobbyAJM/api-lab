import test from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition } from '@api-lab/api-types';
import {
  activityFromOps,
  applyWorkflowOp,
  applyWorkflowOps,
  buildCollabUrl,
  clientToFlowPoint,
  collabColorForUser,
  collabParticipantsToPresenceUsers,
  collabReconnectDelay,
  commitLocalChange,
  containerToFlowPoint,
  createCollabSyncState,
  decodeCollabMessage,
  diffWorkflowDefinitions,
  EMPTY_COLLAB_PRESENCE,
  encodeCollabMessage,
  flowToContainerPoint,
  formatCollabActivity,
  jsonEqual,
  pruneStaleCursors,
  receiveRemoteOps,
  receiveSaved,
  receiveSnapshot,
  reducePresence,
  rejectBatch,
  resolveLocalActivity,
  COLLAB_USER_COLORS,
  type CollabParticipant,
  type CollabSyncState,
  type WorkflowOp,
} from './workflowCollab.ts';

function base(): WorkflowDefinition {
  return {
    schema_version: 1,
    nodes: [
      { id: 'a', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
      { id: 'b', type: 'http_request', position: { x: 200, y: 0 }, data: { label: 'Login' } },
    ],
    edges: [{ id: 'e1', source: 'a', target: 'b' }],
    variables: [],
    settings: { stop_on_failure: true },
  } as WorkflowDefinition;
}

function moveNode(def: WorkflowDefinition, id: string, x: number, y: number): WorkflowDefinition {
  return { ...def, nodes: def.nodes.map((n) => (n.id === id ? { ...n, position: { x, y } } : n)) };
}

function renameNode(def: WorkflowDefinition, id: string, label: string): WorkflowDefinition {
  return { ...def, nodes: def.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, label } } : n)) };
}

// ---------------------------------------------------------------------------
// Protocol encode / decode
// ---------------------------------------------------------------------------

test('encode/decode protocol messages', () => {
  const encoded = encodeCollabMessage({
    type: 'ops',
    batch_id: 'b1',
    ops: [{ op: 'node_set', id: 'a', path: ['data', 'label'], value: 'X' }],
  });
  assert.deepEqual(JSON.parse(encoded), {
    type: 'ops',
    batch_id: 'b1',
    ops: [{ op: 'node_set', id: 'a', path: ['data', 'label'], value: 'X' }],
  });
  const ops = decodeCollabMessage('{"type":"ops","seq":1,"session_id":"s","user_id":"u","batch_id":"b","ops":[]}');
  assert.equal(ops?.type, 'ops');
  assert.equal(decodeCollabMessage('{"type":"ops","seq":1}'), null);
  assert.equal(decodeCollabMessage('{"type":"mystery"}'), null);
  assert.equal(decodeCollabMessage('not json'), null);
  assert.equal(decodeCollabMessage(42), null);
  assert.equal(
    buildCollabUrl('ws://h/api/v1', 'wf 1', 'a&b'),
    'ws://h/api/v1/workflows/wf%201/collab?token=a%26b'
  );
});

// ---------------------------------------------------------------------------
// Op application
// ---------------------------------------------------------------------------

test('applyWorkflowOp is field-level LWW and preserves untouched references', () => {
  const def = base();
  const next = applyWorkflowOps(def, [
    { op: 'node_set', id: 'b', path: ['data', 'label'], value: 'Sign in' },
    { op: 'node_set', id: 'b', path: ['position'], value: { x: 5, y: 6 } },
    { op: 'node_set', id: 'b', path: ['data', 'label'], value: 'Auth' },
  ]);
  assert.equal(next.nodes[1].data.label, 'Auth');
  assert.deepEqual(next.nodes[1].position, { x: 5, y: 6 });
  assert.equal(next.nodes[0], def.nodes[0], 'untouched node keeps identity');
  assert.equal(next.edges, def.edges, 'untouched edges keep identity');
  assert.equal(def.nodes[1].data.label, 'Login', 'input is not mutated');
});

test('no-op ops return the same definition object', () => {
  const def = base();
  assert.equal(applyWorkflowOp(def, { op: 'node_set', id: 'b', path: ['data', 'label'], value: 'Login' }), def);
  assert.equal(applyWorkflowOp(def, { op: 'node_set', id: 'zzz', path: ['position'], value: 1 }), def);
  assert.equal(applyWorkflowOp(def, { op: 'node_set', id: 'b', path: ['id'], value: 'hijack' }), def);
  assert.equal(applyWorkflowOp(def, { op: 'root_set', key: 'nodes', value: [] }), def);
  assert.equal(applyWorkflowOp(def, { op: 'edge_delete', id: 'missing' }), def);
});

test('delete wins over edit, cascades edges and container children', () => {
  let def = applyWorkflowOps(base(), [
    { op: 'node_put', node: { id: 'loop', type: 'loop', position: { x: 0, y: 0 }, data: { label: 'Loop' } } },
    { op: 'node_put', node: { id: 'c1', type: 'delay', parentId: 'loop', position: { x: 0, y: 0 }, data: { label: 'C' } } },
    { op: 'edge_put', edge: { id: 'e2', source: 'b', target: 'c1' } },
  ]);
  def = applyWorkflowOps(def, [
    { op: 'node_delete', id: 'loop' },
    { op: 'node_set', id: 'c1', path: ['data', 'label'], value: 'late edit' },
    { op: 'edge_put', edge: { id: 'e3', source: 'a', target: 'loop' } },
  ]);
  assert.deepEqual(def.nodes.map((n) => n.id), ['a', 'b']);
  assert.deepEqual(def.edges.map((e) => e.id), ['e1']);
});

test('settings and root ops', () => {
  const def = applyWorkflowOps(base(), [
    { op: 'settings_set', key: 'animate_edges', value: false },
    { op: 'settings_unset', key: 'stop_on_failure' },
    { op: 'root_set', key: 'variables', value: [{ key: 'k', value: 'v' }] },
  ]);
  assert.deepEqual(def.settings, { animate_edges: false });
  assert.deepEqual(def.variables, [{ key: 'k', value: 'v' }]);
});

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

test('diff produces minimal field-level ops that reproduce the target', () => {
  const prev = base();
  let next = moveNode(prev, 'b', 10, 20);
  next = renameNode(next, 'a', 'Begin');
  next = {
    ...next,
    nodes: [...next.nodes, { id: 'c', type: 'note', position: { x: 1, y: 1 }, data: { label: 'n' } } as any],
    edges: [{ id: 'e2', source: 'b', target: 'c' }],
    settings: { stop_on_failure: false, animate_edges: true },
  };
  const ops = diffWorkflowDefinitions(prev, next);
  assert.deepEqual(
    ops.map((o) => o.op),
    ['node_set', 'node_set', 'node_put', 'edge_delete', 'edge_put', 'settings_set', 'settings_set']
  );
  assert.deepEqual(ops[0], { op: 'node_set', id: 'a', path: ['data', 'label'], value: 'Begin' });
  assert.ok(jsonEqual(applyWorkflowOps(prev, ops), next));
});

test('diff handles deletes, unsets and type changes', () => {
  const prev = base();
  const next: WorkflowDefinition = {
    ...prev,
    nodes: [{ ...prev.nodes[0], type: 'note' } as any, { ...prev.nodes[1], width: undefined, data: { label: 'Login', extra: undefined } }],
    edges: [],
  };
  const withWidth = { ...prev, nodes: [prev.nodes[0], { ...prev.nodes[1], width: 300 }] };
  const ops = diffWorkflowDefinitions(withWidth, next);
  assert.deepEqual(ops.map((o) => o.op), ['node_put', 'node_unset', 'edge_delete']);
  assert.ok(jsonEqual(applyWorkflowOps(withWidth, ops), next));
  const deleted = diffWorkflowDefinitions(prev, { ...prev, nodes: [prev.nodes[0]], edges: [] });
  assert.deepEqual(deleted, [{ op: 'edge_delete', id: 'e1' }, { op: 'node_delete', id: 'b' }]);
  assert.deepEqual(diffWorkflowDefinitions(prev, prev), []);
});

// ---------------------------------------------------------------------------
// Sync reducer + two-client simulation
// ---------------------------------------------------------------------------

/** Minimal in-memory sequencer with the same semantics as the Rust room. */
class FakeServer {
  seq = 0;
  definition: WorkflowDefinition;
  log: { seq: number; session_id: string; batch_id: string; ops: WorkflowOp[] }[] = [];
  constructor(def: WorkflowDefinition) {
    this.definition = def;
  }
  submit(sessionId: string, batchId: string, ops: WorkflowOp[]) {
    this.definition = applyWorkflowOps(this.definition, ops);
    this.seq += 1;
    const msg = { seq: this.seq, session_id: sessionId, batch_id: batchId, ops };
    this.log.push(msg);
    return msg;
  }
}

class FakeClient {
  state: CollabSyncState;
  outbox: { batchId: string; ops: WorkflowOp[] }[] = [];
  delivered = 0;
  n = 0;
  sessionId: string;
  constructor(sessionId: string, def: WorkflowDefinition) {
    this.sessionId = sessionId;
    this.state = createCollabSyncState(def, 0);
  }
  edit(fn: (d: WorkflowDefinition) => WorkflowDefinition) {
    const res = commitLocalChange(this.state, fn(this.state.visible), `${this.sessionId}-${++this.n}`);
    this.state = res.state;
    if (res.batch) this.outbox.push(res.batch);
  }
  receiveUpTo(server: FakeServer, upto: number) {
    while (this.delivered < upto) {
      const r = receiveRemoteOps(this.state, server.log[this.delivered], this.sessionId);
      assert.equal(r.needsResync, false);
      this.state = r.state;
      this.delivered += 1;
    }
  }
}

test('two clients editing concurrently converge to the server state', () => {
  const server = new FakeServer(base());
  const alice = new FakeClient('A', base());
  const bob = new FakeClient('B', base());

  // Both edit before seeing each other's changes.
  alice.edit((d) => moveNode(d, 'b', 400, 50));
  alice.edit((d) => renameNode(d, 'b', 'Alice label'));
  bob.edit((d) => renameNode(d, 'b', 'Bob label'));
  bob.edit((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== 'a'), edges: [] }));

  // Server receives Bob's first batch, then Alice's two, then Bob's second.
  server.submit('B', bob.outbox[0].batchId, bob.outbox[0].ops);
  // Alice sees Bob's rename while her own edits are still pending: her pending label wins locally.
  alice.receiveUpTo(server, 1);
  assert.equal(alice.state.visible.nodes.find((n) => n.id === 'b')!.data.label, 'Alice label');
  for (const b of alice.outbox) server.submit('A', b.batchId, b.ops);
  server.submit('B', bob.outbox[1].batchId, bob.outbox[1].ops);

  alice.receiveUpTo(server, server.log.length);
  bob.receiveUpTo(server, server.log.length);

  assert.equal(alice.state.pending.length, 0);
  assert.equal(bob.state.pending.length, 0);
  assert.ok(jsonEqual(alice.state.visible, server.definition));
  assert.ok(jsonEqual(bob.state.visible, server.definition));
  const b = server.definition.nodes.find((n) => n.id === 'b')!;
  assert.equal(b.data.label, 'Alice label', 'last writer in server order wins');
  assert.deepEqual(b.position, { x: 400, y: 50 });
  assert.deepEqual(server.definition.nodes.map((n) => n.id), ['b']);
});

test('receiveRemoteOps ignores duplicates and flags gaps', () => {
  const s = createCollabSyncState(base(), 3);
  const dup = receiveRemoteOps(s, { seq: 3, session_id: 'x', batch_id: 'b', ops: [] }, 'me');
  assert.equal(dup.state, s);
  const gap = receiveRemoteOps(s, { seq: 5, session_id: 'x', batch_id: 'b', ops: [] }, 'me');
  assert.equal(gap.needsResync, true);
});

test('own ack keeps the editor object when nothing else changed', () => {
  const local = moveNode(base(), 'b', 9, 9);
  const { state, batch } = commitLocalChange(createCollabSyncState(base()), local, 'x1');
  const acked = receiveRemoteOps(state, { seq: 1, session_id: 'me', batch_id: 'x1', ops: batch!.ops }, 'me');
  assert.equal(acked.state.visible, local);
  assert.equal(acked.state.pending.length, 0);
});

test('reconnect: snapshot rebases pending edits or adopts the local draft', () => {
  const { state } = commitLocalChange(createCollabSyncState(base()), renameNode(base(), 'a', 'Mine'), 'p1');
  const remote = moveNode(base(), 'b', 77, 77);

  const rebased = receiveSnapshot(state, remote, 10, { adoptLocal: false, batchId: 'n' });
  assert.equal(rebased.resend.length, 1);
  assert.equal(rebased.state.seq, 10);
  assert.equal(rebased.state.visible.nodes[0].data.label, 'Mine');
  assert.deepEqual(rebased.state.visible.nodes[1].position, { x: 77, y: 77 });

  const adopted = receiveSnapshot(state, remote, 10, { adoptLocal: true, batchId: 'n' });
  assert.equal(adopted.resend.length, 1);
  assert.equal(adopted.resend[0].batchId, 'n');
  assert.ok(jsonEqual(adopted.state.visible, state.visible));
  assert.ok(jsonEqual(applyWorkflowOps(remote, adopted.resend[0].ops), state.visible));

  const clean = receiveSnapshot(createCollabSyncState(base()), base(), 1, { adoptLocal: true, batchId: 'n' });
  assert.equal(clean.resend.length, 0);
});

test('guarded save: the saved snapshot then the replayed ack keep an acknowledged edit', () => {
  // My rename was acknowledged by the room (seq 1) while an MCP save was in flight.
  const mine = renameNode(base(), 'a', 'Mine');
  const sent = commitLocalChange(createCollabSyncState(base()), mine, 'x1');
  const acked = receiveRemoteOps(sent.state, { seq: 1, session_id: 'me', batch_id: 'x1', ops: sent.batch!.ops }, 'me').state;
  assert.equal(acked.pending.length, 0);
  // The save commits: the room resets onto the saved definition (what onRemoteSaved records)...
  const saved = moveNode(base(), 'b', 50, 50);
  const snap = receiveSnapshot(acked, saved, 2, { adoptLocal: false, batchId: 'n' });
  assert.ok(jsonEqual(snap.state.confirmed, saved));
  // ...and replays the batch it accepted meanwhile on top.
  const replayed = receiveRemoteOps(snap.state, { seq: 3, session_id: 'me', batch_id: 'x1', ops: sent.batch!.ops }, 'me');
  assert.equal(replayed.needsResync, false);
  assert.equal(replayed.state.visible.nodes[0].data.label, 'Mine');
  assert.deepEqual(replayed.state.visible.nodes[1].position, { x: 50, y: 50 });
});

test('receiveSaved advances seq and reports the saved definition', () => {
  const s = createCollabSyncState(base(), 4);
  const ok = receiveSaved(s, 5);
  assert.equal(ok.state.seq, 5);
  assert.equal(ok.savedDefinition, s.confirmed);
  assert.equal(receiveSaved(s, 7).needsResync, true);
  assert.equal(receiveSaved(s, 4).state, s);
});

test('rejectBatch drops the batch and rebases', () => {
  const { state } = commitLocalChange(createCollabSyncState(base()), renameNode(base(), 'a', 'X'), 'r1');
  const next = rejectBatch(state, 'r1');
  assert.equal(next.pending.length, 0);
  assert.equal(next.visible.nodes[0].data.label, 'Start');
  assert.equal(rejectBatch(next, 'r1'), next);
});

// ---------------------------------------------------------------------------
// Presence & cursors
// ---------------------------------------------------------------------------

const p = (session: string, user: string, name: string): CollabParticipant => ({
  session_id: session,
  user_id: user,
  name,
  email: `${name}@x`,
  avatar: '',
});

test('reducePresence tracks participants and remote cursors', () => {
  let s = reducePresence(
    EMPTY_COLLAB_PRESENCE,
    {
      type: 'welcome',
      protocol: 1,
      session_id: 's1',
      seq: 0,
      version: 1,
      definition: base(),
      participants: [p('s1', 'u1', 'Me'), { ...p('s2', 'u2', 'Bob'), cursor: { x: 1, y: 2 } }],
    },
    's1',
    100
  );
  assert.equal(s.participants.length, 2);
  assert.deepEqual(Object.keys(s.cursors), ['s2']);
  s = reducePresence(s, { type: 'participant_joined', participant: p('s3', 'u3', 'Cy') }, 's1', 100);
  s = reducePresence(s, { type: 'cursor', session_id: 's3', user_id: 'u3', position: { x: 5, y: 6 } }, 's1', 110);
  s = reducePresence(s, { type: 'cursor', session_id: 's1', user_id: 'u1', position: { x: 5, y: 6 } }, 's1', 110);
  assert.deepEqual(Object.keys(s.cursors).sort(), ['s2', 's3']);
  s = reducePresence(s, { type: 'participant_updated', participant: { ...p('s3', 'u3', 'Cy'), activity: { kind: 'moving', node_id: 'b' } } }, 's1', 120);
  assert.equal(s.participants.find((x) => x.session_id === 's3')?.activity?.kind, 'moving');
  s = reducePresence(s, { type: 'cursor', session_id: 's2', user_id: 'u2', position: null }, 's1', 130);
  s = reducePresence(s, { type: 'participant_left', session_id: 's3', user_id: 'u3' }, 's1', 140);
  assert.deepEqual(Object.keys(s.cursors), []);
  assert.deepEqual(s.participants.map((x) => x.session_id).sort(), ['s1', 's2']);
});

test('pruneStaleCursors drops old cursors only', () => {
  const s = {
    participants: [],
    cursors: {
      a: { sessionId: 'a', userId: 'u', position: { x: 0, y: 0 }, updatedAt: 0 },
      b: { sessionId: 'b', userId: 'u', position: { x: 0, y: 0 }, updatedAt: 900 },
    },
  };
  assert.deepEqual(Object.keys(pruneStaleCursors(s, 1000, 500).cursors), ['b']);
  const fresh = pruneStaleCursors(s, 1000, 5000);
  assert.equal(fresh, s);
});

test('participants map to deduped presence users excluding me', () => {
  const users = collabParticipantsToPresenceUsers(
    [p('s1', 'u1', 'Me'), p('s2', 'u2', 'Zed'), p('s3', 'u2', 'Zed'), p('s4', 'u3', 'Amy')],
    'u1'
  );
  assert.deepEqual(users.map((u) => u.name), ['Amy', 'Zed']);
});

test('cursor coordinate transforms round-trip across pan and zoom', () => {
  const vp = { x: 120, y: -40, zoom: 1.5 };
  const flow = { x: 100, y: 200 };
  const screen = flowToContainerPoint(flow, vp);
  assert.deepEqual(screen, { x: 270, y: 260 });
  assert.deepEqual(containerToFlowPoint(screen, vp), flow);
  assert.deepEqual(clientToFlowPoint({ clientX: 280, clientY: 300 }, { left: 10, top: 40 }, vp), flow);
  // Same flow point stays attached to the same canvas spot when the viewer pans/zooms.
  const zoomedOut = flowToContainerPoint(flow, { x: 0, y: 0, zoom: 0.5 });
  assert.deepEqual(zoomedOut, { x: 50, y: 100 });
  assert.deepEqual(containerToFlowPoint({ x: 10, y: 10 }, { x: 0, y: 0, zoom: 0 }), { x: 10, y: 10 });
});

test('user colours are stable and from the palette', () => {
  const c = collabColorForUser('2b5c0c9e-1111-4222-8333-444455556666');
  assert.equal(c, collabColorForUser('2b5c0c9e-1111-4222-8333-444455556666'));
  assert.ok((COLLAB_USER_COLORS as readonly string[]).includes(c));
  const spread = new Set(Array.from({ length: 40 }, (_, i) => collabColorForUser(`user-${i}`)));
  assert.ok(spread.size >= 5);
});

test('activity labels and inference', () => {
  const nodes = base().nodes;
  assert.equal(formatCollabActivity({ kind: 'moving', node_id: 'b' }, nodes), 'moving Login');
  const unnamed = [{ ...nodes[1], data: { label: '' } }];
  assert.equal(formatCollabActivity({ kind: 'editing', node_id: 'b' }, unnamed), 'editing HTTP Request');
  assert.equal(formatCollabActivity({ kind: 'editing', node_id: 'gone' }, nodes), null);
  assert.equal(formatCollabActivity(null, nodes), null);

  assert.deepEqual(activityFromOps([{ op: 'node_set', id: 'b', path: ['position'], value: {} }]), { kind: 'moving', node_id: 'b' });
  assert.deepEqual(activityFromOps([{ op: 'node_set', id: 'b', path: ['data', 'url'], value: 'x' }]), { kind: 'editing', node_id: 'b' });
  assert.deepEqual(activityFromOps([{ op: 'edge_put', edge: { id: 'e', source: 'a', target: 'b' } }]), { kind: 'connecting', node_id: 'b' });
  assert.equal(activityFromOps([{ op: 'edge_delete', id: 'e' }]), null);

  const moving = { kind: 'moving' as const, node_id: 'b' };
  assert.deepEqual(
    resolveLocalActivity({ opActivity: moving, opActivityAt: 0, now: 100, selectedNodeId: 'a', inspectorOpen: true }),
    moving
  );
  assert.deepEqual(
    resolveLocalActivity({ opActivity: moving, opActivityAt: 0, now: 10_000, selectedNodeId: 'a', inspectorOpen: true }),
    { kind: 'editing', node_id: 'a' }
  );
  assert.equal(
    resolveLocalActivity({ opActivity: null, opActivityAt: 0, now: 0, selectedNodeId: null, inspectorOpen: false }),
    null
  );
});

test('reconnect backoff grows and caps', () => {
  assert.equal(collabReconnectDelay(0), 500);
  assert.equal(collabReconnectDelay(2), 2000);
  assert.equal(collabReconnectDelay(50), 15_000);
});
