import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assignScriptUrl,
  createHeaderMapApi,
  createScriptRequestApi,
  parseFormdata,
  splitUrlQuery,
} from './scriptMessageApi.ts';

test('bracket writes replace a differently cased header instead of adding a duplicate', () => {
  const map: Record<string, string> = { 'Content-Type': 'text/plain' };
  const api = createHeaderMapApi(map);
  api['content-type'] = 'application/json';
  assert.deepEqual(map, { 'content-type': 'application/json' });
  api['X-Empty'] = null;
  assert.equal(map['X-Empty'], '');
});

test('a ? inside the fragment is not a query; a query before # still is', () => {
  assert.deepEqual(splitUrlQuery('https://example.test/items#section?preview=1'), {
    base: 'https://example.test/items#section?preview=1',
    query: '',
  });
  assert.deepEqual(splitUrlQuery('https://example.test/items?a=1#frag?b=2'), {
    base: 'https://example.test/items',
    query: 'a=1',
  });
  const req = { url: '', query_params: [['old', '1']] as [string, string][] };
  assignScriptUrl(req, 'https://example.test/items#section?preview=1');
  assert.deepEqual(req.query_params, []);
});

test('form fields resolve {{variables}} before URL encoding; escaping still applies', () => {
  const req: Record<string, any> = { url: 'https://example.test', method: 'POST', headers: {}, body: '', body_type: 'form' };
  const pmRequest = createScriptRequestApi(req, { variables: { USER: 'a&b', FIELD: 'name' } });
  pmRequest.body.update({ mode: 'urlencoded', urlencoded: [{ key: '{{FIELD}}', value: '{{USER}}' }, { key: 'k', value: '{{MISSING}}' }] });
  assert.equal(req.body, 'name=a%26b&k=%7B%7BMISSING%7D%7D');
  pmRequest.body = { plain: '{{USER}}' };
  assert.equal(req.body, 'plain=a%26b');
});

test('formdata keeps file fields so they survive a round trip through body.update', () => {
  const stored = JSON.stringify([
    { name: 'doc', value: '', enabled: true, data: 'AAEC', filename: 'a.bin', content_type: 'application/octet-stream' },
    { name: 'note', value: 'hi', enabled: false },
  ]);
  const items = parseFormdata(stored);
  assert.deepEqual(items, [
    { key: 'doc', value: '', data: 'AAEC', filename: 'a.bin', content_type: 'application/octet-stream' },
    { key: 'note', value: 'hi', disabled: true },
  ]);
  const req: Record<string, any> = { url: 'https://example.test', method: 'POST', headers: {}, body: stored, body_type: 'multipart' };
  const pmRequest = createScriptRequestApi(req);
  pmRequest.body.update({ mode: 'formdata', formdata: pmRequest.body.formdata });
  const fields = JSON.parse(req.body);
  assert.equal(fields[0].data, 'AAEC');
  assert.equal(fields[0].filename, 'a.bin');
  assert.equal(fields[0].content_type, 'application/octet-stream');
});
