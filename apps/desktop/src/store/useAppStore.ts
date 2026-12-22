import { create } from 'zustand';
import type {
  UserSummary,
  WorkspaceSummary,
  ServerTwoFactorConfig,
  Endpoint,
  Workflow,
  WorkflowDefinition,
  HttpExecutionResponse,
  GrpcExecutionResponse,
  PresenceUser,
} from '@api-lab/api-types';
import { getAuthToken, setAuthToken, apiRequest } from '../api/client';
import { applyTheme, getThemeById, DEFAULT_THEME_ID } from '../utils/theme';
import { cancelNativeGrpcStream } from '../api/native';
import {
  disconnectAllFixSessions,
  disconnectFixSession,
} from '../utils/fixSessionManager';
import { useFixSessionStore } from './useFixSessionStore';
import { useWorkflowRunStore } from './useWorkflowRunStore';
import { isFixSessionActive } from '../utils/fixSession';
import {
  isWorkflowDirty as checkWorkflowDirty,
  normalizeWorkflowDefinitionForDirtyCheck,
} from '../utils/workflowSchema';
import {
  openEndpointInTabs,
  moveEndpointInTabs,
  closeEndpointInTabs,
  closeOtherEndpointsInTabs,
  closeAllEndpointsInTabs,
  updateEndpointInTabs,
  replaceEndpointInTabs,
  syncOpenEndpointsInTabs,
  setEndpointDraftInState,
  clearEndpointDraftInState,
  isEndpointDirtyInState,
  switchWorkspaceTabs,
  removeWorkspaceTabs,
  getStoredActiveWorkspaceId,
  setStoredActiveWorkspaceId,
  removeStoredActiveWorkspaceId,
  getStoredWorkspaceTabs,
  setStoredWorkspaceTabs,
  removeStoredWorkspaceTabs,
  type TabResponseData,
  type WorkspaceTabMap,
} from '../utils/tabManager';
import { forgetEndpointTabs, renameEndpointTabs } from '../utils/endpointTabMemory';
import { createUntitledEndpoint, isUntitledEndpoint } from '../utils/untitledRequest';
import {
  recordPaletteAction,
  loadPaletteRecency,
  savePaletteRecency,
} from '../utils/shortcuts';
import {
  getStoredWorkspaceEnvironment,
  setStoredWorkspaceEnvironment,
  removeStoredWorkspaceEnvironment,
  NO_ENVIRONMENT_VALUE,
} from '../utils/environmentDropdown';
import {
  parseStoredSidebarCollapsed,
  resolveRailTabSelection,
  resolveSidebarToggle,
  resolveSystemTabSidebar,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
} from '../utils/sidebarLayout';
import type { ExecutedRequestMeta } from '../utils/responseViewerUtils';
import type { ExportTarget } from '../utils/exportFiles';
import { pairResponse } from '../utils/responsePairing';

export { pairResponse };
import {
  openSystemTabInState,
  closeSystemTabInState,
  resolveNonSystemFallbackKind,
  parseStoredSystemTabs,
  serializeSystemTabs,
  SYSTEM_TABS_STORAGE_KEY,
  type SystemTabId,
} from '../utils/systemTabs';

import { DEFAULT_SERVER_TWO_FACTOR_CONFIG } from '../utils/twoFactor';

export interface StreamMessageItem {
  id: string;
  timestamp: string;
  direction: 'in' | 'out';
  payload: any;
}

export type SidebarTab = 'collections' | 'workflows';
export type WorkbenchTabKind = 'endpoint' | 'workflow' | 'system';
export type { SystemTabId } from '../utils/systemTabs';
export type AppSettingsTab =
  | 'profile'
  | 'security'
  | 'appearance'
  | 'general'
  | 'shortcuts'
  | 'update'
  | 'mcp'
  | 'diagnostics';

interface AppState {
  token: string | null;
  user: UserSummary | null;
  serverTwoFactor: ServerTwoFactorConfig;
  workspaces: WorkspaceSummary[];
  activeWorkspaceId: string | null;
  activeWorkspaceRole: 'admin' | 'developer' | null;
  workspaceTabs: WorkspaceTabMap;

  sidebarTab: SidebarTab;
  sidebarCollapsed: boolean;
  /** User's sidebar collapsed state from before a system tab auto-hid it (null when not on one). */
  sidebarCollapsedBeforeSystem: boolean | null;
  setSidebarTab: (tab: SidebarTab) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  selectRailTab: (tab: SidebarTab) => void;

  activeEnvironmentId: string | null;

  openEndpoints: Endpoint[];
  activeEndpointId: string | null;
  activeEndpoint: Endpoint | null;
  endpointDrafts: Record<string, Record<string, any>>;
  endpointResponses: Record<string, TabResponseData>;

  openWorkflows: Workflow[];
  activeWorkflowId: string | null;
  activeWorkflow: Workflow | null;
  activeWorkbenchTabKind: WorkbenchTabKind | null;
  workflowDrafts: Record<string, WorkflowDefinition>;
  openWorkflow: (workflow: Workflow) => void;
  updateOpenWorkflow: (workflow: Workflow) => void;
  closeWorkflow: (
    workflowId: string,
    options?: { skipRunningConfirmation?: boolean }
  ) => void;
  setWorkflowDraft: (workflowId: string, draft: WorkflowDefinition) => void;
  clearWorkflowDraft: (workflowId: string) => void;
  isWorkflowDirty: (workflowId: string) => boolean;
  openEndpoint: (endpoint: Endpoint) => void;
  /** Opens a new client-only "Untitled request" HTTP tab not attached to any collection. */
  openUntitledEndpoint: () => Endpoint;
  /** Swaps a tab (e.g. a just-saved untitled request) for a persisted endpoint in place. */
  replaceEndpoint: (oldId: string, endpoint: Endpoint) => void;
  /** Reorders an open endpoint tab; the order is stored per workspace. */
  moveEndpoint: (endpointId: string, toIndex: number) => void;
  closeEndpoint: (
    endpointId: string,
    options?: { skipFixConfirmation?: boolean }
  ) => void;
  closeOtherEndpoints: (endpointId: string) => void;
  closeAllEndpoints: () => void;
  setEndpointDraft: (endpointId: string, draft: Record<string, any>) => void;
  clearEndpointDraft: (endpointId: string) => void;
  isEndpointDirty: (endpointId: string) => boolean;

  lastHttpResponse: HttpExecutionResponse | null;
  lastGrpcResponse: GrpcExecutionResponse | null;
  httpResponses: Record<string, HttpExecutionResponse>;
  grpcResponses: Record<string, GrpcExecutionResponse>;
  executedRequests: Record<string, ExecutedRequestMeta>;
  /** The request that produced each endpoint's last response (a newer send may be running). */
  respondedRequests: Record<string, ExecutedRequestMeta>;
  executingEndpoints: Record<string, { startTime: number }>;
  setEndpointExecuting: (endpointId: string, executing: boolean) => void;
  setExecutedRequest: (endpointId: string, meta: ExecutedRequestMeta) => void;
  getExecutedRequest: (endpointId: string) => ExecutedRequestMeta | null;

