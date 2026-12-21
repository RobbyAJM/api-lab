// The workflow logic below lives in Rust (packages/app-logic/src/workflow) with its full
// test suite. These tests cover only the TypeScript glue: what the wrappers send, the
// shapes they hand back, caller objects reattached by index, and absent values.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowRun } from '@api-lab/api-types';
import type { WorkflowRunResult, WorkflowStepTrace } from './workflowRunner.ts';
import {
  buildHistoryRunCopyText,
  buildWorkflowRunPayload,
  computeRunDelta,
  extractProtocolsFromStepsOrDefinition,
  formatRunDuration,
  parseWorkflowRunSummary,
  sanitizeStepTargetLabel,
} from './workflowRunHistory.ts';
import {
  buildConsoleVariableRows,
  formatBytes,
  getStepHeaderEntries,
  getStepRequestHeaderEntries,
  getStepStatusSummary,
  resolveConsoleFailureAutoOpen,
} from './workflowConsole.ts';
import {
  applyVariableRule,
  computePersistentVariableUpdates,
  describeVariableRule,
  formatPersistentVariableUpdate,
} from './workflowPersistentVariables.ts';
import { buildWorkflowVariableCatalog, countWorkflowVariables } from './workflowVariableCatalog.ts';
import {
  extractResponsePathSuggestions,
  filterResponsePathSuggestions,
  suggestVariableNameFromPath,
} from './workflowExtractorAssist.ts';
import { autoLayoutWorkflowNodes } from './workflowLayout.ts';

function step(overrides: Partial<WorkflowStepTrace> = {}): WorkflowStepTrace {
  return {
    id: 's1',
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

function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'run_1',
    workflow_id: 'wf_1',
    workspace_id: 'ws_1',
    triggered_by: 'user_1',
    workflow_version: 4,
    workflow_is_draft: false,
    environment_id: null,
    environment_name: null,
    client_version: '0.12.0',
    mode: 'test',
    status: 'passed',
    total_steps: 1,
    passed_assertions: 1,
    failed_assertions: 0,
    duration_ms: 240,
    summary: { steps: [] },
    started_at: '2026-12-02T10:00:00.000Z',
    finished_at: '2026-12-02T10:00:00.240Z',
    ...overrides,
  } as WorkflowRun;
}

const definition: WorkflowDefinition = {
  schema_version: 1,
  nodes: [
    {
      id: 's1',
      type: 'start',
      position: { x: 0, y: 0 },
      data: { label: 'Login flow', variables: [{ id: 'sv1', key: 'user', value: 'alice', type: 'persistent' }] },
    },
    {
      id: 'login',
      type: 'http_request',
      position: { x: 0, y: 0 },
      data: { label: 'Login', body: 'large body never sent', extractors: [{ id: 'x1', variable: 'token', source: 'body.json.token' }] },
    },
  ],
  edges: [{ id: 'e', source: 's1', target: 'login' }],
  variables: [{ id: 'w1', key: 'counter', value: '3', type: 'persistent', rule: { type: 'increment', step: 1 } }],
};

