import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiError,
  apiErrorFields,
  executeApiRequest,
  createApiErrorNotifier,
  errorToastAllowed,
  isApiError,
  levelForStatus,
  shouldToastApiError,
  type ApiRequestDeps,
} from './apiError.ts';
import type { LogLevel } from './logger.ts';

function harness(fetchImpl: ApiRequestDeps['fetch'], extra: Partial<ApiRequestDeps> = {}) {
  const logs: Array<{ level: LogLevel; scope: string; message: string; fields?: Record<string, unknown> }> = [];
  const backend: boolean[] = [];
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let t = 1_000;
  const deps: ApiRequestDeps = {
    fetch: async (url, init) => {
      requests.push({ url, init });
      t += 120;
      return fetchImpl(url, init);
    },
    baseUrl: 'https://server.test/api/v1',
    token: 'secret-token',
    now: () => t,
    logger: {
      log: (level, scope, message, fields) => logs.push({ level, scope, message, fields }),
      debug: (scope, message, fields) => logs.push({ level: 'debug', scope, message, fields }),
    },
    onBackendStatus: (unavailable) => backend.push(unavailable),
    ...extra,
  };
  return { deps, logs, backend, requests };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });

test('success returns JSON, sends auth, logs at debug only', async () => {
  const h = harness(async () => json({ id: 1 }, { status: 200, headers: { 'x-request-id': 'req-1' } }));
  const out = await executeApiRequest<{ id: number }>('/collections', { method: 'post', body: '{}' }, h.deps);
  assert.deepEqual(out, { id: 1 });
  const headers = new Headers(h.requests[0].init?.headers);
  assert.equal(headers.get('Authorization'), 'Bearer secret-token');
  assert.equal(headers.get('Content-Type'), 'application/json');
  assert.equal(h.requests[0].url, 'https://server.test/api/v1/collections');
  assert.deepEqual(h.backend, [false]);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].level, 'debug');
  assert.equal(h.logs[0].message, 'POST /collections → 200');
  assert.equal(h.logs[0].fields?.requestId, 'req-1');
});

test('500 throws ApiError with server message, logs an error and reports it', async () => {
  const h = harness(async () =>
    json(
      { error: 'duplicate key value' },
      { status: 500, statusText: 'Internal Server Error', headers: { 'x-request-id': 'abc' } }
    )
  );
  await assert.rejects(executeApiRequest('/collections?token=xyz', { method: 'POST' }, h.deps), (err) => {
    assert.ok(isApiError(err));
    assert.equal(err.kind, 'http');
    assert.equal(err.status, 500);
    assert.equal(err.method, 'POST');
    assert.equal(err.message, 'duplicate key value');
    assert.equal(err.serverMessage, 'duplicate key value');
    assert.equal(err.requestId, 'abc');
    assert.equal(err.durationMs, 120);
    assert.ok(!err.path.includes('xyz'), err.path);
    assert.ok(err instanceof Error);
    assert.equal(shouldToastApiError(err), true);
    return true;
  });
  assert.equal(h.logs[0].level, 'error');
  assert.equal(h.logs[0].scope, 'api');
  assert.match(h.logs[0].message, /^request failed: POST \/collections\?token=.* → 500$/);
  assert.deepEqual(h.backend, [false]);
});

test('404 without a JSON body falls back to the status line and logs a warning', async () => {
  const h = harness(async () => new Response('nope', { status: 404, statusText: 'Not Found' }));
  await assert.rejects(executeApiRequest('/missing', {}, h.deps), (err) => {
    assert.ok(isApiError(err));
    assert.equal(err.message, 'Request failed: 404 Not Found');
    assert.equal(err.serverMessage, undefined);
    assert.equal(err.silent, false);
    return true;
  });
  assert.equal(h.logs[0].level, 'warn');
});

test('silent requests log at debug and are never toasted', async () => {
  const h = harness(async () => json({ error: 'gone' }, { status: 410 }));
  await assert.rejects(executeApiRequest('/probe', { silent: true }, h.deps), (err) => {
    assert.ok(isApiError(err));
    assert.equal(err.silent, true);
    assert.equal(shouldToastApiError(err), false);
    return true;
  });
  assert.equal(h.logs[0].level, 'debug');
  // `silent` must not leak into fetch init.
  assert.equal('silent' in (h.requests[0].init ?? {}), false);
});

