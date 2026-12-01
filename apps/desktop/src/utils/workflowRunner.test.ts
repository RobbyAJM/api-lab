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
});
