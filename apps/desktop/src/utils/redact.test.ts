import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  REDACTED,
  SENSITIVE_EXACT,
  SENSITIVE_PARTS,
  isSensitiveName,
  isSensitiveQueryName,
  redactHeader,
  redactText,
  redactUrl,
  redactValue,
} from './redact.ts';

test('sensitive names match the Rust rules', () => {
  for (const name of [
    'Authorization',
    'proxy-authorization',
    'Cookie',
    'set-cookie',
    'X-API-Key',
    'access_token',
    'client_secret',
    'password',
    'key',
    'aws_access_key',
    'X-Session-Id',
  ]) {
    assert.equal(isSensitiveName(name), true, name);
  }
  for (const name of ['content-type', 'accept', 'page', 'limit', 'x-request-id', 'status', 'code']) {
    assert.equal(isSensitiveName(name), false, name);
  }
  assert.equal(isSensitiveQueryName('code'), true);
});

test('the lists equal those of packages/sensitive-names', () => {
  const source = readFileSync(new URL('../../../../packages/sensitive-names/src/lib.rs', import.meta.url), 'utf8');
  const list = (name: string) => {
    const body = source.split(`const ${name}: &[&str] = &[`)[1].split(']')[0];
    return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual([...SENSITIVE_EXACT], list('SENSITIVE_EXACT'));
  assert.deepEqual(SENSITIVE_PARTS, list('SENSITIVE_PARTS'));
});

test('redactHeader hides sensitive header values only', () => {
  assert.equal(redactHeader('Authorization', 'Bearer abc'), REDACTED);
  assert.equal(redactHeader('Content-Type', 'application/json'), 'application/json');
});

test('redactText scrubs bearer tokens, JWTs and sensitive pairs', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const out = redactText(
    `Authorization: Bearer abcdefgh12345678 then ${jwt} password=hunter22 "client_secret": "s3cr3t" page=4 close code: 1006`
  );
  assert.ok(!out.includes('abcdefgh12345678'), out);
  assert.ok(!out.includes('sflKxwRJ'), out);
  assert.ok(!out.includes('hunter22'), out);
  assert.ok(!out.includes('s3cr3t'), out);
  assert.ok(out.includes('page=4'), out);
  assert.ok(out.includes('code: 1006'), out);
});

test('redactUrl handles absolute URLs, userinfo and relative paths', () => {
  const abs = redactUrl('https://user:pw@api.example.com/v1/items?page=2&access_token=abc123&code=xyz#frag');
  assert.equal(
    abs,
    `https://api.example.com/v1/items?page=2&access_token=${encodeURIComponent(REDACTED)}&code=${encodeURIComponent(REDACTED)}#frag`
  );
  assert.equal(redactUrl('/api/v1/collections/42'), '/api/v1/collections/42');
  const rel = redactUrl('/api/v1/invites?token=abc&limit=5');
  assert.ok(!rel.includes('abc'), rel);
  assert.ok(rel.startsWith('/api/v1/invites?'), rel);
  assert.ok(rel.includes('limit=5'), rel);
});

test('redactValue walks nested objects and arrays', () => {
  const out = redactValue({
    user: 'alice',
    token: 'abc',
    nested: { Authorization: 'Bearer x', note: 'password=p4ssw0rd' },
    list: ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefg'],
    empty: null,
  }) as Record<string, any>;
  assert.equal(out.user, 'alice');
  assert.equal(out.token, REDACTED);
  assert.equal(out.nested.Authorization, REDACTED);
  assert.ok(!String(out.nested.note).includes('p4ssw0rd'));
  assert.equal(out.list[0], REDACTED);
  assert.equal(out.empty, null);
});
