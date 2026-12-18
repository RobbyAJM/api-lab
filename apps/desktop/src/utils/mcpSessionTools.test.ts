import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FixMessageEvent, GrpcExecutionRequest, GrpcExecutionResponse } from '@api-lab/api-types';
import {
  buildFixRaw,
  createSessionTools,
  EventBuffer,
  fixMessagesAfter,
  pageFixMessages,
  shapeFixMessage,
  type SessionToolDeps,
} from './mcpSessionTools.ts';
import { dispatchMcpCall } from './mcpTools.ts';
import { MASKED, REDACTED } from './mcpRedact.ts';
import type { FixSessionRuntimeState } from './fixSession.ts';

const SECRET = 'tok-secret-123';
const SOH = '\u0001';

test('event buffer: cursors, limits and waiting', async () => {
  const b = new EventBuffer<string>(3);
  assert.deepEqual(b.read(0, 10), { events: [], cursor: 0, dropped: 0, more: false });
  for (const x of ['a', 'b', 'c', 'd']) b.push(x);
  const all = b.read(0, 10);
  assert.deepEqual(all.events.map((e) => e.item), ['b', 'c', 'd']);
  assert.equal(all.dropped, 1, 'a fell out of the buffer');
  assert.equal(all.cursor, 4);
  const page = b.read(1, 1);
  assert.deepEqual([page.events[0].item, page.cursor, page.more], ['b', 2, true]);
  assert.deepEqual(b.read(4, 10).events, []);

  const t0 = Date.now();
  setTimeout(() => b.push('e'), 20);
  await b.waitAfter(4, 2000);
  assert.ok(Date.now() - t0 < 1000, 'woke on push');
  await b.waitAfter(5, 10); // times out quietly
});

