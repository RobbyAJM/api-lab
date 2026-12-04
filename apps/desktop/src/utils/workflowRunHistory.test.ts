import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition, WorkflowRun, WorkflowRunStepSummary } from '@api-lab/api-types';
import type { WorkflowRunResult, WorkflowStepTrace } from './workflowRunner.ts';
import {
  buildHistoryRunCopyText,
  buildWorkflowRunPayload,
  computeRunDelta,
  filterWorkflowRuns,
  formatRelativeRunTime,
  formatRunDuration,
  parseWorkflowRunSummary,
  sanitizeStepTargetLabel,
  groupRecordedStepsByStartNode,
} from './workflowRunHistory.ts';

function makeDef(): WorkflowDefinition {
  return {
    schema_version: 1,
    nodes: [
      { id: 'n_start', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
      { id: 'n_http', type: 'http_request', position: { x: 200, y: 0 }, data: { label: 'Create Order' } },
      { id: 'n_grpc', type: 'grpc_unary', position: { x: 400, y: 0 }, data: { label: 'Verify Ledger' } },
    ],
    edges: [
      { id: 'e1', source: 'n_start', target: 'n_http' },
      { id: 'e2', source: 'n_http', target: 'n_grpc' },
    ],
    settings: { stop_on_failure: true },
  };
}

function makeStep(overrides: Partial<WorkflowStepTrace> = {}): WorkflowStepTrace {
  return {
    id: 'step_1',
    nodeId: 'n_http',
    nodeLabel: 'Create Order',
    nodeType: 'http_request',
    status: 'passed',
    startedAt: '2026-12-02T10:00:00.000Z',
    finishedAt: '2026-12-02T10:00:00.180Z',
    durationMs: 180,
    assertions: [],
    logs: [],
    ...overrides,
  };
}

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'run_1',
    workflow_id: 'wf_1',
    workspace_id: 'ws_1',
    triggered_by: 'user_1',
    triggered_by_user: {
      id: 'user_1',
      name: 'Robby Alvian',
      email: 'robby@example.com',
      avatar: 'bottts:robby',
    },
    workflow_version: 4,
    workflow_is_draft: false,
    environment_id: 'env_1',
    environment_name: 'Staging',
    client_version: '0.12.0',
    mode: 'test',
    status: 'passed',
    total_steps: 2,
    passed_assertions: 3,
    failed_assertions: 0,
    duration_ms: 240,
    summary: { steps: [] },
    started_at: '2026-12-02T10:00:00.000Z',
    finished_at: '2026-12-02T10:00:00.240Z',
    ...overrides,
  };
}

