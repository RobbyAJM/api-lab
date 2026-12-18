import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClientSnippets,
  describeStatus,
  formatActivityTime,
  formatDuration,
  maskToken,
  sidecarPath,
  toolAvailability,
  validatePort,
  type McpServerStatus,
} from './mcpClientConfig.ts';

const token = 'a'.repeat(60) + 'wxyz';
const url = 'http://127.0.0.1:47321/mcp';

test('validatePort', () => {
  assert.equal(validatePort('47321'), null);
  assert.equal(validatePort(' 8080 '), null);
  assert.equal(validatePort('80'), 'Use a port between 1024 and 65535');
  assert.equal(validatePort('70000'), 'Use a port between 1024 and 65535');
  assert.equal(validatePort('abc'), 'Port must be a number');
  assert.equal(validatePort(''), 'Port must be a number');
});

test('maskToken keeps only the ends', () => {
  const masked = maskToken(token);
  assert.ok(masked.startsWith('aaaa'));
  assert.ok(masked.endsWith('wxyz'));
  assert.ok(!masked.includes('a'.repeat(5)));
  assert.equal(maskToken('abc'), '•••');
});

test('sidecarPath sits next to the executable', () => {
  assert.equal(
    sidecarPath('C:\\Program Files\\API Lab\\api-lab-desktop.exe'),
    'C:\\Program Files\\API Lab\\api-lab-mcp.exe'
  );
  assert.equal(sidecarPath('/Applications/API Lab.app/Contents/MacOS/api-lab-desktop'),
    '/Applications/API Lab.app/Contents/MacOS/api-lab-mcp');
  assert.equal(sidecarPath(null), 'api-lab-mcp');
});

test('snippets carry url and token for every client', () => {
  const snippets = buildClientSnippets({ url, token, sidecar: 'C:\\x\\api-lab-mcp.exe' });
  assert.deepEqual(snippets.map((s) => s.id), [
    'claude-code',
    'claude-desktop',
    'cursor',
    'vscode',
    'opencode-tui',
    'opencode-desktop',
    'antigravity-cli',
    'antigravity-desktop',
  ]);
  const claudeCode = snippets[0].text;
  assert.equal(
    claudeCode,
    `claude mcp add --transport http api-lab ${url} --header "Authorization: Bearer ${token}"`
  );
  assert.deepEqual(JSON.parse(snippets[1].text), { mcpServers: { 'api-lab': { command: 'C:\\x\\api-lab-mcp.exe' } } });
  assert.deepEqual(JSON.parse(snippets[2].text).mcpServers['api-lab'], {
    url,
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(JSON.parse(snippets[3].text).servers['api-lab'].type, 'http');
});

test('buildClientSnippets: OpenCode and Antigravity', () => {
  const byId = Object.fromEntries(buildClientSnippets({ url, token, sidecar: 'api-lab-mcp' }).map((s) => [s.id, s]));
  const openCode = {
    type: 'remote',
    url,
    enabled: true,
    oauth: false,
    headers: { Authorization: `Bearer ${token}` },
  };
  for (const id of ['opencode-tui', 'opencode-desktop']) {
    const parsed = JSON.parse(byId[id].text);
    assert.equal(parsed.$schema, 'https://opencode.ai/config.json');
    assert.deepEqual(parsed.mcp['api-lab'], openCode);
  }
  assert.equal(byId['antigravity-cli'].language, 'shell');
  assert.equal(
    byId['antigravity-cli'].text,
    `agy mcp add --type http -H "Authorization: Bearer ${token}" api-lab ${url}`
  );
  assert.deepEqual(JSON.parse(byId['antigravity-desktop'].text), {
    mcpServers: { 'api-lab': { serverUrl: url, headers: { Authorization: `Bearer ${token}` } } },
  });
});

test('describeStatus', () => {
  const base: McpServerStatus = {
    enabled: true, running: true, port: 47321, url, error: null, ready: true, tool_count: 2, config_dir: '', allow_write: false, allow_destructive: false,
  };
  assert.deepEqual(describeStatus(null), { tone: 'off', text: 'Loading…' });
  assert.equal(describeStatus({ ...base, enabled: false, running: false }).text, 'Off');
  assert.equal(describeStatus({ ...base, error: 'Port 47321 is already in use.' }).tone, 'error');
  assert.equal(describeStatus({ ...base, ready: false }).tone, 'waiting');
  assert.deepEqual(describeStatus(base), { tone: 'ok', text: `Listening on ${url} · 2 tools` });
  assert.equal(describeStatus({ ...base, tool_count: 1 }).text, `Listening on ${url} · 1 tool`);
  assert.equal(describeStatus({ ...base, client_count: 2 }).text, `Listening on ${url} · 2 tools · 2 clients connected`);
});

test('activity formatting', () => {
  assert.equal(formatActivityTime('2026-12-10T07:03:07.120Z', 'UTC'), '07:03:07');
  assert.equal(formatActivityTime('not a date'), 'not a date');
  assert.equal(formatDuration(4), '4 ms');
  assert.equal(formatDuration(1234), '1.2 s');
  assert.equal(formatDuration(125_000), '2 m 05 s');
  assert.equal(formatDuration(119_600), '2 m 00 s');
});

test('toolAvailability follows the permission toggles', () => {
  const none = { allow_write: false, allow_destructive: false };
  const all = { allow_write: true, allow_destructive: true };
  assert.equal(toolAvailability('read', none), 'on');
  assert.equal(toolAvailability('execute', null), 'on');
  assert.equal(toolAvailability('write', none), 'off');
  assert.equal(toolAvailability('write', all), 'on');
  assert.equal(toolAvailability('destructive', none), 'off');
  assert.equal(toolAvailability('destructive', all), 'asks');
  assert.equal(toolAvailability('write', null), 'off');
});