  // Presence & Online Users
  onlineUsers: PresenceUser[];
  setOnlineUsers: (users: PresenceUser[]) => void;
  addOnlineUser: (user: PresenceUser) => void;
  removeOnlineUser: (userId: string) => void;

  // Streaming state
  isStreaming: boolean;
  activeStreamId: string | null;
  streamingEndpointId: string | null;
  streamMessages: StreamMessageItem[];
  backendUnavailable: boolean;
  setBackendUnavailable: (unavailable: boolean) => void;
  setIsStreaming: (
    isStreaming: boolean,
    streamId?: string | null,
    endpointId?: string | null
  ) => void;
  addStreamMessage: (msg: any, direction?: 'in' | 'out') => void;
  clearStreamMessages: () => void;
  stopStreaming: () => Promise<void>;

  // System tabs (Environments, Settings, Workspaces) — singleton workbench tabs
  openSystemTabs: SystemTabId[];
  activeSystemTabId: SystemTabId | null;
  /** Kind that was active before a system tab took focus; used to step back out. */
  previousWorkbenchTabKind: 'endpoint' | 'workflow' | null;
  /** Environment the Environments tab should select next time it renders. */
  environmentsFocusId: string | null;
  /** One-shot request for the Workspaces tab to open its Create or Join row. */
  workspacesIntent: 'create' | 'join' | null;
  openSystemTab: (
    id: SystemTabId,
    opts?: {
      section?: AppSettingsTab;
      environmentId?: string | null;
      workspacesIntent?: 'create' | 'join';
    }
  ) => void;
  closeSystemTab: (id: SystemTabId) => void;
  /** Focuses the tab that was active before the current system tab (keeps it open). */
  leaveSystemTab: () => void;
  /** Opens the tab when it is not the active one, otherwise steps back out of it. */
  toggleSystemTab: (id: SystemTabId, opts?: { section?: AppSettingsTab }) => void;
  clearEnvironmentsFocus: () => void;
  clearWorkspacesIntent: () => void;

  // Modals
  appSettingsTab: AppSettingsTab;
  setAppSettingsTab: (tab: AppSettingsTab) => void;
  authModalOpen: boolean;
  authModalTab: 'login' | 'register' | 'forgot' | 'reset';
  membersModalOpen: boolean;
  membersModalTab: 'general' | 'members';
  workspaceDropdownOpen: boolean;
  endpointSearchOpen: boolean;
  commandPaletteOpen: boolean;
  shortcutsHelpOpen: boolean;
  themeModalOpen: boolean;
  activeThemeId: string;
  setThemeModalOpen: (open: boolean) => void;
  importModalOpen: boolean;
  setImportModalOpen: (open: boolean) => void;
  /** What the export dialog is open for. */
  exportTarget: ExportTarget | null;
  setExportTarget: (target: ExportTarget | null) => void;
  setTheme: (themeId: string) => void;
  editVariableModal: {
    isOpen: boolean;
    key: string;
    value?: string;
    /** The signed-in user's local value; null/undefined = unset. */
    localValue?: string | null;
    isSensitive?: boolean;
    variableId?: string;
    environmentId?: string;
    environmentName?: string;
  } | null;
  reflectionSettingsModal: {
    isOpen: boolean;
    folderId: string;
    collectionId: string;
  } | null;
  swaggerSettingsModal: {
    isOpen: boolean;
    folderId: string;
    collectionId: string;
  } | null;
  folderSettingsModal: {
    isOpen: boolean;
    folderId: string;
    collectionId: string;
    initialTab?: 'general' | 'auth' | 'scripts';
  } | null;
  collectionSettingsModal: {
    isOpen: boolean;
    collectionId: string;
    initialTab?: 'general' | 'auth' | 'headers' | 'scripts';
  } | null;
  revealedFolderId: string | null;

  setAuth: (token: string, user: UserSummary, workspace?: WorkspaceSummary) => void;
  setServerTwoFactor: (config: ServerTwoFactorConfig) => void;
  setUserTotpEnabled: (enabled: boolean) => void;
  logout: () => void;
  setWorkspaces: (workspaces: WorkspaceSummary[]) => void;
  setActiveWorkspaceId: (id: string | null) => void;
  removeWorkspaceTabState: (workspaceId: string) => void;
  setActiveEnvironmentId: (id: string | null) => void;
  setActiveEndpoint: (endpoint: Endpoint | null) => void;
  syncOpenEndpoints: (updatedEndpoints: Endpoint[]) => void;
  setLastHttpResponse: (res: HttpExecutionResponse | null, endpointId?: string, sentRequest?: ExecutedRequestMeta | null) => void;
  setLastGrpcResponse: (res: GrpcExecutionResponse | null, endpointId?: string, sentRequest?: ExecutedRequestMeta | null) => void;
  getHttpResponse: (endpointId: string) => HttpExecutionResponse | null;
  getGrpcResponse: (endpointId: string) => GrpcExecutionResponse | null;

  openAuthModal: (tab?: 'login' | 'register' | 'forgot' | 'reset') => void;
  closeAuthModal: () => void;
  setMembersModalOpen: (open: boolean, tab?: 'general' | 'members') => void;
  setMembersModalTab: (tab: 'general' | 'members') => void;
  setWorkspaceDropdownOpen: (open: boolean) => void;
  setEndpointSearchOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutsHelpOpen: (open: boolean) => void;
  openEditVariableModal: (params: {
    key: string;
    value?: string;
    localValue?: string | null;
    isSensitive?: boolean;
    variableId?: string;
    environmentId?: string;
    environmentName?: string;
  }) => void;
  closeEditVariableModal: () => void;
  openReflectionSettingsModal: (folderId: string, collectionId: string) => void;
  closeReflectionSettingsModal: () => void;
  openSwaggerSettingsModal: (folderId: string, collectionId: string) => void;
  closeSwaggerSettingsModal: () => void;
  openFolderSettingsModal: (folderId: string, collectionId: string, initialTab?: 'general' | 'auth' | 'scripts') => void;
  closeFolderSettingsModal: () => void;
  openCollectionSettingsModal: (collectionId: string, initialTab?: 'general' | 'auth' | 'headers' | 'scripts') => void;
  closeCollectionSettingsModal: () => void;
  revealFolder: (folderId: string) => void;
  clearRevealedFolder: () => void;
}

const initialTheme =
  typeof window !== 'undefined'
    ? localStorage.getItem('api-lab-theme') || DEFAULT_THEME_ID
    : DEFAULT_THEME_ID;

