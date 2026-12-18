import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import {
  planSwaggerSync,
  executeSwaggerSync,
  matchSwaggerEndpoints,
  reconcileHttpPayload,
  swaggerKeptFoldersWarning,
} from './swaggerSync.ts';
import type { ParsedHttpEndpoint, ParsedSwaggerSpec } from './swaggerParser.ts';

const ROOT = 'root';
const BASE = '{{BASE_URL}}';

function folder(id: string, name: string, parent: string | null = ROOT): CollectionFolder {
  return { id, collection_id: 'c', parent_folder_id: parent, name, sort_order: 0, created_at: '', updated_at: '' };
}

function existing(
  id: string,
  folderId: string,
  method: string,
  path: string,
  extra: Partial<Endpoint> = {},
  cfg: Record<string, any> = {}
): Endpoint {
  return {
    id,
    collection_id: 'c',
    folder_id: folderId,
    name: extra.name ?? path,
    protocol: 'http',
    config: { method, url: `${BASE}${path}`, swagger_path: path, body: '', headers: {}, query_params: [], ...cfg },
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

function op(method: string, path: string, tag: string, operationId?: string): ParsedHttpEndpoint {
  return {
    name: operationId || path,
    method,
    path,
    routePath: path,
    fullUrl: `${BASE}${path}`,
    serviceTag: tag,
    operationId,
    queryParams: [],
    headers: {},
    bodyType: 'none',
    body: '',
  };
}

function spec(...ops: ParsedHttpEndpoint[]): ParsedSwaggerSpec {
  const byTag = new Map<string, ParsedHttpEndpoint[]>();
  for (const o of ops) byTag.set(o.serviceTag, [...(byTag.get(o.serviceTag) || []), o]);
  return {
    title: 't',
    version: '1',
    baseUrl: BASE,
    services: [...byTag.entries()].map(([name, endpoints]) => ({ name, endpoints })),
    totalEndpoints: ops.length,
  };
}

const folders = [folder(ROOT, 'Manager API', null), folder('f-auth', 'Auth')];

// The planning itself is tested in Rust (packages/app-logic/src/sync/tests.rs); these
// cover the wrapper: indices from Rust come back as the caller's own objects.

test('matchSwaggerEndpoints: returns the caller\'s endpoint and operation objects', () => {
  const a = existing('a', 'f-auth', 'GET', '/users/me');
  const b = existing('b', 'f-auth', 'GET', '/users/me', { updated_at: '2026-02-01T00:00:00Z' });
  const stale = existing('s', 'f-auth', 'DELETE', '/gone');
  const me = op('GET', '/users/me', 'Auth');
  const fresh = op('POST', '/users', 'Auth');
  const res = matchSwaggerEndpoints([a, b, stale], [me, fresh]);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].existing, b);
  assert.equal(res.matches[0].fresh, me);
  assert.equal(res.matches[0].matchedBy, 'path');
  assert.deepEqual(res.matches[0].duplicates, [a]);
  assert.equal(res.matches[0].duplicates[0], a);
  assert.equal(res.unmatchedExisting[0], stale);
  assert.equal(res.unmatchedFresh[0], fresh);
});

test('planSwaggerSync: plan items reference the caller\'s objects', () => {
  const kept = existing('kept', 'f-auth', 'GET', '/me', { name: 'Old name' });
  const newOp = { ...op('POST', '/sessions', 'Auth'), headers: { 'X-A': '1' }, bodyType: 'json', body: '{"a":1}' };
  const otherOp = op('GET', '/teams', 'Teams');
  const plan = planSwaggerSync(ROOT, folders, [kept], spec(op('GET', '/me', 'Auth'), newOp, otherOp));

  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].endpoint, kept);
  assert.equal(plan.endpointsToUpdate[0].oldEndpoint, kept);
  assert.equal(plan.endpointsToUpdate[0].newName, '/me');
  assert.deepEqual(plan.endpointsToUpdate[0].diffSummary?.nameChange, { old: 'Old name', new: '/me' });
  assert.equal(plan.endpointsToCreate.length, 1);
  assert.equal(plan.endpointsToCreate[0].endpoint, newOp);
  assert.deepEqual(plan.endpointsToCreate[0].payload, { a: 1 });
  assert.equal(plan.endpointsToCreate[0].headers, newOp.headers);
  assert.deepEqual(plan.servicesToCreate.map((s) => s.name), ['Teams']);
  assert.equal(plan.servicesToCreate[0].endpoints[0], otherOp);
});

test('reconcileHttpPayload and swaggerKeptFoldersWarning cross the bridge', () => {
  assert.deepEqual(reconcileHttpPayload({ a: 'mine', old: 1 }, { a: '', b: true }), {
    updatedPayload: { a: 'mine', b: true },
    changed: true,
  });
  assert.equal(swaggerKeptFoldersWarning([], folders), null);
  assert.match(swaggerKeptFoldersWarning(['f-auth', 'x'], folders) ?? '', /^Kept 2 folders \(Auth, x\)/);
});

test('executeSwaggerSync: creates and moves before deleting, sends folder_id for moves', async () => {
  const calls: string[] = [];
  const patches: any[] = [];
  const api = {
    post: async (path: string, body: any) => {
      calls.push(`POST ${path}`);
      return path.endsWith('/folders') ? { id: 'new-folder' } : { id: 'x', ...body };
    },
    patch: async (path: string, body: any) => {
      calls.push(`PATCH ${path}`);
      patches.push(body);
      return { id: path.split('/').pop(), ...body };
    },
    delete: async (path: string) => {
      calls.push(`DELETE ${path}`);
    },
  };
  const ep = existing('ep', 'f-auth', 'GET', '/manager/api/v1/profile');
  const plan = planSwaggerSync(ROOT, folders, [ep], spec(op('GET', '/manager/api/v1/profile', 'Profile')));
  await executeSwaggerSync('c', ROOT, plan, api);

  assert.deepEqual(calls, ['POST /collections/c/folders', 'PATCH /endpoints/ep', 'DELETE /folders/f-auth']);
  assert.equal(patches[0].folder_id, 'new-folder');
});
