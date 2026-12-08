import type {
  FixConnectRequest,
  FixSessionEvent,
  GrpcExecutionRequest,
  GrpcExecutionResponse,
  HttpExecutionRequest,
  HttpExecutionResponse,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowRunMode,
  WorkflowRunStatus,
} from '@api-lab/api-types';
import {
  buildMergedVariableMap,
  extractVariablesFromOutput,
  interpolateWorkflowTemplate,
  type WorkflowExpressionContext,
  type WorkflowNodeOutput,
} from './workflowExpressions.ts';
import {
  evaluateAssertions,
  type WorkflowAssertionResult,
} from './workflowAssertions.ts';
import {
  buildWorkflowFixConnectRequest,
  buildWorkflowGrpcRequest,
  buildWorkflowHttpRequest,
  finalizeWorkflowGrpcRequest,
  finalizeWorkflowHttpRequest,
  resolveWorkflowNodeScriptChain,
  type EndpointResolutionContext,
  type ResolvedWorkflowFilePayload,
} from './workflowRequestBuilders.ts';
import {
  effectiveLocalOverrides,
  runBeforeResponseChain,
  runPostResponseChain,
  runPreRequestChain,
} from './scriptChainRunner.ts';
import type { ScriptChainEntry } from './scriptChain.ts';
import {
  createScriptSendContext,
  type ScriptSendContext,
  type GrpcResponseContext,
  type HookRequestContext,
  type HttpResponseContext,
} from './hookRunner.ts';
import { executeEvaluateScript } from './workflowEvaluate.ts';
import { buildDisplayScriptOutput, executeDisplayScript } from './workflowDisplayScript.ts';
import { normalizeWorkflowDisplayFormat } from './workflowSchema.ts';
import {
  aggregateLoopResults,
  buildLoopIterationVariables,
  getLoopChildNodes,
  getLoopEntryNodes,
  normalizeLoopCount,
  shouldContinueLoop,
  summarizeLoopIteration,
  type LoopIterationResult,
  type LoopProgress,
} from './workflowLoop.ts';
import {
  GLOBAL_VARIABLE_SCOPE,
  WorkflowScopeRegistry,
  resolveEntryScope,
  scopedVariableEntryKey,
  type WorkflowVariableScopeInfo,
} from './workflowVariableScope.ts';
import {
  computePersistentVariableUpdates,
  formatPersistentVariableUpdate,
  type PersistentVariableUpdate,
  type WorkflowScriptVariableSet,
} from './workflowPersistentVariables.ts';

export type WorkflowNodeRuntimeStatus =
  | 'idle'
  | 'running'
  | 'listening'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'stopped';

export type WorkflowVariableScope = 'environment' | 'local';

export interface WorkflowRuntimeVariableEntry {
  key: string;
  value: string;
  scope: WorkflowVariableScope;
  source?: string;
  syncedToEnvironment?: boolean;
  /** Start node whose scope owns this variable (undefined = workflow-level) */
  startNodeId?: string;
  startNodeLabel?: string;
}

/**
 * Per-branch execution context threaded through `executeNode`.
 * `variables` may be an isolated copy (stream trigger / loop iteration); `scopeVars` is always the
 * owning Start node's scope record so updates persist for the rest of that entry point's run.
 */
export interface WorkflowLocalContext {
  variables: Record<string, string>;
  nodes: Record<string, WorkflowNodeOutput>;
  scopeVars?: Record<string, string>;
  scope?: WorkflowVariableScopeInfo;
  trigger?: WorkflowNodeOutput;
  triggerIndex?: number;
  loop?: { nodeId: string; index: number; count: number };
  /** Collects steps produced by the current loop iteration */
  iterationSink?: WorkflowStepTrace[];
}

export interface WorkflowStepRequestSnapshot {
  protocol: 'http' | 'grpc' | 'fix';
  // HTTP
  method?: string;
  url?: string;
  query_params?: [string, string][];
  headers?: Record<string, string>;
  body?: string;
  body_type?: string;
  auth_type?: string;
  // gRPC
  server_address?: string;
  service?: string;
  grpc_method?: string;
  use_tls?: boolean;
  metadata?: Record<string, string>;
  payload?: any;
  // FIX
  fix_host?: string;
  fix_port?: string;
  sender_comp_id?: string;
  target_comp_id?: string;
  fix_message?: string;
}

export interface WorkflowStepTrace {
  id: string;
  nodeId: string;
  nodeLabel: string;
  nodeType: WorkflowNode['type'];
  status: WorkflowNodeRuntimeStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  triggerIndex?: number;
  /** Entry (Start) node that triggered this step */
  startNodeId?: string;
  startNodeLabel?: string;
  /** Loop container + zero-based iteration that produced this step */
  loopNodeId?: string;
  loopIndex?: number;
  request?: WorkflowStepRequestSnapshot;
  output?: WorkflowNodeOutput;
  assertions: WorkflowAssertionResult[];
  logs: string[];
  error?: string;
}

export type WorkflowRuntimeEvent =
  | {
      type: 'run_started';
      runId: string;
      mode: WorkflowRunMode;
      startedAt: string;
    }
  | {
      type: 'node_status';
      nodeId: string;
      status: WorkflowNodeRuntimeStatus;
      detail?: string;
      output?: WorkflowNodeOutput;
      assertions?: WorkflowAssertionResult[];
      messageCount?: number;
      lastPreview?: string;
    }
  | {
      type: 'edge_pulse';
      edgeId: string;
      tone: 'active' | 'pass' | 'fail' | 'trigger';
      count?: number;
    }
  | {
      type: 'step_completed';
      step: WorkflowStepTrace;
    }
  | {
      type: 'loop_progress';
      nodeId: string;
      progress: LoopProgress;
    }
  | {
      type: 'variables_updated';
      variables: Record<string, string>;
      variableEntries?: Record<string, WorkflowRuntimeVariableEntry>;
      environmentUpdates?: Record<string, string>;
    }
  | {
      type: 'log';
      timestamp: string;
      level: 'info' | 'warn' | 'error';
      nodeId?: string;
      message: string;
    }
  | {
      type: 'run_finished';
      runId: string;
      status: WorkflowRunStatus;
      durationMs: number;
      totalSteps: number;
      passedAssertions: number;
      failedAssertions: number;
    };

export interface WorkflowExecutorAdapter {
  resolveEndpoint: (endpointId: string) => Promise<EndpointResolutionContext | null>;
  fetchWorkflowFile: (fileId: string) => Promise<ResolvedWorkflowFilePayload>;
  executeHttp: (
    req: HttpExecutionRequest,
    variables: Record<string, string>
  ) => Promise<HttpExecutionResponse>;
  executeGrpcUnary: (
    req: GrpcExecutionRequest,
    variables: Record<string, string>
  ) => Promise<GrpcExecutionResponse>;
  startGrpcStream: (
    req: GrpcExecutionRequest,
    variables: Record<string, string>,
    streamId: string,
    onMessage: (msg: any) => void
  ) => Promise<GrpcExecutionResponse>;
  cancelGrpcStream: (streamId: string) => Promise<boolean>;
  connectFixSession: (
    req: FixConnectRequest,
    variables: Record<string, string>,
    sessionId: string,
    onEvent: (event: FixSessionEvent) => void
  ) => Promise<void>;
  sendFixMessage: (
    sessionId: string,
    message: string,
    variables: Record<string, string>
  ) => Promise<void>;
  disconnectFixSession: (sessionId: string) => Promise<boolean>;
}

export interface WorkflowRunOptions {
  runId?: string;
  mode: WorkflowRunMode;
  envVariables: Record<string, string>;
  adapter: WorkflowExecutorAdapter;
  signal: AbortSignal;
  onEvent?: (event: WorkflowRuntimeEvent) => void;
}

export interface WorkflowRunResult {
  runId: string;
  mode: WorkflowRunMode;
  status: WorkflowRunStatus;
  durationMs: number;
  totalSteps: number;
  passedAssertions: number;
  failedAssertions: number;
  steps: WorkflowStepTrace[];
  variables: Record<string, string>;
  variableEntries: Record<string, WorkflowRuntimeVariableEntry>;
  environmentUpdates: Record<string, string>;
  /**
   * Persistent variable values to write back into the workflow definition
   * (see `applyPersistentVariableUpdates`).
   */
  persistentUpdates: PersistentVariableUpdate[];
  startedAt: string;
  finishedAt: string;
}

