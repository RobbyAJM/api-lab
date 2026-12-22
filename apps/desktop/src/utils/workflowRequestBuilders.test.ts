import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint, WorkflowNode } from '@api-lab/api-types';
import {
  buildWorkflowFixConnectRequest,
  buildWorkflowGrpcRequest,
  buildWorkflowHttpRequest,
  countNodeOverrides,
  finalizeWorkflowGrpcRequest,
  finalizeWorkflowHttpRequest,
  resolveEffectivePostScript,
  resolveEffectivePreScript,
  resolveEffectiveBeforeResponseScript,
} from './workflowRequestBuilders.ts';
import type { WorkflowExpressionContext } from './workflowExpressions.ts';

function makeEndpoint(protocol: Endpoint['protocol'], config: Record<string, any>): Endpoint {
  return {
    id: 'ep-1',
    collection_id: 'col-1',
    name: 'Test Endpoint',
    protocol,
    config,
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

const baseCtx: WorkflowExpressionContext = {
  env: { API_HOST: 'https://env.example.com', TOKEN: 'env_tok' },
  variables: { user_id: '42', custom_tok: 'wf_tok' },
  nodes: {},
};

describe('workflowRequestBuilders (overrides & scripts)', () => {
  it('applies full HTTP overrides: method, URL, path vars, query params (merge/replace), headers (case-insensitive merge/disable/replace), body, auth, timeout', () => {
    const endpoint = makeEndpoint('http', {
      method: 'GET',
      url: '{{API_HOST}}/users/:id',
      path_variables: [['id', '1', '', true]],
      query_params: [
        ['page', '1', '', true],
        ['debug', 'true', '', true],
      ],
      headers: {
        Authorization: 'Bearer {{TOKEN}}',
        'X-Client': 'base-client',
        'X-Drop-Me': 'yes',
      },
      body_type: 'json',
      body: '{"source":"endpoint"}',
      auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
    });

    const mergeNode: WorkflowNode = {
      id: 'n1',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: {
        label: 'Override Step',
        endpoint_id: endpoint.id,
        override_method: 'PATCH',
        override_path_variables: [['id', '{{user_id}}', true]],
        override_query_params_mode: 'merge',
        override_query_params: [
          ['page', '9', true],
          ['debug', '', false], // suppress inherited debug param
          ['lang', 'en', true],
        ],
        override_headers_mode: 'merge',
        override_headers: [
          ['authorization', 'Bearer {{custom_tok}}', true], // case-insensitive override
          ['x-drop-me', '', false], // suppress inherited header
          ['X-Workflow', 'v2', true],
        ],
        override_body_type: 'json',
        override_body: '{"userId":"{{user_id}}"}',
        override_body_enabled: true,
        override_auth: { auth_type: 'none' },
        override_timeout_ms: 8500,
      },
    };

    const req = buildWorkflowHttpRequest(
      mergeNode,
      {
        endpoint,
        collection: {
          id: 'col-1',
          workspace_id: 'ws-1',
          name: 'Col',
          settings: { auth: { auth_type: 'bearer', token: 'collection-secret' } },
          sort_order: 0,
          created_at: '',
          updated_at: '',
        },
      },
      baseCtx,
      {}
    );

    assert.equal(req.method, 'PATCH');
    assert.equal(req.url, 'https://env.example.com/users/42');
    assert.deepEqual(req.query_params, [
      ['page', '9'],
      ['lang', 'en'],
    ]);
    assert.equal(req.headers['authorization'], 'Bearer wf_tok');
    assert.equal(req.headers['Authorization'], undefined);
    assert.equal(req.headers['X-Client'], 'base-client');
    assert.equal(req.headers['X-Drop-Me'], undefined);
    assert.equal(req.headers['X-Workflow'], 'v2');
    assert.equal(req.body, '{"userId":"42"}');
    // Explicit override_auth='none' must NOT fall back to collection bearer auth
    assert.equal(req.auth?.auth_type, 'none');
    assert.equal(req.timeout_ms, 8500);

    // Replace mode wipes inherited headers and query params
    const replaceNode: WorkflowNode = {
      ...mergeNode,
      data: {
        ...mergeNode.data,
        override_headers_mode: 'replace',
        override_headers: [['X-Only', '1', true]],
        override_query_params_mode: 'replace',
        override_query_params: [['only', 'yes', true]],
        override_body: '',
        override_body_enabled: true,
      },
    };
    const replaced = buildWorkflowHttpRequest(replaceNode, { endpoint }, baseCtx, {});
    assert.deepEqual(replaced.headers, { 'X-Only': '1' });
    assert.deepEqual(replaced.query_params, [['only', 'yes']]);
    assert.equal(replaced.body, '');
  });

  it('builds standalone ad-hoc HTTP requests when no bound endpoint exists', () => {
    const standaloneNode: WorkflowNode = {
      id: 'n_adhoc',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: {
        label: 'Echo',
        override_method: 'POST',
        override_url: '{{API_HOST}}/echo',
        override_headers: [['Content-Type', 'application/json', true]],
        override_body_type: 'json',
        override_body: '{"hello":"{{user_id}}"}',
        override_body_enabled: true,
      },
    };

    const req = buildWorkflowHttpRequest(standaloneNode, null, baseCtx, {});
    assert.equal(req.method, 'POST');
    assert.equal(req.url, 'https://env.example.com/echo');
    assert.equal(req.headers['Content-Type'], 'application/json');
    assert.equal(req.body, '{"hello":"42"}');
  });

  it('applies gRPC server, TLS, metadata (merge/replace), payload, and auth overrides', () => {
    const endpoint = makeEndpoint('grpc', {
      server_address: 'localhost:50051',
      service: 'orders.OrderService',
      method: 'CreateOrder',
      use_tls: false,
      metadata: { 'x-base': '1', 'x-remove': '2' },
      payload: { orig: true },
    });

    const node: WorkflowNode = {
      id: 'n_grpc',
      type: 'grpc_unary',
      position: { x: 0, y: 0 },
      data: {
        label: 'Create Order',
        endpoint_id: endpoint.id,
        override_server_address: 'grpc.prod.internal:443',
        override_use_tls: true,
        override_metadata_mode: 'merge',
        override_metadata: [
          ['x-remove', '', false],
          ['authorization', 'Bearer {{custom_tok}}', true],
        ],
        override_payload: '{"userId":"{{user_id}}"}',
        override_timeout_ms: 12000,
      },
    };

    const req = buildWorkflowGrpcRequest(node, { endpoint }, baseCtx);
    assert.equal(req.server_address, 'grpc.prod.internal:443');
    assert.equal(req.use_tls, true);
    assert.equal(req.metadata['x-base'], '1');
    assert.equal(req.metadata['x-remove'], undefined);
    assert.equal(req.metadata['authorization'], 'Bearer wf_tok');
    assert.deepEqual(req.payload, { userId: '42' });
    assert.equal(req.timeout_ms, 12000);
  });

  it('applies FIX connection overrides cleanly', () => {
    const endpoint = makeEndpoint('fix', {
      host: '127.0.0.1',
      port: '9876',
      begin_string: 'FIX.4.4',
      sender_comp_id: 'ORIG_SND',
      target_comp_id: 'ORIG_TGT',
    });

    const node: WorkflowNode = {
      id: 'n_fix',
      type: 'fix_session',
      position: { x: 0, y: 0 },
      data: {
        label: 'FIX Override',
        endpoint_id: endpoint.id,
        override_fix_host: '10.0.0.5',
        override_fix_port: '9999',
        override_sender_comp_id: 'WF_SND_{{user_id}}',
        override_target_comp_id: 'WF_TGT',
      },
    };

    const req = buildWorkflowFixConnectRequest({ endpoint }, baseCtx, node);
    assert.equal(req.host, '10.0.0.5');
    assert.equal(req.port, '9999');
    assert.equal(req.sender_comp_id, 'WF_SND_42');
    assert.equal(req.target_comp_id, 'WF_TGT');
  });

  it('resolves pre and post scripts accurately across inherit, override, append, and disable modes', () => {
    const endpointCfg = {
      pre_request_script: 'console.log("base-pre");',
      post_request_script: 'console.log("base-post-legacy");',
    };
    const mk = (patch: Partial<WorkflowNode['data']>): WorkflowNode => ({
      id: 'n',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: { label: 'Req', ...patch },
    });

    assert.equal(resolveEffectivePreScript(mk({}), endpointCfg), 'console.log("base-pre");');
    assert.equal(resolveEffectivePostScript(mk({}), endpointCfg), 'console.log("base-post-legacy");');

    assert.equal(
      resolveEffectivePreScript(
        mk({ pre_script_mode: 'override', override_pre_script: 'console.log("custom-pre");' }),
        endpointCfg
      ),
      'console.log("custom-pre");'
    );
    assert.equal(
      resolveEffectivePostScript(
        mk({ post_script_mode: 'append', override_post_script: 'console.log("extra-post");' }),
        endpointCfg
      ),
      'console.log("base-post-legacy");\n\nconsole.log("extra-post");'
    );
    assert.equal(
      resolveEffectivePreScript(mk({ pre_script_mode: 'disable' }), endpointCfg),
      ''
    );
    assert.equal(
      resolveEffectivePostScript(mk({ post_script_mode: 'disable' }), endpointCfg),
      ''
    );

    const brCfg = { before_response_script: 'pm.response.setBody("base");' };
    assert.equal(resolveEffectiveBeforeResponseScript(mk({}), brCfg), 'pm.response.setBody("base");');
    assert.equal(
      resolveEffectiveBeforeResponseScript(
        mk({ before_response_script_mode: 'append', override_before_response_script: 'console.log(1);' }),
        brCfg
      ),
      'pm.response.setBody("base");' + String.fromCharCode(10, 10) + 'console.log(1);'
    );
    assert.equal(
      resolveEffectiveBeforeResponseScript(mk({ before_response_script_mode: 'disable' }), brCfg),
      ''
    );
  });

  it('counts active overrides accurately for Additional settings (N)', () => {
    const cleanNode: WorkflowNode = {
      id: 'n0',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: { label: 'Clean' },
    };
    assert.equal(countNodeOverrides(cleanNode), 0);

    const richNode: WorkflowNode = {
      id: 'n1',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: {
        label: 'Rich',
        override_method: 'POST',
        override_headers: [['X-A', '1', true]],
        override_body_type: 'json',
        override_body: '{}',
        pre_script_mode: 'override',
        override_pre_script: '// pre',
        post_script_mode: 'disable',
      },
    };
    // method + headers + body + pre_script + post_script = 5
    assert.equal(countNodeOverrides(richNode), 5);
  });

  it('supports two-stage HTTP assembly (interpolate: false) and post-pre-script finalization including multipart safety', () => {
    const endpoint = makeEndpoint('http', {
      method: 'POST',
      url: '{{API_HOST}}/orders/{{IDEMPOTENCY_KEY}}',
      query_params: [['idem', '{{IDEMPOTENCY_KEY}}', '', true]],
      headers: {
        'Idempotency-Key': '{{IDEMPOTENCY_KEY}}',
        'X-Static': 'ok',
      },
      body_type: 'json',
      body: '{"idempotencyKey":"{{IDEMPOTENCY_KEY}}","user":"{{user_id}}"}',
      auth: { auth_type: 'bearer', token: '{{TOKEN}}' },
    });

    const node: WorkflowNode = {
      id: 'n_idem',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: { label: 'Create Order', endpoint_id: endpoint.id },
    };

    const preCtx: WorkflowExpressionContext = {
      env: { API_HOST: 'https://env.example.com', IDEMPOTENCY_KEY: 'stale-old-key', TOKEN: 'env_tok' },
      variables: { user_id: '42' },
      nodes: {},
    };

    const rawReq = buildWorkflowHttpRequest(node, { endpoint }, preCtx, {}, [], {
      interpolate: false,
    });
    // Placeholders MUST remain intact prior to pre-request hook execution
    assert.equal(rawReq.url, '{{API_HOST}}/orders/{{IDEMPOTENCY_KEY}}');
    assert.equal(rawReq.headers['Idempotency-Key'], '{{IDEMPOTENCY_KEY}}');
    assert.deepEqual(rawReq.query_params, [['idem', '{{IDEMPOTENCY_KEY}}']]);
    assert.equal(rawReq.body, '{"idempotencyKey":"{{IDEMPOTENCY_KEY}}","user":"{{user_id}}"}');
    assert.equal(rawReq.auth?.token, '{{TOKEN}}');

    // Simulate pre-request hook generating a brand new IDEMPOTENCY_KEY and mutating a header
    rawReq.headers['X-From-Hook'] = 'hook-{{IDEMPOTENCY_KEY}}';
    const postPreCtx: WorkflowExpressionContext = {
      ...preCtx,
      variables: { ...preCtx.variables, IDEMPOTENCY_KEY: 'fresh-uuid-777' },
    };
    const finalReq = finalizeWorkflowHttpRequest(rawReq, postPreCtx);
    assert.equal(finalReq.url, 'https://env.example.com/orders/fresh-uuid-777');
    assert.equal(finalReq.headers['Idempotency-Key'], 'fresh-uuid-777');
    assert.equal(finalReq.headers['X-From-Hook'], 'hook-fresh-uuid-777');
    assert.deepEqual(finalReq.query_params, [['idem', 'fresh-uuid-777']]);
    assert.equal(finalReq.body, '{"idempotencyKey":"fresh-uuid-777","user":"42"}');
    assert.equal(finalReq.auth?.token, 'env_tok');

    // Built-ins are generated here too, so the step shows the request it sent.
    const generated = finalizeWorkflowHttpRequest(
      { ...rawReq, url: '{{API_HOST}}/{{$guid}}', body: '{{req_id}}' },
      { ...postPreCtx, variables: { ...postPreCtx.variables, req_id: 'r-{{$timestamp}}' } }
    );
    assert.match(generated.url, /^https:\/\/env\.example\.com\/[0-9a-f-]{36}$/);
    assert.match(generated.body ?? '', /^r-\d{10}$/);

    // Multipart finalization interpolates text values while keeping Base64 file blobs untouched
    const rawBlob = 'aGVsbG8te3tJREVNUH19';
    const mpEndpoint = makeEndpoint('http', {
      method: 'POST',
      url: '{{API_HOST}}/upload',
      body_type: 'multipart',
      body: JSON.stringify([{ name: 'note', value: 'key={{IDEMPOTENCY_KEY}}', enabled: true }]),
    });
    const mpNode: WorkflowNode = {
      id: 'n_mp',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: {
        label: 'Upload',
        endpoint_id: mpEndpoint.id,
        multipart_bindings: [{ field_name: 'doc', workflow_file_id: 'f1', enabled: true }],
      },
    };
    const rawMp = buildWorkflowHttpRequest(
      mpNode,
      { endpoint: mpEndpoint },
      preCtx,
      { f1: { id: 'f1', name: 'ktp.png', content_type: 'image/png', base64: rawBlob } },
      [],
      { interpolate: false }
    );
    const finalMp = finalizeWorkflowHttpRequest(rawMp, postPreCtx);
    const parts = JSON.parse(finalMp.body || '[]');
    assert.equal(parts.find((p: any) => p.name === 'note')?.value, 'key=fresh-uuid-777');
    assert.equal(parts.find((p: any) => p.name === 'doc')?.data, rawBlob);
  });

  it('supports two-stage gRPC assembly (interpolate: false) and post-pre-script finalization', () => {
    const endpoint = makeEndpoint('grpc', {
      server_address: '{{GRPC_HOST}}',
      service: 'orders.OrderService',
      method: 'CreateOrder',
      metadata: { 'x-idempotency-key': '{{IDEMPOTENCY_KEY}}' },
      // Unquoted template value (valid only after interpolation)
      payload: '{"idempotencyKey":"{{IDEMPOTENCY_KEY}}","qty":{{QTY}}}',
    });
    const node: WorkflowNode = {
      id: 'n_grpc_2stage',
      type: 'grpc_unary',
      position: { x: 0, y: 0 },
      data: { label: 'gRPC Order', endpoint_id: endpoint.id },
    };
    const preCtx: WorkflowExpressionContext = {
      env: { GRPC_HOST: 'grpc.prod.internal:443', IDEMPOTENCY_KEY: 'old-grpc-key', QTY: '5' },
      variables: {},
      nodes: {},
    };

    const rawGrpc = buildWorkflowGrpcRequest(node, { endpoint }, preCtx, { interpolate: false });
    assert.equal(rawGrpc.server_address, '{{GRPC_HOST}}');
    assert.equal(rawGrpc.metadata['x-idempotency-key'], '{{IDEMPOTENCY_KEY}}');
    assert.equal(typeof rawGrpc.payload, 'string');

    const postPreCtx: WorkflowExpressionContext = {
      ...preCtx,
      variables: { IDEMPOTENCY_KEY: 'new-grpc-uuid-888' },
    };
    const finalGrpc = finalizeWorkflowGrpcRequest(rawGrpc, postPreCtx);
    assert.equal(finalGrpc.server_address, 'grpc.prod.internal:443');
    assert.equal(finalGrpc.use_tls, true);
    assert.equal(finalGrpc.metadata['x-idempotency-key'], 'new-grpc-uuid-888');
    assert.deepEqual(finalGrpc.payload, { idempotencyKey: 'new-grpc-uuid-888', qty: 5 });
  });
});
