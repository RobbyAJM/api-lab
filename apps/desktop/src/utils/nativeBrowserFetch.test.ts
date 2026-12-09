import test from 'node:test';
import assert from 'node:assert/strict';
import { browserFetchInit } from '../api/native.ts';

const base = { url: 'http://x.test', method: 'GET', headers: { A: '1' }, query_params: [] as [string, string][] };

test('browserFetchInit: never caches and follows redirects by default', () => {
  const init = browserFetchInit(base);
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'follow');
  assert.deepEqual(init.headers, { A: '1' });
});

test('browserFetchInit: refuses redirects when same_origin_redirects is set', () => {
  assert.equal(browserFetchInit({ ...base, same_origin_redirects: true }).redirect, 'manual');
});
