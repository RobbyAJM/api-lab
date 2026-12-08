import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition, WorkflowVariableItem } from '@api-lab/api-types';
import {
  applyPersistentVariableUpdates,
  applyVariableRule,
  canonicalizeWorkflowVariableItem,
  computePersistentVariableUpdates,
  describeVariableRule,
  getWorkflowVariableType,
} from './workflowPersistentVariables.ts';
import { createPmWorkflowApi } from './workflowScriptApi.ts';
import { normalizeWorkflowDefinitionForDirtyCheck } from './workflowSchema.ts';
import { runAfterHook, runBeforeHook } from './hookRunner.ts';
import { evaluateAssertions } from './workflowAssertions.ts';
import { executeEvaluateScript } from './workflowEvaluate.ts';
import { executeWorkflow, type WorkflowExecutorAdapter } from './workflowRunner.ts';

function def(
  variables: WorkflowVariableItem[],
  startVars: Record<string, WorkflowVariableItem[]> = {}
): WorkflowDefinition {
  return {
    schema_version: 1,
    nodes: Object.entries(startVars).map(([id, vars]) => ({
      id,
      type: 'start',
      position: { x: 0, y: 0 },
      data: { label: id, variables: vars },
    })),
    edges: [],
    variables,
  };
}

describe('variable type', () => {
  it('defaults to temporary for back-compat', () => {
    assert.equal(getWorkflowVariableType({}), 'temporary');
    assert.equal(getWorkflowVariableType(undefined), 'temporary');
    assert.equal(getWorkflowVariableType({ type: 'persistent' }), 'persistent');
  });

  it('canonical form keeps old definitions clean in dirty checks', () => {
    const legacy = def([{ id: 'v1', key: 'a', value: '1' }]);
    const explicit = def([{ id: 'v1', key: 'a', value: '1', type: 'temporary', rule: null }]);
    assert.equal(
      normalizeWorkflowDefinitionForDirtyCheck(legacy),
      normalizeWorkflowDefinitionForDirtyCheck(explicit)
    );
    const persistent = def([{ id: 'v1', key: 'a', value: '1', type: 'persistent' }]);
    assert.notEqual(
      normalizeWorkflowDefinitionForDirtyCheck(legacy),
      normalizeWorkflowDefinitionForDirtyCheck(persistent)
    );
    assert.deepEqual(
      canonicalizeWorkflowVariableItem({ id: 'x', key: 'k', value: '', type: 'temporary', rule: { type: 'increment', step: 1 } }),
      { id: 'x', key: 'k', value: '' }
    );
  });
});

describe('applyVariableRule', () => {
  it('increments numbers (empty counts as 0)', () => {
    assert.deepEqual(applyVariableRule('4', { type: 'increment', step: 1 }), { ok: true, value: '5' });
    assert.deepEqual(applyVariableRule('', { type: 'increment', step: 2 }), { ok: true, value: '2' });
    assert.deepEqual(applyVariableRule('10', { type: 'increment', step: -3 }), { ok: true, value: '7' });
    assert.deepEqual(applyVariableRule('0.1', { type: 'increment', step: 0.2 }), { ok: true, value: '0.3' });
  });

  it('refuses non-numeric values', () => {
    const res = applyVariableRule('abc', { type: 'increment', step: 1 });
    assert.equal(res.ok, false);
  });

  it('describes rules', () => {
    assert.equal(describeVariableRule({ type: 'increment', step: 1 }), '+1 per run');
    assert.equal(describeVariableRule({ type: 'increment', step: -2 }), '-2 per run');
    assert.equal(describeVariableRule({ type: 'increment', step: 0 }), null);
    assert.equal(describeVariableRule(null), null);
  });
});

