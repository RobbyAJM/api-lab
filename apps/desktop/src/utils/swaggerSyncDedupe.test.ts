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

// Combined specs (several services merged into one document) reuse short
// operationIds such as `List` and `Get`. Endpoints generated from them are named
// after the operationId, so names collide too. Re-syncing an unchanged spec must
// report nothing, whatever the endpoint order, ids or timestamps.
function sharedOpIdFixture() {
  const ops = [
    op('GET', '/client/api/v1/bank-accounts', 'ClientBankAccountAPI', 'List'),
    op('GET', '/client/api/v1/deal/list', 'ClientDealAPI', 'List'),
    op('GET', '/client/api/v1/minting-requests', 'ClientMintingAPI', 'List'),
    op('GET', '/client/api/v1/wallet', 'ClientWalletAPI', 'Get'),
    op('GET', '/client/api/v1/kyc/me', 'ClientKycAPI', 'Get'),
    op('POST', '/client/api/v1/deposits', 'ClientDepositAPI', 'Submit'),
    op('POST', '/client/api/v1/withdrawals', 'ClientWithdrawalAPI', 'Submit'),
  ];
  const tags = [...new Set(ops.map((o) => o.serviceTag))];
  const fs = [folder(ROOT, 'Client API', null), ...tags.map((t) => folder(`f-${t}`, t))];
  return { ops, fs };
}

function generated(ops: ParsedHttpEndpoint[], opts: { storeOperationId: boolean; ids: string[]; created: string[] }): Endpoint[] {
  return ops.map((o, i) =>
    existing(
      opts.ids[i],
      `f-${o.serviceTag}`,
      o.method,
      o.path,
      { name: o.name, created_at: opts.created[i], updated_at: opts.created[i] },
      opts.storeOperationId ? { operation_id: o.operationId } : {}
    )
  );
}

test('shared operationIds across services: unchanged spec yields an empty plan in every order', () => {
  const { ops, fs } = sharedOpIdFixture();
  const idOrders = [
    ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
    ['g', 'f', 'e', 'd', 'c', 'b', 'a'],
    ['c', 'a', 'b', 'e', 'd', 'g', 'f'],
  ];
  const sameTime = ops.map(() => '2026-01-01T00:00:00Z');
  const reversedTime = ops.map((_, i) => `2026-01-01T00:00:${String(59 - i).padStart(2, '0')}Z`);
  for (const storeOperationId of [true, false]) {
    for (const ids of idOrders) {
      for (const created of [sameTime, reversedTime]) {
        const eps = generated(ops, { storeOperationId, ids, created });
        for (const list of [eps, [...eps].reverse()]) {
          const plan = planSwaggerSync(ROOT, fs, list, spec(...ops));
          const label = `storeOpId=${storeOperationId} ids=${ids.join('')}`;
          assert.equal(plan.endpointsToUpdate.length, 0, `${label}: updates`);
          assert.equal(plan.endpointsToDelete.length, 0, `${label}: deletes`);
          assert.equal(plan.endpointsToCreate.length, 0, `${label}: creates`);
          assert.equal(plan.servicesToCreate.length, 0, `${label}: new services`);
          assert.equal(plan.servicesToDelete.length, 0, `${label}: removed services`);
        }
      }
    }
  }
});

test('shared operationIds: each endpoint is matched to its own route', () => {
  const { ops } = sharedOpIdFixture();
  const eps = generated(ops, {
    storeOperationId: false,
    ids: ['g', 'f', 'e', 'd', 'c', 'b', 'a'],
    created: ops.map(() => '2026-01-01T00:00:00Z'),
  });
  const result = matchSwaggerEndpoints(eps, ops);
  assert.equal(result.matches.length, ops.length);
  for (const m of result.matches) {
    assert.equal(getHttpEndpointKey(m.existing), `${m.fresh.method} ${m.fresh.path}`);
    assert.equal(m.matchedBy, 'path');
    assert.equal(m.duplicates.length, 0);
  }
});

