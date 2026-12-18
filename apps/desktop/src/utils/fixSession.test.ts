// FIX session logic is tested in Rust (packages/app-logic/src/fix); these cover what stays in TS.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FixMessageEvent } from '@api-lab/api-types';
import {
  applyFixTranscriptEvent,
  createDefaultFixEndpointConfig,
  createEmptyFixSessionState,
  DEFAULT_FIX_TRANSCRIPT_ORDER,
  FIX_MESSAGE_LIMIT,
  FIX_TRANSCRIPT_ORDER_STORAGE_KEY,
  filterFixMessages,
  formatFixTimestamp,
  getStoredFixTranscriptOrder,
  orderFixMessages,
  setStoredFixTranscriptOrder,
  toFixConnectRequest,
} from './fixSession.ts';

test('toFixConnectRequest: excludes editor-only draft content', () => {
  const config = createDefaultFixEndpointConfig();
  config.message_draft = '35=D|11=ORDER-9';
  const request = toFixConnectRequest(config);
  assert.equal('message_draft' in request, false);
  assert.equal(request.sender_comp_id, 'CLIENT');
});

function message(
  overrides: Partial<FixMessageEvent> = {}
): FixMessageEvent {
  return {
    direction: 'in',
    raw: '35=8\u000111=ORDER-1\u000155=AAPL\u0001',
    fields: [
      ['35', '8'],
      ['11', 'ORDER-1'],
      ['55', 'AAPL'],
    ],
    message_type: '8',
    sequence_number: 2,
    is_admin: false,
    timestamp: '2026-11-20T12:34:56.789Z',
    ...overrides,
  };
}

test('filterFixMessages: filters direction, admin messages, and text', () => {
  const messages = [
    message(),
    message({
      direction: 'out',
      raw: '35=A\u0001554=********\u0001',
      fields: [
        ['35', 'A'],
        ['554', '********'],
      ],
      message_type: 'A',
      is_admin: true,
    }),
  ];
  assert.equal(
    filterFixMessages(messages, { direction: 'all', query: '', showAdmin: true }).length,
    2
  );
  assert.deepEqual(
    filterFixMessages(messages, { direction: 'out', query: 'AAPL', showAdmin: true }),
    []
  );
  assert.equal(
    filterFixMessages(messages, { direction: 'all', query: '', showAdmin: false }).length,
    1
  );
});

test('formatFixTimestamp: includes millisecond precision', () => {
  const formatted = formatFixTimestamp('2026-11-20T12:34:56.789Z');
  assert.match(formatted, /^\d{2}:\d{2}:\d{2}\.\d{3}$/);
});

test('applyFixTranscriptEvent: tracks lifecycle, messages, and transport logs', () => {
  let state = createEmptyFixSessionState();
  state = applyFixTranscriptEvent(state, {
    kind: 'state',
    timestamp: '2026-11-20T12:00:00.000Z',
    status: 'logged_on',
  });
  assert.equal(state.status, 'logged_on');
  assert.equal(state.connectedAt, '2026-11-20T12:00:00.000Z');

  state = applyFixTranscriptEvent(
    state,
    {
      kind: 'message',
      timestamp: '2026-11-20T12:00:01.000Z',
      message: message(),
    },
    () => 'message-1'
  );
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].id, 'message-1');

  state = applyFixTranscriptEvent(state, {
    kind: 'transport',
    timestamp: '2026-11-20T12:00:02.000Z',
    level: 'warn',
    detail: 'stunnel: handshake retry',
  });
  assert.equal(state.transportLogs[0].level, 'warn');
});

test('applyFixTranscriptEvent: prepends messages and keeps stable newest-first IDs', () => {
  let state = createEmptyFixSessionState();
  for (const id of ['first', 'second', 'third']) {
    state = applyFixTranscriptEvent(
      state,
      {
        kind: 'message',
        timestamp: '2026-11-20T12:00:00.000Z',
        message: message(),
      },
      () => id
    );
  }

  assert.deepEqual(
    state.messages.map((entry) => entry.id),
    ['third', 'second', 'first']
  );
});

test('applyFixTranscriptEvent: capped transcript keeps the newest messages', () => {
  let state = createEmptyFixSessionState();
  for (let index = 1; index <= FIX_MESSAGE_LIMIT + 2; index += 1) {
    state = applyFixTranscriptEvent(
      state,
      {
        kind: 'message',
        timestamp: '2026-11-20T12:00:00.000Z',
        message: message(),
      },
      () => `message-${index}`
    );
  }

  assert.equal(state.messages.length, FIX_MESSAGE_LIMIT);
  assert.equal(state.messages[0].id, `message-${FIX_MESSAGE_LIMIT + 2}`);
  assert.equal(
    state.messages[state.messages.length - 1].id,
    'message-3'
  );
});

test('orderFixMessages: reverses only for ascending display and keeps the source order', () => {
  const newestFirst = [
    { ...message(), id: 'third' },
    { ...message(), id: 'second' },
    { ...message(), id: 'first' },
  ];

  assert.equal(orderFixMessages(newestFirst, 'desc'), newestFirst);
  assert.deepEqual(
    orderFixMessages(newestFirst, 'asc').map((entry) => entry.id),
    ['first', 'second', 'third']
  );
  assert.deepEqual(
    newestFirst.map((entry) => entry.id),
    ['third', 'second', 'first'],
    'source transcript remains newest-first'
  );
});

test('filterFixMessages: preserves stable transcript message order and IDs', () => {
  const newestFirst = [
    { ...message(), id: 'third' },
    { ...message({ direction: 'out' }), id: 'second' },
    { ...message(), id: 'first' },
  ];
  const filtered = filterFixMessages(newestFirst, {
    direction: 'all',
    query: '',
    showAdmin: true,
  });
  assert.deepEqual(
    filtered.map((entry) => entry.id),
    ['third', 'second', 'first']
  );
});

test('FIX transcript order: defaults to newest-first and persists both modes', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };

  assert.equal(DEFAULT_FIX_TRANSCRIPT_ORDER, 'desc');
  assert.equal(getStoredFixTranscriptOrder(storage), 'desc');

  setStoredFixTranscriptOrder('asc', storage);
  assert.equal(values.get(FIX_TRANSCRIPT_ORDER_STORAGE_KEY), 'asc');
  assert.equal(getStoredFixTranscriptOrder(storage), 'asc');

  setStoredFixTranscriptOrder('desc', storage);
  assert.equal(getStoredFixTranscriptOrder(storage), 'desc');

  values.set(FIX_TRANSCRIPT_ORDER_STORAGE_KEY, 'sideways');
  assert.equal(getStoredFixTranscriptOrder(storage), 'desc');
  assert.equal(getStoredFixTranscriptOrder(null), 'desc');
});

test('applyFixTranscriptEvent: preserves a session error after final disconnect', () => {
  let state = createEmptyFixSessionState();
  state = applyFixTranscriptEvent(state, {
    kind: 'error',
    timestamp: '2026-11-20T12:00:03.000Z',
    detail: 'sequence mismatch',
  });
  state = applyFixTranscriptEvent(state, {
    kind: 'state',
    timestamp: '2026-11-20T12:00:04.000Z',
    status: 'disconnected',
  });
  assert.equal(state.status, 'error');
  assert.equal(state.error, 'sequence mismatch');
});