describe('computePersistentVariableUpdates', () => {
  it('applies rules to persistent variables only', () => {
    const d = def([
      { id: 'p', key: 'counter', value: '1', type: 'persistent', rule: { type: 'increment', step: 1 } },
      { id: 't', key: 'temp', value: '1', rule: { type: 'increment', step: 1 } },
      { id: 'off', key: 'off', value: '1', enabled: false, type: 'persistent', rule: { type: 'increment', step: 1 } },
    ]);
    const { updates, warnings } = computePersistentVariableUpdates(d, []);
    assert.deepEqual(updates, [
      { itemId: 'p', key: 'counter', previous: '1', next: '2', reason: 'rule', startNodeId: undefined },
    ]);
    assert.deepEqual(warnings, []);
  });

  it('script write wins over the rule (rule skipped), last write wins', () => {
    const d = def([
      { id: 'p', key: 'counter', value: '1', type: 'persistent', rule: { type: 'increment', step: 1 } },
    ]);
    const { updates } = computePersistentVariableUpdates(d, [
      { key: 'counter', value: '50' },
      { key: 'counter', value: '100' },
    ]);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].next, '100');
    assert.equal(updates[0].reason, 'script');
  });

  it('ignores script writes to temporary / unknown keys', () => {
    const d = def([{ id: 't', key: 'temp', value: '1' }]);
    assert.deepEqual(computePersistentVariableUpdates(d, [{ key: 'temp', value: '2' }, { key: 'nope', value: 'x' }]).updates, []);
  });

  it('routes Start-scoped writes to the Start node variable first, then workflow level', () => {
    const d = def(
      [{ id: 'wf', key: 'token', value: 'w', type: 'persistent' }],
      {
        s1: [{ id: 's1v', key: 'token', value: 'a', type: 'persistent' }],
        s2: [],
      }
    );
    const { updates } = computePersistentVariableUpdates(d, [
      { key: 'token', value: 'from-s1', startNodeId: 's1' },
      { key: 'token', value: 'from-s2', startNodeId: 's2' },
    ]);
    assert.deepEqual(
      updates.map((u) => [u.itemId, u.startNodeId, u.next]),
      [
        ['wf', undefined, 'from-s2'],
        ['s1v', 's1', 'from-s1'],
      ]
    );
  });

  it('warns when a rule cannot apply', () => {
    const d = def([{ id: 'p', key: 'n', value: 'abc', type: 'persistent', rule: { type: 'increment', step: 1 } }]);
    const res = computePersistentVariableUpdates(d, []);
    assert.equal(res.updates.length, 0);
    assert.match(res.warnings[0], /"n"/);
  });
});

describe('applyPersistentVariableUpdates', () => {
  it('writes values by id and keeps identity when nothing changes', () => {
    const d = def(
      [{ id: 'wf', key: 'a', value: '1', type: 'persistent' }],
      { s1: [{ id: 's1v', key: 'b', value: 'x', type: 'persistent' }] }
    );
    assert.equal(applyPersistentVariableUpdates(d, []), d);
    const next = applyPersistentVariableUpdates(d, [
      { itemId: 'wf', key: 'a', previous: '1', next: '2', reason: 'rule' },
      { itemId: 's1v', key: 'b', previous: 'x', next: 'y', reason: 'script', startNodeId: 's1' },
    ]);
    assert.equal(next.variables?.[0].value, '2');
    assert.equal(next.nodes[0].data.variables?.[0].value, 'y');
    assert.equal(d.variables?.[0].value, '1', 'input not mutated');
  });

  it('ignores updates for variables that were deleted meanwhile', () => {
    const d = def([{ id: 'other', key: 'a', value: '1' }]);
    assert.equal(
      applyPersistentVariableUpdates(d, [{ itemId: 'gone', key: 'a', previous: '1', next: '2', reason: 'rule' }]),
      d
    );
  });
});

