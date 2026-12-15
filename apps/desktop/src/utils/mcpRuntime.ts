/**
 * Desktop glue for MCP: registers the tool catalog with the Rust host, answers
 * `mcp://call` events, and wraps the Settings → MCP commands.
 * Pure logic lives in `mcpTools.ts` and `mcpClientConfig.ts`.
 */

import { useAppStore } from '../store/useAppStore';
import { getBuildTimeAppVersion, isTauriRuntime } from './appVersion.ts';
import { getServerUrl } from './serverConfig.ts';
import { logger } from './logger.ts';
import {
  MCP_CALL_EVENT,
  createCoreTools,
  dispatchMcpCall,
  toCatalog,
  type McpAppStatus,
  type McpBridgeCall,
  type McpToolDefinition,
} from './mcpTools.ts';
import type { McpActivityEntry, McpServerStatus } from './mcpClientConfig.ts';
import { createReadTools, type ReadToolDeps } from './mcpReadTools.ts';
import { apiRequest } from '../api/client';
import {
  discoverNativeGrpcServices,
  executeNativeGrpc,
  executeNativeHttp,
  generateNativeGrpcSamplePayload,
} from '../api/native';
import type { QueryClient } from '@tanstack/react-query';
import { createExecTools, type ExecToolDeps } from './mcpExecTools.ts';
import { createWriteTools, type WriteToolDeps } from './mcpWriteTools.ts';
import { createWorkflowTools, type WorkflowToolDeps } from './mcpWorkflowTools.ts';
import { useWorkflowRunStore } from '../store/useWorkflowRunStore';
import { createNativeWorkflowAdapter } from './workflowNativeAdapter';
import { environmentSyncLogLine } from './workflowRunFinish.ts';
import type { CollectionFolder, Environment } from '@api-lab/api-types';
import { fetchSwaggerSpec } from './swaggerGenerator.ts';
import {
  MCP_APPROVAL_CLOSED_EVENT,
  MCP_APPROVAL_EVENT,
  describeApproval,
  type McpApprovalAction,
  type McpApprovalRequest,
} from './mcpApproval.ts';

async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

function appStatusSnapshot(): McpAppStatus {
  const s = useAppStore.getState();
  const workspace = s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null;
  return {
    app_version: getBuildTimeAppVersion(),
    server_url: getServerUrl(),
    backend_reachable: !s.backendUnavailable,
    signed_in: !!s.token && !!s.user,
    user: s.user ? { id: s.user.id, name: s.user.name, email: s.user.email } : null,
    active_workspace: workspace
      ? { id: workspace.id, name: workspace.name, role: s.activeWorkspaceRole }
      : null,
    active_environment_id: s.activeEnvironmentId,
  };
}

function readToolDeps(): ReadToolDeps {
  const store = () => useAppStore.getState();
  return {
    get: <T,>(path: string) => apiRequest<T>(path),
    isSignedIn: () => !!store().token && !!store().user,
    getWorkspaces: () => store().workspaces,
    getActiveWorkspaceId: () => store().activeWorkspaceId,
    getActiveEnvironmentId: () => store().activeEnvironmentId,
    setActiveWorkspace: (id) => store().setActiveWorkspaceId(id),
    setActiveEnvironment: (id) => store().setActiveEnvironmentId(id),
    readLogTail: (lines) => invokeNative<string[]>('read_log_tail', { lines }),
  };
}

let queryClient: QueryClient | null = null;

/** The app's query cache, so environment changes made by MCP sends refresh open views. */
export function setMcpQueryClient(client: QueryClient): void {
  queryClient = client;
}

