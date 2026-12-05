import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLogger,
  normalizeRustLevel,
  prepareFields,
  serializeError,
  toSerializable,
  type ConsoleLike,
  type WireEntry,
} from './logger.ts';

function fakeConsole() {
  const calls: Array<{ method: keyof ConsoleLike; args: unknown[] }> = [];
  const make = (method: keyof ConsoleLike) => (...args: unknown[]) => {
    calls.push({ method, args });
  };
  const console: ConsoleLike = {
    error: make('error'),
    warn: make('warn'),
    info: make('info'),
    debug: make('debug'),
  };
  return { console, calls };
}

function fakeTimers() {
  const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  return {
    scheduled,
    schedule: (fn: () => void, ms: number) => {
      const handle = { fn, ms, cancelled: false };
      scheduled.push(handle);
      return handle;
    },
    cancel: (handle: unknown) => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
    runAll: () => {
      for (const h of scheduled.splice(0)) if (!h.cancelled) h.fn();
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('serializeError keeps name, message, stack, own props and cause chain', () => {
  const root = new Error('certificate expired');
  const err = new Error('request failed') as Error & { status?: number };
  Object.defineProperty(err, 'cause', { value: root, enumerable: false });
  err.status = 502;
  const out = serializeError(err);
  assert.equal(out.name, 'Error');
  assert.equal(out.message, 'request failed');
  assert.equal(out.status, 502);
  assert.equal(typeof out.stack, 'string');
  assert.equal((out.cause as Record<string, unknown>).message, 'certificate expired');
});

test('serializeError handles non-Error throwables', () => {
  assert.deepEqual(serializeError('boom'), { message: 'boom' });
  assert.deepEqual(serializeError(42), { message: '42' });
  const obj = serializeError({ message: 'shaped', code: 7 });
  assert.equal(obj.message, 'shaped');
});

test('toSerializable bounds cycles, functions and depth', () => {
  const a: Record<string, unknown> = { name: 'a', fn: () => 1 };
  a.self = a;
  const out = toSerializable(a) as Record<string, unknown>;
  assert.equal(out.name, 'a');
  assert.equal('fn' in out, false);
  assert.equal(out.self, '[circular]');
});

test('prepareFields serializes errors and redacts secrets', () => {
  const fields = prepareFields({ error: new Error('x'), token: 'abc', status: 500 });
  assert.equal((fields?.error as Record<string, unknown>).message, 'x');
  assert.equal(fields?.token, '[redacted]');
  assert.equal(fields?.status, 500);
  assert.equal(prepareFields({}), undefined);
  assert.equal(prepareFields(undefined), undefined);
});

test('entries print to the console with the original Error and reach the sink', async () => {
  const { console, calls } = fakeConsole();
  const timers = fakeTimers();
  const sent: WireEntry[][] = [];
  const logger = createLogger({ console, schedule: timers.schedule, cancel: timers.cancel, now: () => 0 });
  logger.setSink((entries) => {
    sent.push(entries);
  });

  const error = new Error('boom');
  logger.warn('api', 'request failed', { status: 404 });
  assert.equal(sent.length, 0, 'warn waits for the flush timer');
  logger.error('api', 'server error Bearer abcdefgh12345678', { error, password: 'pw' });
  await tick();

  assert.equal(sent.length, 1, 'error flushes immediately, with everything pending');
  assert.deepEqual(
    sent[0].map((e) => e.level),
    ['warn', 'error']
  );
  const wire = sent[0][1];
  assert.ok(!wire.message.includes('abcdefgh12345678'));
  assert.equal(wire.fields?.password, '[redacted]');
  assert.equal((wire.fields?.error as Record<string, unknown>).message, 'boom');

  const errorCall = calls.find((c) => c.method === 'error');
  assert.ok(errorCall);
  assert.match(String(errorCall.args[0]), /^\[api-lab:api\] server error/);
  assert.equal((errorCall.args[1] as Record<string, unknown>).error, error, 'console gets the real Error');
  assert.equal((errorCall.args[1] as Record<string, unknown>).password, '[redacted]');
});

test('timer flush batches non-error entries', async () => {
  const { console } = fakeConsole();
  const timers = fakeTimers();
  const sent: WireEntry[][] = [];
  const logger = createLogger({ console, schedule: timers.schedule, cancel: timers.cancel });
  logger.setSink((entries) => {
    sent.push(entries);
  });
  logger.info('a', 'one');
  logger.warn('a', 'two');
  assert.equal(timers.scheduled.length, 1);
  timers.runAll();
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 2);
});

test('entries logged before the sink exists are delivered when it is attached', async () => {
  const { console } = fakeConsole();
  const sent: WireEntry[][] = [];
  const logger = createLogger({ console });
  logger.error('boot', 'early failure');
  logger.setSink((entries) => {
    sent.push(entries);
  });
  await tick();
  assert.equal(sent[0][0].message, 'early failure');
});

test('debug entries reach the file only in verbose mode, but always the console', async () => {
  const { console, calls } = fakeConsole();
  const timers = fakeTimers();
  const sent: WireEntry[][] = [];
  const logger = createLogger({ console, schedule: timers.schedule, cancel: timers.cancel });
  logger.setSink((entries) => {
    sent.push(entries);
  });
  logger.debug('api', 'quiet');
  await logger.flush();
  assert.equal(sent.length, 0);
  assert.equal(calls.filter((c) => c.method === 'debug').length, 1);

  logger.setVerbose(true);
  logger.debug('api', 'loud');
  await logger.flush();
  assert.equal(sent[0][0].message, 'loud');
});

test('console: false skips printing but still records and sends', async () => {
  const { console, calls } = fakeConsole();
  const sent: WireEntry[][] = [];
  const logger = createLogger({ console });
  logger.setSink((entries) => {
    sent.push(entries);
  });
  logger.error('window', 'uncaught', undefined, { console: false });
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(sent[0][0].message, 'uncaught');
  assert.equal(logger.recent().length, 1);
});

test('repeated messages are rate limited and summarized', async () => {
  const { console, calls } = fakeConsole();
  let t = 0;
  const sent: WireEntry[] = [];
  const timers = fakeTimers();
  const logger = createLogger({
    console,
    now: () => t,
    schedule: timers.schedule,
    cancel: timers.cancel,
    rateLimit: { max: 3, windowMs: 1_000 },
  });
  logger.setSink((entries) => {
    sent.push(...entries);
  });
  for (let i = 0; i < 10; i++) logger.warn('sync', 'socket closed');
  assert.equal(calls.length, 3);
  t = 1_500;
  logger.warn('sync', 'socket closed');
  await logger.flush();
  const messages = sent.map((e) => e.message);
  assert.equal(messages.filter((m) => m === 'socket closed').length, 4);
  assert.ok(messages.some((m) => m.includes('repeated 7 more times')), messages.join('\n'));
});

test('sink failures warn once and never throw to the caller', async () => {
  const { console, calls } = fakeConsole();
  const logger = createLogger({ console });
  logger.setSink(() => {
    throw new Error('ipc down');
  });
  logger.error('a', 'one');
  logger.error('a', 'two');
  await tick();
  await logger.flush();
  const warnings = calls.filter(
    (c) => c.method === 'warn' && String(c.args[0]).includes('could not write')
  );
  assert.equal(warnings.length, 1);
});

test('forwarded Rust entries print with a rust prefix and are not sent back', async () => {
  const { console, calls } = fakeConsole();
  const sent: WireEntry[][] = [];
  const logger = createLogger({ console });
  logger.setSink((entries) => {
    sent.push(entries);
  });
  logger.printForwarded({
    level: 'WARN',
    target: 'api_lab_desktop::logging',
    message: 'runner command failed',
    fields: { command: 'execute_http_request' },
  });
  await logger.flush();
  assert.equal(calls[0].method, 'warn');
  assert.equal(calls[0].args[0], '[api-lab:rust:api_lab_desktop::logging] runner command failed');
  assert.equal(sent.length, 0);
  assert.equal(logger.recent()[0].source, 'rust');
});

test('ring buffer keeps only the newest entries', () => {
  const { console } = fakeConsole();
  const logger = createLogger({ console, ringSize: 3, rateLimit: { max: 100, windowMs: 1 } });
  for (let i = 0; i < 5; i++) logger.info('a', `m${i}`);
  assert.deepEqual(
    logger.recent().map((e) => e.message),
    ['m2', 'm3', 'm4']
  );
});

test('normalizeRustLevel maps tracing levels', () => {
  assert.equal(normalizeRustLevel('ERROR'), 'error');
  assert.equal(normalizeRustLevel('warn'), 'warn');
  assert.equal(normalizeRustLevel('TRACE'), 'debug');
});
