import type { WorkflowRunMode, WorkflowRunStatus } from '@api-lab/api-types';
import {
  detectResponseFormat,
  formatResponseBody,
  type ResponseFormat,
} from './responseDetector.ts';
import type { WorkflowNodeOutput } from './workflowExpressions.ts';
import type {
  WorkflowRuntimeVariableEntry,
  WorkflowStepRequestSnapshot,
  WorkflowStepTrace,
  WorkflowVariableScope,
} from './workflowRunner.ts';

export type WorkflowConsoleTab =
  | 'timeline'
  | 'assertions'
  | 'variables'
  | 'logs'
  | 'history';

export type StepDetailTab = 'response' | 'request' | 'headers' | 'tests' | 'logs';

export type TimelineFilter = 'all' | 'failed';

export type ConsoleVarsFilter = 'all' | 'environment' | 'local';

export interface ConsoleVariableRow {
  key: string;
  value: string;
  scope: WorkflowVariableScope;
  source: string;
  syncedToEnvironment?: boolean;
  /** Start node scope that owns this variable (multi-Start workflows) */
  startNodeLabel?: string;
  /** Unique row id (entry key); differs from `key` for Start-scoped variables */
  rowId: string;
}

export const CONSOLE_MIN_HEIGHT = 160;
export const CONSOLE_DEFAULT_HEIGHT = 264;
export const CONSOLE_MAX_HEIGHT = 540;

export function clampConsoleHeight(height: number): number {
  if (!Number.isFinite(height)) return CONSOLE_DEFAULT_HEIGHT;
  return Math.max(CONSOLE_MIN_HEIGHT, Math.min(CONSOLE_MAX_HEIGHT, Math.round(height)));
}

export interface OrderedTimelineItem {
  step: WorkflowStepTrace;
  stepNumber: number;
}

/**
 * Orders runtime steps for display in the Console Timeline.
 * Runtime store prepends newest steps first (`[latest, ..., earliest]`).
 * - In `test` mode: displays chronologically (#1 -> #N) to follow DAG execution order.
 * - In `live` mode: displays newest-first (#N -> #1) so incoming stream events stay visible at top.
 */
export function orderTimelineSteps(
  steps: readonly WorkflowStepTrace[],
  mode: WorkflowRunMode
): OrderedTimelineItem[] {
  const total = steps.length;
  if (total === 0) return [];

  if (mode === 'live') {
    return steps.map((step, idx) => ({
      step,
      stepNumber: total - idx,
    }));
  }

  const ordered: OrderedTimelineItem[] = [];
  for (let i = total - 1; i >= 0; i--) {
    ordered.push({
      step: steps[i],
      stepNumber: total - i,
    });
  }
  return ordered;
}

export const WORKFLOW_TIMELINE_GROUP_KEY = '__workflow__';

export interface TimelineStartGroup {
  key: string;
  startNodeId?: string;
  label: string;
  items: OrderedTimelineItem[];
  failedCount: number;
}

/**
 * Groups ordered timeline items by the Start node (entry point) that triggered them.
 * Groups appear in order of their first item; items keep their relative order inside a group.
 * Steps without a Start node (e.g. root listeners) fall into a shared "Workflow" group.
 */
export function groupTimelineByStartNode(
  items: readonly OrderedTimelineItem[],
  startNodeLabels?: Readonly<Record<string, string>>
): TimelineStartGroup[] {
  const groups = new Map<string, TimelineStartGroup>();
  for (const item of items) {
    const startId = item.step.startNodeId;
    const key = startId || WORKFLOW_TIMELINE_GROUP_KEY;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        ...(startId ? { startNodeId: startId } : {}),
        label: startId
          ? startNodeLabels?.[startId] || item.step.startNodeLabel || 'Start'
          : 'Workflow',
        items: [],
        failedCount: 0,
      };
      groups.set(key, group);
    }
    group.items.push(item);
    if (item.step.status === 'failed') group.failedCount++;
  }
  return Array.from(groups.values());
}