test('FIX helpers: masking, cursors, raw building', () => {
  const msg: FixMessageEvent = {
    direction: 'out',
    raw: `8=FIX.4.4${SOH}35=A${SOH}553=user${SOH}554=hunter2${SOH}96=tok${SOH}`,
    fields: [['8', 'FIX.4.4'], ['35', 'A'], ['553', 'user'], ['554', 'hunter2'], ['96', 'tok']],
    sensitive_fields: [{ field_index: 4, tag: '96', value: 'tok' }],
    message_type: 'A',
    sequence_number: 1,
    is_admin: true,
    timestamp: 't',
  };
  const shaped = shapeFixMessage(msg);
  assert.equal(shaped.raw, `8=FIX.4.4|35=A|553=user|554=${REDACTED}|96=${REDACTED}`);
  assert.deepEqual(shaped.fields[3], ['554', REDACTED]);
  assert.deepEqual(shaped.fields[4], ['96', REDACTED]);
  assert.ok(!JSON.stringify(shaped).includes('hunter2'));

  const newestFirst = [{ id: 'm3' }, { id: 'm2' }, { id: 'm1' }];
  assert.deepEqual(fixMessagesAfter(newestFirst, null).messages.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert.deepEqual(fixMessagesAfter(newestFirst, 'm1').messages.map((m) => m.id), ['m2', 'm3']);
  assert.deepEqual(fixMessagesAfter(newestFirst, 'm3').messages, []);
  assert.equal(fixMessagesAfter(newestFirst, 'gone').gap, true);

  assert.equal(buildFixRaw('D', { 55: 'AAPL', 54: 1 }), '35=D|54=1|55=AAPL');
  assert.equal(buildFixRaw('D', [['55', 'AAPL'], ['54', '1']]), '35=D|55=AAPL|54=1');
  assert.throws(() => buildFixRaw('D', { x: '1' }), /numeric/);
  assert.throws(() => buildFixRaw('D', { 35: 'D' }), /msg_type/);
});

function harness(opts: { preScript?: string; postScript?: string; startError?: string; onGet?: (path: string) => void } = {}) {
  const grpcEndpoint = {
    id: 'g1',
    collection_id: 'c1',
    folder_id: null,
    name: 'Watch prices',
    protocol: 'grpc',
    config: {
      server_address: 'localhost:50051',
      use_tls: false,
      service: 'shop.Prices',
      method: 'Watch',
      payload: { symbol: 'AAPL' },
      metadata: { authorization: 'Bearer {{API_TOKEN}}' },
      ...(opts.preScript ? { pre_request_script: opts.preScript } : {}),
      ...(opts.postScript ? { post_response_script: opts.postScript } : {}),
    },
  };
  const fixEndpoint = {
    id: 'f1',
    collection_id: 'c1',
    folder_id: null,
    name: 'Venue',
    protocol: 'fix',
    config: { host: 'fix.test', port: '9876', sender_comp_id: 'ME', target_comp_id: 'THEM', password: '{{API_TOKEN}}' },
  };
  const routes: Record<string, unknown> = {
    '/endpoints/g1': grpcEndpoint,
    '/endpoints/f1': fixEndpoint,
    '/collections/c1': { id: 'c1', name: 'Shop', settings: {} },
    '/collections/c1/folders': [],
    '/environments/env1/variables': [
      { id: 'v1', key: 'API_TOKEN', value: SECRET, is_sensitive: true, local_value: null },
    ],
  };
  const streams: Array<{ req: GrpcExecutionRequest; vars: Record<string, string>; id: string; emit: (m: unknown) => void; end: (r: GrpcExecutionResponse) => void }> = [];
  const sentOnStream: unknown[] = [];
  const cancelled: string[] = [];
  const finished: string[] = [];
  const identity = { user: 'u1' as string | null, listeners: [] as Array<() => void> };
  const fixSessions: Record<string, FixSessionRuntimeState> = {};
  const fixActive = new Set<string>();
  const fixSent: Array<{ id: string; raw: string; vars: Record<string, string> }> = [];
  const fixStarts: any[] = [];
  const envCalls: string[] = [];
  let fixId = 0;
  let streamCount = 0;
  const fixMessage = (endpointId: string, m: Partial<FixMessageEvent>) => {
    const st = fixSessions[endpointId];
    st.messages = [{ id: `m${++fixId}`, direction: 'in', raw: '', fields: [], message_type: '8', is_admin: false, timestamp: 't', ...m } as any, ...st.messages];
  };

  const deps: SessionToolDeps = {
    get: async (path) => {
      if (!(path in routes)) throw new Error(`unexpected GET ${path}`);
      opts.onGet?.(path);
      return routes[path] as any;
    },
    envApi: {
      get: async (path) => (envCalls.push(`GET ${path}`), [] as any),
      post: async (path) => (envCalls.push(`POST ${path}`), {} as any),
      put: async (path) => (envCalls.push(`PUT ${path}`), {} as any),
    },
    isSignedIn: () => true,
    getActiveEnvironmentId: () => 'env1',
    startGrpcStream: (req, vars, id, onMessage) =>
      opts.startError
        ? Promise.resolve({ status_code: 14, status_message: 'Unavailable', response_time_ms: 1, response_size_bytes: 0, metadata: {}, body: null, error: opts.startError })
        : new Promise((resolve) => streams.push({ req, vars, id, emit: onMessage, end: resolve })),
    sendGrpcStreamMessage: async (_id, payload) => (sentOnStream.push(payload), true),
    finishGrpcStreamInput: async (id) => (finished.push(id), true),
    currentUserId: () => identity.user,
    onIdentityChange: (listener) => identity.listeners.push(listener),
    cancelGrpcStream: async (id) => {
      cancelled.push(id);
      // Native streams report a cancel like a normal end.
      streams.find((s) => s.id === id)?.end({ status_code: 0, status_message: 'Stream cancelled', response_time_ms: 5, response_size_bytes: 0, metadata: {}, body: [] });
      return true;
    },
    uiStream: () => ({ streamId: 'ui-1', endpointId: 'g9' }),
    fix: {
      start: (id, request, vars) => {
        fixStarts.push({ id, request, vars });
        fixActive.add(id);
        fixSessions[id] = { status: 'logged_on', messages: [], transportLogs: [], connectedAt: 'now' };
      },
      send: async (id, raw, vars) => {
        fixSent.push({ id, raw, vars });
      },
      disconnect: async (id) => {
        fixActive.delete(id);
        fixSessions[id].status = 'disconnected';
        return true;
      },
      isActive: (id) => fixActive.has(id),
      state: (id) => fixSessions[id],
      endpointIds: () => Object.keys(fixSessions),
    },
    onEnvironmentChanged: () => {},
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    newStreamId: () => `s${++streamCount}`,
    startupWaitMs: 10,
  };
  const tools = createSessionTools(deps);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const out = await dispatchMcpCall(tools, { tool, arguments: args });
    if (out.status === 'error') throw new Error(out.message);
    return out.value as any;
  };
  const switchUser = (user: string | null) => {
    identity.user = user;
    for (const l of identity.listeners) l();
  };
  return { streams, sentOnStream, cancelled, finished, fixSessions, fixSent, fixStarts, fixMessage, call, switchUser, envCalls };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('gRPC stream: start with the endpoint pipeline, read, send, cancel', async () => {
  const h = harness();
  const started = await h.call('grpc_stream_start', { endpoint_id: 'g1' });
  assert.equal(started.stream_id, 's1');
  assert.equal(started.open, true);
  const s = h.streams[0];
  assert.equal(s.req.service, 'shop.Prices');
  assert.equal(s.req.server_address, 'localhost:50051');
  assert.equal(s.req.metadata.authorization, 'Bearer {{API_TOKEN}}');
  assert.equal(s.vars.API_TOKEN, SECRET, 'the native call resolves the token');

  s.emit({ price: 1, echo: SECRET });
  s.emit({ price: 2 });
  const first = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 0 });
  assert.deepEqual(first.events.map((e: any) => e.type), ['sent', 'received', 'received']);
  assert.deepEqual(first.events[0].message, { symbol: 'AAPL' });
  assert.equal(first.events[1].message.echo, MASKED);
  assert.equal(first.cursor, 3);
  assert.equal(first.closed, false);

  // A read waits for the next message.
  setTimeout(() => s.emit({ price: 3 }), 20);
  const waited = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 3, wait_ms: 2000 });
  assert.deepEqual(waited.events.map((e: any) => e.message.price), [3]);

  const sent = await h.call('grpc_stream_send', { stream_id: 's1', payload: '{"symbol":"{{API_TOKEN}}"}' });
  assert.equal(sent.queued, true);
  assert.deepEqual(h.sentOnStream, [{ symbol: SECRET }], 'variables are substituted on the wire');
  const afterSend = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 4 });
  assert.equal(afterSend.events[0].message.symbol, MASKED);

  const listed = await h.call('list_active_sessions');
  assert.deepEqual(listed.grpc_streams.map((x: any) => [x.stream_id, x.owner]), [['s1', 'mcp'], ['ui-1', 'app']]);

  const done = await h.call('grpc_stream_cancel', { stream_id: 's1' });
  assert.deepEqual(h.cancelled, ['s1']);
  assert.equal(done.open, false);
  assert.equal(done.result.outcome, 'cancelled');
  const last = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 5 });
  assert.equal(last.closed, true);
  assert.equal(last.events.at(-1).type, 'closed');
  await assert.rejects(h.call('grpc_stream_send', { stream_id: 's1', payload: {} }), /closed/);
  await assert.rejects(h.call('grpc_stream_read', { stream_id: 'nope' }), /Unknown stream/);
});

