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
  type EndpointResolutionContext,
  type ResolvedWorkflowFilePayload,
} from './workflowRequestBuilders.ts';

export type WorkflowNodeRuntimeStatus =
  | 'idle'
  | 'running'
  | 'listening'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'stopped';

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
      type: 'variables_updated';
      variables: Record<string, string>;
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
  startedAt: string;
  finishedAt: string;
}

function createTraceId(): string {
  return `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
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

  // Initialize shared runtime variables from definition + start nodes
  const sharedVariables: Record<string, string> = {};
  for (const item of definition.variables || []) {
    if (item.enabled !== false && item.key?.trim()) {
      sharedVariables[item.key.trim()] = item.value ?? '';
    }
  }
  for (const node of nodes) {
    if (node.type === 'start') {
      for (const item of node.data.variables || []) {
        if (item.enabled !== false && item.key?.trim()) {
          sharedVariables[item.key.trim()] = item.value ?? '';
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
  emit({ type: 'variables_updated', variables: { ...sharedVariables } });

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
    localCtx: {
      variables: Record<string, string>;
      nodes: Record<string, WorkflowNodeOutput>;
      trigger?: WorkflowNodeOutput;
      triggerIndex?: number;
    }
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
    localCtx: {
      variables: Record<string, string>;
      nodes: Record<string, WorkflowNodeOutput>;
      trigger?: WorkflowNodeOutput;
      triggerIndex?: number;
    }
  ): Promise<void> {
    if (options.signal.aborted) return;
    if (node.type === 'file_asset') return;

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
      try {
        if (!node.data.endpoint_id) {
          throw new Error(`HTTP node "${node.data.label}" has no bound endpoint.`);
        }
        const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
        if (!resolved) {
          throw new Error(`Referenced HTTP endpoint "${node.data.endpoint_id}" was not found in this workspace.`);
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

        const httpReq = buildWorkflowHttpRequest(
          node,
          resolved,
          exprCtx,
          filePayloads,
          connectedFileIds
        );
        const resp = await options.adapter.executeHttp(httpReq, buildMergedVariableMap(exprCtx));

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

        // Extract variables
        const extracted = extractVariablesFromOutput(node.data.extractors, output, exprCtx);
        if (Object.keys(extracted).length > 0) {
          Object.assign(localCtx.variables, extracted);
          Object.assign(sharedVariables, extracted);
          emit({ type: 'variables_updated', variables: { ...sharedVariables } });
        }

        // Inline assertions
        const evalRes = await evaluateAssertions(node.data.rules, output, {
          ...exprCtx,
          variables: localCtx.variables,
          nodes: localCtx.nodes,
        }, { script: node.data.assertion_script });

        Object.assign(localCtx.variables, evalRes.updatedVariables);
        Object.assign(sharedVariables, evalRes.updatedVariables);
        if (Object.keys(evalRes.updatedVariables).length > 0) {
          emit({ type: 'variables_updated', variables: { ...sharedVariables } });
        }

        const stepPassedCount = evalRes.results.filter((r) => r.passed).length;
        const stepFailedCount = evalRes.results.length - stepPassedCount;
        passedAssertions += stepPassedCount;
        failedAssertions += stepFailedCount;

        const hasNetworkErr = Boolean(resp.error);
        const stepOk = !hasNetworkErr && evalRes.passed;
        const status: WorkflowNodeRuntimeStatus = stepOk ? 'passed' : 'failed';
        if (!stepOk) hadFailure = true;

        emit({
          type: 'node_status',
          nodeId: node.id,
          status,
          detail: hasNetworkErr
            ? resp.error
            : `${resp.status_code} ${resp.status_text} · ${resp.response_time_ms}ms`,
          output,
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
          output,
          assertions: evalRes.results,
          logs: evalRes.logs,
          error: resp.error || (stepOk ? undefined : 'One or more assertions failed'),
        };
        steps.push(step);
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
        emitLog('error', msg, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg });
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
          assertions: [],
          logs: [],
          error: msg,
        };
        steps.push(step);
        emit({ type: 'step_completed', step });
        const failEdges = getOutgoingEdges(edges, node.id, ['failure']);
        if (failEdges.length > 0) {
          await runDownstreamEdges(failEdges, 'fail', { nodeId: node.id, protocol: 'http', error: msg }, localCtx);
        }
      }
      return;
    }

    if (node.type === 'grpc_unary') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Invoking gRPC...' });
      try {
        if (!node.data.endpoint_id) {
          throw new Error(`gRPC node "${node.data.label}" has no bound endpoint.`);
        }
        const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
        if (!resolved) {
          throw new Error(`Referenced gRPC endpoint "${node.data.endpoint_id}" was not found in this workspace.`);
        }
        const grpcReq = buildWorkflowGrpcRequest(node, resolved, exprCtx);
        const resp = await options.adapter.executeGrpcUnary(grpcReq, buildMergedVariableMap(exprCtx));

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

        const extracted = extractVariablesFromOutput(node.data.extractors, output, exprCtx);
        if (Object.keys(extracted).length > 0) {
          Object.assign(localCtx.variables, extracted);
          Object.assign(sharedVariables, extracted);
          emit({ type: 'variables_updated', variables: { ...sharedVariables } });
        }

        const evalRes = await evaluateAssertions(node.data.rules, output, {
          ...exprCtx,
          variables: localCtx.variables,
          nodes: localCtx.nodes,
        }, { script: node.data.assertion_script });

        Object.assign(localCtx.variables, evalRes.updatedVariables);
        Object.assign(sharedVariables, evalRes.updatedVariables);
        if (Object.keys(evalRes.updatedVariables).length > 0) {
          emit({ type: 'variables_updated', variables: { ...sharedVariables } });
        }

        const stepPassedCount = evalRes.results.filter((r) => r.passed).length;
        const stepFailedCount = evalRes.results.length - stepPassedCount;
        passedAssertions += stepPassedCount;
        failedAssertions += stepFailedCount;

        const hasGrpcErr = Boolean(resp.error) || resp.status_code !== 0;
        const stepOk = !hasGrpcErr && evalRes.passed;
        const status: WorkflowNodeRuntimeStatus = stepOk ? 'passed' : 'failed';
        if (!stepOk) hadFailure = true;

        emit({
          type: 'node_status',
          nodeId: node.id,
          status,
          detail: resp.error
            ? resp.error
            : `gRPC ${resp.status_code} ${resp.status_message} · ${resp.response_time_ms}ms`,
          output,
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
          output,
          assertions: evalRes.results,
          logs: evalRes.logs,
          error: resp.error || (stepOk ? undefined : 'gRPC step failed or assertion failed'),
        };
        steps.push(step);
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
        emitLog('error', msg, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg });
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
          assertions: [],
          logs: [],
          error: msg,
        };
        steps.push(step);
        emit({ type: 'step_completed', step });
      }
      return;
    }

    if (node.type === 'fix_send') {
      emit({ type: 'node_status', nodeId: node.id, status: 'running', detail: 'Sending FIX...' });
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
          output,
          assertions: [],
          logs: [`Sent FIX: ${resolvedMsg}`],
        };
        steps.push(step);
        emit({ type: 'step_completed', step });

        const nextEdges = getOutgoingEdges(edges, node.id, ['success', null, undefined]);
        await runDownstreamEdges(nextEdges, 'pass', output, localCtx);
      } catch (err: any) {
        hadError = true;
        hadFailure = true;
        const msg = err?.message || String(err);
        emitLog('error', msg, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg });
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
          assertions: [],
          logs: [],
          error: msg,
        };
        steps.push(step);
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

      Object.assign(localCtx.variables, evalRes.updatedVariables);
      Object.assign(sharedVariables, evalRes.updatedVariables);
      if (Object.keys(evalRes.updatedVariables).length > 0) {
        emit({ type: 'variables_updated', variables: { ...sharedVariables } });
      }

      if (node.type === 'assert') {
        const passCount = evalRes.results.filter((r) => r.passed).length;
        const failCount = evalRes.results.length - passCount;
        passedAssertions += passCount;
        failedAssertions += failCount;
        if (!evalRes.passed) hadFailure = true;
      }

      const status: WorkflowNodeRuntimeStatus =
        node.type === 'condition' ? 'passed' : evalRes.passed ? 'passed' : 'failed';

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
        error: node.type === 'assert' && !evalRes.passed ? 'Assertion gate failed' : undefined,
      };
      steps.push(step);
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
          Object.assign(localCtx.variables, evalRes.updatedVariables);
          Object.assign(sharedVariables, evalRes.updatedVariables);
          emit({ type: 'variables_updated', variables: { ...sharedVariables } });
          if (evalRes.results.some((r) => !r.passed)) {
            throw new Error(evalRes.results.find((r) => !r.passed)?.error || 'Transform script failed');
          }
        } else if (prevOutput) {
          const extracted = extractVariablesFromOutput(node.data.extractors, prevOutput, exprCtx);
          Object.assign(localCtx.variables, extracted);
          Object.assign(sharedVariables, extracted);
          emit({ type: 'variables_updated', variables: { ...sharedVariables } });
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
        steps.push(step);
        emit({ type: 'step_completed', step });

        const nextEdges = getOutgoingEdges(edges, node.id, ['next', null, undefined]);
        await runDownstreamEdges(nextEdges, 'active', prevOutput, localCtx);
      } catch (err: any) {
        if (options.signal.aborted) return;
        hadError = true;
        hadFailure = true;
        const msg = err?.message || String(err);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg });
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
          assertions: [],
          logs: [],
          error: msg,
        };
        steps.push(step);
        emit({ type: 'step_completed', step });
      }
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
   * Executes a gRPC Stream listener node with incoming message filtering,
   * rate/concurrency guard, inline assertions, downstream triggers, and test-mode timeout.
   */
  async function executeGrpcStreamNode(
    node: WorkflowNode,
    exprCtx: WorkflowExpressionContext,
    localCtx: {
      variables: Record<string, string>;
      nodes: Record<string, WorkflowNodeOutput>;
    }
  ): Promise<void> {
    const streamId = `wf:${runId}:${node.id}`;
    const stepStartedAt = new Date().toISOString();
    const stepStartMs = Date.now();

    if (!node.data.endpoint_id) {
      hadError = true;
      hadFailure = true;
      emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: 'No gRPC stream endpoint bound' });
      return;
    }

    const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
    if (!resolved) {
      hadError = true;
      hadFailure = true;
      emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: 'Referenced endpoint not found' });
      return;
    }

    const grpcReq = buildWorkflowGrpcRequest(node, resolved, exprCtx);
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
          const isolatedVars = { ...sharedVariables, ...localCtx.variables };
          const isolatedNodes = { ...sharedNodeOutputs, ...localCtx.nodes, [node.id]: msgOutput };
          const triggerCtx: WorkflowExpressionContext = {
            env: options.envVariables,
            variables: isolatedVars,
            nodes: isolatedNodes,
            prev: msgOutput,
            trigger: msgOutput,
          };

          const extracted = extractVariablesFromOutput(node.data.extractors, msgOutput, triggerCtx);
          Object.assign(isolatedVars, extracted);
          Object.assign(sharedVariables, extracted);
          if (Object.keys(extracted).length > 0) {
            emit({ type: 'variables_updated', variables: { ...sharedVariables } });
          }

          const assertRes = await evaluateAssertions(node.data.rules, msgOutput, triggerCtx, {
            script: node.data.assertion_script,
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
            output: msgOutput,
            assertions: assertRes.results,
            logs: assertRes.logs,
          };
          steps.push(step);
          emit({ type: 'step_completed', step });

          const msgEdges = getOutgoingEdges(edges, node.id, ['on_message', null, undefined]);
          await runDownstreamEdges(msgEdges, 'trigger', msgOutput, {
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
        buildMergedVariableMap(exprCtx),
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
              variables: { ...sharedVariables, ...localCtx.variables },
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
        emitLog('error', msg, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg, messageCount: totalReceived });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'failed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          assertions: [],
          logs: [],
          error: msg,
        };
        steps.push(step);
        emit({ type: 'step_completed', step });
        const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
        await runDownstreamEdges(errEdges, 'fail', { nodeId: node.id, protocol: 'grpc', error: msg }, localCtx);
      } else if (streamResp.error && !options.signal.aborted && matchedCount < expectCount) {
        hadFailure = true;
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: streamResp.error, messageCount: totalReceived });
        const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
        await runDownstreamEdges(errEdges, 'fail', { nodeId: node.id, protocol: 'grpc', error: streamResp.error }, localCtx);
      } else {
        const finalStatus: WorkflowNodeRuntimeStatus = options.signal.aborted
          ? 'stopped'
          : matchedCount >= expectCount || options.mode === 'live'
          ? 'passed'
          : 'failed';
        if (finalStatus === 'failed') hadFailure = true;
        emit({
          type: 'node_status',
          nodeId: node.id,
          status: finalStatus,
          detail: `Stream closed (${totalReceived} msgs)`,
          messageCount: totalReceived,
        });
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
      emitLog('error', msg, node.id);
      emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg });
    }
  }

  /**
   * Executes a FIX Session / Market Data listener node with auto-send on Logon,
   * incoming FIX tag filtering, conflation/rate guard, inline assertions, and test timeout.
   */
  async function executeFixSessionNode(
    node: WorkflowNode,
    exprCtx: WorkflowExpressionContext,
    localCtx: {
      variables: Record<string, string>;
      nodes: Record<string, WorkflowNodeOutput>;
    }
  ): Promise<void> {
    const sessionId = `wf:${runId}:${node.id}`;
    const stepStartedAt = new Date().toISOString();
    const stepStartMs = Date.now();

    if (!node.data.endpoint_id) {
      hadError = true;
      hadFailure = true;
      emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: 'No FIX endpoint bound' });
      return;
    }

    const resolved = await options.adapter.resolveEndpoint(node.data.endpoint_id);
    if (!resolved) {
      hadError = true;
      hadFailure = true;
      emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: 'Referenced FIX endpoint not found' });
      return;
    }

    const connectReq = buildWorkflowFixConnectRequest(resolved, exprCtx);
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
          const isolatedVars = { ...sharedVariables, ...localCtx.variables };
          const isolatedNodes = { ...sharedNodeOutputs, ...localCtx.nodes, [node.id]: msgOutput };
          const triggerCtx: WorkflowExpressionContext = {
            env: options.envVariables,
            variables: isolatedVars,
            nodes: isolatedNodes,
            prev: msgOutput,
            trigger: msgOutput,
          };

          const extracted = extractVariablesFromOutput(node.data.extractors, msgOutput, triggerCtx);
          Object.assign(isolatedVars, extracted);
          Object.assign(sharedVariables, extracted);
          if (Object.keys(extracted).length > 0) {
            emit({ type: 'variables_updated', variables: { ...sharedVariables } });
          }

          const assertRes = await evaluateAssertions(node.data.rules, msgOutput, triggerCtx, {
            script: node.data.assertion_script,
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
            output: msgOutput,
            assertions: assertRes.results,
            logs: assertRes.logs,
          };
          steps.push(step);
          emit({ type: 'step_completed', step });

          const msgEdges = getOutgoingEdges(edges, node.id, ['on_message', null, undefined]);
          await runDownstreamEdges(msgEdges, 'trigger', msgOutput, {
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
                  { variables: { ...sharedVariables, ...localCtx.variables }, nodes: { ...sharedNodeOutputs, ...localCtx.nodes } }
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
                variables: { ...sharedVariables, ...localCtx.variables },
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
        emitLog('error', msg, node.id);
        emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg, messageCount: totalReceived });
        const step: WorkflowStepTrace = {
          id: createTraceId(),
          nodeId: node.id,
          nodeLabel: node.data.label,
          nodeType: node.type,
          status: 'failed',
          startedAt: stepStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - stepStartMs,
          assertions: [],
          logs: [],
          error: msg,
        };
        steps.push(step);
        emit({ type: 'step_completed', step });
        const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
        await runDownstreamEdges(errEdges, 'fail', { nodeId: node.id, protocol: 'fix', error: msg }, localCtx);
      } else {
        const finalStatus: WorkflowNodeRuntimeStatus = options.signal.aborted
          ? 'stopped'
          : matchedCount >= expectCount || options.mode === 'live'
          ? 'passed'
          : 'failed';
        if (finalStatus === 'failed') hadFailure = true;
        emit({
          type: 'node_status',
          nodeId: node.id,
          status: finalStatus,
          detail: `Disconnected (${totalReceived} msgs)`,
          messageCount: totalReceived,
        });
      }
    } catch (err: any) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeFixSessions.delete(node.id);
      if (options.signal.aborted) return;
      hadError = true;
      hadFailure = true;
      const msg = err?.message || String(err);
      emitLog('error', msg, node.id);
      emit({ type: 'node_status', nodeId: node.id, status: 'failed', detail: msg });
      const errEdges = getOutgoingEdges(edges, node.id, ['on_error']);
      await runDownstreamEdges(errEdges, 'fail', { nodeId: node.id, protocol: 'fix', error: msg }, localCtx);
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
      (n.type === 'start' || (incomingNonFileCount.get(n.id) || 0) === 0)
  );

  try {
    await Promise.all(
      entryNodes.map((root) =>
        executeNode(root, undefined, {
          variables: sharedVariables,
          nodes: sharedNodeOutputs,
        })
      )
    );
  } finally {
    await cleanupActiveListeners();
    options.signal.removeEventListener('abort', onAbort);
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
    startedAt,
    finishedAt,
  };
}
