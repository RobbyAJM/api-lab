import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, isTemplateOnly, redactForMcp, shouldMaskVariable } from './mcpRedact.ts';

test('template-only values stay visible', () => {
  assert.equal(isTemplateOnly('{{TOKEN}}'), true);
  assert.equal(isTemplateOnly(' {{ A }}{{B}} '), true);
  assert.equal(isTemplateOnly('Bearer {{TOKEN}}'), false);
  assert.equal(isTemplateOnly('abc'), false);
});

test('auth objects keep their type, secrets are redacted', () => {
  const out = redactForMcp({
    auth: { auth_type: 'bearer', token: 'sk_live_123456789' },
    basic: { auth_type: 'basic', username: 'ada', password: 'hunter2' },
    templated: { auth: { auth_type: 'bearer', token: '{{API_TOKEN}}' } },
  });
  assert.deepEqual(out, {
    auth: { auth_type: 'bearer', token: REDACTED },
    basic: { auth_type: 'basic', username: 'ada', password: REDACTED },
    templated: { auth: { auth_type: 'bearer', token: '{{API_TOKEN}}' } },
  });
});

test('header rows are redacted by name', () => {
  const out = redactForMcp({
    headers: [
      ['Authorization', 'Bearer abcdefghijklmnop', '', true],
      ['X-Api-Key', '{{KEY}}', '', true],
      ['Accept', 'application/json', '', true],
    ],
    collection_headers: [
      { key: 'Cookie', value: 'sid=123', enabled: true },
      { key: 'Accept', value: 'text/plain' },
    ],
  });
  assert.deepEqual(out, {
    headers: [
      ['Authorization', REDACTED, '', true],
      ['X-Api-Key', '{{KEY}}', '', true],
      ['Accept', 'application/json', '', true],
    ],
    collection_headers: [
      { key: 'Cookie', value: REDACTED, enabled: true },
      { key: 'Accept', value: 'text/plain' },
    ],
  });
});

test('free text is scrubbed but urls with templates survive', () => {
  const out = redactForMcp({
    url: '{{BASE_URL}}/v1/items?token=abc123&page=2',
    body: '{"password":"secret1","name":"x"}',
    note: 'call with Bearer abcdefghijkl',
  }) as Record<string, string>;
  assert.equal(out.url, `{{BASE_URL}}/v1/items?token=${REDACTED}&page=2`);
  assert.ok(!out.body.includes('secret1'));
  assert.ok(out.body.includes('"name":"x"'));
  assert.equal(out.note, `call with Bearer ${REDACTED}`);
});

test('script code is returned as written', () => {
  const code = 'const token = pm.environment.get("TOKEN");\npm.request.headers.add({ key: "Authorization", value: "Bearer " + token });';
  const out = redactForMcp({
    pre_request_script: code,
    scripts: { pre_request: { code, priority: 1 } },
  });
  assert.deepEqual(out, { pre_request_script: code, scripts: { pre_request: { code, priority: 1 } } });
});

test('non-string secrets and nulls', () => {
  assert.deepEqual(redactForMcp({ api_key: 12345, token: null, secret: '' , private: true}), {
    api_key: REDACTED,
    token: null,
    secret: '',
    private: true,
  });
});

test('variables are masked when flagged or secret-looking', () => {
  assert.equal(shouldMaskVariable({ key: 'BASE_URL', is_sensitive: false }), false);
  assert.equal(shouldMaskVariable({ key: 'BASE_URL', is_sensitive: true }), true);
  assert.equal(shouldMaskVariable({ key: 'CLIENT_TOKEN', is_sensitive: false }), true);
  assert.equal(shouldMaskVariable({ key: 'DB_PASSWORD', is_sensitive: false }), true);
});
