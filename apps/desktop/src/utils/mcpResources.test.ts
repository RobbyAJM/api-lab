import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MCP_PROMPTS,
  MCP_RESOURCE_TEMPLATES,
  listResources,
  parseResourceUri,
  readResource,
  renderPrompt,
  syncEventChangesResources,
  type ResourceDeps,
} from './mcpResources.ts';
import { createUiTools } from './mcpUiTools.ts';
import { defineTool, dispatchMcpCall, dispatchMcpRequest } from './mcpTools.ts';

function deps(signedIn = true): ResourceDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    isSignedIn: () => signedIn,
    getActiveWorkspaceId: () => 'w1',
    callTool: async (name, args) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      switch (name) {
        case 'search_endpoints':
          return { endpoints: [{ id: 'e1', name: 'Create order', method: 'POST', collection_name: 'Shop', folder_path: ['Orders'] }] };
        case 'list_workflows':
          return { workflows: [{ id: 'wf1', name: 'Checkout' }] };
        case 'list_collections':
          return { collections: [{ id: 'c1' }, { id: 'c2' }] };
        case 'get_collection_tree':
          assert.equal(args.depth, 50);
          return { collection: { id: args.collection_id } };
        case 'get_endpoint':
          if (args.endpoint_id === 'missing') throw new Error('Not found');
          return { id: args.endpoint_id, name: 'Create order' };
        case 'get_last_response':
          return { endpoint_id: args.endpoint_id, response: null };
        case 'get_workflow':
          return { id: args.workflow_id };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
}

test('resource URIs', () => {
  assert.deepEqual(parseResourceUri('apilab://workspace/w1/tree'), { kind: 'tree', workspaceId: 'w1' });
  assert.deepEqual(parseResourceUri('apilab://endpoint/e-1'), { kind: 'endpoint', endpointId: 'e-1' });
  assert.deepEqual(parseResourceUri('apilab://endpoint/e1/last-response'), { kind: 'last-response', endpointId: 'e1' });
  assert.deepEqual(parseResourceUri('apilab://workflow/wf1'), { kind: 'workflow', workflowId: 'wf1' });
  assert.equal(parseResourceUri('apilab://endpoint/../x'), null);
  assert.equal(parseResourceUri('file:///etc/passwd'), null);
  // Every template parses once its placeholder is filled in.
  for (const t of MCP_RESOURCE_TEMPLATES) assert.ok(parseResourceUri(t.uriTemplate.replace(/\{[a-z_]+\}/, 'x1')), t.uriTemplate);
  assert.equal(syncEventChangesResources('endpoint'), true);
  assert.equal(syncEventChangesResources('variable'), false);
});

test('list and read resources', async () => {
  const d = deps();
  const { resources } = await listResources(d);
  assert.deepEqual(resources.map((r) => r.uri), ['apilab://workspace/w1/tree', 'apilab://endpoint/e1', 'apilab://workflow/wf1']);
  assert.equal(resources[1].title, 'POST Create order');
  assert.equal(resources[1].description, 'Shop / Orders');
  assert.deepEqual(await listResources(deps(false)), { resources: [] });

  const tree = await readResource(d, 'apilab://workspace/w1/tree');
  assert.deepEqual(JSON.parse(tree.contents[0].text).collections.map((c: any) => c.collection.id), ['c1', 'c2']);
  const ep = await readResource(d, 'apilab://endpoint/e1');
  assert.equal(ep.contents[0].mimeType, 'application/json');
  assert.equal(JSON.parse(ep.contents[0].text).id, 'e1');
  assert.equal(JSON.parse((await readResource(d, 'apilab://endpoint/e1/last-response')).contents[0].text).endpoint_id, 'e1');
  assert.equal(JSON.parse((await readResource(d, 'apilab://workflow/wf1')).contents[0].text).id, 'wf1');
  await assert.rejects(readResource(d, 'apilab://nope/1'), /Unknown resource/);
  await assert.rejects(readResource(d, 'apilab://endpoint/missing'), /Not found/);
});

