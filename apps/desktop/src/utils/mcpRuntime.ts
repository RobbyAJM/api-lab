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
  callToolValue,
  createCoreTools,
  dispatchMcpRequest,
  type McpExtrasHandlers,
  toCatalog,
  type McpAppStatus,
  type McpBridgeCall,
  type McpToolDefinition,
} from './mcpTools.ts';
import type { McpActivityEntry, McpServerStatus } from './mcpClientConfig.ts';
import { createReadTools, type ReadToolDeps } from './mcpReadTools.ts';
import { apiRequest } from '../api/client';
import {
  cancelNativeGrpcStream,
  executeNativeGrpcStream,
  finishNativeGrpcStreamInput,
  sendNativeGrpcStreamMessage,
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
import type { Collection, CollectionFolder, Environment, VariableResponse } from '@api-lab/api-types';
import { maskedVariableValues } from './mcpRedact.ts';
import { createSessionTools, type SessionToolDeps } from './mcpSessionTools.ts';
import { createUiTools, type UiToolDeps } from './mcpUiTools.ts';
import { MCP_PROMPTS, MCP_RESOURCE_TEMPLATES, listResources, readResource, renderPrompt, type ResourceDeps } from './mcpResources.ts';
import { useFixSessionStore } from '../store/useFixSessionStore';
import {
  disconnectFixSession,
  hasFixSessionRuntime,
  sendFixSessionMessage,
  startFixSession,
} from './fixSessionManager';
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

// ------------------------------------------------------------------- account and secrets

/** The signed-in account, or null. MCP state (streams, tracked runs) belongs to one account. */
export function mcpIdentity(state: { token: string | null; user: { id: string } | null }): string | null {
  return state.token && state.user ? state.user.id : null;
}

const identityListeners = new Set<() => void>();
function onIdentityChange(listener: () => void): void {
  identityListeners.add(listener);
}

/** Masked variable values this app has loaded through MCP (any environment). */
const recordedSecrets = new Set<string>();


/** Records masked values from an MCP read of `/environments/{id}/variables`. */
function recordVariables(path: string, value: unknown): void {
  if (!/^\/environments\/[^/]+\/variables$/.test(path) || !Array.isArray(value)) return;
  for (const secret of maskedVariableValues(value as VariableResponse[])) recordedSecrets.add(secret);
}

/** Every masked value known to the app: the variable caches of all environments plus MCP reads. */
function knownSecrets(): string[] {
  const out = new Set(recordedSecrets);
  for (const [, data] of queryClient?.getQueriesData<VariableResponse[]>({ queryKey: ['variables'] }) ?? []) {
    if (Array.isArray(data)) for (const secret of maskedVariableValues(data)) out.add(secret);
  }
  return [...out];
}

let identityWatched = false;
/** Sign-out or an account switch retires MCP state; a workspace switch refreshes resource lists. */
function watchIdentity(): void {
  if (identityWatched) return;
  identityWatched = true;
  let identity = mcpIdentity(useAppStore.getState());
  let workspace = useAppStore.getState().activeWorkspaceId;
  useAppStore.subscribe((state) => {
    const next = mcpIdentity(state);
    if (next !== identity) {
      identity = next;
      recordedSecrets.clear();
      for (const listener of identityListeners) {
        try {
          listener();
        } catch (error) {
          logger.error('mcp', 'could not retire MCP state on an account change', { error });
        }
      }
      notifyMcpResourcesChanged();
    }
    if (state.activeWorkspaceId !== workspace) {
      workspace = state.activeWorkspaceId;
      notifyMcpResourcesChanged();
    }
  });
}

/** The app's query cache, so environment changes made by MCP sends refresh open views. */
export function setMcpQueryClient(client: QueryClient): void {
  queryClient = client;
}

function execToolDeps(): ExecToolDeps {
  const store = () => useAppStore.getState();
  return {
    get: async <T,>(path: string) => {
      const value = await apiRequest<T>(path);
      recordVariables(path, value);
      return value;
    },
    knownSecrets,
    envApi: {
      get: (path) => apiRequest(path),
      post: (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
      put: (path, body) => apiRequest(path, { method: 'PUT', body: JSON.stringify(body) }),
    },
    isSignedIn: () => !!store().token && !!store().user,
    getActiveEnvironmentId: () => store().activeEnvironmentId,
    currentUserId: () => mcpIdentity(store()),
    executeHttp: executeNativeHttp,
    executeGrpc: executeNativeGrpc,
    discoverGrpc: discoverNativeGrpcServices,
    sampleGrpc: generateNativeGrpcSamplePayload,
    sink: {
      executing: (id, executing) => store().setEndpointExecuting(id, executing),
      executed: (id, meta) => store().setExecutedRequest(id, meta),
      httpResponse: (id, response, sent) => store().setLastHttpResponse(response, id, sent),
      grpcResponse: (id, response, sent) => store().setLastGrpcResponse(response, id, sent),
    },
    getLastResponse: (id) => ({
      // The request that produced the stored response, not a newer send still in flight.
      executed: store().respondedRequests[id] ?? null,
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
      // A tab the user edited while the write ran keeps their draft (saving it then reports
      // the version conflict); clean tabs show the saved endpoint.
      const clean = endpoints.filter((ep) => !store().isEndpointDirty(ep.id));
      if (clean.length === 0) return;
      for (const ep of clean) store().clearEndpointDraft(ep.id);
      store().syncOpenEndpoints(clean);
    },
    endpointsRemoved: (ids) => {
      const open = new Set(store().openEndpoints.map((e) => e.id));
      // Unsaved edits stay open so they are not lost with the endpoint.
      for (const id of ids) if (open.has(id) && !store().isEndpointDirty(id)) store().closeEndpoint(id, { skipFixConfirmation: true });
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
    currentUserId: () => mcpIdentity(store()),
    onIdentityChange,
    knownSecrets,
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
      liveRunIds: () => Object.values(runs().runs).map((r) => r?.runId),
      finished: (workflowId, runId, environmentId, outcome) => {
        const env = outcome.environment;
        // Keys written before a failure are stored too: refresh the variables either way.
        if (env.syncedKeys.length > 0 && environmentId) {
          void queryClient?.invalidateQueries({ queryKey: ['variables', environmentId] });
        }
        if (env.keys.length > 0 && !env.error && !env.skipped && environmentId) {
          const name =
            queryClient
              ?.getQueryData<Environment[]>(['environments', store().activeWorkspaceId])
              ?.find((e) => e.id === environmentId)?.name ?? null;
          runs().markEnvironmentVarsSynced(workflowId, env.keys, env.syncedKeys, name, runId);
        }
        const line = environmentSyncLogLine(env);
        if (line) runs().appendLog(workflowId, line.level, line.message, undefined, runId);
      },
    },
  };
}

function sessionToolDeps(): SessionToolDeps {
  const store = () => useAppStore.getState();
  const exec = execToolDeps();
  return {
    get: exec.get,
    envApi: exec.envApi,
    isSignedIn: exec.isSignedIn,
    getActiveEnvironmentId: exec.getActiveEnvironmentId,
    startGrpcStream: executeNativeGrpcStream,
    sendGrpcStreamMessage: sendNativeGrpcStreamMessage,
    finishGrpcStreamInput: finishNativeGrpcStreamInput,
    cancelGrpcStream: cancelNativeGrpcStream,
    currentUserId: () => mcpIdentity(store()),
    onIdentityChange,
    uiStream: () => {
      const s = store();
      return s.isStreaming && s.activeStreamId && s.streamingEndpointId
        ? { streamId: s.activeStreamId, endpointId: s.streamingEndpointId }
        : null;
    },
    fix: {
      start: startFixSession,
      send: sendFixSessionMessage,
      disconnect: disconnectFixSession,
      isActive: hasFixSessionRuntime,
      state: (id) => useFixSessionStore.getState().sessions[id],
      endpointIds: () => Object.keys(useFixSessionStore.getState().sessions),
    },
    onEnvironmentChanged: exec.onEnvironmentChanged,
  };
}

function uiToolDeps(): UiToolDeps {
  const store = () => useAppStore.getState();
  return {
    get: <T,>(path: string) => apiRequest<T>(path),
    isSignedIn: () => !!store().token && !!store().user,
    getActiveWorkspaceId: () => store().activeWorkspaceId,
    collectionWorkspaceId: async (collectionId) => {
      const c = await apiRequest<Collection>(`/collections/${encodeURIComponent(collectionId)}`).catch(() => null);
      return c?.workspace_id ?? null;
    },
    openEndpoint: (endpoint) => store().openEndpoint(endpoint),
    openWorkflow: (workflow) => store().openWorkflow(workflow),
    focusWindow: () => {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => {
          const w = getCurrentWindow();
          return w.unminimize().then(() => w.setFocus());
        })
        .catch(() => {});
    },
  };
}

function extrasHandlers(tools: McpToolDefinition[]): McpExtrasHandlers {
  const store = () => useAppStore.getState();
  const deps: ResourceDeps = {
    callTool: (name, args) => callToolValue(tools, name, args),
    isSignedIn: () => !!store().token && !!store().user,
    getActiveWorkspaceId: () => store().activeWorkspaceId,
  };
  return {
    listResources: () => listResources(deps),
    readResource: (uri) => readResource(deps, uri),
    getPrompt: (name, args) => renderPrompt(deps, name, args),
  };
}

export function buildMcpTools(): McpToolDefinition[] {
  return [
    ...createCoreTools({ getAppStatus: appStatusSnapshot }),
    ...createReadTools(readToolDeps()),
    ...createExecTools(execToolDeps()),
    ...createWriteTools(writeToolDeps()),
    ...createWorkflowTools(workflowToolDeps()),
    ...createSessionTools(sessionToolDeps()),
    ...createUiTools(uiToolDeps()),
  ];
}

let started = false;
/** The tools the bridge answers with; approval prompts look up `describe` here. */
let activeTools: McpToolDefinition[] = [];

/** Starts answering MCP calls. Safe to call more than once; no-op outside the desktop app. */
export async function startMcpBridge(): Promise<void> {
  if (started || !isTauriRuntime()) return;
  started = true;
  watchIdentity();
  const tools = buildMcpTools();
  const extras = extrasHandlers(tools);
  activeTools = tools;
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await listen<McpBridgeCall>(MCP_CALL_EVENT, (event) => {
      void handleCall(tools, extras, event.payload);
    });
    const count = await invokeNative<number>('mcp_register_tools', {
      tools: toCatalog(tools),
      prompts: MCP_PROMPTS,
      resourceTemplates: MCP_RESOURCE_TEMPLATES,
    });
    logger.debug('mcp', `registered ${count} MCP tools`);
  } catch (error) {
    started = false;
    logger.error('mcp', 'could not start the MCP bridge', { error });
  }
}

/** Running calls, so the host can cancel one (`kind: 'cancel'`). */
const runningCalls = new Map<string, AbortController>();

async function handleCall(tools: McpToolDefinition[], extras: McpExtrasHandlers, call: McpBridgeCall): Promise<void> {
  if (call.kind === 'cancel') {
    // The host stopped waiting (client cancel or timeout); nobody reads an answer.
    runningCalls.get(call.call_id)?.abort();
    logger.info('mcp', `call ${call.tool} cancelled by the host`);
    return;
  }
  const controller = new AbortController();
  runningCalls.set(call.call_id, controller);
  const startedAt = performance.now();
  const outcome = await dispatchMcpRequest(tools, extras, call, controller.signal).finally(() => runningCalls.delete(call.call_id));
  if (controller.signal.aborted) return;
  logger.info('mcp', `${call.kind ?? 'tool'} ${call.tool} ${outcome.status}`, {
    elapsed_ms: Math.round(performance.now() - startedAt),
  });
  try {
    await invokeNative<boolean>('mcp_tool_result', { callId: call.call_id, outcome });
  } catch (error) {
    logger.error('mcp', 'could not return an MCP tool result', { error, tool: call.tool });
  }
}

let resourcesTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * Workspace data changed (a sync event): tells connected MCP clients that resources may have
 * come or gone. Debounced; does nothing until the bridge runs.
 */
export function notifyMcpResourcesChanged(): void {
  if (!started) return;
  if (resourcesTimer) clearTimeout(resourcesTimer);
  resourcesTimer = setTimeout(() => {
    resourcesTimer = null;
    void invokeNative<void>('mcp_notify_resources_changed').catch(() => {});
  }, 1_000);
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
