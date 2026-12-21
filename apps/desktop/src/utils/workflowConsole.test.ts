import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowStepTrace } from './workflowRunner.ts';
// Status summaries, byte sizes, header rows, Vars rows and the auto-open decision are
// computed in Rust (packages/app-logic/src/workflow); see workflowBridge.test.ts.
import {
  buildStepCopyPayload,
  clampConsoleHeight,
  CONSOLE_DEFAULT_HEIGHT,
  CONSOLE_MAX_HEIGHT,
  CONSOLE_MIN_HEIGHT,
  filterTimelineSteps,
  findPrimaryFailedStep,
  formatStepRequestBody,
  formatStepResponseBody,
  getDefaultStepDetailTab,
  getStepAssertionItems,
  orderTimelineSteps,
} from './workflowConsole.ts';

function makeStep(overrides: Partial<WorkflowStepTrace> = {}): WorkflowStepTrace {
  return {
    id: 'step_1',
    nodeId: 'node_1',
    nodeLabel: 'Fetch User',
    nodeType: 'http_request',
    status: 'passed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.120Z',
    durationMs: 120,
    assertions: [],
    logs: [],
    ...overrides,
  };
}

describe('workflowConsole', () => {
  it('clamps console height within configured bounds', () => {
    assert.equal(clampConsoleHeight(80), CONSOLE_MIN_HEIGHT);
    assert.equal(clampConsoleHeight(900), CONSOLE_MAX_HEIGHT);
    assert.equal(clampConsoleHeight(310.6), 311);
    assert.equal(clampConsoleHeight(Number.NaN), CONSOLE_DEFAULT_HEIGHT);
  });

  it('orders steps chronologically in test mode and newest-first in live mode with accurate step numbers', () => {
    // Store keeps newest-first: [step3, step2, step1]
    const steps = [
      makeStep({ id: 'step_3', nodeLabel: 'Display' }),
      makeStep({ id: 'step_2', nodeLabel: 'Evaluate', status: 'failed' }),
      makeStep({ id: 'step_1', nodeLabel: 'HTTP Request' }),
    ];

    const testOrdered = orderTimelineSteps(steps, 'test');
    assert.deepEqual(
      testOrdered.map((x) => [x.stepNumber, x.step.id]),
      [
        [1, 'step_1'],
        [2, 'step_2'],
        [3, 'step_3'],
      ]
    );

    const liveOrdered = orderTimelineSteps(steps, 'live');
    assert.deepEqual(
      liveOrdered.map((x) => [x.stepNumber, x.step.id]),
      [
        [3, 'step_3'],
        [2, 'step_2'],
        [1, 'step_1'],
      ]
    );

    const onlyFailed = filterTimelineSteps(testOrdered, 'failed');
    assert.equal(onlyFailed.length, 1);
    assert.equal(onlyFailed[0].step.id, 'step_2');
  });

  it('identifies the chronologically earliest failing step', () => {
    // Newest-first: downstream Display failed after root HTTP node failed
    const steps = [
      makeStep({ id: 'step_display', nodeType: 'display', status: 'failed', error: 'Upstream error' }),
      makeStep({ id: 'step_http', nodeType: 'http_request', status: 'failed', error: 'Connection refused' }),
      makeStep({ id: 'step_ok', nodeType: 'http_request', status: 'passed' }),
    ];

    assert.equal(findPrimaryFailedStep(steps)?.id, 'step_http');
  });

  it('formats HTTP JSON response body and copy payload', () => {
    const step = makeStep({
      status: 'failed',
      durationMs: 245,
      error: 'Status 200: expected 200 got 500',
      output: {
        nodeId: 'node_1',
        protocol: 'http',
        status_code: 500,
        status_text: 'Internal Server Error',
        response_time_ms: 238,
        response_size_bytes: 2048,
        headers: {
          'x-trace-id': 'abc-123',
          'content-type': 'application/json',
          'set-cookie': ['a=1', 'b=2'],
        },
        body: { error: 'DB_TIMEOUT', retryable: true },
        body_text: '{"error":"DB_TIMEOUT","retryable":true}',
      },
      assertions: [
        {
          id: 'a1',
          name: 'Status 200',
          target: 'status_code',
          operator: 'equals',
          expected: '200',
          actual: 500,
          passed: false,
          error: 'Expected 200, got 500',
        },
      ],
      logs: ['[Pre] attached token', '[Post] received 500'],
    });

    const body = formatStepResponseBody(step);
    assert.equal(body.label, 'Response');
    assert.equal(body.format, 'json');
    assert.equal(body.isJson, true);
    assert.equal(body.isEmpty, false);
    assert.match(body.text, /"DB_TIMEOUT"/);

    assert.equal(getDefaultStepDetailTab(step), 'response');
    assert.match(buildStepCopyPayload(step, 'response'), /DB_TIMEOUT/);
    assert.match(buildStepCopyPayload(step, 'headers'), /content-type: application\/json/);
    assert.match(buildStepCopyPayload(step, 'tests'), /\[FAIL\] Status 200 — Expected 200, got 500/);
    assert.equal(buildStepCopyPayload(step, 'logs'), '[Pre] attached token\n[Post] received 500');
  });

  it('formats gRPC, FIX, Display tests, and Assert gate defaults accurately', () => {
    const grpcStep = makeStep({
      nodeType: 'grpc_unary',
      status: 'failed',
      output: {
        nodeId: 'g1',
        protocol: 'grpc',
        status_code: 14,
        status_message: 'UNAVAILABLE',
        metadata: { 'grpc-status': '14' },
        body_text: '{"detail":"upstream down"}',
      },
    });
    assert.equal(formatStepResponseBody(grpcStep).isJson, true);

    const fixStep = makeStep({
      nodeType: 'fix_session',
      output: {
        nodeId: 'f1',
        protocol: 'fix',
        status_text: '35=W',
        fix_message: {
          direction: 'in',
          raw: '35=W|55=XAUUSD|270=3650.5',
          fields: [
            ['35', 'W'],
            ['55', 'XAUUSD'],
          ],
          message_type: 'W',
          is_admin: false,
          timestamp: '2026-01-01T00:00:00Z',
        },
      },
    });
    const fixBody = formatStepResponseBody(fixStep);
    assert.equal(fixBody.label, 'FIX Message');
    assert.equal(fixBody.text, '35=W|55=XAUUSD|270=3650.5');

    const assertStep = makeStep({
      nodeType: 'assert',
      status: 'failed',
      assertions: [{ id: 'r1', name: 'Body ok', target: 'body.ok', operator: 'equals', passed: false, error: 'got false' }],
    });
    assert.equal(getDefaultStepDetailTab(assertStep), 'tests');

    const displayStep = makeStep({
      nodeType: 'display',
      status: 'failed',
      assertions: [],
      output: {
        nodeId: 'd1',
        protocol: 'utility',
        tests: [{ id: 't1', name: 'Status is 200', passed: false, error: 'got 500' }],
      },
    });
    assert.equal(getStepAssertionItems(displayStep).length, 1);
    assert.equal(getStepAssertionItems(displayStep)[0].name, 'Status is 200');

    // HTML detection & formatting for syntax highlighting
    const htmlStep = makeStep({
      output: {
        nodeId: 'h_html',
        protocol: 'http',
        status_code: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
        body: '<html><body><h1>Hello</h1></body></html>',
      },
    });
    const htmlBody = formatStepResponseBody(htmlStep);
    assert.equal(htmlBody.format, 'html');
    assert.equal(htmlBody.isJson, false);
    assert.match(htmlBody.text, /<h1>Hello<\/h1>/);

    // Plain text detection
    const textStep = makeStep({
      output: {
        nodeId: 'h_txt',
        protocol: 'http',
        status_code: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'pong',
      },
    });
    const textBody = formatStepResponseBody(textStep);
    assert.equal(textBody.format, 'text');
    assert.equal(textBody.text, 'pong');
  });

  it('formats HTTP, gRPC, and FIX request snapshots and copy payloads accurately', () => {
    const httpStep = makeStep({
      request: {
        protocol: 'http',
        method: 'POST',
        url: 'https://api.example.com/orders',
        query_params: [['dry_run', 'true']],
        headers: {
          'Idempotency-Key': 'uuid-123',
          'Content-Type': 'application/json',
        },
        body_type: 'json',
        body: '{"amount":100,"currency":"USD"}',
      },
    });

    const reqBody = formatStepRequestBody(httpStep.request);
    assert.equal(reqBody.format, 'json');
    assert.equal(reqBody.isEmpty, false);
    assert.match(reqBody.text, /"currency": "USD"/);

    const copiedHttp = buildStepCopyPayload(httpStep, 'request');
    assert.match(copiedHttp, /^POST https:\/\/api\.example\.com\/orders/);
    assert.match(copiedHttp, /dry_run=true/);
    assert.match(copiedHttp, /Idempotency-Key: uuid-123/);
    assert.match(copiedHttp, /"amount": 100/);

    const grpcStep = makeStep({
      nodeType: 'grpc_unary',
      request: {
        protocol: 'grpc',
        server_address: 'grpc.example.com:443',
        service: 'orders.OrderService',
        grpc_method: 'Create',
        use_tls: true,
        metadata: { authorization: 'Bearer tok', 'x-idem': 'g-1' },
        payload: { qty: 3 },
      },
    });
    const grpcReqBody = formatStepRequestBody(grpcStep.request);
    assert.equal(grpcReqBody.format, 'json');
    assert.match(grpcReqBody.text, /"qty": 3/);
    const copiedGrpc = buildStepCopyPayload(grpcStep, 'request');
    assert.match(copiedGrpc, /gRPC grpc\.example\.com:443 · orders\.OrderService\/Create \(TLS\)/);
    assert.match(copiedGrpc, /x-idem: g-1/);

    const fixStep = makeStep({
      nodeType: 'fix_send',
      request: {
        protocol: 'fix',
        fix_message: '35=D|55=XAUUSD|38=10',
      },
    });
    const fixReqBody = formatStepRequestBody(fixStep.request);
    assert.equal(fixReqBody.format, 'text');
    assert.equal(fixReqBody.text, '35=D|55=XAUUSD|38=10');
    assert.equal(buildStepCopyPayload(fixStep, 'request'), '35=D|55=XAUUSD|38=10');
  });
});