test('gRPC stream: payload override, and a failing pre-request script sends nothing', async () => {
  const h = harness();
  await h.call('grpc_stream_start', { endpoint_id: 'g1', payload: { symbol: 'MSFT' }, metadata: { 'x-trace': '1' } });
  assert.deepEqual(h.streams[0].req.payload, { symbol: 'MSFT' });
  assert.equal(h.streams[0].req.metadata['x-trace'], '1');

  const blocked = harness({ preScript: "throw new Error('no signing key')" });
  await assert.rejects(blocked.call('grpc_stream_start', { endpoint_id: 'g1' }), /pre-request script stopped the stream.*no signing key/);
  assert.equal(blocked.streams.length, 0);
  await assert.rejects(blocked.call('grpc_stream_start', { endpoint_id: 'f1' }), /fix endpoint, not grpc/);

  // A script that sets a secret-looking variable and then throws it: masked everywhere.
  const leaky = 'pm.environment.set("SIGNING_SECRET", "sig-value-123456"); throw new Error("bad sig-value-123456");';
  const l = harness({ preScript: leaky });
  await assert.rejects(l.call('grpc_stream_start', { endpoint_id: 'g1' }), (err: Error) => !err.message.includes('sig-value-123456'));
});

test('gRPC stream: an account change while loading sends nothing', async () => {
  let switchTo: ((u: string | null) => void) | null = null;
  const h = harness({ onGet: (path) => path.endsWith('/folders') && switchTo?.('u2') });
  switchTo = h.switchUser;
  await assert.rejects(h.call('grpc_stream_start', { endpoint_id: 'g1' }), /account changed/);
  assert.equal(h.streams.length, 0);
});