test('shared operationIds: a removed operation is stale and a new one is created, nothing re-paired', () => {
  const { ops, fs } = sharedOpIdFixture();
  const eps = generated(ops, { storeOperationId: true, ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], created: ops.map(() => '') });
  // Keep the Minting service alive with another op so only the endpoint goes stale.
  const fresh = ops.filter((o) => o.path !== '/client/api/v1/minting-requests');
  fresh.push(op('GET', '/client/api/v1/minting-requests/{id}', 'ClientMintingAPI', 'Get'));
  fresh.push(op('GET', '/client/api/v1/payouts', 'ClientBankAccountAPI', 'List'));
  const plan = planSwaggerSync(ROOT, fs, eps, spec(...fresh));

  assert.equal(plan.endpointsToUpdate.length, 0);
  assert.equal(plan.servicesToDelete.length, 0);
  assert.deepEqual(
    plan.endpointsToDelete.map((d) => [d.endpointId, d.reason]),
    [['c', 'stale']]
  );
  assert.deepEqual(
    plan.endpointsToCreate.map((c) => c.endpoint.path).sort(),
    ['/client/api/v1/minting-requests/{id}', '/client/api/v1/payouts']
  );
});

test('shared operationIds: removing every op of a service drops the folder, not single endpoints', () => {
  const { ops, fs } = sharedOpIdFixture();
  const eps = generated(ops, { storeOperationId: true, ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], created: ops.map(() => '') });
  const fresh = ops.filter((o) => o.path !== '/client/api/v1/minting-requests');
  const plan = planSwaggerSync(ROOT, fs, eps, spec(...fresh));

  assert.equal(plan.endpointsToUpdate.length, 0);
  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.deepEqual(
    plan.servicesToDelete.map((s) => [s.serviceName, s.reason]),
    [['ClientMintingAPI', 'stale']]
  );
});

test('shared operationIds: a brand-new op reusing a shared operationId is created', () => {
  const { ops, fs } = sharedOpIdFixture();
  const eps = generated(ops, { storeOperationId: true, ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], created: ops.map(() => '') });
  const fresh = [...ops, op('GET', '/client/api/v1/payouts', 'ClientBankAccountAPI', 'List')];
  const plan = planSwaggerSync(ROOT, fs, eps, spec(...fresh));
  assert.equal(plan.endpointsToUpdate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.deepEqual(plan.endpointsToCreate.map((c) => c.endpoint.path), ['/client/api/v1/payouts']);
});

test('shared operationIds: duplicates are still detected per route', () => {
  const { ops, fs } = sharedOpIdFixture();
  const eps = generated(ops, { storeOperationId: false, ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], created: ops.map(() => '') });
  const copyOfDeal = { ...eps[1], id: 'b-copy', config: { ...eps[1].config, pre_request_script: 'x()' } };
  const copyOfWallet = { ...eps[3], id: 'd-copy', folder_id: 'f-ClientKycAPI' };
  const plan = planSwaggerSync(ROOT, fs, [...eps, copyOfDeal, copyOfWallet], spec(...ops));

  const dupes = plan.endpointsToDelete.map((d) => [d.endpointId, d.reason, d.duplicateOfId]).sort();
  assert.deepEqual(dupes, [
    ['b', 'duplicate', 'b-copy'],
    ['d-copy', 'duplicate', 'd'],
  ]);
  assert.equal(plan.endpointsToCreate.length, 0);
  // Only the endpoints that absorbed a duplicate are touched.
  assert.ok(plan.endpointsToUpdate.every((u) => (u.mergedDuplicates?.length ?? 0) > 0));
});

test('unique operationId still follows a path rename', () => {
  const { ops, fs } = sharedOpIdFixture();
  const withUnique = [...ops, op('GET', '/api/v1/health-check', 'ClientDealAPI', 'HealthCheck')];
  const eps = generated(withUnique, {
    storeOperationId: true,
    ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    created: withUnique.map(() => ''),
  });
  const fresh = [...ops, op('GET', '/api/v2/healthz', 'ClientDealAPI', 'HealthCheck')];
  const plan = planSwaggerSync(ROOT, fs, eps, spec(...fresh));

  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].endpoint.id, 'h');
  assert.equal(plan.endpointsToUpdate[0].matchedBy, 'operationId');
  assert.equal(plan.endpointsToUpdate[0].newConfig.swagger_path, '/api/v2/healthz');
});

