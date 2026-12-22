import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  Collection,
  CollectionFolder,
  GrpcExecutionRequest,
  GrpcExecutionResponse,
  HttpExecutionRequest,
  HttpExecutionResponse,
} from '@api-lab/api-types';
import {
  applyGrpcRequestAuth,
  buildGrpcExecutionRequest,
  buildHttpExecutionRequest,
  grpcDraftFromConfig,
  grpcProtocol,
  httpDraftFromConfig,
  httpProtocol,
  keyValueRowsFromConfig,
  requestScriptsFromConfig,
  runRequestPipeline,
  type PipelineInput,
} from './requestPipeline.ts';
import { substituteDeep } from './template.ts';

const collection = (settings: Record<string, unknown> = {}): Collection =>
  ({ id: 'c1', workspace_id: 'w1', name: 'Payments', sort_order: 0, created_at: '', updated_at: '', settings }) as Collection;
const folder = (id: string, settings: Record<string, unknown> = {}, parent: string | null = null): CollectionFolder =>
  ({ id, collection_id: 'c1', parent_folder_id: parent, name: id, sort_order: 0, created_at: '', updated_at: '', settings }) as CollectionFolder;

const okResponse = (body: string): HttpExecutionResponse => ({
  status_code: 200,
  status_text: 'OK',
  response_time_ms: 5,
  response_size_bytes: body.length,
  headers: { 'content-type': 'application/json' },
  body,
});

function httpInput(
  request: HttpExecutionRequest,
  overrides: Partial<PipelineInput<HttpExecutionRequest>> = {},
  coll = collection(),
  folders: CollectionFolder[] = []
): PipelineInput<HttpExecutionRequest> {
  return {
    collectionId: 'c1',
    folderId: folders.at(-1)?.id ?? null,
    request,
    variables: { BASE: 'https://api.test', TOKEN: 't0k' },
    requestScripts: requestScriptsFromConfig({}),
    loadScope: { collection: async () => coll, folders: async () => folders },
    ...overrides,
  };
}

test('httpDraftFromConfig mirrors the editor start state', () => {
  const draft = httpDraftFromConfig({
    method: 'POST',
    url: '{{BASE}}/orders/{id}',
    query_params: [['page', '1', '', true], ['debug', '1', '', false]],
    path_variables: [['id', '42', '', true]],
    headers: { Accept: 'application/json', 'X-Off': 'x' },
    header_disabled: { 'X-Off': true },
    body_type: 'json',
    body: '{\n  // note\n  "a": 1\n}',
    auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
  });
  assert.equal(draft.url, '{{BASE}}/orders/:id?page=1');
  assert.deepEqual(draft.pathVariables[0].slice(0, 2), ['id', '42']);
  assert.deepEqual(draft.headers, [
    ['Accept', 'application/json', '', true],
    ['X-Off', 'x', '', false],
  ]);
  const req = buildHttpExecutionRequest(draft);
  assert.equal(req.url, '{{BASE}}/orders/42?page=1');
  assert.deepEqual(req.headers, { Accept: 'application/json' });
  assert.deepEqual(req.query_params, [['page', '1']]);
  assert.deepEqual(JSON.parse(req.body!), { a: 1 });
  assert.equal(req.timeout_ms, 30000);

  const defaults = httpDraftFromConfig({});
  assert.equal(defaults.method, 'GET');
  assert.equal(defaults.bodyType, 'json');
  assert.deepEqual(defaults.auth, { auth_type: 'inherit' });
  assert.equal(buildHttpExecutionRequest({ ...defaults, bodyType: 'none' }).body, undefined);
});

test('multipart bodies keep only enabled named fields', () => {
  const draft = httpDraftFromConfig({
    body_type: 'multipart',
    body: JSON.stringify([
      { name: 'a', value: '1' },
      { name: 'b', value: '2', enabled: false },
      { name: ' ', value: '3' },
    ]),
  });
  assert.deepEqual(JSON.parse(buildHttpExecutionRequest(draft).body!), [{ name: 'a', value: '1', enabled: true }]);
});

test('list rows win over the legacy map', () => {
  assert.deepEqual(keyValueRowsFromConfig({ metadata_list: [['k', 'v', 'd', false]], metadata: { x: 'y' } }, 'metadata'), [
    ['k', 'v', 'd', false],
  ]);
});