test('FIX: connect, send, read new messages without admin noise, disconnect', async () => {
  const h = harness();
  const connected = await h.call('fix_connect', { endpoint_id: 'f1' });
  assert.equal(connected.status, 'logged_on');
  assert.equal(h.fixStarts[0].request.host, 'fix.test');
  assert.equal(h.fixStarts[0].request.message_draft, undefined);
  assert.equal(h.fixStarts[0].vars.API_TOKEN, SECRET);
  assert.match((await h.call('fix_connect', { endpoint_id: 'f1' })).note, /Already connected/);

  await assert.rejects(h.call('fix_send', { endpoint_id: 'f1', message: '35=0' }), /Administrative/);
  await assert.rejects(h.call('fix_send', { endpoint_id: 'f1' }), /either message or msg_type/);
  await h.call('fix_send', { endpoint_id: 'f1', msg_type: 'D', fields: { 55: 'AAPL', 54: '1' } });
  assert.equal(h.fixSent[0].raw, '35=D|54=1|55=AAPL');

  h.fixMessage('f1', { message_type: '0', is_admin: true, raw: '35=0' });
  h.fixMessage('f1', { message_type: '8', raw: `35=8${SOH}554=pw${SOH}`, fields: [['35', '8'], ['554', 'pw']] });
  const read = await h.call('fix_read_events', { endpoint_id: 'f1' });
  assert.deepEqual(read.messages.map((m: any) => m.message_type), ['8']);
  assert.equal(read.messages[0].raw, `35=8|554=${REDACTED}`);
  assert.equal(read.cursor, 'm2');
  const withAdmin = await h.call('fix_read_events', { endpoint_id: 'f1', include_admin: true });
  assert.equal(withAdmin.messages.length, 2);

  setTimeout(() => h.fixMessage('f1', { message_type: '8', raw: '35=8' }), 20);
  const next = await h.call('fix_read_events', { endpoint_id: 'f1', cursor: 'm2', wait_ms: 2000 });
  assert.deepEqual([next.messages.length, next.cursor], [1, 'm3']);

  assert.equal((await h.call('list_active_sessions')).fix_sessions[0].endpoint_id, 'f1');
  const closed = await h.call('fix_disconnect', { endpoint_id: 'f1' });
  assert.equal(closed.status, 'disconnected');
  await assert.rejects(h.call('fix_send', { endpoint_id: 'f1', message: '35=D|55=X' }), /disconnected/);
  await tick();
});

