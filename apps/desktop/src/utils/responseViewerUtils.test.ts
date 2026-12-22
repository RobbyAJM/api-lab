import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatResponseSize,
  formatElapsedTime,
  formatStatusCode,
  getHttpStatusColors,
  formatTraceRequestBody,
  formatCopyTrace,
  substituteVariables,
  extractAddressFromError,
  RESPONSE_PROGRESS_BAR_CONTAINER_CLASS,
  selectDisplayedResponse,
  headerRows,
  resolveViewerContentType,
  bodyBeforeScriptsMeta,
} from './responseViewerUtils.ts';
import { detectResponseFormat } from './responseDetector.ts';
import type { Endpoint } from '@api-lab/api-types';

// Formatting, status, error and trace rules are tested in packages/app-logic/src/response;
// these cover the wrappers: argument projection, locale separators and the JSON round trip.

function endpoint(protocol: 'http' | 'grpc', config: Record<string, any>): Endpoint {
  return { id: 'e', collection_id: 'c', name: 'E', protocol, config, sort_order: 0, version: 1, created_at: '', updated_at: '' };
}

test('sizes, times and status badges come back from Rust', () => {
  assert.equal(formatResponseSize(1657), '1.6 KB');
  assert.equal(formatResponseSize(Number.NaN), '0 B');
  assert.equal(formatElapsedTime(10500), '11s');
  assert.ok(getHttpStatusColors(404).badgeClass.includes('amber'));
  assert.deepEqual(formatStatusCode('http', 301, 'Moved'), { label: '301 Moved', isSuccess: false, isWarning: true, isError: false });
  assert.deepEqual(formatStatusCode('grpc', 14), { label: '14 UNAVAILABLE', isSuccess: false, isWarning: false, isError: true });
});

test('formatTraceRequestBody: files show name and size in the UI locale, never their bytes', () => {
  const group = new Intl.NumberFormat().formatToParts(1234567.5).find((p) => p.type === 'group')?.value ?? ',';
  const body = JSON.stringify([{ name: 'f', filename: 'a.pdf', filesize: 1234567, data: '' }, { name: 'd', value: 'x' }]);
  assert.equal(
    formatTraceRequestBody(body, 'multipart'),
    `  - f: filename="a.pdf", filesize=1.18 MB (1${group}234${group}567 bytes)\n  - d: "x"`
  );
  assert.equal(formatTraceRequestBody(null, 'json'), '  (empty)');
  assert.equal(formatTraceRequestBody(undefined, undefined), '  (empty)');
});

test('substituteVariables: tokens go to Rust, plain text and non-strings stay here', () => {
  const vars = { ApiKey: 'secret_123' };
  assert.equal(substituteVariables('Bearer {{ apikey }}', vars), 'Bearer secret_123');
  assert.equal(substituteVariables('{{MISSING}}', vars), '{{MISSING}}');
  assert.equal(substituteVariables('no tokens', vars), 'no tokens');
  assert.equal(substituteVariables('{{ApiKey}}', undefined), '{{ApiKey}}');
  assert.equal(substituteVariables(undefined as unknown as string, vars), '');
  assert.equal(substituteVariables(42 as unknown as string, vars), '42');
});

test('extractAddressFromError', () => {
  assert.equal(extractAddressFromError('connect error: failed to connect to 192.168.1.50:8080: timed out'), '192.168.1.50:8080');
  assert.equal(extractAddressFromError('nothing'), null);
  assert.equal(extractAddressFromError(undefined), null);
});

test('formatCopyTrace: HTTP trace from the executed request, response outcome only', () => {
  const trace = formatCopyTrace({
    endpoint: endpoint('http', { url: 'https://saved.test', method: 'GET', headers: { 'X-Saved': '1' } }),
    response: { status_code: 0, status_text: 'Execution Failed', response_time_ms: 0, response_size_bytes: 0, headers: {}, body: 'big', error: 'Failed to connect to host: connection refused' },
    executedMeta: {
      timestamp: '2026-10-26T12:00:00.000Z',
      protocol: 'http',
      http: { url: 'https://{{HOST}}/post', method: 'post', queryParams: [['redirect', 'true']], headers: { 'X-Custom-Header': '{{token}}' } },
    },
    variables: { host: 'httpbin.org', TOKEN: 't' },
  });
  assert.equal(
    trace,
    [
      'Endpoint: https://httpbin.org/post',
      'HTTP Method: POST',
      'Time: 2026-10-26T12:00:00.000Z',
      'Status: 0 Execution Failed',
      'Request Body:',
      '  (empty)',
      'Request Param:',
      '  redirect: true',
      'Request Header:',
      '  X-Custom-Header: t',
      'Error: Connection Refused - Unable to reach the gRPC server. Target host actively refused the connection.',
      'Details:',
      'Failed to connect to host: connection refused',
    ].join('\n')
  );
});

test('formatCopyTrace: gRPC trace uses the unsaved draft and the socket error address', () => {
  const trace = formatCopyTrace({
    endpoint: endpoint('grpc', { server_address: 'saved:1' }),
    draftConfig: { server_address: '{{GRPC_URL}}', service: 'grpc.health.v1.Health', method: 'Check', payload: { id: 42 } },
    response: { status_code: 14, status_message: 'Unavailable', response_time_ms: 0, response_size_bytes: 0, metadata: {}, body: null, error: 'ConnectError("tcp connect error", 127.0.0.1:3100)' },
    variables: {},
  });
  const lines = trace.split('\n');
  assert.equal(lines[0], 'Endpoint: 127.0.0.1:3100');
  assert.deepEqual(lines.slice(1, 4), ['Protocol: gRPC', 'RPC Service: grpc.health.v1.Health', 'RPC Method: Check']);
  assert.match(lines[4], /^Time: \d{4}-\d\d-\d\dT/);
  assert.equal(lines[5], 'Status: 14 UNAVAILABLE');
  assert.ok(trace.includes('Request Body:\n  {\n    "id": 42\n  }\n'));
});

