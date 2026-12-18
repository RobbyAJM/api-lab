import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, isTemplateOnly, maskedVariableValues, redactFixDraft, redactForMcp, shouldMaskVariable } from './mcpRedact.ts';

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

test('FIX drafts and custom auth header values are masked', () => {
  const out = redactForMcp({
    message_draft: '35=A|553=trader|554=hunter2|925={{NEW_PW}}|58=554=not-a-tag',
    pre_request_script: 'const token = "keep-as-written";',
    auth: { auth_type: 'custom', header_name: 'X-Team-Key', header_value: 'k-12345' },
    other_auth: { header_value: '{{TEAM_KEY}}' },
  }) as any;
  assert.equal(out.message_draft, `35=A|553=trader|554=${REDACTED}|925={{NEW_PW}}|58=554=not-a-tag`);
  assert.equal(redactFixDraft('8=FIX.4.4\x01554=pw\x01'), `8=FIX.4.4\x01554=${REDACTED}\x01`);
  assert.equal(out.pre_request_script, 'const token = "keep-as-written";');
  assert.deepEqual(out.auth, { auth_type: 'custom', header_name: 'X-Team-Key', header_value: REDACTED });
  assert.equal(out.other_auth.header_value, '{{TEAM_KEY}}');
});

test('redactFixDraft masks passwords after every FIX delimiter, keeping templates', () => {
  assert.equal(redactFixDraft('35=A^A554=pw^A98=0'), `35=A^A554=${REDACTED}^A98=0`);
  assert.equal(redactFixDraft('35=A\\x01925=new\\x0198=0'), `35=A\\x01925=${REDACTED}\\x0198=0`);
  assert.equal(redactFixDraft('35=A| 554 =pw|'), `35=A| 554 =${REDACTED}|`);
  assert.equal(redactFixDraft('35=A\n554={{FIX_PW}}\n'), '35=A\n554={{FIX_PW}}\n');
  assert.equal(redactFixDraft('35=A|1554=x|'), '35=A|1554=x|');
});

test('redactFixDraft follows the parser: trimmed tags and a lone CR inside the value', () => {
  // Non-breaking space and a lone CR around the tag are trimmed by the parser.
  assert.equal(redactFixDraft('35=A| 554 =pw|'), `35=A| 554 =${REDACTED}|`);
  assert.equal(redactFixDraft('35=A|\r554=pw|'), `35=A|\r554=${REDACTED}|`);
  // A lone CR is not a separator: the whole value is the password.
  assert.equal(redactFixDraft('35=A|554=abc\rdef|98=0'), `35=A|554=${REDACTED}|98=0`);
  // CRLF still ends the field.
  assert.equal(redactFixDraft('35=A\r\n554=pw\r\n98=0'), `35=A\r\n554=${REDACTED}\r\n98=0`);
  assert.equal(redactFixDraft('35=A\r\n554= {{FIX_PW}} \r\n'), '35=A\r\n554= {{FIX_PW}} \r\n');
});

test('isTemplateOnly stays fast on long whitespace runs', () => {
  const started = Date.now();
  assert.equal(isTemplateOnly(`{{${' '.repeat(50_000)}x`), false);
  assert.ok(Date.now() - started < 1000);
});

test('maskedVariableValues takes shared and local values of masked variables only', () => {
  assert.deepEqual(
    maskedVariableValues([
      { key: 'API_TOKEN', is_sensitive: false, value: 'shared-tok', local_value: 'mine-tok' },
      { key: 'REGION', is_sensitive: true, value: 'eu', local_value: null },
      { key: 'BASE', is_sensitive: false, value: 'https://x', local_value: null },
    ]),
    ['shared-tok', 'mine-tok', 'eu']
  );
});
