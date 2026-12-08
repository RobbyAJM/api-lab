import assert from 'node:assert/strict';
import test from 'node:test';
import type { CollectionFolder, CollectionSettings } from '@api-lab/api-types';
import {
  createScriptSendContext,
  withOriginalResponse,
  type GrpcRequestContext,
  type GrpcResponseContext,
  type HttpRequestContext,
  type HttpResponseContext,
} from './hookRunner.ts';
import {
  filterDisabledScripts,
  priorityInputText,
  resolveScriptChain,
  resolveScriptChains,
  scriptPhaseFromSubTab,
  withScriptPriorities,
  type ScriptChainEntry,
} from './scriptChain.ts';
import {
  runBeforeResponseChain,
  runPostResponseChain,
  effectiveLocalOverrides,
  loadScriptScope,
  preRequestBlockedMessage,
  runPreRequestChain,
  scriptSourceLabel,
  shouldTagChain,
} from './scriptChainRunner.ts';
import { DECRYPT_RESPONSE_SNIPPET_CODE, ENCRYPT_BODY_SNIPPET_CODE } from './scriptCryptoSnippets.ts';
import { resolveWorkflowNodeScriptChain, toggleDisabledInheritedScript } from './workflowRequestBuilders.ts';

const collection = (scripts: CollectionSettings['scripts']) => ({
  id: 'c1',
  name: 'Payments',
  settings: { scripts } as CollectionSettings,
});

const folder = (id: string, name: string, parent: string | null, scripts?: CollectionSettings['scripts']): CollectionFolder =>
  ({
    id,
    collection_id: 'c1',
    name,
    parent_folder_id: parent,
    settings: scripts ? { scripts } : {},
  }) as unknown as CollectionFolder;

const httpReq = (): HttpRequestContext => ({
  url: 'https://api.example.com/items',
  method: 'POST',
  headers: {},
  query_params: [],
  body: '{"a":1}',
  body_type: 'json',
});

const httpRes = (body = '{"ok":true}'): HttpResponseContext => ({
  status_code: 200,
  status_text: 'OK',
  headers: { 'content-type': 'application/json' },
  body,
});

/** Chain where every script appends its tag to `pm.context.order` and logs it. */
const orderScript = (tag: string) => `(pm.context.order ||= []).push('${tag}'); console.log('${tag}');`;

test('scripts run in priority order: high first, negatives last, ties collection -> folders -> request', async () => {
  const chain = resolveScriptChain(
    collection({ pre_request: { code: orderScript('collection'), priority: -100 } }),
    [
      folder('f1', 'Outer', null, { pre_request: { code: orderScript('outer'), priority: 5 } }),
      folder('f2', 'Inner', 'f1', { pre_request: { code: orderScript('inner'), priority: 0 } }),
    ],
    'f2',
    { code: orderScript('request'), priority: 0 },
    'pre_request'
  );
  const context = createScriptSendContext();
  const res = await runPreRequestChain(chain, httpReq(), {}, { context });
  assert.deepEqual(context.order, ['outer', 'inner', 'request', 'collection']);
  assert.deepEqual(res.executed, ['folder:f1:pre_request', 'folder:f2:pre_request', 'request:request:pre_request', 'collection:c1:pre_request']);
  assert.deepEqual(res.logs, ['[Folder: Outer] outer', '[Folder: Inner] inner', '[Request] request', '[Collection: Payments] collection']);
});

test('equal priorities keep hierarchy order', async () => {
  const chain = resolveScriptChain(
    collection({ pre_request: { code: orderScript('collection') } }),
    [folder('f1', 'Outer', null, { pre_request: { code: orderScript('outer') } })],
    'f1',
    { code: orderScript('request') },
    'pre_request'
  );
  const context = createScriptSendContext();
  await runPreRequestChain(chain, httpReq(), {}, { context });
  assert.deepEqual(context.order, ['collection', 'outer', 'request']);
});

