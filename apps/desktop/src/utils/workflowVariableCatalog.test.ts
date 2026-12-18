import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition } from '@api-lab/api-types';
import {
  addWorkflowVariableItem,
  buildWorkflowVariableCatalog,
  createWorkflowVariableLookup,
  findWorkflowVariable,
  listWorkflowVariableKeys,
  removeWorkflowVariableItem,
  updateWorkflowVariableItem,
} from './workflowVariableCatalog.ts';
import { describeWorkflowVariableSource, resolveVariableHover } from './variableHover.ts';
import { withExtraVariableKeys } from './variableResolution.ts';
import { tokenizeVariables } from './variableHighlight.ts';

const definition: WorkflowDefinition = {
  schema_version: 1,
  nodes: [
    {
      id: 's1',
      type: 'start',
      position: { x: 0, y: 0 },
      data: {
        label: 'Login flow',
        variables: [
          { id: 'sv1', key: 'user', value: 'alice' },
          { id: 'sv2', key: 'off', value: 'x', enabled: false },
        ],
      },
    },
    {
      id: 'login',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: {
        label: 'Login',
        extractors: [
          { id: 'x1', variable: 'token', source: 'body.json.token' },
          { id: 'x2', variable: '', source: 'body.json.ignored' },
        ],
      },
    },
    {
      id: 'delay',
      type: 'transform',
      position: { x: 0, y: 0 },
      data: { label: 'Wait', transform_mode: 'delay', extractors: [{ id: 'x3', variable: 'nope', source: 'x' }] },
    },
  ],
  edges: [],
  variables: [
    { id: 'w1', key: 'base', value: 'https://api' },
    { id: 'w2', key: 'counter', value: '3', type: 'persistent', rule: { type: 'increment', step: 1 } },
  ],
};

// The catalog itself is built in Rust (packages/app-logic/src/workflow); these tests cover
// what TypeScript does with it. workflowBridge.test.ts covers the glue.

describe('findWorkflowVariable / lookup', () => {
  it('prefers known values, then Start over workflow over extracted', () => {
    const d: WorkflowDefinition = {
      ...definition,
      variables: [{ id: 'w', key: 'token', value: 'default' }],
    };
    const groups = buildWorkflowVariableCatalog(d);
    assert.equal(findWorkflowVariable(groups, 'token')?.origin, 'workflow');
    assert.equal(findWorkflowVariable(groups, 'missing'), undefined);
    assert.deepEqual(listWorkflowVariableKeys(groups).sort(), ['token', 'user']);
  });

  it('feeds hover resolution before the environment', () => {
    const lookup = createWorkflowVariableLookup(buildWorkflowVariableCatalog(definition));
    const env = [{ key: 'token', value: 'env-token' }] as any;
    const res = resolveVariableHover('token', { workflow: lookup, variables: env });
    assert.equal(res.kind, 'workflow');
    if (res.kind === 'workflow') {
      assert.equal(res.workflow.pending, true);
      assert.equal(res.workflow.note, 'Filled when Login runs');
      assert.equal(describeWorkflowVariableSource(res.workflow), 'Extracted · Login');
    }
    const envRes = resolveVariableHover('other', { workflow: lookup, variables: { other: '1' } });
    assert.equal(envRes.kind, 'environment');
    if (envRes.kind === 'environment') assert.equal(envRes.meta.exists, true);
    assert.equal(resolveVariableHover('token', { variables: env }).kind, 'environment');
  });
});

describe('withExtraVariableKeys', () => {
  it('marks workflow variables as defined for highlighting', () => {
    const source = withExtraVariableKeys([{ key: 'host', value: 'h' }], ['token']);
    const tokens = tokenizeVariables('{{host}}/{{token}}/{{nope}}', source as any);
    assert.deepEqual(
      tokens.filter((t) => t.isVariable).map((t) => [t.name, t.isDefined]),
      [
        ['host', true],
        ['token', true],
        ['nope', false],
      ]
    );
  });

  it('returns the same source when nothing is missing, keeps existing values', () => {
    const rec = { a: '1' };
    assert.equal(withExtraVariableKeys(rec, ['a']), rec);
    assert.equal(withExtraVariableKeys(rec, undefined), rec);
    const merged = withExtraVariableKeys(rec, ['b']) as Map<string, string>;
    assert.equal(merged.get('a'), '1');
    assert.equal(merged.get('b'), '');
    const set = withExtraVariableKeys(new Set(['a']), ['b']) as Set<string>;
    assert.deepEqual([...set], ['a', 'b']);
  });
});

describe('variable edit helpers', () => {
  it('updates workflow and Start variables by id', () => {
    let d = updateWorkflowVariableItem(definition, {}, 'w1', { type: 'persistent' });
    assert.equal(d.variables?.[0].type, 'persistent');
    d = updateWorkflowVariableItem(d, {}, 'w2', { type: 'temporary' });
    assert.equal(d.variables?.[1].type, undefined);
    assert.equal(d.variables?.[1].rule, undefined, 'rule dropped with temporary');
    d = updateWorkflowVariableItem(d, { startNodeId: 's1' }, 'sv1', { value: 'carol' });
    assert.equal(d.nodes[0].data.variables?.[0].value, 'carol');
    assert.equal(definition.nodes[0].data.variables?.[0].value, 'alice', 'input not mutated');
  });

  it('adds and removes', () => {
    let d = addWorkflowVariableItem(definition, { startNodeId: 's1' }, 'new');
    assert.equal(d.nodes[0].data.variables?.length, 3);
    d = removeWorkflowVariableItem(d, { startNodeId: 's1' }, 'new');
    assert.equal(d.nodes[0].data.variables?.length, 2);
    d = addWorkflowVariableItem(d, {}, 'w3');
    assert.deepEqual(d.variables?.[2], { id: 'w3', key: '', value: '', enabled: true });
    assert.equal(addWorkflowVariableItem(definition, { startNodeId: 'missing' }, 'x'), definition);
  });
});
