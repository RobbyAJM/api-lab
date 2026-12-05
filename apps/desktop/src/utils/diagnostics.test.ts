import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RECENT_ERRORS,
  buildDiagnosticsReport,
  crashTrigger,
  filterProblemLines,
  formatBytes,
  summarizeLogFiles,
  serverTrigger,
  shortId,
  type DiagnosticsInput,
} from './diagnostics.ts';

const base: DiagnosticsInput = {
  generatedAt: '2026-12-05T08:14:05.000Z',
  app: { clientVersion: '0.1.197', serverVersion: '0.1.197', verbose: false, runtime: 'desktop' },
  system: {
    os: 'windows',
    arch: 'x86_64',
    webviewVersion: '131.0.2903.70',
    tauriVersion: '2.12.5',
    userAgent: 'Mozilla/5.0',
    language: 'en-US',
    timeZone: 'Asia/Jakarta',
    devicePixelRatio: 1.5,
  },
  server: { url: 'https://api-lab.example.test', backendUnavailable: false },
  session: {
    signedIn: true,
    userId: '4f2a1b3c-0000-4000-8000-000000000001',
    workspaceId: '91c0aa11-0000-4000-8000-000000000002',
    workspaceRole: 'admin',
    openEndpoints: 7,
    openWorkflows: 1,
    activeView: 'endpoint',
  },
  recentErrors: ['2026-12-05T08:14:02Z ERROR web: request failed'],
  log: { dir: 'C:\\Users\\me\\AppData\\Local\\com.apilab.desktop\\logs', currentFile: 'api-lab.2026-12-05.log' },
};

test('full report for an API failure trigger', () => {
  const report = buildDiagnosticsReport({
    ...base,
    trigger: {
      kind: 'api',
      count: 3,
      error: {
        method: 'POST',
        path: '/collections',
        status: 500,
        statusText: 'Internal Server Error',
        message: 'duplicate key value',
        serverMessage: 'duplicate key value',
        requestId: '7c1e',
        durationMs: 412,
        timestamp: '2026-12-05T08:14:02.000Z',
      },
    },
  });
  assert.equal(
    report,
    [
      '```text',
      '## API Lab diagnostics — 2026-12-05T08:14:05.000Z',
      '### Trigger: server request failed',
      'POST /collections → 500 Internal Server Error (412 ms, request 7c1e, ×3, 2026-12-05T08:14:02.000Z)',
      '"duplicate key value"',
      '### App',
      'Client   0.1.197 · server 0.1.197 · desktop · verbose off',
      '### System',
      'OS       windows · x86_64 · WebView 131.0.2903.70 · Tauri 2.12.5',
      'Locale   en-US · Asia/Jakarta · 150% scale',
      'Agent    Mozilla/5.0',
      '### Server',
      'URL      https://api-lab.example.test/ · reachable',
      '### Session',
      'State    signed in · user 4f2a1b3c… · workspace 91c0aa11… · role admin · 7 endpoint tabs · 1 workflow tabs · view endpoint',
      `### Recent errors (last ${MAX_RECENT_ERRORS} ERROR/WARN lines)`,
      '2026-12-05T08:14:02Z ERROR web: request failed',
      '### Logs',
      'C:\\Users\\me\\AppData\\Local\\com.apilab.desktop\\logs\\api-lab.2026-12-05.log',
      '```',
    ].join('\n')
  );
});

test('crash trigger includes stacks', () => {
  const report = buildDiagnosticsReport({
    ...base,
    trigger: {
      kind: 'crash',
      name: 'TypeError',
      message: "Cannot read properties of undefined (reading 'id')",
      stack: 'TypeError: x\n    at Foo (app.js:1:2)',
      componentStack: '\n    at Foo\n    at App',
    },
  });
  assert.ok(report.includes('### Trigger: application crash'));
  assert.ok(report.includes("TypeError: Cannot read properties of undefined (reading 'id')"));
  assert.ok(report.includes('at Foo (app.js:1:2)'));
  assert.ok(report.includes('Component stack:\n    at Foo\n    at App'));
});