// basePath `/api` with routes `/api/users` and `/users`: their stored routes are
// `/api/api/users` and `/api/users`, so the second one's canonical route equals the
// first one's raw-path alias. Aliases must not fold them into one match.
test('basePath alias overlap: unchanged spec keeps both endpoints, no duplicate', () => {
  const opA = { ...op('GET', '/api/users', 'Users', 'listApiUsers'), routePath: '/api/api/users', fullUrl: `${BASE}/api/api/users` };
  const opB = { ...op('GET', '/users', 'Users', 'listUsers'), routePath: '/api/users', fullUrl: `${BASE}/api/users` };
  const fs = [folder(ROOT, 'R', null), folder('f-users', 'Users')];
  for (const storeOperationId of [true, false]) {
    for (const order of [[opA, opB], [opB, opA]]) {
      const eps = [
        existing('a', 'f-users', 'GET', '/api/api/users', { name: opA.name }, storeOperationId ? { operation_id: opA.operationId } : {}),
        existing('b', 'f-users', 'GET', '/api/users', { name: opB.name }, storeOperationId ? { operation_id: opB.operationId } : {}),
      ];
      const plan = planSwaggerSync(ROOT, fs, eps, spec(...order));
      const label = `storeOpId=${storeOperationId} order=${order.map((o) => o.path).join(',')}`;
      assert.equal(plan.endpointsToDelete.length, 0, `${label}: deletes`);
      assert.equal(plan.endpointsToCreate.length, 0, `${label}: creates`);
      assert.equal(plan.endpointsToUpdate.length, 0, `${label}: updates`);
    }
  }
});

test('basePath alias overlap: matching pairs each endpoint with its own canonical route', () => {
  const opA = { ...op('GET', '/api/users', 'Users'), routePath: '/api/api/users', fullUrl: `${BASE}/api/api/users` };
  const opB = { ...op('GET', '/users', 'Users'), routePath: '/api/users', fullUrl: `${BASE}/api/users` };
  const eps = [existing('a', 'f', 'GET', '/api/api/users'), existing('b', 'f', 'GET', '/api/users')];
  const result = matchSwaggerEndpoints(eps, [opA, opB]);
  assert.deepEqual(
    result.matches.map((m) => [m.fresh.path, m.existing.id, m.matchedBy, m.duplicates.length]),
    [
      ['/api/users', 'a', 'path', 0],
      ['/users', 'b', 'path', 0],
    ]
  );
});

test('path alias still matches a legacy endpoint stored without the base path', () => {
  // Older endpoints stored the raw spec path; the alias tier still pairs them.
  const fresh = { ...op('GET', '/users', 'Users', 'listUsers'), routePath: '/api/users', fullUrl: `${BASE}/api/users` };
  const legacy = existing('old', 'f-users', 'GET', '/users', { name: 'Users list' }, { url: `${BASE}/api/users` });
  const fs = [folder(ROOT, 'R', null), folder('f-users', 'Users')];
  const plan = planSwaggerSync(ROOT, fs, [legacy], spec(fresh));
  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToDelete.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].endpoint.id, 'old');
  assert.equal(plan.endpointsToUpdate[0].newConfig.swagger_path, '/api/users');
});

// Generated with Base URL `{{BASE_URL}}/api` the parser stores raw routes
// (`/api/users`, `/users`); synced with `{{BASE_URL}}` the fresh routes gain the
// basePath (`/api/api/users`, `/api/users`) while the effective URLs stay put. Stored
// A's route then equals fresh B's: it must not swap the two endpoints.
test('Base URL change moving the basePath: endpoints keep their own operations', () => {
  const fs = [folder(ROOT, 'R', null), folder('f-users', 'Users')];
  const freshA = { ...op('GET', '/api/users', 'Users', 'A'), routePath: '/api/api/users', fullUrl: '{{BASE_URL}}/api/api/users' };
  const freshB = { ...op('GET', '/users', 'Users', 'B'), routePath: '/api/users', fullUrl: '{{BASE_URL}}/api/users' };
  for (const storeOperationId of [true, false]) {
    const storedA = existing('a', 'f-users', 'GET', '/api/users', { name: 'A' }, {
      url: '{{BASE_URL}}/api/api/users', pre_request_script: 'a()', ...(storeOperationId ? { operation_id: 'A' } : {}),
    });
    const storedB = existing('b', 'f-users', 'GET', '/users', { name: 'B' }, {
      url: '{{BASE_URL}}/api/users', pre_request_script: 'b()', ...(storeOperationId ? { operation_id: 'B' } : {}),
    });
    for (const order of [[freshA, freshB], [freshB, freshA]]) {
      const result = matchSwaggerEndpoints([storedA, storedB], order);
      const pairs = Object.fromEntries(result.matches.map((m) => [m.fresh.operationId, m.existing.id]));
      assert.deepEqual(pairs, { A: 'a', B: 'b' }, `storeOpId=${storeOperationId}`);
      const plan = planSwaggerSync(ROOT, fs, [storedA, storedB], spec(...order));
      assert.equal(plan.endpointsToDelete.length, 0);
      assert.equal(plan.endpointsToCreate.length, 0);
      assert.ok(plan.endpointsToUpdate.every((u) => !u.newName), `storeOpId=${storeOperationId}: no renames`);
    }
  }
});

