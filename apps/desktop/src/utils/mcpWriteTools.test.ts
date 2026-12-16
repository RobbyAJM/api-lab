import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import {
  applyConfigPatch,
  applySettingsPatch,
  createWriteTools,
  defaultRequestName,
  dirtyEndpointsIn,
  draftFromCurl,
  httpConfigWithRequest,
  pickSourceRoot,
  withScripts,
  type WriteToolDeps,
} from './mcpWriteTools.ts';
import { dispatchMcpCall, toCatalog, type McpToolDefinition } from './mcpTools.ts';
import { parseCurlCommand } from './curlImport.ts';
import { httpDraftFromConfig } from './requestPipeline.ts';
import { MASKED } from './mcpRedact.ts';

const now = '2026-12-10T00:00:00Z';
const stamp = { created_at: now, updated_at: now, sort_order: 0 };

function folder(id: string, extra: Partial<CollectionFolder> = {}): CollectionFolder {
  return { id, collection_id: 'c1', parent_folder_id: null, name: id, ...stamp, ...extra } as CollectionFolder;
}

function endpoint(id: string, extra: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    collection_id: 'c1',
    folder_id: null,
    name: id,
    protocol: 'http',
    version: 3,
    config: { method: 'GET', url: 'https://api.test/items' },
    ...stamp,
    ...extra,
  } as Endpoint;
}

interface Call {
  method: string;
  path: string;
  body?: any;
}