test('http pipeline: scripts, inherited settings, rewrite and hooks in order', async () => {
  const events: string[] = [];
  const sent: HttpExecutionRequest[] = [];
  const coll = collection({
    headers: [{ key: 'X-Team', value: '{{TEAM}}', enabled: true }],
    auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
    scripts: { before_response: { code: 'pm.response.setBody({ unwrapped: pm.response.json().data });', priority: 1 } },
  });
  const scripts = requestScriptsFromConfig({
    pre_request_script: "pm.environment.set('TEAM', 'core'); pm.request.headers.set('X-Req', '1'); console.log('pre');",
    post_response_script: "pm.test('unwrapped', () => pm.expect(pm.response.json().unwrapped).to.equal(7));",
  });
  const req = buildHttpExecutionRequest(httpDraftFromConfig({ url: '{{BASE}}/items', auth: { auth_type: 'inherit' } }));
  const result = await runRequestPipeline(
    httpInput(req, { requestScripts: scripts }, coll),
    httpProtocol(async (r) => {
      events.push('execute');
      sent.push(r);
      return okResponse('{"data":7}');
    }),
    {
      onPreRequest: (r) => events.push(`pre:${r.logs.length}`),
      onExecuted: (meta) => events.push(`executed:${meta.http?.url}`),
      onResponse: (r) => events.push(`response:${r.body}`),
    }
  );
  assert.deepEqual(events, ['pre:1', 'executed:https://api.test/items', 'execute', 'response:{"unwrapped":7}']);
  assert.equal(result.outcome, 'sent');
  if (result.outcome !== 'sent') return;
  assert.equal(sent[0].headers['X-Req'], '1');
  assert.equal(result.executed.http?.headers?.['X-Team'], 'core');
  assert.equal(result.response.original_response?.body, '{"data":7}');
  assert.deepEqual(result.tests.map((t) => [t.name, t.passed]), [['unwrapped', true]]);
  assert.equal(result.variables.TEAM, 'core');
  assert.equal(result.scriptError, null);
  assert.equal(result.logs.length, 1);
});

test('a failing pre-request script blocks the send', async () => {
  let executed = false;
  const result = await runRequestPipeline(
    httpInput(buildHttpExecutionRequest(httpDraftFromConfig({})), {
      requestScripts: requestScriptsFromConfig({ pre_request_script: "throw new Error('no key');" }),
    }),
    httpProtocol(async () => {
      executed = true;
      return okResponse('{}');
    })
  );
  assert.equal(result.outcome, 'blocked');
  assert.match(result.outcome === 'blocked' ? result.error : '', /no key/);
  assert.equal(executed, false);
});

test('requestScripts null skips inherited scripts too', async () => {
  const coll = collection({ scripts: { pre_request: { code: "throw new Error('should not run');", priority: 1 } } });
  const result = await runRequestPipeline(
    httpInput(buildHttpExecutionRequest(httpDraftFromConfig({})), { requestScripts: null }, coll),
    httpProtocol(async () => okResponse('{}'))
  );
  assert.equal(result.outcome, 'sent');
});

test('folder settings win and script errors after the response are reported', async () => {
  const folders = [folder('f1', { headers: [{ key: 'X-Level', value: 'folder', enabled: true }] })];
  const coll = collection({ headers: [{ key: 'X-Level', value: 'collection', enabled: true }] });
  const result = await runRequestPipeline(
    httpInput(
      buildHttpExecutionRequest(httpDraftFromConfig({ url: 'https://x.test' })),
      { requestScripts: requestScriptsFromConfig({ post_response_script: "throw new Error('assert failed');" }) },
      coll,
      folders
    ),
    httpProtocol(async () => okResponse('{}'))
  );
  assert.equal(result.outcome, 'sent');
  if (result.outcome !== 'sent') return;
  assert.equal(result.executed.http?.headers?.['X-Level'], 'folder');
  assert.match(result.scriptError ?? '', /assert failed/);
});

test('collection load and native failures throw', async () => {
  await assert.rejects(
    runRequestPipeline(
      httpInput(buildHttpExecutionRequest(httpDraftFromConfig({})), {
        loadScope: { collection: async () => { throw new Error('offline'); }, folders: async () => [] },
      }),
      httpProtocol(async () => okResponse('{}'))
    ),
    /nothing was sent/
  );
  await assert.rejects(
    runRequestPipeline(
      httpInput(buildHttpExecutionRequest(httpDraftFromConfig({}))),
      httpProtocol(async () => {
        throw new Error('connection refused');
      })
    ),
    /connection refused/
  );
});

