import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  Endpoint,
  FixSessionEvent,
  GrpcExecutionRequest,
  HttpExecutionRequest,
  WorkflowDefinition,
} from '@api-lab/api-types';
import {
  executeWorkflow,
  type WorkflowExecutorAdapter,
  type WorkflowRuntimeEvent,
} from './workflowRunner.ts';
import {
  DECRYPT_RESPONSE_SNIPPET_CODE,
  ENCRYPT_BODY_SNIPPET_CODE,
  SIGN_QUERY_SNIPPET_CODE,
} from './scriptCryptoSnippets.ts';

function makeEndpoint(id: string, protocol: Endpoint['protocol'], config: Record<string, any>): Endpoint {
  return {
    id,
    collection_id: 'col-1',
    name: id,
    protocol,
    config,
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

describe('workflowRunner', () => {
  it('runs a multi-step registration workflow with 512 KB blob multipart upload, gRPC finalization, and assertions', async () => {
    const httpCalls: HttpExecutionRequest[] = [];
    const grpcCalls: GrpcExecutionRequest[] = [];
    const events: WorkflowRuntimeEvent[] = [];

    const endpoints: Record<string, Endpoint> = {
      ep_register: makeEndpoint('ep_register', 'http', {
        method: 'POST',
        url: '{{API_URL}}/register',
        body_type: 'json',
        body: '{"email":"alice@example.com"}',
      }),
      ep_upload: makeEndpoint('ep_upload', 'http', {
        method: 'POST',
        url: '{{API_URL}}/register/{{user_id}}/upload',
        headers: { Authorization: 'Bearer {{reg_token}}' },
        body_type: 'multipart',
        body: '[]',
      }),
      ep_finalize: makeEndpoint('ep_finalize', 'grpc', {
        server_address: 'localhost:50051',
        service: 'kyc.KycService',
        method: 'Finalize',
        stream_type: 'unary',
        payload: { userId: '{{user_id}}', docId: '{{doc_id}}' },
      }),
    };

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async (fileId) => ({
        id: fileId,
        name: 'ktp.png',
        content_type: 'image/png',
        base64: Buffer.from('fake-kyc-image').toString('base64'),
      }),
      executeHttp: async (req) => {
        httpCalls.push(req);
        if (req.url.endsWith('/register')) {
          return {
            status_code: 201,
            status_text: 'Created',
            response_time_ms: 25,
            response_size_bytes: 64,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user_id: 'usr_100', token: 'jwt_xyz' }),
          };
        }
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 40,
          response_size_bytes: 32,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ document_id: 'doc_555', accepted: true }),
        };
      },
      executeGrpcUnary: async (req) => {
        grpcCalls.push(req);
        return {
          status_code: 0,
          status_message: 'OK',
          response_time_ms: 18,
          response_size_bytes: 28,
          metadata: {},
          body: { verified: true, userId: req.payload.userId },
        };
      },
      startGrpcStream: async () => {
        throw new Error('unused');
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async () => {
        throw new Error('unused');
      },
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 'n_start', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'n_reg',
          type: 'http_request',
          position: { x: 200, y: 0 },
          data: {
            label: 'Register Account',
            endpoint_id: 'ep_register',
            extractors: [
              { id: 'x1', variable: 'user_id', source: 'body.json.user_id' },
              { id: 'x2', variable: 'reg_token', source: 'body.json.token' },
            ],
            rules: [
              { id: 'a1', name: 'Created 201', target: 'status_code', operator: 'equals', expected: '201' },
            ],
          },
        },
        {
          id: 'n_file',
          type: 'file_asset',
          position: { x: 200, y: 200 },
          data: { label: 'KTP Image', workflow_file_id: 'file_ktp', file_name: 'ktp.png' },
        },
        {
          id: 'n_upload',
          type: 'http_request',
          position: { x: 450, y: 0 },
          data: {
            label: 'Upload KTP',
            endpoint_id: 'ep_upload',
            multipart_bindings: [
              { field_name: 'document', workflow_file_id: 'file_ktp', enabled: true },
              { field_name: 'doc_type', text_value: 'KTP', enabled: true },
            ],
            extractors: [{ id: 'x3', variable: 'doc_id', source: 'body.json.document_id' }],
            rules: [{ id: 'a2', target: 'body.json.accepted', operator: 'equals', expected: 'true' }],
          },
        },
        {
          id: 'n_grpc',
          type: 'grpc_unary',
          position: { x: 700, y: 0 },
          data: {
            label: 'Finalize KYC',
            endpoint_id: 'ep_finalize',
            rules: [
              { id: 'a3', target: 'status_code', operator: 'equals', expected: '0' },
              { id: 'a4', target: 'body.verified', operator: 'equals', expected: 'true' },
            ],
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'n_start', target: 'n_reg', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'n_reg', target: 'n_upload', sourceHandle: 'success', targetHandle: 'in' },
        { id: 'e3', source: 'n_file', target: 'n_upload', sourceHandle: 'file', targetHandle: 'file' },
        { id: 'e4', source: 'n_upload', target: 'n_grpc', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };

    const controller = new AbortController();
    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: { API_URL: 'https://api.staging.local' },
      adapter,
      signal: controller.signal,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(res.status, 'passed');
    assert.equal(res.passedAssertions, 4);
    assert.equal(res.failedAssertions, 0);
    assert.equal(httpCalls.length, 2);
    assert.equal(httpCalls[1].url, 'https://api.staging.local/register/usr_100/upload');
    assert.equal(httpCalls[1].headers.Authorization, 'Bearer jwt_xyz');
    const multipartParts = JSON.parse(httpCalls[1].body || '[]');
    assert.equal(multipartParts[0].name, 'document');
    assert.equal(multipartParts[0].filename, 'ktp.png');
    assert.equal(multipartParts[0].data, Buffer.from('fake-kyc-image').toString('base64'));
    assert.equal(grpcCalls.length, 1);
    assert.deepEqual(grpcCalls[0].payload, { userId: 'usr_100', docId: 'doc_555' });
    assert.ok(events.some((e) => e.type === 'edge_pulse' && e.edgeId === 'e4'));
  });

  it('triggers HTTP and gRPC Unary on matching incoming FIX Market Data message and disconnects in test mode', async () => {
    const sentFixMessages: string[] = [];
    const triggeredHttp: HttpExecutionRequest[] = [];
    const triggeredGrpc: GrpcExecutionRequest[] = [];
    let disconnectedSessionId: string | null = null;

    const endpoints: Record<string, Endpoint> = {
      ep_fix_md: makeEndpoint('ep_fix_md', 'fix', {
        host: '127.0.0.1',
        port: '9876',
        begin_string: 'FIX.4.4',
        sender_comp_id: 'CLIENT',
        target_comp_id: 'MD_FEED',
      }),
      ep_alert_http: makeEndpoint('ep_alert_http', 'http', {
        method: 'POST',
        url: 'https://orders.local/price-alert',
        body_type: 'json',
        body: '{"symbol":"{{trigger.tag.55}}","bid":"{{trigger.tag.270}}"}',
      }),
      ep_hedge_grpc: makeEndpoint('ep_hedge_grpc', 'grpc', {
        server_address: 'localhost:50052',
        service: 'trading.HedgeService',
        method: 'QuoteUpdate',
        stream_type: 'unary',
        payload: { symbol: '{{trigger.tag.55}}', price: '{{trigger.tag.270}}' },
      }),
    };

    let releaseFixSession: (() => void) | null = null;
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        triggeredHttp.push(req);
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 10,
          response_size_bytes: 16,
          headers: {},
          body: '{"ok":true}',
        };
      },
      executeGrpcUnary: async (req) => {
        triggeredGrpc.push(req);
        return {
          status_code: 0,
          status_message: 'OK',
          response_time_ms: 12,
          response_size_bytes: 16,
          metadata: {},
          body: { ack: true },
        };
      },
      startGrpcStream: async () => {
        throw new Error('unused');
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async (_req, _vars, _sessionId, onEvent) => {
        await new Promise<void>((resolve) => {
          releaseFixSession = resolve;
          setTimeout(() => {
            onEvent({
              kind: 'state',
              timestamp: new Date().toISOString(),
              status: 'logged_on',
            } as FixSessionEvent);
          }, 5);
          // Non-matching symbol (should be filtered out)
          setTimeout(() => {
            onEvent({
              kind: 'message',
              timestamp: new Date().toISOString(),
              message: {
                direction: 'in',
                raw: '35=W|55=EURUSD|270=1.08',
                fields: [
                  ['35', 'W'],
                  ['55', 'EURUSD'],
                  ['270', '1.08'],
                ],
                message_type: 'W',
                is_admin: false,
                timestamp: new Date().toISOString(),
              },
            });
          }, 15);
          // Matching XAUUSD tick
          setTimeout(() => {
            onEvent({
              kind: 'message',
              timestamp: new Date().toISOString(),
              message: {
                direction: 'in',
                raw: '35=W|55=XAUUSD|270=3649.26',
                fields: [
                  ['35', 'W'],
                  ['55', 'XAUUSD'],
                  ['270', '3649.26'],
                ],
                message_type: 'W',
                is_admin: false,
                timestamp: new Date().toISOString(),
              },
            });
          }, 25);
        });
      },
      sendFixMessage: async (_sid, message) => {
        sentFixMessages.push(message);
      },
      disconnectFixSession: async (sid) => {
        disconnectedSessionId = sid;
        releaseFixSession?.();
        return true;
      },
    };

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        {
          id: 'n_fix',
          type: 'fix_session',
          position: { x: 0, y: 0 },
          data: {
            label: 'FIX Market Data',
            endpoint_id: 'ep_fix_md',
            on_logon_messages: ['35=V|262=MD1|55=XAUUSD'],
            match_rules: [
              { id: 'm1', target: 'msg_type', operator: 'equals', expected: 'W' },
              { id: 'm2', target: 'tag.55', operator: 'equals', expected: 'XAUUSD' },
            ],
            rules: [{ id: 'a1', target: 'tag.270', operator: 'gt', expected: '3000' }],
            test_expect_count: 1,
            test_timeout_ms: 2000,
          },
        },
        {
          id: 'n_http',
          type: 'http_request',
          position: { x: 300, y: 0 },
          data: {
            label: 'Alert HTTP',
            endpoint_id: 'ep_alert_http',
            rules: [{ id: 'a2', target: 'status_code', operator: 'equals', expected: '200' }],
          },
        },
        {
          id: 'n_grpc',
          type: 'grpc_unary',
          position: { x: 300, y: 180 },
          data: {
            label: 'Hedge gRPC',
            endpoint_id: 'ep_hedge_grpc',
            rules: [{ id: 'a3', target: 'body.ack', operator: 'equals', expected: 'true' }],
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'n_fix', target: 'n_http', sourceHandle: 'on_message', targetHandle: 'in' },
        { id: 'e2', source: 'n_fix', target: 'n_grpc', sourceHandle: 'on_message', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, 'passed');
    assert.equal(res.passedAssertions, 3);
    assert.deepEqual(sentFixMessages, ['35=V|262=MD1|55=XAUUSD']);
    assert.equal(triggeredHttp.length, 1);
    assert.equal(triggeredHttp[0].body, '{"symbol":"XAUUSD","bid":"3649.26"}');
    assert.equal(triggeredGrpc.length, 1);
    assert.deepEqual(triggeredGrpc[0].payload, { symbol: 'XAUUSD', price: '3649.26' });
    assert.ok(disconnectedSessionId);
  });

  it('fails cleanly when a gRPC stream test node times out without matching messages', async () => {
    const endpoints: Record<string, Endpoint> = {
      ep_stream: makeEndpoint('ep_stream', 'grpc', {
        server_address: 'localhost:50051',
        service: 'feed.FeedService',
        method: 'Subscribe',
        stream_type: 'omni_stream',
        payload: {},
      }),
    };

    let finishStream: (() => void) | null = null;
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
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
        await new Promise<void>((resolve) => {
          finishStream = resolve;
        });
        return {
          status_code: 0,
          status_message: 'Cancelled',
          response_time_ms: 500,
          response_size_bytes: 0,
          metadata: {},
          body: [],
        };
      },
      cancelGrpcStream: async () => {
        finishStream?.();
        return true;
      },
      connectFixSession: async () => {},
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        {
          id: 'n_stream',
          type: 'grpc_stream',
          position: { x: 0, y: 0 },
          data: {
            label: 'Price Stream',
            endpoint_id: 'ep_stream',
            test_expect_count: 1,
            test_timeout_ms: 500,
          },
        },
      ],
      edges: [],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, 'failed');
    assert.ok(res.steps.some((s) => s.nodeId === 'n_stream' && s.error?.includes('Timed out')));
  });

  it('executes Start -> Standalone HTTP -> Evaluate (TS) -> Display pipeline and emits Passed 1/1', async () => {
    const events: WorkflowRuntimeEvent[] = [];
    const httpCalls: HttpExecutionRequest[] = [];

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => null,
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        httpCalls.push(req);
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 19,
          response_size_bytes: 42,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, user: { id: 99, role: 'admin' } }),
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

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        {
          id: 'n_start',
          type: 'start',
          position: { x: 0, y: 0 },
          data: {
            label: 'Start',
            variables: [{ id: 'v1', key: 'ENV_TAG', value: 'canary', enabled: true }],
          },
        },
        {
          id: 'n_http',
          type: 'http_request',
          position: { x: 300, y: 0 },
          data: {
            label: 'Send POST Request to Echo',
            override_method: 'POST',
            override_url: 'https://httpbin.org/post',
            override_headers: [['X-Tag', '{{ENV_TAG}}', true]],
            override_body_type: 'json',
            override_body: '{"ping":true}',
            override_body_enabled: true,
          },
        },
        {
          id: 'n_eval',
          type: 'evaluate',
          position: { x: 650, y: 0 },
          data: {
            label: 'Evaluate',
            evaluate_language: 'ts',
            evaluate_inputs: [{ id: 'in1', name: 'request', path: '' }],
            evaluate_script: `
              const status: number = request.http.status;
              pm.test("Status code is 200", function () {
                pm.expect(status).to.equal(200);
              });
              return request.http.body.user.role;
            `,
          },
        },
        {
          id: 'n_disp_tests',
          type: 'display',
          position: { x: 1000, y: 0 },
          data: { label: 'Display Tests', display_format: 'auto' },
        },
        {
          id: 'n_disp_result',
          type: 'display',
          position: { x: 1000, y: 200 },
          data: { label: 'Display Result', display_format: 'text' },
        },
        {
          id: 'n_note',
          type: 'note',
          position: { x: 100, y: 300 },
          data: { label: 'Sticky', note_text: 'Ignored by runner' },
        },
      ],
      edges: [
        { id: 'e1', source: 'n_start', target: 'n_http', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'n_http', target: 'n_eval', sourceHandle: 'success', targetHandle: 'in' },
        { id: 'e3', source: 'n_eval', target: 'n_disp_tests', sourceHandle: 'tests', targetHandle: 'in' },
        { id: 'e4', source: 'n_eval', target: 'n_disp_result', sourceHandle: 'result', targetHandle: 'in' },
      ],
    };

    const result = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(result.status, 'passed');
    assert.equal(result.passedAssertions, 1);
    assert.equal(result.failedAssertions, 0);
    assert.equal(httpCalls.length, 1);
    assert.equal(httpCalls[0].headers['X-Tag'], 'canary');
    assert.equal(result.steps.some((s) => s.nodeId === 'n_note'), false);

    const dispTestsEvt = events.find(
      (e) => e.type === 'node_status' && e.nodeId === 'n_disp_tests'
    );
    assert.ok(dispTestsEvt && dispTestsEvt.type === 'node_status');
    assert.equal(dispTestsEvt.detail, 'Passed 1/1');
    assert.equal(dispTestsEvt.output?.tests?.[0].passed, true);
    assert.equal(dispTestsEvt.output?.tests?.[0].name, 'Status code is 200');

    const dispResEvt = events.find(
      (e) => e.type === 'node_status' && e.nodeId === 'n_disp_result'
    );
    assert.ok(dispResEvt && dispResEvt.type === 'node_status');
    assert.equal(dispResEvt.output?.result, 'admin');
  });

  it('executes HTTP & gRPC pre/post script overrides (inherit, override, append, disable) and propagates mutated headers & variables', async () => {
    const seenHeaders: Record<string, string>[] = [];
    const seenGrpcMeta: Record<string, string>[] = [];

    const endpoints: Record<string, Endpoint> = {
      ep_http: makeEndpoint('ep_http', 'http', {
        method: 'GET',
        url: 'https://api.example.com/items',
        pre_request_script: 'pm.request.headers["X-Source"] = "endpoint-pre";',
        post_response_script:
          'pm.variables.set("from_endpoint_post", "yes"); pm.test("Endpoint Post", () => pm.expect(pm.response.code).to.equal(200));',
      }),
      ep_grpc: makeEndpoint('ep_grpc', 'grpc', {
        server_address: 'localhost:50051',
        service: 'svc.Demo',
        method: 'Ping',
        stream_type: 'unary',
        payload: { msg: 'hi' },
        pre_request_script: 'pm.request.metadata["x-base-pre"] = "orig";',
        post_response_script: 'pm.test("Should be disabled", () => pm.expect(1).to.equal(2));',
      }),
    };

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        seenHeaders.push({ ...req.headers });
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 10,
          response_size_bytes: 16,
          headers: {},
          body: '{"ok":true}',
        };
      },
      executeGrpcUnary: async (req) => {
        seenGrpcMeta.push({ ...req.metadata });
        return {
          status_code: 0,
          status_message: 'OK',
          response_time_ms: 8,
          response_size_bytes: 12,
          metadata: {},
          body: { pong: true },
        };
      },
      startGrpcStream: async () => {
        throw new Error('unused');
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async () => {},
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h_override',
          type: 'http_request',
          position: { x: 200, y: 0 },
          data: {
            label: 'HTTP Override Scripts',
            endpoint_id: 'ep_http',
            pre_script_mode: 'override',
            override_pre_script:
              'pm.request.headers["X-Source"] = "node-override"; pm.variables.set("sig", "abc123");',
            post_script_mode: 'append',
            override_post_script:
              'pm.variables.set("from_node_post", "appended"); pm.test("Node Appended Test", () => pm.expect(pm.response.json().ok).to.equal(true));',
          },
        },
        {
          id: 'g_disable_post',
          type: 'grpc_unary',
          position: { x: 450, y: 0 },
          data: {
            label: 'gRPC Override Pre & Disable Post',
            endpoint_id: 'ep_grpc',
            pre_script_mode: 'override',
            override_pre_script:
              'pm.request.metadata["x-sig"] = pm.variables.get("sig");',
            post_script_mode: 'disable',
          },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'h_override', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'h_override', target: 'g_disable_post', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, 'passed');
    // HTTP pre-script overrode X-Source
    assert.equal(seenHeaders[0]['X-Source'], 'node-override');
    // HTTP post-script appended -> both endpoint post and node post ran!
    assert.equal(res.variables['from_endpoint_post'], 'yes');
    assert.equal(res.variables['from_node_post'], 'appended');
    assert.equal(res.passedAssertions, 2);
    // gRPC pre-script received variable written by HTTP pre-script, and disabled failing endpoint post-script!
    assert.equal(seenGrpcMeta[0]['x-sig'], 'abc123');
    assert.equal(seenGrpcMeta[0]['x-base-pre'], undefined);
  });

  it('runs Pre Request overrides and the Before Response phase so extraction and post-scripts see the modified response', async () => {
    const seen: { method: string; body?: string; bodyType?: string }[] = [];
    const endpoints: Record<string, Endpoint> = {
      ep_http: makeEndpoint('ep_http', 'http', {
        method: 'GET',
        url: 'https://api.example.com/items',
        pre_request_script: 'pm.request.method = "post"; pm.request.body = { q: 1 };',
        before_response_script:
          'const d = pm.response.json(); pm.response.body = { wrapped: d.secret }; pm.response.headers.upsert({ key: "x-mod", value: "1" }); pm.test("BR test", () => pm.expect(pm.response.code).to.equal(200));',
        post_response_script:
          'pm.test("Post sees modified", () => pm.expect(pm.response.json().wrapped).to.equal("s3"));',
      }),
      ep_grpc: makeEndpoint('ep_grpc', 'grpc', {
        server_address: 'localhost:50051',
        service: 'svc.Demo',
        method: 'Ping',
        stream_type: 'unary',
        payload: {},
        before_response_script: 'pm.response.setBody({ masked: true });',
      }),
    };
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        seen.push({ method: req.method, body: req.body, bodyType: req.body_type });
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 1,
          response_size_bytes: 15,
          headers: {},
          body: '{"secret":"s3"}',
        };
      },
      executeGrpcUnary: async () => ({
        status_code: 0,
        status_message: 'OK',
        response_time_ms: 1,
        response_size_bytes: 5,
        metadata: {},
        body: { token: 'raw' },
      }),
      startGrpcStream: async () => {
        throw new Error('unused');
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async () => {},
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };
    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h',
          type: 'http_request',
          position: { x: 200, y: 0 },
          data: {
            label: 'HTTP',
            endpoint_id: 'ep_http',
            extractors: [{ id: 'x', variable: 'wrapped_val', source: 'body.json.wrapped' }],
          },
        },
        {
          id: 'g',
          type: 'grpc_unary',
          position: { x: 400, y: 0 },
          data: {
            label: 'gRPC',
            endpoint_id: 'ep_grpc',
            extractors: [{ id: 'y', variable: 'masked', source: 'body.json.masked' }],
          },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'h', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'h', target: 'g', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };
    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });
    assert.equal(res.status, 'passed');
    assert.deepEqual(seen[0], { method: 'POST', body: '{"q":1}', bodyType: 'json' });
    assert.equal(res.variables['wrapped_val'], 's3');
    assert.equal(res.variables['masked'], 'true');
    assert.equal(res.passedAssertions, 2);
  });

  it('runs collection / folder / request script chains by priority, honours unchecked entries and the override slot', async () => {
    const collection = {
      id: 'col-1',
      name: 'Payments',
      settings: {
        scripts: {
          pre_request: { code: 'pm.request.headers["X-Order"] = (pm.request.headers["X-Order"] || "") + "C";', priority: -100 },
          before_response: { code: 'pm.response.setBody({ decoded: pm.response.json().wire });', priority: 100 },
          post_response: { code: 'pm.test("collection post", () => pm.expect(pm.context.seen).to.equal("decoded"));' },
        },
      },
    } as any;
    const folders = [
      {
        id: 'f1',
        collection_id: 'col-1',
        name: 'Orders',
        parent_folder_id: null,
        settings: { scripts: { pre_request: { code: 'pm.request.headers["X-Order"] = (pm.request.headers["X-Order"] || "") + "F";' } } },
      },
    ] as any[];
    const ep = {
      ...makeEndpoint('ep', 'http', {
        method: 'POST',
        url: 'https://api.example.com/x',
        pre_request_script: 'pm.request.headers["X-Order"] = (pm.request.headers["X-Order"] || "") + "R";',
        before_response_script: 'pm.context.seen = Object.keys(pm.response.json())[0];',
        script_priorities: { pre_request: 5 },
      }),
      folder_id: 'f1',
    } as Endpoint;
    const seenOrders: string[] = [];
    const logs: string[] = [];
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => ({ endpoint: ep, collection, folders }),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        seenOrders.push(req.headers['X-Order']);
        return { status_code: 200, status_text: 'OK', response_time_ms: 1, response_size_bytes: 2, headers: {}, body: '{"wire":1}' };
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
    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        { id: 'a', type: 'http_request', position: { x: 200, y: 0 }, data: { label: 'All', endpoint_id: 'ep' } },
        {
          id: 'b',
          type: 'http_request',
          position: { x: 400, y: 0 },
          data: {
            label: 'Folder off, override',
            endpoint_id: 'ep',
            disabled_inherited_scripts: ['folder:f1:pre_request'],
            pre_script_mode: 'override',
            override_pre_script: 'pm.request.headers["X-Order"] = (pm.request.headers["X-Order"] || "") + "O";',
          },
        },
        {
          id: 'c',
          type: 'http_request',
          position: { x: 600, y: 0 },
          data: { label: 'Disabled slot', endpoint_id: 'ep', pre_script_mode: 'disable' },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'a', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'a', target: 'b', sourceHandle: 'success', targetHandle: 'in' },
        { id: 'e3', source: 'b', target: 'c', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };
    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
      onEvent: (ev) => {
        if (ev.type === 'log') logs.push(ev.message);
      },
    });
    assert.equal(res.status, 'passed');
    // Request slot (priority 5) first, then folder (0), then collection (-100).
    // Node b: folder unchecked, override script in the request slot (endpoint priority kept).
    // Node c: request slot disabled, inherited scripts still run.
    assert.deepEqual(seenOrders, ['RFC', 'OC', 'FC']);
    assert.equal(res.passedAssertions, 3, 'collection post-response test passes on every node');
  });

  it('Stop during scripts: a stream is never opened and Before Response results are not published', async () => {
    const controller = new AbortController();
    let streamStarted = false;
    let httpCalls = 0;
    const events: WorkflowRuntimeEvent[] = [];
    const endpoints: Record<string, Endpoint> = {
      ep_stream: makeEndpoint('ep_stream', 'grpc', {
        server_address: 'localhost:50051',
        service: 's.S',
        method: 'Watch',
        stream_type: 'server_stream',
        pre_request_script: 'await new Promise((r) => setTimeout(r, 30));',
      }),
      ep_http: makeEndpoint('ep_http', 'http', {
        method: 'GET',
        url: 'https://api.example.com/x',
        before_response_script: 'pm.variables.set("late", "yes"); await new Promise((r) => setTimeout(r, 30));',
      }),
    };
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => {
        httpCalls += 1;
        return { status_code: 200, status_text: 'OK', response_time_ms: 1, response_size_bytes: 0, headers: {}, body: '' };
      },
      executeGrpcUnary: async () => {
        throw new Error('unused');
      },
      startGrpcStream: async () => {
        streamStarted = true;
        return { status_code: 0, status_message: 'OK', response_time_ms: 1, response_size_bytes: 0, metadata: {}, body: null };
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async () => {},
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };
    setTimeout(() => controller.abort(), 10);
    const res = await executeWorkflow(
      {
        schema_version: 1,
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
          { id: 'st', type: 'grpc_stream', position: { x: 200, y: 0 }, data: { label: 'Stream', endpoint_id: 'ep_stream' } },
          { id: 'h', type: 'http_request', position: { x: 200, y: 200 }, data: { label: 'H', endpoint_id: 'ep_http' } },
        ],
        edges: [
          { id: 'e1', source: 's', target: 'st', sourceHandle: 'next', targetHandle: 'in' },
          { id: 'e2', source: 's', target: 'h', sourceHandle: 'next', targetHandle: 'in' },
        ],
      },
      { mode: 'test', envVariables: {}, adapter, signal: controller.signal, onEvent: (ev) => events.push(ev) }
    );
    assert.equal(res.status, 'stopped');
    assert.equal(streamStarted, false);
    assert.equal(httpCalls, 1);
    assert.equal(res.variables['late'], undefined);
    assert.ok(!events.some((ev) => ev.type === 'step_completed' && (ev as any).step.nodeId === 'h'), 'no HTTP step published after Stop');
  });

  it('a later pm.variables.set in the chain beats an earlier environment write for the send', async () => {
    const collection = {
      id: 'col-1',
      name: 'Payments',
      settings: { scripts: { pre_request: { code: 'pm.environment.set("X", "env");', priority: 1 } } },
    } as any;
    const seen: string[] = [];
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => ({
        endpoint: makeEndpoint('ep', 'http', {
          method: 'GET',
          url: 'https://api.example.com/{{X}}',
          pre_request_script: 'pm.variables.set("X", "local");',
        }),
        collection,
        folders: [],
      }),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        seen.push(req.url);
        return { status_code: 200, status_text: 'OK', response_time_ms: 1, response_size_bytes: 0, headers: {}, body: '' };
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
    const res = await executeWorkflow(
      {
        schema_version: 1,
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
          { id: 'a', type: 'http_request', position: { x: 200, y: 0 }, data: { label: 'A', endpoint_id: 'ep' } },
        ],
        edges: [{ id: 'e1', source: 's', target: 'a', sourceHandle: 'next', targetHandle: 'in' }],
      },
      { mode: 'test', envVariables: {}, adapter, signal: new AbortController().signal }
    );
    assert.equal(res.status, 'passed');
    assert.deepEqual(seen, ['https://api.example.com/local']);
    assert.equal(res.environmentUpdates?.X ?? 'env', 'env');
  });

  it('a throwing collection Pre Request script fails the node with its source', async () => {
    const collection = {
      id: 'col-1',
      name: 'Payments',
      settings: { scripts: { pre_request: { code: 'throw new Error("no key");' } } },
    } as any;
    let sent = 0;
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => ({
        endpoint: makeEndpoint('ep', 'http', { method: 'GET', url: 'https://api.example.com/x' }),
        collection,
        folders: [],
      }),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => {
        sent += 1;
        return { status_code: 200, status_text: 'OK', response_time_ms: 1, response_size_bytes: 0, headers: {}, body: '' };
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
    const res = await executeWorkflow(
      {
        schema_version: 1,
        nodes: [
          { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
          { id: 'a', type: 'http_request', position: { x: 200, y: 0 }, data: { label: 'A', endpoint_id: 'ep' } },
        ],
        edges: [{ id: 'e1', source: 's', target: 'a', sourceHandle: 'next', targetHandle: 'in' }],
      },
      { mode: 'test', envVariables: {}, adapter, signal: new AbortController().signal }
    );
    assert.equal(res.status, 'error');
    assert.equal(sent, 0);
    assert.ok(
      res.steps.some((st: any) => String(st.error || '').includes('[Collection: Payments] Pre-request Script Error: no key')),
      JSON.stringify(res.steps.map((st: any) => st.error))
    );
  });

  it('shares pm.context (incl. a CryptoKey) across one node execution and resets it per node', async () => {
    const endpoints: Record<string, Endpoint> = {
      ep: makeEndpoint('ep', 'http', {
        method: 'POST',
        url: 'https://api.example.com/x',
        pre_request_script:
          'pm.variables.set("fresh_" + pm.variables.get("RUN"), String(Object.keys(pm.context).length)); pm.context.key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt"]); pm.context.n = 1;',
        before_response_script: 'pm.context.n += 1; pm.response.setBody({ alg: pm.context.key.algorithm.name });',
        post_response_script:
          'pm.test("ctx", () => { pm.expect(pm.context.n).to.equal(2); pm.expect(pm.response.json().alg).to.equal("AES-GCM"); });',
      }),
    };
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => ({
        status_code: 200,
        status_text: 'OK',
        response_time_ms: 1,
        response_size_bytes: 2,
        headers: {},
        body: 'x',
      }),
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
    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        { id: 'a', type: 'http_request', position: { x: 200, y: 0 }, data: { label: 'A', endpoint_id: 'ep' } },
        { id: 'b', type: 'http_request', position: { x: 400, y: 0 }, data: { label: 'B', endpoint_id: 'ep' } },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'a', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'a', target: 'b', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };
    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: { RUN: 'r' },
      adapter,
      signal: new AbortController().signal,
    });
    assert.equal(res.status, 'passed');
    assert.equal(res.passedAssertions, 2);
    assert.equal(res.variables['fresh_r'], '0', 'each node starts with an empty pm.context');
  });

  it('runs the example crypto snippets end to end (query signed, body sealed, response decrypted, extraction sees JSON)', async () => {
    const subtle = globalThis.crypto.subtle;
    const rawKey = new Uint8Array(Array.from({ length: 32 }, (_, i) => 32 - i));
    const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
    let seenBody = '';
    let seenKeys: string[] = [];
    let seenPairs: [string, string][] = [];
    const endpoints: Record<string, Endpoint> = {
      ep: makeEndpoint('ep', 'http', {
        method: 'POST',
        url: 'https://api.example.com/v1/notes?token={{TOKEN}}&page=1',
        query_params: [['token', '{{TOKEN}}', '', true], ['page', '1', '', true]],
        body: '{"title":"{{TITLE}}"}',
        body_type: 'json',
        // Two snippets in one script: each in its own block so their consts don't collide.
        pre_request_script: `{\n${SIGN_QUERY_SNIPPET_CODE}\n}\n{\n${ENCRYPT_BODY_SNIPPET_CODE}\n}`,
        before_response_script: DECRYPT_RESPONSE_SNIPPET_CODE,
      }),
    };
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        seenKeys = req.query_params.map(([k]) => k);
        seenPairs = req.query_params.map(([k, v]) => [k, v] as [string, string]);
        assert.equal(req.url.includes('?'), false, 'no inline leftovers');
        assert.equal(Object.fromEntries(req.query_params).token, 'a-b_c');
        assert.equal(req.headers['X-Payload-Format'], 'envelope-v1');
        const envelope = JSON.parse(String(req.body));
        seenBody = new TextDecoder().decode(
          await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64') }, key, Buffer.from(envelope.data, 'base64'))
        );
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
        const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('{"total":42}'));
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 1,
          response_size_bytes: 1,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') }),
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
    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h',
          type: 'http_request',
          position: { x: 200, y: 0 },
          data: { label: 'Notes', endpoint_id: 'ep', extractors: [{ id: 'x', variable: 'total', source: 'body.json.total' }] },
        },
      ],
      edges: [{ id: 'e1', source: 's', target: 'h', sourceHandle: 'next', targetHandle: 'in' }],
    };
    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {
        ENCRYPTION_KEY: Buffer.from(rawKey).toString('base64'),
        SIGNING_SECRET: 'demo-secret',
        TOKEN: 'a-b_c',
        TITLE: 'hello',
      },
      adapter,
      signal: new AbortController().signal,
    });
    assert.equal(res.status, 'passed');
    assert.deepEqual(seenKeys, ['page', 'token', 'ts', 'sig']);
    // The signature must be the HMAC of exactly what was sent (sig excluded, captured ts).
    const signed = new URLSearchParams(seenPairs.filter(([k]) => k !== 'sig')).toString();
    const hmacKey = await subtle.importKey('raw', new TextEncoder().encode('demo-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const expectedSig = Buffer.from(await subtle.sign('HMAC', hmacKey, new TextEncoder().encode(signed))).toString('hex');
    assert.equal(Object.fromEntries(seenPairs).sig, expectedSig);
    assert.equal(seenBody, '{"title":"hello"}');
    assert.equal(res.variables['total'], '42');
  });

  it('routes to failure branch when an overridden pre-request script throws', async () => {
    let executedHttp = false;
    const events: WorkflowRuntimeEvent[] = [];

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => null,
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => {
        executedHttp = true;
        return {
          status_code: 200,
          status_text: 'OK',
          response_time_ms: 1,
          response_size_bytes: 2,
          headers: {},
          body: '{}',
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

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h_bad_pre',
          type: 'http_request',
          position: { x: 240, y: 0 },
          data: {
            label: 'Bad Pre',
            override_url: 'https://httpbin.org/get',
            pre_script_mode: 'override',
            override_pre_script: 'throw new Error("missing signing key");',
          },
        },
        {
          id: 'disp_err',
          type: 'display',
          position: { x: 560, y: 120 },
          data: { label: 'Display Error', display_format: 'text' },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'h_bad_pre', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'h_bad_pre', target: 'disp_err', sourceHandle: 'failure', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(executedHttp, false);
    assert.equal(res.status, 'error');
    const dispErrEvt = events.find(
      (e) => e.type === 'node_status' && e.nodeId === 'disp_err'
    );
    assert.ok(dispErrEvt && dispErrEvt.type === 'node_status');
    assert.match(dispErrEvt.output?.error || '', /missing signing key/);
  });

  it('emits detailed step traces and error logs for HTTP assertion failures, Evaluate failures, and unbound gRPC/FIX stream nodes', async () => {
    const events: WorkflowRuntimeEvent[] = [];

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => null,
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => ({
        status_code: 500,
        status_text: 'Internal Server Error',
        response_time_ms: 33,
        response_size_bytes: 34,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'boom' }),
      }),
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

    const definition: WorkflowDefinition = {
      schema_version: 1,
      settings: { stop_on_failure: false },
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h_500',
          type: 'http_request',
          position: { x: 240, y: 0 },
          data: {
            label: 'Failing HTTP',
            override_url: 'https://api.example.com/fail',
            rules: [
              { id: 'a1', name: 'Expect 200', target: 'status_code', operator: 'equals', expected: '200' },
            ],
          },
        },
        {
          id: 'eval_fail',
          type: 'evaluate',
          position: { x: 520, y: 0 },
          data: {
            label: 'Evaluate Check',
            evaluate_language: 'js',
            evaluate_script: `
              pm.test("Status is 200", function () {
                pm.expect(request.http.status).to.equal(200);
              });
            `,
          },
        },
        {
          id: 'unbound_stream',
          type: 'grpc_stream',
          position: { x: 0, y: 200 },
          data: { label: 'Unbound Stream' },
        },
        {
          id: 'unbound_fix',
          type: 'fix_session',
          position: { x: 0, y: 360 },
          data: { label: 'Unbound FIX' },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'h_500', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'h_500', target: 'eval_fail', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(res.status, 'error');

    const httpStep = res.steps.find((s) => s.nodeId === 'h_500');
    assert.ok(httpStep);
    assert.equal(httpStep.status, 'failed');
    assert.equal(httpStep.output?.status_code, 500);
    assert.deepEqual(httpStep.output?.body, { message: 'boom' });
    assert.match(httpStep.error || '', /Expect 200/);

    const evalStep = res.steps.find((s) => s.nodeId === 'eval_fail');
    assert.ok(evalStep);
    assert.equal(evalStep.status, 'failed');
    assert.match(evalStep.error || '', /Status is 200/);

    const streamStep = res.steps.find((s) => s.nodeId === 'unbound_stream');
    assert.ok(streamStep);
    assert.equal(streamStep.status, 'failed');
    assert.match(streamStep.error || '', /No gRPC stream endpoint bound/);

    const fixStep = res.steps.find((s) => s.nodeId === 'unbound_fix');
    assert.ok(fixStep);
    assert.equal(fixStep.status, 'failed');
    assert.match(fixStep.error || '', /No FIX endpoint bound/);

    const errorLogs = events.filter((e) => e.type === 'log' && e.level === 'error');
    assert.ok(errorLogs.some((e) => e.type === 'log' && e.nodeId === 'h_500'));
    assert.ok(errorLogs.some((e) => e.type === 'log' && e.nodeId === 'eval_fail'));
    assert.ok(errorLogs.some((e) => e.type === 'log' && e.nodeId === 'unbound_stream'));
    assert.ok(errorLogs.some((e) => e.type === 'log' && e.nodeId === 'unbound_fix'));
  });

  it('passes nodes without assertions including post-response scripts with zero-assertion pm.test closures, and only fails when actual assertions fail', async () => {
    const endpoints: Record<string, Endpoint> = {
      ep_login_zero_assert: makeEndpoint('ep_login_zero_assert', 'http', {
        method: 'POST',
        url: 'https://api.example.com/login',
        // Common Postman-style script that uses pm.test to extract a variable with zero pm.expect calls
        post_response_script: `
          pm.test("Save token", () => {
            const d = pm.response.json();
            pm.environment.set("SAVED_TOKEN", d.token);
          });
        `,
      }),
      ep_plain_http: makeEndpoint('ep_plain_http', 'http', {
        method: 'GET',
        url: 'https://api.example.com/profile',
      }),
    };

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => ({
        status_code: 200,
        status_text: 'OK',
        response_time_ms: 14,
        response_size_bytes: 28,
        headers: { 'content-type': 'application/json' },
        body: req.url.endsWith('/login')
          ? JSON.stringify({ token: 'tok_999' })
          : JSON.stringify({ ok: true }),
      }),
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

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h_login',
          type: 'http_request',
          position: { x: 240, y: 0 },
          data: {
            label: 'Login',
            endpoint_id: 'ep_login_zero_assert',
            rules: [],
          },
        },
        {
          id: 'h_profile',
          type: 'http_request',
          position: { x: 520, y: 0 },
          data: {
            label: 'Profile (No Assertions)',
            endpoint_id: 'ep_plain_http',
            assertion_script: 'pm.test("No-op hook", () => {});',
            rules: [],
          },
        },
        {
          id: 'ev_no_assert',
          type: 'evaluate',
          position: { x: 800, y: 0 },
          data: {
            label: 'Evaluate Without Assertions',
            evaluate_language: 'js',
            evaluate_script: `
              pm.test("Inspect only", () => {
                console.log(request.http.status);
              });
              return request.http.body;
            `,
          },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'h_login', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'h_login', target: 'h_profile', sourceHandle: 'success', targetHandle: 'in' },
        { id: 'e3', source: 'h_profile', target: 'ev_no_assert', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, 'passed');
    assert.equal(res.failedAssertions, 0);
    assert.equal(res.variables['SAVED_TOKEN'], 'tok_999');
    assert.equal(res.steps.every((s) => s.status === 'passed'), true);
  });

  it('executes inherited pre-request script BEFORE interpolating existing env vars (e.g. IDEMPOTENCY_KEY), separates ENV vs LOCAL scopes, and captures full request snapshots', async () => {
    const httpCalls: HttpExecutionRequest[] = [];
    const grpcCalls: GrpcExecutionRequest[] = [];
    const events: WorkflowRuntimeEvent[] = [];

    const endpoints: Record<string, Endpoint> = {
      ep_create_order: makeEndpoint('ep_create_order', 'http', {
        method: 'POST',
        url: 'https://api.example.com/orders?ref={{IDEMPOTENCY_KEY}}',
        query_params: [['idem', '{{IDEMPOTENCY_KEY}}', '', true]],
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': '{{IDEMPOTENCY_KEY}}',
          'X-Trace': '{{LOCAL_TRACE}}',
        },
        auth: { auth_type: 'bearer', token: '{{AUTH_TOKEN}}' },
        body_type: 'json',
        body: '{"idempotency_key":"{{IDEMPOTENCY_KEY}}","trace":"{{LOCAL_TRACE}}"}',
        pre_request_script: `
          pm.environment.set("IDEMPOTENCY_KEY", "idem-fresh-42");
          pm.variables.set("LOCAL_TRACE", "trace-run-local");
        `,
        post_response_script: `
          const d = pm.response.json();
          pm.environment.set("LAST_ORDER_ID", d.order_id);
          pm.variables.set("EPHEMERAL_FLAG", "yes");
        `,
      }),
      ep_confirm_grpc: makeEndpoint('ep_confirm_grpc', 'grpc', {
        server_address: 'grpc.example.com:443',
        service: 'orders.OrderService',
        method: 'Confirm',
        stream_type: 'unary',
        metadata: { 'x-idempotency-key': '{{GRPC_IDEM}}' },
        payload: { orderId: '{{extracted_order}}', idemKey: '{{GRPC_IDEM}}' },
        pre_request_script: `
          pm.environment.set("GRPC_IDEM", "grpc-fresh-99");
        `,
      }),
    };

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async (req) => {
        httpCalls.push(req);
        return {
          status_code: 201,
          status_text: 'Created',
          response_time_ms: 21,
          response_size_bytes: 40,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ order_id: 'ord_777', ok: true }),
        };
      },
      executeGrpcUnary: async (req) => {
        grpcCalls.push(req);
        return {
          status_code: 0,
          status_message: 'OK',
          response_time_ms: 15,
          response_size_bytes: 20,
          metadata: {},
          body: { confirmed: true },
        };
      },
      startGrpcStream: async () => {
        throw new Error('unused');
      },
      cancelGrpcStream: async () => true,
      connectFixSession: async () => {},
      sendFixMessage: async () => {},
      disconnectFixSession: async () => true,
    };

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'n_http',
          type: 'http_request',
          position: { x: 240, y: 0 },
          data: {
            label: 'Create Order',
            endpoint_id: 'ep_create_order',
            extractors: [{ id: 'ex1', variable: 'extracted_order', source: 'body.json.order_id' }],
          },
        },
        {
          id: 'n_grpc',
          type: 'grpc_unary',
          position: { x: 520, y: 0 },
          data: {
            label: 'Confirm Order',
            endpoint_id: 'ep_confirm_grpc',
          },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'n_http', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'n_http', target: 'n_grpc', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {
        // Stale pre-existing env values that MUST be superseded by inherited pre_request_script!
        IDEMPOTENCY_KEY: 'idem-stale-00',
        GRPC_IDEM: 'grpc-stale-00',
        AUTH_TOKEN: 'secret-jwt',
      },
      adapter,
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(res.status, 'passed');

    // 1. Wire HTTP request received the NEW pre-script values everywhere (NOT stale env values)
    assert.equal(httpCalls.length, 1);
    assert.equal(httpCalls[0].url, 'https://api.example.com/orders?ref=idem-fresh-42');
    assert.deepEqual(httpCalls[0].query_params, [['idem', 'idem-fresh-42']]);
    assert.equal(httpCalls[0].headers['Idempotency-Key'], 'idem-fresh-42');
    assert.equal(httpCalls[0].headers['X-Trace'], 'trace-run-local');
    assert.equal(
      httpCalls[0].body,
      '{"idempotency_key":"idem-fresh-42","trace":"trace-run-local"}'
    );

    // 2. Wire gRPC request received the NEW pre-script value in metadata AND payload
    assert.equal(grpcCalls.length, 1);
    assert.equal(grpcCalls[0].metadata['x-idempotency-key'], 'grpc-fresh-99');
    assert.deepEqual(grpcCalls[0].payload, { orderId: 'ord_777', idemKey: 'grpc-fresh-99' });

    // 3. Request snapshots captured on WorkflowStepTrace (including effective Authorization header)
    const httpStep = res.steps.find((s) => s.nodeId === 'n_http');
    assert.ok(httpStep?.request);
    assert.equal(httpStep.request.protocol, 'http');
    assert.equal(httpStep.request.method, 'POST');
    assert.equal(httpStep.request.url, 'https://api.example.com/orders?ref=idem-fresh-42');
    assert.equal(httpStep.request.headers?.['Idempotency-Key'], 'idem-fresh-42');
    assert.equal(httpStep.request.headers?.['Authorization'], 'Bearer secret-jwt');
    assert.equal(
      httpStep.request.body,
      '{"idempotency_key":"idem-fresh-42","trace":"trace-run-local"}'
    );

    const grpcStep = res.steps.find((s) => s.nodeId === 'n_grpc');
    assert.ok(grpcStep?.request);
    assert.equal(grpcStep.request.protocol, 'grpc');
    assert.equal(grpcStep.request.server_address, 'grpc.example.com:443');
    assert.equal(grpcStep.request.use_tls, true);
    assert.equal(grpcStep.request.metadata?.['x-idempotency-key'], 'grpc-fresh-99');
    assert.deepEqual(grpcStep.request.payload, { orderId: 'ord_777', idemKey: 'grpc-fresh-99' });

    // 4. ENV vs LOCAL separation: only pm.environment.set keys appear in environmentUpdates
    assert.deepEqual(res.environmentUpdates, {
      IDEMPOTENCY_KEY: 'idem-fresh-42',
      LAST_ORDER_ID: 'ord_777',
      GRPC_IDEM: 'grpc-fresh-99',
    });
    assert.equal(res.variableEntries['IDEMPOTENCY_KEY']?.scope, 'environment');
    assert.equal(res.variableEntries['IDEMPOTENCY_KEY']?.source, 'Pre-script · Create Order');
    assert.equal(res.variableEntries['LAST_ORDER_ID']?.scope, 'environment');
    assert.equal(res.variableEntries['LAST_ORDER_ID']?.source, 'Post-script · Create Order');
    // Local variables are scoped to the Start node that produced them (key: startNodeId::name)
    assert.equal(res.variableEntries['s::LOCAL_TRACE']?.scope, 'local');
    assert.equal(res.variableEntries['s::EPHEMERAL_FLAG']?.scope, 'local');
    assert.equal(res.variableEntries['s::extracted_order']?.scope, 'local');
    assert.equal(res.variableEntries['s::extracted_order']?.source, 'Extract · Create Order');

    // 5. Console log events surface [Env] and [Local] notifications
    const logMessages = events
      .filter((e) => e.type === 'log')
      .map((e) => (e.type === 'log' ? e.message : ''));
    assert.ok(logMessages.some((m) => m.includes('[Env]') && m.includes('IDEMPOTENCY_KEY')));
    assert.ok(logMessages.some((m) => m.includes('[Local]') && m.includes('LOCAL_TRACE')));
  });

  it('summarizes multipart file blobs in step.request snapshots and preserves step.request when executeHttp throws', async () => {
    const endpoints: Record<string, Endpoint> = {
      ep_upload: makeEndpoint('ep_upload', 'http', {
        method: 'POST',
        url: 'https://api.example.com/upload',
        body_type: 'multipart',
        body: '[]',
      }),
    };

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async (fileId) => ({
        id: fileId,
        name: 'ktp.png',
        content_type: 'image/png',
        base64: Buffer.from('binary-image-bytes-here').toString('base64'),
      }),
      executeHttp: async () => {
        throw new Error('ECONNREFUSED');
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

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'n_up',
          type: 'http_request',
          position: { x: 240, y: 0 },
          data: {
            label: 'Upload File',
            endpoint_id: 'ep_upload',
            multipart_bindings: [{ field_name: 'file', workflow_file_id: 'f1', enabled: true }],
          },
        },
      ],
      edges: [{ id: 'e1', source: 's', target: 'n_up', sourceHandle: 'next', targetHandle: 'in' }],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: {},
      adapter,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, 'error');
    const step = res.steps.find((s) => s.nodeId === 'n_up');
    assert.ok(step?.request);
    assert.equal(step.request.url, 'https://api.example.com/upload');
    const summarized = JSON.parse(step.request.body || '[]');
    assert.match(summarized[0].data, /^\[file: ktp\.png, /);
  });

  it('applies inherited pre-request script updates to gRPC Stream metadata/payload and captures gRPC Stream & FIX Send request snapshots', async () => {
    const streamCalls: GrpcExecutionRequest[] = [];
    const sentFix: string[] = [];

    const endpoints: Record<string, Endpoint> = {
      ep_stream: makeEndpoint('ep_stream', 'grpc', {
        server_address: 'stream.example.com:443',
        service: 'feed.QuoteService',
        method: 'Subscribe',
        stream_type: 'server_stream',
        metadata: { 'x-stream-key': '{{STREAM_KEY}}' },
        payload: { token: '{{STREAM_KEY}}' },
        pre_request_script: `pm.environment.set("STREAM_KEY", "stream-fresh-77");`,
      }),
      ep_fix: makeEndpoint('ep_fix', 'fix', {
        host: '127.0.0.1',
        port: '9876',
        begin_string: 'FIX.4.4',
        sender_comp_id: 'CLIENT',
        target_comp_id: 'BROKER',
      }),
    };

    let finishStream: (() => void) | null = null;
    let finishFix: (() => void) | null = null;

    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async (id) => (endpoints[id] ? { endpoint: endpoints[id] } : null),
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => {
        throw new Error('unused');
      },
      executeGrpcUnary: async () => {
        throw new Error('unused');
      },
      startGrpcStream: async (req, _vars, _streamId, onMessage) => {
        streamCalls.push(req);
        await new Promise<void>((resolve) => {
          finishStream = resolve;
          setTimeout(() => onMessage({ sym: 'XAUUSD', bid: 3650 }), 5);
        });
        return {
          status_code: 0,
          status_message: 'OK',
          response_time_ms: 15,
          response_size_bytes: 24,
          metadata: {},
          body: [],
        };
      },
      cancelGrpcStream: async () => {
        finishStream?.();
        return true;
      },
      connectFixSession: async (_req, _vars, _sid, onEvent) => {
        await new Promise<void>((resolve) => {
          finishFix = resolve;
          setTimeout(() => {
            onEvent({
              kind: 'state',
              timestamp: new Date().toISOString(),
              status: 'logged_on',
            } as FixSessionEvent);
          }, 5);
          setTimeout(() => {
            onEvent({
              kind: 'message',
              timestamp: new Date().toISOString(),
              message: {
                direction: 'in',
                raw: '35=8|55=XAUUSD',
                fields: [
                  ['35', '8'],
                  ['55', 'XAUUSD'],
                ],
                message_type: '8',
                is_admin: false,
                timestamp: new Date().toISOString(),
              },
            });
          }, 25);
        });
      },
      sendFixMessage: async (_sid, msg) => {
        sentFix.push(msg);
      },
      disconnectFixSession: async () => {
        finishFix?.();
        return true;
      },
    };

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        {
          id: 'n_stream',
          type: 'grpc_stream',
          position: { x: 0, y: 0 },
          data: {
            label: 'Quote Stream',
            endpoint_id: 'ep_stream',
            test_expect_count: 1,
            test_timeout_ms: 2000,
          },
        },
        {
          id: 'n_fix_sess',
          type: 'fix_session',
          position: { x: 0, y: 200 },
          data: {
            label: 'FIX Session',
            endpoint_id: 'ep_fix',
            test_expect_count: 1,
            test_timeout_ms: 2000,
          },
        },
        {
          id: 'n_fix_send',
          type: 'fix_send',
          position: { x: 300, y: 200 },
          data: {
            label: 'Send FIX Order',
            target_fix_node_id: 'n_fix_sess',
            fix_message_template: '35=D|55=XAUUSD|11={{STREAM_KEY}}',
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'n_fix_sess', target: 'n_fix_send', sourceHandle: 'on_logon', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: { STREAM_KEY: 'stream-stale-00' },
      adapter,
      signal: new AbortController().signal,
    });

    assert.equal(res.status, 'passed');
    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0].metadata['x-stream-key'], 'stream-fresh-77');
    assert.deepEqual(streamCalls[0].payload, { token: 'stream-fresh-77' });
    assert.equal(res.environmentUpdates['STREAM_KEY'], 'stream-fresh-77');

    const streamStep = res.steps.find((s) => s.nodeId === 'n_stream');
    assert.ok(streamStep?.request);
    assert.equal(streamStep.request.protocol, 'grpc');
    assert.equal(streamStep.request.metadata?.['x-stream-key'], 'stream-fresh-77');
    assert.deepEqual(streamStep.request.payload, { token: 'stream-fresh-77' });

    const fixSendStep = res.steps.find((s) => s.nodeId === 'n_fix_send');
    assert.ok(fixSendStep?.request);
    assert.equal(fixSendStep.request.protocol, 'fix');
    assert.equal(fixSendStep.request.fix_message, sentFix[0]);
    assert.ok(fixSendStep.request.fix_message?.startsWith('35=D|55=XAUUSD|11='));
  });

  it('runs Custom display scripts into label/value rows and isolates script errors', async () => {
    const events: WorkflowRuntimeEvent[] = [];
    const adapter: WorkflowExecutorAdapter = {
      resolveEndpoint: async () => null,
      fetchWorkflowFile: async () => {
        throw new Error('unused');
      },
      executeHttp: async () => ({
        status_code: 201,
        status_text: 'Created',
        response_time_ms: 5,
        response_size_bytes: 30,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ details: { code: 201 } }),
      }),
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

    const definition: WorkflowDefinition = {
      schema_version: 1,
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        {
          id: 'h',
          type: 'http_request',
          position: { x: 240, y: 0 },
          data: { label: 'Login', override_url: 'https://example.test/login' },
        },
        {
          id: 'disp_ok',
          type: 'display',
          position: { x: 560, y: 0 },
          data: {
            label: 'Summary',
            display_format: 'custom',
            display_script: [
              'const input = pm.workflow.input.json();',
              "pm.workflow.display.show('Email', pm.environment.get('EMAIL'));",
              "pm.workflow.display.show('Status Code', input.details.code);",
            ].join('\n'),
          },
        },
        {
          id: 'disp_bad',
          type: 'display',
          position: { x: 560, y: 200 },
          data: {
            label: 'Broken',
            display_format: 'custom',
            display_script: "pm.workflow.display.show('Before', 1); missingFn();",
          },
        },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'h', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'e2', source: 'h', target: 'disp_ok', sourceHandle: 'success', targetHandle: 'in' },
        { id: 'e3', source: 'h', target: 'disp_bad', sourceHandle: 'success', targetHandle: 'in' },
      ],
    };

    const res = await executeWorkflow(definition, {
      mode: 'test',
      envVariables: { EMAIL: 'qa@example.com' },
      adapter,
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    const okEvt = events.find((e) => e.type === 'node_status' && e.nodeId === 'disp_ok');
    assert.ok(okEvt && okEvt.type === 'node_status');
    assert.equal(okEvt.status, 'passed');
    assert.deepEqual(
      okEvt.output?.display_rows?.map((r) => [r.label, r.value]),
      [
        ['Email', 'qa@example.com'],
        ['Status Code', '201'],
      ]
    );

    const badEvt = events.find((e) => e.type === 'node_status' && e.nodeId === 'disp_bad');
    assert.ok(badEvt && badEvt.type === 'node_status');
    assert.equal(badEvt.status, 'failed');
    assert.match(badEvt.output?.error || '', /missingFn/);
    assert.deepEqual(badEvt.output?.display_rows?.map((r) => r.label), ['Before']);

    const badStep = res.steps.find((st) => st.nodeId === 'disp_bad');
    assert.match(badStep?.error || '', /missingFn/);
    assert.ok(
      events.some(
        (e) => e.type === 'log' && e.level === 'error' && /Display script error/.test(e.message)
      )
    );
    assert.equal(res.steps.find((st) => st.nodeId === 'disp_ok')?.status, 'passed');
  });
});
