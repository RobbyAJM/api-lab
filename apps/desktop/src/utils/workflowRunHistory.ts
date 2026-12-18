import type {
  Protocol,
  WorkflowDefinition,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowRunStepSummary,
  WorkflowRunSummaryMeta,
  WorkflowRunSummaryPayload,
} from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { slimStepOutput, WORKFLOW_TIMELINE_GROUP_KEY } from './workflowConsole.ts';
import type {
  WorkflowRunResult,
  WorkflowStepRequestSnapshot,
  WorkflowStepTrace,
} from './workflowRunner.ts';

export const MAX_SAVED_HISTORY_STEPS = 50;

export interface WorkflowRunContextSnapshot {
  workflowVersion: number;
  workflowIsDraft: boolean;
  environmentId?: string | null;
  environmentName?: string | null;
  clientVersion?: string | null;
  definition: WorkflowDefinition;
}

export interface CreateWorkflowRunPayload {
  mode: WorkflowRun['mode'];
  status: WorkflowRunStatus;
  total_steps: number;
  passed_assertions: number;
  failed_assertions: number;
  duration_ms: number;
  started_at: string;
  finished_at: string;
  workflow_version: number;
  workflow_is_draft: boolean;
  environment_id: string | null;
  environment_name: string | null;
  client_version: string | null;
  summary: WorkflowRunSummaryPayload;
}

export interface ParsedWorkflowRunSummary {
  steps: WorkflowRunStepSummary[];
  meta: WorkflowRunSummaryMeta;
  firstFailure: {
    nodeId?: string;
    nodeLabel: string;
    message: string;
  } | null;
  passedSteps: number;
  failedSteps: number;
  skippedSteps: number;
  protocols: Protocol[];
}

export interface WorkflowHistoryFilter {
  status: 'all' | 'failed' | 'passed';
  onlyMine?: boolean;
  onlyCurrentVersion?: boolean;
  currentUserId?: string | null;
  currentVersion?: number | null;
}

export interface WorkflowRunDelta {
  durationDeltaMs: number;
  durationDeltaLabel: string;
  isSlower: boolean;
  statusTransition: 'recovered' | 'regressed' | null;
}

/** The request snapshot fields the Rust side reads (no bodies or headers). */
function slimRequest(request: WorkflowStepRequestSnapshot | undefined) {
  if (!request) return undefined;
  const {
    protocol,
    method,
    url,
    service,
    grpc_method,
    server_address,
    fix_host,
    fix_port,
    sender_comp_id,
    target_comp_id,
  } = request;
  return { protocol, method, url, service, grpc_method, server_address, fix_host, fix_port, sender_comp_id, target_comp_id };
}

/** A step as the Rust side reads it: no bodies, headers or logs. */
function slimStep(step: WorkflowStepTrace) {
  return {
    nodeId: step.nodeId,
    nodeLabel: step.nodeLabel,
    nodeType: step.nodeType,
    status: step.status,
    durationMs: step.durationMs,
    error: step.error,
    triggerIndex: step.triggerIndex,
    startNodeId: step.startNodeId,
    startNodeLabel: step.startNodeLabel,
    loopIndex: step.loopIndex,
    assertions: (step.assertions || []).map(({ passed, name, error }) => ({ passed, name, error })),
    request: slimRequest(step.request),
    output: slimStepOutput(step.output),
  };
}

/**
 * Produces a safe, secret-free target label for persisted run history:
 * - HTTP: strips query string values (keeping `METHOD origin/pathname` or path without `?query`)
 * - gRPC: `service/method` (or server address fallback)
 * - FIX: `host:port · sender -> target` (no credentials or message bodies)
 */
export function sanitizeStepTargetLabel(
  request?: WorkflowStepRequestSnapshot
): string | undefined {
  return unwrapAppLogic<string | null>(
    appLogic.workflowTargetLabel(JSON.stringify(slimRequest(request) ?? null))
  ) ?? undefined;
}

/**
 * Extracts unique protocols present in a workflow definition or step list.
 */
export function extractProtocolsFromStepsOrDefinition(
  steps: readonly WorkflowStepTrace[],
  definition?: WorkflowDefinition
): Protocol[] {
  return unwrapAppLogic(
    appLogic.workflowProtocols(
      JSON.stringify({
        steps: steps.map((step) => ({
          nodeType: step.nodeType,
          request: step.request && { protocol: step.request.protocol },
          output: step.output && { protocol: step.output.protocol },
        })),
        nodeTypes: definition && (definition.nodes || []).map((node) => node.type ?? null),
      })
    )
  );
}

/**
 * Builds the sanitized, bounded `POST /workflows/:id/runs` request payload
 * combining the run-start context snapshot and final execution result.
 *
 * `envSyncedKeys`: the variables confirmed in the environment after the run. Omitted, the keys
 * the run set are listed (callers that know the sync result pass it).
 */
