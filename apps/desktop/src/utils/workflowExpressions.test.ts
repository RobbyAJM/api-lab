import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKFLOW_TEMPLATE_MAX_NESTED_CHARS,
  expandWorkflowVariables,
  extractVariablesFromOutput,
  getPathValue,
  interpolateWorkflowTemplate,
  resolveFixTagValue,
  resolveWorkflowValue,
  type WorkflowExpressionContext,
  type WorkflowNodeOutput,
} from './workflowExpressions.ts';

describe('workflowExpressions', () => {
  it('resolves nested dot and bracket paths on JSON payloads', () => {
    const data = {
      user: {
        id: 'usr_99',
        roles: ['member', { code: 'KYC_VERIFIED' }],
      },
    };
    assert.equal(getPathValue(data, 'user.id'), 'usr_99');
    assert.equal(getPathValue(data, 'user.roles[0]'), 'member');
    assert.equal(getPathValue(data, 'user.roles[1].code'), 'KYC_VERIFIED');
    assert.equal(getPathValue(data, 'user.missing.path'), undefined);
  });

  it('resolves FIX tags including repeating group occurrences', () => {
    const fixMsg = {
      direction: 'in' as const,
      raw: '8=FIX.4.4|35=W|55=XAUUSD|269=0|270=3649.26|269=1|270=3649.39|',
      fields: [
        ['8', 'FIX.4.4'],
        ['35', 'W'],
        ['55', 'XAUUSD'],
        ['269', '0'],
        ['270', '3649.26'],
        ['269', '1'],
        ['270', '3649.39'],
      ] as [string, string][],
      message_type: 'W',
      sequence_number: 12,
      is_admin: false,
      timestamp: '2026-12-01T00:00:00Z',
    };

    assert.equal(resolveFixTagValue(fixMsg, '55'), 'XAUUSD');
    assert.equal(resolveFixTagValue(fixMsg, '270'), '3649.26');
    assert.equal(resolveFixTagValue(fixMsg, '270[0]'), '3649.26');
    assert.equal(resolveFixTagValue(fixMsg, '270[1]'), '3649.39');
    assert.equal(resolveFixTagValue(fixMsg, '270[2]'), undefined);
  });

  it('interpolates environment, workflow vars, upstream node outputs, and FIX/gRPC triggers', () => {
    const regOutput: WorkflowNodeOutput = {
      nodeId: 'step_reg',
      protocol: 'http',
      status_code: 201,
      headers: { 'X-Session-Token': 'tok_abc123' },
      body: { data: { user_id: 'u_77' } },
      body_text: '{"data":{"user_id":"u_77"}}',
    };

    const fixOutput: WorkflowNodeOutput = {
      nodeId: 'md_feed',
      protocol: 'fix',
      fix_message: {
        direction: 'in',
        raw: '35=W|55=XAUUSD|270=3649.26',
        fields: [
          ['35', 'W'],
          ['55', 'XAUUSD'],
          ['270', '3649.26'],
        ],
        message_type: 'W',
        is_admin: false,
        timestamp: '2026-12-01T00:00:00Z',
      },
    };

    const ctx: WorkflowExpressionContext = {
      env: { BASE_URL: 'https://staging.example.com' },
      variables: { env_tag: 'qa' },
      nodes: { step_reg: regOutput, md_feed: fixOutput },
      prev: regOutput,
      trigger: fixOutput,
    };

    assert.equal(
      interpolateWorkflowTemplate(
        '{{BASE_URL}}/users/{{nodes.step_reg.body.json.data.user_id}}?sym={{trigger.tag.55}}&px={{trigger.tag.270}}',
        ctx
      ),
      'https://staging.example.com/users/u_77?sym=XAUUSD&px=3649.26'
    );
    assert.equal(resolveWorkflowValue('nodes.step_reg.header.x-session-token', ctx), 'tok_abc123');

    const extracted = extractVariablesFromOutput(
      [
        { id: '1', variable: 'userId', source: 'body.json.data.user_id' },
        { id: '2', variable: 'sessionToken', source: 'header.x-session-token' },
      ],
      regOutput,
      ctx
    );
    assert.deepEqual(extracted, { userId: 'u_77', sessionToken: 'tok_abc123' });
  });

  it('expands variables whose values reference other variables', () => {
    const ctx: WorkflowExpressionContext = {
      env: { BASE: 'https://api.test', API: '{{BASE}}/v1' },
      variables: {
        ITERATION: '42',
        PHONE: '+6281269691256{{ITERATION}}',
        CONTACT: '{{PHONE}} / {{EMAIL}}',
        EMAIL: 'qa_{{ITERATION}}@mail.test',
        SELF: 'a{{SELF}}',
        PING: '{{PONG}}',
        PONG: '{{PING}}',
      },
      nodes: {},
    };
    assert.equal(interpolateWorkflowTemplate('{{PHONE}}', ctx), '+628126969125642');
    assert.equal(
      interpolateWorkflowTemplate('{{CONTACT}}', ctx),
      '+628126969125642 / qa_42@mail.test'
    );
    assert.equal(interpolateWorkflowTemplate('{{env.API}}/users', ctx), 'https://api.test/v1/users');
    // Cycles stop at the repeated reference instead of recursing forever.
    assert.equal(interpolateWorkflowTemplate('{{SELF}}', ctx), 'a{{SELF}}');
    assert.equal(interpolateWorkflowTemplate('{{PING}}', ctx), '{{PING}}');
    // Unknown nested references stay literal.
    assert.equal(
      interpolateWorkflowTemplate('{{X}}', { ...ctx, variables: { X: 'id-{{MISSING}}' } }),
      'id-{{MISSING}}'
    );
  });

  it('stops nested expansion that grows past the size limit', () => {
    // Each variable repeats the previous one 20 times: 20^8 characters within the depth limit.
    const variables: Record<string, string> = { V0: 'x' };
    for (let i = 1; i <= 8; i++) variables[`V${i}`] = `{{V${i - 1}}}`.repeat(20);
    const ctx: WorkflowExpressionContext = { env: {}, variables, nodes: {} };
    assert.throws(() => interpolateWorkflowTemplate('{{V8}}', ctx), /larger than/);
    assert.throws(() => expandWorkflowVariables(variables.V8, variables, 'V8'), /larger than/);
    // Ordinary nesting below the limit still expands.
    assert.equal(interpolateWorkflowTemplate('{{V2}}', ctx), 'x'.repeat(400));
  });

  it('does not count a large value resolved directly from the template', () => {
    const big = 'x'.repeat(WORKFLOW_TEMPLATE_MAX_NESTED_CHARS + 1);
    const ctx: WorkflowExpressionContext = { env: {}, variables: { BODY: big }, nodes: {} };
    assert.equal(interpolateWorkflowTemplate('{{BODY}}', ctx).length, big.length);
  });

  it('flat-map expansion reads plain names such as trigger and prev from the map', () => {
    const variables = { trigger: 'manual', prev: 'p{{N}}', N: '1', 'loop.index': '0' };
    assert.equal(
      expandWorkflowVariables('{{trigger}}-{{ prev }}-{{var.N}}-{{env.N}}-{{loop.index}}-{{TRIGGER}}', variables),
      'manual-p1-1-1-0-manual'
    );
  });
});