test('each entry sees the request and variables left by the previous one; inputs are not mutated', async () => {
  const chain = resolveScriptChain(
    collection({ pre_request: { code: "pm.request.headers.set('X-A', '1'); pm.variables.set('step', 'collection');", priority: 10 } }),
    [],
    null,
    { code: "pm.request.headers.set('X-B', pm.request.headers.get('X-A') + '2'); pm.environment.set('seen', pm.variables.get('step'));" },
    'pre_request'
  );
  const req = httpReq();
  const res = await runPreRequestChain(chain, req, { base: 'x' });
  assert.equal(res.error, undefined);
  assert.deepEqual(res.request.headers, { 'X-A': '1', 'X-B': '12' });
  assert.deepEqual(req.headers, {});
  assert.equal(res.variables.step, 'collection');
  assert.equal(res.variables.seen, 'collection');
  assert.equal(res.environmentUpdates.seen, 'collection');
  assert.equal(res.localUpdates.step, 'collection');
});

test('a request-only chain stays untagged (single-script behaviour)', async () => {
  const chain = resolveScriptChain(null, [], null, { code: "console.log('hi'); pm.test('t', () => {});" }, 'pre_request');
  assert.equal(shouldTagChain(chain), false);
  const res = await runPreRequestChain(chain, httpReq(), {});
  assert.deepEqual(res.logs, ['hi']);
  assert.equal(res.tests[0].name, 't');
});

test('labels name the source', () => {
  assert.equal(scriptSourceLabel({ sourceType: 'collection', sourceName: 'X' }), 'Collection: X');
  assert.equal(scriptSourceLabel({ sourceType: 'folder', sourceName: 'Y' }), 'Folder: Y');
  assert.equal(scriptSourceLabel({ sourceType: 'request', sourceName: 'Request' }), 'Request');
});

test('an error stops the rest of the phase, keeps earlier changes and names its source', async () => {
  const chain = resolveScriptChain(
    collection({ pre_request: { code: "pm.request.headers.set('X-Before', 'yes'); throw new Error('boom');", priority: 1 } }),
    [],
    null,
    { code: "pm.request.headers.set('X-Never', 'ran');" },
    'pre_request'
  );
  const res = await runPreRequestChain(chain, httpReq(), {});
  assert.equal(res.error, '[Collection: Payments] Pre-request Script Error: boom');
  assert.equal(res.errorEntry?.id, 'collection:c1:pre_request');
  assert.deepEqual(res.executed, ['collection:c1:pre_request']);
  assert.equal(res.request.headers['X-Before'], 'yes');
  assert.equal(res.request.headers['X-Never'], undefined);
});

test('tests are tagged by source and collected across the chain', async () => {
  const chain = resolveScriptChain(
    collection({ post_response: { code: "pm.test('status', () => pm.response.to.have.status(200));", priority: 1 } }),
    [],
    null,
    { code: "pm.test('body', () => pm.expect(pm.response.json().ok).to.be.true);" },
    'post_response'
  );
  const res = await runPostResponseChain(chain, httpReq(), httpRes(), {});
  assert.deepEqual(
    res.tests.map((t) => [t.name, t.passed]),
    [['[Collection: Payments] status', true], ['[Request] body', true]]
  );
});

test('pm.context is shared across chain entries and across all three phases of one send', async () => {
  const settings = {
    pre_request: { code: "pm.context.trail = ['collection-pre'];", priority: 1 },
    before_response: { code: "pm.context.trail.push('collection-before');" },
    post_response: { code: "pm.context.trail.push('collection-post');" },
  };
  const chains = resolveScriptChains(collection(settings), [], null, {
    pre_request: { code: "pm.context.trail.push('request-pre');" },
    before_response: { code: "pm.context.trail.push('request-before');" },
    post_response: { code: "pm.test('trail', () => pm.expect(pm.context.trail).to.eql(['collection-pre','request-pre','collection-before','request-before','collection-post']));" },
  });
  const context = createScriptSendContext();
  const pre = await runPreRequestChain(chains.pre_request, httpReq(), {}, { context });
  const br = await runBeforeResponseChain(chains.before_response, pre.request, httpRes(), pre.variables, { context });
  const post = await runPostResponseChain(chains.post_response, pre.request, br.response, br.variables, { context });
  assert.equal(pre.context, context);
  assert.equal(br.context, context);
  assert.equal(post.tests[0].status, 'pass', post.tests[0].error);
});

