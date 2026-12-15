import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAssertionRule, evaluateAssertions } from './workflowAssertions.ts';
import type { WorkflowExpressionContext, WorkflowNodeOutput } from './workflowExpressions.ts';

describe('workflowAssertions', () => {
  it('evaluates HTTP, gRPC, and FIX assertion operators with variable interpolation', () => {
    const httpOutput: WorkflowNodeOutput = {
      nodeId: 'n1',
      protocol: 'http',
      status_code: 201,
      response_time_ms: 85,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: { id: 'usr_42', tags: ['kyc', 'verified'], score: 92 },
      body_text: '{"id":"usr_42","tags":["kyc","verified"],"score":92}',
    };

    const ctx: WorkflowExpressionContext = {
      env: { EXPECTED_ID: 'usr_42' },
      variables: {},
      nodes: { n1: httpOutput },
      prev: httpOutput,
    };

    assert.equal(
      evaluateAssertionRule({ id: '1', target: 'status_code', operator: 'in_list', expected: '200, 201' }, ctx).passed,
      true
    );
    assert.equal(
      evaluateAssertionRule({ id: '2', target: 'body.json.id', operator: 'equals', expected: '{{EXPECTED_ID}}' }, ctx).passed,
      true
    );
    assert.equal(
      evaluateAssertionRule({ id: '3', target: 'body.json.score', operator: 'gte', expected: '90' }, ctx).passed,
      true
    );
    assert.equal(
      evaluateAssertionRule({ id: '4', target: 'body.json.tags', operator: 'length_eq', expected: '2' }, ctx).passed,
      true
    );
    assert.equal(
      evaluateAssertionRule({ id: '5', target: 'header.content-type', operator: 'contains', expected: 'application/json' }, ctx).passed,
      true
    );
    assert.equal(
      evaluateAssertionRule({ id: '6', target: 'response_time_ms', operator: 'lt', expected: '50' }, ctx).passed,
      false
    );
  });

  it('fails a rule whose expected value expands past the size limit instead of throwing', () => {
    const variables: Record<string, string> = { V0: 'x' };
    for (let i = 1; i <= 8; i++) variables[`V${i}`] = `{{V${i - 1}}}`.repeat(20);
    const ctx: WorkflowExpressionContext = { env: {}, variables, nodes: {} };
    const result = evaluateAssertionRule({ id: 'big', target: 'V0', operator: 'equals', expected: '{{V8}}' }, ctx);
    assert.equal(result.passed, false);
    assert.match(result.error ?? '', /larger than/);
  });

  it('supports FIX tag assertions and pm.test() JS assertion scripts', async () => {
    const fixOutput: WorkflowNodeOutput = {
      nodeId: 'fix1',
      protocol: 'fix',
      fix_message: {
        direction: 'in',
        raw: '35=8|150=2|39=2|55=XAUUSD|31=3650.10',
        fields: [
          ['35', '8'],
          ['150', '2'],
          ['39', '2'],
          ['55', 'XAUUSD'],
          ['31', '3650.10'],
        ],
        message_type: '8',
        is_admin: false,
        timestamp: '2026-12-01T00:00:00Z',
      },
    };

    const ctx: WorkflowExpressionContext = {
      env: {},
      variables: {},
      nodes: { fix1: fixOutput },
      prev: fixOutput,
    };

    const evaluation = await evaluateAssertions(
      [
        { id: 'r1', name: 'Execution Report', target: 'msg_type', operator: 'equals', expected: '8' },
        { id: 'r2', name: 'Fill price > 3600', target: 'tag.31', operator: 'gt', expected: '3600' },
      ],
      fixOutput,
      ctx,
      {
        script: `
          const parsed = pm.response.json();
          pm.test('FIX msg type is 8', () => {
            pm.expect(parsed.message_type).to.equal('8');
          });
          pm.variables.set('last_fix_type', parsed.message_type);
        `,
      }
    );

    assert.equal(evaluation.passed, true);
    assert.equal(evaluation.results.length, 3);
    assert.equal(evaluation.updatedVariables.last_fix_type, '8');
  });
});
