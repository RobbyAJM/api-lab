import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCoreTools,
  defineTool,
  dispatchMcpCall,
  toCatalog,
  validateArguments,
  type McpAppStatus,
  type McpToolDefinition,
} from './mcpTools.ts';

const status: McpAppStatus = {
  app_version: '0.1.258',
  server_url: 'http://localhost:3000',
  backend_reachable: true,
  signed_in: true,
  user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
  active_workspace: { id: 'w1', name: 'Payments', role: 'admin' },
  active_environment_id: 'e1',
};

const tools = createCoreTools({ getAppStatus: () => status, now: () => new Date('2026-12-10T00:00:00Z') });

test('catalog maps tiers to MCP annotations', () => {
  const extra = [
    defineTool({ name: 'del', title: 'Del', description: 'd', tier: 'destructive', inputSchema: { type: 'object' }, handler: () => null }),
    defineTool({ name: 'send', title: 'Send', description: 's', tier: 'execute', inputSchema: { type: 'object' }, handler: () => null }),
  ];
  const catalog = toCatalog([...tools, ...extra]);
  const ping = catalog.find((t) => t.name === 'ping')!;
  assert.equal(ping.annotations.readOnlyHint, true);
  assert.equal(ping.annotations.destructiveHint, false);
  assert.deepEqual(ping.inputSchema.required, undefined);
  const del = catalog.find((t) => t.name === 'del')!;
  assert.equal(del.annotations.destructiveHint, true);
  assert.equal(del.annotations.readOnlyHint, false);
  assert.deepEqual(del._meta, { 'api-lab/tier': 'destructive' });
  assert.deepEqual(ping._meta, { 'api-lab/tier': 'read' });
  assert.equal(catalog.find((t) => t.name === 'send')!.annotations.openWorldHint, true);
});

test('catalog rejects duplicate names', () => {
  assert.throws(() => toCatalog([...tools, tools[0]]), /duplicate MCP tool name: ping/);
});

test('ping echoes', async () => {
  const outcome = await dispatchMcpCall(tools, { tool: 'ping', arguments: { message: 'hi' } });
  assert.deepEqual(outcome, {
    status: 'ok',
    value: { pong: true, message: 'hi', at: '2026-12-10T00:00:00.000Z' },
  });
});

test('get_app_status returns the snapshot', async () => {
  const outcome = await dispatchMcpCall(tools, { tool: 'get_app_status', arguments: {} });
  assert.deepEqual(outcome, { status: 'ok', value: status });
});

test('unknown tools and bad arguments are error outcomes', async () => {
  assert.deepEqual(await dispatchMcpCall(tools, { tool: 'nope', arguments: {} }), {
    status: 'error',
    message: 'unknown tool: nope',
  });
  assert.deepEqual(await dispatchMcpCall(tools, { tool: 'ping', arguments: { message: 3 } }), {
    status: 'error',
    message: 'ping: argument message must be string',
  });
  assert.deepEqual(await dispatchMcpCall(tools, { tool: 'ping', arguments: { other: 1 } }), {
    status: 'error',
    message: 'ping: unknown argument: other',
  });
});

test('missing arguments default to an empty object', async () => {
  const outcome = await dispatchMcpCall(tools, { tool: 'get_app_status', arguments: undefined });
  assert.equal(outcome.status, 'ok');
});

test('handler errors never throw out of dispatch', async () => {
  const boom: McpToolDefinition = defineTool({
    name: 'boom',
    title: 'Boom',
    description: 'throws',
    tier: 'read',
    inputSchema: { type: 'object' },
    handler: async () => {
      throw new Error('Sign in to API Lab first');
    },
  });
  assert.deepEqual(await dispatchMcpCall([boom], { tool: 'boom', arguments: {} }), {
    status: 'error',
    message: 'Sign in to API Lab first',
  });
});

test('validateArguments checks required keys and types', () => {
  const schema = {
    type: 'object' as const,
    properties: { id: { type: 'string' }, n: { type: 'integer' }, on: { type: 'boolean' } },
    required: ['id'],
  };
  assert.equal(validateArguments(schema, { id: 'a', n: 2, on: true }), null);
  assert.equal(validateArguments(schema, {}), 'missing required argument: id');
  assert.equal(validateArguments(schema, { id: 'a', n: 1.5 }), 'argument n must be integer');
  assert.equal(validateArguments(schema, []), 'arguments must be an object');
  assert.equal(validateArguments(schema, { id: 'a', extra: 1 }), null);
});

test('validateArguments accepts nullable types and enums', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      folder_id: { type: ['string', 'null'] },
      scope: { type: 'string', enum: ['shared', 'local'] },
      request: { type: ['object', 'null'], properties: { url: { type: 'string' } }, additionalProperties: false },
    },
  };
  assert.equal(validateArguments(schema, { folder_id: null }), null);
  assert.equal(validateArguments(schema, { folder_id: 'f' }), null);
  assert.equal(validateArguments(schema, { folder_id: 3 }), 'argument folder_id must be string or null');
  assert.equal(validateArguments(schema, { scope: 'team' }), 'argument scope must be one of: shared, local');
  assert.equal(validateArguments(schema, { request: null }), null);
  assert.equal(validateArguments(schema, { request: { uri: 'x' } }), 'request: unknown argument: uri');
});

test('validateArguments: only declared properties, typed maps', () => {
  const schema = { type: 'object' as const, properties: { x: { type: 'string' } }, additionalProperties: false };
  assert.equal(validateArguments(schema, { toString: 'x' }), 'unknown argument: toString');
  assert.equal(validateArguments({ ...schema, required: ['toString'] }, {}), 'missing required argument: toString');
  const map = {
    type: 'object' as const,
    properties: { variables: { type: 'object', additionalProperties: { type: 'string' } } },
    additionalProperties: false,
  };
  assert.equal(validateArguments(map, { variables: { retries: '3' } }), null);
  assert.equal(validateArguments(map, { variables: { retries: 3 } }), 'variables: retries must be string');
  const open = { type: 'object' as const, properties: { meta: { type: 'object' } } };
  assert.equal(validateArguments(open, { meta: { anything: 1 } }), null);
});