if (typeof window !== 'undefined') {
  applyTheme(getThemeById(initialTheme));
}

const initialWorkspaceId = getStoredActiveWorkspaceId();
const initialTabState = initialWorkspaceId ? getStoredWorkspaceTabs(initialWorkspaceId) : null;
const initialSystemTabs =
  typeof window !== 'undefined'
    ? parseStoredSystemTabs(localStorage.getItem(SYSTEM_TABS_STORAGE_KEY))
    : parseStoredSystemTabs(null);

function persistSystemTabs(state: {
  openSystemTabs: SystemTabId[];
  activeSystemTabId: SystemTabId | null;
  activeWorkbenchTabKind: WorkbenchTabKind | null;
}): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(
      SYSTEM_TABS_STORAGE_KEY,
      serializeSystemTabs({
        openSystemTabs: state.openSystemTabs,
        activeSystemTabId: state.activeSystemTabId,
        systemActive: state.activeWorkbenchTabKind === 'system',
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

/** Keeps a focused system tab focused when endpoint/workspace state changes underneath it. */
function keepSystemKind(
  state: { activeWorkbenchTabKind: WorkbenchTabKind | null; activeSystemTabId: SystemTabId | null },
  otherwise: WorkbenchTabKind | null
): WorkbenchTabKind | null {
  return state.activeWorkbenchTabKind === 'system' && state.activeSystemTabId ? 'system' : otherwise;
}

const initialSidebarTab: SidebarTab =
  typeof window !== 'undefined' && localStorage.getItem('api_lab_sidebar_tab') === 'workflows'
    ? 'workflows'
    : 'collections';
const initialSidebarCollapsed: boolean =
  typeof window !== 'undefined'
    ? parseStoredSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY))
    : false;

function confirmRunningWorkflowStop(workflowIds: string[], action: string): boolean {
  if (typeof window === 'undefined') return true;
  const runs = useWorkflowRunStore.getState().runs;
  const activeCount = workflowIds.filter((id) => Boolean(runs[id]?.isRunning)).length;
  if (activeCount === 0) return true;
  return window.confirm(
    `${activeCount} active workflow${activeCount === 1 ? '' : 's'} will stop if you ${action}. Continue?`
  );
}

function confirmFixDisconnects(endpointIds: string[], action: string): boolean {
  if (typeof window === 'undefined') return true;
  const sessions = useFixSessionStore.getState().sessions;
  const activeCount = endpointIds.filter((endpointId) =>
    isFixSessionActive(sessions[endpointId]?.status)
  ).length;
  if (activeCount === 0) return true;
  return window.confirm(
    `${activeCount} active FIX session${activeCount === 1 ? '' : 's'} will disconnect if you ${action}. Continue?`
  );
}


export const useAppStore = create<AppState>((set, get) => ({
  token: getAuthToken(),
  user: null,
  serverTwoFactor: DEFAULT_SERVER_TWO_FACTOR_CONFIG,
  activeThemeId: initialTheme,
  onlineUsers: [],
  setOnlineUsers: (users) => set({ onlineUsers: users }),
  addOnlineUser: (user) =>
    set((state) => ({
      onlineUsers: [...state.onlineUsers.filter((u) => u.user_id !== user.user_id), user],
    })),
  removeOnlineUser: (userId) =>
    set((state) => ({
      onlineUsers: state.onlineUsers.filter((u) => u.user_id !== userId),
    })),
  appSettingsTab:
    typeof window !== 'undefined' &&
    ['profile', 'security', 'appearance', 'general', 'shortcuts', 'update', 'mcp', 'diagnostics'].includes(
      localStorage.getItem('api_lab_settings_section') || ''
    )
      ? (localStorage.getItem('api_lab_settings_section') as AppSettingsTab)
      : 'profile',
  setAppSettingsTab: (tab) => {
    if (typeof window !== 'undefined') localStorage.setItem('api_lab_settings_section', tab);
    set({ appSettingsTab: tab });
  },

  openSystemTabs: initialSystemTabs.openSystemTabs,
  activeSystemTabId: initialSystemTabs.activeSystemTabId,
  previousWorkbenchTabKind: null,
  environmentsFocusId: null,
  workspacesIntent: null,
  openSystemTab: (id, opts) => {
    if (opts?.section) get().setAppSettingsTab(opts.section);
    set((state) => {
      const next = openSystemTabInState(
        { openSystemTabs: state.openSystemTabs, activeSystemTabId: state.activeSystemTabId },
        id
      );
      const update = {
        ...next,
        activeWorkbenchTabKind: 'system' as const,
        previousWorkbenchTabKind:
          state.activeWorkbenchTabKind === 'system'
            ? state.previousWorkbenchTabKind
            : state.activeWorkbenchTabKind,
        environmentsFocusId:
          opts?.environmentId !== undefined ? opts.environmentId : state.environmentsFocusId,
        workspacesIntent: opts?.workspacesIntent ?? state.workspacesIntent,
      };
      persistSystemTabs(update);
      return update;
    });
  },
  closeSystemTab: (id) => {
    set((state) => {
      const next = closeSystemTabInState(
        { openSystemTabs: state.openSystemTabs, activeSystemTabId: state.activeSystemTabId },
        id
      );
      let kind = state.activeWorkbenchTabKind;
      if (kind === 'system' && state.activeSystemTabId === id) {
        kind = next.activeSystemTabId
          ? 'system'
          : resolveNonSystemFallbackKind({
              activeEndpointId: state.activeEndpointId,
              openEndpointIds: state.openEndpoints.map((e) => e.id),
              activeWorkflowId: state.activeWorkflowId,
              openWorkflowIds: state.openWorkflows.map((w) => w.id),
              preferredKind: state.previousWorkbenchTabKind,
            });
      }
      const update = { ...next, activeWorkbenchTabKind: kind };
      persistSystemTabs(update);
      return update;
    });
  },
  leaveSystemTab: () => {
    set((state) => {
      if (state.activeWorkbenchTabKind !== 'system') return state;
      const kind = resolveNonSystemFallbackKind({
        activeEndpointId: state.activeEndpointId,
        openEndpointIds: state.openEndpoints.map((e) => e.id),
        activeWorkflowId: state.activeWorkflowId,
        openWorkflowIds: state.openWorkflows.map((w) => w.id),
        preferredKind: state.previousWorkbenchTabKind,
      });
      // Nothing to step back to: stay on the system tab rather than show an empty view.
      if (!kind) return state;
      const update = { activeWorkbenchTabKind: kind };
      persistSystemTabs({ ...state, ...update });
      return update;
    });
  },
  toggleSystemTab: (id, opts) => {
    const state = get();
    if (state.activeWorkbenchTabKind === 'system' && state.activeSystemTabId === id) {
      if (opts?.section && state.appSettingsTab !== opts.section) {
        state.setAppSettingsTab(opts.section);
        return;
      }
      state.leaveSystemTab();
    } else {
      state.openSystemTab(id, opts);
    }
  },
  clearEnvironmentsFocus: () => set({ environmentsFocusId: null }),
  clearWorkspacesIntent: () => set({ workspacesIntent: null }),
  themeModalOpen: false,
  setThemeModalOpen: (open: boolean) => set({ themeModalOpen: open }),
  importModalOpen: false,
  setImportModalOpen: (open: boolean) => set({ importModalOpen: open }),
  exportTarget: null,
  setExportTarget: (target: ExportTarget | null) => set({ exportTarget: target }),
  setTheme: (themeId: string) => {
    applyTheme(getThemeById(themeId));
    if (typeof window !== 'undefined') {
      localStorage.setItem('api-lab-theme', themeId);
    }
    set((state) => ({
      activeThemeId: themeId,
      user: state.user ? { ...state.user, theme: themeId } : null,
    }));
    const token = get().token;
    if (token) {
      apiRequest('/auth/theme', {
        method: 'PATCH',
        body: JSON.stringify({ theme: themeId }),
      }).catch((err) => {
        console.error('Failed to sync theme with backend:', err);
      });
    }
  },
  workspaces: [],
  activeWorkspaceId: initialWorkspaceId,
  activeWorkspaceRole: null,
  workspaceTabs: initialWorkspaceId && initialTabState ? { [initialWorkspaceId]: initialTabState } : {},

  sidebarTab: initialSidebarTab,
  // System tabs hide the sidebar; the user's own state is restored when leaving them.
  sidebarCollapsed: initialSystemTabs.systemActive ? true : initialSidebarCollapsed,
  sidebarCollapsedBeforeSystem: initialSystemTabs.systemActive ? initialSidebarCollapsed : null,
  setSidebarTab: (tab) => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('api_lab_sidebar_tab', tab);
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '0');
    }
    set({ sidebarTab: tab, sidebarCollapsed: false });
  },
  setSidebarCollapsed: (collapsed) => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    }
    set({ sidebarCollapsed: collapsed });
  },
  toggleSidebarCollapsed: () => {
    get().setSidebarCollapsed(resolveSidebarToggle(get().sidebarCollapsed));
  },
  selectRailTab: (clickedTab) => {
    const { sidebarTab, sidebarCollapsed } = get();
    const next = resolveRailTabSelection(sidebarTab, sidebarCollapsed, clickedTab);
    if (typeof window !== 'undefined') {
      localStorage.setItem('api_lab_sidebar_tab', next.tab);
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next.collapsed ? '1' : '0');
    }
    set({ sidebarTab: next.tab, sidebarCollapsed: next.collapsed });
  },

  activeEnvironmentId: typeof window !== 'undefined' ? localStorage.getItem('api_lab_active_environment_id') : null,

  openEndpoints: initialTabState?.openEndpoints || [],
  activeEndpointId: initialTabState?.activeEndpointId || null,
  activeEndpoint: initialTabState?.activeEndpoint || null,
  endpointDrafts: initialTabState?.endpointDrafts || {},
  endpointResponses: {},

  openWorkflows: [],
  activeWorkflowId: null,
  activeWorkflow: null,
  activeWorkbenchTabKind: initialSystemTabs.systemActive
    ? 'system'
    : initialTabState?.activeEndpointId
    ? 'endpoint'
    : null,
  workflowDrafts: {},

  lastHttpResponse: null,
  lastGrpcResponse: null,
  httpResponses: {},
  grpcResponses: {},
  executedRequests: {},
  respondedRequests: {},
  setExecutedRequest: (endpointId, meta) =>
    set((state) => ({
      executedRequests: {
        ...state.executedRequests,
        [endpointId]: meta,
      },
    })),
  getExecutedRequest: (endpointId) => get().executedRequests[endpointId] || null,
  executingEndpoints: {},
  setEndpointExecuting: (endpointId, executing) =>
    set((state) => {
      const next = { ...state.executingEndpoints };
      if (executing) {
        next[endpointId] = { startTime: Date.now() };
      } else {
        delete next[endpointId];
      }
      return { executingEndpoints: next };
    }),

  isStreaming: false,
  activeStreamId: null,
  streamingEndpointId: null,
  streamMessages: [],
  backendUnavailable: false,
  setBackendUnavailable: (unavailable) => set({ backendUnavailable: unavailable }),
  setIsStreaming: (isStreaming, streamId = null, endpointId = null) =>
    set({
      isStreaming,
      activeStreamId: streamId,
      streamingEndpointId: isStreaming ? endpointId : null,
    }),
  addStreamMessage: (msg, direction = 'in') =>
    set((state) => {
      const targetEpId = state.streamingEndpointId || state.activeEndpointId;
      const newMsg: StreamMessageItem = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        direction,
        payload: msg,
      };
      const nextResponses = { ...(state.endpointResponses || {}) };
      if (targetEpId) {
        const epResp = nextResponses[targetEpId] || {};
        nextResponses[targetEpId] = {
          ...epResp,
          streamMessages: [newMsg, ...(epResp.streamMessages || [])],
        };
      }
      return {
        endpointResponses: nextResponses,
        streamMessages:
          !targetEpId || targetEpId === state.activeEndpointId
            ? [newMsg, ...state.streamMessages]
            : state.streamMessages,
      };
    }),
  clearStreamMessages: () =>
    set((state) => {
      const activeId = state.activeEndpointId;
      const nextResponses = { ...(state.endpointResponses || {}) };
      if (activeId && nextResponses[activeId]) {
        nextResponses[activeId] = {
          ...nextResponses[activeId],
          streamMessages: [],
        };
      }
      return {
        endpointResponses: nextResponses,
        streamMessages: [],
      };
    }),
  stopStreaming: async () => {
    const { activeStreamId } = get();
    if (activeStreamId) {
      await cancelNativeGrpcStream(activeStreamId);
    }
    set({
      isStreaming: false,
      activeStreamId: null,
      streamingEndpointId: null,
    });
  },

  authModalOpen: !getAuthToken(),
  authModalTab: 'login',
  membersModalOpen: false,
  membersModalTab: 'general',

  setAuth: (token, user, workspace) => {
    setAuthToken(token);
    if (user.theme) {
      applyTheme(getThemeById(user.theme));
      if (typeof window !== 'undefined') {
        localStorage.setItem('api-lab-theme', user.theme);
      }
    }
    set((state) => {
      let activeWs = workspace?.id || state.activeWorkspaceId;
      let role = workspace?.role || state.activeWorkspaceRole;
      return {
        token,
        user,
        activeThemeId: user.theme || state.activeThemeId,
        activeWorkspaceId: activeWs,
        activeWorkspaceRole: role,
        authModalOpen: false,
      };
    });
  },

  setServerTwoFactor: (config) => set({ serverTwoFactor: config }),

  setUserTotpEnabled: (enabled) =>
    set((state) => ({
      user: state.user ? { ...state.user, totp_enabled: enabled } : state.user,
    })),

  logout: () => {
    void disconnectAllFixSessions();
    useFixSessionStore.getState().resetSessions();
    useWorkflowRunStore.getState().stopAllRuns();
    setAuthToken(null);
    removeStoredActiveWorkspaceId();
    set({
      token: null,
      user: null,
      workspaces: [],
      activeWorkspaceId: null,
      activeWorkspaceRole: null,
      workspaceTabs: {},
      activeEndpointId: null,
      activeEndpoint: null,
      openWorkflows: [],
      activeWorkflowId: null,
      activeWorkflow: null,
      activeWorkbenchTabKind: null,
      openSystemTabs: [],
      activeSystemTabId: null,
      previousWorkbenchTabKind: null,
      workflowDrafts: {},
      endpointResponses: {},
      lastHttpResponse: null,
      lastGrpcResponse: null,
      // Responses belong to the account that sent them.
      httpResponses: {},
      grpcResponses: {},
      executedRequests: {},
      respondedRequests: {},
      isStreaming: false,
      activeStreamId: null,
      streamMessages: [],
      authModalOpen: true,
      authModalTab: 'login',
    });
  },

  setWorkspaces: (workspaces) => {
    const state = get();
    const storedWsId = getStoredActiveWorkspaceId();
    const current = state.activeWorkspaceId;
    let nextActive = current;
    let role = state.activeWorkspaceRole;

    if (!nextActive || !workspaces.some((w) => w.id === nextActive)) {
      if (storedWsId && workspaces.some((w) => w.id === storedWsId)) {
        nextActive = storedWsId;
        const activeObj = workspaces.find((w) => w.id === nextActive);
        if (activeObj) role = activeObj.role;
      } else if (workspaces.length > 0) {
        nextActive = workspaces[0].id;
        role = workspaces[0].role;
      } else {
        nextActive = null;
        role = null;
      }
    } else {
      const activeObj = workspaces.find((w) => w.id === nextActive);
      if (activeObj) role = activeObj.role;
    }

    setStoredActiveWorkspaceId(nextActive);

    if (nextActive === current) {
      set({ workspaces, activeWorkspaceRole: role });
      return;
    }

    const { workspaceTabs, activeTabState } = switchWorkspaceTabs(
      state.workspaceTabs,
      current,
      {
        openEndpoints: state.openEndpoints,
        activeEndpointId: state.activeEndpointId,
        activeEndpoint: state.activeEndpoint,
        endpointDrafts: state.endpointDrafts,
        endpointResponses: state.endpointResponses,
      },
      nextActive
    );

    if (nextActive) {
      setStoredWorkspaceTabs(nextActive, activeTabState);
    }

    const activeEpId = activeTabState.activeEndpointId;
    const targetResp = activeEpId ? activeTabState.endpointResponses?.[activeEpId] : null;

    if (activeEpId) {
      localStorage.setItem('api_lab_active_endpoint_id', activeEpId);
    } else {
      localStorage.removeItem('api_lab_active_endpoint_id');
    }

    const storedEnv = nextActive ? getStoredWorkspaceEnvironment(nextActive) : null;
    const initialEnvId = storedEnv === NO_ENVIRONMENT_VALUE ? null : (storedEnv || null);

    set({
      workspaces,
      activeWorkspaceId: nextActive,
      activeWorkspaceRole: role,
      activeEnvironmentId: initialEnvId,
      workspaceTabs,
      openEndpoints: activeTabState.openEndpoints,
      activeEndpointId: activeTabState.activeEndpointId,
      activeEndpoint: activeTabState.activeEndpoint,
      openWorkflows: [],
      activeWorkflowId: null,
      activeWorkflow: null,
      activeWorkbenchTabKind: keepSystemKind(state, activeTabState.activeEndpointId ? 'endpoint' : null),
      workflowDrafts: {},
      endpointDrafts: activeTabState.endpointDrafts || {},
      endpointResponses: activeTabState.endpointResponses || {},
      lastHttpResponse: targetResp?.http ?? null,
      lastGrpcResponse: targetResp?.grpc ?? null,
      streamMessages: targetResp?.streamMessages ?? [],
      isStreaming: false,
      activeStreamId: null,
    });
  },

  setActiveWorkspaceId: (id) => {
    const state = get();
    if (state.activeWorkspaceId === id) return;

    setStoredActiveWorkspaceId(id);

    const ws = state.workspaces.find((w) => w.id === id);
    const { workspaceTabs, activeTabState } = switchWorkspaceTabs(
      state.workspaceTabs,
      state.activeWorkspaceId,
      {
        openEndpoints: state.openEndpoints,
        activeEndpointId: state.activeEndpointId,
        activeEndpoint: state.activeEndpoint,
        endpointDrafts: state.endpointDrafts,
        endpointResponses: state.endpointResponses,
      },
      id
    );

    if (id) {
      setStoredWorkspaceTabs(id, activeTabState);
    }

    const activeEpId = activeTabState.activeEndpointId;
    const targetResp = activeEpId ? activeTabState.endpointResponses?.[activeEpId] : null;

    if (activeEpId) {
      localStorage.setItem('api_lab_active_endpoint_id', activeEpId);
    } else {
      localStorage.removeItem('api_lab_active_endpoint_id');
    }

    const storedEnv = id ? getStoredWorkspaceEnvironment(id) : null;
    const nextEnvId = storedEnv === NO_ENVIRONMENT_VALUE ? null : (storedEnv || null);

    useWorkflowRunStore.getState().stopAllRuns();
    set({
      activeWorkspaceId: id,
      activeWorkspaceRole: ws ? ws.role : null,
      activeEnvironmentId: nextEnvId,
      workspaceTabs,
      openEndpoints: activeTabState.openEndpoints,
      activeEndpointId: activeTabState.activeEndpointId,
      activeEndpoint: activeTabState.activeEndpoint,
      openWorkflows: [],
      activeWorkflowId: null,
      activeWorkflow: null,
      activeWorkbenchTabKind: keepSystemKind(state, activeTabState.activeEndpointId ? 'endpoint' : null),
      workflowDrafts: {},
      endpointDrafts: activeTabState.endpointDrafts || {},
      endpointResponses: activeTabState.endpointResponses || {},
      lastHttpResponse: targetResp?.http ?? null,
      lastGrpcResponse: targetResp?.grpc ?? null,
      streamMessages: targetResp?.streamMessages ?? [],
      isStreaming: false,
      activeStreamId: null,
    });
  },

  removeWorkspaceTabState: (workspaceId) => {
    const removedTabs = get().workspaceTabs[workspaceId] ?? getStoredWorkspaceTabs(workspaceId);
    forgetEndpointTabs(removedTabs?.openEndpoints.map((endpoint) => endpoint.id) ?? []);
    removeStoredWorkspaceEnvironment(workspaceId);
    removeStoredWorkspaceTabs(workspaceId);
    if (getStoredActiveWorkspaceId() === workspaceId) {
      removeStoredActiveWorkspaceId();
    }
    set((state) => ({
      workspaceTabs: removeWorkspaceTabs(state.workspaceTabs, workspaceId),
    }));
  },

  setActiveEnvironmentId: (id) => {
    const wsId = get().activeWorkspaceId;
    if (wsId) {
      setStoredWorkspaceEnvironment(wsId, id);
    }
    if (typeof window !== 'undefined') {
      if (id) {
        localStorage.setItem('api_lab_active_environment_id', id);
      } else {
        localStorage.removeItem('api_lab_active_environment_id');
      }
    }
    set({ activeEnvironmentId: id });
  },

  openUntitledEndpoint: () => {
    const endpoint = createUntitledEndpoint(get().openEndpoints);
    get().openEndpoint(endpoint);
    return endpoint;
  },

  replaceEndpoint: (oldId, endpoint) => {
    renameEndpointTabs(oldId, endpoint.id);
    set((state) => {
      const tabState = replaceEndpointInTabs(
        {
          openEndpoints: state.openEndpoints,
          activeEndpointId: state.activeEndpointId,
          activeEndpoint: state.activeEndpoint,
          endpointDrafts: state.endpointDrafts,
          endpointResponses: state.endpointResponses,
        },
        oldId,
        endpoint
      );
      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }
      if (tabState.activeEndpointId === endpoint.id) {
        localStorage.setItem('api_lab_active_endpoint_id', endpoint.id);
      }
      const moved = (map: Record<string, any>) => {
        if (!(oldId in map)) return map;
        const next = { ...map, [endpoint.id]: map[oldId] };
        delete next[oldId];
        return next;
      };
      return {
        ...tabState,
        httpResponses: moved(state.httpResponses),
        executedRequests: moved(state.executedRequests),
        respondedRequests: moved(state.respondedRequests),
      };
    });
  },

  moveEndpoint: (endpointId, toIndex) => {
    set((state) => {
      const current = {
        openEndpoints: state.openEndpoints,
        activeEndpointId: state.activeEndpointId,
        activeEndpoint: state.activeEndpoint,
        endpointDrafts: state.endpointDrafts,
      };
      const tabState = moveEndpointInTabs(current, endpointId, toIndex);
      if (tabState === current) return state;
      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }
      return { openEndpoints: tabState.openEndpoints };
    });
  },

  openEndpoint: (endpoint) => {
    localStorage.setItem('api_lab_active_endpoint_id', endpoint.id);
    try {
      if (!isUntitledEndpoint(endpoint)) {
        const recency = loadPaletteRecency();
        const updated = recordPaletteAction(recency, { id: endpoint.id, type: 'endpoint' });
        savePaletteRecency(updated);
      }
    } catch {
      // ignore
    }
    set((state) => {
      const tabState = openEndpointInTabs(
        {
          openEndpoints: state.openEndpoints,
          activeEndpointId: state.activeEndpointId,
          activeEndpoint: state.activeEndpoint,
          endpointDrafts: state.endpointDrafts,
          endpointResponses: state.endpointResponses,
        },
        endpoint
      );

      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }

      const targetResp = state.endpointResponses?.[endpoint.id];
      return {
        ...tabState,
        activeWorkbenchTabKind: 'endpoint',
        lastHttpResponse: targetResp?.http ?? null,
        lastGrpcResponse: targetResp?.grpc ?? null,
        streamMessages: targetResp?.streamMessages ?? [],
      };
    });
  },

  openWorkflow: (workflow) => {
    set((state) => {
      const exists = state.openWorkflows.some((w) => w.id === workflow.id);
      const nextOpen = exists
        ? state.openWorkflows.map((w) => (w.id === workflow.id ? workflow : w))
        : [...state.openWorkflows, workflow];
      return {
        openWorkflows: nextOpen,
        activeWorkflowId: workflow.id,
        activeWorkflow: workflow,
        activeWorkbenchTabKind: 'workflow',
      };
    });
  },

  updateOpenWorkflow: (workflow) => {
    set((state) => {
      const exists = state.openWorkflows.some((w) => w.id === workflow.id);
      if (!exists) return state;
      return {
        openWorkflows: state.openWorkflows.map((w) => (w.id === workflow.id ? workflow : w)),
        activeWorkflow: state.activeWorkflowId === workflow.id ? workflow : state.activeWorkflow,
      };
    });
  },

  closeWorkflow: (workflowId, options) => {
    if (
      !options?.skipRunningConfirmation &&
      !confirmRunningWorkflowStop([workflowId], 'close this workflow tab')
    ) {
      return;
    }
    useWorkflowRunStore.getState().stopRun(workflowId);
    set((state) => {
      const idx = state.openWorkflows.findIndex((w) => w.id === workflowId);
      if (idx === -1) return state;

      const nextOpen = state.openWorkflows.filter((w) => w.id !== workflowId);
      const nextDrafts = { ...state.workflowDrafts };
      delete nextDrafts[workflowId];

      if (state.activeWorkbenchTabKind !== 'workflow' || state.activeWorkflowId !== workflowId) {
        return {
          openWorkflows: nextOpen,
          workflowDrafts: nextDrafts,
        };
      }

      if (nextOpen.length > 0) {
        const nextIdx = Math.max(0, idx - 1);
        const nextWf = nextOpen[nextIdx];
        return {
          openWorkflows: nextOpen,
          activeWorkflowId: nextWf.id,
          activeWorkflow: nextWf,
          activeWorkbenchTabKind: 'workflow',
          workflowDrafts: nextDrafts,
        };
      }

      if (state.openEndpoints.length > 0) {
        const fallbackEp =
          state.activeEndpoint || state.openEndpoints[state.openEndpoints.length - 1];
        return {
          openWorkflows: [],
          activeWorkflowId: null,
          activeWorkflow: null,
          activeEndpointId: fallbackEp.id,
          activeEndpoint: fallbackEp,
          activeWorkbenchTabKind: 'endpoint',
          workflowDrafts: nextDrafts,
        };
      }

      return {
        openWorkflows: [],
        activeWorkflowId: null,
        activeWorkflow: null,
        activeWorkbenchTabKind: null,
        workflowDrafts: nextDrafts,
      };
    });
  },

  setWorkflowDraft: (workflowId, draft) => {
    set((state) => {
      const existing = state.workflowDrafts[workflowId];
      if (existing === draft) {
        return state;
      }
      if (
        existing &&
        normalizeWorkflowDefinitionForDirtyCheck(existing) ===
          normalizeWorkflowDefinitionForDirtyCheck(draft)
      ) {
        return state;
      }
      return {
        workflowDrafts: {
          ...state.workflowDrafts,
          [workflowId]: draft,
        },
      };
    });
  },

  clearWorkflowDraft: (workflowId) => {
    set((state) => {
      if (!Object.prototype.hasOwnProperty.call(state.workflowDrafts, workflowId)) {
        return state;
      }
      const next = { ...state.workflowDrafts };
      delete next[workflowId];
      return { workflowDrafts: next };
    });
  },

  isWorkflowDirty: (workflowId) => {
    const state = get();
    const wf =
      state.openWorkflows.find((w) => w.id === workflowId) ||
      (state.activeWorkflowId === workflowId ? state.activeWorkflow : null);
    if (!wf) return false;
    return checkWorkflowDirty(wf.definition, state.workflowDrafts[workflowId]);
  },

  closeEndpoint: (endpointId, options) => {
    if (
      !options?.skipFixConfirmation &&
      !confirmFixDisconnects([endpointId], 'close this tab')
    ) {
      return;
    }
    void disconnectFixSession(endpointId);
    forgetEndpointTabs([endpointId]);
    set((state) => {
      const tabState = closeEndpointInTabs(
        {
          openEndpoints: state.openEndpoints,
          activeEndpointId: state.activeEndpointId,
          activeEndpoint: state.activeEndpoint,
          endpointDrafts: state.endpointDrafts,
          endpointResponses: state.endpointResponses,
        },
        endpointId
      );

      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }

      if (tabState.activeEndpointId) {
        localStorage.setItem('api_lab_active_endpoint_id', tabState.activeEndpointId);
      } else {
        localStorage.removeItem('api_lab_active_endpoint_id');
      }

      const nextActiveId = tabState.activeEndpointId;
      const targetResp = nextActiveId ? tabState.endpointResponses?.[nextActiveId] : null;
      const fallbackToWorkflow =
        !nextActiveId && state.openWorkflows.length > 0;
      const fallbackWf = fallbackToWorkflow
        ? state.activeWorkflow || state.openWorkflows[state.openWorkflows.length - 1]
        : state.activeWorkflow;
      return {
        ...tabState,
        activeWorkflowId: fallbackToWorkflow ? fallbackWf?.id ?? null : state.activeWorkflowId,
        activeWorkflow: fallbackToWorkflow ? fallbackWf : state.activeWorkflow,
        activeWorkbenchTabKind: keepSystemKind(
          state,
          nextActiveId ? 'endpoint' : fallbackToWorkflow ? 'workflow' : null
        ),
        lastHttpResponse: targetResp?.http ?? null,
        lastGrpcResponse: targetResp?.grpc ?? null,
        streamMessages: targetResp?.streamMessages ?? [],
      };
    });
  },

  closeOtherEndpoints: (endpointId) => {
    const current = get();
    const closingIds = current.openEndpoints
      .filter((endpoint) => endpoint.id !== endpointId)
      .map((endpoint) => endpoint.id);
    if (!confirmFixDisconnects(closingIds, 'close the other tabs')) {
      return;
    }
    localStorage.setItem('api_lab_active_endpoint_id', endpointId);
    forgetEndpointTabs(closingIds);
    for (const id of closingIds) {
      void disconnectFixSession(id);
    }
    set((state) => {
      const tabState = closeOtherEndpointsInTabs(
        {
          openEndpoints: state.openEndpoints,
          activeEndpointId: state.activeEndpointId,
          activeEndpoint: state.activeEndpoint,
          endpointDrafts: state.endpointDrafts,
          endpointResponses: state.endpointResponses,
        },
        endpointId
      );

      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }

      const targetResp = tabState.endpointResponses?.[endpointId];
      return {
        ...tabState,
        lastHttpResponse: targetResp?.http ?? null,
        lastGrpcResponse: targetResp?.grpc ?? null,
        streamMessages: targetResp?.streamMessages ?? [],
      };
    });
  },

  closeAllEndpoints: () => {
    const closingIds = get().openEndpoints.map((endpoint) => endpoint.id);
    const closingWfIds = get().openWorkflows.map((wf) => wf.id);
    if (!confirmFixDisconnects(closingIds, 'close all tabs')) {
      return;
    }
    if (!confirmRunningWorkflowStop(closingWfIds, 'close all tabs')) {
      return;
    }
    localStorage.removeItem('api_lab_active_endpoint_id');
    forgetEndpointTabs(closingIds);
    for (const id of closingIds) {
      void disconnectFixSession(id);
    }
    for (const wfId of closingWfIds) {
      useWorkflowRunStore.getState().stopRun(wfId);
    }
    const tabState = closeAllEndpointsInTabs();
    const wsId = get().activeWorkspaceId;
    if (wsId) {
      setStoredWorkspaceTabs(wsId, tabState);
    }
    persistSystemTabs({ openSystemTabs: [], activeSystemTabId: null, activeWorkbenchTabKind: null });
    set({
      ...tabState,
      openWorkflows: [],
      activeWorkflowId: null,
      activeWorkflow: null,
      activeWorkbenchTabKind: null,
      openSystemTabs: [],
      activeSystemTabId: null,
      previousWorkbenchTabKind: null,
      workflowDrafts: {},
      lastHttpResponse: null,
      lastGrpcResponse: null,
      streamMessages: [],
    });
  },

  setEndpointDraft: (endpointId, draft) => {
    set((state) => {
      const tabState = setEndpointDraftInState(
        {
          openEndpoints: state.openEndpoints,
          activeEndpointId: state.activeEndpointId,
          activeEndpoint: state.activeEndpoint,
          endpointDrafts: state.endpointDrafts,
        },
        endpointId,
        draft
      );
      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }
      return tabState;
    });
  },

  clearEndpointDraft: (endpointId) => {
    set((state) => {
      const tabState = clearEndpointDraftInState(
        {
          openEndpoints: state.openEndpoints,
          activeEndpointId: state.activeEndpointId,
          activeEndpoint: state.activeEndpoint,
          endpointDrafts: state.endpointDrafts,
        },
        endpointId
      );
      if (state.activeWorkspaceId) {
        setStoredWorkspaceTabs(state.activeWorkspaceId, tabState);
      }
      return tabState;
    });
  },

  isEndpointDirty: (endpointId) => {
    const state = get();
    return isEndpointDirtyInState(
      {
        openEndpoints: state.openEndpoints,
        activeEndpointId: state.activeEndpointId,
        activeEndpoint: state.activeEndpoint,
        endpointDrafts: state.endpointDrafts,
      },
      endpointId
    );
  },

  setActiveEndpoint: (endpoint) => {
    if (!endpoint) {
      localStorage.removeItem('api_lab_active_endpoint_id');
      const wsId = get().activeWorkspaceId;
      if (wsId) {
        const state = get();
        setStoredWorkspaceTabs(wsId, {
          openEndpoints: state.openEndpoints,
          activeEndpointId: null,
          activeEndpoint: null,
          endpointDrafts: state.endpointDrafts,
        });
      }
      set({
        activeEndpoint: null,
        activeEndpointId: null,
        lastHttpResponse: null,
        lastGrpcResponse: null,
        streamMessages: [],
      });
      return;
    }
    const state = get();
    if (state.activeEndpointId === endpoint.id) {
      // Update endpoint metadata/config in place
      set((s) => {
        const tabState = updateEndpointInTabs(
          {
            openEndpoints: s.openEndpoints,
            activeEndpointId: s.activeEndpointId,
            activeEndpoint: s.activeEndpoint,
            endpointDrafts: s.endpointDrafts,
            endpointResponses: s.endpointResponses,
          },
          endpoint
        );
        if (s.activeWorkspaceId) {
          setStoredWorkspaceTabs(s.activeWorkspaceId, tabState);
        }
        return tabState;
      });
      return;
    }
    state.openEndpoint(endpoint);
  },

  syncOpenEndpoints: (updatedEndpoints) => {
    if (!updatedEndpoints || updatedEndpoints.length === 0) return;
    set((s) => {
      const tabState = syncOpenEndpointsInTabs(
        {
          openEndpoints: s.openEndpoints,
          activeEndpointId: s.activeEndpointId,
          activeEndpoint: s.activeEndpoint,
          endpointDrafts: s.endpointDrafts,
          endpointResponses: s.endpointResponses,
        },
        updatedEndpoints
      );
      if (s.activeWorkspaceId) {
        setStoredWorkspaceTabs(s.activeWorkspaceId, tabState);
      }
      return tabState;
    });
  },

  setLastHttpResponse: (res, endpointId = get().activeEndpointId || '', sentRequest) => set((state) => ({
    lastHttpResponse: res,
    httpResponses: endpointId ? { ...state.httpResponses, ...(res ? { [endpointId]: res } : {}) } : state.httpResponses,
    respondedRequests: pairResponse(state.respondedRequests, state.executedRequests, endpointId, res, sentRequest),
  })),
  setLastGrpcResponse: (res, endpointId = get().activeEndpointId || '', sentRequest) => set((state) => ({
    lastGrpcResponse: res,
    grpcResponses: endpointId ? { ...state.grpcResponses, ...(res ? { [endpointId]: res } : {}) } : state.grpcResponses,
    respondedRequests: pairResponse(state.respondedRequests, state.executedRequests, endpointId, res, sentRequest),
  })),
  getHttpResponse: (endpointId) => get().httpResponses[endpointId] || null,
  getGrpcResponse: (endpointId) => get().grpcResponses[endpointId] || null,

  openAuthModal: (tab = 'login') => set({ authModalOpen: true, authModalTab: tab }),
  closeAuthModal: () => set({ authModalOpen: false }),
  setMembersModalOpen: (open, tab) =>
    set((state) => ({
      membersModalOpen: open,
      membersModalTab: tab !== undefined ? tab : (open ? state.membersModalTab : 'general'),
    })),
  setMembersModalTab: (tab) => set({ membersModalTab: tab }),
  workspaceDropdownOpen: false,
  setWorkspaceDropdownOpen: (open) => set({ workspaceDropdownOpen: open }),
  endpointSearchOpen: false,
  setEndpointSearchOpen: (open) => set({ endpointSearchOpen: open }),
  commandPaletteOpen: false,
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  shortcutsHelpOpen: false,
  setShortcutsHelpOpen: (open) => set({ shortcutsHelpOpen: open }),
  editVariableModal: null,
  openEditVariableModal: (params) =>
    set({
      editVariableModal: {
        isOpen: true,
        ...params,
      },
    }),
  closeEditVariableModal: () => set({ editVariableModal: null }),
  reflectionSettingsModal: null,
  openReflectionSettingsModal: (folderId, collectionId) =>
    set({
      reflectionSettingsModal: {
        isOpen: true,
        folderId,
        collectionId,
      },
    }),
  closeReflectionSettingsModal: () => set({ reflectionSettingsModal: null }),
  swaggerSettingsModal: null,
  openSwaggerSettingsModal: (folderId: string, collectionId: string) =>
    set({
      swaggerSettingsModal: {
        isOpen: true,
        folderId,
        collectionId,
      },
    }),
  closeSwaggerSettingsModal: () => set({ swaggerSettingsModal: null }),
  folderSettingsModal: null,
  openFolderSettingsModal: (folderId: string, collectionId: string, initialTab?: 'general' | 'auth' | 'scripts') =>
    set({
      folderSettingsModal: {
        isOpen: true,
        folderId,
        collectionId,
        initialTab,
      },
    }),
  closeFolderSettingsModal: () => set({ folderSettingsModal: null }),
  collectionSettingsModal: null,
  openCollectionSettingsModal: (collectionId: string, initialTab?: 'general' | 'auth' | 'headers' | 'scripts') =>
    set({
      collectionSettingsModal: {
        isOpen: true,
        collectionId,
        initialTab,
      },
    }),
  closeCollectionSettingsModal: () => set({ collectionSettingsModal: null }),
  revealedFolderId: null,
  revealFolder: (folderId: string) => set({ revealedFolderId: folderId }),
  clearRevealedFolder: () => set({ revealedFolderId: null }),
}));