test('RESPONSE_PROGRESS_BAR_CONTAINER_CLASS enforces absolute zero-CLS layout', () => {
  assert.ok(RESPONSE_PROGRESS_BAR_CONTAINER_CLASS.includes('absolute'));
  assert.ok(RESPONSE_PROGRESS_BAR_CONTAINER_CLASS.includes('top-0'));
  assert.ok(RESPONSE_PROGRESS_BAR_CONTAINER_CLASS.includes('inset-x-0'));
  assert.ok(RESPONSE_PROGRESS_BAR_CONTAINER_CLASS.includes('pointer-events-none'));
  assert.ok(RESPONSE_PROGRESS_BAR_CONTAINER_CLASS.includes('h-[2px]'));
});

test('selectDisplayedResponse: shows the modified response and the original on Raw', () => {
  const http = {
    status_code: 200,
    status_text: 'OK',
    response_time_ms: 1,
    response_size_bytes: 6,
    headers: { a: '2' },
    body: 'masked',
    original_response: { headers: { a: '1' }, body: 'secret-body', response_size_bytes: 11 },
  };
  const modified = selectDisplayedResponse(http, false)!;
  assert.equal(modified.body, 'masked');
  assert.deepEqual(modified.headers, { a: '2' });
  assert.equal(modified.sizeBytes, 6);
  assert.equal(modified.isModified, true);
  assert.equal(modified.showingOriginal, false);

  const raw = selectDisplayedResponse(http, true)!;
  assert.equal(raw.body, 'secret-body');
  assert.deepEqual(raw.headers, { a: '1' });
  assert.equal(raw.sizeBytes, 11);
  assert.equal(raw.showingOriginal, true);
});

test('selectDisplayedResponse: carries the bytes of a binary body, per view', () => {
  const binary = {
    status_code: 200,
    status_text: 'OK',
    response_time_ms: 1,
    response_size_bytes: 4,
    headers: {},
    body: 'text now',
    original_response: { headers: {}, body: '\uFFFD', body_base64: 'iVBORw==', response_size_bytes: 4 },
  };
  assert.equal(selectDisplayedResponse(binary, false)!.bodyBase64, undefined);
  assert.equal(selectDisplayedResponse(binary, true)!.bodyBase64, 'iVBORw==');
});

test('headerRows lists each cookie on its own row', () => {
  assert.deepEqual(headerRows({ 'content-type': 'text/plain', 'set-cookie': 'a=1; Expires=Wed, 01 Jan 2031\nb=2' }), [
    ['content-type', 'text/plain'],
    ['set-cookie', 'a=1; Expires=Wed, 01 Jan 2031'],
    ['set-cookie', 'b=2'],
  ]);
});

test('selectDisplayedResponse: unmodified and gRPC responses', () => {
  const plain = { status_code: 200, status_text: 'OK', response_time_ms: 1, response_size_bytes: 2, headers: {}, body: '{}' };
  const r = selectDisplayedResponse(plain, true)!;
  assert.equal(r.isModified, false);
  assert.equal(r.showingOriginal, false);
  assert.equal(r.body, '{}');

  const grpc = {
    status_code: 0,
    status_message: 'OK',
    response_time_ms: 1,
    response_size_bytes: 3,
    metadata: { m: 'new' },
    body: { a: 1 },
    original_response: { metadata: { m: 'old' }, body: { a: 0, b: 2 }, response_size_bytes: 9 },
  };
  assert.deepEqual(selectDisplayedResponse(grpc, false)!.headers, { m: 'new' });
  assert.deepEqual(selectDisplayedResponse(grpc, true)!.body, { a: 0, b: 2 });
  assert.equal(selectDisplayedResponse(null, false), null);
});

test('resolveViewerContentType: a script-decrypted JSON body is formatted as JSON despite text/plain', () => {
  const modified = { isModified: true, showingOriginal: false };
  assert.equal(resolveViewerContentType('text/plain', '{"ok":true}', modified), 'application/json');
  assert.equal(resolveViewerContentType('text/plain', 'not json', modified), 'text/plain');
  // Raw view keeps the server header (an opaque text body stays text)
  assert.equal(resolveViewerContentType('text/plain', '{"ok":true}', { isModified: true, showingOriginal: true }), 'text/plain');
  assert.equal(resolveViewerContentType('text/plain', '{"ok":true}', { isModified: false, showingOriginal: false }), 'text/plain');
  assert.equal(detectResponseFormat('{"ok":true}', resolveViewerContentType('text/plain', '{"ok":true}', modified)), 'json');
});

test('bodyBeforeScriptsMeta: kept only when Pre-request changed the body', () => {
  assert.deepEqual(bodyBeforeScriptsMeta({ body: 'a', body_type: 'json' }, { body: 'a', body_type: 'json' }), {});
  assert.deepEqual(bodyBeforeScriptsMeta({ body: '{"a":1}', body_type: 'json' }, { body: 'opaque', body_type: 'text' }), {
    bodyBeforeScripts: '{"a":1}',
    bodyTypeBeforeScripts: 'json',
  });
});