test('Before Response chain: rewrites flow to the next entry and responseModified ORs across entries', async () => {
  const chain = resolveScriptChain(
    collection({ before_response: { code: "pm.response.setBody({ unwrapped: pm.response.json().data });", priority: 100 } }),
    [],
    null,
    { code: "pm.response.headers.upsert({ key: 'x-seen', value: String(pm.response.json().unwrapped) });" },
    'before_response'
  );
  const wire = httpRes('{"data":42}');
  const br = await runBeforeResponseChain(chain, httpReq(), wire, {});
  assert.equal(br.responseModified, true);
  assert.deepEqual(JSON.parse(br.response.body), { unwrapped: 42 });
  assert.equal(br.response.headers['x-seen'], '42');
  assert.equal(wire.body, '{"data":42}');
  assert.equal(withOriginalResponse(wire, br).original_response?.body, '{"data":42}');

  const untouched = await runBeforeResponseChain(
    resolveScriptChain(null, [], null, { code: "console.log('read only');" }, 'before_response'),
    httpReq(),
    wire,
    {}
  );
  assert.equal(untouched.responseModified, false);
  assert.equal(withOriginalResponse(wire, untouched), wire);
});

test('gRPC unary chain: payload and metadata flow through entries', async () => {
  const req: GrpcRequestContext = { server_address: 'localhost:50051', service: 'svc.Users', method: 'Get', metadata: {}, payload: { id: 1 } };
  const chain = resolveScriptChain(
    collection({ pre_request: { code: "pm.request.metadata.set('x-tenant', 'acme');", priority: 1 } }),
    [],
    null,
    { code: "pm.request.payload = { ...pm.request.payload, tenant: pm.request.metadata.get('x-tenant') };" },
    'pre_request'
  );
  const pre = await runPreRequestChain(chain, req, {});
  assert.deepEqual(pre.request.payload, { id: 1, tenant: 'acme' });
  const res: GrpcResponseContext = { status_code: 0, metadata: {}, body: { name: 'a' } };
  const br = await runBeforeResponseChain(
    resolveScriptChain(collection({ before_response: { code: "pm.response.body = { ...pm.response.json(), seen: true };" } }), [], null, null, 'before_response'),
    pre.request,
    res,
    {}
  );
  assert.deepEqual(br.response.body, { name: 'a', seen: true });
});

test('workflow: disabled inherited ids are skipped; workflow updates are merged', async () => {
  const chain = resolveScriptChain(
    collection({ pre_request: { code: "pm.workflow.variables.set('from', 'collection');" } }),
    [folder('f1', 'Outer', null, { pre_request: { code: "pm.workflow.variables.set('folder', 'yes');" } })],
    'f1',
    { code: "pm.workflow.variables.set('req', 'yes');" },
    'pre_request'
  );
  const filtered = filterDisabledScripts(chain, ['collection:c1:pre_request']);
  const res = await runPreRequestChain(filtered, httpReq(), {}, { workflow: true });
  assert.deepEqual(res.executed, ['folder:f1:pre_request', 'request:request:pre_request']);
  assert.deepEqual(res.workflowUpdates, { folder: 'yes', req: 'yes' });
});

test('resolveScriptChains builds every phase and applies disabled ids', () => {
  const chains = resolveScriptChains(
    collection({ pre_request: { code: '1' }, post_response: { code: '2' } }),
    [],
    null,
    { pre_request: { code: '3', priority: 2 } },
    ['collection:c1:post_response']
  );
  assert.deepEqual(chains.pre_request.map((e: ScriptChainEntry) => e.id), ['request:request:pre_request', 'collection:c1:pre_request']);
  assert.deepEqual(chains.before_response, []);
  assert.deepEqual(chains.post_response, []);
});