/** Group headers only add value once more than one entry point produced steps. */
export function shouldShowTimelineGroups(groups: readonly TimelineStartGroup[]): boolean {
  return groups.length > 1;
}

export function toggleTimelineGroupCollapsed(
  collapsed: ReadonlySet<string>,
  key: string
): ReadonlySet<string> {
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function filterTimelineSteps(
  items: readonly OrderedTimelineItem[],
  filter: TimelineFilter
): OrderedTimelineItem[] {
  if (filter === 'failed') {
    return items.filter((item) => item.step.status === 'failed');
  }
  return [...items];
}

/**
 * Finds the chronologically earliest failing step (root cause) from a newest-first steps array.
 */
export function findPrimaryFailedStep(
  steps: readonly WorkflowStepTrace[]
): WorkflowStepTrace | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].status === 'failed') {
      return steps[i];
    }
  }
  return null;
}

export interface ConsoleFailureAutoOpenDecision {
  shouldOpen: boolean;
  autoOpenKey: string | null;
  failedStepId: string | null;
}

/**
 * Decides whether the console should auto-open and focus a failing step.
 * Uses a deduplication key so closing the console manually won't re-open it for the same failure.
 */
export function resolveConsoleFailureAutoOpen(
  runtime: {
    runId: string | null;
    startedAt?: string;
    mode: WorkflowRunMode;
    status: 'idle' | 'running' | WorkflowRunStatus;
    steps: readonly WorkflowStepTrace[];
  },
  lastAutoOpenedKey: string | null
): ConsoleFailureAutoOpenDecision {
  if (runtime.status === 'idle') {
    return { shouldOpen: false, autoOpenKey: null, failedStepId: null };
  }

  const rootFailed = findPrimaryFailedStep(runtime.steps);
  const newestFailed = runtime.steps.find((s) => s.status === 'failed') ?? null;
  const runFailed = runtime.status === 'failed' || runtime.status === 'error';

  if (!runFailed && !rootFailed) {
    return { shouldOpen: false, autoOpenKey: null, failedStepId: null };
  }

  const targetStep = runtime.mode === 'live' ? newestFailed ?? rootFailed : rootFailed;
  const autoOpenKey =
    runtime.mode === 'live'
      ? `live:${targetStep?.id ?? runtime.runId ?? runtime.startedAt ?? 'fail'}`
      : `run:${runtime.runId ?? runtime.startedAt ?? targetStep?.id ?? 'fail'}`;

  if (autoOpenKey === lastAutoOpenedKey) {
    return {
      shouldOpen: false,
      autoOpenKey,
      failedStepId: targetStep?.id ?? null,
    };
  }

  return {
    shouldOpen: true,
    autoOpenKey,
    failedStepId: targetStep?.id ?? null,
  };
}

