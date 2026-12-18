import type {
  Protocol,
  WorkflowDefinition,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowRunStepSummary,
  WorkflowRunSummaryMeta,
  WorkflowRunSummaryPayload,
} from '@api-lab/api-types';
import { getStepStatusSummary, WORKFLOW_TIMELINE_GROUP_KEY } from './workflowConsole.ts';
import type {
  WorkflowRunResult,
  WorkflowStepRequestSnapshot,
  WorkflowStepTrace,
} from './workflowRunner.ts';

export const MAX_SAVED_HISTORY_STEPS = 50;
const MAX_STEP_ERROR_CHARS = 500;
const MAX_FAILED_ASSERTIONS_PER_STEP = 5;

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

function clampString(value: string | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1)}…`;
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
  if (!request) return undefined;

  if (request.protocol === 'http') {
    const method = (request.method || 'GET').toUpperCase();
    const rawUrl = (request.url || '').trim();
    if (!rawUrl) return method;
    // Strip query string and hash fragments so API keys / tokens in query params are never saved
    const queryIdx = rawUrl.indexOf('?');
    const hashIdx = rawUrl.indexOf('#');
    let cutIdx = rawUrl.length;
    if (queryIdx !== -1) cutIdx = Math.min(cutIdx, queryIdx);
    if (hashIdx !== -1) cutIdx = Math.min(cutIdx, hashIdx);
    const cleanedUrl = rawUrl.slice(0, cutIdx);
    return clampString(`${method} ${cleanedUrl}`, 180);
  }

  if (request.protocol === 'grpc') {
    const rpc = [request.service, request.grpc_method].filter(Boolean).join('/');
    const target = rpc || request.server_address || '';
    return clampString(target ? `gRPC ${target}` : 'gRPC', 180);
  }

  if (request.protocol === 'fix') {
    const hostPort = request.fix_host
      ? `${request.fix_host}${request.fix_port ? `:${request.fix_port}` : ''}`
      : '';
    const comps =
      request.sender_comp_id || request.target_comp_id
        ? `${request.sender_comp_id || '?'} → ${request.target_comp_id || '?'}`
        : '';
    const joined = [hostPort, comps].filter(Boolean).join(' · ');
    return clampString(joined ? `FIX ${joined}` : 'FIX', 180);
  }

  return undefined;
}

function inferStepProtocol(step: WorkflowStepTrace): Protocol | undefined {
  if (step.request?.protocol) return step.request.protocol;
  if (
    step.output?.protocol === 'http' ||
    step.output?.protocol === 'grpc' ||
    step.output?.protocol === 'fix'
  ) {
    return step.output.protocol;
  }
  switch (step.nodeType) {
    case 'http_request':
      return 'http';
    case 'grpc_unary':
    case 'grpc_stream':
      return 'grpc';
    case 'fix_session':
    case 'fix_send':
      return 'fix';
    default:
      return undefined;
  }
}

/**
 * Extracts unique protocols present in a workflow definition or step list.
 */
export function extractProtocolsFromStepsOrDefinition(
  steps: readonly WorkflowStepTrace[],
  definition?: WorkflowDefinition
): Protocol[] {
  const seen = new Set<Protocol>();
  const ordered: Protocol[] = [];
  const add = (p?: Protocol) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      ordered.push(p);
    }
  };

  for (const step of steps) {
    add(inferStepProtocol(step));
  }
  if (ordered.length === 0 && definition) {
    for (const node of definition.nodes || []) {
      if (node.type === 'http_request') add('http');
      else if (node.type === 'grpc_unary' || node.type === 'grpc_stream') add('grpc');
      else if (node.type === 'fix_session' || node.type === 'fix_send') add('fix');
    }
  }
  return ordered;
}

/**
 * Builds the sanitized, bounded `POST /workflows/:id/runs` request payload
 * combining the run-start context snapshot and final execution result.
 */
/**
 * `envSyncedKeys`: the variables confirmed in the environment after the run. Omitted, the keys
 * the run set are listed (callers that know the sync result pass it).
 */
export function buildWorkflowRunPayload(
  snapshot: WorkflowRunContextSnapshot,
  result: WorkflowRunResult,
  options: { envSyncedKeys?: readonly string[] } = {}
): CreateWorkflowRunPayload {
  const stepSummaries: WorkflowRunStepSummary[] = [];
  let passedSteps = 0;
  let failedSteps = 0;
  let skippedSteps = 0;
  let maxTriggerIndex = 0;
  let firstErrorNodeId: string | undefined;
  let firstErrorNodeLabel: string | undefined;
  let firstErrorMessage: string | undefined;

  for (const step of result.steps) {
    if (step.status === 'passed') passedSteps++;
    else if (step.status === 'failed') failedSteps++;
    else if (step.status === 'skipped') skippedSteps++;

    if (typeof step.triggerIndex === 'number' && step.triggerIndex > maxTriggerIndex) {
      maxTriggerIndex = step.triggerIndex;
    }

    const failedAssertionItems = step.assertions.filter((a) => !a.passed);
    const stepErr =
      step.error ||
      step.output?.error ||
      (failedAssertionItems.length > 0
        ? failedAssertionItems[0].error || `Assertion failed: ${failedAssertionItems[0].name}`
        : undefined);

    if (step.status === 'failed' && !firstErrorMessage) {
      firstErrorNodeId = step.nodeId;
      firstErrorNodeLabel = step.nodeLabel;
      firstErrorMessage = clampString(stepErr || 'Step failed', MAX_STEP_ERROR_CHARS);
    }

    if (stepSummaries.length < MAX_SAVED_HISTORY_STEPS) {
      const statusSummary = getStepStatusSummary(step);
      stepSummaries.push({
        nodeId: step.nodeId,
        nodeLabel: step.nodeLabel,
        nodeType: step.nodeType,
        protocol: inferStepProtocol(step),
        status: step.status,
        statusCodeLabel: statusSummary.statusCodeLabel ?? undefined,
        targetLabel: sanitizeStepTargetLabel(step.request),
        durationMs: Math.max(0, Math.round(step.durationMs)),
        error: clampString(stepErr, MAX_STEP_ERROR_CHARS),
        assertionsPassed: step.assertions.length - failedAssertionItems.length,
        assertionsFailed: failedAssertionItems.length,
        failedAssertions:
          failedAssertionItems.length > 0
            ? failedAssertionItems
                .slice(0, MAX_FAILED_ASSERTIONS_PER_STEP)
                .map((a) => clampString(a.name, 120) || 'Assertion')
            : undefined,
        triggerIndex: step.triggerIndex,
        ...(step.startNodeId ? { startNodeId: step.startNodeId } : {}),
        ...(step.startNodeLabel ? { startNodeLabel: clampString(step.startNodeLabel, 120) } : {}),
        ...(typeof step.loopIndex === 'number' ? { loopIndex: step.loopIndex } : {}),
      });
    }
  }

  const protocols = extractProtocolsFromStepsOrDefinition(result.steps, snapshot.definition);
  const envSyncedKeys = [...(options.envSyncedKeys ?? Object.keys(result.environmentUpdates || {}))].sort();

  const meta: WorkflowRunSummaryMeta = {
    protocols,
    nodeCount: snapshot.definition.nodes.length,
    edgeCount: snapshot.definition.edges.length,
    passedSteps,
    failedSteps,
    skippedSteps,
    stopOnFailure: snapshot.definition.settings?.stop_on_failure !== false,
    envSyncedKeys: envSyncedKeys.length > 0 ? envSyncedKeys : undefined,
    triggerCount: result.mode === 'live' && maxTriggerIndex > 0 ? maxTriggerIndex : undefined,
    firstErrorNodeId,
    firstErrorNodeLabel,
    firstErrorMessage,
  };

  return {
    mode: result.mode,
    status: result.status,
    total_steps: result.totalSteps,
    passed_assertions: result.passedAssertions,
    failed_assertions: result.failedAssertions,
    duration_ms: Math.max(0, Math.round(result.durationMs)),
    started_at: result.startedAt,
    finished_at: result.finishedAt,
    workflow_version: Math.max(1, snapshot.workflowVersion),
    workflow_is_draft: Boolean(snapshot.workflowIsDraft),
    environment_id: snapshot.environmentId ?? null,
    environment_name: snapshot.environmentName?.trim() || null,
    client_version: snapshot.clientVersion?.trim() || null,
    summary: {
      steps: stepSummaries,
      meta,
    },
  };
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
  const raw =
    run.summary && typeof run.summary === 'object'
      ? (run.summary as WorkflowRunSummaryPayload)
      : {};
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const meta: WorkflowRunSummaryMeta =
    raw.meta && typeof raw.meta === 'object' ? raw.meta : {};

  const steps: WorkflowRunStepSummary[] = rawSteps
    .filter((s): s is WorkflowRunStepSummary => Boolean(s && typeof s === 'object'))
    .map((s) => ({
      nodeId: String(s.nodeId || ''),
      nodeLabel: String(s.nodeLabel || s.nodeId || 'Step'),
      nodeType: s.nodeType,
      protocol: s.protocol,
      status: String(s.status || 'passed'),
      statusCodeLabel: typeof s.statusCodeLabel === 'string' ? s.statusCodeLabel : undefined,
      targetLabel: typeof s.targetLabel === 'string' ? s.targetLabel : undefined,
      durationMs: typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) ? s.durationMs : 0,
      error: typeof s.error === 'string' && s.error.trim() ? s.error : undefined,
      assertionsPassed: typeof s.assertionsPassed === 'number' ? s.assertionsPassed : 0,
      assertionsFailed: typeof s.assertionsFailed === 'number' ? s.assertionsFailed : 0,
      failedAssertions: Array.isArray(s.failedAssertions) ? s.failedAssertions : undefined,
      triggerIndex: typeof s.triggerIndex === 'number' ? s.triggerIndex : undefined,
      ...(typeof s.startNodeId === 'string' && s.startNodeId ? { startNodeId: s.startNodeId } : {}),
      ...(typeof s.startNodeLabel === 'string' && s.startNodeLabel
        ? { startNodeLabel: s.startNodeLabel }
        : {}),
      ...(typeof s.loopIndex === 'number' ? { loopIndex: s.loopIndex } : {}),
    }));

  const passedSteps =
    typeof meta.passedSteps === 'number'
      ? meta.passedSteps
      : steps.filter((s) => s.status === 'passed').length;
  const failedSteps =
    typeof meta.failedSteps === 'number'
      ? meta.failedSteps
      : steps.filter((s) => s.status === 'failed').length;
  const skippedSteps =
    typeof meta.skippedSteps === 'number'
      ? meta.skippedSteps
      : steps.filter((s) => s.status === 'skipped').length;

  let firstFailure: ParsedWorkflowRunSummary['firstFailure'] = null;
  if (meta.firstErrorMessage || meta.firstErrorNodeLabel) {
    firstFailure = {
      nodeId: meta.firstErrorNodeId,
      nodeLabel: meta.firstErrorNodeLabel || 'Step',
      message: meta.firstErrorMessage || 'Failed',
    };
  } else {
    const failedStep = steps.find((s) => s.status === 'failed' || Boolean(s.error));
    if (failedStep) {
      firstFailure = {
        nodeId: failedStep.nodeId || undefined,
        nodeLabel: failedStep.nodeLabel,
        message:
          failedStep.error ||
          (failedStep.assertionsFailed > 0
            ? `${failedStep.assertionsFailed} assertion(s) failed`
            : 'Step failed'),
      };
    }
  }

  const protocols: Protocol[] = [];
  const seen = new Set<Protocol>();
  const addProto = (p?: string) => {
    if ((p === 'http' || p === 'grpc' || p === 'fix') && !seen.has(p)) {
      seen.add(p);
      protocols.push(p);
    }
  };
  if (Array.isArray(meta.protocols)) {
    for (const p of meta.protocols) addProto(p);
  }
  for (const s of steps) {
    addProto(s.protocol);
  }

  return {
    steps,
    meta,
    firstFailure,
    passedSteps,
    failedSteps,
    skippedSteps,
    protocols,
  };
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
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0ms';
  const rounded = Math.round(durationMs);
  if (rounded < 1000) return `${rounded}ms`;
  if (rounded < 60_000) {
    const secs = rounded / 1000;
    return `${secs >= 10 ? secs.toFixed(1) : secs.toFixed(2)}s`;
  }
  const totalSec = Math.floor(rounded / 1000);
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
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
  if (!previousRun) return null;
  // Comparing test vs live durations is misleading since live listens indefinitely
  if (run.mode !== previousRun.mode) return null;

  const deltaMs = Math.round(run.duration_ms - previousRun.duration_ms);
  const absFormatted = formatRunDuration(Math.abs(deltaMs));
  const sign = deltaMs > 0 ? '+' : deltaMs < 0 ? '-' : '';
  const durationDeltaLabel = deltaMs === 0 ? '±0ms' : `${sign}${absFormatted}`;

  const currFailed = isRunFailureStatus(run.status);
  const prevFailed = isRunFailureStatus(previousRun.status);
  let statusTransition: WorkflowRunDelta['statusTransition'] = null;
  if (prevFailed && run.status === 'passed') {
    statusTransition = 'recovered';
  } else if (previousRun.status === 'passed' && currFailed) {
    statusTransition = 'regressed';
  }

  return {
    durationDeltaMs: deltaMs,
    durationDeltaLabel,
    isSlower: deltaMs > 0,
    statusTransition,
  };
}

/**
 * Formats a concise, copy-ready Markdown diagnostic report for a saved run.
 */
export function buildHistoryRunCopyText(run: WorkflowRun): string {
  const parsed = parseWorkflowRunSummary(run);
  const versionStr = run.workflow_version
    ? `v${run.workflow_version}${run.workflow_is_draft ? ' (draft)' : ''}`
    : 'unknown';
  const executorStr = run.triggered_by_user
    ? `${run.triggered_by_user.name} <${run.triggered_by_user.email}>`
    : 'Unknown user';
  const totalAssertions = run.passed_assertions + run.failed_assertions;

  const lines: string[] = [
    `### Workflow Run — ${run.status.toUpperCase()}`,
    `- **Version:** ${versionStr}`,
    `- **Executed By:** ${executorStr}`,
    `- **Mode:** ${run.mode.toUpperCase()}`,
    `- **Environment:** ${run.environment_name || 'No environment'}`,
    `- **Duration:** ${formatRunDuration(run.duration_ms)}`,
    `- **Steps:** ${run.total_steps} (${parsed.passedSteps} passed, ${parsed.failedSteps} failed)`,
    `- **Assertions:** ${run.passed_assertions}/${totalAssertions}`,
    `- **Started:** ${run.started_at}`,
  ];
  if (run.finished_at) {
    lines.push(`- **Finished:** ${run.finished_at}`);
  }
  if (run.client_version) {
    lines.push(`- **Client Version:** v${run.client_version}`);
  }
  if (parsed.protocols.length > 0) {
    lines.push(`- **Protocols:** ${parsed.protocols.map((p) => p.toUpperCase()).join(', ')}`);
  }
  if (parsed.meta.envSyncedKeys && parsed.meta.envSyncedKeys.length > 0) {
    lines.push(`- **Env Vars Updated:** ${parsed.meta.envSyncedKeys.join(', ')}`);
  }
  if (parsed.firstFailure) {
    lines.push(
      `- **Root Cause:** [${parsed.firstFailure.nodeLabel}] ${parsed.firstFailure.message}`
    );
  }
  if (parsed.steps.length > 0) {
    lines.push('');
    lines.push('#### Steps');
    parsed.steps.forEach((step, idx) => {
      const icon = step.status === 'passed' ? 'PASS' : step.status === 'failed' ? 'FAIL' : step.status.toUpperCase();
      const extra = [step.targetLabel, step.statusCodeLabel, `${step.durationMs}ms`]
        .filter(Boolean)
        .join(' · ');
      const errPart = step.error ? ` — ${step.error}` : '';
      lines.push(`${idx + 1}. [${icon}] **${step.nodeLabel}** (${extra})${errPart}`);
    });
  }

  return lines.join('\n');
}
