import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISPLAY_SCRIPT,
  MAX_DISPLAY_ROWS,
  buildDisplayFormatPatch,
  buildDisplayRow,
  buildDisplayScriptOutput,
  createWorkflowDisplayApi,
  createWorkflowInputApi,
  executeDisplayScript,
  formatDisplayRowsText,
  formatDisplayValue,
  parseDisplayInputJson,
} from './workflowDisplayScript.ts';
import type {
  WorkflowDisplayRow,
  WorkflowExpressionContext,
  WorkflowNodeOutput,
} from './workflowExpressions.ts';

const loginOutput: WorkflowNodeOutput = {
  nodeId: 'n_login',
  protocol: 'http',
  status_code: 201,
  status_text: 'Created',
  body: { details: { code: 201, user: { id: 'u_1' } }, items: [{ id: 'a' }, { id: 'b' }] },
  body_text: '{"details":{"code":201,"user":{"id":"u_1"}},"items":[{"id":"a"},{"id":"b"}]}',
};

const ctx: WorkflowExpressionContext = {
  env: { EMAIL: 'qa@example.com', LOGIN: 'qa-login' },
  variables: {},
  nodes: { n_login: loginOutput },
  prev: loginOutput,
};

describe('workflowDisplayScript', () => {
  it('runs the documented example and returns label/value rows', async () => {
    const script = `
      const input = pm.workflow.input.json();
      pm.workflow.display.show('Email', pm.environment.get('EMAIL'));
      pm.workflow.display.show('Created Login', pm.environment.get('LOGIN'));
      pm.workflow.display.show('Status Code', input.details.code);
      pm.workflow.display.show('Status Code (path)', pm.workflow.input.get('details.code'));
    `;
    const result = await executeDisplayScript({ script, prevOutput: loginOutput, ctx });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.rows, [
      { label: 'Email', value: 'qa@example.com', kind: 'string' },
      { label: 'Created Login', value: 'qa-login', kind: 'string' },
      { label: 'Status Code', value: '201', kind: 'number' },
      { label: 'Status Code (path)', value: '201', kind: 'number' },
    ]);
  });

  it('shows objects as compact JSON and supports bracket paths, text() and defaults', async () => {
    const script = `
      pm.workflow.display.show('User', pm.workflow.input.get('details.user'));
      pm.workflow.display.show('Second', pm.workflow.input.get('items[1].id'));
      pm.workflow.display.show('Missing', pm.workflow.input.get('nope.deep', 'n/a'));
      pm.workflow.display.show('Length', pm.workflow.input.text().length);
    `;
    const result = await executeDisplayScript({ script, prevOutput: loginOutput, ctx });
    assert.deepEqual(
      result.rows.map((r) => [r.label, r.value]),
      [
        ['User', '{"id":"u_1"}'],
        ['Second', 'b'],
        ['Missing', 'n/a'],
        ['Length', String(loginOutput.body_text!.length)],
      ]
    );
  });

  it('keeps rows shown before a script error and reports the error', async () => {
    const script = `
      pm.workflow.display.show('Before', 1);
      throw new Error('boom');
    `;
    const result = await executeDisplayScript({ script, prevOutput: loginOutput, ctx });
    assert.equal(result.error, 'boom');
    assert.deepEqual(result.rows.map((r) => r.label), ['Before']);
    assert.equal(result.tests.length, 0, 'synthetic sandbox error test is filtered out');

    const output = buildDisplayScriptOutput('n_display', result);
    assert.equal(output.error, 'boom');
    assert.equal(output.status_text, 'Script error');
    assert.equal(output.display_rows?.length, 1);
  });

  it('clear() drops earlier rows and pm.workflow.variables still works', async () => {
    const script = `
      pm.workflow.display.show('Old', 1);
      pm.workflow.display.clear();
      pm.workflow.variables.set('seen', 'yes');
      pm.workflow.display.show('Seen', pm.workflow.variables.get('seen'));
    `;
    const result = await executeDisplayScript({ script, prevOutput: loginOutput, ctx });
    assert.deepEqual(result.rows, [{ label: 'Seen', value: 'yes', kind: 'string' }]);
    assert.deepEqual(result.workflowUpdates, { seen: 'yes' });
  });

  it('shows variables built from other variables with the references resolved', async () => {
    const nestedCtx: WorkflowExpressionContext = {
      env: { DOMAIN: 'harakirimail.com' },
      variables: {
        ITERATION: '7',
        EMAIL: 'testqa_bejo{{ITERATION}}@{{DOMAIN}}',
        LOGIN: '676849',
      },
      nodes: {},
    };
    const script = `
      pm.workflow.display.show('Email', pm.workflow.variables.get('EMAIL'));
      pm.workflow.display.show('Env Email', pm.environment.get('EMAIL'));
      pm.workflow.display.show('Login', pm.workflow.variables.get('LOGIN'));
      pm.workflow.display.show('Raw', pm.workflow.variables.toObject().EMAIL);
    `;
    const result = await executeDisplayScript({ script, prevOutput: loginOutput, ctx: nestedCtx });
    assert.equal(result.error, undefined);
    assert.deepEqual(
      result.rows.map((r) => [r.label, r.value]),
      [
        ['Email', 'testqa_bejo7@harakirimail.com'],
        ['Env Email', 'testqa_bejo7@harakirimail.com'],
        ['Login', '676849'],
        ['Raw', 'testqa_bejo{{ITERATION}}@{{DOMAIN}}'],
      ]
    );
    assert.deepEqual(result.localUpdates, {}, 'reading never writes the expanded value back');
  });

  it('returns no rows for an empty script', async () => {
    const result = await executeDisplayScript({ script: '   ', prevOutput: loginOutput, ctx });
    assert.deepEqual(result, { rows: [], logs: [], tests: [] });
  });

  it('formats values by type', () => {
    assert.equal(formatDisplayValue('x'), 'x');
    assert.equal(formatDisplayValue(0), '0');
    assert.equal(formatDisplayValue(false), 'false');
    assert.equal(formatDisplayValue(null), 'null');
    assert.equal(formatDisplayValue(undefined), 'undefined');
    assert.equal(formatDisplayValue([1, { a: 2 }]), '[1,{"a":2}]');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.equal(formatDisplayValue(cyclic), '[object Object]');
    assert.deepEqual(buildDisplayRow(undefined, null), { label: '', value: 'null', kind: 'null' });
  });

  it('show(value) with one argument adds an unlabeled row and the row count is capped', () => {
    const rows: WorkflowDisplayRow[] = [];
    const api = createWorkflowDisplayApi(rows);
    api.show('only value');
    assert.deepEqual(rows[0], { label: '', value: 'only value', kind: 'string' });
    for (let i = 0; i < MAX_DISPLAY_ROWS + 10; i++) api.show('n', i);
    assert.equal(rows.length, MAX_DISPLAY_ROWS);
  });

  it('parses string bodies and rejects non-JSON text in json() but not in get()', () => {
    assert.deepEqual(parseDisplayInputJson({ nodeId: 'a', body: '{"a":1}' }), { a: 1 });
    assert.deepEqual(parseDisplayInputJson({ nodeId: 'a', body_text: '[1]' }), [1]);
    assert.equal(parseDisplayInputJson({ nodeId: 'a', body: '' }), null);
    assert.equal(parseDisplayInputJson(undefined), null);

    const textInput = createWorkflowInputApi({ nodeId: 'a', body: 'plain text' });
    assert.throws(() => textInput.json(), /not valid JSON/);
    assert.equal(textInput.get('a.b', 'fallback'), 'fallback');
    assert.equal(textInput.text(), 'plain text');
  });

  it('builds a node output with text form of the rows', () => {
    const rows = [buildDisplayRow('Email', 'a@b.c'), buildDisplayRow('', 42)];
    assert.equal(formatDisplayRowsText(rows), 'Email: a@b.c\n42');
    const output = buildDisplayScriptOutput('n_display', { rows, tests: [] });
    assert.equal(output.source_port, 'display');
    assert.equal(output.status_text, '2 rows');
    assert.equal(output.body_text, 'Email: a@b.c\n42');
    assert.equal(output.error, undefined);
    assert.equal(output.tests, undefined);
  });

  it('seeds the starter script only when switching to custom without a script', async () => {
    assert.deepEqual(buildDisplayFormatPatch('custom', {}), {
      display_format: 'custom',
      display_script: DEFAULT_DISPLAY_SCRIPT,
    });
    assert.deepEqual(buildDisplayFormatPatch('custom', { display_script: 'x()' }), {
      display_format: 'custom',
    });
    assert.deepEqual(buildDisplayFormatPatch('json', {}), { display_format: 'json' });

    const result = await executeDisplayScript({
      script: DEFAULT_DISPLAY_SCRIPT,
      prevOutput: loginOutput,
      ctx,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.rows[0].label, 'Input');
    assert.equal(result.rows[0].kind, 'object');
  });
});