describe('workflowRunHistory', () => {
  it('sanitizes HTTP query strings and formats gRPC/FIX targets without leaking secrets', () => {
    assert.equal(
      sanitizeStepTargetLabel({
        protocol: 'http',
        method: 'post',
        url: 'https://api.example.com/v1/orders?api_key=supersecret&token=xyz#frag',
      }),
      'POST https://api.example.com/v1/orders'
    );
    assert.equal(
      sanitizeStepTargetLabel({
        protocol: 'grpc',
        server_address: 'localhost:50051',
        service: 'orders.OrderService',
        grpc_method: 'Create',
      }),
      'gRPC orders.OrderService/Create'
    );
    assert.equal(
      sanitizeStepTargetLabel({
        protocol: 'fix',
        fix_host: '127.0.0.1',
        fix_port: '9876',
        sender_comp_id: 'CLIENT1',
        target_comp_id: 'BROKER1',
        fix_message: '8=FIX.4.4|554=secretpassword|',
      }),
      'FIX 127.0.0.1:9876 · CLIENT1 → BROKER1'
    );
  });

  it('builds enriched run payload with run-start snapshot, root cause, and key-only env sync metadata', () => {
    const result: WorkflowRunResult = {
      runId: 'local_1',
      mode: 'test',
      status: 'failed',
      durationMs: 540,
      totalSteps: 2,
      passedAssertions: 1,
      failedAssertions: 1,
      startedAt: '2026-12-02T10:00:00.000Z',
      finishedAt: '2026-12-02T10:00:00.540Z',
      variables: { secret_token: 'do_not_persist' },
      variableEntries: {},
      environmentUpdates: { auth_token: 'super_secret_value', order_id: '123' },
      steps: [
        makeStep({
          id: 's1',
          nodeId: 'n_http',
          nodeLabel: 'Create Order',
          status: 'passed',
          request: { protocol: 'http', method: 'POST', url: 'https://api.test/orders?key=123' },
          output: { protocol: 'http', status_code: 201, status_text: 'Created', response_time_ms: 180 },
          assertions: [{ id: 'a1', name: 'Status is 201', passed: true }],
        }),
        makeStep({
          id: 's2',
          nodeId: 'n_grpc',
          nodeLabel: 'Verify Ledger',
          nodeType: 'grpc_unary',
          status: 'failed',
          durationMs: 360,
          error: 'gRPC 14 UNAVAILABLE',
          request: { protocol: 'grpc', service: 'ledger.Service', grpc_method: 'Verify' },
          output: { protocol: 'grpc', status_code: 14, status_message: 'UNAVAILABLE' },
          assertions: [{ id: 'a2', name: 'Ledger synced', passed: false, error: 'Expected ok' }],
        }),
      ],
    };

    const payload = buildWorkflowRunPayload(
      {
        workflowVersion: 4,
        workflowIsDraft: true,
        environmentId: 'env_1',
        environmentName: 'Staging',
        clientVersion: '0.12.0',
        definition: makeDef(),
      },
      result
    );

    assert.equal(payload.workflow_version, 4);
    assert.equal(payload.workflow_is_draft, true);
    assert.equal(payload.environment_name, 'Staging');
    assert.equal(payload.client_version, '0.12.0');
    assert.deepEqual(payload.summary.meta?.protocols, ['http', 'grpc']);
    assert.equal(payload.summary.meta?.passedSteps, 1);
    assert.equal(payload.summary.meta?.failedSteps, 1);
    assert.equal(payload.summary.meta?.firstErrorNodeId, 'n_grpc');
    assert.equal(payload.summary.meta?.firstErrorNodeLabel, 'Verify Ledger');
    assert.equal(payload.summary.meta?.firstErrorMessage, 'gRPC 14 UNAVAILABLE');
    // Env keys stored, NEVER secret values
    assert.deepEqual(payload.summary.meta?.envSyncedKeys, ['auth_token', 'order_id']);
    assert.equal(JSON.stringify(payload).includes('super_secret_value'), false);
    assert.equal(JSON.stringify(payload).includes('key=123'), false);
    assert.equal(payload.summary.steps?.[0].targetLabel, 'POST https://api.test/orders');
    assert.equal(payload.summary.steps?.[0].statusCodeLabel, '201 Created');
  });

  it('parses legacy minimal summaries gracefully', () => {
    const legacyRun = makeRun({
      status: 'failed',
      workflow_version: null,
      summary: {
        steps: [
          {
            nodeId: 'n1',
            nodeLabel: 'Legacy Step',
            status: 'failed',
            durationMs: 90,
            error: 'Timeout',
            assertionsPassed: 0,
            assertionsFailed: 1,
          },
        ],
      },
    });

    const parsed = parseWorkflowRunSummary(legacyRun);
    assert.equal(parsed.steps.length, 1);
    assert.equal(parsed.failedSteps, 1);
    assert.equal(parsed.firstFailure?.nodeLabel, 'Legacy Step');
    assert.equal(parsed.firstFailure?.message, 'Timeout');
  });

  it('filters runs by status, current user, and current workflow version', () => {
    const runs = [
      makeRun({ id: 'r1', status: 'passed', triggered_by: 'u1', workflow_version: 5 }),
      makeRun({ id: 'r2', status: 'failed', triggered_by: 'u2', workflow_version: 5 }),
      makeRun({ id: 'r3', status: 'error', triggered_by: 'u1', workflow_version: 4 }),
    ];

    assert.deepEqual(
      filterWorkflowRuns(runs, { status: 'failed' }).map((r) => r.id),
      ['r2', 'r3']
    );
    assert.deepEqual(
      filterWorkflowRuns(runs, { status: 'all', onlyMine: true, currentUserId: 'u1' }).map((r) => r.id),
      ['r1', 'r3']
    );
    assert.deepEqual(
      filterWorkflowRuns(runs, {
        status: 'all',
        onlyCurrentVersion: true,
        currentVersion: 5,
      }).map((r) => r.id),
      ['r1', 'r2']
    );
  });

  it('formats durations, relative timestamps, deltas, and Markdown report', () => {
    assert.equal(formatRunDuration(145), '145ms');
    assert.equal(formatRunDuration(1240), '1.24s');
    assert.equal(formatRunDuration(15200), '15.2s');
    assert.equal(formatRunDuration(74000), '1m 14s');

    const now = Date.parse('2026-12-02T10:10:00.000Z');
    assert.equal(formatRelativeRunTime('2026-12-02T10:09:40.000Z', now), 'just now');
    assert.equal(formatRelativeRunTime('2026-12-02T10:06:00.000Z', now), '4m ago');
    assert.equal(formatRelativeRunTime('2026-12-02T07:00:00.000Z', now), '3h ago');

    const prev = makeRun({ status: 'passed', duration_ms: 200 });
    const curr = makeRun({ status: 'failed', duration_ms: 350 });
    const delta = computeRunDelta(curr, prev);
    assert.equal(delta?.durationDeltaMs, 150);
    assert.equal(delta?.durationDeltaLabel, '+150ms');
    assert.equal(delta?.statusTransition, 'regressed');

    const report = buildHistoryRunCopyText(makeRun({ workflow_is_draft: true }));
    assert.ok(report.includes('v4 (draft)'));
    assert.ok(report.includes('Robby Alvian'));
    assert.ok(report.includes('Staging'));
    assert.ok(report.includes('v0.12.0'));
  });
});

describe('groupRecordedStepsByStartNode', () => {
  const rs = (
    nodeId: string,
    startNodeId?: string,
    startNodeLabel?: string,
    status = 'passed'
  ): WorkflowRunStepSummary => ({
    nodeId,
    nodeLabel: nodeId,
    status,
    durationMs: 1,
    assertionsPassed: 0,
    assertionsFailed: 0,
    ...(startNodeId ? { startNodeId } : {}),
    ...(startNodeLabel ? { startNodeLabel } : {}),
  });

  it('groups by start node in first-seen order, keeping chronological step numbers', () => {
    const groups = groupRecordedStepsByStartNode([
      rs('login-copy', 's2', 'Start #2'),
      rs('login', 's1', 'Start #1'),
      rs('otp-copy', 's2', 'Start #2', 'failed'),
      rs('otp', 's1', 'Start #1'),
      rs('display'),
    ]);
    assert.deepEqual(
      groups.map((g) => [g.label, g.items.map((i) => i.stepNumber), g.failedCount]),
      [
        ['Start #2', [1, 3], 1],
        ['Start #1', [2, 4], 0],
        ['Workflow', [5], 0],
      ]
    );
  });

  it('falls back to "Start" label and returns a single group for single-start runs', () => {
    const groups = groupRecordedStepsByStartNode([rs('a', 's1'), rs('b', 's1')]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].label, 'Start');
    assert.deepEqual(groupRecordedStepsByStartNode([]), []);
  });
});
