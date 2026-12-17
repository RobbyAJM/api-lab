/**
 * MCP workflow tools (Phase 4 of docs/plans/mcp-server.md).
 *
 * Runs go through the same path as the editor's Run button: the workflow run store
 * (`useWorkflowRunStore.startRun` → `executeWorkflow` with the native adapter), then
 * `finishWorkflowRun` (environment sync + run history). A run started here shows live on the
 * workflow's canvas when its tab is open, and the user can stop it there.
 *
 * Differences from a run in the editor, by design:
 * - It runs the saved definition. A tab with unsaved edits is reported, not used.
 * - Persistent workflow variables are reported, not written: an execute-tier tool does not
 *   change the workflow (save them with `update_workflow`).
 */

import type {
  Endpoint,
  VariableResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeType,
  WorkflowRun,
  WorkflowRunMode,
  WorkflowSummary,
} from '@api-lab/api-types';
import type { EnvSyncApi } from './envSync.ts';
import { environmentFromVariables, maskSecrets, mergeSecrets, redactHeaders, secretValues, shapeBody } from './mcpExecTools.ts';
import { redactForMcp } from './mcpRedact.ts';
import { defineTool, type McpToolDefinition } from './mcpTools.ts';
import type { WriteApi } from './mcpWriteTools.ts';
import { normalizeWorkflowDefinition } from './workflowCanvasSync.ts';
import { finishWorkflowRun, type WorkflowRunFinishOutcome } from './workflowRunFinish.ts';
import type { WorkflowRunContextSnapshot } from './workflowRunHistory.ts';
import type { WorkflowExecutorAdapter, WorkflowRunResult, WorkflowStepTrace } from './workflowRunner.ts';
import {
  createDefaultWorkflowDefinition,
  findMissingEndpointNodeIds,
  getNodePortLayout,
  validateWorkflowConnection,
  WORKFLOW_NODE_SIZE_BOUNDS,
} from './workflowSchema.ts';

/** The parts of a live run (`WorkflowRuntimeSnapshot`) these tools read. */
export interface LiveRunSnapshot {
  runId: string | null;
  mode: WorkflowRunMode;
  status: string;
  isRunning: boolean;
  startedAt?: string;
  durationMs: number;
  totalSteps: number;
  passedAssertions: number;
  failedAssertions: number;
  nodeStates: Record<string, { status: string; detail?: string }>;
  steps: WorkflowStepTrace[];
  logs: Array<{ timestamp: string; level: string; nodeId?: string; message: string }>;
  /** Run variables and the environment values scripts set (their logs can quote them). */
  variables?: Record<string, string>;
  environmentUpdates?: Record<string, string>;
}

