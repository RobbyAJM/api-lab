import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import { planSwaggerSync, executeSwaggerSync, matchSwaggerEndpoints } from './swaggerSync.ts';
import type { ParsedHttpEndpoint, ParsedSwaggerSpec } from './swaggerParser.ts';
import { getHttpEndpointKey } from './endpointIdentity.ts';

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

test('path rename without operationId: moved endpoint is updated in place, not duplicated', () => {
  const old = existing('ep-old', 'f-auth', 'POST', '/api/v1/manager/auth/login', {}, {
    post_response_script: 'pm.env.set("token", res.token)',
  });
  const plan = planSwaggerSync(ROOT, folders, [old], spec(op('POST', '/manager/api/v1/auth/login', 'Auth')));

  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 1);
  const u = plan.endpointsToUpdate[0];
  assert.equal(u.endpoint.id, 'ep-old');
  assert.equal(u.matchedBy, 'similarity');
  assert.equal(u.newConfig.swagger_path, '/manager/api/v1/auth/login');
  assert.equal(u.newConfig.url, `${BASE}/manager/api/v1/auth/login`);
  assert.equal(u.newConfig.post_response_script, 'pm.env.set("token", res.token)');
  assert.equal(u.newName, '/manager/api/v1/auth/login');
});

test('operationId match: path change keeps the same endpoint and stores operation_id', () => {
  const old = existing('ep-login', 'f-auth', 'POST', '/v1/login', { name: 'managerLogin' }, {
    auth: { auth_type: 'bearer', token: '{{T}}' },
  });
  const plan = planSwaggerSync(ROOT, folders, [old], spec(op('POST', '/manager/api/v1/auth/sign-in', 'Auth', 'managerLogin')));

  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 1);
  const u = plan.endpointsToUpdate[0];
  assert.equal(u.matchedBy, 'operationId');
  assert.equal(u.newConfig.operation_id, 'managerLogin');
  assert.deepEqual(u.newConfig.auth, { auth_type: 'bearer', token: '{{T}}' });
  assert.equal(u.newName, undefined);
});

test('true duplicates: keeps the customized entry, removes the rest and merges their data', () => {
  const plain = existing('dup-plain', 'f-auth', 'POST', '/manager/api/v1/auth/login', {
    updated_at: '2026-05-01T00:00:00Z',
  }, { pre_request_script: 'setup()' });
  const custom = existing('dup-custom', 'f-auth', 'POST', '/manager/api/v1/auth/login', {}, {
    auth: { auth_type: 'basic', username: 'admin', password: 'x' },
  });
  const legacy = existing('dup-legacy', 'f-auth', 'POST', '/api/v1/manager/auth/login', {
    name: 'Legacy login',
  }, { swagger_path: '/manager/api/v1/auth/login/' });

  const plan = planSwaggerSync(ROOT, folders, [plain, custom, legacy], spec(op('POST', '/manager/api/v1/auth/login', 'Auth')));

  assert.equal(plan.endpointsToCreate.length, 0);
  const removed = plan.endpointsToDelete.map((d) => d.endpointId).sort();
  assert.deepEqual(removed, ['dup-legacy', 'dup-plain']);
  for (const d of plan.endpointsToDelete) {
    assert.equal(d.reason, 'duplicate');
    assert.equal(d.duplicateOfId, 'dup-custom');
  }
  const u = plan.endpointsToUpdate.find((x) => x.endpoint.id === 'dup-custom');
  assert.ok(u, 'kept endpoint receives merged data');
  assert.equal(u!.newConfig.pre_request_script, 'setup()');
  assert.deepEqual(u!.newConfig.auth, { auth_type: 'basic', username: 'admin', password: 'x' });
  assert.deepEqual(u!.mergedKeys, ['pre_request_script']);
  assert.equal(u!.mergedDuplicates?.length, 2);
});

test('duplicates without customizations: newest entry wins', () => {
  const older = existing('older', 'f-auth', 'GET', '/users', { updated_at: '2026-01-01T00:00:00Z' });
  const newer = existing('newer', 'f-auth', 'GET', '/users', { updated_at: '2026-04-01T00:00:00Z' });
  const plan = planSwaggerSync(ROOT, folders, [older, newer], spec(op('GET', '/users', 'Auth')));
  assert.deepEqual(plan.endpointsToDelete.map((d) => [d.endpointId, d.reason, d.duplicateOfId]), [
    ['older', 'duplicate', 'newer'],
  ]);
  assert.equal(plan.endpointsToUpdate.length, 0);
});