test('withScriptPriorities stores only non-zero integers and drops the key when empty', () => {
  assert.deepEqual(withScriptPriorities({ a: 1, script_priorities: { pre_request: 3 } }, { post_response: -5, pre_request: 0 }), {
    a: 1,
    script_priorities: { post_response: -5 },
  });
  assert.deepEqual(withScriptPriorities({ a: 1, script_priorities: { pre_request: 3 } }, {}), { a: 1 });
  assert.equal(scriptPhaseFromSubTab('before-response'), 'before_response');
});

// ---------------------------------------------------------------------------
// End to end: collection-level envelope encryption around a request script
// ---------------------------------------------------------------------------

const KEY_BYTES = new Uint8Array(Array.from({ length: 32 }, (_, i) => 255 - i));
const KEY_B64 = Buffer.from(KEY_BYTES).toString('base64');

async function serverPeer() {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', KEY_BYTES, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    open: async (env: { iv: string; data: string }) =>
      new TextDecoder().decode(
        await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(env.iv, 'base64') }, key, Buffer.from(env.data, 'base64'))
      ),
    seal: async (plain: string) => {
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
      return JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') });
    },
  };
}

test('e2e: collection encrypt (-100) runs after the request edits the body; collection decrypt (100) runs before the request reads JSON', async () => {
  const peer = await serverPeer();
  const coll = collection({
    pre_request: { code: ENCRYPT_BODY_SNIPPET_CODE, priority: -100 },
    before_response: { code: DECRYPT_RESPONSE_SNIPPET_CODE, priority: 100 },
  });
  const chains = resolveScriptChains(coll, [], null, {
    pre_request: { code: "const b = JSON.parse(pm.request.body.raw); b.edited = true; pm.request.body = b;" },
    before_response: {
      code: "const data = pm.response.json(); pm.test('request sees decrypted JSON', () => pm.expect(data).to.eql({ id: 9, edited: true })); pm.context.readByRequest = data.id;",
    },
    post_response: { code: "pm.test('after sees decrypted', () => pm.expect(pm.response.json().id).to.equal(9));" },
  });
  assert.deepEqual(chains.pre_request.map((e) => e.sourceType), ['request', 'collection']);
  assert.deepEqual(chains.before_response.map((e) => e.sourceType), ['collection', 'request']);

  const context = createScriptSendContext();
  const vars = { ENCRYPTION_KEY: KEY_B64 };
  const pre = await runPreRequestChain(chains.pre_request, httpReq(), vars, { context });
  assert.equal(pre.error, undefined);
  const envelope = JSON.parse(pre.request.body!);
  assert.deepEqual(Object.keys(envelope).sort(), ['data', 'iv']);
  assert.deepEqual(JSON.parse(await peer.open(envelope)), { a: 1, edited: true }, 'encrypted the edited body');

  const wire = httpRes(await peer.seal('{"id":9,"edited":true}'));
  const br = await runBeforeResponseChain(chains.before_response, pre.request, wire, pre.variables, { context });
  assert.equal(br.error, undefined);
  assert.equal(br.responseModified, true);
  assert.deepEqual(br.tests.map((t) => [t.name, t.status]), [['[Request] request sees decrypted JSON', 'pass']]);
  assert.equal(context.readByRequest, 9);
  assert.equal(withOriginalResponse(wire, br).original_response?.body, wire.body);

  const post = await runPostResponseChain(chains.post_response, pre.request, br.response, br.variables, { context });
  assert.equal(post.tests[0].status, 'pass', post.tests[0].error);
});

