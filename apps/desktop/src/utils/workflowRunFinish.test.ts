import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition } from '@api-lab/api-types';
import { environmentSyncLogLine, finishWorkflowRun, syncRunEnvironment } from './workflowRunFinish.ts';
import type { WorkflowRunResult } from './workflowRunner.ts';

const definition: WorkflowDefinition = { schema_version: 1, nodes: [], edges: [] };

function result(environmentUpdates: Record<string, string> = {}): WorkflowRunResult {
  return {
    runId: 'run_1',
    mode: 'test',
    status: 'passed',
    durationMs: 12,
    totalSteps: 0,
    passedAssertions: 0,
    failedAssertions: 0,
    steps: [],
    variables: {},
    variableEntries: {},
    environmentUpdates,
    persistentUpdates: [],
    startedAt: '2026-12-15T00:00:00Z',
    finishedAt: '2026-12-15T00:00:01Z',
  };
}

function envApi(existing: Array<{ id: string; key: string; value: string }> = []) {
  const calls: string[] = [];
  return {
    calls,
    api: {
      get: async <T,>(path: string) => {
        calls.push(`GET ${path}`);
        return existing as T;
      },
      post: async <T,>(path: string) => {
        calls.push(`POST ${path}`);
        return {} as T;
      },
      put: async <T,>(path: string) => {
        calls.push(`PUT ${path}`);
        return {} as T;
      },
    },
  };
}

const snapshot = { workflowVersion: 3, workflowIsDraft: false, environmentId: 'env1', definition };

test('finish: syncs pm.environment.set values and saves the run', async () => {
  const env = envApi([{ id: 'v1', key: 'TOKEN', value: 'old' }]);
  const saved: any[] = [];
  const outcome = await finishWorkflowRun(
    { workflowId: 'wf1', snapshot, environmentId: 'env1' },
    result({ TOKEN: 'new', NEW_KEY: 'x' }),
    { envApi: env.api, saveRun: async (id, payload) => (saved.push({ id, payload }), { id: 'hist-1' }) }
  );
  assert.deepEqual(outcome.environment.syncedKeys.sort(), ['NEW_KEY', 'TOKEN']);
  assert.ok(env.calls.includes('PUT /variables/v1/local-value'));
  assert.ok(env.calls.includes('POST /environments/env1/variables'));
  assert.equal(outcome.saved, true);
  assert.equal(outcome.savedRunId, 'hist-1');
  assert.equal(saved[0].id, 'wf1');
  assert.equal(saved[0].payload.status, 'passed');
  assert.equal(saved[0].payload.workflow_version, 3);
});

test('finish: no environment, sync off, and failures are reported, never thrown', async () => {
  const env = envApi();
  assert.deepEqual(await syncRunEnvironment(result({ A: '1' }), { environmentId: null }, env.api), {
    keys: ['A'],
    syncedKeys: [],
    confirmedKeys: [],
    skipped: 'no_environment',
  });
  assert.equal((await syncRunEnvironment(result({ A: '1' }), { environmentId: 'env1', syncEnvironment: false }, env.api)).skipped, 'disabled');
  assert.deepEqual(await syncRunEnvironment(result(), { environmentId: 'env1' }, env.api), { keys: [], syncedKeys: [], confirmedKeys: [] });
  assert.equal(env.calls.length, 0);

  const failing = {
    get: async () => {
      throw new Error('offline');
    },
    post: async () => ({}) as any,
    put: async () => ({}) as any,
  };
  const outcome = await finishWorkflowRun({ workflowId: 'wf1', snapshot, environmentId: 'env1' }, result({ A: '1' }), {
    envApi: failing as any,
    saveRun: async () => {
      throw new Error('server down');
    },
  });
  assert.equal(outcome.environment.error, 'offline');
  assert.equal(outcome.saved, false);
  assert.equal(outcome.saveError, 'server down');
});

test('finish: history lists only environment writes that happened', async () => {
  const saveTo = (sink: any[]) => async (_id: string, payload: any) => (sink.push(payload), { id: 'h' });
  const off: any[] = [];
  await finishWorkflowRun({ workflowId: 'wf1', snapshot, environmentId: 'env1', syncEnvironment: false }, result({ K: '1' }), {
    envApi: envApi().api,
    saveRun: saveTo(off),
  });
  assert.equal(off[0].summary.meta.envSyncedKeys, undefined, 'sync_environment: false records no writes');

  const done: any[] = [];
  await finishWorkflowRun({ workflowId: 'wf1', snapshot, environmentId: 'env1' }, result({ K: '1' }), {
    envApi: envApi().api,
    saveRun: saveTo(done),
  });
  assert.deepEqual(done[0].summary.meta.envSyncedKeys, ['K']);

  // A later write fails: the key already at its value stays confirmed, the failed one does not.
  const partial: any[] = [];
  const api = {
    get: async () => [
      { id: 'va', key: 'A', value: '1', local_value: null },
      { id: 'vb', key: 'B', value: 'old', local_value: null },
    ],
    post: async () => ({}),
    put: async () => {
      throw new Error('offline');
    },
  };
  const out = await finishWorkflowRun({ workflowId: 'wf1', snapshot, environmentId: 'env1' }, result({ A: '1', B: 'new' }), {
    envApi: api as any,
    saveRun: saveTo(partial),
  });
  assert.deepEqual(out.environment.syncedKeys, []);
  assert.deepEqual(partial[0].summary.meta.envSyncedKeys, ['A']);
});

test('finish: console lines match the editor', () => {
  assert.equal(environmentSyncLogLine({ keys: [], syncedKeys: [] }), null);
  assert.equal(environmentSyncLogLine({ keys: ['A'], syncedKeys: ['A'] }), null);
  assert.deepEqual(environmentSyncLogLine({ keys: ['A', 'B'], syncedKeys: [], error: 'boom' }), {
    level: 'error',
    message: '[Env] Failed to sync environment variable(s) (A, B): boom',
  });
  assert.equal(environmentSyncLogLine({ keys: ['A'], syncedKeys: [], skipped: 'no_environment' })?.level, 'warn');
  assert.equal(environmentSyncLogLine({ keys: ['A'], syncedKeys: [], skipped: 'disabled' }), null);
});