test('server trigger and missing sections degrade to unavailable', () => {
  const report = buildDiagnosticsReport({
    generatedAt: 'now',
    app: { runtime: 'web' },
    trigger: { kind: 'server', serverUrl: 'https://down.test', message: 'Failed to fetch' },
  });
  assert.ok(report.includes('### Trigger: backend server unavailable'));
  assert.ok(report.includes('"Failed to fetch"'));
  assert.ok(report.includes('OS       unavailable'));
  assert.ok(report.includes('URL      unavailable'));
  assert.ok(report.includes('State    unavailable'));
  assert.ok(report.includes('### Logs\nunavailable'));
  assert.ok(report.includes('lines)\nnone'));
});

test('report is redacted as a whole', () => {
  const report = buildDiagnosticsReport({
    ...base,
    server: { url: 'https://user:pw@api.test/?token=abc123', backendUnavailable: true },
    recentErrors: ['ERROR api: Authorization: Bearer abcdefgh12345678 password=hunter22'],
  });
  assert.ok(!report.includes('abc123'), report);
  assert.ok(!report.includes('user:pw'), report);
  assert.ok(!report.includes('abcdefgh12345678'), report);
  assert.ok(!report.includes('hunter22'), report);
  assert.ok(report.includes('UNREACHABLE'));
});

test('filterProblemLines keeps the newest ERROR/WARN lines only', () => {
  const lines = [
    '... INFO a',
    '... WARN b',
    '... ERROR c',
    '... DEBUG d',
    ...Array.from({ length: 30 }, (_, i) => `... ERROR e${i}`),
  ];
  const out = filterProblemLines(lines);
  assert.equal(out.length, MAX_RECENT_ERRORS);
  assert.equal(out.at(-1), '... ERROR e29');
  assert.ok(!out.some((l) => l.includes('INFO') || l.includes('DEBUG')));
  assert.deepEqual(filterProblemLines(['x WARN y', 'x INFO z'], 5), ['x WARN y']);
});

test('shortId', () => {
  assert.equal(shortId('4f2a1b3c-0000'), '4f2a1b3c…');
  assert.equal(shortId('abc'), 'abc');
  assert.equal(shortId(undefined), undefined);
});

test('crashTrigger captures Error details and non-Error throwables', () => {
  const error = new TypeError('bad');
  const trigger = crashTrigger(error, '\n    at Foo');
  assert.equal(trigger.kind, 'crash');
  if (trigger.kind !== 'crash') return;
  assert.equal(trigger.name, 'TypeError');
  assert.equal(trigger.message, 'bad');
  assert.equal(trigger.stack, error.stack);
  assert.equal(trigger.componentStack, '\n    at Foo');
  assert.deepEqual(crashTrigger('oops', null), {
    kind: 'crash',
    name: 'Thrown value',
    message: 'oops',
    componentStack: undefined,
  });
});

test('serverTrigger prefers the retry message, then the last failed request', () => {
  const last = { message: 'Failed to fetch', method: 'GET', path: '/auth/me', timestamp: '2026-12-05T08:00:00.000Z' };
  assert.deepEqual(serverTrigger('https://s.test', 'Connection timed out after 4 seconds', last), {
    kind: 'server',
    serverUrl: 'https://s.test',
    message: 'Connection timed out after 4 seconds',
  });
  assert.equal(
    (serverTrigger('https://s.test', null, last) as { message: string }).message,
    'Failed to fetch (GET /auth/me) at 2026-12-05T08:00:00.000Z'
  );
  assert.equal((serverTrigger('https://s.test', '  ', null) as { message: string }).message, 'Server unreachable');
});

test('formatBytes', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(188_416), '184 KB');
  assert.equal(formatBytes(3_355_443), '3.2 MB');
  assert.equal(formatBytes(52_428_800), '50 MB');
  assert.equal(formatBytes(-1), '—');
});

test('summarizeLogFiles', () => {
  assert.equal(summarizeLogFiles({ current_file: null, files: [], max_files: 14 }), 'No log file yet');
  assert.equal(
    summarizeLogFiles({
      current_file: 'api-lab.2026-12-05.log',
      files: [
        { name: 'api-lab.2026-12-05.log', size_bytes: 188_416 },
        { name: 'api-lab.2026-12-04.log', size_bytes: 1_024 },
      ],
      max_files: 14,
    }),
    'api-lab.2026-12-05.log · 184 KB · 2 files kept (max 14, 185 KB total)'
  );
});
