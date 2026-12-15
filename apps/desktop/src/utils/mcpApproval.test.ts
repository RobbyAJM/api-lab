import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvalHeading,
  approvalQueueReducer,
  describeApproval,
  formatApprovalArguments,
  secondsLeft,
  type McpApprovalItem,
  type McpApprovalRequest,
} from './mcpApproval.ts';
import { defineTool, type McpToolDefinition } from './mcpTools.ts';

const request = (id: string, extra: Partial<McpApprovalRequest> = {}): McpApprovalRequest => ({
  approval_id: id,
  tool: 'delete_endpoint',
  title: 'Delete endpoint',
  arguments: { endpoint_id: 'e1' },
  client: 'claude-code',
  timeout_ms: 120000,
  ...extra,
});

test('queue keeps arrival order, ignores repeats, and drops closed prompts', () => {
  let q: McpApprovalItem[] = [];
  q = approvalQueueReducer(q, { type: 'added', request: request('a'), now: 1 });
  q = approvalQueueReducer(q, { type: 'added', request: request('b'), now: 2 });
  q = approvalQueueReducer(q, { type: 'added', request: request('a'), now: 3 });
  assert.deepEqual(q.map((i) => [i.request.approval_id, i.received_at]), [['a', 1], ['b', 2]]);
  q = approvalQueueReducer(q, { type: 'described', approvalId: 'b', description: { summary: 'B' } });
  assert.equal(q[1].description?.summary, 'B');
  assert.equal(q[0].description, null);
  q = approvalQueueReducer(q, { type: 'removed', approvalId: 'a' });
  assert.deepEqual(q.map((i) => i.request.approval_id), ['b']);
  assert.equal(approvalQueueReducer(q, { type: 'removed', approvalId: 'zz' }).length, 1);
});

test('countdown rounds up and stops at zero', () => {
  const item: McpApprovalItem = { request: request('a', { timeout_ms: 10000 }), received_at: 1000, description: null };
  assert.equal(secondsLeft(item, 1000), 10);
  assert.equal(secondsLeft(item, 1001), 10);
  assert.equal(secondsLeft(item, 10500), 1);
  assert.equal(secondsLeft(item, 99999), 0);
});

test('arguments become short rows', () => {
  const long = 'x'.repeat(500);
  const rows = formatApprovalArguments({ endpoint_id: 'e1', nested: { a: 1 }, long, skip: undefined });
  assert.deepEqual(rows[0], ['endpoint_id', 'e1']);
  assert.deepEqual(rows[1], ['nested', '{"a":1}']);
  assert.equal(rows[2][1].length, 120);
  assert.ok(rows[2][1].endsWith('…'));
  assert.equal(rows.length, 3);
  assert.deepEqual(formatApprovalArguments(null), []);
  assert.deepEqual(formatApprovalArguments([1]), []);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
  assert.equal(formatApprovalArguments(many).length, 12);
});

test('descriptions come from the tool, with fallbacks', async () => {
  const tools: McpToolDefinition[] = [
    defineTool<{ endpoint_id: string }>({
      name: 'delete_endpoint',
      title: 'Delete endpoint',
      description: '',
      tier: 'destructive',
      inputSchema: { type: 'object' },
      handler: () => null,
      describe: async ({ endpoint_id }) => ({ summary: `Delete "${endpoint_id}"` }),
    }),
    defineTool({
      name: 'delete_folder',
      title: 'Delete folder',
      description: '',
      tier: 'destructive',
      inputSchema: { type: 'object' },
      handler: () => null,
      describe: async () => {
        throw new Error('404');
      },
    }),
  ];
  assert.deepEqual(await describeApproval(tools, request('a')), { summary: 'Delete "e1"' });
  assert.deepEqual(await describeApproval(tools, request('a', { tool: 'delete_folder', title: 'Delete folder' })), {
    summary: 'Delete folder',
    details: ['Could not look up the target: 404'],
  });
  assert.deepEqual(await describeApproval(tools, request('a', { tool: 'other', title: null })), { summary: 'other' });
});

test('heading names the client', () => {
  assert.equal(approvalHeading(request('a')), 'claude-code wants to delete');
  assert.equal(approvalHeading(request('a', { client: null })), 'An MCP client wants to delete');
});

test('a summary sent by a running tool is used as is', async () => {
  const d = await describeApproval([], request('a', { summary: 'Sync removes 2 endpoints', details: ['GET /a'] }));
  assert.deepEqual(d, { summary: 'Sync removes 2 endpoints', details: ['GET /a'] });
});
