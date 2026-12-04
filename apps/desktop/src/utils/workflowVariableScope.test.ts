import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition, WorkflowNode } from '@api-lab/api-types';
import {
  buildScopeInitialVariables,
  GLOBAL_VARIABLE_SCOPE,
  resolveEntryScope,
  scopedVariableEntryKey,
  WorkflowScopeRegistry,
} from './workflowVariableScope.ts';
import { executeWorkflow, type WorkflowExecutorAdapter } from './workflowRunner.ts';
import { buildConsoleVariableRows } from './workflowConsole.ts';

function start(id: string, label: string, vars: Record<string, string> = {}): WorkflowNode {
  return {
    id,
    type: 'start',
    position: { x: 0, y: 0 },
    data: {
      label,
      variables: Object.entries(vars).map(([key, value], i) => ({ id: `${id}_${i}`, key, value })),
    },
  };
}

const DEF: WorkflowDefinition = {
  schema_version: 1,
  nodes: [start('s1', 'Tenant A', { tenant: 'a' }), start('s2', 'Tenant B', { tenant: 'b', extra: '1' })],
  edges: [],
  variables: [
    { id: 'w1', key: 'base', value: 'https://api' },
    { id: 'w2', key: 'tenant', value: 'default' },
    { id: 'w3', key: 'off', value: 'x', enabled: false },
  ],
};

describe('workflowVariableScope', () => {
  it('resolves start nodes to their own scope and other entries to the workflow scope', () => {
    assert.deepEqual(resolveEntryScope(DEF.nodes[0]), {
      scopeId: 's1',
      startNodeId: 's1',
      startNodeLabel: 'Tenant A',
    });
    const listener: WorkflowNode = { id: 'l', type: 'grpc_stream', position: { x: 0, y: 0 }, data: { label: 'L' } };
    assert.equal(resolveEntryScope(listener), GLOBAL_VARIABLE_SCOPE);
  });

  it('seeds each scope with workflow vars overridden by that start node only', () => {
    assert.deepEqual(buildScopeInitialVariables(DEF, resolveEntryScope(DEF.nodes[0])), {
      base: 'https://api',
      tenant: 'a',
    });
    assert.deepEqual(buildScopeInitialVariables(DEF, resolveEntryScope(DEF.nodes[1])), {
      base: 'https://api',
      tenant: 'b',
      extra: '1',
    });
    // workflow scope sees all start variables (legacy single-start behaviour)
    assert.deepEqual(buildScopeInitialVariables(DEF, GLOBAL_VARIABLE_SCOPE), {
      base: 'https://api',
      tenant: 'b',
      extra: '1',
    });
  });

  it('namespaces entry keys only for start scopes', () => {
    assert.equal(scopedVariableEntryKey('token', GLOBAL_VARIABLE_SCOPE), 'token');
    assert.equal(scopedVariableEntryKey('token', undefined), 'token');
    assert.equal(scopedVariableEntryKey('token', resolveEntryScope(DEF.nodes[0])), 's1::token');
  });

  it('caches one mutable record per scope', () => {
    const reg = new WorkflowScopeRegistry(DEF);
    const a = reg.get(resolveEntryScope(DEF.nodes[0]));
    a.token = 'x';
    assert.equal(reg.get(resolveEntryScope(DEF.nodes[0])), a);
    assert.notEqual(reg.get(resolveEntryScope(DEF.nodes[1])), a);
    assert.deepEqual(reg.snapshot().s1, { base: 'https://api', tenant: 'a', token: 'x' });
  });
});

describe('workflowRunner variable scope per start node', () => {
  it('keeps extracted variables with the same name isolated per start node', async () => {
    const calls: string[] = [];
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => null,
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        calls.push(req.url);
        // Tenant A's login resolves last so a shared map would be clobbered by B
        if (req.url.endsWith('/login?t=a')) await delay(20);
        const token = req.url.includes('t=a') ? 'token-A' : 'token-B';
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 1,
          response_size_bytes: 1,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token }),
        };
      },
      executeGrpcUnary: async () => {
        throw new Error('unused');
      },
      startGrpcStream: async () => {
        throw new Error('unused');
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async () => {},
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };

    const http = (id: string, url: string, extract = false): WorkflowNode => ({
      id,
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: {
        label: id,
        override_method: 'GET',
        override_url: url,
        extractors: extract ? [{ id: `${id}_x`, variable: 'token', source: 'body.json.token' }] : [],
      },
    });

    const def: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        start('s1', 'Tenant A', { tenant: 'a' }),
        start('s2', 'Tenant B', { tenant: 'b' }),
        http('loginA', 'https://x/login?t={{tenant}}', true),
        http('loginB', 'https://x/login?t={{tenant}}', true),
        http('useA', 'https://x/me?t={{tenant}}&tok={{token}}'),
        http('useB', 'https://x/me?t={{tenant}}&tok={{token}}'),
      ],
      edges: [
        { id: 'e1', source: 's1', target: 'loginA', sourceHandle: 'next' },
        { id: 'e2', source: 's2', target: 'loginB', sourceHandle: 'next' },
        { id: 'e3', source: 'loginA', target: 'useA', sourceHandle: 'success' },
        { id: 'e4', source: 'loginB', target: 'useB', sourceHandle: 'success' },
      ],
    };

    const result = await executeWorkflow(def, {
      mode: 'test',
      envVariables: {},
      signal: new AbortController().signal,
      adapter,
    });

    assert.equal(result.status, 'passed');
    assert.ok(calls.includes('https://x/me?t=a&tok=token-A'), calls.join('\n'));
    assert.ok(calls.includes('https://x/me?t=b&tok=token-B'), calls.join('\n'));
    const byNode = Object.fromEntries(result.steps.map((s) => [s.nodeId, s.startNodeLabel]));
    assert.equal(byNode.useA, 'Tenant A');
    assert.equal(byNode.useB, 'Tenant B');

    // Console shows both scoped values for the same variable name
    const rows = buildConsoleVariableRows(result.variables, result.variableEntries, 'local').filter(
      (r) => r.key === 'token'
    );
    assert.deepEqual(
      rows.map((r) => [r.startNodeLabel, r.value]),
      [
        ['Tenant A', 'token-A'],
        ['Tenant B', 'token-B'],
      ]
    );
  });
});
