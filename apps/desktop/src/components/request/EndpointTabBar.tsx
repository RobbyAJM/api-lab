import React, { useState, useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import type { Endpoint, Environment, Workflow, WorkflowSummary } from '@api-lab/api-types';
import { X, Radio, ArrowDownUp, ArrowLeftRight, AlertTriangle, Plus, Layers, Settings, LayoutGrid, type LucideIcon } from 'lucide-react';
import { closeAllContextMenus, CONTEXT_MENU_CLOSE_EVENT } from '../../utils/contextMenu';
import { getHttpMethodColor } from '../../utils/httpMethodUtils';
import { isTabConflicted } from '../../utils/conflictDetector';
import { extractUrlPathname } from '../../utils/swaggerParser';
import { EnvironmentDropdown } from '../environments/EnvironmentDropdown';
import { FloatingPortal } from '../common/FloatingPortal';
import { useFixSessionStore } from '../../store/useFixSessionStore';
import { useWorkflowRunStore } from '../../store/useWorkflowRunStore';
import { disconnectFixSession } from '../../utils/fixSessionManager';
import { isFixSessionActive } from '../../utils/fixSession';
import { isUntitledEndpoint } from '../../utils/untitledRequest';
import { SYSTEM_TAB_LABELS, type SystemTabId } from '../../utils/systemTabs';
import { ENDPOINT_TAB_ATTR, useEndpointTabDrag } from '../../hooks/useEndpointTabDrag';

const SYSTEM_TAB_ICONS: Record<SystemTabId, LucideIcon> = {
  environments: Layers,
  settings: Settings,
  workspaces: LayoutGrid,
};

export const EndpointTabBar: React.FC = () => {
  const queryClient = useQueryClient();
  const {
    openEndpoints,
    activeEndpointId,
    openEndpoint,
    moveEndpoint,
    closeEndpoint,
    closeOtherEndpoints,
    closeAllEndpoints,
    isEndpointDirty,
    openWorkflows,
    activeWorkflowId,
    activeWorkbenchTabKind,
    openWorkflow,
    closeWorkflow,
    isWorkflowDirty,
    activeWorkspaceId,
    openUntitledEndpoint,
    openSystemTabs,
    activeSystemTabId,
    openSystemTab,
    closeSystemTab,
  } = useAppStore();

  const tabStripRef = useRef<HTMLDivElement>(null);
  const { drag, startDrag } = useEndpointTabDrag(tabStripRef, moveEndpoint);

  const [contextMenu, setContextMenu] = useState<{
    tabKind: 'endpoint' | 'workflow' | 'system';
    tabId: string;
    x: number;
    y: number;
  } | null>(null);

  const [confirmEndpoint, setConfirmEndpoint] = useState<Endpoint | null>(null);
  const [confirmFixEndpoint, setConfirmFixEndpoint] = useState<Endpoint | null>(null);
  const [confirmWorkflow, setConfirmWorkflow] = useState<{
    workflow: Workflow;
    isRunning: boolean;
  } | null>(null);
  const fixSessions = useFixSessionStore((state) => state.sessions);
  const workflowRuns = useWorkflowRunStore((state) => state.runs);
  const stopWorkflowRun = useWorkflowRunStore((state) => state.stopRun);

  // Fetch environments for active workspace
  const { data: environments = [], isLoading: isEnvironmentsLoading } = useQuery<Environment[]>({
    queryKey: ['environments', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest(`/workspaces/${activeWorkspaceId}/environments`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId,
  });

  useEffect(() => {
    const handleWindowClick = () => setContextMenu(null);
    window.addEventListener('click', handleWindowClick);
    window.addEventListener('contextmenu', handleWindowClick);
    window.addEventListener(CONTEXT_MENU_CLOSE_EVENT, handleWindowClick);
    return () => {
      window.removeEventListener('click', handleWindowClick);
      window.removeEventListener('contextmenu', handleWindowClick);
      window.removeEventListener(CONTEXT_MENU_CLOSE_EVENT, handleWindowClick);
    };
  }, []);

  function handleAttemptClose(ep: Endpoint) {
    if (
      ep.protocol === 'fix' &&
      isFixSessionActive(fixSessions[ep.id]?.status)
    ) {
      setConfirmFixEndpoint(ep);
    } else if (isEndpointDirty(ep.id)) {
      setConfirmEndpoint(ep);
    } else {
      closeEndpoint(ep.id);
    }
  }

  function handleAttemptCloseWorkflow(wf: Workflow) {
    const running = Boolean(workflowRuns[wf.id]?.isRunning);
    if (running || isWorkflowDirty(wf.id)) {
      setConfirmWorkflow({ workflow: wf, isRunning: running });
    } else {
      closeWorkflow(wf.id, { skipRunningConfirmation: true });
    }
  }

  function renderEnvironmentDropdown() {
    return (
      <div className="flex items-center ml-auto pl-2 flex-shrink-0">
        <EnvironmentDropdown environments={environments} isLoading={isEnvironmentsLoading} align="right" />
      </div>
    );
  }

  if (openEndpoints.length === 0 && openWorkflows.length === 0 && openSystemTabs.length === 0) {
    return (
      <div className="flex items-center justify-between h-9 px-3 bg-zinc-950 border-b border-zinc-800/80 select-none flex-shrink-0">
        <button
          type="button"
          onClick={() => openUntitledEndpoint()}
          className="flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300 py-1 px-2 rounded hover:bg-zinc-900 transition"
          title="New untitled request"
        >
          <Plus size={13} />
          <span>New Request</span>
        </button>
        {renderEnvironmentDropdown()}
      </div>
    );
  }

  function renderMethodBadge(ep: Endpoint) {
    if (ep.protocol === 'fix') {
      return (
        <span
          title="FIX session"
          className="text-[9px] font-mono font-bold tracking-tight text-blue-300 select-none"
        >
          FIX
        </span>
      );
    }

    if (ep.protocol === 'http') {
      const method = ep.config?.method || 'GET';
      const colorCls = getHttpMethodColor(method);

      return (
        <span
          className={`text-[9px] font-mono font-bold tracking-tight select-none ${colorCls}`}
        >
          {method}
        </span>
      );
    }

    const streamType = ep.config?.stream_type || 'unary';
    if (streamType === 'bidi_stream') {
      return (
        <span
          title="gRPC Bidirectional Stream"
          className="text-amber-400 flex items-center select-none"
        >
          <ArrowLeftRight size={11} />
        </span>
      );
    }
    if (streamType === 'omni_stream') {
      return (
        <span
          title="gRPC Omnidirectional Stream"
          className="text-amber-400 flex items-center select-none"
        >
          <ArrowDownUp size={11} />
        </span>
      );
    }

    return (
      <span
        title="gRPC Unary Call"
        className="text-zinc-400 flex items-center select-none"
      >
        <Radio size={11} />
      </span>
    );
  }

  return (
    <>
      <div className="flex items-center justify-between h-9 bg-zinc-950 border-b border-zinc-800/80 select-none flex-shrink-0">
        {/* Left: Open Tabs (Endpoints + Workflows) + Add Tab Button */}
        <div
          ref={tabStripRef}
          className="flex items-center overflow-x-auto scrollbar-none flex-1 min-w-0 h-full"
        >
          {openEndpoints.map((ep, index) => {
            const isActive =
              activeWorkbenchTabKind !== 'workflow' &&
              activeWorkbenchTabKind !== 'system' &&
              ep.id === activeEndpointId;
            const isLast = index === openEndpoints.length - 1;
            const dirty = isEndpointDirty(ep.id);
            const cachedEndpoints = queryClient.getQueryData<Endpoint[]>(['endpoints', ep.collection_id]);
            const serverEp = cachedEndpoints?.find((item) => item.id === ep.id);
            const isConflict = isTabConflicted(ep, cachedEndpoints);

            // Clean endpoint name for tab display, avoiding full summary strings
            const tabSummary = ep.config?.summary || ep.config?.specification?.summary;
            let tabDisplayName = ep.name;
            if (
              (tabSummary && tabDisplayName === tabSummary) ||
              (ep.config?.specification && tabDisplayName.includes(' ') && ep.config?.url)
            ) {
              if (ep.config?.url) {
                tabDisplayName = extractUrlPathname(ep.config.url) || ep.name;
              }
            }

            return (
              <div
                key={ep.id}
                {...{ [ENDPOINT_TAB_ATTR]: ep.id }}
                onPointerDown={(e) => startDrag(e, ep.id)}
                onClick={() => openEndpoint(ep)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    handleAttemptClose(ep);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAllContextMenus();
                  setContextMenu({
                    tabKind: 'endpoint',
                    tabId: ep.id,
                    x: Math.min(e.clientX, window.innerWidth - 180),
                    y: e.clientY,
                  });
                }}
                className={`group relative flex items-center gap-2 px-3 h-full text-xs cursor-pointer transition-colors border-r ${
                  isActive
                    ? 'bg-zinc-900 border-zinc-800 text-zinc-100 font-medium border-t border-t-primary'
                    : 'bg-zinc-950 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60 border-zinc-850'
                } ${drag?.id === ep.id ? 'opacity-50' : ''}`}
                title={`${tabDisplayName} (${ep.protocol.toUpperCase()})`}
              >
                {/* Drop position while a tab is being dragged */}
                {(drag?.gap === index || (isLast && drag?.gap === openEndpoints.length)) && (
                  <span
                    className={`absolute inset-y-0 w-0.5 bg-primary pointer-events-none ${
                      drag.gap === index ? 'left-0' : 'right-0'
                    }`}
                  />
                )}
                {renderMethodBadge(ep)}
                <span className="truncate max-w-[120px] text-xs font-medium">{tabDisplayName}</span>

                {/* Conflict Warning Indicator */}
                {isConflict && (
                  <span
                    title={`Conflict: Remote changes detected on server (Server v${serverEp?.version} vs Tab v${ep.version})`}
                    className="flex items-center flex-shrink-0"
                  >
                    <AlertTriangle size={11} className="text-amber-400 animate-pulse" />
                  </span>
                )}

                {/* Unsaved Changes Indicator Dot */}
                {dirty && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0"
                    title="Unsaved changes"
                  />
                )}

                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleAttemptClose(ep);
                  }}
                  className="p-0.5 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-200 transition opacity-0 group-hover:opacity-100 ml-0.5"
                  title="Close tab (Middle click)"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}

          {openWorkflows.map((wf) => {
            const isActive =
              activeWorkbenchTabKind === 'workflow' && wf.id === activeWorkflowId;
            const dirty = isWorkflowDirty(wf.id);
            const isRunning = Boolean(workflowRuns[wf.id]?.isRunning);
            const cachedList = queryClient.getQueryData<WorkflowSummary[]>([
              'workflows',
              activeWorkspaceId,
            ]);
            const serverSummary = cachedList?.find((item) => item.id === wf.id);
            const isConflict =
              Boolean(serverSummary) && serverSummary!.version > wf.version;

            return (
              <div
                key={`wf:${wf.id}`}
                onClick={() => openWorkflow(wf)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    handleAttemptCloseWorkflow(wf);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAllContextMenus();
                  setContextMenu({
                    tabKind: 'workflow',
                    tabId: wf.id,
                    x: Math.min(e.clientX, window.innerWidth - 180),
                    y: e.clientY,
                  });
                }}
                className={`group flex items-center gap-2 px-3 h-full text-xs cursor-pointer transition-colors border-r ${
                  isActive
                    ? 'bg-zinc-900 border-zinc-800 text-zinc-100 font-medium border-t border-t-primary'
                    : 'bg-zinc-950 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60 border-zinc-850'
                }`}
                title={`${wf.name} (WORKFLOW)`}
              >
                <span className="flex items-center gap-1 select-none">
                  {isRunning && (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  )}
                  <span className="text-[9px] font-mono font-bold tracking-tight text-primary">
                    WF
                  </span>
                </span>
                <span className="truncate max-w-[130px] text-xs font-medium">{wf.name}</span>

                {isConflict && (
                  <span
                    title={`Conflict: Server has v${serverSummary?.version} vs Tab v${wf.version}`}
                    className="flex items-center flex-shrink-0"
                  >
                    <AlertTriangle size={11} className="text-amber-400 animate-pulse" />
                  </span>
                )}

                {dirty && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0"
                    title="Unsaved workflow changes"
                  />
                )}

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleAttemptCloseWorkflow(wf);
                  }}
                  className="p-0.5 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-200 transition opacity-0 group-hover:opacity-100 ml-0.5"
                  title="Close workflow tab (Middle click)"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}

          {openSystemTabs.map((sysId) => {
            const isActive = activeWorkbenchTabKind === 'system' && sysId === activeSystemTabId;
            const Icon = SYSTEM_TAB_ICONS[sysId];
            const label = SYSTEM_TAB_LABELS[sysId];
            return (
              <div
                key={`sys:${sysId}`}
                onClick={() => openSystemTab(sysId)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeSystemTab(sysId);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAllContextMenus();
                  setContextMenu({
                    tabKind: 'system',
                    tabId: sysId,
                    x: Math.min(e.clientX, window.innerWidth - 180),
                    y: e.clientY,
                  });
                }}
                className={`group flex items-center gap-2 px-3 h-full text-xs cursor-pointer transition-colors border-r ${
                  isActive
                    ? 'bg-zinc-900 border-zinc-800 text-zinc-100 font-medium border-t border-t-primary'
                    : 'bg-zinc-950 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60 border-zinc-850'
                }`}
                title={label}
              >
                <Icon size={12} className={isActive ? 'text-primary' : 'text-zinc-500'} />
                <span className="truncate max-w-[130px] text-xs font-medium">{label}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeSystemTab(sysId);
                  }}
                  className="p-0.5 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-200 transition opacity-0 group-hover:opacity-100 ml-0.5"
                  title="Close tab (Middle click)"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => openUntitledEndpoint()}
            className="p-1.5 mx-1 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 rounded transition flex-shrink-0"
            title="New untitled request"
          >
            <Plus size={13} />
          </button>
        </div>

        {/* Right: Environment Selector Dropdown (Image 1) */}
        {renderEnvironmentDropdown()}
      </div>

      {/* Right-click Context Menu */}
      <FloatingPortal
        isOpen={Boolean(contextMenu)}
        getAnchorRect={() =>
          contextMenu
            ? {
                left: contextMenu.x,
                right: contextMenu.x,
                top: contextMenu.y,
                bottom: contextMenu.y,
                width: 0,
                height: 0,
              }
            : null
        }
        anchorKey={contextMenu ? `${contextMenu.tabId}:${contextMenu.x},${contextMenu.y}` : undefined}
        onClose={() => setContextMenu(null)}
        width={176}
        offset={0}
        role="menu"
        restoreFocusOnEscape={false}
        className="bg-zinc-900 border border-zinc-800 rounded shadow-xl py-1 text-xs select-none font-sans"
      >
        {contextMenu && (
          <>
            <button
              onClick={() => {
                const { tabId: tid, tabKind } = contextMenu;
                setContextMenu(null);
                if (tabKind === 'system') {
                  closeSystemTab(tid as SystemTabId);
                } else if (tabKind === 'workflow') {
                  const wf = openWorkflows.find((item) => item.id === tid);
                  if (wf) handleAttemptCloseWorkflow(wf);
                } else {
                  const endpoint = openEndpoints.find((item) => item.id === tid);
                  if (endpoint) handleAttemptClose(endpoint);
                }
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center justify-between"
            >
              <span>Close Tab</span>
              <kbd className="text-[10px] text-zinc-500 font-mono">Ctrl+W</kbd>
            </button>
            {contextMenu.tabKind === 'endpoint' && (
              <button
                onClick={() => {
                  const tid = contextMenu.tabId;
                  setContextMenu(null);
                  closeOtherEndpoints(tid);
                }}
                className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center justify-between"
              >
                <span>Close All Other Tabs</span>
                <kbd className="text-[10px] text-zinc-500 font-mono">Ctrl+Alt+T</kbd>
              </button>
            )}
            <div className="h-px bg-zinc-800 my-1" />
            <button
              onClick={() => {
                setContextMenu(null);
                closeAllEndpoints();
              }}
              className="w-full px-3 py-1.5 text-left text-red-400 hover:bg-red-950/40 flex items-center justify-between"
            >
              <span>Close All Tabs</span>
              <kbd className="text-[10px] text-red-500/70 font-mono">Ctrl+Shift+W</kbd>
            </button>
          </>
        )}
      </FloatingPortal>

      {/* Active FIX Session Close Confirmation */}
      {confirmFixEndpoint && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans overlay-backdrop-enter"
          onClick={() => setConfirmFixEndpoint(null)}
        >
          <div
            className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl p-5 space-y-4 overlay-modal-enter"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded bg-red-950/60 border border-red-800/60 text-red-400 flex-shrink-0">
                <AlertTriangle size={18} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-zinc-100">Active FIX Session</h3>
                <p className="text-xs text-zinc-400 leading-relaxed">
                  FIX session{' '}
                  <span className="text-zinc-200 font-medium">
                    &quot;{confirmFixEndpoint.name}&quot;
                  </span>{' '}
                  is connected. Closing this tab sends Logout and disconnects it
                  {isEndpointDirty(confirmFixEndpoint.id)
                    ? ', discarding unsaved configuration changes.'
                    : '.'}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800/80">
              <button
                onClick={() => setConfirmFixEndpoint(null)}
                className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition"
              >
                Keep Open
              </button>
              <button
                onClick={() => {
                  const id = confirmFixEndpoint.id;
                  setConfirmFixEndpoint(null);
                  void disconnectFixSession(id).finally(() =>
                    closeEndpoint(id, { skipFixConfirmation: true })
                  );
                }}
                className="px-3 py-1.5 rounded text-xs bg-red-600 hover:bg-red-500 text-white font-medium transition"
              >
                Logout &amp; Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Active / Unsaved Workflow Close Confirmation */}
      {confirmWorkflow && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans overlay-backdrop-enter"
          onClick={() => setConfirmWorkflow(null)}
        >
          <div
            className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl p-5 space-y-4 overlay-modal-enter"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div
                className={`p-2 rounded border flex-shrink-0 ${
                  confirmWorkflow.isRunning
                    ? 'bg-red-950/60 border-red-800/60 text-red-400'
                    : 'bg-amber-950/60 border-amber-800/60 text-amber-400'
                }`}
              >
                <AlertTriangle size={18} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-zinc-100">
                  {confirmWorkflow.isRunning ? 'Active Workflow Running' : 'Unsaved Workflow Changes'}
                </h3>
                <p className="text-xs text-zinc-400 leading-relaxed">
                  Workflow{' '}
                  <span className="text-zinc-200 font-medium">
                    &quot;{confirmWorkflow.workflow.name}&quot;
                  </span>{' '}
                  {confirmWorkflow.isRunning
                    ? 'is actively running or listening. Closing this tab will stop execution and disconnect active streams/FIX sessions.'
                    : 'has unsaved changes. Closing this tab will discard them.'}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800/80">
              <button
                type="button"
                onClick={() => setConfirmWorkflow(null)}
                className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = confirmWorkflow.workflow.id;
                  setConfirmWorkflow(null);
                  stopWorkflowRun(id);
                  closeWorkflow(id, { skipRunningConfirmation: true });
                }}
                className="px-3 py-1.5 rounded text-xs bg-red-600 hover:bg-red-500 text-white font-medium transition"
              >
                {confirmWorkflow.isRunning ? 'Stop & Close' : 'Discard & Close'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Unsaved Changes Confirmation Dialog */}
      {confirmEndpoint && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans overlay-backdrop-enter"
          onClick={() => setConfirmEndpoint(null)}
        >
          <div
            className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl p-5 space-y-4 overlay-modal-enter"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded bg-amber-950/60 border border-amber-800/60 text-amber-400 flex-shrink-0">
                <AlertTriangle size={18} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-zinc-100">Unsaved Changes</h3>
                <p className="text-xs text-zinc-400 leading-relaxed">
                  {isUntitledEndpoint(confirmEndpoint) ? (
                    <>
                      Request <span className="text-zinc-200 font-medium">"{confirmEndpoint.name}"</span> was never saved to a collection. Closing this tab will discard it.
                    </>
                  ) : (
                    <>
                      Endpoint <span className="text-zinc-200 font-medium">"{confirmEndpoint.name}"</span> has unsaved changes. Closing this tab will discard them.
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800/80">
              <button
                onClick={() => setConfirmEndpoint(null)}
                className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  const id = confirmEndpoint.id;
                  setConfirmEndpoint(null);
                  closeEndpoint(id);
                }}
                className="px-3 py-1.5 rounded text-xs bg-red-600 hover:bg-red-500 text-white font-medium transition"
              >
                Discard & Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