describe('pm.workflow.variables', () => {
  it('get / set / has updates the map and both sinks', () => {
    const vars: Record<string, string> = { a: '1' };
    const localUpdates: Record<string, string> = {};
    const workflowUpdates: Record<string, string> = {};
    const api = createPmWorkflowApi(vars, { localUpdates, workflowUpdates });
    assert.equal(api.variables.get('a'), '1');
    api.variables.set('b', 5);
    api.variables.set('obj', { x: 1 });
    assert.equal(vars.b, '5');
    assert.equal(api.variables.has('b'), true);
    assert.deepEqual(workflowUpdates, { b: '5', obj: '{"x":1}' });
    assert.deepEqual(localUpdates, { b: '5', obj: '{"x":1}' });
  });

  it('is exposed to workflow hook scripts only', async () => {
    const req = { url: '', method: 'GET', headers: {} };
    const plain = await runBeforeHook('pm.workflow.variables.set("a", 1)', req, {});
    assert.ok(plain.error, 'pm.workflow is undefined outside workflows');

    const wf = await runBeforeHook('pm.workflow.variables.set("a", pm.workflow.variables.get("a") * 2)', req, { a: '3' }, { workflow: true });
    assert.equal(wf.error, undefined);
    assert.deepEqual(wf.workflowUpdates, { a: '6' });
    assert.equal(wf.localUpdates?.a, '6');

    const res = { status_code: 200, status_text: 'OK', headers: {}, body: '{}', response_time_ms: 1, response_size_bytes: 2 };
    const post = await runAfterHook('pm.workflow.variables.set("n", 1)', req, res, {}, { workflow: true });
    assert.deepEqual(post.workflowUpdates, { n: '1' });
  });

  it('flows through assertion scripts and evaluate nodes', async () => {
    const ctx = { variables: { c: '1' }, nodes: {} };
    const evalRes = await evaluateAssertions([], undefined, ctx, { script: 'pm.workflow.variables.set("c", "2")' });
    assert.deepEqual(evalRes.workflowUpdates, { c: '2' });

    const evaluate = await executeEvaluateScript({ script: 'pm.workflow.variables.set("c", "3")', ctx });
    assert.deepEqual(evaluate.workflowUpdates, { c: '3' });
  });
});

describe('executeWorkflow persistent write-back', () => {
  const adapter = {
    resolveEndpoint: async () => null,
    fetchWorkflowFile: async () => {
      throw new Error('unused');
    },
    executeHttp: async () => {
      throw new Error('unused');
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
  } as unknown as WorkflowExecutorAdapter;

  function workflow(script: string): WorkflowDefinition {
    return {
      schema_version: 1,
      nodes: [
        {
          id: 'start',
          type: 'start',
          position: { x: 0, y: 0 },
          data: { label: 'Start', variables: [] },
        },
        {
          id: 'eval',
          type: 'evaluate',
          position: { x: 300, y: 0 },
          data: { label: 'Eval', evaluate_language: 'js', evaluate_script: script },
        },
      ],
      edges: [{ id: 'e', source: 'start', target: 'eval', sourceHandle: 'next', targetHandle: 'in' }],
      variables: [
        { id: 'counter', key: 'counter', value: '1', type: 'persistent', rule: { type: 'increment', step: 1 } },
        { id: 'seen', key: 'seen', value: '', type: 'persistent' },
        { id: 'temp', key: 'temp', value: 'x' },
      ],
    };
  }

  async function run(d: WorkflowDefinition) {
    return executeWorkflow(d, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });
  }

  it('applies the rule after a run and the script write when present', async () => {
    const d1 = workflow('pm.workflow.variables.set("seen", pm.workflow.variables.get("counter")); pm.workflow.variables.set("temp", "y");');
    const r1 = await run(d1);
    const after1 = applyPersistentVariableUpdates(d1, r1.persistentUpdates);
    assert.deepEqual(
      after1.variables?.map((v) => [v.key, v.value]),
      [['counter', '2'], ['seen', '1'], ['temp', 'x']]
    );

    // Second run starts from the written-back values; the script now overrides the rule.
    const d2 = { ...after1, nodes: workflow('pm.workflow.variables.set("counter", 100)').nodes };
    const r2 = await run(d2);
    const after2 = applyPersistentVariableUpdates(d2, r2.persistentUpdates);
    assert.equal(after2.variables?.[0].value, '100');
    assert.equal(after2.variables?.[1].value, '1');
  });
});