test('network failure throws ApiError status 0 with the original message and cause', async () => {
  const cause = new TypeError('Failed to fetch');
  const h = harness(async () => {
    throw cause;
  });
  await assert.rejects(executeApiRequest('/me', {}, h.deps), (err) => {
    assert.ok(isApiError(err));
    assert.equal(err.kind, 'network');
    assert.equal(err.status, 0);
    assert.equal(err.message, 'Failed to fetch');
    assert.equal((err as Error & { cause?: unknown }).cause, cause);
    assert.equal(shouldToastApiError(err), false, 'unreachable server is shown by the server card');
    return true;
  });
  assert.deepEqual(h.backend, [true]);
  assert.equal(h.logs[0].level, 'error');
  assert.match(h.logs[0].message, /^server unreachable: GET \/me$/);
  assert.equal(h.logs[0].fields?.error, cause);
});

test('invalid JSON on success is logged and rethrown', async () => {
  const h = harness(async () => new Response('<html>', { status: 200 }));
  await assert.rejects(executeApiRequest('/weird', {}, h.deps), SyntaxError);
  assert.equal(h.logs.at(-1)?.level, 'error');
  assert.match(h.logs.at(-1)?.message ?? '', /invalid JSON response/);
});

test('levelForStatus and apiErrorFields', () => {
  assert.equal(levelForStatus(0), 'error');
  assert.equal(levelForStatus(503), 'error');
  assert.equal(levelForStatus(401), 'warn');
  const err = new ApiError({
    kind: 'http',
    method: 'GET',
    path: '/x',
    status: 409,
    statusText: 'Conflict',
    durationMs: 5,
    timestamp: '2026-12-05T00:00:00.000Z',
    message: 'conflict',
  });
  assert.equal(err.name, 'ApiError');
  assert.deepEqual(apiErrorFields(err), {
    method: 'GET',
    path: '/x',
    status: 409,
    statusText: 'Conflict',
    serverMessage: undefined,
    requestId: undefined,
    durationMs: 5,
    kind: 'http',
  });
});

function httpError(status: number, extra: Partial<ConstructorParameters<typeof ApiError>[0]> = {}) {
  return new ApiError({
    kind: 'http',
    method: 'GET',
    path: '/x',
    status,
    statusText: '',
    durationMs: 1,
    timestamp: '2026-12-05T00:00:00.000Z',
    message: `failed ${status}`,
    ...extra,
  });
}

test('shouldToastApiError: http failures only, never 401 or silent', () => {
  assert.equal(shouldToastApiError(httpError(404)), true);
  assert.equal(shouldToastApiError(httpError(500)), true);
  assert.equal(shouldToastApiError(httpError(403)), true);
  assert.equal(shouldToastApiError(httpError(401)), false);
  assert.equal(shouldToastApiError(httpError(404, { silent: true })), false);
  assert.equal(shouldToastApiError(httpError(0, { kind: 'network' })), false);
  assert.equal(shouldToastApiError(new Error('boom')), false);
  assert.equal(shouldToastApiError(undefined), false);
});

test('createApiErrorNotifier reports each error once and skips non-toastable ones', () => {
  const sent: ApiError[] = [];
  const notify = createApiErrorNotifier((error) => sent.push(error));
  const a = httpError(500);
  const b = httpError(500);
  assert.equal(notify(a), true);
  assert.equal(notify(a), false, 'same error from a second handler is ignored');
  assert.equal(notify(b), true, 'a different failure of the same request is reported');
  assert.equal(notify(httpError(401)), false);
  assert.equal(notify('not an error'), false);
  assert.deepEqual(sent, [a, b]);
});

test('errorToastAllowed honours meta.errorToast === false only', () => {
  assert.equal(errorToastAllowed(undefined), true);
  assert.equal(errorToastAllowed({}), true);
  assert.equal(errorToastAllowed({ errorToast: true }), true);
  assert.equal(errorToastAllowed({ errorToast: false }), false);
});
