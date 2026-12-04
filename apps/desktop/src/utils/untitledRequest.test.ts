import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isUntitledEndpoint,
  getNextUntitledName,
  createUntitledEndpoint,
  buildEmptyHttpConfig,
  resolveDefaultSaveTarget,
  flattenFolderOptions,
  validateSaveRequest,
  buildCreateEndpointPayload,
  UNTITLED_ENDPOINT_ID_PREFIX,
} from './untitledRequest.ts';
import { isConfigDirty, replaceEndpointInTabs, closeEndpointInTabs, type TabState } from './tabManager.ts';
import type { Endpoint } from '@api-lab/api-types';

function ep(id: string, name: string, collection_id = 'c1'): Endpoint {
  return {
    id,
    collection_id,
    name,
    protocol: 'http',
    config: { method: 'GET', url: 'https://x.dev' },
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

test('getNextUntitledName: first, sequential and gap filling', () => {
  assert.equal(getNextUntitledName([]), 'Untitled request');
  assert.equal(getNextUntitledName(['Untitled request']), 'Untitled request 2');
  assert.equal(getNextUntitledName(['Untitled request', 'Untitled request 2']), 'Untitled request 3');
  assert.equal(getNextUntitledName(['Untitled request', 'Untitled request 3']), 'Untitled request 2');
  assert.equal(getNextUntitledName(['Untitled request 2']), 'Untitled request');
  assert.equal(getNextUntitledName(['Get Users', 'Untitled requests', 'untitled request']), 'Untitled request 2');
});

test('createUntitledEndpoint: client-only http endpoint with empty config and next name', () => {
  const first = createUntitledEndpoint([], { id: 'a', now: 'T' });
  assert.equal(first.id, `${UNTITLED_ENDPOINT_ID_PREFIX}a`);
  assert.equal(first.name, 'Untitled request');
  assert.equal(first.collection_id, '');
  assert.equal(first.folder_id, null);
  assert.equal(first.protocol, 'http');
  assert.equal(first.config.url, '');
  assert.equal(first.config.method, 'GET');
  assert.equal(first.config.body, '');
  assert.deepEqual(first.config.headers_list, []);
  assert.equal(isUntitledEndpoint(first), true);

  // Saved endpoints that happen to be named "Untitled request" don't count
  const second = createUntitledEndpoint([first, ep('e1', 'Untitled request 2')], { id: 'b' });
  assert.equal(second.name, 'Untitled request 2');
  const third = createUntitledEndpoint([first, second], { id: 'c' });
  assert.equal(third.name, 'Untitled request 3');
  assert.notEqual(createUntitledEndpoint([]).id, createUntitledEndpoint([]).id);
});

test('isUntitledEndpoint: only prefixed ids', () => {
  assert.equal(isUntitledEndpoint(ep('e1', 'x')), false);
  assert.equal(isUntitledEndpoint(null), false);
  assert.equal(isUntitledEndpoint(undefined), false);
  assert.equal(isUntitledEndpoint({ id: 'untitled:1' }), true);
});

test('untitled dirty check: empty untitled is clean, edits make it dirty', () => {
  const base = buildEmptyHttpConfig();
  assert.equal(isConfigDirty(base, { ...base }), false);
  assert.equal(isConfigDirty(base, { ...base, url: 'https://x.dev' }), true);
  assert.equal(isConfigDirty(base, { ...base, body: '{"a":1}' }), true);
  assert.equal(isConfigDirty(base, { ...base, headers: { A: '1' }, headers_list: [['A', '1', '', true]] }), true);
});

test('resolveDefaultSaveTarget: last used → first collection → null', () => {
  const cols = [{ id: 'c1' }, { id: 'c2' }];
  const folders = [{ id: 'f1', collection_id: 'c2' }];
  assert.equal(resolveDefaultSaveTarget([], { collectionId: 'c1', folderId: null }), null);
  assert.deepEqual(resolveDefaultSaveTarget(cols, null), { collectionId: 'c1', folderId: null });
  assert.deepEqual(resolveDefaultSaveTarget(cols, { collectionId: 'c2', folderId: 'f1' }, folders), {
    collectionId: 'c2',
    folderId: 'f1',
  });
  // Folder deleted / belongs elsewhere → keep collection, drop folder
  assert.deepEqual(resolveDefaultSaveTarget(cols, { collectionId: 'c2', folderId: 'gone' }, folders), {
    collectionId: 'c2',
    folderId: null,
  });
  // Collection deleted → first collection
  assert.deepEqual(resolveDefaultSaveTarget(cols, { collectionId: 'zz', folderId: 'f1' }, folders), {
    collectionId: 'c1',
    folderId: null,
  });
});

test('flattenFolderOptions: depth-first, sorted, with paths; orphans as roots; no cycles', () => {
  const opts = flattenFolderOptions([
    { id: 'b', name: 'Beta', parent_folder_id: null, sort_order: 1 },
    { id: 'a', name: 'Alpha', parent_folder_id: null, sort_order: 0 },
    { id: 'a2', name: 'Two', parent_folder_id: 'a', sort_order: 1 },
    { id: 'a1', name: 'One', parent_folder_id: 'a', sort_order: 0 },
    { id: 'a1x', name: 'Deep', parent_folder_id: 'a1', sort_order: 0 },
    { id: 'o', name: 'Orphan', parent_folder_id: 'missing', sort_order: 5 },
    { id: 'cy1', name: 'Cy1', parent_folder_id: 'cy2', sort_order: 0 },
    { id: 'cy2', name: 'Cy2', parent_folder_id: 'cy1', sort_order: 0 },
  ]);
  assert.deepEqual(
    opts.map((o) => [o.id, o.depth, o.path]),
    [
      ['a', 0, 'Alpha'],
      ['a1', 1, 'Alpha / One'],
      ['a1x', 2, 'Alpha / One / Deep'],
      ['a2', 1, 'Alpha / Two'],
      ['b', 0, 'Beta'],
      ['o', 0, 'Orphan'],
    ]
  );
});

test('validateSaveRequest: name, collection and folder checks', () => {
  const cols = [{ id: 'c1' }, { id: 'c2' }];
  const folders = [{ id: 'f1', collection_id: 'c1' }];
  assert.deepEqual(validateSaveRequest({ name: '  ', collectionId: 'c1', folderId: null }, cols, folders), {
    ok: false,
    error: 'Name is required',
  });
  assert.equal(validateSaveRequest({ name: 'x'.repeat(256), collectionId: 'c1', folderId: null }, cols, folders).ok, false);
  assert.deepEqual(validateSaveRequest({ name: 'A', collectionId: null, folderId: null }, cols, folders), {
    ok: false,
    error: 'Choose a collection',
  });
  assert.deepEqual(validateSaveRequest({ name: 'A', collectionId: 'gone', folderId: null }, cols, folders), {
    ok: false,
    error: 'Selected collection no longer exists',
  });
  assert.deepEqual(validateSaveRequest({ name: 'A', collectionId: 'c2', folderId: 'f1' }, cols, folders), {
    ok: false,
    error: 'Selected folder is not in this collection',
  });
  assert.deepEqual(validateSaveRequest({ name: ' Get Users ', collectionId: 'c1', folderId: 'f1' }, cols, folders), {
    ok: true,
    name: 'Get Users',
    collectionId: 'c1',
    folderId: 'f1',
  });
  assert.deepEqual(validateSaveRequest({ name: 'A', collectionId: 'c1', folderId: '' }, cols, folders), {
    ok: true,
    name: 'A',
    collectionId: 'c1',
    folderId: null,
  });
});

test('buildCreateEndpointPayload: http create body', () => {
  assert.deepEqual(buildCreateEndpointPayload('A', 'f1', { url: 'u' }), {
    name: 'A',
    protocol: 'http',
    folder_id: 'f1',
    config: { url: 'u' },
  });
});

test('replaceEndpointInTabs: saved untitled tab keeps position, becomes active persisted endpoint', () => {
  const u = createUntitledEndpoint([], { id: 'u1' });
  const other = ep('e1', 'Other');
  const state: TabState = {
    openEndpoints: [other, u, ep('e2', 'Last')],
    activeEndpointId: u.id,
    activeEndpoint: u,
    endpointDrafts: { [u.id]: { url: 'https://draft' }, e1: { url: 'keep' } },
    endpointResponses: { [u.id]: { http: { status_code: 200 } } },
  };
  const saved = ep('srv-1', 'Get Users', 'c9');
  const next = replaceEndpointInTabs(state, u.id, saved);
  assert.deepEqual(next.openEndpoints.map((e) => e.id), ['e1', 'srv-1', 'e2']);
  assert.equal(next.activeEndpointId, 'srv-1');
  assert.equal(next.activeEndpoint, saved);
  assert.deepEqual(next.endpointDrafts, { e1: { url: 'keep' } });
  assert.deepEqual(next.endpointResponses, { 'srv-1': { http: { status_code: 200 } } });
});

test('replaceEndpointInTabs: inactive tab replaced; missing old id opens the new endpoint', () => {
  const u = createUntitledEndpoint([], { id: 'u1' });
  const other = ep('e1', 'Other');
  const state: TabState = { openEndpoints: [u, other], activeEndpointId: 'e1', activeEndpoint: other };
  const saved = ep('srv-1', 'Saved');
  const next = replaceEndpointInTabs(state, u.id, saved);
  assert.deepEqual(next.openEndpoints.map((e) => e.id), ['srv-1', 'e1']);
  assert.equal(next.activeEndpointId, 'e1');

  const opened = replaceEndpointInTabs({ openEndpoints: [other], activeEndpointId: 'e1', activeEndpoint: other }, 'nope', saved);
  assert.deepEqual(opened.openEndpoints.map((e) => e.id), ['e1', 'srv-1']);
  assert.equal(opened.activeEndpointId, 'srv-1');
});

test('replaceEndpointInTabs: no duplicate tab when the saved endpoint was already open', () => {
  const u = createUntitledEndpoint([], { id: 'u1' });
  const saved = ep('srv-1', 'Saved');
  const state: TabState = { openEndpoints: [saved, u], activeEndpointId: u.id, activeEndpoint: u };
  const next = replaceEndpointInTabs(state, u.id, saved);
  assert.deepEqual(next.openEndpoints.map((e) => e.id), ['srv-1']);
  assert.equal(next.activeEndpointId, 'srv-1');
});

test('closing an untitled tab discards its draft (discard-on-close path)', () => {
  const u = createUntitledEndpoint([], { id: 'u1' });
  const state: TabState = {
    openEndpoints: [u],
    activeEndpointId: u.id,
    activeEndpoint: u,
    endpointDrafts: { [u.id]: { url: 'https://draft' } },
  };
  const next = closeEndpointInTabs(state, u.id);
  assert.deepEqual(next.openEndpoints, []);
  assert.deepEqual(next.endpointDrafts, {});
});