test('stale removal: operations gone from the spec are flagged stale', () => {
  const keep = existing('keep', 'f-auth', 'GET', '/me');
  const gone = existing('gone', 'f-auth', 'DELETE', '/sessions/{id}');
  const plan = planSwaggerSync(ROOT, folders, [keep, gone], spec(op('GET', '/me', 'Auth')));
  assert.deepEqual(plan.endpointsToDelete.map((d) => [d.endpointId, d.reason]), [['gone', 'stale']]);
  assert.equal(plan.endpointsToUpdate.length, 0);
  assert.equal(plan.endpointsToCreate.length, 0);
});

test('no-op sync: identical spec produces an empty plan', () => {
  const eps = [
    existing('a', 'f-auth', 'POST', '/manager/api/v1/auth/login'),
    existing('b', 'f-auth', 'GET', '/manager/api/v1/users/{id}'),
  ];
  const plan = planSwaggerSync(
    ROOT,
    folders,
    eps,
    spec(op('POST', '/manager/api/v1/auth/login', 'Auth'), op('GET', '/manager/api/v1/users/{id}', 'Auth'))
  );
  assert.deepEqual(
    [plan.servicesToCreate, plan.servicesToDelete, plan.endpointsToCreate, plan.endpointsToDelete, plan.endpointsToUpdate],
    [[], [], [], [], []]
  );
});

test('tag change: endpoint moves to the new service folder instead of delete + create', () => {
  const ep = existing('ep', 'f-auth', 'GET', '/manager/api/v1/profile', {}, { post_response_script: 'x' });
  const plan = planSwaggerSync(ROOT, folders, [ep], spec(op('GET', '/manager/api/v1/profile', 'Profile')));

  // Auth service disappears; its matched endpoint must survive the folder deletion
  assert.deepEqual(plan.servicesToDelete.map((s) => s.serviceName), ['Auth']);
  assert.deepEqual(plan.servicesToCreate.map((s) => [s.name, s.endpoints.length]), [['Profile', 0]]);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].targetServiceName, 'Profile');
  assert.deepEqual(plan.endpointsToUpdate[0].diffSummary?.folderChange, { old: 'Auth', new: 'Profile' });
});

test('endpoints in user subfolders are matched, never recreated', () => {
  const sub = folder('f-sub', 'Favourites', 'f-auth');
  const ep = existing('ep', 'f-sub', 'GET', '/me');
  const plan = planSwaggerSync(ROOT, [...folders, sub], [ep], spec(op('GET', '/me', 'Auth')));
  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 0);
});

test('similarity match is skipped when ambiguous', () => {
  const a = existing('a', 'f-auth', 'POST', '/a/b/c/login');
  const plan = planSwaggerSync(
    ROOT,
    folders,
    [a],
    spec(op('POST', '/b/a/c/login', 'Auth'), op('POST', '/c/b/a/login', 'Auth'))
  );
  // Two equally similar candidates for one stale endpoint -> no guess
  assert.equal(plan.endpointsToUpdate.length, 0);
  assert.equal(plan.endpointsToCreate.length, 2);
  assert.deepEqual(plan.endpointsToDelete.map((d) => d.reason), ['stale']);
});

test('after applying a plan no two endpoints share method + normalized path', async () => {
  const eps = [
    existing('x1', 'f-auth', 'POST', '/api/v1/manager/auth/login'),
    existing('x2', 'f-auth', 'POST', '/manager/api/v1/auth/login'),
    existing('x3', 'f-auth', 'POST', '/manager/api/v1/auth/login/'),
  ];
  const fresh = spec(op('POST', '/manager/api/v1/auth/login', 'Auth'), op('POST', '/manager/api/v1/auth/logout', 'Auth'));
  const plan = planSwaggerSync(ROOT, folders, eps, fresh);

  // Simulate the resulting state
  const deleted = new Set(plan.endpointsToDelete.map((d) => d.endpointId));
  const state: Endpoint[] = eps
    .filter((e) => !deleted.has(e.id))
    .map((e) => {
      const u = plan.endpointsToUpdate.find((x) => x.endpoint.id === e.id);
      return u ? { ...e, config: u.newConfig } : e;
    });
  for (const c of plan.endpointsToCreate) {
    state.push(existing(`new-${c.endpoint.path}`, c.folderId, c.endpoint.method, c.endpoint.routePath || c.endpoint.path));
  }
  const keys = state.map(getHttpEndpointKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(keys.sort(), ['POST /manager/api/v1/auth/login', 'POST /manager/api/v1/auth/logout']);
});

test('matchSwaggerEndpoints: one-to-one, each existing endpoint used at most once', () => {
  const a = existing('a', 'f-auth', 'GET', '/users/me', { name: 'getUser' });
  const res = matchSwaggerEndpoints([a], [op('GET', '/users/{id}', 'Auth', 'getUser'), op('GET', '/users/me', 'Auth')]);
  assert.equal(res.matches.length, 1);
  assert.equal(res.unmatchedFresh.length, 1);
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