test('gRPC stream: script variables, half-close, timeout, account change, early failure', async () => {
  // Variables set by the pre-request script are used by follow-up sends.
  const h = harness({ preScript: 'pm.environment.set("REQ_ID", "r-42");' });
  await h.call('grpc_stream_start', { endpoint_id: 'g1' });
  await h.call('grpc_stream_send', { stream_id: 's1', payload: { id: '{{REQ_ID}}' } });
  assert.deepEqual(h.sentOnStream, [{ id: 'r-42' }]);

  // end_input half-closes; later sends are refused.
  const closed = await h.call('grpc_stream_send', { stream_id: 's1', end_input: true });
  assert.deepEqual([closed.input_closed, closed.queued], [true, undefined]);
  assert.deepEqual(h.finished, ['s1']);
  await assert.rejects(h.call('grpc_stream_send', { stream_id: 's1', payload: {} }), /request side of this stream is closed/);
  await assert.rejects(h.call('grpc_stream_send', { stream_id: 's1' }), /request side|Pass a payload/);

  // timeout_ms cancels the stream and says so.
  const t = harness();
  await t.call('grpc_stream_start', { endpoint_id: 'g1', timeout_ms: 1000 });
  await new Promise((r) => setTimeout(r, 1100));
  const timedOut = await t.call('grpc_stream_read', { stream_id: 's1' });
  assert.deepEqual([timedOut.closed, timedOut.result.outcome, t.cancelled], [true, 'timed_out', ['s1']]);

  // Signing out retires the streams of the previous account.
  const a = harness();
  await a.call('grpc_stream_start', { endpoint_id: 'g1' });
  a.switchUser('u2');
  assert.deepEqual(a.cancelled, ['s1']);
  await assert.rejects(a.call('grpc_stream_read', { stream_id: 's1' }), /Unknown stream/);
  assert.deepEqual((await a.call('list_active_sessions')).grpc_streams.filter((x: any) => x.owner === 'mcp'), []);

  // A call the server refuses at once is reported as a failure, masked.
  const f = harness({ startError: `connect failed: token ${SECRET} rejected` });
  await assert.rejects(
    f.call('grpc_stream_start', { endpoint_id: 'g1' }),
    (err: Error) => /closed right away|could not start/.test(err.message) && !err.message.includes(SECRET)
  );
});

test('FIX reads page after the admin filter and accept ordered fields', async () => {
  const msgs = [
    { id: 'a', is_admin: true },
    { id: 'b', is_admin: false },
    { id: 'c', is_admin: true },
    { id: 'd', is_admin: false },
    { id: 'e', is_admin: false },
  ];
  assert.deepEqual(pageFixMessages(msgs, 2, false), { messages: [msgs[1], msgs[3]], lastSeen: 'd', more: true });
  assert.deepEqual(pageFixMessages(msgs.slice(0, 3), 5, false), { messages: [msgs[1]], lastSeen: 'c', more: false });
  const h = harness();
  await h.call('fix_connect', { endpoint_id: 'f1' });
  await h.call('fix_send', { endpoint_id: 'f1', msg_type: 'D', fields: [['55', 'AAPL'], ['453', '1'], ['448', 'X']] });
  assert.equal(h.fixSent[0].raw, '35=D|55=AAPL|453=1|448=X');
});

test('FIX: an account change while loading starts no session', async () => {
  let switchTo: ((u: string | null) => void) | null = null;
  const h = harness({ onGet: (path) => path.startsWith('/environments/') && switchTo?.('u2') });
  switchTo = h.switchUser;
  await assert.rejects(h.call('fix_connect', { endpoint_id: 'f1' }), /account changed/);
  assert.deepEqual(h.fixStarts, []);
});

