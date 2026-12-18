import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReadTools, filterLogLines, folderChain, matchesQuery, summarizeEndpoint, type ReadToolDeps } from './mcpReadTools.ts';
import { dispatchMcpCall } from './mcpTools.ts';
import { MASKED, REDACTED } from './mcpRedact.ts';

const now = '2026-12-10T00:00:00Z';
const collection = {
  id: 'c1',
  workspace_id: 'w1',
  name: 'Payments',
  sort_order: 0,
  created_at: now,
  updated_at: now,
  settings: {
    auth: { auth_type: 'bearer', token: 'sk_live_abcdefghijk' },
    headers: [{ key: 'X-Trace', value: '1' }],
    scripts: { pre_request: { code: 'pm.environment.set("a", 1)', priority: 0 } },
  },
};
const folders = [
  { id: 'f1', collection_id: 'c1', parent_folder_id: null, name: 'Orders', sort_order: 0, created_at: now, updated_at: now, settings: { auth: { auth_type: 'basic', username: 'u', password: 'p@ss' }, scripts: { pre_request: { code: 'sign()', priority: 5 } } } },
  { id: 'f2', collection_id: 'c1', parent_folder_id: 'f1', name: 'Refunds', sort_order: 0, created_at: now, updated_at: now, settings: {} },
];
const ep = (id: string, name: string, folder_id: string | null, config: Record<string, unknown>, protocol = 'http') => ({
  id, name, folder_id, collection_id: 'c1', protocol, config, sort_order: 0, version: 3, created_at: now, updated_at: now,
});
const endpoints = [
  ep('e1', 'Health', null, { method: 'get', url: '{{BASE}}/health' }),
  ep('e2', 'Create order', 'f1', {
    method: 'POST',
    url: '{{BASE}}/orders?api_key=abc123',
    headers: [['Authorization', 'Bearer abcdefghijklmn', '', true]],
    auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
    post_response_script: 'pm.test("ok", () => pm.response.to.have.status(201));',
  }),
  ep('e3', 'Refund', 'f2', { method: 'POST', url: '{{BASE}}/refunds' }),
  ep('e4', 'Quote', null, { service: 'pricing.Quotes', method: 'Get', server_address: 'localhost:50051' }, 'grpc'),
];

function makeDeps(overrides: Partial<ReadToolDeps> = {}): ReadToolDeps & { calls: string[]; state: { ws: string | null; env: string | null } } {
  const calls: string[] = [];
  const state = { ws: 'w1' as string | null, env: 'env1' as string | null };
  const routes: Record<string, unknown> = {
    '/workspaces/overview': [
      { id: 'w1', name: 'Main', role: 'admin', member_count: 3, collection_count: 1, endpoint_count: 4, workflow_count: 0, environment_count: 2, last_activity_at: now, created_at: now, joined_at: now, members: [] },
      { id: 'w2', name: 'Side', role: 'developer', member_count: 1, collection_count: 0, endpoint_count: 0, workflow_count: 0, environment_count: 0, last_activity_at: now, created_at: now, joined_at: now, members: [] },
    ],
    '/workspaces/w1/collections': [collection],
    '/collections/c1': collection,
    '/collections/c1/folders': folders,
    '/collections/c1/endpoints': endpoints,
    '/endpoints/e2': endpoints[1],
    '/workspaces/w1/endpoints': endpoints.map((e) => ({
      ...e,
      collection_name: 'Payments',
      folder_path: e.folder_id === 'f1' ? ['Orders'] : e.folder_id === 'f2' ? ['Orders', 'Refunds'] : [],
    })),
    '/workspaces/w1/environments': [
      { id: 'env1', workspace_id: 'w1', name: 'Dev', is_default: true, created_at: now, updated_at: now },
      { id: 'env2', workspace_id: 'w1', name: 'Prod', is_default: false, created_at: now, updated_at: now },
    ],
    '/environments/env1/variables': [
      { id: 'v1', environment_id: 'env1', key: 'BASE', value: 'http://localhost:8080', is_sensitive: false, local_value: null, created_at: now, updated_at: now },
      { id: 'v2', environment_id: 'env1', key: 'CLIENT_TOKEN', value: 'tok-shared', is_sensitive: false, local_value: 'tok-mine', created_at: now, updated_at: now },
      { id: 'v3', environment_id: 'env1', key: 'REGION', value: 'eu', is_sensitive: true, local_value: null, created_at: now, updated_at: now },
      { id: 'v4', environment_id: 'env1', key: 'USER', value: 'ada', is_sensitive: false, local_value: 'bob', created_at: now, updated_at: now },
    ],
  };
  return {
    calls,
    state,
    get: async <T,>(path: string) => {
      calls.push(path);
      if (!(path in routes)) throw new Error(`HTTP 404 ${path}`);
      return routes[path] as T;
    },
    isSignedIn: () => true,
    getWorkspaces: () => [
      { id: 'w1', name: 'Main', role: 'admin' },
      { id: 'w2', name: 'Side', role: 'developer' },
    ],
    getActiveWorkspaceId: () => state.ws,
    getActiveEnvironmentId: () => state.env,
    setActiveWorkspace: (id) => {
      state.ws = id;
    },
    setActiveEnvironment: (id) => {
      state.env = id;
    },
    readLogTail: async () => [
      '2026-12-10T00:00:01Z  INFO api: started',
      '2026-12-10T00:00:02Z  WARN api: slow request',
      '2026-12-10T00:00:03Z ERROR api: request failed target=orders',
    ],
    ...overrides,
  };
}