function createTraceId(): string {
  return `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, key: string): boolean {
  const lower = key.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function summarizeBase64Size(base64: string): string {
  const approxBytes = Math.max(0, Math.floor((base64.length * 3) / 4));
  if (approxBytes < 1024) return `${approxBytes} B`;
  return `${(approxBytes / 1024).toFixed(1)} KB`;
}

export function buildHttpRequestSnapshot(req: HttpExecutionRequest): WorkflowStepRequestSnapshot {
  const headers: Record<string, string> = { ...(req.headers || {}) };
  const auth = req.auth;
  if (auth && auth.auth_type && auth.auth_type !== 'none' && auth.auth_type !== 'inherit') {
    if (auth.auth_type === 'bearer' && auth.token && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['Authorization'] = `Bearer ${auth.token}`;
    } else if (auth.auth_type === 'basic' && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['Authorization'] = `Basic ${auth.username || ''}:••••••`;
    } else if (
      auth.auth_type === 'custom' &&
      auth.header_name &&
      auth.header_value !== undefined &&
      !hasHeaderCaseInsensitive(headers, auth.header_name)
    ) {
      headers[auth.header_name] = auth.header_value;
    }
  }

  let body = req.body;
  if (typeof body === 'string') {
    if (req.body_type === 'multipart') {
      try {
        const parsed = JSON.parse(body);
        if (Array.isArray(parsed)) {
          body = JSON.stringify(
            parsed.map((part) =>
              part && typeof part === 'object' && typeof part.data === 'string'
                ? {
                    ...part,
                    data: `[file: ${part.filename || 'blob'}, ${summarizeBase64Size(part.data)}]`,
                  }
                : part
            ),
            null,
            2
          );
        }
      } catch {
        // leave as-is
      }
    } else if (req.body_type === 'binary') {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && typeof parsed.data === 'string') {
          body = JSON.stringify(
            {
              ...parsed,
              data: `[binary: ${parsed.filename || 'blob'}, ${summarizeBase64Size(parsed.data)}]`,
            },
            null,
            2
          );
        }
      } catch {
        if (body.length > 256) {
          body = `[binary payload, ${summarizeBase64Size(body)}]`;
        }
      }
    }
  }

  return {
    protocol: 'http',
    method: (req.method || 'GET').toUpperCase(),
    url: req.url,
    query_params: (req.query_params || []).map(([k, v]) => [k, v]),
    headers,
    body,
    body_type: req.body_type,
    auth_type: auth?.auth_type,
  };
}

export function buildGrpcRequestSnapshot(req: GrpcExecutionRequest): WorkflowStepRequestSnapshot {
  const metadata: Record<string, string> = { ...(req.metadata || {}) };
  if (
    req.auth?.auth_type === 'bearer' &&
    req.auth.token &&
    !hasHeaderCaseInsensitive(metadata, 'authorization')
  ) {
    metadata['authorization'] = `Bearer ${req.auth.token}`;
  }
  return {
    protocol: 'grpc',
    server_address: req.server_address,
    service: req.service,
    grpc_method: req.method,
    use_tls: req.use_tls,
    metadata,
    payload: req.payload,
  };
}

function formatFailedAssertionsSummary(assertions: WorkflowAssertionResult[]): string {
  const failed = assertions.filter((a) => !a.passed);
  if (failed.length === 0) return '';
  return failed
    .map((a) => (a.error ? `${a.name}: ${a.error}` : `${a.name} failed`))
    .join('; ');
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Workflow aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Workflow aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatLivePreview(output: WorkflowNodeOutput): string {
  if (output.fix_message) {
    const msg = output.fix_message;
    const sym = msg.fields.find(([t]) => t === '55')?.[1];
    const px = msg.fields.find(([t]) => t === '270' || t === '44')?.[1];
    const parts = [`35=${msg.message_type}`];
    if (sym) parts.push(`55=${sym}`);
    if (px) parts.push(`px=${px}`);
    return parts.join(' · ');
  }
  if (output.body && typeof output.body === 'object') {
    const raw = JSON.stringify(output.body);
    return raw.length > 64 ? `${raw.slice(0, 64)}...` : raw;
  }
  if (output.body_text) {
    return output.body_text.length > 64 ? `${output.body_text.slice(0, 64)}...` : output.body_text;
  }
  return output.status_text || output.status_message || '';
}

function getOutgoingEdges(
  edges: WorkflowEdge[],
  nodeId: string,
  handles: (string | null | undefined)[]
): WorkflowEdge[] {
  const allowDefault = handles.includes(null) || handles.includes(undefined);
  return edges.filter((e) => {
    if (e.source !== nodeId) return false;
    if (handles.includes(e.sourceHandle)) return true;
    if (allowDefault && !e.sourceHandle) return true;
    return false;
  });
}

function getConnectedFileAssetIds(
  nodeId: string,
  nodesById: Map<string, WorkflowNode>,
  edges: WorkflowEdge[]
): string[] {
  const ids: string[] = [];
  for (const edge of edges) {
    if (edge.target !== nodeId) continue;
    const src = nodesById.get(edge.source);
    if (src?.type === 'file_asset' && src.data.workflow_file_id) {
      ids.push(src.data.workflow_file_id);
    }
  }
  return ids;
}

/**
 * Executes a Workflow definition in either `test` (run-to-completion automation test)
 * or `live` (persistent reactive gRPC Stream / FIX listener) mode.
 */
export async function executeWorkflow(
  definition: WorkflowDefinition,
  options: WorkflowRunOptions
): Promise<WorkflowRunResult> {
  const runId = options.runId || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const startedAtDate = new Date();
  const startedAt = startedAtDate.toISOString();
  const startPerf = Date.now();
  const emit = options.onEvent || (() => {});

  const nodes = definition.nodes || [];
  const edges = definition.edges || [];
  const nodesById = new Map<string, WorkflowNode>(nodes.map((n) => [n.id, n]));

  const stopOnFailure = definition.settings?.stop_on_failure !== false;
  const activeGrpcStreamIds = new Set<string>();
  const activeFixSessions = new Map<string, string>(); // nodeId -> sessionId
  const fileCache = new Map<string, ResolvedWorkflowFilePayload>();
  const edgePulseCounts = new Map<string, number>();

  const steps: WorkflowStepTrace[] = [];
  let passedAssertions = 0;
  let failedAssertions = 0;
  let hadFailure = false;
  let hadError = false;

  // Aggregate view of runtime variables (last write wins) for the console + run result.
  // Actual reads/writes during execution go through per-Start-node scopes (see workflowVariableScope).
  const sharedVariables: Record<string, string> = {};
  const sharedVariableEntries: Record<string, WorkflowRuntimeVariableEntry> = {};
  const sharedEnvironmentUpdates: Record<string, string> = {};
  const scopeRegistry = new WorkflowScopeRegistry(definition);
  // Every `pm.workflow.variables.set` in run order, for persistent write-back after the run.
  const workflowScriptSets: WorkflowScriptVariableSet[] = [];

  for (const item of definition.variables || []) {
    if (item.enabled !== false && item.key?.trim()) {
      const k = item.key.trim();
      const v = item.value ?? '';
      sharedVariables[k] = v;
      sharedVariableEntries[k] = { key: k, value: v, scope: 'local', source: 'Workflow' };
    }
  }
  for (const node of nodes) {
    if (node.type === 'start') {
      const scope = resolveEntryScope(node);
      for (const item of node.data.variables || []) {
        if (item.enabled !== false && item.key?.trim()) {
          const k = item.key.trim();
          const v = item.value ?? '';
          sharedVariables[k] = v;
          sharedVariableEntries[scopedVariableEntryKey(k, scope)] = {
            key: k,
            value: v,
            scope: 'local',
            source: node.data.label || 'Start',
            startNodeId: scope.startNodeId,
            startNodeLabel: scope.startNodeLabel,
          };
        }
      }
    }
  }

  const sharedNodeOutputs: Record<string, WorkflowNodeOutput> = {};

  const emitLog = (level: 'info' | 'warn' | 'error', message: string, nodeId?: string) => {
    emit({
      type: 'log',
      timestamp: new Date().toISOString(),
      level,
      nodeId,
      message,
    });
  };

  const recordVariableUpdates = (params: {
    targetLocalVars: Record<string, string>;
    envUpdates?: Record<string, string>;
    localUpdates?: Record<string, string>;
    workflowUpdates?: Record<string, string>;
    /** A script chain's final variable map: a later direct write beats an earlier env write. */
    finalVariables?: Record<string, string>;
    source: string;
    nodeId?: string;
    ctx?: WorkflowLocalContext;
  }) => {
    const { targetLocalVars, envUpdates, localUpdates, workflowUpdates, finalVariables, source, nodeId, ctx } = params;
    const scope = ctx?.scope ?? GLOBAL_VARIABLE_SCOPE;
    if (workflowUpdates) {
      for (const [k, v] of Object.entries(workflowUpdates)) {
        workflowScriptSets.push({ key: k, value: String(v), startNodeId: scope.startNodeId });
      }
    }
    const scopeVars = ctx?.scopeVars;
    let changed = false;

    if (localUpdates) {
      for (const [k, rawVal] of Object.entries(localUpdates)) {
        if (envUpdates && Object.prototype.hasOwnProperty.call(envUpdates, k)) continue;
        const val = String(rawVal);
        targetLocalVars[k] = val;
        if (scopeVars && scopeVars !== targetLocalVars) scopeVars[k] = val;
        sharedVariables[k] = val;
        sharedVariableEntries[scopedVariableEntryKey(k, scope)] = {
          key: k,
          value: val,
          scope: 'local',
          source,
          startNodeId: scope.startNodeId,
          startNodeLabel: scope.startNodeLabel,
        };
        changed = true;
        const preview = val.length > 80 ? `${val.slice(0, 80)}…` : val;
        emitLog('info', `[Local] ${source}: ${k} = ${preview}`, nodeId);
      }
    }

    if (envUpdates) {
      for (const [k, rawVal] of Object.entries(envUpdates)) {
        const val = String(rawVal);
        targetLocalVars[k] = val;
        if (scopeVars && scopeVars !== targetLocalVars) scopeVars[k] = val;
        sharedVariables[k] = val;
        sharedEnvironmentUpdates[k] = val;
        sharedVariableEntries[k] = {
          key: k,
          value: val,
          scope: 'environment',
          source,
          syncedToEnvironment: false,
        };
        changed = true;
        const preview = val.length > 80 ? `${val.slice(0, 80)}…` : val;
        emitLog('info', `[Env] ${source}: ${k} = ${preview}`, nodeId);
      }
    }

    // Env write followed by a later direct write in the same chain: the env keeps its value
    // for persistence, the run sees the later value.
    if (finalVariables) {
      for (const [k, val] of Object.entries(effectiveLocalOverrides(envUpdates, localUpdates, finalVariables))) {
        targetLocalVars[k] = val;
        if (scopeVars && scopeVars !== targetLocalVars) scopeVars[k] = val;
        sharedVariables[k] = val;
        changed = true;
      }
    }

    if (changed) {
      emit({
        type: 'variables_updated',
        variables: { ...sharedVariables },
        variableEntries: { ...sharedVariableEntries },
        environmentUpdates: { ...sharedEnvironmentUpdates },
      });
    }
  };

  /**
   * Before-response phase for request nodes: runs the effective script on the raw response
   * and returns the (possibly) rewritten response that extraction, assertions and the
   * post-response script then see. Its pm.test results are returned as assertion results.
   */
  const runBeforeResponsePhase = async <
    TReq extends HookRequestContext,
    TRes extends HttpResponseContext | GrpcResponseContext,
  >(params: {
    /** Before Response chain of this node (collection, folders, request slot; unchecked entries removed). */
    chain: ScriptChainEntry[];
    request: TReq;
    response: TRes;
    exprCtx: WorkflowExpressionContext;
    localCtx: WorkflowLocalContext;
    stepLogs: string[];
    nodeId: string;
    label: string;
    /** This node execution's pm.context. */
    context: ScriptSendContext;
  }): Promise<{ response: TRes; assertions: WorkflowAssertionResult[]; failed: boolean; aborted?: boolean }> => {
    const { chain, request, response, exprCtx: ctx, localCtx: lctx, stepLogs, nodeId, label, context } = params;
    if (chain.length === 0) return { response, assertions: [], failed: false };
    const vars = buildMergedVariableMap({ ...ctx, variables: lctx.variables });
    const res = await runBeforeResponseChain(chain, request, response, vars, { workflow: true, context });
    // Stopped while the scripts ran: publish nothing (no variables, logs or results).
    if (options.signal.aborted) return { response, assertions: [], failed: false, aborted: true };
    stepLogs.push(...res.logs);
    for (const line of res.logs) emitLog('info', `[BeforeRes] ${line}`, nodeId);
    if (res.responseModified) emitLog('info', `[BeforeRes] ${label}: response modified by script`, nodeId);
    recordVariableUpdates({
      targetLocalVars: lctx.variables,
      ctx: lctx,
      envUpdates: res.environmentUpdates,
      workflowUpdates: res.workflowUpdates,
      localUpdates: res.localUpdates,
      finalVariables: res.variables,
      source: `Before-response script · ${label}`,
      nodeId,
    });
    const assertions: WorkflowAssertionResult[] = [];
    let failed = false;
    if (res.error) {
      failed = true;
      assertions.push({
        id: `before_res_err_${Date.now()}`,
        name: 'Before-response Script',
        target: 'before_response_script',
        operator: 'script',
        passed: false,
        error: res.error,
      });
    }
    res.tests.forEach((t, idx) => {
      if (t.status === 'warn') {
        const warnMsg = `[BeforeRes] "${t.name}" had no assertions (${t.warning || 'skipped'})`;
        stepLogs.push(warnMsg);
        emitLog('warn', `[${label}] ${warnMsg}`, nodeId);
        return;
      }
      if (!t.passed) failed = true;
      assertions.push({
        id: `before_res_test_${idx}`,
        name: t.name,
        target: 'pm.test',
        operator: 'script',
        passed: t.passed,
        error: t.error,
      });
    });
    return { response: res.response, assertions, failed };
  };

  /** Tags a finished step with its entry scope / loop iteration and records it. */
  const recordStep = (step: WorkflowStepTrace, ctx?: WorkflowLocalContext) => {
    if (ctx?.scope?.startNodeId) {
      step.startNodeId = ctx.scope.startNodeId;
      step.startNodeLabel = ctx.scope.startNodeLabel;
    }
    if (ctx?.loop) {
      step.loopNodeId = ctx.loop.nodeId;
      step.loopIndex = ctx.loop.index;
    }
    steps.push(step);
    ctx?.iterationSink?.push(step);
  };

  const pulseEdge = (edgeId: string, tone: 'active' | 'pass' | 'fail' | 'trigger') => {
    const nextCount = (edgePulseCounts.get(edgeId) || 0) + 1;
    edgePulseCounts.set(edgeId, nextCount);
    emit({ type: 'edge_pulse', edgeId, tone, count: nextCount });
  };

  const cleanupActiveListeners = async () => {
    const streamCancels = Array.from(activeGrpcStreamIds).map((sid) =>
      options.adapter.cancelGrpcStream(sid).catch(() => false)
    );
    const fixDisconnects = Array.from(activeFixSessions.values()).map((sid) =>
      options.adapter.disconnectFixSession(sid).catch(() => false)
    );
    await Promise.all([...streamCancels, ...fixDisconnects]);
    activeGrpcStreamIds.clear();
    activeFixSessions.clear();
  };

  const onAbort = () => {
    void cleanupActiveListeners();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  emit({ type: 'run_started', runId, mode: options.mode, startedAt });
  emit({
    type: 'variables_updated',
    variables: { ...sharedVariables },
    variableEntries: { ...sharedVariableEntries },
    environmentUpdates: {},
  });

  async function ensureFilesLoaded(fileIds: string[]): Promise<Record<string, ResolvedWorkflowFilePayload>> {
    const out: Record<string, ResolvedWorkflowFilePayload> = {};
    for (const fid of fileIds) {
      if (!fid) continue;
      const cached = fileCache.get(fid);
      if (cached) {
        out[fid] = cached;
        continue;
      }
      const loaded = await options.adapter.fetchWorkflowFile(fid);
      fileCache.set(fid, loaded);
      out[fid] = loaded;
    }
    return out;
  }

  async function runDownstreamEdges(
    outEdges: WorkflowEdge[],
    tone: 'active' | 'pass' | 'fail' | 'trigger',
    prevOutput: WorkflowNodeOutput | undefined,
    localCtx: WorkflowLocalContext
  ): Promise<void> {
    if (options.signal.aborted || outEdges.length === 0) return;

    await Promise.all(
      outEdges.map(async (edge) => {
        if (options.signal.aborted) return;
        pulseEdge(edge.id, tone);
        const targetNode = nodesById.get(edge.target);
        if (!targetNode) return;
        await executeNode(targetNode, prevOutput, localCtx);
      })
    );
  }

  async function executeNode(
    node: WorkflowNode,
    prevOutput: WorkflowNodeOutput | undefined,
    localCtx: WorkflowLocalContext
  ): Promise<void> {
    if (options.signal.aborted) return;
    if (node.type === 'file_asset' || node.type === 'note') return;

    const stepStartMs = Date.now();
    const stepStartedAt = new Date(stepStartMs).toISOString();

    const exprCtx: WorkflowExpressionContext = {
      env: options.envVariables,
      variables: localCtx.variables,
      nodes: localCtx.nodes,
      prev: prevOutput,
      trigger: localCtx.trigger,
    };

    if (node.type === 'start') {
      emit({ type: 'node_status', nodeId: node.id, status: 'passed', detail: 'Triggered' });
      const outEdges = getOutgoingEdges(edges, node.id, ['next', null, undefined]);
      await runDownstreamEdges(outEdges, 'active', prevOutput, localCtx);
      return;
    }

    if (node.type === 'http_request') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Sending HTTP...' });
      const stepLogs: string[] = [];
      let requestSnapshot: WorkflowStepRequestSnapshot | undefined;
      try {
        let resolved: EndpointResolutionContext | null = null;
        if (node.data.endpoint_id?.trim()) {
          resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
          if (!resolved) {
            throw new Error(`Referenced HTTP endpoint "${node.data.endpoint_id}" was not found in this workspace.`);
          }
        } else if (!node.data.override_url?.trim()) {
          throw new Error(`HTTP node "${node.data.label}" has no bound endpoint or override URL.`);
        }

        const connectedFileIds = getConnectedFileAssetIds(node.id, nodesById, edges);
        const neededFileIds = new Set<string>(connectedFileIds);
        if (node.data.binary_file_id) neededFileIds.add(node.data.binary_file_id);
        for (const b of node.data.multipart_bindings || []) {
          if (b.enabled !== false && b.workflow_file_id) {
            neededFileIds.add(b.workflow_file_id);
          }
        }
        const filePayloads = await ensureFilesLoaded(Array.from(neededFileIds));

        // Stage 1: Assemble raw request with {{...}} templates intact so pre-request script
        // variable mutations (e.g. random IDEMPOTENCY_KEY) apply before interpolation.
        // pm.context for this node execution (Pre-request -> Before Response -> Post-response)
        const scriptContext = createScriptSendContext();
        let httpReq = buildWorkflowHttpRequest(
          node,
          resolved,
          exprCtx,
          filePayloads,
          connectedFileIds,
          { interpolate: false }
        );

        // Stage 2: Execute effective pre-request script (inherit / override / append / disable)
        // Global-script chain: collection, folders, then the node's request slot, by priority
        const preChain = resolveWorkflowNodeScriptChain(node, resolved, 'pre_request');
        if (preChain.length > 0) {
          const baseVars = buildMergedVariableMap(exprCtx);
          const preRes = await runPreRequestChain(preChain, httpReq, baseVars, { workflow: true, context: scriptContext });
          stepLogs.push(...preRes.logs);
          for (const line of preRes.logs) emitLog('info', `[Pre] ${line}`, node.id);

          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            envUpdates: preRes.environmentUpdates,
            workflowUpdates: preRes.workflowUpdates,
            localUpdates: preRes.localUpdates,
            finalVariables: preRes.variables,
            source: `Pre-script · ${node.data.label}`,
            nodeId: node.id,
          });
          if (preRes.error) {
            throw new Error(preRes.error);
          }
          httpReq = preRes.request;
        }

        // Stage 3: Interpolate URL, headers, query params, body, and auth using POST-pre-script variables
        const postPreExprCtx: WorkflowExpressionContext = {
          ...exprCtx,
          variables: localCtx.variables,
        };
        httpReq = finalizeWorkflowHttpRequest(httpReq, postPreExprCtx);
        requestSnapshot = buildHttpRequestSnapshot(httpReq);

        const mergedAfterPre = buildMergedVariableMap(postPreExprCtx);
        const wireResp = await options.adapter.executeHttp(httpReq, mergedAfterPre);
        const beforeResPhase = await runBeforeResponsePhase({
          chain: resolveWorkflowNodeScriptChain(node, resolved, 'before_response'),
          request: httpReq,
          response: wireResp,
          exprCtx,
          localCtx,
          stepLogs,
          nodeId: node.id,
          label: node.data.label,
          context: scriptContext,
        });
        if (beforeResPhase.aborted) return;
        const resp = beforeResPhase.response;

        let parsedBody: any = resp.body;
        try {
          parsedBody = JSON.parse(resp.body);
        } catch {
          // keep text
        }

        const output: WorkflowNodeOutput = {
          nodeId: node.id,
          protocol: 'http',
          status_code: resp.status_code,
          status_text: resp.status_text,
          response_time_ms: resp.response_time_ms,
          response_size_bytes: resp.response_size_bytes,
          headers: resp.headers,
          body: parsedBody,
          body_text: resp.body,
          error: resp.error,
        };
        localCtx.nodes[node.id] = output;
        sharedNodeOutputs[node.id] = output;

        // Post-response script (inherit / override / append / disable)
        const postAssertionResults: WorkflowAssertionResult[] = [...beforeResPhase.assertions];
        let postScriptFailed = beforeResPhase.failed;
        const postChain = resolveWorkflowNodeScriptChain(node, resolved, 'post_response');
        if (postChain.length > 0) {
          const prePostVars = buildMergedVariableMap({
            ...exprCtx,
            variables: localCtx.variables,
          });
          const postRes = await runPostResponseChain(postChain, httpReq, resp, prePostVars, {
            workflow: true,
            context: scriptContext,
          });
          stepLogs.push(...postRes.logs);
          for (const line of postRes.logs) emitLog('info', `[Post] ${line}`, node.id);

          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            envUpdates: postRes.environmentUpdates,
            workflowUpdates: postRes.workflowUpdates,
            localUpdates: postRes.localUpdates,
            finalVariables: postRes.variables,
            source: `Post-script · ${node.data.label}`,
            nodeId: node.id,
          });
          if (postRes.error) {
            postScriptFailed = true;
            postAssertionResults.push({
              id: `post_err_${Date.now()}`,
              name: 'Post-response Script',
              target: 'post_script',
              operator: 'script',
              passed: false,
              error: postRes.error,
            });
          }
          postRes.tests.forEach((t, idx) => {
            if (t.status === 'warn') {
              const warnMsg = `[Post] "${t.name}" had no assertions (${t.warning || 'skipped'})`;
              stepLogs.push(warnMsg);
              emitLog('warn', `[${node.data.label}] ${warnMsg}`, node.id);
              return;
            }
            if (!t.passed) postScriptFailed = true;
            postAssertionResults.push({
              id: `post_test_${idx}`,
              name: t.name,
              target: 'pm.test',
              operator: 'script',
              passed: t.passed,
              error: t.error,
            });
          });
        }

        // Extract variables
        const extracted = extractVariablesFromOutput(node.data.extractors, output, {
          ...exprCtx,
          variables: localCtx.variables,
          nodes: localCtx.nodes,
        });
        if (Object.keys(extracted).length > 0) {
          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            localUpdates: extracted,
            source: `Extract · ${node.data.label}`,
            nodeId: node.id,
          });
        }

        // Inline assertions
        const evalRes = await evaluateAssertions(node.data.rules, output, {
          ...exprCtx,
          variables: localCtx.variables,
          nodes: localCtx.nodes,
        }, { script: node.data.assertion_script });

        recordVariableUpdates({
          targetLocalVars: localCtx.variables,
          ctx: localCtx,
          envUpdates: evalRes.environmentUpdates,
          workflowUpdates: evalRes.workflowUpdates,
          localUpdates: evalRes.localUpdates,
          source: `Assert · ${node.data.label}`,
          nodeId: node.id,
        });

        const combinedAssertions = [...postAssertionResults, ...evalRes.results];
        if (combinedAssertions.length > 0) {
          output.tests = combinedAssertions.map((a) => ({
            id: a.id,
            name: a.name,
            passed: a.passed,
            error: a.error,
            actual: a.actual,
          }));
        }

        const stepPassedCount = combinedAssertions.filter((r) => r.passed).length;
        const stepFailedCount = combinedAssertions.length - stepPassedCount;
        passedAssertions += stepPassedCount;
        failedAssertions += stepFailedCount;

        const hasNetworkErr = Boolean(resp.error);
        const stepOk = !hasNetworkErr && !postScriptFailed && evalRes.passed;
        const status: WorkflowNodeRuntimeStatus = stepOk ? 'passed' : 'failed';
        if (!stepOk) hadFailure = true;

        const stepError = stepOk
          ? undefined
          : resp.error ||
            formatFailedAssertionsSummary(combinedAssertions) ||
            'One or more assertions or scripts failed';

        if (!stepOk && stepError) {
          emitLog('error', `[${node.data.label}] ${stepError}`, node.id);
        }

        emit({
          type: 'node_status',
          nodeId: node.id,
          status,
          detail: hasNetworkErr
            ? resp.error
            : `${resp.status_code} ${resp.status_text} · ${resp.response_time_ms}ms`,
          output,
          assertions: combinedAssertions,
        });

        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status,
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          request: requestSnapshot,
          output,
          assertions: combinedAssertions,
          logs: [...stepLogs, ...evalRes.logs],
          error: stepError,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });

        if (stepOk) {
          const nextEdges = getOutgoingEdges(edges, node.id, ['success', null, undefined]);
          await runDownstreamEdges(nextEdges, 'pass', output, localCtx);
        } else {
          const failEdges = getOutgoingEdges(edges, node.id, ['failure']);
          if (failEdges.length > 0) {
            await runDownstreamEdges(failEdges, 'fail', output, localCtx);
          } else if (!stopOnFailure) {
            const nextEdges = getOutgoingEdges(edges, node.id, ['success', null, undefined]);
            await runDownstreamEdges(nextEdges, 'fail', output, localCtx);
          }
        }
      } catch (err: any) {
        hadError = true;
        hadFailure = true;
        const msg = err?.message || String(err);
        const errOutput: WorkflowNodeOutput = { nodeId: node.id, protocol: 'http', error: msg };
        emitLog('error', `[${node.data.label}] ${msg}`, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg, output: errOutput });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'failed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          request: requestSnapshot,
          output: errOutput,
          assertions: [],
          logs: stepLogs,
          error: msg,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });
        const failEdges = getOutgoingEdges(edges, node.id, ['failure']);
        if (failEdges.length > 0) {
          await runDownstreamEdges(failEdges, 'fail', errOutput, localCtx);
        }
      }
      return;
    }

    if (node.type === 'grpc_unary') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Invoking gRPC...' });
      const stepLogs: string[] = [];
      let requestSnapshot: WorkflowStepRequestSnapshot | undefined;
      try {
        if (!node.data.endpoint_id) {
          throw new Error(`gRPC node "${node.data.label}" has no bound endpoint.`);
        }
        const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
        if (!resolved) {
          throw new Error(`Referenced gRPC endpoint "${node.data.endpoint_id}" was not found in this workspace.`);
        }

        // Stage 1: Assemble raw gRPC request preserving {{...}} placeholders for pre-request hook
        // pm.context for this node execution (Pre-request -> Before Response -> Post-response)
        const scriptContext = createScriptSendContext();
        let grpcReq = buildWorkflowGrpcRequest(node, resolved, exprCtx, { interpolate: false });

        // Stage 2: Execute effective pre-request script
        const preChain = resolveWorkflowNodeScriptChain(node, resolved, 'pre_request');
        if (preChain.length > 0) {
          const baseVars = buildMergedVariableMap(exprCtx);
          const preRes = await runPreRequestChain(preChain, grpcReq, baseVars, { workflow: true, context: scriptContext });
          stepLogs.push(...preRes.logs);
          for (const line of preRes.logs) emitLog('info', `[Pre] ${line}`, node.id);

          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            envUpdates: preRes.environmentUpdates,
            workflowUpdates: preRes.workflowUpdates,
            localUpdates: preRes.localUpdates,
            finalVariables: preRes.variables,
            source: `Pre-script · ${node.data.label}`,
            nodeId: node.id,
          });
          if (preRes.error) {
            throw new Error(preRes.error);
          }
          grpcReq = preRes.request;
        }

        // Stage 3: Interpolate gRPC target, metadata, payload, and auth with post-pre-script variables
        const postPreExprCtx: WorkflowExpressionContext = {
          ...exprCtx,
          variables: localCtx.variables,
        };
        grpcReq = finalizeWorkflowGrpcRequest(grpcReq, postPreExprCtx);
        requestSnapshot = buildGrpcRequestSnapshot(grpcReq);

        const wireResp = await options.adapter.executeGrpcUnary(
          grpcReq,
          buildMergedVariableMap(postPreExprCtx)
        );
        const beforeResPhase = await runBeforeResponsePhase({
          chain: resolveWorkflowNodeScriptChain(node, resolved, 'before_response'),
          request: grpcReq,
          response: wireResp,
          exprCtx,
          localCtx,
          stepLogs,
          nodeId: node.id,
          label: node.data.label,
          context: scriptContext,
        });
        if (beforeResPhase.aborted) return;
        const resp = beforeResPhase.response;

        const output: WorkflowNodeOutput = {
          nodeId: node.id,
          protocol: 'grpc',
          status_code: resp.status_code,
          status_message: resp.status_message,
          response_time_ms: resp.response_time_ms,
          response_size_bytes: resp.response_size_bytes,
          metadata: resp.metadata,
          body: resp.body,
          body_text: typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body ?? null),
          error: resp.error,
        };
        localCtx.nodes[node.id] = output;
        sharedNodeOutputs[node.id] = output;

        const postAssertionResults: WorkflowAssertionResult[] = [...beforeResPhase.assertions];
        let postScriptFailed = beforeResPhase.failed;
        const postChain = resolveWorkflowNodeScriptChain(node, resolved, 'post_response');
        if (postChain.length > 0) {
          const prePostVars = buildMergedVariableMap({
            ...exprCtx,
            variables: localCtx.variables,
          });
          const postRes = await runPostResponseChain(postChain, grpcReq, resp, prePostVars, {
            workflow: true,
            context: scriptContext,
          });
          stepLogs.push(...postRes.logs);
          for (const line of postRes.logs) emitLog('info', `[Post] ${line}`, node.id);

          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            envUpdates: postRes.environmentUpdates,
            workflowUpdates: postRes.workflowUpdates,
            localUpdates: postRes.localUpdates,
            finalVariables: postRes.variables,
            source: `Post-script · ${node.data.label}`,
            nodeId: node.id,
          });
          if (postRes.error) {
            postScriptFailed = true;
            postAssertionResults.push({
              id: `post_err_${Date.now()}`,
              name: 'Post-response Script',
              target: 'post_script',
              operator: 'script',
              passed: false,
              error: postRes.error,
            });
          }
          postRes.tests.forEach((t, idx) => {
            if (t.status === 'warn') {
              const warnMsg = `[Post] "${t.name}" had no assertions (${t.warning || 'skipped'})`;
              stepLogs.push(warnMsg);
              emitLog('warn', `[${node.data.label}] ${warnMsg}`, node.id);
              return;
            }
            if (!t.passed) postScriptFailed = true;
            postAssertionResults.push({
              id: `post_test_${idx}`,
              name: t.name,
              target: 'pm.test',
              operator: 'script',
              passed: t.passed,
              error: t.error,
            });
          });
        }

        const extracted = extractVariablesFromOutput(node.data.extractors, output, {
          ...exprCtx,
          variables: localCtx.variables,
          nodes: localCtx.nodes,
        });
        if (Object.keys(extracted).length > 0) {
          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            localUpdates: extracted,
            source: `Extract · ${node.data.label}`,
            nodeId: node.id,
          });
        }

        const evalRes = await evaluateAssertions(node.data.rules, output, {
          ...exprCtx,
          variables: localCtx.variables,
          nodes: localCtx.nodes,
        }, { script: node.data.assertion_script });

        recordVariableUpdates({
          targetLocalVars: localCtx.variables,
          ctx: localCtx,
          envUpdates: evalRes.environmentUpdates,
          workflowUpdates: evalRes.workflowUpdates,
          localUpdates: evalRes.localUpdates,
          source: `Assert · ${node.data.label}`,
          nodeId: node.id,
        });

        const combinedAssertions = [...postAssertionResults, ...evalRes.results];
        if (combinedAssertions.length > 0) {
          output.tests = combinedAssertions.map((a) => ({
            id: a.id,
            name: a.name,
            passed: a.passed,
            error: a.error,
            actual: a.actual,
          }));
        }

        const stepPassedCount = combinedAssertions.filter((r) => r.passed).length;
        const stepFailedCount = combinedAssertions.length - stepPassedCount;
        passedAssertions += stepPassedCount;
        failedAssertions += stepFailedCount;

        const hasGrpcErr = Boolean(resp.error) || resp.status_code !== 0;
        const stepOk = !hasGrpcErr && !postScriptFailed && evalRes.passed;
        const status: WorkflowNodeRuntimeStatus = stepOk ? 'passed' : 'failed';
        if (!stepOk) hadFailure = true;

        const stepError = stepOk
          ? undefined
          : resp.error ||
            (resp.status_code !== 0
              ? `gRPC ${resp.status_code} ${resp.status_message || ''}`.trim()
              : '') ||
            formatFailedAssertionsSummary(combinedAssertions) ||
            'gRPC step failed or assertion failed';

        if (!stepOk && stepError) {
          emitLog('error', `[${node.data.label}] ${stepError}`, node.id);
        }

        emit({
          type: 'node_status',
          nodeId: node.id,
          status,
          detail: resp.error
            ? resp.error
            : `gRPC ${resp.status_code} ${resp.status_message} · ${resp.response_time_ms}ms`,
          output,
          assertions: combinedAssertions,
        });

        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status,
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          request: requestSnapshot,
          output,
          assertions: combinedAssertions,
          logs: [...stepLogs, ...evalRes.logs],
          error: stepError,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });

        if (stepOk) {
          const nextEdges = getOutgoingEdges(edges, node.id, ['success', null, undefined]);
          await runDownstreamEdges(nextEdges, 'pass', output, localCtx);
        } else {
          const failEdges = getOutgoingEdges(edges, node.id, ['failure']);
          if (failEdges.length > 0) {
            await runDownstreamEdges(failEdges, 'fail', output, localCtx);
          } else if (!stopOnFailure) {
            const nextEdges = getOutgoingEdges(edges, node.id, ['success', null, undefined]);
            await runDownstreamEdges(nextEdges, 'fail', output, localCtx);
          }
        }
      } catch (err: any) {
        hadError = true;
        hadFailure = true;
        const msg = err?.message || String(err);
        const errOutput: WorkflowNodeOutput = { nodeId: node.id, protocol: 'grpc', error: msg };
        emitLog('error', `[${node.data.label}] ${msg}`, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg, output: errOutput });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'failed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          request: requestSnapshot,
          output: errOutput,
          assertions: [],
          logs: stepLogs,
          error: msg,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });
        const failEdges = getOutgoingEdges(edges, node.id, ['failure']);
        if (failEdges.length > 0) {
          await runDownstreamEdges(failEdges, 'fail', errOutput, localCtx);
        }
      }
      return;
    }

    if (node.type === 'fix_send') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Sending FIX...' });
      let requestSnapshot: WorkflowStepRequestSnapshot | undefined;
      try {
        const targetNodeId = node.data.target_fix_node_id;
        const sessionId = targetNodeId
          ? activeFixSessions.get(targetNodeId)
          : Array.from(activeFixSessions.values())[0];
        if (!sessionId) {
          throw new Error('No active FIX session node found to send message through.');
        }
        const rawTemplate = node.data.fix_message_template || '';
        const resolvedMsg = interpolateWorkflowTemplate(rawTemplate, exprCtx);
        requestSnapshot = {
          protocol: 'fix',
          fix_message: resolvedMsg,
        };
        await options.adapter.sendFixMessage(sessionId, resolvedMsg, buildMergedVariableMap(exprCtx));

        const output: WorkflowNodeOutput = {
          nodeId: node.id,
          protocol: 'fix',
          status_text: 'SENT',
          body_text: resolvedMsg,
        };
        localCtx.nodes[node.id] = output;
        sharedNodeOutputs[node.id] = output;

        emit({ type: 'node_status', nodeId: node.id, status: 'passed', detail: 'FIX message sent', output });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'passed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          request: requestSnapshot,
          output,
          assertions: [],
          logs: [`Sent FIX: ${resolvedMsg}`],
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });

        const nextEdges = getOutgoingEdges(edges, node.id, ['success', null, undefined]);
        await runDownstreamEdges(nextEdges, 'pass', output, localCtx);
      } catch (err: any) {
        hadError = true;
        hadFailure = true;
        const msg = err?.message || String(err);
        const errOutput: WorkflowNodeOutput = { nodeId: node.id, protocol: 'fix', error: msg };
        emitLog('error', `[${node.data.label}] ${msg}`, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg, output: errOutput });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'failed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          request: requestSnapshot,
          output: errOutput,
          assertions: [],
          logs: [],
          error: msg,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });
      }
      return;
    }

    if (node.type === 'assert' || node.type === 'condition') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Evaluating...' });
      const evalRes = await evaluateAssertions(node.data.rules, prevOutput, exprCtx, {
        mode: node.data.condition_mode || 'all',
        script: node.data.assertion_script,
      });

      recordVariableUpdates({
        targetLocalVars: localCtx.variables,
        ctx: localCtx,
        envUpdates: evalRes.environmentUpdates,
        workflowUpdates: evalRes.workflowUpdates,
        localUpdates: evalRes.localUpdates,
        source: `${node.type === 'condition' ? 'Condition' : 'Assert'} · ${node.data.label}`,
        nodeId: node.id,
      });

      if (node.type === 'assert') {
        const passCount = evalRes.results.filter((r) => r.passed).length;
        const failCount = evalRes.results.length - passCount;
        passedAssertions += passCount;
        failedAssertions += failCount;
        if (!evalRes.passed) hadFailure = true;
      }

      const status: WorkflowNodeRuntimeStatus =
        node.type === 'condition' ? 'passed' : evalRes.passed ? 'passed' : 'failed';

      const assertError =
        node.type === 'assert' && !evalRes.passed
          ? formatFailedAssertionsSummary(evalRes.results) || 'Assertion gate failed'
          : undefined;
      if (assertError) {
        emitLog('error', `[${node.data.label}] ${assertError}`, node.id);
      }

      emit({
        type: 'node_status',
        nodeId: node.id,
        status,
        detail:
          node.type === 'condition'
            ? evalRes.passed
              ? 'Matched (true)'
              : 'Not matched (false)'
            : evalRes.passed
            ? `${evalRes.results.length}/${evalRes.results.length} passed`
            : `${evalRes.results.filter((r) => !r.passed).length} failed`,
        assertions: evalRes.results,
      });

      const step: WorkflowStepTrace = {
        id: createTraceId(),
        nodeId: node.id,
        nodeLabel: node.data.label,
        nodeType: node.type,
        status,
        startedAt: stepStartedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - stepStartMs,
        triggerIndex: localCtx.triggerIndex,
        output: prevOutput,
        assertions: evalRes.results,
        logs: evalRes.logs,
        error: assertError,
      };
      recordStep(step, localCtx);
      emit({ type: 'step_completed', step });

      if (node.type === 'assert') {
        const nextEdges = evalRes.passed
          ? getOutgoingEdges(edges, node.id, ['pass', null, undefined])
          : getOutgoingEdges(edges, node.id, ['fail']);
        await runDownstreamEdges(nextEdges, evalRes.passed ? 'pass' : 'fail', prevOutput, localCtx);
      } else {
        const nextEdges = evalRes.passed
          ? getOutgoingEdges(edges, node.id, ['true', null, undefined])
          : getOutgoingEdges(edges, node.id, ['false']);
        await runDownstreamEdges(nextEdges, evalRes.passed ? 'pass' : 'active', prevOutput, localCtx);
      }
      return;
    }

    if (node.type === 'loop') {
      await executeLoopNode(node, prevOutput, localCtx, stepStartMs, stepStartedAt);
      return;
    }

    if (node.type === 'transform') {
      const mode = node.data.transform_mode || 'map';
      emit({
        type: 'node_status',
        nodeId: node.id,
        status: 'running',
        detail: mode === 'delay' ? `Waiting ${node.data.delay_ms || 0}ms...` : 'Transforming...',
      });

      try {
        const logs: string[] = [];
        if (mode === 'delay') {
          await abortableDelay(Math.max(0, Number(node.data.delay_ms || 0)), options.signal);
          logs.push(`Waited ${node.data.delay_ms || 0}ms`);
        } else if (mode === 'script' && node.data.script?.trim()) {
          const evalRes = await evaluateAssertions([], prevOutput, exprCtx, {
            script: node.data.script,
          });
          logs.push(...evalRes.logs);
          recordVariableUpdates({
            targetLocalVars: localCtx.variables,
            ctx: localCtx,
            envUpdates: evalRes.environmentUpdates,
            workflowUpdates: evalRes.workflowUpdates,
            localUpdates: evalRes.localUpdates,
            source: `Transform · ${node.data.label}`,
            nodeId: node.id,
          });
          if (evalRes.results.some((r) => !r.passed)) {
            throw new Error(evalRes.results.find((r) => !r.passed)?.error || 'Transform script failed');
          }
        } else if (prevOutput) {
          const extracted = extractVariablesFromOutput(node.data.extractors, prevOutput, exprCtx);
          if (Object.keys(extracted).length > 0) {
            recordVariableUpdates({
              targetLocalVars: localCtx.variables,
              ctx: localCtx,
              localUpdates: extracted,
              source: `Transform · ${node.data.label}`,
              nodeId: node.id,
            });
          }
          logs.push(`Extracted ${Object.keys(extracted).length} variable(s)`);
        }

        emit({ type: 'node_status', nodeId: node.id, status: 'passed', detail: 'Done' });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'passed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          output: prevOutput,
          assertions: [],
          logs,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });

        const nextEdges = getOutgoingEdges(edges, node.id, ['next', null, undefined]);
        await runDownstreamEdges(nextEdges, 'active', prevOutput, localCtx);
      } catch (err: any) {
        if (options.signal.aborted) return;
        hadError = true;
        hadFailure = true;
        const msg = err?.message || String(err);
        const errOutput: WorkflowNodeOutput = prevOutput
          ? { ...prevOutput, error: msg }
          : { nodeId: node.id, protocol: 'utility', error: msg };
        emitLog('error', `[${node.data.label}] ${msg}`, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg, output: errOutput });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'failed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          triggerIndex: localCtx.triggerIndex,
          output: errOutput,
          assertions: [],
          logs: [],
          error: msg,
        };
        recordStep(step, localCtx);
        emit({ type: 'step_completed', step });
      }
      return;
    }

    if (node.type === 'evaluate') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Evaluating...' });
      const evalOut = await executeEvaluateScript({
        script: node.data.evaluate_script || node.data.script || '',
        language: node.data.evaluate_language || 'ts',
        inputs: node.data.evaluate_inputs,
        prevOutput,
        ctx: exprCtx,
      });

      for (const line of evalOut.logs) emitLog('info', `[Evaluate] ${line}`, node.id);
      recordVariableUpdates({
        targetLocalVars: localCtx.variables,
        ctx: localCtx,
        envUpdates: evalOut.environmentUpdates,
        workflowUpdates: evalOut.workflowUpdates,
        localUpdates: evalOut.localUpdates,
        source: `Evaluate · ${node.data.label}`,
        nodeId: node.id,
      });

      const passCount = evalOut.tests.filter((t) => t.passed).length;
      const failCount = evalOut.tests.length - passCount;
      passedAssertions += passCount;
      failedAssertions += failCount;
      if (!evalOut.passed) hadFailure = true;

      const status: WorkflowNodeRuntimeStatus = evalOut.passed ? 'passed' : 'failed';
      const detail = evalOut.error
        ? evalOut.error
        : evalOut.tests.length > 0
        ? `Passed ${passCount}/${evalOut.tests.length}`
        : 'Evaluated';

      const evalSummary = {
        passed: evalOut.passed,
        total: evalOut.tests.length,
        passedCount: passCount,
        failedCount: failCount,
        result: evalOut.returnValue,
      };

      const testsPayload: WorkflowNodeOutput = {
        nodeId: node.id,
        protocol: 'utility',
        source_port: 'tests',
        status_text: evalOut.tests.length > 0 ? `Passed ${passCount}/${evalOut.tests.length}` : '0 tests',
        tests: evalOut.tests.map((t) => ({
          id: t.id,
          name: t.name,
          passed: t.passed,
          error: t.error,
          actual: t.actual,
        })),
        body: evalOut.tests,
        body_text: JSON.stringify(evalOut.tests, null, 2),
        error: evalOut.error,
      };

      const resultPayload: WorkflowNodeOutput = {
        nodeId: node.id,
        protocol: 'utility',
        source_port: 'result',
        status_text: status.toUpperCase(),
        result: evalOut.returnValue,
        body: evalOut.returnValue,
        body_text:
          typeof evalOut.returnValue === 'string'
            ? evalOut.returnValue
            : JSON.stringify(evalOut.returnValue ?? null, null, 2),
        error: evalOut.error,
      };

      const evalsPayload: WorkflowNodeOutput = {
        nodeId: node.id,
        protocol: 'utility',
        source_port: 'evals',
        status_text: detail,
        result: evalOut.returnValue,
        tests: testsPayload.tests,
        body: evalSummary,
        body_text: JSON.stringify(evalSummary, null, 2),
        error: evalOut.error,
      };

      localCtx.nodes[node.id] = evalsPayload;
      sharedNodeOutputs[node.id] = evalsPayload;

      const stepError = evalOut.passed
        ? undefined
        : evalOut.error ||
          formatFailedAssertionsSummary(evalOut.tests) ||
          `${failCount} test(s) failed`;

      if (!evalOut.passed && stepError) {
        emitLog('error', `[${node.data.label}] ${stepError}`, node.id);
      }

      emit({
        type: 'node_status',
        nodeId: node.id,
        status,
        detail,
        output: evalsPayload,
        assertions: evalOut.tests,
      });

      const step: WorkflowStepTrace = {
        id: createTraceId(),
        nodeId: node.id,
        nodeLabel: node.data.label,
        nodeType: node.type,
        status,
        startedAt: stepStartedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - stepStartMs,
        triggerIndex: localCtx.triggerIndex,
        output: evalsPayload,
        assertions: evalOut.tests,
        logs: evalOut.logs,
        error: stepError,
      };
      recordStep(step, localCtx);
      emit({ type: 'step_completed', step });

      const tone = evalOut.passed ? 'pass' : 'fail';
      const resultEdges = getOutgoingEdges(edges, node.id, ['result']);
      const testsEdges = getOutgoingEdges(edges, node.id, ['tests']);
      const evalsEdges = getOutgoingEdges(edges, node.id, ['evals', null, undefined]);

      await Promise.all([
        runDownstreamEdges(resultEdges, tone, resultPayload, localCtx),
        runDownstreamEdges(testsEdges, tone, testsPayload, localCtx),
        runDownstreamEdges(evalsEdges, tone, evalsPayload, localCtx),
      ]);
      return;
    }

    if (node.type === 'display') {
      let displayLogs: string[] = [];
      let displayOutput: WorkflowNodeOutput = prevOutput || {
        nodeId: node.id,
        protocol: 'utility',
        body: null,
        body_text: '',
      };
      if (normalizeWorkflowDisplayFormat(node.data.display_format) === 'custom') {
        // Custom display: the node's script decides the rows. A script error only fails this
        // (terminal) node; it does not mark the run failed or stop sibling branches.
        const scriptOut = await executeDisplayScript({
          script: node.data.display_script || '',
          prevOutput,
          ctx: exprCtx,
        });
        displayLogs = scriptOut.logs;
        for (const line of scriptOut.logs) emitLog('info', `[Display] ${line}`, node.id);
        recordVariableUpdates({
          targetLocalVars: localCtx.variables,
          ctx: localCtx,
          envUpdates: scriptOut.environmentUpdates,
          workflowUpdates: scriptOut.workflowUpdates,
          localUpdates: scriptOut.localUpdates,
          source: `Display · ${node.data.label}`,
          nodeId: node.id,
        });
        if (scriptOut.error) {
          emitLog('error', `[${node.data.label}] Display script error: ${scriptOut.error}`, node.id);
        }
        displayOutput = buildDisplayScriptOutput(node.id, scriptOut);
      }
      const testsList = displayOutput.tests || [];
      const passCount = testsList.filter((t) => t.passed).length;
      const failCount = testsList.length - passCount;
      const status: WorkflowNodeRuntimeStatus =
        displayOutput.error || failCount > 0 ? 'failed' : 'passed';
      const detail =
        testsList.length > 0
          ? `Passed ${passCount}/${testsList.length}`
          : displayOutput.status_code !== undefined
          ? `${displayOutput.status_code} ${displayOutput.status_text || displayOutput.status_message || ''}`.trim()
          : displayOutput.status_text || 'Displayed';

      const displayAssertions: WorkflowAssertionResult[] = testsList.map((t) => ({
        id: t.id,
        name: t.name,
        target: 'display',
        operator: 'script',
        passed: t.passed,
        error: t.error,
        actual: t.actual,
      }));

      localCtx.nodes[node.id] = displayOutput;
      sharedNodeOutputs[node.id] = displayOutput;

      emit({
        type: 'node_status',
        nodeId: node.id,
        status,
        detail,
        output: displayOutput,
        assertions: displayAssertions,
        lastPreview: formatLivePreview(displayOutput),
      });

      const displayError =
        status === 'failed'
          ? displayOutput.error || (failCount > 0 ? `${failCount} test(s) failed` : 'Display error')
          : undefined;

      const step: WorkflowStepTrace = {
        id: createTraceId(),
        nodeId: node.id,
        nodeLabel: node.data.label,
        nodeType: node.type,
        status,
        startedAt: stepStartedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - stepStartMs,
        triggerIndex: localCtx.triggerIndex,
        output: displayOutput,
        assertions: [],
        logs: displayLogs,
        error: displayError,
      };
      recordStep(step, localCtx);
      emit({ type: 'step_completed', step });
      return;
    }

    if (node.type === 'grpc_stream') {
      await executeGrpcStreamNode(node, exprCtx, localCtx);
      return;
    }

    if (node.type === 'fix_session') {
      await executeFixSessionNode(node, exprCtx, localCtx);
      return;
    }
  }

  /**
   * Executes a Loop container: runs its child sub-graph `loop_count` times (sequentially),
   * exposing `{{loop.index}}` / `{{loop.iteration}}` / `{{loop.count}}`, emitting real
   * `loop_progress` events per finished iteration and outputting the array of iteration results.
   */
  async function executeLoopNode(
    node: WorkflowNode,
    prevOutput: WorkflowNodeOutput | undefined,
    localCtx: WorkflowLocalContext,
    stepStartMs: number,
    stepStartedAt: string
  ): Promise<void> {
    const total = normalizeLoopCount(node.data.loop_count);
    const continueOnError = node.data.loop_continue_on_error === true;
    const entries = getLoopEntryNodes(nodes, edges, node.id);
    const childCount = getLoopChildNodes(nodes, node.id).length;
    const iterations: LoopIterationResult[] = [];
    let failedCount = 0;

    const emitProgress = () => {
      emit({
        type: 'loop_progress',
        nodeId: node.id,
        progress: { completed: iterations.length, total, failed: failedCount },
      });
    };

    emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: `0 / ${total}` });
    emitProgress();
    if (childCount === 0) {
      emitLog('warn', `[${node.data.label}] Loop has no inner nodes; iterations produce no output`, node.id);
    }

    for (let index = 0; index < total; index++) {
      if (options.signal.aborted) break;
      const sink: WorkflowStepTrace[] = [];
      const iterCtx: WorkflowLocalContext = {
        ...localCtx,
        variables: buildLoopIterationVariables(localCtx.variables, index, total),
        nodes: { ...localCtx.nodes },
        loop: { nodeId: node.id, index, count: total },
        iterationSink: sink,
      };
      await Promise.all(entries.map((entry) => executeNode(entry, prevOutput, iterCtx)));
      const aborted = options.signal.aborted;
      const result = summarizeLoopIteration(index, sink, aborted);
      // A cancelled iteration that produced no failure is dropped from the output
      if (result.status === 'stopped') break;
      iterations.push(result);
      if (result.status === 'failed') failedCount++;
      // Parent's own context also sees the latest iteration outputs (e.g. for downstream nodes)
      Object.assign(localCtx.nodes, iterCtx.nodes);
      emitProgress();
      emit({
        type: 'node_status',
        nodeId: node.id,
        status: 'running',
        detail: `${iterations.length} / ${total}${failedCount ? ` · ${failedCount} failed` : ''}`,
      });
      if (!shouldContinueLoop(result, continueOnError, options.signal.aborted)) break;
    }

    const aggregate = aggregateLoopResults(total, iterations, options.signal.aborted);
    const results = aggregate.iterations;
    const output: WorkflowNodeOutput = {
      nodeId: node.id,
      protocol: 'utility',
      status_text: `${aggregate.completed} / ${total}`,
      body: results,
      body_text: JSON.stringify(results),
      result: results,
      ...(aggregate.status === 'failed'
        ? { error: `${aggregate.failed} of ${total} iteration(s) failed` }
        : {}),
    };
    localCtx.nodes[node.id] = output;
    sharedNodeOutputs[node.id] = output;

    if (aggregate.status === 'stopped') {
      emit({
        type: 'node_status',
        nodeId: node.id,
        status: 'stopped',
        detail: `Stopped at ${aggregate.completed} / ${total}`,
        output,
      });
      return;
    }

    const passed = aggregate.status === 'passed';
    if (!passed) hadFailure = true;
    const stepError = passed ? undefined : output.error;
    if (stepError) emitLog('error', `[${node.data.label}] ${stepError}`, node.id);
    emit({
      type: 'node_status',
      nodeId: node.id,
      status: passed ? 'passed' : 'failed',
      detail: `${aggregate.completed} / ${total}${aggregate.failed ? ` · ${aggregate.failed} failed` : ''}`,
      output,
    });
    const step: WorkflowStepTrace = {
      id: createTraceId(),
      nodeId: node.id,
      nodeLabel: node.data.label,
      nodeType: node.type,
      status: passed ? 'passed' : 'failed',
      startedAt: stepStartedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - stepStartMs,
      triggerIndex: localCtx.triggerIndex,
      output,
      assertions: [],
      logs: [`Completed ${aggregate.completed} of ${total} iteration(s)`],
      error: stepError,
    };
    recordStep(step, localCtx);
    emit({ type: 'step_completed', step });

    if (passed) {
      await runDownstreamEdges(getOutgoingEdges(edges, node.id, ['done', null, undefined]), 'pass', output, localCtx);
      return;
    }
    const failEdges = getOutgoingEdges(edges, node.id, ['failure']);
    if (failEdges.length > 0) {
      await runDownstreamEdges(failEdges, 'fail', output, localCtx);
    } else if (!stopOnFailure) {
      await runDownstreamEdges(getOutgoingEdges(edges, node.id, ['done', null, undefined]), 'fail', output, localCtx);
    }
  }

  /**
   * Executes a gRPC Stream listener node with incoming message filtering,
   * rate/concurrency guard, inline assertions, downstream triggers, and test-mode timeout.
   */
  async function executeGrpcStreamNode(
    node: WorkflowNode,
    exprCtx: WorkflowExpressionContext,
    localCtx: WorkflowLocalContext
  ): Promise<void> {
    const streamId = `wf:${runId}:${node.id}`;
    const stepStartedAt = new Date().toISOString();
    const stepStartMs = Date.now();
    let requestSnapshot: WorkflowStepRequestSnapshot | undefined;

    const emitGrpcStreamFailureStep = (msg: string, messageCount?: number) => {
      const errOutput: WorkflowNodeOutput = { nodeId: node.id, protocol: 'grpc', error: msg };
      emitLog('error', `[${node.data.label}] ${msg}`, node.id);
      emit({
        type: 'node_status',
        nodeId: node.id,
        status: 'failed',
        detail: msg,
        output: errOutput,
        messageCount,
      });
      const step: WorkflowStepTrace = {
        id: createTraceId(),
        nodeId: node.id,
        nodeLabel: node.data.label,
        nodeType: node.type,
        status: 'failed',
        startedAt: stepStartedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - stepStartMs,
        request: requestSnapshot,
        output: errOutput,
        assertions: [],
        logs: [],
        error: msg,
      };
      recordStep(step, localCtx);
      emit({ type: 'step_completed', step });
      return errOutput;
    };

    if (!node.data.endpoint_id) {
      hadError = true;
      hadFailure = true;
      emitGrpcStreamFailureStep('No gRPC stream endpoint bound');
      return;
    }

    const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
    if (!resolved) {
      hadError = true;
      hadFailure = true;
      emitGrpcStreamFailureStep('Referenced endpoint not found');
      return;
    }

    // Stage 1: Assemble raw gRPC request preserving {{...}} placeholders for pre-request hook
    let grpcReq = buildWorkflowGrpcRequest(node, resolved, exprCtx, { interpolate: false });
    const scriptContext = createScriptSendContext();
    const preChain = resolveWorkflowNodeScriptChain(node, resolved, 'pre_request');
    if (preChain.length > 0) {
      const baseVars = buildMergedVariableMap(exprCtx);
      const preRes = await runPreRequestChain(preChain, grpcReq, baseVars, { workflow: true, context: scriptContext });
      for (const line of preRes.logs) emitLog('info', `[Pre] ${line}`, node.id);
      recordVariableUpdates({
        targetLocalVars: localCtx.variables,
        ctx: localCtx,
        envUpdates: preRes.environmentUpdates,
        workflowUpdates: preRes.workflowUpdates,
        localUpdates: preRes.localUpdates,
        finalVariables: preRes.variables,
        source: `Pre-script · ${node.data.label}`,
        nodeId: node.id,
      });
      if (preRes.error) {
        hadError = true;
        hadFailure = true;
        emitGrpcStreamFailureStep(preRes.error);
        return;
      }
      grpcReq = preRes.request;
    }

    const postPreExprCtx: WorkflowExpressionContext = {
      ...exprCtx,
      variables: localCtx.variables,
    };
    grpcReq = finalizeWorkflowGrpcRequest(grpcReq, postPreExprCtx);
    requestSnapshot = buildGrpcRequestSnapshot(grpcReq);
    // Stop pressed while the Pre Request scripts ran: never open the stream.
    if (options.signal.aborted) return;
    activeGrpcStreamIds.add(streamId);
    emit({ type: 'node_status', nodeId: node.id, status: 'listening', detail: 'Connecting stream...', messageCount: 0 });

    const guard = node.data.rate_guard || {};
    const maxConcurrency = Math.max(1, guard.max_concurrency ?? 2);
    const throttleMs = Math.max(0, guard.throttle_ms ?? 0);
    const dropPolicy = guard.drop_policy || 'latest_only';
    const maxTriggers = guard.max_triggers && guard.max_triggers > 0 ? guard.max_triggers : Infinity;
    const expectCount =
      options.mode === 'test' ? Math.max(1, node.data.test_expect_count ?? 1) : Infinity;
    const testTimeoutMs =
      options.mode === 'test' ? Math.max(500, node.data.test_timeout_ms ?? 15000) : 0;

    let matchedCount = 0;
    let totalReceived = 0;
    let inFlight = 0;
    let lastTriggerAt = 0;
    let pendingLatest: WorkflowNodeOutput | null = null;
    const inflightPromises = new Set<Promise<void>>();
    let timedOut = false;

    const triggerMessage = (msgOutput: WorkflowNodeOutput) => {
      if (options.signal.aborted) return;
      if (matchedCount >= maxTriggers) return;

      const now = Date.now();
      if (throttleMs > 0 && now - lastTriggerAt < throttleMs) {
        if (dropPolicy === 'latest_only') {
          pendingLatest = msgOutput;
        }
        return;
      }

      if (inFlight >= maxConcurrency) {
        if (dropPolicy === 'latest_only') {
          pendingLatest = msgOutput;
        }
        return;
      }

      lastTriggerAt = now;
      inFlight++;
      const currentTriggerIndex = ++matchedCount;

      const runPromise = (async () => {
        try {
          const isolatedVars = { ...localCtx.scopeVars, ...localCtx.variables };
          const isolatedNodes = { ...sharedNodeOutputs, ...localCtx.nodes, [node.id]: msgOutput };
          const triggerCtx: WorkflowExpressionContext = {
            env: options.envVariables,
            variables: isolatedVars,
            nodes: isolatedNodes,
            prev: msgOutput,
            trigger: msgOutput,
          };

          const extracted = extractVariablesFromOutput(node.data.extractors, msgOutput, triggerCtx);
          if (Object.keys(extracted).length > 0) {
            recordVariableUpdates({
              targetLocalVars: isolatedVars,
              ctx: localCtx,
              localUpdates: extracted,
              source: `Extract · ${node.data.label}`,
              nodeId: node.id,
            });
          }

          const assertRes = await evaluateAssertions(node.data.rules, msgOutput, triggerCtx, {
            script: node.data.assertion_script,
          });
          recordVariableUpdates({
            targetLocalVars: isolatedVars,
            ctx: localCtx,
            envUpdates: assertRes.environmentUpdates,
            workflowUpdates: assertRes.workflowUpdates,
            localUpdates: assertRes.localUpdates,
            source: `Assert · ${node.data.label}`,
            nodeId: node.id,
          });
          const passCnt = assertRes.results.filter((r) => r.passed).length;
          const failCnt = assertRes.results.length - passCnt;
          passedAssertions += passCnt;
          failedAssertions += failCnt;
          if (!assertRes.passed) hadFailure = true;

          const preview = formatLivePreview(msgOutput);
          emit({
            type: 'node_status',
            nodeId: node.id,
            status: options.mode === 'live' ? 'listening' : assertRes.passed ? 'passed' : 'failed',
            detail: `${totalReceived} msgs (${matchedCount} triggered)`,
            output: msgOutput,
            assertions: assertRes.results,
            messageCount: totalReceived,
            lastPreview: preview,
          });

          const stepError = assertRes.passed
            ? undefined
            : formatFailedAssertionsSummary(assertRes.results) || 'gRPC stream assertion failed';
          if (!assertRes.passed && stepError) {
            emitLog('error', `[${node.data.label}] ${stepError}`, node.id);
          }

          const step: WorkflowStepTrace = {
            id: createTraceId(),
            nodeId: node.id,
            nodeLabel: node.data.label,
            nodeType: node.type,
            status: assertRes.passed ? 'passed' : 'failed',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 0,
            triggerIndex: currentTriggerIndex,
            request: requestSnapshot,
            output: msgOutput,
            assertions: assertRes.results,
            logs: assertRes.logs,
            error: stepError,
          };
          recordStep(step, localCtx);
          emit({ type: 'step_completed', step });

          const msgEdges = getOutgoingEdges(edges, node.id, ['on_message', null, undefined]);
          await runDownstreamEdges(msgEdges, 'trigger', msgOutput, {
            ...localCtx,
            variables: isolatedVars,
            nodes: isolatedNodes,
            trigger: msgOutput,
            triggerIndex: currentTriggerIndex,
          });
        } finally {
          inFlight--;
          if (pendingLatest && !options.signal.aborted && matchedCount < expectCount) {
            const next = pendingLatest;
            pendingLatest = null;
            triggerMessage(next);
          }
          if (options.mode === 'test' && matchedCount >= expectCount) {
            void options.adapter.cancelGrpcStream(streamId);
          }
        }
      })();

      inflightPromises.add(runPromise);
      void runPromise.finally(() => inflightPromises.delete(runPromise));
    };

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    if (options.mode === 'test' && testTimeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (matchedCount < expectCount) {
          timedOut = true;
          void options.adapter.cancelGrpcStream(streamId);
        }
      }, testTimeoutMs);
    }

    try {
      const streamResp = await options.adapter.startGrpcStream(
        grpcReq,
        buildMergedVariableMap(postPreExprCtx),
        streamId,
        (rawMsg) => {
          totalReceived++;
          const msgOutput: WorkflowNodeOutput = {
            nodeId: node.id,
            protocol: 'grpc',
            status_code: 0,
            status_message: 'MESSAGE',
            body: rawMsg,
            body_text: typeof rawMsg === 'string' ? rawMsg : JSON.stringify(rawMsg),
          };
          sharedNodeOutputs[node.id] = msgOutput;

          const preview = formatLivePreview(msgOutput);
          emit({
            type: 'node_status',
            nodeId: node.id,
            status: 'listening',
            detail: `${totalReceived} msgs`,
            output: msgOutput,
            messageCount: totalReceived,
            lastPreview: preview,
          });

          // Apply match filter if configured
          const filterRules = (node.data.match_rules || []).filter((r) => r.enabled !== false && r.target?.trim());
          if (filterRules.length === 0) {
            triggerMessage(msgOutput);
          } else {
            const filterCtx: WorkflowExpressionContext = {
              env: options.envVariables,
              variables: { ...localCtx.scopeVars, ...localCtx.variables },
              nodes: { ...sharedNodeOutputs, ...localCtx.nodes, [node.id]: msgOutput },
              prev: msgOutput,
              trigger: msgOutput,
            };
            void evaluateAssertions(filterRules, msgOutput, filterCtx, {
              mode: node.data.condition_mode || 'all',
            }).then((matchRes) => {
              if (matchRes.passed) {
                triggerMessage(msgOutput);
              }
            });
          }
        }
      );

      await Promise.all(Array.from(inflightPromises));

      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeGrpcStreamIds.delete(streamId);

      if (timedOut) {
        hadFailure = true;
        const msg = `Timed out after ${testTimeoutMs}ms waiting for ${expectCount} matching gRPC stream message(s) (received ${matchedCount})`;
        const errOutput = emitGrpcStreamFailureStep(msg, totalReceived);
        const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
        await runDownstreamEdges(errEdges, 'fail', errOutput, localCtx);
      } else if (streamResp.error && !options.signal.aborted && matchedCount < expectCount) {
        hadFailure = true;
        const errOutput = emitGrpcStreamFailureStep(streamResp.error, totalReceived);
        const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
        await runDownstreamEdges(errEdges, 'fail', errOutput, localCtx);
      } else {
        const finalStatus: WorkflowNodeRuntimeStatus = options.signal.aborted
          ? 'stopped'
          : matchedCount >= expectCount || options.mode === 'live'
          ? 'passed'
          : 'failed';
        if (finalStatus === 'failed') {
          hadFailure = true;
          emitGrpcStreamFailureStep(
            `Stream closed before receiving ${expectCount} matching message(s) (received ${matchedCount})`,
            totalReceived
          );
        } else {
          emit({
            type: 'node_status',
            nodeId: node.id,
            status: finalStatus,
            detail: `Stream closed (${totalReceived} msgs)`,
            messageCount: totalReceived,
          });
        }
        const endEdges = getOutgoingEdges(edges, node.id, ['on_end']);
        await runDownstreamEdges(endEdges, 'active', sharedNodeOutputs[node.id], localCtx);
      }
    } catch (err: any) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeGrpcStreamIds.delete(streamId);
      if (options.signal.aborted) return;
      hadError = true;
      hadFailure = true;
      const msg = err?.message || String(err);
      emitGrpcStreamFailureStep(msg);
    }
  }

  /**
   * Executes a FIX Session / Market Data listener node with auto-send on Logon,
   * incoming FIX tag filtering, conflation/rate guard, inline assertions, and test timeout.
   */
  async function executeFixSessionNode(
    node: WorkflowNode,
    exprCtx: WorkflowExpressionContext,
    localCtx: WorkflowLocalContext
  ): Promise<void> {
    const sessionId = `wf:${runId}:${node.id}`;
    const stepStartedAt = new Date().toISOString();
    const stepStartMs = Date.now();
    let requestSnapshot: WorkflowStepRequestSnapshot | undefined;

    const emitFixFailureStep = (msg: string, messageCount?: number) => {
      const errOutput: WorkflowNodeOutput = { nodeId: node.id, protocol: 'fix', error: msg };
      emitLog('error', `[${node.data.label}] ${msg}`, node.id);
      emit({
        type: 'node_status',
        nodeId: node.id,
        status: 'failed',
        detail: msg,
        output: errOutput,
        messageCount,
      });
      const step: WorkflowStepTrace = {
        id: createTraceId(),
        nodeId: node.id,
        nodeLabel: node.data.label,
        nodeType: node.type,
        status: 'failed',
        startedAt: stepStartedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - stepStartMs,
        request: requestSnapshot,
        output: errOutput,
        assertions: [],
        logs: [],
        error: msg,
      };
      recordStep(step, localCtx);
      emit({ type: 'step_completed', step });
      return errOutput;
    };

    if (!node.data.endpoint_id) {
      hadError = true;
      hadFailure = true;
      emitFixFailureStep('No FIX endpoint bound');
      return;
    }

    const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
    if (!resolved) {
      hadError = true;
      hadFailure = true;
      emitFixFailureStep('Referenced FIX endpoint not found');
      return;
    }

    const connectReq = buildWorkflowFixConnectRequest(resolved, exprCtx, node);
    requestSnapshot = {
      protocol: 'fix',
      fix_host: connectReq.host,
      fix_port: connectReq.port,
      sender_comp_id: connectReq.sender_comp_id,
      target_comp_id: connectReq.target_comp_id,
    };
    activeFixSessions.set(node.id, sessionId);
    emit({ type: 'node_status', nodeId: node.id, status: 'listening', detail: 'Connecting FIX...', messageCount: 0 });

    const guard = node.data.rate_guard || {};
    const maxConcurrency = Math.max(1, guard.max_concurrency ?? 2);
    const throttleMs = Math.max(0, guard.throttle_ms ?? 0);
    const dropPolicy = guard.drop_policy || 'latest_only';
    const maxTriggers = guard.max_triggers && guard.max_triggers > 0 ? guard.max_triggers : Infinity;
    const includeAdmin = Boolean(node.data.include_admin_messages);
    const expectCount =
      options.mode === 'test' ? Math.max(1, node.data.test_expect_count ?? 1) : Infinity;
    const testTimeoutMs =
      options.mode === 'test' ? Math.max(500, node.data.test_timeout_ms ?? 15000) : 0;

    let matchedCount = 0;
    let totalReceived = 0;
    let inFlight = 0;
    let lastTriggerAt = 0;
    let pendingLatest: WorkflowNodeOutput | null = null;
    const inflightPromises = new Set<Promise<void>>();
    let timedOut = false;
    let logonHandled = false;

    const triggerFixMessage = (msgOutput: WorkflowNodeOutput) => {
      if (options.signal.aborted) return;
      if (matchedCount >= maxTriggers) return;

      const now = Date.now();
      if (throttleMs > 0 && now - lastTriggerAt < throttleMs) {
        if (dropPolicy === 'latest_only') {
          pendingLatest = msgOutput;
        }
        return;
      }

      if (inFlight >= maxConcurrency) {
        if (dropPolicy === 'latest_only') {
          pendingLatest = msgOutput;
        }
        return;
      }

      lastTriggerAt = now;
      inFlight++;
      const currentTriggerIndex = ++matchedCount;

      const runPromise = (async () => {
        try {
          const isolatedVars = { ...localCtx.scopeVars, ...localCtx.variables };
          const isolatedNodes = { ...sharedNodeOutputs, ...localCtx.nodes, [node.id]: msgOutput };
          const triggerCtx: WorkflowExpressionContext = {
            env: options.envVariables,
            variables: isolatedVars,
            nodes: isolatedNodes,
            prev: msgOutput,
            trigger: msgOutput,
          };

          const extracted = extractVariablesFromOutput(node.data.extractors, msgOutput, triggerCtx);
          if (Object.keys(extracted).length > 0) {
            recordVariableUpdates({
              targetLocalVars: isolatedVars,
              ctx: localCtx,
              localUpdates: extracted,
              source: `Extract · ${node.data.label}`,
              nodeId: node.id,
            });
          }

          const assertRes = await evaluateAssertions(node.data.rules, msgOutput, triggerCtx, {
            script: node.data.assertion_script,
          });
          recordVariableUpdates({
            targetLocalVars: isolatedVars,
            ctx: localCtx,
            envUpdates: assertRes.environmentUpdates,
            workflowUpdates: assertRes.workflowUpdates,
            localUpdates: assertRes.localUpdates,
            source: `Assert · ${node.data.label}`,
            nodeId: node.id,
          });
          const passCnt = assertRes.results.filter((r) => r.passed).length;
          const failCnt = assertRes.results.length - passCnt;
          passedAssertions += passCnt;
          failedAssertions += failCnt;
          if (!assertRes.passed) hadFailure = true;

          const preview = formatLivePreview(msgOutput);
          emit({
            type: 'node_status',
            nodeId: node.id,
            status: options.mode === 'live' ? 'listening' : assertRes.passed ? 'passed' : 'failed',
            detail: `LOGGED ON · ${totalReceived} msgs`,
            output: msgOutput,
            assertions: assertRes.results,
            messageCount: totalReceived,
            lastPreview: preview,
          });

          const stepError = assertRes.passed
            ? undefined
            : formatFailedAssertionsSummary(assertRes.results) || 'FIX message assertion failed';
          if (!assertRes.passed && stepError) {
            emitLog('error', `[${node.data.label}] ${stepError}`, node.id);
          }

          const step: WorkflowStepTrace = {
            id: createTraceId(),
            nodeId: node.id,
            nodeLabel: node.data.label,
            nodeType: node.type,
            status: assertRes.passed ? 'passed' : 'failed',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 0,
            triggerIndex: currentTriggerIndex,
            request: requestSnapshot,
            output: msgOutput,
            assertions: assertRes.results,
            logs: assertRes.logs,
            error: stepError,
          };
          recordStep(step, localCtx);
          emit({ type: 'step_completed', step });

          const msgEdges = getOutgoingEdges(edges, node.id, ['on_message', null, undefined]);
          await runDownstreamEdges(msgEdges, 'trigger', msgOutput, {
            ...localCtx,
            variables: isolatedVars,
            nodes: isolatedNodes,
            trigger: msgOutput,
            triggerIndex: currentTriggerIndex,
          });
        } finally {
          inFlight--;
          if (pendingLatest && !options.signal.aborted && matchedCount < expectCount) {
            const next = pendingLatest;
            pendingLatest = null;
            triggerFixMessage(next);
          }
          if (options.mode === 'test' && matchedCount >= expectCount) {
            void options.adapter.disconnectFixSession(sessionId);
          }
        }
      })();

      inflightPromises.add(runPromise);
      void runPromise.finally(() => inflightPromises.delete(runPromise));
    };

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    if (options.mode === 'test' && testTimeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (matchedCount < expectCount) {
          timedOut = true;
          void options.adapter.disconnectFixSession(sessionId);
        }
      }, testTimeoutMs);
    }

    try {
      await options.adapter.connectFixSession(
        connectReq,
        buildMergedVariableMap(exprCtx),
        sessionId,
        (event) => {
          if (event.kind === 'state' && event.status === 'logged_on' && !logonHandled) {
            logonHandled = true;
            emit({
              type: 'node_status',
              nodeId: node.id,
              status: 'listening',
              detail: 'LOGGED ON',
              messageCount: totalReceived,
            });
            emitLog('info', `FIX session "${node.data.label}" logged on`, node.id);

            const logonTask = (async () => {
              // Auto-send configured on-logon messages (e.g. Market Data Request 35=V)
              for (const rawMsg of node.data.on_logon_messages || []) {
                if (!rawMsg?.trim() || options.signal.aborted) continue;
                const resolvedMsg = interpolateWorkflowTemplate(rawMsg, exprCtx);
                await options.adapter.sendFixMessage(
                  sessionId,
                  resolvedMsg,
                  buildMergedVariableMap(exprCtx)
                );
                emitLog('info', `Sent on-logon FIX message: ${resolvedMsg}`, node.id);
              }
              const logonEdges = getOutgoingEdges(edges, node.id, ['on_logon']);
              if (logonEdges.length > 0) {
                await runDownstreamEdges(
                  logonEdges,
                  'pass',
                  { nodeId: node.id, protocol: 'fix', status_text: 'LOGGED_ON' },
                  { ...localCtx, variables: { ...localCtx.scopeVars, ...localCtx.variables }, nodes: { ...sharedNodeOutputs, ...localCtx.nodes } }
                );
              }
            })();
            inflightPromises.add(logonTask);
            void logonTask.finally(() => inflightPromises.delete(logonTask));
            return;
          }

          if (event.kind === 'error' && event.detail) {
            emitLog('error', `FIX error: ${event.detail}`, node.id);
            return;
          }

          if (event.kind === 'message' && event.message) {
            const msg = event.message;
            if (msg.direction !== 'in') return;
            if (msg.is_admin && !includeAdmin) return;

            totalReceived++;
            const msgOutput: WorkflowNodeOutput = {
              nodeId: node.id,
              protocol: 'fix',
              status_text: `35=${msg.message_type}`,
              body_text: msg.raw,
              fix_message: msg,
            };
            sharedNodeOutputs[node.id] = msgOutput;

            const preview = formatLivePreview(msgOutput);
            emit({
              type: 'node_status',
              nodeId: node.id,
              status: 'listening',
              detail: `LOGGED ON · ${totalReceived} msgs`,
              output: msgOutput,
              messageCount: totalReceived,
              lastPreview: preview,
            });

            const filterRules = (node.data.match_rules || []).filter((r) => r.enabled !== false && r.target?.trim());
            if (filterRules.length === 0) {
              triggerFixMessage(msgOutput);
            } else {
              const filterCtx: WorkflowExpressionContext = {
                env: options.envVariables,
                variables: { ...localCtx.scopeVars, ...localCtx.variables },
                nodes: { ...sharedNodeOutputs, ...localCtx.nodes, [node.id]: msgOutput },
                prev: msgOutput,
                trigger: msgOutput,
              };
              void evaluateAssertions(filterRules, msgOutput, filterCtx, {
                mode: node.data.condition_mode || 'all',
              }).then((matchRes) => {
                if (matchRes.passed) {
                  triggerFixMessage(msgOutput);
                }
              });
            }
          }
        }
      );

      await Promise.all(Array.from(inflightPromises));
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeFixSessions.delete(node.id);

      if (timedOut) {
        hadFailure = true;
        const msg = `Timed out after ${testTimeoutMs}ms waiting for ${expectCount} matching FIX message(s) (received ${matchedCount})`;
        const errOutput = emitFixFailureStep(msg, totalReceived);
        const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
        await runDownstreamEdges(errEdges, 'fail', errOutput, localCtx);
      } else {
        const finalStatus: WorkflowNodeRuntimeStatus = options.signal.aborted
          ? 'stopped'
          : matchedCount >= expectCount || options.mode === 'live'
          ? 'passed'
          : 'failed';
        if (finalStatus === 'failed') {
          hadFailure = true;
          emitFixFailureStep(
            `FIX session disconnected before receiving ${expectCount} matching message(s) (received ${matchedCount})`,
            totalReceived
          );
        } else {
          emit({
            type: 'node_status',
            nodeId: node.id,
            status: finalStatus,
            detail: `Disconnected (${totalReceived} msgs)`,
            messageCount: totalReceived,
          });
        }
      }
    } catch (err: any) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeFixSessions.delete(node.id);
      if (options.signal.aborted) return;
      hadError = true;
      hadFailure = true;
      const msg = err?.message || String(err);
      const errOutput = emitFixFailureStep(msg);
      const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
      await runDownstreamEdges(errEdges, 'fail', errOutput, localCtx);
    }
  }

  // Determine entry nodes: all `start` nodes, plus any listener/request nodes with zero non-file incoming edges
  const incomingNonFileCount = new Map<string, number>();
  for (const n of nodes) incomingNonFileCount.set(n.id, 0);
  for (const e of edges) {
    const src = nodesById.get(e.source);
    if (src?.type === 'file_asset') continue;
    incomingNonFileCount.set(e.target, (incomingNonFileCount.get(e.target) || 0) + 1);
  }

  const entryNodes = nodes.filter(
    (n) =>
      n.type !== 'file_asset' &&
      n.type !== 'note' &&
      !n.parentId && // nodes inside a Loop container run per iteration, not as entry points
      (n.type === 'start' || (incomingNonFileCount.get(n.id) || 0) === 0)
  );

  try {
    await Promise.all(
      entryNodes.map((root) => {
        const scope = resolveEntryScope(root);
        const scopeVars = scopeRegistry.get(scope);
        return executeNode(root, undefined, {
          variables: scopeVars,
          scopeVars,
          scope,
          nodes: sharedNodeOutputs,
        });
      })
    );
  } finally {
    await cleanupActiveListeners();
    options.signal.removeEventListener('abort', onAbort);
  }

  const persistent = computePersistentVariableUpdates(definition, workflowScriptSets);
  for (const warning of persistent.warnings) emitLog('warn', `[Persistent] ${warning}`);
  for (const update of persistent.updates) {
    emitLog('info', `[Persistent] ${formatPersistentVariableUpdate(update)}`);
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - startPerf;
  const finalStatus: WorkflowRunStatus = options.signal.aborted
    ? 'stopped'
    : hadError
    ? 'error'
    : hadFailure || failedAssertions > 0
    ? 'failed'
    : 'passed';

  emit({
    type: 'run_finished',
    runId,
    status: finalStatus,
    durationMs,
    totalSteps: steps.length,
    passedAssertions,
    failedAssertions,
  });

  return {
    runId,
    mode: options.mode,
    status: finalStatus,
    durationMs,
    totalSteps: steps.length,
    passedAssertions,
    failedAssertions,
    steps,
    variables: { ...sharedVariables },
    variableEntries: { ...sharedVariableEntries },
    environmentUpdates: { ...sharedEnvironmentUpdates },
    persistentUpdates: persistent.updates,
    startedAt,
    finishedAt,
  };
}
