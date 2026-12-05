import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from './apiError.ts';
import {
  GROUP_WINDOW_MS,
  MAX_TOASTS,
  MAX_VISIBLE,
  addToast,
  dismissToast,
  formatToastTime,
  snapshotApiError,
  toastGroupKey,
  toastTitle,
  visibleToasts,
  type ApiErrorSnapshot,
  type ErrorToast,
} from './errorToasts.ts';

function snap(overrides: Partial<ApiErrorSnapshot> = {}): ApiErrorSnapshot {
  return {
    method: 'POST',
    path: '/collections',
    status: 500,
    statusText: 'Internal Server Error',
    message: 'boom',
    serverMessage: 'boom',
    durationMs: 12,
    timestamp: '2026-12-05T08:14:02.000Z',
    ...overrides,
  };
}

test('snapshotApiError copies the fields a toast and report need', () => {
  const error = new ApiError({
    kind: 'http',
    method: 'GET',
    path: '/x',
    status: 404,
    statusText: 'Not Found',
    serverMessage: 'missing',
    requestId: 'r1',
    durationMs: 3,
    timestamp: 't',
    message: 'missing',
  });
  assert.deepEqual(snapshotApiError(error), {
    method: 'GET',
    path: '/x',
    status: 404,
    statusText: 'Not Found',
    message: 'missing',
    serverMessage: 'missing',
    requestId: 'r1',
    durationMs: 3,
    timestamp: 't',
  });
});

test('identical failures inside the window are grouped and moved to newest', () => {
  let toasts: ErrorToast[] = [];
  toasts = addToast(toasts, snap(), 'a', 0);
  toasts = addToast(toasts, snap({ path: '/other' }), 'b', 1_000);
  toasts = addToast(toasts, snap({ requestId: 'latest' }), 'c', 5_000);
  assert.equal(toasts.length, 2);
  assert.deepEqual(
    toasts.map((t) => [t.id, t.count]),
    [
      ['b', 1],
      ['a', 2],
    ]
  );
  assert.equal(toasts[1].error.requestId, 'latest');
  assert.equal(toasts[1].firstAtMs, 0);
  assert.equal(toasts[1].lastAtMs, 5_000);
});

test('the window is measured from the last occurrence; outside it a new toast starts', () => {
  let toasts: ErrorToast[] = [];
  toasts = addToast(toasts, snap(), 'a', 0);
  toasts = addToast(toasts, snap(), 'b', GROUP_WINDOW_MS); // within window of last
  toasts = addToast(toasts, snap(), 'c', GROUP_WINDOW_MS * 2); // within window of last again
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].count, 3);
  toasts = addToast(toasts, snap(), 'd', GROUP_WINDOW_MS * 3 + 1);
  assert.equal(toasts.length, 2);
});

test('different status on the same path is a separate toast', () => {
  let toasts: ErrorToast[] = [];
  toasts = addToast(toasts, snap({ status: 500 }), 'a', 0);
  toasts = addToast(toasts, snap({ status: 502 }), 'b', 1);
  assert.equal(toasts.length, 2);
  assert.notEqual(toastGroupKey(toasts[0].error), toastGroupKey(toasts[1].error));
});

test('toasts never expire on their own; only dismiss removes them', () => {
  let toasts: ErrorToast[] = addToast([], snap(), 'a', 0);
  toasts = addToast(toasts, snap({ path: '/b' }), 'b', 10 * 60 * 1000);
  assert.equal(toasts.length, 2);
  toasts = dismissToast(toasts, 'a');
  assert.deepEqual(
    toasts.map((t) => t.id),
    ['b']
  );
  assert.deepEqual(dismissToast(toasts, 'missing'), toasts);
});

test('total toasts are capped, dropping the oldest', () => {
  let toasts: ErrorToast[] = [];
  for (let i = 0; i < MAX_TOASTS + 5; i++) toasts = addToast(toasts, snap({ path: `/p${i}` }), `t${i}`, i);
  assert.equal(toasts.length, MAX_TOASTS);
  assert.equal(toasts[0].id, 't5');
});

test('only the newest few are visible unless expanded', () => {
  let toasts: ErrorToast[] = [];
  for (let i = 0; i < 5; i++) toasts = addToast(toasts, snap({ path: `/p${i}` }), `t${i}`, i);
  const collapsed = visibleToasts(toasts, false);
  assert.equal(collapsed.visible.length, MAX_VISIBLE);
  assert.equal(collapsed.hiddenCount, 5 - MAX_VISIBLE);
  assert.equal(collapsed.visible.at(-1)?.id, 't4');
  const open = visibleToasts(toasts, true);
  assert.equal(open.visible.length, 5);
  assert.equal(open.hiddenCount, 0);
  assert.deepEqual(visibleToasts(toasts.slice(0, 2), false).hiddenCount, 0);
});

test('title and time formatting', () => {
  assert.equal(toastTitle({ status: 500, statusText: 'Internal Server Error' }), 'Request failed · 500 Internal Server Error');
  assert.equal(toastTitle({ status: 418, statusText: '' }), 'Request failed · 418');
  assert.match(formatToastTime('2026-12-05T08:14:02.000Z'), /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(formatToastTime('not a date'), '');
});