// Persist open system tabs (and whether one is focused) whenever they change,
// including when focus moves to an endpoint/workflow tab.
useAppStore.subscribe((state, prev) => {
  if (
    state.openSystemTabs !== prev.openSystemTabs ||
    state.activeSystemTabId !== prev.activeSystemTabId ||
    (state.activeWorkbenchTabKind === 'system') !== (prev.activeWorkbenchTabKind === 'system')
  ) {
    persistSystemTabs(state);
  }
});

// Hide the sidebar while a system tab is focused and restore the user's own
// collapsed/expanded state when focus goes back to an endpoint or workflow.
useAppStore.subscribe((state, prev) => {
  const transition = resolveSystemTabSidebar(
    prev.activeWorkbenchTabKind === 'system',
    state.activeWorkbenchTabKind === 'system',
    state.sidebarCollapsed,
    state.sidebarCollapsedBeforeSystem
  );
  if (!transition) return;
  if (transition.persist) {
    useAppStore.setState({ sidebarCollapsedBeforeSystem: transition.saved });
    useAppStore.getState().setSidebarCollapsed(transition.collapsed);
  } else {
    // Not persisted: the stored preference stays the user's choice across restarts.
    useAppStore.setState({
      sidebarCollapsed: transition.collapsed,
      sidebarCollapsedBeforeSystem: transition.saved,
    });
  }
});