test('grpc draft, request auth and payload errors', () => {
  const draft = grpcDraftFromConfig({
    server_address: 'api.example.com:443',
    service: 'shop.Orders',
    method: 'Get',
    metadata_list: [['authorization', 'old', '', true], ['x-tenant', '{{TENANT}}', '', true]],
    payload: { id: 1 },
    auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
  });
  assert.equal(draft.useTls, true);
  assert.equal(draft.payload, '{\n  "id": 1\n}');
  const built = buildGrpcExecutionRequest(draft, { serverAddress: draft.serverAddress, useTls: true });
  assert.ok(built.ok);
  if (!built.ok) return;
  assert.deepEqual(built.request.metadata, { 'x-tenant': '{{TENANT}}', authorization: 'Bearer {{TOKEN}}' });
  assert.deepEqual(built.request.payload, { id: 1 });

  assert.deepEqual(applyGrpcRequestAuth({ Authorization: 'x', a: '1' }, { auth_type: 'none' }), { a: '1' });
  assert.deepEqual(applyGrpcRequestAuth({ Authorization: 'x' }, { auth_type: 'inherit' }), { Authorization: 'x' });
  const bad = buildGrpcExecutionRequest({ ...draft, payload: '{ nope' }, { serverAddress: 'x', useTls: false });
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? '' : bad.error, /^Payload is not valid JSON/);
});

test('grpc pipeline resolves metadata and re-applies the request auth', async () => {
  const draft = grpcDraftFromConfig({
    server_address: '{{HOST}}',
    service: 's.S',
    method: 'M',
    metadata_list: [['x-tenant', '{{TENANT}}', '', true]],
    auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
  });
  const built = buildGrpcExecutionRequest(draft, { serverAddress: draft.serverAddress, useTls: false });
  assert.ok(built.ok);
  if (!built.ok) return;
  const calls: GrpcExecutionRequest[] = [];
  const response: GrpcExecutionResponse = {
    status_code: 0,
    status_message: 'OK',
    response_time_ms: 3,
    response_size_bytes: 2,
    metadata: {},
    body: { ok: true },
  } as GrpcExecutionResponse;
  const result = await runRequestPipeline(
    {
      collectionId: 'c1',
      folderId: null,
      request: built.request,
      variables: { HOST: 'localhost:50051', TENANT: 'acme', TOKEN: 'abc' },
      requestScripts: requestScriptsFromConfig({}),
      loadScope: { collection: async () => collection(), folders: async () => [] },
    },
    grpcProtocol(async (r) => {
      calls.push(r);
      return response;
    }, draft.auth)
  );
  assert.equal(result.outcome, 'sent');
  if (result.outcome !== 'sent') return;
  assert.equal(calls[0].metadata.authorization, 'Bearer abc');
  assert.deepEqual(result.executed.grpc?.metadata, { 'x-tenant': 'acme', authorization: 'Bearer abc' });
  assert.equal(result.executed.grpc?.serverAddress, 'localhost:50051');
});

test('substituteDeep keeps unknown variables', () => {
  assert.deepEqual(substituteDeep({ a: ['{{X}}', '{{Y}}'], n: 1 }, { X: '1' }), { a: ['1', '{{Y}}'], n: 1 });
});

test('built-ins get one value per use: the request shown is the request sent', async () => {
  const sent: HttpExecutionRequest[] = [];
  const result = await runRequestPipeline(
    httpInput(
      {
        url: 'https://x.dev/{{$guid}}/{{path-id}}',
        method: 'POST',
        headers: { 'X-Id': '{{$randomUUID}}' },
        query_params: [['t', '{{$timestamp}}']],
        body: '{"id":"{{$guid}}","host":"{{host}}"}',
        body_type: 'json',
      },
      { variables: { 'path-id': 'n{{$randomInt}}', host: 'h' } },
      collection({ auth: { auth_type: 'basic', username: '{{$guid}}', password: 'p' } })
    ),
    httpProtocol(async (req) => {
      sent.push(req);
      return okResponse('{}');
    })
  );
  assert.equal(result.outcome, 'sent');
  if (result.outcome !== 'sent') return;
  const wire = sent[0];
  assert.ok(!JSON.stringify(wire).includes('{{$'));
  assert.match(wire.url, /^https:\/\/x\.dev\/[0-9a-f-]{36}\/n\d+$/);
  assert.match(atob(wire.headers.Authorization.slice('Basic '.length)), /^[0-9a-f-]{36}:p$/);
  assert.equal(result.executed.http!.url, wire.url);
  assert.deepEqual(result.executed.http!.headers, wire.headers);
  assert.deepEqual(result.executed.http!.queryParams, wire.query_params);
  assert.match(wire.body!, /"host":"\{\{host\}\}"/, 'other variables are left to the sender');
});