export interface WorkflowToolDeps {
  api: WriteApi;
  isSignedIn: () => boolean;
  getActiveWorkspaceId: () => string | null;
  getActiveEnvironmentId: () => string | null;
  environmentName: (environmentId: string) => string | null;
  clientVersion: () => string;
  /** The workflow's open tab has edits that are not saved. */
  isWorkflowDirty: (workflowId: string) => boolean;
  /** A saved workflow changed: refresh caches and its open tab. */
  workflowChanged: (workflow: Workflow) => void;
  /** A workflow is gone: stop its run and close its tab. */
  workflowRemoved: (workflowId: string) => void;
  invalidate: (keys: ReadonlyArray<readonly unknown[]>) => void;
  createAdapter: (workflowId: string) => WorkflowExecutorAdapter;
  envApi: EnvSyncApi;
  runs: {
    start: (params: {
      workflowId: string;
      definition: WorkflowDefinition;
      mode: WorkflowRunMode;
      envVariables: Record<string, string>;
      adapter: WorkflowExecutorAdapter;
      runId: string;
    }) => Promise<WorkflowRunResult>;
    stop: (workflowId: string) => void;
    isRunning: (workflowId: string) => boolean;
    snapshot: (workflowId: string) => LiveRunSnapshot | undefined;
    /** The run ids of every run the app holds (live or last), across workflows. */
    liveRunIds?: () => Array<string | null | undefined>;
    /** Shows the finish (environment sync) in the run's console, as the editor does. */
    finished: (workflowId: string, runId: string, environmentId: string | null, outcome: WorkflowRunFinishOutcome) => void;
  };
  /** The signed-in account; tracked runs belong to the account that started them. */
  currentUserId?: () => string | null;
  /** Registers a callback for sign-in/sign-out and account switches. */
  onIdentityChange?: (listener: () => void) => void;
  /** Masked values the app knows (all environments), for saved run diagnostics. */
  knownSecrets?: () => string[];
  /** Clock and timers, replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
  newRunId?: () => string;
}

export const DEFAULT_RUN_WAIT_MS = 300_000;
export const MAX_RUN_WAIT_MS = 570_000;
/** The host waits a little longer than the longest `wait_ms`. */
export const RUN_TOOL_TIMEOUT_MS = 600_000;
const DEFAULT_STEP_BODY_BYTES = 8 * 1024;
const MAX_STEPS_LISTED = 100;
const MAX_FAILING_STEPS = 10;
const MAX_LOGS = 30;
const MAX_TRACKED_RUNS = 20;

const enc = encodeURIComponent;
const NODE_TYPES = new Set(Object.keys(WORKFLOW_NODE_SIZE_BOUNDS) as WorkflowNodeType[]);
const ENDPOINT_NODE_TYPES = new Set<WorkflowNodeType>(['http_request', 'grpc_unary', 'grpc_stream', 'fix_session']);

// ------------------------------------------------------------------------------ validation

export interface WorkflowValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  /** The definition with defaults filled in (positions, edge ids, settings). */
  definition: WorkflowDefinition | null;
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Checks a proposed definition the way the canvas would let it be built: known node types,
 * unique ids, labels, Loop containers, every edge through `validateWorkflowConnection`
 * (ports, duplicates, cycles), and endpoint references. `endpoints` null skips the last check.
 */
export function validateWorkflowDefinition(input: unknown, endpoints: Pick<Endpoint, 'id'>[] | null): WorkflowValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObject(input)) return { valid: false, errors: ['definition must be an object'], warnings, definition: null };
  if (!Array.isArray(input.nodes)) return { valid: false, errors: ['definition.nodes must be an array'], warnings, definition: null };
  if (input.edges !== undefined && !Array.isArray(input.edges)) {
    return { valid: false, errors: ['definition.edges must be an array'], warnings, definition: null };
  }

  const nodes: WorkflowNode[] = [];
  const ids = new Set<string>();
  input.nodes.forEach((raw: unknown, i: number) => {
    const where = `nodes[${i}]`;
    if (!isObject(raw)) return errors.push(`${where}: must be an object`);
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) return errors.push(`${where}: id is required`);
    if (ids.has(id)) return errors.push(`${where}: duplicate node id "${id}"`);
    ids.add(id);
    if (!NODE_TYPES.has(raw.type)) {
      return errors.push(`node ${id}: unknown type "${String(raw.type)}" (one of: ${[...NODE_TYPES].join(', ')})`);
    }
    if (!isObject(raw.data) || typeof raw.data.label !== 'string' || !raw.data.label.trim()) {
      return errors.push(`node ${id}: data.label is required`);
    }
    let position = raw.position;
    if (!isObject(position) || !isFiniteNumber(position.x) || !isFiniteNumber(position.y)) {
      position = { x: 80 + nodes.length * 280, y: 180 };
      warnings.push(`node ${id}: no position; placed at (${position.x}, ${position.y})`);
    }
    nodes.push({ ...(raw as unknown as WorkflowNode), id, position: { x: position.x, y: position.y } });
  });

  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const node of nodes) {
    if (node.parentId === undefined) continue;
    const parent = byId.get(node.parentId);
    if (!parent) errors.push(`node ${node.id}: parentId "${node.parentId}" is not a node`);
    else if (parent.type !== 'loop') errors.push(`node ${node.id}: parentId must be a loop node, "${parent.id}" is ${parent.type}`);
  }
  // A loop inside itself (directly or through other loops) can never run.
  for (const node of nodes) {
    const seen = new Set<string>([node.id]);
    let current = node.parentId !== undefined ? byId.get(node.parentId) : undefined;
    while (current) {
      if (seen.has(current.id)) {
        errors.push(`node ${node.id}: its parentId chain loops back on itself (through "${current.id}")`);
        break;
      }
      seen.add(current.id);
      current = current.parentId !== undefined ? byId.get(current.parentId) : undefined;
    }
  }

  const edges: WorkflowEdge[] = [];
  const edgeIds = new Set<string>();
  (input.edges ?? []).forEach((raw: unknown, i: number) => {
    const where = `edges[${i}]`;
    if (!isObject(raw)) return errors.push(`${where}: must be an object`);
    if (typeof raw.source !== 'string' || typeof raw.target !== 'string') {
      return errors.push(`${where}: source and target are required`);
    }
    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    if (!id) {
      id = `edge_${raw.source}_${raw.target}_${i}`;
      warnings.push(`${where}: no id; using "${id}"`);
    }
    if (edgeIds.has(id)) return errors.push(`${where}: duplicate edge id "${id}"`);
    const edge: WorkflowEdge = { ...(raw as unknown as WorkflowEdge), id };
    // The runner follows only the ports a node has; an unknown handle would be skipped silently.
    const handleError = edgeHandleError(edge, byId);
    if (handleError) return errors.push(`edge ${id} (${edge.source} -> ${edge.target}): ${handleError}`);
    const check = validateWorkflowConnection(nodes, edges, edge);
    if (!check.valid) return errors.push(`edge ${id} (${edge.source} -> ${edge.target}): ${check.reason}`);
    edgeIds.add(id);
    edges.push(edge);
  });

  const inputVariables = (input as { variables?: unknown }).variables;
  if (inputVariables !== undefined) errors.push(...workflowVariableErrors(inputVariables, 'definition.variables'));
  for (const node of nodes) {
    const vars = (node.data as { variables?: unknown }).variables;
    if (vars !== undefined) errors.push(...workflowVariableErrors(vars, `node ${node.id}: data.variables`));
  }

  if (nodes.length > 0 && !nodes.some((n) => n.type === 'start')) {
    warnings.push('no start node: nothing runs until one is connected');
  }

  if (endpoints) {
    const known = new Set(endpoints.map((e) => e.id));
    const badRef = new Set<string>();
    for (const node of nodes) {
      const raw = (node.data as { endpoint_id?: unknown }).endpoint_id;
      if (raw !== undefined && raw !== null && typeof raw !== 'string') {
        badRef.add(node.id);
        errors.push(`node ${node.id}: data.endpoint_id must be a string`);
        continue;
      }
      const ref = raw?.trim();
      if (ENDPOINT_NODE_TYPES.has(node.type) && ref && !known.has(ref)) {
        badRef.add(node.id);
        errors.push(`node ${node.id}: endpoint ${ref} is not in this workspace`);
      }
    }
    const checkable = nodes.filter((n) => !badRef.has(n.id));
    for (const id of findMissingEndpointNodeIds({ schema_version: 1, nodes: checkable, edges }, endpoints as Endpoint[])) {
      if (!badRef.has(id)) warnings.push(`node ${id}: no endpoint (or URL) bound; it fails when run`);
    }
  }

  const definition = normalizeWorkflowDefinition(
    { ...(input as WorkflowDefinition), nodes, edges },
    createDefaultWorkflowDefinition
  );
  return { valid: errors.length === 0, errors, warnings, definition };
}

