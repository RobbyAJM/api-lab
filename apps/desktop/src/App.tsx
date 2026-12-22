import React, { useEffect, useState, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from './store/useAppStore';
import { apiRequest } from './api/client';
import { useWorkspaceSync } from './hooks/useWorkspaceSync';
import { useAutoUpdateScheduler } from './hooks/useAutoUpdateScheduler';
import { useSidebarToggleShortcut } from './hooks/useSidebarToggleShortcut';
import { Sidebar } from './components/sidebar/Sidebar';
import { LeftActivityRail } from './components/sidebar/LeftActivityRail';
import { EndpointTabBar } from './components/request/EndpointTabBar';
import { HttpRequestEditor } from './components/request/HttpRequestEditor';
import { GrpcRequestEditor } from './components/request/GrpcRequestEditor';
import { FixSessionView } from './components/request/FixSessionView';
import { WorkflowEditorView } from './components/workflow/WorkflowEditorView';
import { ResponseViewer } from './components/response/ResponseViewer';
import { AuthModal } from './components/auth/AuthModal';
import { TwoFactorRequiredGate } from './components/auth/TwoFactorRequiredGate';
import { EditVariableModal } from './components/common/EditVariableModal';
import { ReflectionFolderSettingsModal } from './components/collections/ReflectionFolderSettingsModal';
import { SwaggerFolderSettingsModal } from './components/collections/SwaggerFolderSettingsModal';
import { FolderSettingsModal } from './components/collections/FolderSettingsModal';
import { CollectionSettingsModal } from './components/collections/CollectionSettingsModal';
import { MembersModal } from './components/members/MembersModal';
import { CommandPaletteModal } from './components/common/CommandPaletteModal';
import { EndpointSearchModal } from './components/common/EndpointSearchModal';
import { ShortcutsHelpModal } from './components/common/ShortcutsHelpModal';
import { ThemePickerModal } from './components/common/ThemePickerModal';
import { ImportModal } from './components/transfer/ImportModal';
import { ExportModal } from './components/transfer/ExportModal';
import { SystemTabView } from './components/common/SystemTabView';
import { TopBar } from './components/topbar/TopBar';
import { BackendUnavailableModal } from './components/common/BackendUnavailableModal';
import { EmptyWorkspaceView } from './components/common/EmptyWorkspaceView';
import { ContextMenuHost } from './components/common/ContextMenu';
import { matchesShortcut, getTabNumberFromEvent } from './utils/shortcuts';
import { applyZoom, calculateNextZoom, parseStoredZoom, ZOOM_STORAGE_KEY } from './utils/zoom';
import {
  buildWorkbenchTabOrder,
  findActiveWorkbenchIndex,
  getAdjacentWorkbenchTab,
  type WorkbenchTabRef,
} from './utils/systemTabs';
import { BACKEND_STATUS_EVENT } from './api/client';
import { ErrorToastStack } from './components/common/ErrorToastStack';
import { openDevtools } from './utils/diagnosticsCollector.ts';
import { isTauriRuntime } from './utils/appVersion.ts';
import { testServerConnection, getServerUrl } from './utils/serverConfig';
import { getTwoFactorRequirementReason } from './utils/twoFactor';
import type { ServerTwoFactorConfig, UserSummary, WorkspaceSummary } from '@api-lab/api-types';

interface MeApiResponse {
  user: UserSummary;
  workspaces: WorkspaceSummary[];
  two_factor_config?: ServerTwoFactorConfig;
}

export const App: React.FC = () => {
  const {
    token,
    user,
    workspaces,
    activeWorkspaceId,
    serverTwoFactor,
    setAuth,
    setWorkspaces,
    setServerTwoFactor,
    openEndpoints,
    openEndpoint,
    moveEndpoint,
    activeEndpoint,
    activeEndpointId,
    closeEndpoint,
    closeOtherEndpoints,
    closeAllEndpoints,
    openWorkflows,
    openWorkflow,
    activeWorkflow,
    activeWorkflowId,
    activeWorkbenchTabKind,
    closeWorkflow,
    openAuthModal,
    membersModalOpen,
    setMembersModalOpen,
    openSystemTabs,
    activeSystemTabId,
    openSystemTab,
    closeSystemTab,
    toggleSystemTab,
    workspaceDropdownOpen,
    setWorkspaceDropdownOpen,
    endpointSearchOpen,
    setEndpointSearchOpen,
    commandPaletteOpen,
    setCommandPaletteOpen,
    shortcutsHelpOpen,
    setShortcutsHelpOpen,
    themeModalOpen,
    setThemeModalOpen,
    backendUnavailable,
    setBackendUnavailable,
  } = useAppStore(
    useShallow((s) => ({
      token: s.token,
      user: s.user,
      workspaces: s.workspaces,
      activeWorkspaceId: s.activeWorkspaceId,
      serverTwoFactor: s.serverTwoFactor,
      setAuth: s.setAuth,
      setWorkspaces: s.setWorkspaces,
      setServerTwoFactor: s.setServerTwoFactor,
      openEndpoints: s.openEndpoints,
      openEndpoint: s.openEndpoint,
      moveEndpoint: s.moveEndpoint,
      activeEndpoint: s.activeEndpoint,
      activeEndpointId: s.activeEndpointId,
      closeEndpoint: s.closeEndpoint,
      closeOtherEndpoints: s.closeOtherEndpoints,
      closeAllEndpoints: s.closeAllEndpoints,
      openWorkflows: s.openWorkflows,
      openWorkflow: s.openWorkflow,
      activeWorkflow: s.activeWorkflow,
      activeWorkflowId: s.activeWorkflowId,
      activeWorkbenchTabKind: s.activeWorkbenchTabKind,
      closeWorkflow: s.closeWorkflow,
      openAuthModal: s.openAuthModal,
      membersModalOpen: s.membersModalOpen,
      setMembersModalOpen: s.setMembersModalOpen,
      openSystemTabs: s.openSystemTabs,
      activeSystemTabId: s.activeSystemTabId,
      openSystemTab: s.openSystemTab,
      closeSystemTab: s.closeSystemTab,
      toggleSystemTab: s.toggleSystemTab,
      workspaceDropdownOpen: s.workspaceDropdownOpen,
      setWorkspaceDropdownOpen: s.setWorkspaceDropdownOpen,
      endpointSearchOpen: s.endpointSearchOpen,
      setEndpointSearchOpen: s.setEndpointSearchOpen,
      commandPaletteOpen: s.commandPaletteOpen,
      setCommandPaletteOpen: s.setCommandPaletteOpen,
      shortcutsHelpOpen: s.shortcutsHelpOpen,
      setShortcutsHelpOpen: s.setShortcutsHelpOpen,
      themeModalOpen: s.themeModalOpen,
      setThemeModalOpen: s.setThemeModalOpen,
      backendUnavailable: s.backendUnavailable,
      setBackendUnavailable: s.setBackendUnavailable,
    }))
  );

  // Vertical resizer state between Request & Response
  const [requestHeightPercent, setRequestHeightPercent] = useState<number>(() => {
    const saved = localStorage.getItem('api_lab_request_height_pct');
    return saved ? Math.max(25, Math.min(80, Number(saved))) : 52;
  });
  const [zoomFactor, setZoomFactor] = useState<number>(() => {
    return parseStoredZoom(typeof localStorage !== 'undefined' ? localStorage.getItem(ZOOM_STORAGE_KEY) : null);
  });
  const mainContainerRef = useRef<HTMLDivElement>(null);
  const isResizingVerticalRef = useRef(false);

  const startVerticalResize = (e: React.MouseEvent) => {
    e.preventDefault();
    isResizingVerticalRef.current = true;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isResizingVerticalRef.current) return;
      const container = mainContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const pct = Math.max(25, Math.min(80, ((moveEvent.clientY - rect.top) / rect.height) * 100));
      setRequestHeightPercent(pct);
    };

    const onMouseUp = () => {
      isResizingVerticalRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      setRequestHeightPercent((curr) => {
        localStorage.setItem('api_lab_request_height_pct', String(curr));
        return curr;
      });
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  // Real-time synchronization & scheduled update check hooks
  useWorkspaceSync();
  useAutoUpdateScheduler();
  useSidebarToggleShortcut();

  // Initial backend health check on application boot
  useEffect(() => {
    testServerConnection(getServerUrl()).then((res) => {
      if (!res.ok) {
        setBackendUnavailable(true);
      }
    });
  }, [setBackendUnavailable]);

  // Synchronize backend reachability status across network requests
  useEffect(() => {
    const handleStatus = (e: Event) => {
      const custom = e as CustomEvent<{ unavailable: boolean }>;
      if (custom.detail) {
        setBackendUnavailable(custom.detail.unavailable);
      }
    };
    window.addEventListener(BACKEND_STATUS_EVENT, handleStatus);
    return () => window.removeEventListener(BACKEND_STATUS_EVENT, handleStatus);
  }, [setBackendUnavailable]);

  // Validate session on boot
  const { data: meData, error: meError } = useQuery<MeApiResponse>({
    queryKey: ['auth_me', token],
    queryFn: () => apiRequest<MeApiResponse>('/auth/me'),
    enabled: !!token,
    retry: false,
  });

  useEffect(() => {
    if (meData) {
      setAuth(token!, meData.user);
      setWorkspaces(meData.workspaces);
      if (meData.two_factor_config) {
        setServerTwoFactor(meData.two_factor_config);
      }
    }
  }, [meData, token, setAuth, setWorkspaces, setServerTwoFactor]);

  useEffect(() => {
    if (meError) {
      openAuthModal('login');
    }
  }, [meError, openAuthModal]);

  // Initial UI zoom restore
  useEffect(() => {
    void applyZoom(zoomFactor);
  }, []);

  // Listen for programmatic zoom actions from Command Palette
  useEffect(() => {
    const handleZoomEvent = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'in' || detail === 'out' || detail === 'reset') {
        setZoomFactor((curr) => {
          const next = calculateNextZoom(detail === 'reset' ? 1.0 : curr, detail);
          localStorage.setItem(ZOOM_STORAGE_KEY, String(next));
          void applyZoom(next);
          return next;
        });
      }
    };
    window.addEventListener('api-lab-zoom', handleZoomEvent);
    return () => window.removeEventListener('api-lab-zoom', handleZoomEvent);
  }, []);

  // Global Keyboard Shortcuts
  useEffect(() => {
    const tabOrder = buildWorkbenchTabOrder(
      openEndpoints.map((ep) => ep.id),
      openWorkflows.map((wf) => wf.id),
      openSystemTabs
    );
    const activateTab = (ref: WorkbenchTabRef) => {
      if (ref.kind === 'system') {
        openSystemTab(ref.id);
      } else if (ref.kind === 'workflow') {
        const wf = openWorkflows.find((w) => w.id === ref.id);
        if (wf) openWorkflow(wf);
      } else {
        const ep = openEndpoints.find((x) => x.id === ref.id);
        if (ep) openEndpoint(ep);
      }
    };

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // Zoom Controls (Ctrl/Cmd + +, Ctrl/Cmd + -, Ctrl/Cmd + 0)
      if (matchesShortcut(e, 'zoom_in')) {
        e.preventDefault();
        setZoomFactor((curr) => {
          const next = calculateNextZoom(curr, 'in');
          localStorage.setItem(ZOOM_STORAGE_KEY, String(next));
          void applyZoom(next);
          return next;
        });
        return;
      }
      if (matchesShortcut(e, 'zoom_out')) {
        e.preventDefault();
        setZoomFactor((curr) => {
          const next = calculateNextZoom(curr, 'out');
          localStorage.setItem(ZOOM_STORAGE_KEY, String(next));
          void applyZoom(next);
          return next;
        });
        return;
      }
      if (matchesShortcut(e, 'zoom_reset')) {
        e.preventDefault();
        setZoomFactor(() => {
          const next = calculateNextZoom(1.0, 'reset');
          localStorage.setItem(ZOOM_STORAGE_KEY, String(next));
          void applyZoom(next);
          return next;
        });
        return;
      }

      if (backendUnavailable) return;
      // Switch Workspace shortcut (Ctrl + Shift + S)
      if (matchesShortcut(e, 'switch_workspace')) {
        e.preventDefault();
        setEndpointSearchOpen(false);
        setCommandPaletteOpen(false);
        setWorkspaceDropdownOpen(!workspaceDropdownOpen);
        return;
      }

      // 1. Open / Toggle Endpoint Search (Ctrl + K)
      if (matchesShortcut(e, 'open_endpoint_search')) {
        e.preventDefault();
        setCommandPaletteOpen(false);
        setEndpointSearchOpen(!endpointSearchOpen);
      }
      // 2. Open / Toggle Command Palette (Ctrl + P)
      else if (matchesShortcut(e, 'open_command_palette')) {
        e.preventDefault();
        setEndpointSearchOpen(false);
        setCommandPaletteOpen(!commandPaletteOpen);
      }
      // 3. Open / Toggle Shortcuts Help (Ctrl + /) - skip if typing in input or code editor
      else if (matchesShortcut(e, 'open_shortcuts')) {
        const target = e.target as HTMLElement | null;
        const isEditing = target && (
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          target.closest('.monaco-editor')
        );
        if (!isEditing) {
          e.preventDefault();
          setShortcutsHelpOpen(!shortcutsHelpOpen);
        }
      }
      // 3. Open / Toggle Environments tab (Ctrl + E)
      else if (matchesShortcut(e, 'open_environment')) {
        e.preventDefault();
        toggleSystemTab('environments');
      }
      // Open developer tools (Ctrl + Shift + I / F12)
      else if (matchesShortcut(e, 'open_devtools')) {
        if (isTauriRuntime()) {
          e.preventDefault();
          void openDevtools();
        }
      }
      // Open / Toggle App Settings tab (Ctrl + ,)
      else if (matchesShortcut(e, 'open_settings')) {
        e.preventDefault();
        toggleSystemTab('settings');
      }
      // 4. Close Active Tab (Ctrl + W) - force close even if unsaved
      else if (matchesShortcut(e, 'close_tab')) {
        e.preventDefault();
        if (activeWorkbenchTabKind === 'system' && activeSystemTabId) {
          closeSystemTab(activeSystemTabId);
        } else if (activeWorkbenchTabKind === 'workflow' && activeWorkflowId) {
          closeWorkflow(activeWorkflowId);
        } else if (activeEndpointId) {
          closeEndpoint(activeEndpointId);
        }
      }
      // 5. Close All Other Tabs (Ctrl + Alt + T) - force close
      else if (matchesShortcut(e, 'close_other_tabs')) {
        e.preventDefault();
        if (activeEndpointId) {
          closeOtherEndpoints(activeEndpointId);
        }
      }
      // 6. Close All Tabs (Ctrl + Shift + W) - force close
      else if (matchesShortcut(e, 'close_all_tabs')) {
        e.preventDefault();
        closeAllEndpoints();
      }
      // 7. Tab Navigation: Ctrl + 1..9 (switch tab by number across endpoints, workflows, system tabs)
      else if (!e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey) && getTabNumberFromEvent(e) !== null) {
        const tabIdx = getTabNumberFromEvent(e)!;
        if (tabIdx < tabOrder.length) {
          e.preventDefault();
          activateTab(tabOrder[tabIdx]);
        }
      }
      // 8. Tab Navigation: Previous tab (Ctrl + [) / Next tab (Ctrl + ])
      // Skip tab switching if focused in code editor/textarea (editor handles indentation)
      else if (matchesShortcut(e, 'prev_tab') || matchesShortcut(e, 'next_tab')) {
        const target = e.target as HTMLElement | null;
        const isEditor =
          target?.tagName === 'TEXTAREA' ||
          target?.tagName === 'INPUT' ||
          target?.isContentEditable;

        if (!e.defaultPrevented && !isEditor) {
          e.preventDefault();
          const dir = matchesShortcut(e, 'prev_tab') ? 'prev' : 'next';
          const activeIdx = findActiveWorkbenchIndex(tabOrder, activeWorkbenchTabKind, {
            endpoint: activeEndpointId,
            workflow: activeWorkflowId,
            system: activeSystemTabId,
          });
          const target = getAdjacentWorkbenchTab(tabOrder, activeIdx, dir);
          if (target) {
            activateTab(target);
          }
        }
      }
      // Reorder the active endpoint tab: Ctrl + Shift + PageUp / PageDown
      else if (matchesShortcut(e, 'move_tab_left') || matchesShortcut(e, 'move_tab_right')) {
        const from = openEndpoints.findIndex((ep) => ep.id === activeEndpointId);
        if (activeWorkbenchTabKind === 'endpoint' && from !== -1) {
          e.preventDefault();
          moveEndpoint(openEndpoints[from].id, from + (matchesShortcut(e, 'move_tab_left') ? -1 : 1));
        }
      }
      // 9. Escape closes any active top modal
      else if (matchesShortcut(e, 'escape')) {
        if (endpointSearchOpen) {
          e.preventDefault();
          setEndpointSearchOpen(false);
        } else if (commandPaletteOpen) {
          e.preventDefault();
          setCommandPaletteOpen(false);
        } else if (shortcutsHelpOpen) {
          e.preventDefault();
          setShortcutsHelpOpen(false);
        } else if (themeModalOpen) {
          e.preventDefault();
          setThemeModalOpen(false);
        } else if (membersModalOpen) {
          e.preventDefault();
          setMembersModalOpen(false);
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [
    endpointSearchOpen,
    commandPaletteOpen,
    shortcutsHelpOpen,
    themeModalOpen,
    membersModalOpen,
    openSystemTabs,
    activeSystemTabId,
    openSystemTab,
    closeSystemTab,
    toggleSystemTab,
    openEndpoints,
    openEndpoint,
    moveEndpoint,
    activeEndpointId,
    openWorkflows,
    openWorkflow,
    activeWorkflowId,
    activeWorkbenchTabKind,
    closeWorkflow,
    setEndpointSearchOpen,
    setCommandPaletteOpen,
    setShortcutsHelpOpen,
    setThemeModalOpen,
    setMembersModalOpen,
    closeEndpoint,
    closeOtherEndpoints,
    closeAllEndpoints,
    backendUnavailable,
  ]);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const twoFactorGateReason = getTwoFactorRequirementReason(
    user,
    activeWorkspace,
    serverTwoFactor
  );
  const showTwoFactorGate =
    twoFactorGateReason !== null &&
    !(
      activeWorkbenchTabKind === 'system' &&
      (activeSystemTabId === 'settings' || activeSystemTabId === 'workspaces')
    );

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100 font-sans">
      {/* Modals */}
      <BackendUnavailableModal />
      <AuthModal />
      <EditVariableModal />
      <ReflectionFolderSettingsModal />
      <SwaggerFolderSettingsModal />
      <FolderSettingsModal />
      <CollectionSettingsModal />
      <MembersModal />
      <EndpointSearchModal />
      <CommandPaletteModal />
      <ShortcutsHelpModal />
      <ThemePickerModal />
      <ImportModal />
      <ExportModal />
      <ContextMenuHost />
      <ErrorToastStack />

      {/* Top Bar spanning full width */}
      <TopBar />

      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Far-Left Vertical Navigation Rail */}
        <LeftActivityRail />

        {/* Left Sidebar (Collections OR Workflows) */}
        <Sidebar />

        {/* Right Main Area: Tab Bar + Vertical Split (Request Top, Response Bottom) */}
        <main className="flex-1 flex flex-col min-w-0 bg-zinc-950 overflow-hidden">
          <EndpointTabBar />

          {showTwoFactorGate && twoFactorGateReason ? (
            <TwoFactorRequiredGate
              reason={twoFactorGateReason}
              workspaceName={activeWorkspace?.name}
            />
          ) : activeWorkbenchTabKind === 'system' && activeSystemTabId ? (
            <SystemTabView id={activeSystemTabId} />
          ) : activeWorkbenchTabKind === 'workflow' && activeWorkflow ? (
            <WorkflowEditorView key={activeWorkflow.id} workflow={activeWorkflow} />
          ) : activeEndpoint ? (
            activeEndpoint.protocol === 'fix' ? (
              <FixSessionView key={activeEndpoint.id} endpoint={activeEndpoint} />
            ) : (
              <div ref={mainContainerRef} className="flex-1 flex flex-col min-h-0 overflow-hidden">
                {/* Top: Request Section */}
                <section
                  style={{ height: `${requestHeightPercent}%` }}
                  className="flex flex-col min-h-[220px] overflow-hidden"
                >
                  {activeEndpoint.protocol === 'http' ? (
                    <HttpRequestEditor key={activeEndpoint.id} endpoint={activeEndpoint} />
                  ) : (
                    <GrpcRequestEditor key={activeEndpoint.id} endpoint={activeEndpoint} />
                  )}
                </section>

                {/* Vertical Resizable Split Handle */}
                <div
                  onMouseDown={startVerticalResize}
                  className="h-1.5 bg-zinc-900/90 border-y border-zinc-800/80 hover:bg-zinc-800 cursor-row-resize transition flex items-center justify-center group flex-shrink-0 select-none"
                  title="Drag to resize Request and Response panels"
                >
                  <div className="w-8 h-0.5 rounded-full bg-zinc-700 group-hover:bg-zinc-400 transition" />
                </div>

                {/* Bottom: Response Section */}
                <section className="flex-1 min-h-[160px] flex flex-col overflow-hidden bg-zinc-950">
                  <ResponseViewer key={activeEndpoint.id} endpoint={activeEndpoint} />
                </section>
              </div>
            )
          ) : (
            <EmptyWorkspaceView />
          )}
        </main>
      </div>
    </div>
  );
};