async function call(deps: ReadToolDeps, tool: string, args: Record<string, unknown> = {}) {
  const outcome = await dispatchMcpCall(createReadTools(deps), { tool, arguments: args });
  return outcome;
}

async function ok(deps: ReadToolDeps, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const outcome = await call(deps, tool, args);
  assert.equal(outcome.status, 'ok', outcome.status === 'error' ? outcome.message : '');
  return (outcome as { value: unknown }).value;
}

test('summarizeEndpoint per protocol', () => {
  assert.deepEqual(summarizeEndpoint(endpoints[0] as any), {
    id: 'e1', name: 'Health', protocol: 'http', method: 'GET', target: '{{BASE}}/health', collection_id: 'c1', folder_id: null,
  });
  assert.equal(summarizeEndpoint(endpoints[3] as any).method, 'pricing.Quotes/Get');
  assert.equal(summarizeEndpoint(endpoints[3] as any).target, 'localhost:50051');
  assert.equal(summarizeEndpoint(ep('x', 'Fix', null, { host: 'fix.example', port: 9876 }, 'fix') as any).target, 'fix.example:9876');
  assert.equal(summarizeEndpoint(endpoints[1] as any).target, `{{BASE}}/orders?api_key=${REDACTED}`);
});

test('list_workspaces marks the active one', async () => {
  const out = await ok(makeDeps(), 'list_workspaces');
  assert.deepEqual(out.workspaces.map((w: any) => [w.id, w.active]), [['w1', true], ['w2', false]]);
  assert.equal(out.workspaces[0].endpoint_count, 4);
});

test('tools refuse when signed out or without workspace', async () => {
  const signedOut = await call(makeDeps({ isSignedIn: () => false }), 'list_collections');
  assert.equal(signedOut.status, 'error');
  assert.match((signedOut as any).message, /Not signed in/);
  const deps = makeDeps();
  deps.state.ws = null;
  const noWs = await call(deps, 'list_collections');
  assert.match((noWs as any).message, /No active workspace/);
});

test('set_active_workspace validates and switches', async () => {
  const deps = makeDeps();
  const out = await ok(deps, 'set_active_workspace', { workspace_id: 'w2' });
  assert.deepEqual(out, { active_workspace: { id: 'w2', name: 'Side', role: 'developer' } });
  assert.equal(deps.state.ws, 'w2');
  const bad = await call(deps, 'set_active_workspace', { workspace_id: 'nope' });
  assert.match((bad as any).message, /Unknown workspace/);
  assert.equal(deps.state.ws, 'w2');
});