/** Problems with a list of workflow variables (`{ id, key, value, enabled?, type?, rule? }`); empty when valid. */
export function workflowVariableErrors(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) return [`${where} must be an array`];
  const errors: string[] = [];
  value.forEach((item: unknown, i: number) => {
    const at = `${where}[${i}]`;
    if (!isObject(item)) return errors.push(`${at}: must be an object`);
    for (const field of ['id', 'key', 'value'] as const) {
      if (typeof item[field] !== 'string') errors.push(`${at}: ${field} must be a string`);
    }
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') errors.push(`${at}: enabled must be a boolean`);
    if (item.type !== undefined && item.type !== 'temporary' && item.type !== 'persistent') {
      errors.push(`${at}: type must be "temporary" or "persistent"`);
    }
    const rule = item.rule;
    if (rule !== undefined && rule !== null && !(isObject(rule) && rule.type === 'increment' && isFiniteNumber(rule.step))) {
      errors.push(`${at}: rule must be null or { type: "increment", step: number }`);
    }
  });
  return errors;
}

/** Why an edge's handles do not exist on its nodes (null when they do or are omitted). */
export function edgeHandleError(
  edge: Pick<WorkflowEdge, 'source' | 'target' | 'sourceHandle' | 'targetHandle'>,
  byId: ReadonlyMap<string, Pick<WorkflowNode, 'type'>>
): string | null {
  const source = byId.get(edge.source);
  const target = byId.get(edge.target);
  if (!source || !target) return null; // The connection check reports missing nodes.
  for (const [handle, node, side] of [
    [edge.sourceHandle, source, 'outputs'],
    [edge.targetHandle, target, 'inputs'],
  ] as const) {
    if (handle === undefined || handle === null || handle === '') continue;
    const label = side === 'outputs' ? 'sourceHandle' : 'targetHandle';
    if (typeof handle !== 'string') return `${label} must be a string`;
    const ports = getNodePortLayout(node.type)[side].map((p) => p.id);
    if (!ports.includes(handle)) {
      return ports.length
        ? `${label} "${handle}" is not a port of ${node.type} (one of: ${ports.join(', ')})`
        : `${node.type} has no ${side === 'outputs' ? 'output' : 'input'} ports`;
    }
  }
  return null;
}

export function validationError(v: WorkflowValidation): Error {
  const shown = v.errors.slice(0, 20);
  const more = v.errors.length - shown.length;
  return new Error(
    `The workflow definition is not valid (nothing was saved):\n- ${shown.join('\n- ')}${more > 0 ? `\n… and ${more} more` : ''}`
  );
}

// -------------------------------------------------------------------------------- shaping

export function summarizeDefinition(def: WorkflowDefinition) {
  const label = new Map(def.nodes.map((n) => [n.id, n.data.label]));
  return {
    nodes: def.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      label: n.data.label,
      ...(n.data.endpoint_id ? { endpoint_id: n.data.endpoint_id } : {}),
      ...(n.parentId ? { parent_id: n.parentId } : {}),
    })),
    edges: def.edges.map((e) => {
      const ports = e.sourceHandle || e.targetHandle ? ` [${e.sourceHandle ?? ''}→${e.targetHandle ?? ''}]` : '';
      return `${label.get(e.source) ?? e.source} -> ${label.get(e.target) ?? e.target}${ports}`;
    }),
    // Tolerates entries the validator rejected (`variables: [null]`): validate_workflow still
    // returns its errors, not a TypeError.
    variables: (Array.isArray(def.variables) ? def.variables : [])
      .filter((v) => v !== null && typeof v === 'object' && typeof v.key === 'string' && v.enabled !== false)
      .map((v) => v.key),
    settings: def.settings ?? {},
  };
}

export function workflowResult(w: Workflow) {
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    version: w.version,
    node_count: w.definition?.nodes?.length ?? 0,
    edge_count: w.definition?.edges?.length ?? 0,
    updated_at: w.updated_at,
  };
}

export function workflowSummaryResult(w: WorkflowSummary) {
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    version: w.version,
    node_count: w.node_count,
    protocols: w.protocols,
    last_run: w.last_run_status
      ? { status: w.last_run_status, at: w.last_run_at ?? null, by: w.last_run_by_name ?? null }
      : null,
  };
}