export function formatBytes(bytes?: number): string | null {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface StepStatusSummary {
  statusLabel: string;
  statusCodeLabel: string | null;
  tone: 'pass' | 'fail' | 'neutral';
  durationLabel: string;
  sizeLabel: string | null;
}

export function getStepStatusSummary(step: WorkflowStepTrace): StepStatusSummary {
  const out = step.output;
  let statusCodeLabel: string | null = null;

  if (out) {
    if (out.protocol === 'http' && out.status_code !== undefined) {
      statusCodeLabel = `${out.status_code}${out.status_text ? ` ${out.status_text}` : ''}`;
    } else if (out.protocol === 'grpc' && out.status_code !== undefined) {
      statusCodeLabel = `gRPC ${out.status_code}${out.status_message ? ` ${out.status_message}` : ''}`;
    } else if (out.protocol === 'fix' && out.status_text) {
      statusCodeLabel = out.status_text;
    } else if (out.status_text) {
      statusCodeLabel = out.status_text;
    }
  }

  const tone: StepStatusSummary['tone'] =
    step.status === 'passed'
      ? 'pass'
      : step.status === 'failed'
      ? 'fail'
      : 'neutral';

  const durationMs = out?.response_time_ms ?? step.durationMs;
  const durationLabel = `${Math.max(0, Math.round(durationMs))}ms`;
  const sizeLabel = formatBytes(out?.response_size_bytes);

  return {
    statusLabel: step.status.toUpperCase(),
    statusCodeLabel,
    tone,
    durationLabel,
    sizeLabel,
  };
}

export function getStepHeaderEntries(
  output?: WorkflowNodeOutput
): Array<[string, string]> {
  if (!output) return [];
  const source = output.headers ?? output.metadata;
  if (!source || typeof source !== 'object') return [];

  return Object.entries(source)
    .map(([key, value]): [string, string] => [
      key,
      Array.isArray(value) ? value.join(', ') : String(value ?? ''),
    ])
    .sort((a, b) => a[0].localeCompare(b[0]));
}

export function getStepRequestHeaderEntries(
  request?: WorkflowStepRequestSnapshot
): Array<[string, string]> {
  if (!request) return [];
  const source = request.protocol === 'grpc' ? request.metadata : request.headers;
  if (!source || typeof source !== 'object') return [];

  return Object.entries(source)
    .map(([key, value]): [string, string] => [
      key,
      Array.isArray(value) ? value.join(', ') : String(value ?? ''),
    ])
    .sort((a, b) => a[0].localeCompare(b[0]));
}

function getRequestContentType(request?: WorkflowStepRequestSnapshot): string | undefined {
  if (!request) return undefined;
  if (request.protocol === 'grpc') {
    return 'application/json';
  }
  const source = request.headers;
  if (source && typeof source === 'object') {
    for (const [k, v] of Object.entries(source)) {
      if (k.toLowerCase() === 'content-type') {
        return Array.isArray(v) ? v[0] : String(v);
      }
    }
  }
  if (
    request.body_type === 'json' ||
    request.body_type === 'multipart' ||
    request.body_type === 'binary'
  ) {
    return 'application/json';
  }
  return undefined;
}

export function formatStepRequestBody(
  request?: WorkflowStepRequestSnapshot
): FormattedStepBody {
  if (!request) {
    return { text: '', format: 'text', isJson: false, isEmpty: true, label: 'Payload' };
  }

  if (request.protocol === 'fix') {
    const raw = request.fix_message || '';
    return {
      text: raw,
      format: 'text',
      isJson: false,
      isEmpty: raw.length === 0,
      label: 'FIX Message',
    };
  }

  if (request.protocol === 'grpc') {
    if (request.payload === undefined || request.payload === null) {
      return { text: '', format: 'json', isJson: true, isEmpty: true, label: 'Payload' };
    }
    const format = detectResponseFormat(request.payload, 'application/json');
    const text = formatResponseBody(request.payload, format);
    return {
      text,
      format,
      isJson: format === 'json',
      isEmpty: text.length === 0,
      label: 'Payload',
    };
  }

  const rawBody = request.body;
  if (rawBody === undefined || rawBody === null || rawBody === '') {
    return { text: '', format: 'text', isJson: false, isEmpty: true, label: 'Body' };
  }

  const contentType = getRequestContentType(request);
  const format = detectResponseFormat(rawBody, contentType);
  const text = formatResponseBody(rawBody, format);
  return {
    text,
    format,
    isJson: format === 'json',
    isEmpty: text.length === 0,
    label: 'Body',
  };
}

export function buildConsoleVariableRows(
  variables: Record<string, string>,
  variableEntries?: Record<string, WorkflowRuntimeVariableEntry>,
  filter: ConsoleVarsFilter = 'all'
): ConsoleVariableRow[] {
  const entries = variableEntries || {};
  // Plain variable names already represented by a (possibly Start-scoped) entry
  const coveredNames = new Set<string>();
  for (const [entryKey, entry] of Object.entries(entries)) {
    coveredNames.add(entry?.key || entryKey);
  }
  const rowIds = new Set<string>(Object.keys(entries));
  for (const key of Object.keys(variables || {})) {
    if (!coveredNames.has(key)) rowIds.add(key);
  }
  const rows: ConsoleVariableRow[] = [];

  for (const rowId of rowIds) {
    const entry = entries[rowId];
    const key = entry?.key || rowId;
    const scope: WorkflowVariableScope = entry?.scope ?? 'local';
    if (filter !== 'all' && scope !== filter) continue;
    const scoped = Boolean(entry?.startNodeId);
    rows.push({
      rowId,
      key,
      // Scoped entries carry their own value; the flat map only holds the last write per name
      value: scoped ? entry?.value ?? '' : variables[key] ?? entry?.value ?? '',
      scope,
      source: entry?.source || 'Workflow',
      syncedToEnvironment: entry?.syncedToEnvironment,
      ...(entry?.startNodeLabel && scoped ? { startNodeLabel: entry.startNodeLabel } : {}),
    });
  }

  return rows.sort((a, b) => {
    if (a.scope !== b.scope) {
      return a.scope === 'environment' ? -1 : 1;
    }
    const byKey = a.key.localeCompare(b.key);
    if (byKey !== 0) return byKey;
    return (a.startNodeLabel || '').localeCompare(b.startNodeLabel || '');
  });
}

export interface StepAssertionDisplayItem {
  id: string;
  name: string;
  passed: boolean;
  error?: string;
  actual?: unknown;
  target?: string;
  operator?: string;
  expected?: string;
}

export function getStepAssertionItems(
  step: WorkflowStepTrace
): StepAssertionDisplayItem[] {
  if (step.assertions && step.assertions.length > 0) {
    return step.assertions.map((a) => ({
      id: a.id,
      name: a.name,
      passed: a.passed,
      error: a.error,
      actual: a.actual,
      target: a.target,
      operator: a.operator,
      expected: a.expected,
    }));
  }
  if (step.output?.tests && step.output.tests.length > 0) {
    return step.output.tests.map((t) => ({
      id: t.id,
      name: t.name,
      passed: t.passed,
      error: t.error,
      actual: t.actual,
    }));
  }
  return [];
}

export interface FormattedStepBody {
  text: string;
  format: ResponseFormat;
  isJson: boolean;
  isEmpty: boolean;
  label: string;
}

function getStepContentType(output?: WorkflowNodeOutput): string | undefined {
  if (!output) return undefined;
  const source = output.headers ?? output.metadata;
  if (source && typeof source === 'object') {
    for (const [k, v] of Object.entries(source)) {
      if (k.toLowerCase() === 'content-type') {
        return Array.isArray(v) ? v[0] : String(v);
      }
    }
  }
  if (output.protocol === 'grpc' && typeof output.body === 'object' && output.body !== null) {
    return 'application/json';
  }
  return undefined;
}

export function formatStepResponseBody(step: WorkflowStepTrace): FormattedStepBody {
  return formatNodeOutputBody(step.output, step.nodeType);
}

/**
 * Formats a node output with the response viewer's automatic format detection
 * (JSON / XML / HTML / text) so the Inspector Output tab and Console share one renderer.
 */
export function formatNodeOutputBody(
  out: WorkflowNodeOutput | undefined,
  nodeType: WorkflowStepTrace['nodeType']
): FormattedStepBody {
  const label =
    nodeType === 'http_request' ||
    nodeType === 'grpc_unary' ||
    nodeType === 'grpc_stream'
      ? 'Response'
      : nodeType === 'fix_session' || nodeType === 'fix_send'
      ? 'FIX Message'
      : 'Result';

  if (!out) {
    return { text: '', format: 'text', isJson: false, isEmpty: true, label };
  }

  if (out.fix_message) {
    const raw = out.fix_message.raw || out.body_text || '';
    return {
      text: raw,
      format: 'text',
      isJson: false,
      isEmpty: !(raw || out.fix_message.fields.length > 0),
      label,
    };
  }

  let rawValue: any = undefined;
  if (out.body !== undefined && out.body !== null && out.body !== '') {
    rawValue = out.body;
  } else if (out.result !== undefined && out.result !== null) {
    rawValue = out.result;
  } else if (out.body_text !== undefined && out.body_text !== '') {
    rawValue = out.body_text;
  }

  if (rawValue === undefined) {
    return { text: '', format: 'text', isJson: false, isEmpty: true, label };
  }

  const contentType = getStepContentType(out);
  const format = detectResponseFormat(rawValue, contentType);
  const text = formatResponseBody(rawValue, format);

  return {
    text,
    format,
    isJson: format === 'json',
    isEmpty: text.length === 0,
    label,
  };
}

export function getDefaultStepDetailTab(step: WorkflowStepTrace): StepDetailTab {
  const assertions = getStepAssertionItems(step);
  const body = formatStepResponseBody(step);

  if (step.nodeType === 'assert' && assertions.length > 0) {
    return 'tests';
  }
  if (!body.isEmpty || step.error || step.output?.error || step.output?.fix_message) {
    return 'response';
  }
  if (assertions.length > 0) {
    return 'tests';
  }
  if (step.logs && step.logs.length > 0) {
    return 'logs';
  }
  return 'response';
}

export function buildStepCopyPayload(
  step: WorkflowStepTrace,
  activeDetailTab: StepDetailTab
): string {
  if (activeDetailTab === 'request') {
    const req = step.request;
    if (!req) return '';
    const lines: string[] = [];
    if (req.protocol === 'http') {
      lines.push(`${req.method || 'GET'} ${req.url || ''}`.trim());
      if (req.query_params && req.query_params.length > 0) {
        lines.push('Query Params:');
        for (const [k, v] of req.query_params) {
          lines.push(`  ${k}=${v}`);
        }
      }
      const reqHeaders = getStepRequestHeaderEntries(req);
      for (const [k, v] of reqHeaders) {
        lines.push(`${k}: ${v}`);
      }
      const reqBody = formatStepRequestBody(req);
      if (!reqBody.isEmpty) {
        lines.push('');
        lines.push(reqBody.text);
      }
    } else if (req.protocol === 'grpc') {
      const target = [req.server_address, [req.service, req.grpc_method].filter(Boolean).join('/')]
        .filter(Boolean)
        .join(' · ');
      lines.push(`gRPC ${target}${req.use_tls ? ' (TLS)' : ''}`.trim());
      const reqMeta = getStepRequestHeaderEntries(req);
      for (const [k, v] of reqMeta) {
        lines.push(`${k}: ${v}`);
      }
      const reqBody = formatStepRequestBody(req);
      if (!reqBody.isEmpty) {
        lines.push('');
        lines.push(reqBody.text);
      }
    } else if (req.protocol === 'fix') {
      if (req.fix_host) {
        lines.push(
          `FIX ${req.fix_host}${req.fix_port ? `:${req.fix_port}` : ''}${
            req.sender_comp_id || req.target_comp_id
              ? ` (${req.sender_comp_id || '?'} -> ${req.target_comp_id || '?'})`
              : ''
          }`
        );
      }
      if (req.fix_message) {
        lines.push(req.fix_message);
      }
    }
    return lines.join('\n');
  }
  if (activeDetailTab === 'headers') {
    const entries = getStepHeaderEntries(step.output);
    return entries.map(([k, v]) => `${k}: ${v}`).join('\n');
  }
  if (activeDetailTab === 'tests') {
    const items = getStepAssertionItems(step);
    return items
      .map(
        (t) =>
          `[${t.passed ? 'PASS' : 'FAIL'}] ${t.name}${
            t.error ? ` — ${t.error}` : t.actual !== undefined ? ` (actual: ${JSON.stringify(t.actual)})` : ''
          }`
      )
      .join('\n');
  }
  if (activeDetailTab === 'logs') {
    return (step.logs || []).join('\n');
  }

  const body = formatStepResponseBody(step);
  if (!body.isEmpty) {
    return body.text;
  }
  return step.error || step.output?.error || '';
}