export function buildWorkflowRunPayload(
  snapshot: WorkflowRunContextSnapshot,
  result: WorkflowRunResult,
  options: { envSyncedKeys?: readonly string[] } = {}
): CreateWorkflowRunPayload {
  const { definition } = snapshot;
  return unwrapAppLogic(
    appLogic.workflowRunPayload(
      JSON.stringify({
        context: {
          workflowVersion: snapshot.workflowVersion,
          workflowIsDraft: snapshot.workflowIsDraft,
          environmentId: snapshot.environmentId,
          environmentName: snapshot.environmentName,
          clientVersion: snapshot.clientVersion,
          nodeTypes: definition.nodes.map((node) => node.type ?? null),
          edgeCount: definition.edges.length,
          stopOnFailure: definition.settings?.stop_on_failure,
        },
        result: {
          mode: result.mode,
          status: result.status,
          totalSteps: result.totalSteps,
          passedAssertions: result.passedAssertions,
          failedAssertions: result.failedAssertions,
          durationMs: result.durationMs,
          startedAt: result.startedAt,
          finishedAt: result.finishedAt,
          steps: result.steps.map(slimStep),
        },
        envSyncedKeys: options.envSyncedKeys ?? Object.keys(result.environmentUpdates || {}),
      })
    )
  );
}

export interface RecordedStepItem {
  step: WorkflowRunStepSummary;
  /** 1-based chronological position within the run. */
  stepNumber: number;
}

export interface RecordedStepStartGroup {
  key: string;
  startNodeId?: string;
  label: string;
  items: RecordedStepItem[];
  failedCount: number;
}

/**
 * Groups a run's recorded steps by the Start node that triggered them, mirroring
 * the console Timeline grouping. Groups appear in order of their first step;
 * steps keep their chronological number. Steps without a Start node fall into a
 * shared "Workflow" group.
 */
export function groupRecordedStepsByStartNode(
  steps: readonly WorkflowRunStepSummary[]
): RecordedStepStartGroup[] {
  const groups = new Map<string, RecordedStepStartGroup>();
  steps.forEach((step, idx) => {
    const startId = step.startNodeId;
    const key = startId || WORKFLOW_TIMELINE_GROUP_KEY;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        ...(startId ? { startNodeId: startId } : {}),
        label: startId ? step.startNodeLabel || 'Start' : 'Workflow',
        items: [],
        failedCount: 0,
      };
      groups.set(key, group);
    }
    group.items.push({ step, stepNumber: idx + 1 });
    if (step.status === 'failed' || step.error) group.failedCount++;
  });
  return Array.from(groups.values());
}

/**
 * Defensively normalizes a persisted `workflow_runs.summary` JSONB object,
 * handling both legacy minimal entries and enriched v2 summaries.
 */
export function parseWorkflowRunSummary(
  run: Pick<WorkflowRun, 'summary' | 'total_steps' | 'status'>
): ParsedWorkflowRunSummary {
  return unwrapAppLogic(appLogic.workflowParseRunSummary(JSON.stringify({ summary: run.summary })));
}

export function isRunFailureStatus(status: WorkflowRunStatus): boolean {
  return status === 'failed' || status === 'error';
}

export function filterWorkflowRuns(
  runs: readonly WorkflowRun[],
  filter: WorkflowHistoryFilter
): WorkflowRun[] {
  return runs.filter((run) => {
    if (filter.status === 'failed' && !isRunFailureStatus(run.status)) {
      return false;
    }
    if (filter.status === 'passed' && run.status !== 'passed') {
      return false;
    }
    if (filter.onlyMine && filter.currentUserId && run.triggered_by !== filter.currentUserId) {
      return false;
    }
    if (
      filter.onlyCurrentVersion &&
      typeof filter.currentVersion === 'number' &&
      run.workflow_version !== filter.currentVersion
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Formats millisecond durations cleanly across sub-second, seconds, and multi-minute live runs.
 */
export function formatRunDuration(durationMs: number): string {
  return appLogic.workflowFormatRunDuration(typeof durationMs === 'number' ? durationMs : NaN);
}

/**
 * Compact relative timestamp for dense run history rows.
 */
export function formatRelativeRunTime(iso: string, nowMs: number = Date.now()): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 7 * 86_400) return `${Math.floor(diffSec / 86_400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Computes duration diff and pass/fail regression status relative to the prior run.
 */
export function computeRunDelta(
  run: WorkflowRun,
  previousRun?: WorkflowRun | null
): WorkflowRunDelta | null {
  const fields = ({ mode, duration_ms, status }: WorkflowRun) => JSON.stringify({ mode, duration_ms, status });
  return unwrapAppLogic(appLogic.workflowRunDelta(fields(run), previousRun ? fields(previousRun) : ''));
}

/**
 * Formats a concise, copy-ready Markdown diagnostic report for a saved run.
 */
export function buildHistoryRunCopyText(run: WorkflowRun): string {
  return unwrapAppLogic(appLogic.workflowHistoryCopyText(JSON.stringify(run)));
}