test('list_collections uses the active workspace and hides secrets', async () => {
  const deps = makeDeps();
  const out = await ok(deps, 'list_collections');
  assert.deepEqual(deps.calls, ['/workspaces/w1/collections']);
  assert.deepEqual(out.collections[0], {
    id: 'c1', name: 'Payments', type: null, description: null, auth_type: 'bearer', updated_at: now,
  });
  assert.ok(!JSON.stringify(out).includes('sk_live'));
});

test('get_collection_tree nests folders and summarizes endpoints', async () => {
  const out = await ok(makeDeps(), 'get_collection_tree', { collection_id: 'c1' });
  assert.equal(out.endpoint_count, 4);
  assert.deepEqual(out.endpoints.map((e: any) => e.name), ['Health', 'Quote']);
  assert.equal(out.folders[0].name, 'Orders');
  assert.equal(out.folders[0].endpoints[0].method, 'POST');
  assert.equal(out.folders[0].folders[0].name, 'Refunds');
  assert.equal(out.folders[0].folders[0].endpoints[0].name, 'Refund');
  const shallow = await ok(makeDeps(), 'get_collection_tree', { collection_id: 'c1', depth: 1 });
  assert.deepEqual(shallow.folders[0].folders, []);
});

test('search_endpoints matches every word, filters and ranks', async () => {
  const deps = makeDeps();
  const out = await ok(deps, 'search_endpoints', { query: 'orders refund' });
  assert.deepEqual(out.endpoints.map((e: any) => e.id), ['e3']);
  assert.deepEqual(out.endpoints[0].folder_path, ['Orders', 'Refunds']);
  const post = await ok(deps, 'search_endpoints', { method: 'post' });
  assert.deepEqual(post.endpoints.map((e: any) => e.id), ['e2', 'e3']);
  const grpc = await ok(deps, 'search_endpoints', { protocol: 'grpc' });
  assert.deepEqual(grpc.endpoints.map((e: any) => e.id), ['e4']);
  const ranked = await ok(deps, 'search_endpoints', { query: 'refund' });
  assert.equal(ranked.endpoints[0].id, 'e3');
  const limited = await ok(deps, 'search_endpoints', { limit: 2 });
  assert.equal(limited.endpoints.length, 2);
  assert.equal(limited.truncated, true);
  assert.equal(limited.total, 4);
});

test('get_endpoint redacts secrets but keeps templates and scripts', async () => {
  const out = await ok(makeDeps(), 'get_endpoint', { endpoint_id: 'e2' });
  assert.equal(out.method, 'POST');
  assert.equal(out.version, 3);
  assert.deepEqual(out.config.headers[0], ['Authorization', REDACTED, '', true]);
  assert.deepEqual(out.config.auth, { auth_type: 'bearer', token: '{{TOKEN}}' });
  assert.equal(out.config.url, `{{BASE}}/orders?api_key=${REDACTED}`);
  assert.match(out.config.post_response_script, /pm\.test/);
});

test('get_collection_settings resolves inheritance and the script chain', async () => {
  const out = await ok(makeDeps(), 'get_collection_settings', { collection_id: 'c1', folder_id: 'f2' });
  assert.deepEqual(out.folders.map((f: any) => f.name), ['Orders', 'Refunds']);
  assert.equal(out.collection.settings.auth.token, REDACTED);
  assert.equal(out.effective.auth.auth_type, 'basic');
  assert.equal(out.effective.auth.password, REDACTED);
  assert.equal(out.effective.scripts, undefined);
  assert.deepEqual(out.scripts.pre_request, [
    { source: 'collection:Payments', priority: 0, code: 'pm.environment.set("a", 1)' },
    { source: 'folder:Orders', priority: 5, code: 'sign()' },
  ]);
  assert.deepEqual(out.scripts.post_response, []);
  const bad = await call(makeDeps(), 'get_collection_settings', { collection_id: 'c1', folder_id: 'zzz' });
  assert.match((bad as any).message, /not in collection/);
});

