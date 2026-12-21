import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowRun, WorkflowRunStepSummary } from '@api-lab/api-types';
import {
  filterWorkflowRuns,
  formatRelativeRunTime,
  groupRecordedStepsByStartNode,
} from './workflowRunHistory.ts';

// Payloads, summaries, durations, deltas and reports are built in Rust
// (packages/app-logic/src/workflow); see workflowBridge.test.ts for the glue.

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

  it('formats relative timestamps', () => {
    const now = Date.parse('2026-12-02T10:10:00.000Z');
    assert.equal(formatRelativeRunTime('2026-12-02T10:09:40.000Z', now), 'just now');
    assert.equal(formatRelativeRunTime('2026-12-02T10:06:00.000Z', now), '4m ago');
    assert.equal(formatRelativeRunTime('2026-12-02T07:00:00.000Z', now), '3h ago');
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