/** In-memory server: one collection, its folders/endpoints, one environment. */
function harness(init: { folders?: CollectionFolder[]; endpoints?: Endpoint[]; settings?: Record<string, any> } = {}) {
  const state = {
    collection: { id: 'c1', workspace_id: 'w1', name: 'Shop', settings: init.settings ?? {}, ...stamp } as any,
    folders: [...(init.folders ?? [])],
    endpoints: [...(init.endpoints ?? [])],
    environments: [{ id: 'env1', workspace_id: 'w1', name: 'Dev' }] as any[],
    variables: [
      { id: 'v1', environment_id: 'env1', key: 'BASE', value: 'https://api.test', is_sensitive: false, local_value: null },
      { id: 'v2', environment_id: 'env1', key: 'API_TOKEN', value: 'tok-secret-1', is_sensitive: true, local_value: null },
    ] as any[],
  };
  const calls: Call[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  const invalidated: string[] = [];
  const confirms: any[] = [];
  const dirty = new Set<string>();
  let nextId = 1;
  let confirmAnswer: 'yes' | 'no' = 'yes';
  let conflict = false;

  const route = async (method: string, path: string, body?: any): Promise<any> => {
    calls.push({ method, path, body });
    const m = (re: RegExp) => path.match(re);
    let r: RegExpMatchArray | null;
    if (method === 'GET' && path === '/collections/c1') return state.collection;
    if (method === 'GET' && path === '/collections/c1/folders') return state.folders;
    if (method === 'GET' && path === '/collections/c1/endpoints') return state.endpoints;
    if (method === 'GET' && (r = m(/^\/endpoints\/(\w+)$/))) {
      const ep = state.endpoints.find((e) => e.id === r![1]);
      if (!ep) throw Object.assign(new Error('Not found'), { status: 404 });
      return ep;
    }
    if (method === 'GET' && path === '/workspaces/w1/environments') return state.environments;
    if (method === 'GET' && (r = m(/^\/environments\/(\w+)\/variables$/))) return state.variables.filter((v) => v.environment_id === r![1]);
    if (method === 'POST' && path === '/collections/c1/endpoints') {
      const ep = endpoint(`new${nextId++}`, { ...body, version: 1 });
      state.endpoints.push(ep);
      return ep;
    }
    if (method === 'POST' && path === '/collections/c1/folders') {
      const f = folder(`genf${nextId++}`, body);
      state.folders.push(f);
      return f;
    }
    if (method === 'PATCH' && (r = m(/^\/endpoints\/(\w+)$/))) {
      if (conflict) throw Object.assign(new Error('version mismatch'), { status: 409 });
      const ep = state.endpoints.find((e) => e.id === r![1])!;
      const { version: _v, ...rest } = body;
      Object.assign(ep, rest, { version: ep.version + 1 });
      return ep;
    }
    if (method === 'PATCH' && (r = m(/^\/folders\/(\w+)$/))) {
      const f = state.folders.find((x) => x.id === r![1])!;
      Object.assign(f, body);
      return f;
    }
    if (method === 'PATCH' && path === '/collections/c1') {
      Object.assign(state.collection, body);
      return state.collection;
    }
    if (method === 'DELETE' && (r = m(/^\/endpoints\/(\w+)$/))) {
      state.endpoints = state.endpoints.filter((e) => e.id !== r![1]);
      return null;
    }
    if (method === 'DELETE' && (r = m(/^\/folders\/(\w+)$/))) {
      // Like the server: subfolders and their endpoints go with it.
      const gone = new Set([r![1]]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const f of state.folders) if (f.parent_folder_id && gone.has(f.parent_folder_id) && !gone.has(f.id)) (gone.add(f.id), (grew = true));
      }
      state.folders = state.folders.filter((f) => !gone.has(f.id));
      state.endpoints = state.endpoints.filter((e) => !e.folder_id || !gone.has(e.folder_id));
      return null;
    }
    if (method === 'POST' && path === '/workspaces/w1/environments') {
      const env = { id: `genenv${nextId++}`, workspace_id: 'w1', ...body };
      state.environments.push(env);
      return env;
    }
    if (method === 'PATCH' && (r = m(/^\/environments\/(\w+)$/))) {
      const env = state.environments.find((e) => e.id === r![1]);
      Object.assign(env, body);
      return env;
    }
    if (method === 'POST' && (r = m(/^\/environments\/(\w+)\/variables$/))) {
      const v = { id: `genv${nextId++}`, environment_id: r[1], local_value: null, ...body };
      state.variables.push(v);
      return v;
    }
    if (method === 'PATCH' && (r = m(/^\/variables\/(\w+)$/))) {
      const v = state.variables.find((x) => x.id === r![1]);
      Object.assign(v, body);
      return v;
    }
    if (method === 'PUT' && (r = m(/^\/variables\/(\w+)\/local-value$/))) {
      const v = state.variables.find((x) => x.id === r![1]);
      v.local_value = body.value;
      return v;
    }
    if (method === 'DELETE' && (r = m(/^\/variables\/(\w+)\/local-value$/))) {
      state.variables.find((x) => x.id === r![1]).local_value = null;
      return null;
    }
    if (method === 'DELETE' && (r = m(/^\/variables\/(\w+)$/))) {
      state.variables = state.variables.filter((x) => x.id !== r![1]);
      return null;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };

  const deps: WriteToolDeps = {
    api: {
      get: (p) => route('GET', p),
      post: (p, b) => route('POST', p, b),
      patch: (p, b) => route('PATCH', p, b),
      put: (p, b) => route('PUT', p, b),
      delete: (p) => route('DELETE', p),
    },
    isSignedIn: () => true,
    getActiveWorkspaceId: () => 'w1',
    getActiveEnvironmentId: () => 'env1',
    setActiveEnvironment: () => {},
    isEndpointDirty: (id) => dirty.has(id),
    endpointsChanged: (eps) => changed.push(...eps.map((e) => e.id)),
    endpointsRemoved: (ids) => removed.push(...ids),
    invalidate: (keys) => invalidated.push(...keys.map((k) => k.join(':'))),
    confirm: async (context, request) => {
      confirms.push({ context, request });
      if (confirmAnswer === 'no') throw new Error(`${request.tool}: the user declined this in API Lab; nothing was changed.`);
    },
    fetchSwaggerDoc: async () => ({
      openapi: '3.0.0',
      info: { title: 'Pets', version: '2' },
      paths: {
        '/pets': { get: { tags: ['pets'], operationId: 'listPets', summary: 'List pets', responses: {} } },
      },
    }) as any,
    discoverGrpc: async () => ({
      services: [{ name: 'shop.Orders', methods: [{ name: 'Get', client_streaming: false, server_streaming: false } as any] }],
    }) as any,
    sampleGrpc: async () => ({ payload: { id: '' } }) as any,
  };
  const tools = createWriteTools(deps);
  const call = (tool: string, args: Record<string, unknown>) =>
    dispatchMcpCall(tools, { tool, arguments: args, call_id: 'call-1', client: 'claude-code' });
  return {
    deps,
    state,
    calls,
    changed,
    removed,
    invalidated,
    confirms,
    dirty,
    tools,
    call,
    declineConfirms: () => (confirmAnswer = 'no'),
    conflictOnPatch: () => (conflict = true),
  };
}

const ok = (outcome: any) => {
  assert.equal(outcome.status, 'ok', outcome.message);
  return outcome.value;
};
const err = (outcome: any) => {
  assert.equal(outcome.status, 'error');
  return outcome.message as string;
};

test('catalog: 16 tools with tiers, long timeouts for syncs, describe on deletes', () => {
  const { tools } = harness();
  const catalog = toCatalog(tools);
  assert.equal(catalog.length, 16);
  const tier = (name: string) => tools.find((t) => t.name === name)!.tier;
  for (const name of ['delete_collection', 'delete_folder', 'delete_endpoint', 'delete_environment', 'delete_variable']) {
    assert.equal(tier(name), 'destructive', name);
    assert.ok(tools.find((t) => t.name === name)!.describe, `${name} describes its target`);
  }
  assert.equal(tier('sync_swagger_collection'), 'write');
  assert.equal(catalog.find((t) => t.name === 'sync_swagger_collection')!._meta['api-lab/timeout_ms'], 300000);
  assert.equal(catalog.find((t) => t.name === 'create_endpoint')!._meta['api-lab/timeout_ms'], undefined);
});

test('settings and config patches', () => {
  assert.deepEqual(applySettingsPatch({ a: 1, b: 2 }, { b: null, c: 3 }), { a: 1, c: 3 });
  assert.deepEqual(applySettingsPatch(null, undefined), {});
  const cfg = applyConfigPatch({ headers: { A: '1' }, headers_list: [['A', '1', '', true]], metadata_list: [] }, { headers: { B: '2' } });
  assert.deepEqual(cfg, { headers: { B: '2' }, metadata_list: [] });
  const scripted = withScripts({ url: 'x' }, { post_response: 'pm.test()', pre_request: '' });
  assert.deepEqual(scripted, { url: 'x', pre_request_script: '', post_response_script: 'pm.test()', post_request_script: 'pm.test()' });
});

test('HTTP request fields become the config the editor saves', () => {
  const base = { method: 'GET', url: 'https://api.test/items', headers: {}, query_params: [], body: '', pre_request_script: 'keep()' };
  const cfg = httpConfigWithRequest(base, {
    method: 'post',
    url: '{{BASE}}/items/:id?expand=1',
    headers: { 'Content-Type': 'application/json' },
    path_variables: { id: '42' },
    body: { name: 'x' },
    auth: { auth_type: 'bearer', token: '{{API_TOKEN}}' } as any,
  });
  assert.equal(cfg.method, 'POST');
  assert.equal(cfg.url, '{{BASE}}/items/:id?expand=1');
  assert.deepEqual(cfg.query_params, [['expand', '1', '', true]]);
  assert.deepEqual(cfg.path_variables, [['id', '42', '', true]]);
  assert.deepEqual(cfg.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(cfg.headers_list, [['Content-Type', 'application/json', '', true]]);
  assert.equal(cfg.body_type, 'json');
  assert.equal(cfg.body, '{\n  "name": "x"\n}');
  assert.equal(cfg.pre_request_script, 'keep()');
  // The editor reads it back unchanged.
  const draft = httpDraftFromConfig(cfg);
  assert.equal(draft.url, cfg.url);
  assert.equal(draft.auth.auth_type, 'bearer');
  assert.equal(httpConfigWithRequest(base, undefined), base);
});

test('cURL drafts and default names', () => {
  const parsed = parseCurlCommand(`curl -X POST 'https://api.test/users/:id?x=1' -H 'Accept: application/json' -d '{"a":1}'`);
  assert.ok(parsed.ok);
  const draft = draftFromCurl(parsed.request);
  assert.equal(draft.method, 'POST');
  assert.deepEqual(draft.pathVariables.map((r) => r[0]), ['id']);
  assert.equal(draft.bodyType, 'json');
  assert.equal(defaultRequestName('post', 'https://api.test/users/:id?x=1'), 'POST /users/:id');
  assert.equal(defaultRequestName('GET', '{{BASE}}/health'), 'GET /health');
  assert.equal(defaultRequestName('GET', 'https://api.test'), 'GET /');
});

test('source root folders and unsaved edits', () => {
  const folders = [
    folder('sw', { swagger_url: 'https://api.test/openapi.json' }),
    folder('svc', { parent_folder_id: 'sw' }),
    folder('plain'),
    folder('rf', { grpc_url: 'localhost:50051' }),
  ];
  assert.equal(pickSourceRoot(folders, {}, undefined, 'swagger').id, 'sw');
  assert.equal(pickSourceRoot(folders, {}, 'svc', 'swagger').id, 'sw');
  assert.equal(pickSourceRoot(folders, {}, undefined, 'grpc').id, 'rf');
  assert.throws(() => pickSourceRoot(folders, {}, 'plain', 'swagger'), /not a Swagger folder/);
  assert.throws(() => pickSourceRoot([folder('plain')], {}, undefined, 'swagger'), /no Swagger folder/);
  assert.throws(
    () => pickSourceRoot([...folders, folder('sw2', { swagger_url: 'https://b/openapi.json' })], {}, undefined, 'swagger'),
    /Several Swagger folders/
  );
  const eps = [endpoint('a', { folder_id: 'svc' }), endpoint('b', { folder_id: 'plain' }), endpoint('c', { folder_id: 'svc' })];
  assert.deepEqual(dirtyEndpointsIn(eps, folders, 'sw', (id) => id !== 'c').map((e) => e.id), ['a']);
});

test('collections and folders', async () => {
  const h = harness({ folders: [folder('f1'), folder('f2', { parent_folder_id: 'f1' })], endpoints: [endpoint('e1', { folder_id: 'f2' }), endpoint('e2')] });
  const updated = ok(await h.call('update_collection', { collection_id: 'c1', settings: { auth: { auth_type: 'bearer', token: 'raw-secret-token' }, timeout_ms: null } }));
  assert.equal(updated.collection.settings.auth.token, '[redacted]');
  assert.equal(h.state.collection.settings.auth.token, 'raw-secret-token');

  const created = ok(await h.call('create_folder', { collection_id: 'c1', name: 'Pets API', swagger_base_url: '{{BASE}}', swagger_path: 'openapi.json' }));
  const post = h.calls.find((c) => c.method === 'POST' && c.path === '/collections/c1/folders')!;
  assert.equal(post.body.swagger_url, '{{BASE}}/openapi.json');
  assert.deepEqual(post.body.settings, { swagger_base_url: '{{BASE}}', swagger_path: 'openapi.json' });
  assert.equal(created.folder.name, 'Pets API');
  assert.match(err(await h.call('create_folder', { collection_id: 'c1', name: 'x', swagger_base_url: 'b' })), /both swagger_base_url and swagger_path/);
  assert.match(err(await h.call('create_folder', { collection_id: 'c1', name: 'x', grpc_url: 'h:1', parent_folder_id: 'f1' })), /root folders/);
  assert.match(
    err(await h.call('create_folder', { collection_id: 'c1', name: 'x', parent_folder_id: 'f1', settings: { swagger_base_url: 'b', swagger_path: 'p.json' } })),
    /root folders/
  );
  // A source carried in settings counts too when moving under another folder.
  assert.match(
    err(await h.call('update_folder', { collection_id: 'c1', folder_id: 'f2', parent_folder_id: 'f1', settings: { swagger_base_url: 'b', swagger_path: 'p.json' } })),
    /stay at the root/
  );

  assert.match(err(await h.call('update_folder', { collection_id: 'c1', folder_id: 'f1', parent_folder_id: 'f2' })), /into itself/);
  ok(await h.call('update_folder', { collection_id: 'c1', folder_id: 'f2', parent_folder_id: null, name: 'Moved' }));
  assert.deepEqual(h.calls.at(-1)!.body, { name: 'Moved', parent_folder_id: null });

  // Deleting f1 removes its nested endpoints' tabs (f2 moved out above, so nothing nested now).
  const del = harness({ folders: [folder('f1'), folder('f2', { parent_folder_id: 'f1' })], endpoints: [endpoint('e1', { folder_id: 'f2' }), endpoint('e2')] });
  const tool = del.tools.find((t) => t.name === 'delete_folder')!;
  const description = await tool.describe!({ collection_id: 'c1', folder_id: 'f1' });
  assert.deepEqual(description, { summary: 'Delete folder "f1" from Shop', details: ['1 subfolder and 1 endpoint are deleted with it.'] });
  const out = ok(await del.call('delete_folder', { collection_id: 'c1', folder_id: 'f1' }));
  assert.deepEqual(out.deleted, { folder_id: 'f1', name: 'f1', endpoints: 1 });
  assert.deepEqual(del.removed, ['e1']);
});

test('create and update endpoints', async () => {
  const h = harness({
    folders: [folder('plain'), folder('sw', { swagger_url: 'https://api.test/openapi.json' }), folder('svc', { parent_folder_id: 'sw' })],
    endpoints: [endpoint('e1', { config: { method: 'GET', url: 'https://api.test/a', headers_list: [['X-Old', '1', '', true]], auth: { auth_type: 'inherit' } } })],
  });
  const created = ok(
    await h.call('create_endpoint', {
      collection_id: 'c1',
      name: ' Create pet ',
      protocol: 'http',
      folder_id: 'plain',
      request: { method: 'POST', url: '{{BASE}}/pets', body: { name: 'Rex' } },
      scripts: { post_response: "pm.test('ok', () => {})" },
    })
  );
  const body = h.calls.find((c) => c.method === 'POST' && c.path === '/collections/c1/endpoints')!.body;
  assert.equal(body.name, 'Create pet');
  assert.equal(body.folder_id, 'plain');
  assert.equal(body.config.method, 'POST');
  assert.equal(body.config.url, '{{BASE}}/pets');
  assert.equal(body.config.post_request_script, "pm.test('ok', () => {})");
  assert.equal(created.endpoint.method, 'POST');

  assert.match(err(await h.call('create_endpoint', { collection_id: 'c1', name: 'x', protocol: 'http', folder_id: 'svc' })), /managed by a Swagger/);
  assert.match(err(await h.call('create_endpoint', { collection_id: 'c1', name: 'x', protocol: 'grpc', request: { url: 'x' } })), /for HTTP endpoints/);
  const grpc = ok(await h.call('create_endpoint', { collection_id: 'c1', name: 'Quote', protocol: 'grpc', config: { service: 'shop.Q', method: 'Get' } }));
  assert.equal(grpc.endpoint.method, 'shop.Q/Get');

  const updated = ok(await h.call('update_endpoint', { endpoint_id: 'e1', request: { headers: { 'X-Old': null, 'X-New': '2' } } }));
  const patch = h.calls.find((c) => c.method === 'PATCH' && c.path === '/endpoints/e1')!.body;
  assert.equal(patch.version, 3);
  assert.deepEqual(patch.config.headers_list, [['X-New', '2', '', true]]);
  assert.equal(updated.endpoint.version, 4);
  assert.deepEqual(h.changed, ['e1']);

  assert.match(err(await h.call('update_endpoint', { endpoint_id: 'e1' })), /Nothing to change/);
  assert.match(err(await h.call('update_endpoint', { endpoint_id: 'e1', folder_id: 'svc' })), /managed by a Swagger/);
  h.dirty.add('e1');
  assert.match(err(await h.call('update_endpoint', { endpoint_id: 'e1', name: 'x' })), /unsaved changes in API Lab/);
  h.dirty.clear();
  h.conflictOnPatch();
  assert.match(err(await h.call('update_endpoint', { endpoint_id: 'e1', name: 'x' })), /version conflict/);
});

test('delete endpoint describes its target and closes the tab', async () => {
  const h = harness({ endpoints: [endpoint('e1', { name: 'List items' })] });
  h.dirty.add('e1');
  const description = await h.tools.find((t) => t.name === 'delete_endpoint')!.describe!({ endpoint_id: 'e1' });
  assert.equal(description.summary, 'Delete endpoint "List items"');
  assert.deepEqual(description.details, ['GET https://api.test/items', 'Its open tab has unsaved changes; they are lost too.']);
  ok(await h.call('delete_endpoint', { endpoint_id: 'e1' }));
  assert.deepEqual(h.removed, ['e1']);
  assert.equal(h.state.endpoints.length, 0);
});

test('import_curl parses, previews, and saves', async () => {
  const h = harness({ folders: [folder('plain')] });
  const curl = `curl https://api.test/orders -H 'Authorization: Bearer live-secret-value' -H 'Accept: application/json'`;
  const preview = ok(await h.call('import_curl', { curl }));
  assert.equal(preview.saved, false);
  assert.equal(preview.request.method, 'GET');
  assert.equal(JSON.stringify(preview).includes('live-secret-value'), false, 'secrets stay out of the preview');
  assert.equal(h.calls.length, 0);

  const saved = ok(await h.call('import_curl', { curl, collection_id: 'c1', folder_id: 'plain' }));
  assert.equal(saved.saved, true);
  assert.equal(saved.endpoint.name, 'GET /orders');
  const posted = h.calls.find((c) => c.method === 'POST')!.body;
  assert.equal(posted.config.headers.Accept, 'application/json');
  assert.match(err(await h.call('import_curl', { curl: 'curl' })), /Could not parse/);
});

test('variables: shared and local writes, masked results', async () => {
  const h = harness();
  const created = ok(await h.call('set_variable', { key: 'ORDER_ID', value: '7' }));
  assert.equal(created.action, 'created');
  assert.equal(created.variable.effective_value, '7');

  const local = ok(await h.call('set_variable', { key: 'API_TOKEN', value: 'my-own-token', scope: 'local' }));
  assert.equal(local.action, 'updated');
  assert.equal(h.calls.some((c) => c.method === 'PUT' && c.path === '/variables/v2/local-value'), true);
  assert.equal(h.calls.some((c) => c.method === 'PATCH' && c.path === '/variables/v2'), false, 'shared value untouched');
  assert.equal(local.variable.local_value, MASKED);
  assert.equal(JSON.stringify(local).includes('my-own-token'), false);

  const newLocal = ok(await h.call('set_variable', { key: 'MINE', value: 'x', scope: 'local', sensitive: true }));
  assert.deepEqual(h.calls.at(-2)!.body, { key: 'MINE', value: '', is_sensitive: true, local_value: 'x' });
  assert.equal(newLocal.variable.local_value, MASKED);

  ok(await h.call('delete_variable', { key: 'API_TOKEN', scope: 'local', environment_id: 'env1' }));
  assert.equal(h.calls.at(-1)!.path, '/variables/v2/local-value');
  ok(await h.call('delete_variable', { key: 'BASE', environment_id: 'env1' }));
  assert.equal(h.state.variables.some((v) => v.key === 'BASE'), false);
  assert.equal(h.state.variables.some((v) => v.key === 'MINE'), true, 'only the named variable is deleted');
  assert.match(err(await h.call('delete_variable', { key: 'BASE' })), /missing required argument: environment_id/);
  assert.match(err(await h.call('delete_variable', { key: 'BASE', environment_id: '  ' })), /environment_id is required/);
  assert.match(err(await h.call('delete_variable', { key: 'NOPE', environment_id: 'env1' })), /No variable "NOPE"/);
  assert.match(err(await h.call('set_variable', { key: 'X', value: '1', scope: 'team' })), /must be one of: shared, local/);
});

test('environments: create, duplicate with a name, delete', async () => {
  const h = harness();
  const plain = ok(await h.call('create_environment', { name: 'Staging' }));
  assert.equal(plain.environment.name, 'Staging');
  const copy = ok(await h.call('create_environment', { name: 'Dev copy', duplicate_from: 'env1' }));
  assert.equal(copy.environment.name, 'Dev copy');
  assert.equal(copy.copied_variables, 2);
  assert.equal(h.state.variables.filter((v) => v.environment_id === copy.environment.id).length, 2);
  assert.match(err(await h.call('create_environment', { name: 'X', duplicate_from: 'nope' })), /Unknown environment/);
  const description = await h.tools.find((t) => t.name === 'delete_environment')!.describe!({ environment_id: 'env1' });
  assert.deepEqual(description, { summary: 'Delete environment "Dev"', details: ['2 variables are deleted with it.', 'It is the active environment.'] });
});

test('swagger sync: dry run plans, apply asks before removing endpoints', async () => {
  const setup = () =>
    harness({
      folders: [
        folder('sw', { name: 'Pets API', swagger_url: 'https://api.test/openapi.json', settings: { swagger_base_url: 'https://api.test', swagger_path: 'openapi.json' } } as any),
        folder('old', { name: 'old', parent_folder_id: 'sw' }),
      ],
      endpoints: [endpoint('stale', { name: 'Old thing', folder_id: 'old', config: { method: 'GET', url: 'https://api.test/old', swagger_path: '/old' } })],
    });

  const h = setup();
  const plan = ok(await h.call('sync_swagger_collection', { collection_id: 'c1' }));
  assert.equal(plan.applied, false);
  assert.equal(plan.spec.title, 'Pets');
  assert.deepEqual(plan.plan.counts, { create: 1, update: 0, delete: 1 });
  assert.deepEqual(plan.plan.folders_to_delete, ['old']);
  assert.deepEqual(plan.plan.endpoints_to_delete, ['Old thing']);
  assert.equal(h.calls.some((c) => c.method !== 'GET'), false, 'dry run writes nothing');

  const applied = ok(await h.call('sync_swagger_collection', { collection_id: 'c1', dry_run: false }));
  assert.equal(applied.applied, true);
  assert.equal(applied.result.folders_created, 1);
  assert.equal(applied.result.folders_deleted, 1);
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].context.callId, 'call-1');
  assert.match(h.confirms[0].request.summary, /^Sync "Pets API" removes 1 endpoint/);
  assert.deepEqual(h.removed, ['stale']);

  const declined = setup();
  declined.declineConfirms();
  assert.match(err(await declined.call('sync_swagger_collection', { collection_id: 'c1', dry_run: false })), /declined/);
  assert.equal(declined.calls.some((c) => c.method !== 'GET'), false, 'declined sync writes nothing');

  const dirty = setup();
  dirty.dirty.add('stale');
  assert.match(err(await dirty.call('sync_swagger_collection', { collection_id: 'c1', dry_run: false })), /"Old thing" has unsaved changes/);
  assert.equal(dirty.confirms.length, 0);
});