test('legacy raw-path copy of a matched operation is merged as a duplicate, not deleted as stale', () => {
  const fs = [folder(ROOT, 'R', null), folder('f-users', 'Users')];
  const fresh = { ...op('GET', '/users', 'Users', 'B'), routePath: '/api/users', fullUrl: 'https://h/api/users' };
  const canonical = existing('canon', 'f-users', 'GET', '/api/users', { name: 'B' }, { url: 'https://h/api/users', operation_id: 'B' });
  const legacyCopy = existing('legacy', 'f-users', 'GET', '/users', { name: 'B' }, {
    url: 'https://h/api/users', operation_id: 'B', post_response_script: 'keep-me()',
  });
  const plan = planSwaggerSync(ROOT, fs, [canonical, legacyCopy], spec(fresh));

  assert.deepEqual(plan.endpointsToDelete.map((d) => [d.endpointId, d.reason]), [['legacy', 'duplicate']]);
  assert.equal(plan.endpointsToCreate.length, 0);
  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].endpoint.id, 'canon');
  assert.equal(plan.endpointsToUpdate[0].newConfig.post_response_script, 'keep-me()');
  assert.deepEqual(plan.endpointsToUpdate[0].mergedKeys, ['post_response_script']);
});

test('leftover alias with a contradicting operation_id is not folded into the match', () => {
  const fs = [folder(ROOT, 'R', null), folder('f-users', 'Users')];
  const fresh = { ...op('GET', '/users', 'Users', 'B'), routePath: '/api/users', fullUrl: 'https://h/api/users' };
  const canonical = existing('canon', 'f-users', 'GET', '/api/users', { name: 'B' }, { url: 'https://h/api/users', operation_id: 'B' });
  const other = existing('other', 'f-users', 'GET', '/users', { name: 'gone' }, { url: 'https://h/old', operation_id: 'removedOp' });
  const plan = planSwaggerSync(ROOT, fs, [canonical, other], spec(fresh));
  assert.deepEqual(plan.endpointsToDelete.map((d) => [d.endpointId, d.reason]), [['other', 'stale']]);
});

test('route alias beats a display name that points at another operation', () => {
  const fs = [folder(ROOT, 'R', null), folder('f-users', 'Users')];
  const users = { ...op('GET', '/users', 'Users', 'listUsers'), routePath: '/api/users', fullUrl: 'https://h/api/users' };
  const teams = { ...op('GET', '/teams', 'Users', 'listTeams'), routePath: '/api/teams', fullUrl: 'https://h/api/teams' };
  // Raw stored route, obsolete operation_id, and a name equal to the other operation.
  const legacy = existing('u', 'f-users', 'GET', '/users', { name: 'listTeams' }, {
    url: 'https://h/api/users', operation_id: 'oldUsersId', pre_request_script: 'users()',
  });
  const plan = planSwaggerSync(ROOT, fs, [legacy], spec(users, teams));

  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].newConfig.swagger_path, '/api/users');
  assert.equal(plan.endpointsToUpdate[0].matchedBy, 'path');
  assert.deepEqual(plan.endpointsToCreate.map((c) => c.endpoint.path), ['/teams']);
  assert.equal(plan.endpointsToDelete.length, 0);
});