test('prompts render text and attach the endpoint', async () => {
  assert.deepEqual(MCP_PROMPTS.map((p) => p.name), ['debug-failing-request', 'write-tests-for-endpoint']);
  const d = deps();
  const debug = await renderPrompt(d, 'debug-failing-request', { endpoint_id: 'e1', symptom: '401 after login' });
  assert.match((debug.messages[0].content as any).text, /e1 fails \(reported: 401 after login\)/);
  assert.equal((debug.messages[1].content as any).resource.uri, 'apilab://endpoint/e1');
  const tests = await renderPrompt(d, 'write-tests-for-endpoint', { endpoint_id: 'missing' });
  assert.equal(tests.messages.length, 1, 'no attachment when the endpoint cannot be read');
  assert.match((tests.messages[0].content as any).text, /pm\.test/);
  await assert.rejects(renderPrompt(d, 'write-tests-for-endpoint', {}), /endpoint_id is required/);
  await assert.rejects(renderPrompt(d, 'nope', {}), /Unknown prompt/);
});

test('dispatch routes calls by kind', async () => {
  const tools = [defineTool<{ x: number }>({ name: 'echo', title: 'Echo', description: '', tier: 'read', inputSchema: { type: 'object' }, handler: ({ x }) => ({ x }) })];
  const extras = {
    listResources: async () => ({ resources: [] }),
    readResource: async (uri: string) => ({ uri }),
    getPrompt: async (name: string, args: Record<string, unknown>) => ({ name, args }),
  };
  assert.deepEqual(await dispatchMcpRequest(tools, extras, { call_id: '1', tool: 'echo', arguments: { x: 1 } }), { status: 'ok', value: { x: 1 } });
  assert.deepEqual(await dispatchMcpRequest(tools, extras, { call_id: '2', kind: 'resources_list', tool: '', arguments: {} }), { status: 'ok', value: { resources: [] } });
  assert.deepEqual(await dispatchMcpRequest(tools, extras, { call_id: '3', kind: 'resource_read', tool: '', arguments: { uri: 'apilab://x' } }), { status: 'ok', value: { uri: 'apilab://x' } });
  assert.deepEqual(await dispatchMcpRequest(tools, extras, { call_id: '4', kind: 'resource_read', tool: '', arguments: {} }), { status: 'error', message: 'uri is required' });
  assert.deepEqual(await dispatchMcpRequest(tools, extras, { call_id: '5', kind: 'prompt_get', tool: 'echo', arguments: { a: 'b' } }), { status: 'ok', value: { name: 'echo', args: { a: 'b' } } });
});

test('UI tools open items of the active workspace and focus the window', async () => {
  const opened: string[] = [];
  let focused = 0;
  const tools = createUiTools({
    get: async (path) => {
      if (path === '/endpoints/e1') return { id: 'e1', name: 'Create order', protocol: 'http', collection_id: 'c1' } as any;
      if (path === '/endpoints/e2') return { id: 'e2', name: 'Elsewhere', protocol: 'http', collection_id: 'c2' } as any;
      if (path === '/endpoints/e3') return { id: 'e3', name: 'Unknown home', protocol: 'http', collection_id: 'c9' } as any;
      if (path === '/workflows/wf1') return { id: 'wf1', name: 'Checkout', workspace_id: 'w1' } as any;
      throw new Error('Not found');
    },
    isSignedIn: () => true,
    getActiveWorkspaceId: () => 'w1',
    collectionWorkspaceId: async (id) => (id === 'c1' ? 'w1' : id === 'c2' ? 'w2' : null),
    openEndpoint: (ep) => opened.push(`endpoint ${ep.id}`),
    openWorkflow: (wf) => opened.push(`workflow ${wf.id}`),
    focusWindow: () => focused++,
  });
  const call = (tool: string, args: Record<string, unknown>) => dispatchMcpCall(tools, { tool, arguments: args });
  assert.deepEqual(await call('open_endpoint', { endpoint_id: 'e1' }), {
    status: 'ok',
    value: { opened: { endpoint_id: 'e1', name: 'Create order', protocol: 'http' } },
  });
  assert.equal((await call('open_workflow', { workflow_id: 'wf1' })).status, 'ok');
  const other = await call('open_endpoint', { endpoint_id: 'e2' });
  assert.equal(other.status, 'error');
  assert.match((other as any).message, /another workspace/);
  const unverified = await call('open_endpoint', { endpoint_id: 'e3' });
  assert.match((unverified as any).message, /Could not verify/);
  assert.deepEqual(opened, ['endpoint e1', 'workflow wf1']);
  assert.equal(focused, 2);
  assert.ok(tools.every((t) => t.tier === 'ui'));
});