test('gRPC stream: script variables are saved for the account that started it only', async () => {
  const script = 'pm.environment.set("REQ_ID", "r-42");';
  // Same account: cancelling ends the stream and its variables are saved.
  const same = harness({ preScript: script });
  await same.call('grpc_stream_start', { endpoint_id: 'g1' });
  await same.call('grpc_stream_cancel', { stream_id: 's1' });
  await tick();
  assert.ok(same.envCalls.length > 0, 'synced');

  // A sign-out retires the stream: its completion writes nothing for the next account.
  const switched = harness({ preScript: script });
  await switched.call('grpc_stream_start', { endpoint_id: 'g1' });
  switched.switchUser('u2');
  await tick();
  await tick();
  assert.deepEqual(switched.cancelled, ['s1']);
  assert.deepEqual(switched.envCalls, []);
});

test('FIX: an account change while sending loads its environment sends nothing', async () => {
  let switchTo: ((u: string | null) => void) | null = null;
  let armed = false;
  const h = harness({ onGet: (path) => armed && path.startsWith('/environments/') && switchTo?.('u2') });
  switchTo = h.switchUser;
  await h.call('fix_connect', { endpoint_id: 'f1' });
  armed = true;
  await assert.rejects(h.call('fix_send', { endpoint_id: 'f1', message: '35=D|55=X' }), /account changed/);
  assert.deepEqual(h.fixSent, []);
});

test('gRPC stream: values a pre-request script sent with stay masked after a post-response script replaces them', async () => {
  const sentToken = 'pre-value-abcdef123';
  const h = harness({
    preScript: `pm.environment.set("SESSION_TOKEN", "${sentToken}"); console.log("using ${sentToken}");`,
    postScript: 'pm.environment.set("SESSION_TOKEN", "replaced-value-999999");',
  });
  await h.call('grpc_stream_start', { endpoint_id: 'g1' });
  h.streams[0].emit({ echo: sentToken });
  const read = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 0 });
  assert.equal(JSON.stringify(read).includes(sentToken), false);
  await h.call('grpc_stream_cancel', { stream_id: 's1' });
  const after = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 0 });
  assert.equal(JSON.stringify(after).includes(sentToken), false);
});

test('gRPC stream: a switch away and back during pre-request scripts starts nothing', async () => {
  const h = harness({ preScript: 'await new Promise((r) => setTimeout(r, 30));' });
  const starting = h.call('grpc_stream_start', { endpoint_id: 'g1' }).catch((e: Error) => e);
  await new Promise((r) => setTimeout(r, 5));
  h.switchUser('u2');
  h.switchUser('u1');
  const out = await starting;
  assert.ok(out instanceof Error, 'the start fails');
  assert.equal(h.streams.length, 0, 'no native stream was opened');
});

test('gRPC stream: a normal end saves its script variables', async () => {
  const h = harness({ preScript: 'pm.environment.set("REQ_ID", "r-77");' });
  await h.call('grpc_stream_start', { endpoint_id: 'g1' });
  h.streams[0].end({ status_code: 0, status_message: 'OK', response_time_ms: 5, response_size_bytes: 0, metadata: {}, body: [] });
  await tick();
  await tick();
  // The variable is new to the environment: read the rows, then create it.
  assert.deepEqual(h.envCalls.map((c) => c.split(' ')[0]), ['GET', 'POST']);
  const read = await h.call('grpc_stream_read', { stream_id: 's1', cursor: 0 });
  assert.deepEqual(read.result.synced_keys, ['REQ_ID']);
  assert.equal(read.result.sync_error, undefined);
});

test('gRPC stream: a switch away and back while it loads starts nothing', async () => {
  let switchTo: ((u: string | null) => void) | null = null;
  const h = harness({
    onGet: (path) => {
      if (!path.endsWith('/folders')) return;
      switchTo?.('u2');
      switchTo?.('u1');
    },
  });
  switchTo = h.switchUser;
  await assert.rejects(h.call('grpc_stream_start', { endpoint_id: 'g1' }), /account changed/);
  assert.equal(h.streams.length, 0);
});