test('environments and masked variables', async () => {
  const deps = makeDeps();
  const envs = await ok(deps, 'list_environments');
  assert.equal(envs.active_environment_id, 'env1');
  assert.deepEqual(envs.environments.map((e: any) => [e.name, e.active]), [['Dev', true], ['Prod', false]]);

  const vars = await ok(deps, 'get_environment_variables');
  const byKey = Object.fromEntries(vars.variables.map((v: any) => [v.key, v]));
  assert.equal(byKey.BASE.effective_value, 'http://localhost:8080');
  assert.equal(byKey.BASE.masked, false);
  assert.deepEqual(
    [byKey.CLIENT_TOKEN.shared_value, byKey.CLIENT_TOKEN.local_value, byKey.CLIENT_TOKEN.effective_value],
    [MASKED, MASKED, MASKED]
  );
  assert.equal(byKey.REGION.effective_value, MASKED);
  assert.equal(byKey.USER.effective_value, 'bob');
  assert.equal(byKey.USER.uses_local_value, true);
  assert.ok(!JSON.stringify(vars).includes('tok-'));

  const filtered = await ok(deps, 'get_environment_variables', { query: 'bas' });
  assert.deepEqual(filtered.variables.map((v: any) => v.key), ['BASE']);
});

test('set_active_environment checks membership and allows null', async () => {
  const deps = makeDeps();
  assert.deepEqual(await ok(deps, 'set_active_environment', { environment_id: 'env2' }), {
    active_environment: { id: 'env2', name: 'Prod' },
  });
  assert.equal(deps.state.env, 'env2');
  const bad = await call(deps, 'set_active_environment', { environment_id: 'x' });
  assert.equal(bad.status, 'error');
  assert.deepEqual(await ok(deps, 'set_active_environment', { environment_id: null }), { active_environment: null });
  assert.equal(deps.state.env, null);
});

test('set_active_environment does not apply after a workspace switch', async () => {
  const deps = makeDeps();
  const get = deps.get;
  deps.get = async <T,>(path: string) => {
    const value = await get<T>(path);
    deps.state.ws = 'w2'; // The user switches while the lookup is pending.
    return value;
  };
  const before = deps.state.env;
  const stale = await call(deps, 'set_active_environment', { environment_id: 'env2' });
  assert.equal(stale.status, 'error');
  assert.match((stale as any).message, /workspace changed/);
  assert.equal(deps.state.env, before);
});

test('read_app_logs filters by level and text', async () => {
  const deps = makeDeps();
  assert.equal((await ok(deps, 'read_app_logs')).lines.length, 3);
  assert.equal((await ok(deps, 'read_app_logs', { level: 'warn' })).lines.length, 2);
  assert.deepEqual((await ok(deps, 'read_app_logs', { level: 'error', contains: 'ORDERS' })).lines.length, 1);
  const info = '2026-12-15T07:03:07.120Z  INFO api_lab::sync: retry after ERROR from server';
  const error = '2026-12-15T07:03:08.000Z ERROR api_lab::sync: gave up';
  const warn = '2026-12-15T07:03:09.000Z  WARN api_lab: slow';
  assert.deepEqual(filterLogLines([info, error, warn], 'error'), [error]);
  assert.deepEqual(filterLogLines([info, error, warn], 'warn'), [error, warn]);
  assert.deepEqual(filterLogLines([info, error], 'all', 'gave'), [error]);
});

test('helpers', () => {
  assert.equal(matchesQuery('Create order POST /orders', 'order create'), true);
  assert.equal(matchesQuery('Create order', 'refund'), false);
  assert.deepEqual(folderChain(folders as any, 'f2').map((f) => f.id), ['f1', 'f2']);
  assert.deepEqual(folderChain(folders as any, undefined), []);
});