test('run history: payloads keep env keys only, summaries and deltas round-trip', () => {
  const result: WorkflowRunResult = {
    runId: 'local_1',
    mode: 'test',
    status: 'failed',
    durationMs: 540,
    totalSteps: 1,
    passedAssertions: 0,
    failedAssertions: 1,
    startedAt: '2026-12-02T10:00:00.000Z',
    finishedAt: '2026-12-02T10:00:00.540Z',
    variables: {},
    variableEntries: {},
    environmentUpdates: { b_token: 'secret_value', a_id: '1' },
    steps: [
      step({
        status: 'failed',
        error: 'Boom',
        request: { protocol: 'http', method: 'post', url: 'https://api.test/orders?key=123', body: 'request body' },
        output: { nodeId: 'n_http', protocol: 'http', status_code: 500, status_text: 'Oops', body: { secret: 'resp' } },
        assertions: [{ id: 'a', name: 'Status ok', passed: false }],
      }),
    ],
  };
  const payload = buildWorkflowRunPayload(
    { workflowVersion: 4, workflowIsDraft: true, environmentName: 'Staging', clientVersion: '0.12.0', definition },
    result
  );
  assert.deepEqual(payload.summary.meta?.envSyncedKeys, ['a_id', 'b_token']);
  assert.deepEqual(payload.summary.meta?.protocols, ['http']);
  assert.equal(payload.summary.meta?.nodeCount, 2);
  assert.equal(payload.summary.steps?.[0].targetLabel, 'POST https://api.test/orders');
  assert.equal(payload.summary.steps?.[0].statusCodeLabel, '500 Oops');
  for (const secret of ['secret_value', 'key=123', 'request body', 'resp']) {
    assert.equal(JSON.stringify(payload).includes(secret), false, secret);
  }

  const saved = run({ status: 'failed', summary: payload.summary });
  const parsed = parseWorkflowRunSummary(saved);
  assert.deepEqual(parsed.firstFailure, { nodeId: 'n_http', nodeLabel: 'Create Order', message: 'Boom' });
  assert.equal(parsed.failedSteps, 1);

  assert.equal(computeRunDelta(saved, undefined), null);
  assert.equal(computeRunDelta(saved, run({ duration_ms: 140 }))?.durationDeltaLabel, '+100ms');
  assert.equal(formatRunDuration(1240), '1.24s');
  assert.match(buildHistoryRunCopyText(saved), /^### Workflow Run — FAILED\n/);
  assert.equal(sanitizeStepTargetLabel(undefined), undefined);
  assert.deepEqual(extractProtocolsFromStepsOrDefinition([], definition), ['http']);

  // A passing assertion named with an unpaired UTF-16 surrogate (JSON.stringify writes it as
  // a \u escape) must not stop the history record from being built.
  const lone = buildWorkflowRunPayload(
    { workflowVersion: 4, workflowIsDraft: false, definition },
    {
      ...result,
      status: 'passed',
      failedAssertions: 0,
      passedAssertions: 1,
      steps: [step({ assertions: [{ id: 'p', name: 'ok \uD800', passed: true }] })],
    }
  );
  assert.equal(lone.status, 'passed');
});

test('console: summaries, headers, rows and auto-open', () => {
  const failed = step({
    status: 'failed',
    output: { nodeId: 'n', protocol: 'grpc', status_code: 14, status_message: 'UNAVAILABLE', response_size_bytes: 2048, metadata: { b: '2', a: ['1', '2'] } },
    request: { protocol: 'grpc', metadata: { z: '1' }, headers: { ignored: 'x' } },
  });
  assert.deepEqual(getStepStatusSummary(failed), {
    statusLabel: 'FAILED',
    statusCodeLabel: 'gRPC 14 UNAVAILABLE',
    tone: 'fail',
    durationLabel: '180ms',
    sizeLabel: '2.0 KB',
  });
  assert.equal(formatBytes(undefined), null);
  assert.equal(formatBytes(512), '512 B');
  assert.deepEqual(getStepHeaderEntries(failed.output), [['a', '1, 2'], ['b', '2']]);
  assert.deepEqual(getStepHeaderEntries(undefined), []);
  assert.deepEqual(getStepRequestHeaderEntries(failed.request), [['z', '1']]);

  const rows = buildConsoleVariableRows(
    { local: '1', env: '2' },
    { env: { key: 'env', value: '2', scope: 'environment', source: 'Post-script · Login', syncedToEnvironment: true } },
    'all'
  );
  assert.deepEqual(
    rows.map((r) => [r.key, r.scope, r.source, r.syncedToEnvironment]),
    [
      ['env', 'environment', 'Post-script · Login', true],
      ['local', 'local', 'Workflow', undefined],
    ]
  );

  const open = resolveConsoleFailureAutoOpen({ runId: 'r1', mode: 'test', status: 'failed', steps: [failed] }, null);
  assert.deepEqual(open, { shouldOpen: true, autoOpenKey: 'run:r1', failedStepId: 's1' });
});

test('persistent variables: rule results and updates', () => {
  assert.deepEqual(applyVariableRule('4', { type: 'increment', step: 1 }), { ok: true, value: '5' });
  assert.deepEqual(applyVariableRule('x', { type: 'increment', step: 1 }), { ok: false, reason: '"x" is not a number' });
  assert.equal(describeVariableRule({ type: 'increment', step: -2 }), '-2 per run');
  assert.equal(describeVariableRule(undefined), null);

  const { updates, warnings } = computePersistentVariableUpdates(definition, [
    { key: 'user', value: 'bob', startNodeId: 's1' },
  ]);
  assert.deepEqual(updates, [
    { itemId: 'w1', key: 'counter', previous: '3', next: '4', reason: 'rule' },
    { itemId: 'sv1', key: 'user', previous: 'alice', next: 'bob', reason: 'script', startNodeId: 's1' },
  ]);
  assert.deepEqual(warnings, []);
  // A temporary variable holding an unpaired surrogate is ignored, not an error for the run.
  const withLone = computePersistentVariableUpdates(definition, [
    { key: 'scratch', value: 'a\uD800b' },
    { key: 'user', value: 'bob', startNodeId: 's1' },
  ]);
  assert.deepEqual(withLone.updates, updates);
  assert.equal(formatPersistentVariableUpdate(updates[1]), 'user: alice → bob (set by script)');
});

test('variable catalog: entries point at the caller’s own items', () => {
  const groups = buildWorkflowVariableCatalog(definition, { nodeStates: { login: { status: 'failed' } } } as never);
  const entries = groups.flatMap((g) => g.entries);
  assert.equal(countWorkflowVariables(groups), 3);
  const counter = entries.find((e) => e.key === 'counter');
  assert.equal(counter?.item, definition.variables?.[0]);
  assert.equal(entries.find((e) => e.key === 'user')?.item, definition.nodes[0].data.variables?.[0]);
  const token = entries.find((e) => e.key === 'token');
  assert.equal(token?.item, undefined);
  assert.equal(token?.note, 'Not found in the last Login run');
  assert.equal('itemRef' in (counter ?? {}), false);
});

test('extractor assist: suggestions, ranking by the caller’s objects, names', () => {
  const suggestions = extractResponsePathSuggestions({
    nodeId: 'n',
    protocol: 'http',
    status_code: 200,
    body: { data: { accessToken: 'tok' } },
  });
  assert.deepEqual(suggestions[0], {
    path: 'body.json.data.accessToken',
    leafKey: 'accessToken',
    category: 'body',
    valueType: 'string',
    previewValue: '"tok"',
  });
  assert.deepEqual(extractResponsePathSuggestions(undefined), []);
  const ranked = filterResponsePathSuggestions(suggestions, 'token');
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0], suggestions[0]);
  assert.equal(suggestVariableNameFromPath('body.json.data.accessToken'), 'access_token');
});

test('auto-layout: positions and loop sizes applied, untouched nodes kept', () => {
  const nodes: WorkflowNode[] = [
    { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
    { id: 'L', type: 'loop', position: { x: 9, y: 9 }, data: { label: 'Loop' } },
    { id: 'c1', type: 'http_request', parentId: 'L', position: { x: 0, y: 0 }, data: { label: 'C1' } },
    { id: 'n1', type: 'note', parentId: 'start', position: { x: 5, y: 5 }, data: { label: 'Note' } },
  ];
  const edges: WorkflowEdge[] = [{ id: 'e', source: 'start', target: 'L' }];
  const laidOut = autoLayoutWorkflowNodes(nodes, edges);
  assert.equal(laidOut[3], nodes[3], 'a child of a non-loop node is left alone');
  assert.deepEqual(laidOut[2].position, { x: 32, y: 64 });
  assert.ok((laidOut[1].width ?? 0) >= 320);
  assert.ok((laidOut[1].height ?? 0) >= 200);
  assert.equal(laidOut[0].width, undefined);
  assert.deepEqual(autoLayoutWorkflowNodes([], []), []);
});