function execToolDeps(): ExecToolDeps {
  const store = () => useAppStore.getState();
  return {
    get: <T,>(path: string) => apiRequest<T>(path),
    envApi: {
      get: (path) => apiRequest(path),
      post: (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
      put: (path, body) => apiRequest(path, { method: 'PUT', body: JSON.stringify(body) }),
    },
    isSignedIn: () => !!store().token && !!store().user,
    getActiveEnvironmentId: () => store().activeEnvironmentId,
    executeHttp: executeNativeHttp,
    executeGrpc: executeNativeGrpc,
    discoverGrpc: discoverNativeGrpcServices,
    sampleGrpc: generateNativeGrpcSamplePayload,
    sink: {
      executing: (id, executing) => store().setEndpointExecuting(id, executing),
      executed: (id, meta) => store().setExecutedRequest(id, meta),
      httpResponse: (id, response) => store().setLastHttpResponse(response, id),
      grpcResponse: (id, response) => store().setLastGrpcResponse(response, id),
    },
    getLastResponse: (id) => ({
      executed: store().executedRequests[id] ?? null,
      http: store().getHttpResponse(id),
      grpc: store().getGrpcResponse(id),
    }),
    onEnvironmentChanged: (id) => {
      void queryClient?.invalidateQueries({ queryKey: ['variables', id] });
    },
  };
}

function writeToolDeps(): WriteToolDeps {
  const store = () => useAppStore.getState();
  const send = <T,>(method: string, path: string, body?: unknown) =>
    apiRequest<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return {
    api: {
      get: <T,>(path: string) => apiRequest<T>(path),
      post: <T,>(path: string, body: unknown) => send<T>('POST', path, body),
      patch: <T,>(path: string, body: unknown) => send<T>('PATCH', path, body),
      put: <T,>(path: string, body: unknown) => send<T>('PUT', path, body),
      delete: (path: string) => send('DELETE', path),
    },
    isSignedIn: () => !!store().token && !!store().user,
    getActiveWorkspaceId: () => store().activeWorkspaceId,
    getActiveEnvironmentId: () => store().activeEnvironmentId,
    setActiveEnvironment: (id) => store().setActiveEnvironmentId(id),
    isEndpointDirty: (id) => store().isEndpointDirty(id),
    endpointsChanged: (endpoints) => {
      if (endpoints.length === 0) return;
      for (const ep of endpoints) store().clearEndpointDraft(ep.id);
      store().syncOpenEndpoints(endpoints);
    },
    endpointsRemoved: (ids) => {
      const open = new Set(store().openEndpoints.map((e) => e.id));
      for (const id of ids) if (open.has(id)) store().closeEndpoint(id, { skipFixConfirmation: true });
    },
    invalidate: (keys) => {
      for (const queryKey of keys) void queryClient?.invalidateQueries({ queryKey: [...queryKey] });
    },
    confirm: async (context, request) => {
      if (!context.callId) throw new Error(`${request.tool}: cannot ask for approval outside an MCP call`);
      const { summary, details, ...rest } = request;
      await invokeNative<void>('mcp_confirm', {
        callId: context.callId,
        request: { ...rest, title: null, client: context.client, summary, details: details ?? [] },
      });
    },
    fetchSwaggerDoc: (url, options) => fetchSwaggerSpec(url, options),
    discoverGrpc: discoverNativeGrpcServices,
    sampleGrpc: generateNativeGrpcSamplePayload,
  };
}

function workflowToolDeps(): WorkflowToolDeps {
  const store = () => useAppStore.getState();
  const runs = () => useWorkflowRunStore.getState();
  const write = writeToolDeps();
  return {
    api: write.api,
    isSignedIn: write.isSignedIn,
    getActiveWorkspaceId: write.getActiveWorkspaceId,
    getActiveEnvironmentId: write.getActiveEnvironmentId,
    environmentName: (id) => {
      const list = queryClient?.getQueryData<Environment[]>(['environments', store().activeWorkspaceId]);
      return list?.find((e) => e.id === id)?.name ?? null;
    },
    clientVersion: getBuildTimeAppVersion,
    isWorkflowDirty: (id) => store().isWorkflowDirty(id),
    workflowChanged: (workflow) => {
      queryClient?.setQueryData(['workflow', workflow.id], workflow);
      if (store().openWorkflows.some((w) => w.id === workflow.id)) store().updateOpenWorkflow(workflow);
    },
    workflowRemoved: (id) => {
      runs().stopRun(id);
      if (store().openWorkflows.some((w) => w.id === id)) store().closeWorkflow(id, { skipRunningConfirmation: true });
      queryClient?.removeQueries({ queryKey: ['workflow', id] });
    },
    invalidate: write.invalidate,
    createAdapter: (workflowId) =>
      createNativeWorkflowAdapter({
        workflowId,
        workspaceEndpoints: [],
        workflowFiles: [],
        collections: [],
        getFoldersForCollection: async (collectionId) =>
          queryClient?.getQueryData<CollectionFolder[]>(['folders', collectionId]) ??
          apiRequest<CollectionFolder[]>(`/collections/${collectionId}/folders`),
      }),
    envApi: {
      get: (path) => apiRequest(path),
      post: (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
      put: (path, body) => apiRequest(path, { method: 'PUT', body: JSON.stringify(body) }),
    },
    runs: {
      start: (params) => runs().startRun(params),
      stop: (id) => runs().stopRun(id),
      isRunning: (id) => runs().isWorkflowRunning(id),
      snapshot: (id) => runs().runs[id],
      finished: (workflowId, environmentId, outcome) => {
        const env = outcome.environment;
        if (env.keys.length > 0 && !env.error && !env.skipped && environmentId) {
          void queryClient?.invalidateQueries({ queryKey: ['variables', environmentId] });
          const name =
            queryClient
              ?.getQueryData<Environment[]>(['environments', store().activeWorkspaceId])
              ?.find((e) => e.id === environmentId)?.name ?? null;
          runs().markEnvironmentVarsSynced(workflowId, env.keys, env.syncedKeys, name);
        }
        const line = environmentSyncLogLine(env);
        if (line) runs().appendLog(workflowId, line.level, line.message);
      },
    },
  };
}

export function buildMcpTools(): McpToolDefinition[] {
  return [
    ...createCoreTools({ getAppStatus: appStatusSnapshot }),
    ...createReadTools(readToolDeps()),
    ...createExecTools(execToolDeps()),
    ...createWriteTools(writeToolDeps()),
    ...createWorkflowTools(workflowToolDeps()),
  ];
}

let started = false;
/** The tools the bridge answers with; approval prompts look up `describe` here. */
let activeTools: McpToolDefinition[] = [];

/** Starts answering MCP calls. Safe to call more than once; no-op outside the desktop app. */
export async function startMcpBridge(): Promise<void> {
  if (started || !isTauriRuntime()) return;
  started = true;
  const tools = buildMcpTools();
  activeTools = tools;
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await listen<McpBridgeCall>(MCP_CALL_EVENT, (event) => {
      void handleCall(tools, event.payload);
    });
    const count = await invokeNative<number>('mcp_register_tools', { tools: toCatalog(tools) });
    logger.debug('mcp', `registered ${count} MCP tools`);
  } catch (error) {
    started = false;
    logger.error('mcp', 'could not start the MCP bridge', { error });
  }
}

async function handleCall(tools: McpToolDefinition[], call: McpBridgeCall): Promise<void> {
  const startedAt = performance.now();
  const outcome = await dispatchMcpCall(tools, call);
  logger.info('mcp', `tool ${call.tool} ${outcome.status}`, {
    elapsed_ms: Math.round(performance.now() - startedAt),
  });
  try {
    await invokeNative<boolean>('mcp_tool_result', { callId: call.call_id, outcome });
  } catch (error) {
    logger.error('mcp', 'could not return an MCP tool result', { error, tool: call.tool });
  }
}

export function getMcpStatus(): Promise<McpServerStatus> {
  return invokeNative<McpServerStatus>('mcp_get_status');
}

export function setMcpEnabled(enabled: boolean, port?: number): Promise<McpServerStatus> {
  return invokeNative<McpServerStatus>('mcp_set_enabled', { enabled, port });
}

export function setMcpPermissions(allowWrite: boolean, allowDestructive: boolean): Promise<McpServerStatus> {
  return invokeNative<McpServerStatus>('mcp_set_permissions', { allowWrite, allowDestructive });
}

/** Answers an approval prompt. False when the call already timed out or was answered. */
export function resolveMcpApproval(approvalId: string, approved: boolean): Promise<boolean> {
  return invokeNative<boolean>('mcp_resolve_approval', { approvalId, approved });
}

/**
 * Feeds approval prompts into `dispatch`: new requests, their descriptions once looked up,
 * and removals when the host closes them. Returns an unsubscribe function.
 */
export async function subscribeMcpApprovals(dispatch: (action: McpApprovalAction) => void): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const unlistenAdded = await listen<McpApprovalRequest>(MCP_APPROVAL_EVENT, (event) => {
    const request = event.payload;
    logger.info('mcp', `approval requested for ${request.tool}`, { client: request.client });
    dispatch({ type: 'added', request, now: Date.now() });
    void describeApproval(activeTools, request).then((description) =>
      dispatch({ type: 'described', approvalId: request.approval_id, description })
    );
  });
  const unlistenClosed = await listen<string>(MCP_APPROVAL_CLOSED_EVENT, (event) => {
    dispatch({ type: 'removed', approvalId: event.payload });
  });
  return () => {
    unlistenAdded();
    unlistenClosed();
  };
}

export function getMcpToken(): Promise<string> {
  return invokeNative<string>('mcp_get_token');
}

export function rotateMcpToken(): Promise<string> {
  return invokeNative<string>('mcp_rotate_token');
}

export async function getExecutablePath(): Promise<string | null> {
  try {
    const info = await invokeNative<{ exe_path?: string | null }>('get_system_info');
    return info.exe_path ?? null;
  } catch {
    return null;
  }
}

export function getMcpActivity(limit = 50): Promise<McpActivityEntry[]> {
  return invokeNative<McpActivityEntry[]>('mcp_get_activity', { limit });
}

export function clearMcpActivity(): Promise<void> {
  return invokeNative<void>('mcp_clear_activity');
}