function stepResponse(step: WorkflowStepTrace, maxBytes: number) {
  const out = step.output;
  if (!out) return null;
  const contentType =
    Object.entries(out.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? null;
  const raw = out.body_text ?? (out.body === undefined ? undefined : typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
  return {
    ...(out.status_code !== undefined ? { status_code: out.status_code } : {}),
    ...(out.status_text ? { status_text: out.status_text } : {}),
    ...(out.status_message ? { status_message: out.status_message } : {}),
    ...(out.response_time_ms !== undefined ? { time_ms: out.response_time_ms } : {}),
    ...(out.headers ? { headers: redactHeaders(out.headers) } : {}),
    ...(out.metadata ? { metadata: redactHeaders(out.metadata) } : {}),
    ...(raw !== undefined ? { body: shapeBody(raw, contentType, maxBytes) } : {}),
    ...(out.result !== undefined ? { result: out.result } : {}),
    ...(out.error ? { error: out.error } : {}),
  };
}

function stepRequest(step: WorkflowStepTrace) {
  const req = step.request;
  if (!req) return null;
  return redactForMcp({
    ...req,
    ...(req.headers ? { headers: redactHeaders(req.headers) } : {}),
    ...(req.metadata ? { metadata: redactHeaders(req.metadata) } : {}),
  });
}

function compactStep(step: WorkflowStepTrace) {
  const failed = step.assertions.filter((a) => !a.passed).length;
  return {
    node_id: step.nodeId,
    label: step.nodeLabel,
    type: step.nodeType,
    status: step.status,
    duration_ms: Math.round(step.durationMs),
    ...(step.output?.status_code !== undefined ? { status_code: step.output.status_code } : {}),
    ...(step.assertions.length ? { assertions: { passed: step.assertions.length - failed, failed } } : {}),
    ...(typeof step.loopIndex === 'number' ? { loop_index: step.loopIndex } : {}),
    ...(step.error ? { error: step.error } : {}),
  };
}

function isFailingStep(step: WorkflowStepTrace): boolean {
  return step.status === 'failed' || !!step.error || step.assertions.some((a) => !a.passed);
}

/** A finished run: totals, every step in one line, and the failing ones in detail. */
export function summarizeRunResult(result: WorkflowRunResult, options: { maxBodyBytes?: number } = {}) {
  const maxBytes = options.maxBodyBytes ?? DEFAULT_STEP_BODY_BYTES;
  const failing = result.steps.filter(isFailingStep);
  return {
    run_id: result.runId,
    mode: result.mode,
    status: result.status,
    started_at: result.startedAt,
    finished_at: result.finishedAt,
    duration_ms: Math.round(result.durationMs),
    total_steps: result.totalSteps,
    assertions: { passed: result.passedAssertions, failed: result.failedAssertions },
    steps: result.steps.slice(0, MAX_STEPS_LISTED).map(compactStep),
    ...(result.steps.length > MAX_STEPS_LISTED ? { steps_truncated: result.steps.length - MAX_STEPS_LISTED } : {}),
    failing_steps: failing.slice(0, MAX_FAILING_STEPS).map((step) => ({
      ...compactStep(step),
      failed_assertions: step.assertions
        .filter((a) => !a.passed)
        .slice(0, 10)
        .map((a) => ({ name: a.name, ...(a.error ? { error: a.error } : {}) })),
      request: stepRequest(step),
      response: stepResponse(step, maxBytes),
      logs: step.logs.slice(-20),
    })),
    variables: result.variables,
    environment_updates: result.environmentUpdates,
    persistent_updates: (result.persistentUpdates ?? []).map((u) => ({ key: u.key, previous: u.previous, next: u.next })),
  };
}

/** A run still going (or one the app holds in memory). */
export function summarizeLiveRun(workflowId: string, s: LiveRunSnapshot) {
  const nodes = Object.entries(s.nodeStates)
    .filter(([, st]) => st.status !== 'idle')
    .map(([id, st]) => ({ node_id: id, status: st.status, ...(st.detail ? { detail: st.detail } : {}) }));
  return {
    workflow_id: workflowId,
    run_id: s.runId,
    mode: s.mode,
    status: s.status,
    running: s.isRunning,
    started_at: s.startedAt ?? null,
    duration_ms: Math.round(s.durationMs),
    total_steps: s.totalSteps,
    assertions: { passed: s.passedAssertions, failed: s.failedAssertions },
    nodes,
    // The store keeps the newest step first.
    recent_steps: s.steps.slice(0, 20).map(compactStep),
    logs: s.logs.slice(0, MAX_LOGS).map((l) => `${l.timestamp} ${l.level}${l.nodeId ? ` [${l.nodeId}]` : ''} ${l.message}`),
  };
}

export function summarizeSavedRun(run: WorkflowRun, options: { includeSteps?: boolean } = {}) {
  const meta = run.summary?.meta ?? {};
  return {
    id: run.id,
    workflow_id: run.workflow_id,
    mode: run.mode,
    status: run.status,
    started_at: run.started_at,
    finished_at: run.finished_at ?? null,
    duration_ms: run.duration_ms,
    total_steps: run.total_steps,
    assertions: { passed: run.passed_assertions, failed: run.failed_assertions },
    triggered_by: run.triggered_by_user?.name ?? null,
    environment: run.environment_name ?? null,
    workflow_version: run.workflow_version ?? null,
    draft: run.workflow_is_draft ?? false,
    ...(meta.firstErrorMessage
      ? { first_error: { node: meta.firstErrorNodeLabel ?? meta.firstErrorNodeId ?? null, message: meta.firstErrorMessage } }
      : {}),
    ...(options.includeSteps ? { steps: (run.summary?.steps ?? []).slice(0, MAX_STEPS_LISTED) } : {}),
  };
}

export function finishResult(outcome: WorkflowRunFinishOutcome | undefined) {
  if (!outcome) return null;
  const env = outcome.environment;
  return {
    saved_to_history: outcome.saved,
    ...(outcome.savedRunId ? { history_run_id: outcome.savedRunId } : {}),
    ...(outcome.saveError ? { save_error: outcome.saveError } : {}),
    environment_sync:
      env.keys.length === 0
        ? 'nothing to sync'
        : env.error
          ? `failed: ${env.error}`
          : env.skipped === 'disabled'
            ? `skipped (sync_environment: false): ${env.keys.join(', ')}`
            : env.skipped === 'no_environment'
              ? `skipped (no environment): ${env.keys.join(', ')}`
              : `synced ${env.syncedKeys.length} of ${env.keys.length}: ${env.keys.join(', ')}`,
  };
}

// ---------------------------------------------------------------------------------- tools

interface TrackedRun {
  runId: string;
  userId: string | null;
  workflowId: string;
  secrets: string[];
  notes: string[];
  maxBodyBytes: number;
  done: Promise<void>;
  finished: boolean;
  result?: WorkflowRunResult;
  finish?: WorkflowRunFinishOutcome;
  error?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const defaultRunId = () => `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

export function createWorkflowTools(deps: WorkflowToolDeps): McpToolDefinition[] {
  const { api } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  const newRunId = deps.newRunId ?? defaultRunId;
  const tracked = new Map<string, TrackedRun>();
  const userId = () => deps.currentUserId?.() ?? null;
  /** A run this account started here; runs of a previous account are not visible. */
  const trackedRun = (id: string | undefined) => {
    const run = id ? tracked.get(id) : undefined;
    return run && run.userId === userId() ? run : undefined;
  };
  // Runs the app holds at a sign-in/sign-out belong to the previous account: retired by id, so
  // a run started in the same millisecond as the change cannot pass as the new account's.
  const retiredRuns = new Set<string>();
  let identitySince = 0;
  deps.onIdentityChange?.(() => {
    tracked.clear();
    identitySince = Date.now();
    for (const id of deps.runs.liveRunIds?.() ?? []) if (id) retiredRuns.add(id);
  });
  /** The app's live run for a workflow, if this account could have started it. */
  const liveSnapshot = (workflowId: string) => {
    const live = deps.runs.snapshot(workflowId);
    if (!live || identitySince === 0) return live;
    if (live.runId && deps.runs.liveRunIds) return retiredRuns.has(live.runId) ? undefined : live;
    // Without run ids: only runs started after the change, the same millisecond excluded.
    const started = live.startedAt ? Date.parse(live.startedAt) : NaN;
    return started > identitySince ? live : undefined;
  };
  /** Environment and history calls for `owner` only: each one fails once the account changed. */
  const ownedBy = (owner: string | null) => {
    const check = () => {
      if (userId() !== owner) throw new Error('The signed-in account changed; nothing more was written for the previous one.');
    };
    const envApi: EnvSyncApi = {
      get: (path) => (check(), deps.envApi.get(path)),
      post: (path, body) => (check(), deps.envApi.post(path, body)),
      put: (path, body) => (check(), deps.envApi.put(path, body)),
    };
    return { check, envApi };
  };
  /**
   * What to hide in the app's live run: the run's own secret-named variables and the values its
   * scripts set (`pm.environment.set('API_TOKEN', …)` is logged), plus the secrets captured when
   * this account started it here, the active environment's and every one the app knows.
   */
  const liveRunSecrets = async (live: LiveRunSnapshot, captured: readonly string[] = []) =>
    mergeSecrets(
      [...captured],
      secretValues(new Set(), live.variables ?? {}, live.environmentUpdates ?? {}),
      await savedRunSecrets(deps.getActiveEnvironmentId())
    );
  /** Saved diagnostics (errors, step targets) can quote resolved values: mask what is known. */
  const savedRunSecrets = async (environmentId: string | null | undefined) => {
    let fromEnv: string[] = [];
    if (environmentId) {
      try {
        const vars = await api.get<VariableResponse[]>(`/environments/${enc(environmentId)}/variables`);
        const env = environmentFromVariables(environmentId, vars);
        fromEnv = secretValues(env.maskedKeys, env.variables);
      } catch {
        // The environment may be gone; mask with what the app knows.
      }
    }
    return mergeSecrets(fromEnv, deps.knownSecrets?.() ?? []);
  };

  const requireSignIn = () => {
    if (!deps.isSignedIn()) throw new Error('Not signed in. Sign in to API Lab, then retry.');
  };
  const workspaceId = (explicit: string | undefined) => {
    requireSignIn();
    const id = explicit || deps.getActiveWorkspaceId();
    if (!id) throw new Error('No active workspace. Pass workspace_id (see list_workspaces).');
    return id;
  };
  const loadWorkflow = (id: string) => {
    requireSignIn();
    return api.get<Workflow>(`/workflows/${enc(id)}`);
  };
  const workspaceEndpoints = (ws: string) => api.get<Endpoint[]>(`/workspaces/${enc(ws)}/endpoints`);
  const validate = async (definition: unknown, ws: string) => validateWorkflowDefinition(definition, await workspaceEndpoints(ws));
  const runsChanged = (workflowId: string, ws?: string) =>
    deps.invalidate([['workflow_runs', workflowId], ...(ws ? [['workflows', ws] as const] : [])]);

  const remember = (run: TrackedRun) => {
    tracked.set(run.runId, run);
    if (tracked.size <= MAX_TRACKED_RUNS) return;
    for (const [id, r] of tracked) {
      if (tracked.size <= MAX_TRACKED_RUNS) break;
      if (r.finished) tracked.delete(id);
    }
  };

  const trackedResult = async (run: TrackedRun) => {
    if (run.error) return { run_id: run.runId, workflow_id: run.workflowId, status: 'error', error: run.error, notes: run.notes };
    if (!run.result) {
      // Another run of the same workflow may hold the app's slot (this one was stopped, then a new one started).
      const live = liveSnapshot(run.workflowId);
      const mine = live && live.runId === run.runId ? live : null;
      const own = mine ? summarizeLiveRun(run.workflowId, mine) : null;
      return maskSecrets(
        { ...(own ?? { run_id: run.runId, workflow_id: run.workflowId, status: live ? 'stopping' : 'running' }), notes: run.notes },
        mine ? await liveRunSecrets(mine, run.secrets) : run.secrets
      );
    }
    return maskSecrets(
      {
        workflow_id: run.workflowId,
        ...summarizeRunResult(run.result, { maxBodyBytes: run.maxBodyBytes }),
        after_run: finishResult(run.finish),
        notes: run.notes,
      },
      run.secrets
    );
  };

  const workflowIdProp = { type: 'string', description: 'See list_workflows.' };
  const definitionProp = {
    type: 'object',
    description:
      'Workflow definition: { schema_version: 1, nodes: [{ id, type, position: {x, y}, data: { label, … } }], edges: [{ id, source, target, sourceHandle?, targetHandle? }], variables?, settings? }. Read an existing one with get_workflow for the node data shapes.',
  };

  return [
    defineTool<{ workspace_id?: string }>({
      name: 'list_workflows',
      title: 'List workflows',
      description: 'Workflows in a workspace, with node count, protocols and the last run.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: { workspace_id: { type: 'string', description: 'Defaults to the active workspace.' } },
        additionalProperties: false,
      },
      handler: async ({ workspace_id }) => {
        const ws = workspaceId(workspace_id);
        const list = await api.get<WorkflowSummary[]>(`/workspaces/${enc(ws)}/workflows`);
        return { workspace_id: ws, workflows: list.map(workflowSummaryResult) };
      },
    }),

    defineTool<{ workflow_id: string; include_definition?: boolean }>({
      name: 'get_workflow',
      title: 'Get workflow',
      description:
        'A workflow with a compact node/edge summary and (by default) its full definition. Secrets in node settings are redacted.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          workflow_id: workflowIdProp,
          include_definition: { type: 'boolean', description: 'Default true. False returns only the summary.' },
        },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async ({ workflow_id, include_definition }) => {
        const wf = await loadWorkflow(workflow_id);
        const def = normalizeWorkflowDefinition(wf.definition, createDefaultWorkflowDefinition);
        return {
          workflow: workflowResult(wf),
          open_with_unsaved_changes: deps.isWorkflowDirty(wf.id),
          running: deps.runs.isRunning(wf.id),
          summary: summarizeDefinition(def),
          ...(include_definition === false ? {} : { definition: redactForMcp(def) }),
        };
      },
    }),

    defineTool<{ definition: Record<string, unknown>; workspace_id?: string }>({
      name: 'validate_workflow',
      title: 'Validate workflow',
      description:
        'Check a proposed workflow definition without saving: node types, ids, labels, connections (ports, duplicates, cycles) and endpoint references.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          definition: definitionProp,
          workspace_id: { type: 'string', description: 'Workspace whose endpoints nodes may use. Defaults to the active one.' },
        },
        required: ['definition'],
        additionalProperties: false,
      },
      handler: async ({ definition, workspace_id }) => {
        const v = await validate(definition, workspaceId(workspace_id));
        return {
          valid: v.valid,
          errors: v.errors,
          warnings: v.warnings,
          ...(v.definition ? { summary: summarizeDefinition(v.definition) } : {}),
        };
      },
    }),

    defineTool<{ name: string; description?: string; definition?: Record<string, unknown>; workspace_id?: string }>({
      name: 'create_workflow',
      title: 'Create workflow',
      description: 'Create a workflow. Without a definition it starts with a single Start node, like the sidebar. A definition is validated first.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          definition: definitionProp,
          workspace_id: { type: 'string', description: 'Defaults to the active workspace.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async ({ name, description, definition, workspace_id }) => {
        const ws = workspaceId(workspace_id);
        if (!name.trim()) throw new Error('name must not be empty');
        const body: Record<string, unknown> = { name: name.trim() };
        if (description !== undefined) body.description = description;
        let warnings: string[] = [];
        if (definition !== undefined) {
          const v = await validate(definition, ws);
          if (!v.valid) throw validationError(v);
          body.definition = v.definition;
          warnings = v.warnings;
        }
        const created = await api.post<Workflow>(`/workspaces/${enc(ws)}/workflows`, body);
        deps.workflowChanged(created);
        deps.invalidate([['workflows', ws]]);
        return { workflow: workflowResult(created), warnings };
      },
    }),

    defineTool<{ workflow_id: string; name?: string; description?: string; definition?: Record<string, unknown> }>({
      name: 'update_workflow',
      title: 'Update workflow',
      description:
        'Rename a workflow, change its description, or replace its definition (validated first). Open editors pick up the change. Refused while its tab has unsaved edits.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          workflow_id: workflowIdProp,
          name: { type: 'string' },
          description: { type: 'string' },
          definition: { ...definitionProp, description: `${definitionProp.description} Replaces the whole definition.` },
        },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async ({ workflow_id, name, description, definition }) => {
        if (name === undefined && description === undefined && definition === undefined) {
          throw new Error('Nothing to change: pass name, description and/or definition.');
        }
        const current = await loadWorkflow(workflow_id);
        if (deps.isWorkflowDirty(current.id)) {
          throw new Error(
            `Workflow "${current.name}" has unsaved edits in API Lab. Ask the user to save or discard them first; nothing was changed.`
          );
        }
        // collab_guard: the server refuses while the collaboration room holds acknowledged but
        // unsaved edits (ours or another user's), and keeps edits that land mid-save.
        const body: Record<string, unknown> = { version: current.version, collab_guard: true };
        if (name !== undefined) {
          if (!name.trim()) throw new Error('name must not be empty');
          body.name = name.trim();
        }
        if (description !== undefined) body.description = description;
        let warnings: string[] = [];
        if (definition !== undefined) {
          const v = await validate(definition, current.workspace_id);
          if (!v.valid) throw validationError(v);
          body.definition = v.definition;
          warnings = v.warnings;
        }
        // Validation awaited: the user may have started editing meanwhile.
        if (deps.isWorkflowDirty(current.id)) {
          throw new Error(`Workflow "${current.name}" was edited in API Lab meanwhile; nothing was changed.`);
        }
        let updated: Workflow;
        try {
          updated = await api.patch<Workflow>(`/workflows/${enc(current.id)}`, body);
        } catch (err) {
          const message = (err as Error)?.message ?? String(err);
          if (/version mismatch/i.test(message)) {
            throw new Error(`Workflow "${current.name}" changed while saving (version conflict). Read it again with get_workflow and retry.`);
          }
          if (/unsaved collaborative edits/i.test(message)) {
            throw new Error(
              `Workflow "${current.name}" changed while saving (unsaved edits in the open editor; nothing was changed). Ask the user to save or discard them, read it again with get_workflow and retry.`
            );
          }
          throw err;
        }
        deps.workflowChanged(updated);
        deps.invalidate([['workflows', updated.workspace_id]]);
        return { workflow: workflowResult(updated), warnings };
      },
    }),

    defineTool<{ workflow_id: string }>({
      name: 'duplicate_workflow',
      title: 'Duplicate workflow',
      description: 'Copy a workflow (definition and files) into a new one in the same workspace.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: { workflow_id: workflowIdProp },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async ({ workflow_id }) => {
        requireSignIn();
        const copy = await api.post<Workflow>(`/workflows/${enc(workflow_id)}/duplicate`, {});
        deps.workflowChanged(copy);
        deps.invalidate([['workflows', copy.workspace_id]]);
        return { workflow: workflowResult(copy) };
      },
    }),

    defineTool<{
      workflow_id: string;
      mode?: WorkflowRunMode;
      environment_id?: string | null;
      variables?: Record<string, string>;
      wait?: boolean;
      wait_ms?: number;
      sync_environment?: boolean;
      max_body_bytes?: number;
    }>({
      name: 'run_workflow',
      title: 'Run workflow',
      description:
        "Run a saved workflow the way the editor's Run button does (it shows live on the canvas). Returns the status, assertion totals, every step, and the failing steps with request/response excerpts. Not finished within wait_ms → returns the live state; follow with get_workflow_run.",
      tier: 'execute',
      timeoutMs: RUN_TOOL_TIMEOUT_MS,
      inputSchema: {
        type: 'object',
        properties: {
          workflow_id: workflowIdProp,
          mode: {
            type: 'string',
            enum: ['test', 'live'],
            description: 'test (default) ends when every branch finished; live keeps stream/FIX listeners open until stopped (needs wait: false).',
          },
          environment_id: {
            type: ['string', 'null'],
            description: 'Defaults to the active environment; null runs without one.',
          },
          variables: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Extra values for {{variables}} in this run only (they override environment values).',
          },
          wait: { type: 'boolean', description: 'Default true: wait for the result. False returns the run id at once.' },
          wait_ms: { type: 'number', description: `How long to wait (default ${DEFAULT_RUN_WAIT_MS}, max ${MAX_RUN_WAIT_MS}).` },
          sync_environment: {
            type: 'boolean',
            description: 'Default true: write pm.environment.set values into the environment, like a run in the editor.',
          },
          max_body_bytes: { type: 'number', description: `Response excerpt per failing step (default ${DEFAULT_STEP_BODY_BYTES}).` },
        },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const mode = args.mode ?? 'test';
        const wait = args.wait !== false;
        if (mode === 'live' && wait) {
          throw new Error('A live run keeps listening until it is stopped. Pass wait: false, then use get_workflow_run and stop_workflow_run.');
        }
        // The account that asked, before anything loads: inputs loaded for it never start a run
        // for an account that signed in meanwhile.
        const runOwner = userId();
        const owner = ownedBy(runOwner);
        const wf = await loadWorkflow(args.workflow_id);
        owner.check();
        if (deps.runs.isRunning(wf.id)) {
          throw new Error(
            `Workflow "${wf.name}" is already running (from API Lab or another call). Check it with get_workflow_run or stop it with stop_workflow_run.`
          );
        }
        const definition = normalizeWorkflowDefinition(wf.definition, createDefaultWorkflowDefinition);
        const envId = args.environment_id === null ? null : args.environment_id || deps.getActiveEnvironmentId();
        const env = envId
          ? environmentFromVariables(envId, await api.get<VariableResponse[]>(`/environments/${enc(envId)}/variables`))
          : environmentFromVariables(null, []);
        owner.check();
        const notes: string[] = [];
        if (deps.isWorkflowDirty(wf.id)) notes.push('The workflow tab has unsaved edits; this run used the saved version.');
        if (!envId) notes.push('No environment: {{variables}} come only from the workflow and the variables argument.');

        // The environment fetch above awaited: someone may have started the workflow meanwhile.
        // From here to runs.start nothing awaits, so this check holds.
        if (deps.runs.isRunning(wf.id)) {
          throw new Error(`Workflow "${wf.name}" started running meanwhile (from API Lab or another call); nothing was started.`);
        }
        const runId = newRunId();
        const snapshot: WorkflowRunContextSnapshot = {
          workflowVersion: wf.version,
          workflowIsDraft: false,
          environmentId: envId,
          environmentName: envId ? deps.environmentName(envId) : null,
          clientVersion: deps.clientVersion(),
          definition,
        };
        const run: TrackedRun = {
          runId,
          userId: runOwner,
          workflowId: wf.id,
          secrets: secretValues(env.maskedKeys, env.variables),
          notes,
          maxBodyBytes: Math.max(0, Math.floor(args.max_body_bytes ?? DEFAULT_STEP_BODY_BYTES)),
          finished: false,
          done: Promise.resolve(),
        };
        const started = deps.runs.start({
          workflowId: wf.id,
          definition,
          mode,
          envVariables: { ...env.variables, ...(args.variables ?? {}) },
          adapter: deps.createAdapter(wf.id),
          runId,
        });
        run.done = started
          .then(async (result) => {
            run.result = result;
            // Environment writes and the history record go to the account that started the run, or nowhere.
            owner.check();
            run.finish = await finishWorkflowRun(
              { workflowId: wf.id, snapshot, environmentId: envId, syncEnvironment: args.sync_environment !== false },
              result,
              {
                envApi: owner.envApi,
                saveRun: (id, payload) => (owner.check(), api.post<WorkflowRun>(`/workflows/${enc(id)}/runs`, payload)),
              }
            );
            owner.check();
            deps.runs.finished(wf.id, runId, envId, run.finish);
            runsChanged(wf.id, wf.workspace_id);
            if (result.persistentUpdates?.length) {
              notes.push(
                'Persistent workflow variables changed in this run (persistent_updates) but were not saved; save them with update_workflow if wanted.'
              );
            }
            run.finished = true;
          })
          // A failed run, or an account change before its finish (the result stays with the old account).
          .catch((err) => {
            run.error = (err as Error)?.message ?? String(err);
            run.finished = true;
          });
        remember(run);

        if (!wait) return { run_id: runId, workflow_id: wf.id, status: 'running', mode, notes };
        const waitMs = Math.min(Math.max(0, args.wait_ms ?? DEFAULT_RUN_WAIT_MS), MAX_RUN_WAIT_MS);
        await Promise.race([run.done, sleep(waitMs)]);
        return trackedResult(run);
      },
    }),

    defineTool<{ workflow_id?: string; run_id?: string }>({
      name: 'get_workflow_run',
      title: 'Get workflow run',
      description:
        "A run's status or result: a run started by run_workflow (by run_id), the run the app holds for a workflow (live or last), or a saved run from list_workflow_runs.",
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          workflow_id: { type: 'string', description: 'Without run_id: the current or last run in the app.' },
          run_id: { type: 'string', description: 'From run_workflow or list_workflow_runs.' },
        },
        additionalProperties: false,
      },
      handler: async ({ workflow_id, run_id }) => {
        requireSignIn();
        if (!workflow_id && !run_id) throw new Error('Pass run_id and/or workflow_id.');
        const mine = trackedRun(run_id);
        if (mine) return trackedResult(mine);
        if (!workflow_id) throw new Error(`Unknown run ${run_id}. Pass workflow_id too to look in the saved run history.`);
        const live = liveSnapshot(workflow_id);
        if (live && live.runId && (!run_id || live.runId === run_id)) {
          // Masked like a run read by run_id: the same run discloses the same.
          const captured = [...tracked.values()].find((r) => r.runId === live.runId && r.userId === userId())?.secrets;
          return maskSecrets({ source: 'app', ...summarizeLiveRun(workflow_id, live) }, await liveRunSecrets(live, captured));
        }
        if (!run_id) {
          const [last] = await api.get<WorkflowRun[]>(`/workflows/${enc(workflow_id)}/runs`);
          if (!last) throw new Error('This workflow has no runs yet.');
          return maskSecrets({ source: 'history', ...summarizeSavedRun(last, { includeSteps: true }) }, await savedRunSecrets(last.environment_id));
        }
        const saved = (await api.get<WorkflowRun[]>(`/workflows/${enc(workflow_id)}/runs`)).find((r) => r.id === run_id);
        if (!saved) throw new Error(`Run ${run_id} is not in the history of workflow ${workflow_id}.`);
        return maskSecrets({ source: 'history', ...summarizeSavedRun(saved, { includeSteps: true }) }, await savedRunSecrets(saved.environment_id));
      },
    }),

    defineTool<{ workflow_id: string; limit?: number }>({
      name: 'list_workflow_runs',
      title: 'List workflow runs',
      description: 'Saved run history of a workflow, newest first.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: { workflow_id: workflowIdProp, limit: { type: 'number', description: 'Default 20.' } },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async ({ workflow_id, limit }) => {
        requireSignIn();
        const runs = await api.get<WorkflowRun[]>(`/workflows/${enc(workflow_id)}/runs`);
        const n = Math.max(1, Math.min(200, Math.floor(limit ?? 20)));
        const page = runs.slice(0, n);
        const envIds = [...new Set(page.map((r) => r.environment_id).filter((id): id is string => !!id))];
        const secrets = envIds.length
          ? mergeSecrets(...(await Promise.all(envIds.map(savedRunSecrets))))
          : await savedRunSecrets(null);
        return maskSecrets({ workflow_id, total: runs.length, runs: page.map((r) => summarizeSavedRun(r)) }, secrets);
      },
    }),

    defineTool<{ workflow_id: string }>({
      name: 'stop_workflow_run',
      title: 'Stop workflow run',
      description:
        'Stop the running workflow (started here or in API Lab). For a run started with run_workflow, returns its final result, including whether it was saved to history; for a run started in API Lab, the app is asked to stop it and saves the record itself.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: { workflow_id: workflowIdProp },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async ({ workflow_id }) => {
        requireSignIn();
        if (!deps.runs.isRunning(workflow_id)) throw new Error('This workflow is not running.');
        const runId = deps.runs.snapshot(workflow_id)?.runId ?? null;
        deps.runs.stop(workflow_id);
        const mine = trackedRun(runId ?? undefined);
        if (mine) {
          await Promise.race([mine.done, sleep(5_000)]);
          return trackedResult(mine);
        }
        // Started in the app: its editor saves the record; this call only asked it to stop.
        return { workflow_id, run_id: runId, status: 'stop_requested', note: 'API Lab saves this run to history itself; check list_workflow_runs.' };
      },
    }),

    defineTool<{ workflow_id: string }>({
      name: 'delete_workflow',
      title: 'Delete workflow',
      description: 'Delete a workflow with its files and run history. The user confirms in API Lab.',
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { workflow_id: workflowIdProp },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      describe: async ({ workflow_id }) => {
        const wf = await loadWorkflow(workflow_id);
        const runs = await api.get<WorkflowRun[]>(`/workflows/${enc(workflow_id)}/runs`).catch(() => null);
        const details = [`${wf.definition?.nodes?.length ?? 0} nodes, ${wf.files?.length ?? 0} files${runs ? `, ${runs.length} saved runs` : ''} are deleted with it.`];
        if (deps.runs.isRunning(wf.id)) details.push('It is running now; the run stops.');
        if (deps.isWorkflowDirty(wf.id)) details.push('Its open tab has unsaved edits, which are lost.');
        return { summary: `Delete workflow "${wf.name}"`, details };
      },
      handler: async ({ workflow_id }) => {
        const wf = await loadWorkflow(workflow_id);
        await api.delete(`/workflows/${enc(wf.id)}`);
        deps.workflowRemoved(wf.id);
        deps.invalidate([['workflows', wf.workspace_id]]);
        return { deleted: { workflow_id: wf.id, name: wf.name } };
      },
    }),

    defineTool<{ workflow_id: string }>({
      name: 'clear_workflow_runs',
      title: 'Clear workflow run history',
      description: "Delete every saved run of a workflow. The user confirms in API Lab.",
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { workflow_id: workflowIdProp },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      describe: async ({ workflow_id }) => {
        const wf = await loadWorkflow(workflow_id);
        const runs = await api.get<WorkflowRun[]>(`/workflows/${enc(workflow_id)}/runs`);
        return {
          summary: `Clear the run history of workflow "${wf.name}"`,
          details: [`${runs.length} saved run${runs.length === 1 ? '' : 's'} are deleted.`],
        };
      },
      handler: async ({ workflow_id }) => {
        const wf = await loadWorkflow(workflow_id);
        await api.delete(`/workflows/${enc(wf.id)}/runs`);
        runsChanged(wf.id, wf.workspace_id);
        return { cleared: { workflow_id: wf.id, name: wf.name } };
      },
    }),
  ];
}
