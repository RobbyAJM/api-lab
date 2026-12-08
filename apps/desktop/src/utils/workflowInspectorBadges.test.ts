import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowNodeData } from '@api-lab/api-types';
import {
  countInputOverrides,
  countInputSubTabOverrides,
  countKeyValueOverrides,
  countScriptOverrides,
  countVarsAndAsserts,
  describeVarsAssertCount,
  getInspectorTabCounts,
  isAuthOverridden,
  isBodyOverridden,
} from './workflowInspectorBadges.ts';

const base = (patch: Partial<WorkflowNodeData> = {}): WorkflowNodeData => ({ label: 'n', ...patch });

describe('countKeyValueOverrides', () => {
  it('counts only rows with a key', () => {
    assert.equal(countKeyValueOverrides([['a', '1'], ['', 'x'], ['  ', 'y'], ['b', '', false]]), 2);
  });
  it('treats replace mode with no keyed rows as one override', () => {
    assert.equal(countKeyValueOverrides([], 'replace'), 1);
    assert.equal(countKeyValueOverrides(undefined, 'replace'), 1);
    assert.equal(countKeyValueOverrides(undefined, 'merge'), 0);
    assert.equal(countKeyValueOverrides([['a', '1']], 'replace'), 1);
  });
});

describe('body / auth whole overrides', () => {
  it('detects body overrides', () => {
    assert.equal(isBodyOverridden(base()), false);
    assert.equal(isBodyOverridden(base({ override_body_type: 'inherit' })), false);
    assert.equal(isBodyOverridden(base({ override_body_type: 'json' })), true);
    assert.equal(isBodyOverridden(base({ override_body: '{"a":1}' })), true);
    assert.equal(isBodyOverridden(base({ override_body: '   ' })), false);
    assert.equal(isBodyOverridden(base({ override_body_enabled: true })), true);
    assert.equal(
      isBodyOverridden(base({ multipart_bindings: [{ field_name: 'f', enabled: true }] })),
      true
    );
    assert.equal(isBodyOverridden(base({ binary_file_id: 'file-1' })), true);
  });
  it('detects auth overrides', () => {
    assert.equal(isAuthOverridden(base()), false);
    assert.equal(isAuthOverridden(base({ override_auth: { auth_type: 'inherit' } as any })), false);
    assert.equal(isAuthOverridden(base({ override_auth: { auth_type: 'bearer' } as any })), true);
  });
});

describe('countInputSubTabOverrides', () => {
  it('counts http sub-tabs; body and auth max out at 1', () => {
    const data = base({
      override_method: 'POST',
      override_url: 'https://x',
      override_timeout_ms: 0,
      override_query_params: [['q', '1'], ['p', '2']],
      override_path_variables: [['id', '7']],
      override_headers: [['X-A', '1']],
      override_body_type: 'json',
      override_body: '{}',
      override_auth: { auth_type: 'basic' } as any,
    });
    assert.deepEqual(countInputSubTabOverrides('http_request', data), {
      general: 3,
      params: 3,
      headers: 1,
      body: 1,
      auth: 1,
    });
    assert.equal(countInputOverrides('http_request', data), 9);
  });

  it('counts grpc sub-tabs', () => {
    const data = base({
      override_server_address: 'host:1',
      override_use_tls: false,
      override_metadata: [['k', 'v']],
      override_payload: '{"a":1}',
    });
    assert.deepEqual(countInputSubTabOverrides('grpc_unary', data), {
      general: 2,
      params: 0,
      headers: 1,
      body: 1,
      auth: 0,
    });
    assert.equal(countInputSubTabOverrides('grpc_stream', base({ override_use_tls: null })).general, 0);
  });

  it('counts fix connection overrides under general', () => {
    const data = base({ override_fix_host: 'h', override_fix_port: '', override_sender_comp_id: 'S' });
    assert.equal(countInputSubTabOverrides('fix_session', data).general, 2);
    assert.equal(countInputOverrides('fix_session', data), 2);
  });

  it('returns zeros for nodes without inputs', () => {
    assert.equal(countInputOverrides('transform', base({ override_url: 'x' })), 0);
  });
});

describe('scripts / vars & asserts', () => {
  it('counts script overrides', () => {
    assert.equal(countScriptOverrides(base()), 0);
    assert.equal(countScriptOverrides(base({ pre_script_mode: 'inherit', post_script_mode: 'replace' as any })), 1);
  });

  it('counts extractors and assertions', () => {
    const data = base({
      extractors: [
        { id: '1', variable: 'token', source: 'body.json.token' },
        { id: '2', variable: '', source: '' },
      ],
      rules: [{ id: 'r', target: 'status_code', operator: 'equals', expected: '200' }],
      assertion_script: 'pm.test()',
    });
    assert.deepEqual(countVarsAndAsserts('http_request', data), { variables: 1, assertions: 2 });
    // Condition nodes have no extractor section.
    assert.deepEqual(countVarsAndAsserts('condition', data), { variables: 0, assertions: 2 });
    assert.equal(describeVarsAssertCount({ variables: 1, assertions: 2 }), '1 variable, 2 assertions');
  });

  it('builds tab counts and omits zero tabs', () => {
    assert.deepEqual(getInspectorTabCounts('http_request', base()), {});
    assert.deepEqual(
      getInspectorTabCounts(
        'http_request',
        base({
          override_url: 'x',
          pre_script_mode: 'replace' as any,
          rules: [{ id: 'r', target: 't', operator: 'exists' }],
        })
      ),
      { inputs: 1, scripts: 1, assert: 1 }
    );
  });
});
