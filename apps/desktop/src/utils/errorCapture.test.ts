import test from 'node:test';
import assert from 'node:assert/strict';
import { describeConsoleArgs, installGlobalErrorCapture } from './errorCapture.ts';
import type { LogLevel, LogOptions } from './logger.ts';

function fakeTarget() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  return {
    addEventListener(type: string, fn: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function recorder() {
  const entries: Array<{
    level: LogLevel;
    scope: string;
    message: string;
    fields?: Record<string, unknown>;
    opts?: LogOptions;
  }> = [];
  return {
    entries,
    log: (level: LogLevel, scope: string, message: string, fields?: Record<string, unknown>, opts?: LogOptions) => {
      entries.push({ level, scope, message, fields, opts });
    },
  };
}

test('describeConsoleArgs pulls out the first Error', () => {
  const error = new Error('boom');
  const out = describeConsoleArgs(['Something failed:', error, { id: 3 }]);
  assert.equal(out.message, 'Something failed: {"id":3}');
  assert.equal(out.fields?.error, error);
  assert.deepEqual(describeConsoleArgs(['plain']), { message: 'plain' });
  assert.equal(describeConsoleArgs([error]).message, 'boom');
});

test('uncaught errors and rejections are logged without re-printing', () => {
  const target = fakeTarget();
  const rec = recorder();
  const consoleObj = { error: () => {}, warn: () => {} };
  const uninstall = installGlobalErrorCapture(target, consoleObj, rec);

  const error = new Error('kaboom');
  target.dispatch('error', { error, message: 'kaboom', filename: 'app.js', lineno: 10, colno: 4 });
  target.dispatch('unhandledrejection', { reason: new Error('nope') });

  assert.equal(rec.entries.length, 2);
  assert.equal(rec.entries[0].scope, 'window');
  assert.equal(rec.entries[0].message, 'uncaught error: kaboom');
  assert.equal(rec.entries[0].fields?.source, 'app.js:10:4');
  assert.equal(rec.entries[0].opts?.console, false);
  assert.equal(rec.entries[1].scope, 'promise');
  assert.equal(rec.entries[1].message, 'unhandled rejection: nope');

  uninstall();
  assert.equal(target.count('error'), 0);
  assert.equal(target.count('unhandledrejection'), 0);
});

test('console.error/warn still print and are forwarded once; uninstall restores them', () => {
  const target = fakeTarget();
  const rec = recorder();
  const printed: unknown[][] = [];
  const originalError = (...args: unknown[]) => printed.push(['error', ...args]);
  const originalWarn = (...args: unknown[]) => printed.push(['warn', ...args]);
  const consoleObj = { error: originalError, warn: originalWarn };
  const uninstall = installGlobalErrorCapture(target, consoleObj, rec);

  consoleObj.error('React warning: %s', 'bad key');
  consoleObj.warn('deprecated');

  assert.equal(printed.length, 2, 'original console still prints');
  assert.deepEqual(
    rec.entries.map((e) => [e.level, e.scope, e.message, e.opts?.console]),
    [
      ['error', 'console', 'React warning: %s bad key', false],
      ['warn', 'console', 'deprecated', false],
    ]
  );

  uninstall();
  assert.equal(consoleObj.error, originalError);
  assert.equal(consoleObj.warn, originalWarn);
});

test('a logger that itself calls console.error is not forwarded recursively', () => {
  const target = fakeTarget();
  const consoleObj = { error: (..._args: unknown[]) => {}, warn: (..._args: unknown[]) => {} };
  let calls = 0;
  const log = {
    log: () => {
      calls += 1;
      consoleObj.error('logger internal');
    },
  };
  installGlobalErrorCapture(target, consoleObj, log);
  consoleObj.error('first');
  assert.equal(calls, 1);
});
