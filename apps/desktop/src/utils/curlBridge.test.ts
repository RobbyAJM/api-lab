// The cURL logic and its full test suite live in Rust (packages/app-logic/src/curl).
// These tests cover only the TypeScript glue: argument encoding, result shapes, errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeCurlDataUrlencode,
  looksLikeCurlCommand,
  parseCurlCommand,
  tokenizeShellCommand,
} from './curlImport.ts';
import { buildCurlCommand, curlUrl, mergeHeaders, shellQuote } from './curlExport.ts';

test('import: results keep the editor shape and errors are values', () => {
  assert.equal(looksLikeCurlCommand(null), false);
  assert.equal(looksLikeCurlCommand('curl https://x.dev'), true);
  assert.deepEqual(tokenizeShellCommand(`curl 'a b'`), ['curl', 'a b']);
  assert.throws(() => tokenizeShellCommand(`curl 'oops`), /Unterminated single quote/);
  assert.equal(encodeCurlDataUrlencode('q=a b'), 'q=a%20b');

  const parsed = parseCurlCommand(`curl -u jane:pw -H 'X-A: 1' 'https://x.dev/a?q=1' -d '{"a":1}'`);
  assert.deepEqual(parsed, {
    ok: true,
    request: {
      method: 'POST',
      url: 'https://x.dev/a?q=1',
      queryParams: [['q', '1', '', true]],
      headers: [['X-A', '1', '', true]],
      bodyType: 'json',
      body: '{\n  "a": 1\n}',
      multipartFields: [],
      auth: { auth_type: 'basic', username: 'jane', password: 'pw' },
      insecure: false,
      compressed: false,
      followRedirects: false,
      warnings: [],
    },
  });
  assert.deepEqual(parseCurlCommand('curl -X'), { ok: false, error: 'Option -X requires a value' });
});

test('export: headers keep their order and invalid methods throw', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(curlUrl('https://x/a?old=1', [['q', 'a b']]), 'https://x/a?q=a%20b');
  assert.deepEqual(mergeHeaders({ 'X-Team': 'extra', Accept: '*/*' }, undefined, { 'x-team': 'request' }), {
    'x-team': 'request',
    Accept: '*/*',
  });
  assert.equal(
    buildCurlCommand({ method: 'post', url: 'https://x', headers: { B: '2', A: '1' }, query_params: [], body: 'a=1', body_type: 'form' }),
    "curl -X POST 'https://x' \\\n  -H 'B: 2' \\\n  -H 'A: 1' \\\n  -H 'Content-Type: application/x-www-form-urlencoded' \\\n  --data-raw 'a=1'"
  );
  assert.throws(
    () => buildCurlCommand({ method: 'GET; rm -rf ~', url: 'https://x', headers: {}, query_params: [] }),
    /not a valid HTTP method/
  );
});
