/**
 * What happens after a workflow run ends, shared by the editor's Run button and the MCP
 * `run_workflow` tool: `pm.environment.set` values are synced into the environment, and the
 * run is saved to the workflow's run history.
 *
 * Persistent workflow variables are not handled here: the editor writes them into its draft,
 * MCP reports them (see `mcpWorkflowTools.ts`).
 */

import type { WorkflowRun } from '@api-lab/api-types';
import { partiallyConfirmedKeys, partiallySyncedKeys, syncEnvironmentVariables, type EnvSyncApi } from './envSync.ts';
import { buildWorkflowRunPayload, type CreateWorkflowRunPayload, type WorkflowRunContextSnapshot } from './workflowRunHistory.ts';
import type { WorkflowRunResult } from './workflowRunner.ts';

export interface WorkflowRunFinishDeps {
  envApi: EnvSyncApi;
  /** `POST /workflows/{id}/runs`. */
  saveRun: (workflowId: string, payload: CreateWorkflowRunPayload) => Promise<WorkflowRun | unknown>;
}

export interface WorkflowRunFinishContext {
  workflowId: string;
  snapshot: WorkflowRunContextSnapshot;
  /** Environment that receives `pm.environment.set` values; none keeps them in the run. */
  environmentId: string | null;
  /** Skip the environment sync (MCP `sync_environment: false`). */
  syncEnvironment?: boolean;
}

export interface WorkflowEnvSyncOutcome {
  keys: string[];
  syncedKeys: string[];
  /** Keys whose run value is now in the environment (written, or already equal). */
  confirmedKeys: string[];
  /** Why nothing was written, when there were keys. */
  skipped?: 'no_environment' | 'disabled';
  error?: string;
}

export interface WorkflowRunFinishOutcome {
  environment: WorkflowEnvSyncOutcome;
  saved: boolean;
  /** Id of the run-history record, when the server returned one. */
  savedRunId?: string;
  saveError?: string;
}

function errorMessage(err: unknown): string {
  return (err as { message?: string })?.message || String(err);
}

export async function syncRunEnvironment(
  result: Pick<WorkflowRunResult, 'environmentUpdates'>,
  ctx: Pick<WorkflowRunFinishContext, 'environmentId' | 'syncEnvironment'>,
  api: EnvSyncApi
): Promise<WorkflowEnvSyncOutcome> {
  const updates = result.environmentUpdates || {};
  const keys = Object.keys(updates);
  if (keys.length === 0) return { keys, syncedKeys: [], confirmedKeys: [] };
  if (ctx.syncEnvironment === false) return { keys, syncedKeys: [], confirmedKeys: [], skipped: 'disabled' };
  if (!ctx.environmentId) return { keys, syncedKeys: [], confirmedKeys: [], skipped: 'no_environment' };
  try {
    const res = await syncEnvironmentVariables({}, updates, ctx.environmentId, api);
    return { keys, syncedKeys: res.syncedKeys, confirmedKeys: keys };
  } catch (err) {
    // Writes before the failure did land.
    return { keys, syncedKeys: partiallySyncedKeys(err), confirmedKeys: partiallyConfirmedKeys(err), error: errorMessage(err) };
  }
}

/**
 * Syncs the environment, then saves the run with the keys the sync confirmed (a skipped or
 * failed write is not recorded as done); never throws.
 */
export async function finishWorkflowRun(
  ctx: WorkflowRunFinishContext,
  result: WorkflowRunResult,
  deps: WorkflowRunFinishDeps
): Promise<WorkflowRunFinishOutcome> {
  const environment = await syncRunEnvironment(result, ctx, deps.envApi);
  try {
    const payload = buildWorkflowRunPayload(ctx.snapshot, result, { envSyncedKeys: environment.confirmedKeys });
    const saved = await deps.saveRun(ctx.workflowId, payload);
    const id = (saved as { id?: unknown } | null)?.id;
    return { environment, saved: true, savedRunId: typeof id === 'string' ? id : undefined };
  } catch (err) {
    return { environment, saved: false, saveError: errorMessage(err) };
  }
}

/** The console line the editor shows for an environment sync that did not happen. */
export function environmentSyncLogLine(outcome: WorkflowEnvSyncOutcome): { level: 'warn' | 'error'; message: string } | null {
  if (outcome.keys.length === 0) return null;
  const keys = outcome.keys.join(', ');
  if (outcome.error) {
    return { level: 'error', message: `[Env] Failed to sync environment variable(s) (${keys}): ${outcome.error}` };
  }
  if (outcome.skipped === 'no_environment') {
    return {
      level: 'warn',
      message: `[Env] pm.environment.set updated ${keys}, but no active environment is selected — changes stayed local to this run.`,
    };
  }
  return null;
}