test('reflection sync: dry run plans new methods without asking', async () => {
  const h = harness({ folders: [folder('rf', { name: 'Shop gRPC', grpc_url: 'localhost:50051' })] });
  const plan = ok(await h.call('sync_grpc_reflection_collection', { collection_id: 'c1' }));
  assert.equal(plan.server_address, 'localhost:50051');
  assert.equal(plan.use_tls, false);
  assert.deepEqual(plan.plan.counts, { create: 1, update: 0, delete: 0 });
  assert.deepEqual(plan.plan.methods_to_create, ['shop.Orders/Get (new service)']);
  const applied = ok(await h.call('sync_grpc_reflection_collection', { collection_id: 'c1', dry_run: false }));
  assert.equal(applied.result.services_created, 1);
  assert.equal(h.confirms.length, 0, 'nothing removed, nothing to confirm');
  assert.match(err(await harness().call('sync_grpc_reflection_collection', { collection_id: 'c1' })), /no gRPC reflection folder/);
});

test('signed out writes are refused', async () => {
  const h = harness();
  const tools: McpToolDefinition[] = createWriteTools({ ...h.deps, isSignedIn: () => false });
  for (const [tool, args] of [
    ['create_collection', { name: 'x' }],
    ['delete_endpoint', { endpoint_id: 'e1' }],
    ['set_variable', { key: 'K', value: 'v' }],
  ] as const) {
    assert.match(err(await dispatchMcpCall(tools, { tool, arguments: args })), /Not signed in/, tool);
  }
  assert.equal(h.calls.length, 0);
});
