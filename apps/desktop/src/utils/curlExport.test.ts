import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCurlCommand, curlUrl, mergeHeaders, shellQuote } from './curlExport.ts';
import { parseCurlCommand } from './curlImport.ts';

test('shell quoting', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
});

test('query params replace the url query and keep templates', () => {
  assert.equal(curlUrl('{{BASE}}/x?old=1', [['q', 'a b'], ['t', '{{T}}']]), '{{BASE}}/x?q=a%20b&t={{T}}');
  assert.equal(curlUrl('https://x.test/a?keep=1', []), 'https://x.test/a?keep=1');
});

test('GET without body', () => {
  assert.equal(
    buildCurlCommand({ method: 'get', url: 'https://x.test', headers: { Accept: '*/*' }, query_params: [], body_type: 'none' }),
    "curl 'https://x.test' \\\n  -H 'Accept: */*'"
  );
});

test('JSON body gets a content type; extra headers lose to request headers', () => {
  const cmd = buildCurlCommand(
    { method: 'POST', url: 'https://x.test/o', headers: { 'X-A': 'req' }, query_params: [], body: '{"a":"it\'s"}', body_type: 'json' },
    { Authorization: 'Bearer {{TOKEN}}', 'X-A': 'auth' }
  );
  assert.equal(
    cmd,
    [
      "curl -X POST 'https://x.test/o'",
      "-H 'Authorization: Bearer {{TOKEN}}'",
      "-H 'X-A: req'",
      "-H 'Content-Type: application/json'",
      `--data-raw '{"a":"it'\\''s"}'`,
    ].join(' \\\n  ')
  );
  const parsed = parseCurlCommand(cmd);
  assert.equal(parsed.ok, true);
});

test('multipart and binary reference files', () => {
  const multipart = buildCurlCommand({
    method: 'POST',
    url: 'https://x.test',
    headers: {},
    query_params: [],
    body_type: 'multipart',
    body: JSON.stringify([
      { name: 'note', value: 'hi' },
      { name: 'file', filename: 'a.png', content_type: 'image/png', data: 'AAAA' },
      { name: 'off', value: 'x', enabled: false },
    ]),
  });
  assert.match(multipart, /--form-string 'note=hi'/);
  assert.match(multipart, /-F 'file=@a\.png;type=image\/png'/);
  assert.ok(!multipart.includes('AAAA'));
  assert.ok(!multipart.includes('off='));
  const binary = buildCurlCommand({
    method: 'PUT',
    url: 'https://x.test',
    headers: {},
    query_params: [],
    body_type: 'binary',
    body: JSON.stringify({ filename: 'dump.bin', data: 'QUJD' }),
  });
  assert.match(binary, /--data-binary '@dump\.bin'$/);
});

test('query before fragment, case-insensitive header merge, method check, literal form values', () => {
  assert.equal(curlUrl('https://example.test/items?old=1#details', [['page', '2']]), 'https://example.test/items?page=2#details');
  assert.deepEqual(mergeHeaders({ 'X-Team': 'extra', Accept: '*/*' }, { 'x-team': 'request' }), { 'x-team': 'request', Accept: '*/*' });
  const cmd = buildCurlCommand(
    { method: 'POST', url: 'https://x.test', headers: { 'x-team': 'req' }, query_params: [], body: JSON.stringify([{ name: 'p', value: '@/etc/passwd' }]), body_type: 'multipart' },
    { 'X-Team': 'extra' }
  );
  assert.equal((cmd.match(/x-team/gi) ?? []).length, 1);
  assert.match(cmd, /--form-string 'p=@\/etc\/passwd'/);
  assert.throws(() => buildCurlCommand({ method: 'GET; rm -rf ~', url: 'https://x.test', headers: {}, query_params: [] }), /not a valid HTTP method/);
  assert.match(buildCurlCommand({ method: 'M-SEARCH', url: 'https://x.test', headers: {}, query_params: [] }), /-X 'M-SEARCH'/);
});