test('workflow node chain: includeDisabled keeps unchecked entries for the inspector; toggles round-trip', () => {
  const node = {
    id: 'n',
    type: 'http_request',
    position: { x: 0, y: 0 },
    data: { label: 'n', endpoint_id: 'ep', disabled_inherited_scripts: ['collection:c1:pre_request'] },
  } as any;
  const resolved = {
    endpoint: { id: 'ep', folder_id: null, config: { pre_request_script: 'x', script_priorities: { pre_request: 3 } } } as any,
    collection: collection({ pre_request: { code: 'y' } }) as any,
    folders: [],
  };
  const all = resolveWorkflowNodeScriptChain(node, resolved, 'pre_request', { includeDisabled: true });
  assert.deepEqual(all.map((e) => [e.id, e.priority]), [['request:request:pre_request', 3], ['collection:c1:pre_request', 0]]);
  assert.deepEqual(resolveWorkflowNodeScriptChain(node, resolved, 'pre_request').map((e) => e.id), ['request:request:pre_request']);

  const overridden = { ...node, data: { ...node.data, pre_script_mode: 'override', override_pre_script: 'z' } };
  assert.equal(resolveWorkflowNodeScriptChain(overridden, resolved, 'pre_request')[0].code, 'z');
  assert.deepEqual(resolveWorkflowNodeScriptChain(node, null, 'post_response'), []);

  assert.deepEqual(toggleDisabledInheritedScript(undefined, 'a', false), ['a']);
  assert.equal(toggleDisabledInheritedScript(['a'], 'a', true), undefined);
  assert.deepEqual(toggleDisabledInheritedScript(['a'], 'b', false), ['a', 'b']);
});

test('priorityInputText keeps a draft only while it still means the stored value', () => {
  assert.equal(priorityInputText('-', 0), '-');
  assert.equal(priorityInputText('-1', -1), '-1');
  assert.equal(priorityInputText('7', -1), '-1');
  assert.equal(priorityInputText(undefined, undefined), '0');
});

test('loadScriptScope: loads both, skips without a collection, and fails loudly', async () => {
  const ok = await loadScriptScope('c1', { collection: async () => ({ id: 'c1' }), folders: async () => [{ id: 'f' }] });
  assert.deepEqual(ok, { collection: { id: 'c1' }, folders: [{ id: 'f' }] });
  assert.deepEqual(await loadScriptScope(null, { collection: async () => ({}), folders: async () => [] }), { collection: undefined, folders: [] });
  await assert.rejects(
    loadScriptScope('c1', { collection: async () => ({}), folders: async () => { throw new Error('offline'); } }),
    /Could not load the collection and folder scripts for this request \(offline\); nothing was sent/
  );
  assert.equal(preRequestBlockedMessage('[Collection: X] Pre-request Script Error: boom'), '[Collection: X] Pre-request Script Error: boom (the request was not sent)');
});

test('a throwing Before Response entry drops its partial rewrite and stops the chain', async () => {
  const chain = resolveScriptChain(
    collection({ before_response: { code: "pm.response.setBody({ half: true }); throw new Error('bad key');", priority: 100 } }),
    [],
    null,
    { code: "pm.response.setBody({ never: true });" },
    'before_response'
  );
  const wire = httpRes('{"sealed":1}');
  const br = await runBeforeResponseChain(chain, httpReq(), wire, {});
  assert.equal(br.error, '[Collection: Payments] Before-response Script Error: bad key');
  assert.equal(br.response.body, '{"sealed":1}');
  assert.equal(br.responseModified, false);
  assert.deepEqual(br.executed, ['collection:c1:before_response']);
});

test('effectiveLocalOverrides: a later direct write beats an earlier environment write', async () => {
  const chain = resolveScriptChain(
    collection({ pre_request: { code: "pm.environment.set('X', 'env');", priority: 1 } }),
    [],
    null,
    { code: "pm.variables.set('X', 'local');" },
    'pre_request'
  );
  const res = await runPreRequestChain(chain, httpReq(), {});
  assert.equal(res.environmentUpdates.X, 'env');
  assert.equal(res.variables.X, 'local');
  assert.deepEqual(effectiveLocalOverrides(res.environmentUpdates, res.localUpdates, res.variables), { X: 'local' });
  assert.deepEqual(effectiveLocalOverrides({ X: 'a' }, { Y: 'b' }, { X: 'a', Y: 'b' }), {});
});
