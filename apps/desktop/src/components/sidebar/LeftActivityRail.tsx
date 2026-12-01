import React from 'react';
import { Folder, Share2, Layers, Keyboard, Settings } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../store/useAppStore';
import { useWorkflowRunStore } from '../../store/useWorkflowRunStore';

export const LeftActivityRail: React.FC = () => {
  const {
    sidebarTab,
    sidebarCollapsed,
    selectRailTab,
    envModalOpen,
    setEnvModalOpen,
    shortcutsHelpOpen,
    setShortcutsHelpOpen,
    appSettingsOpen,
    setAppSettingsOpen,
    setAppSettingsTab,
  } = useAppStore(
    useShallow((s) => ({
      sidebarTab: s.sidebarTab,
      sidebarCollapsed: s.sidebarCollapsed,
      selectRailTab: s.selectRailTab,
      envModalOpen: s.envModalOpen,
      setEnvModalOpen: s.setEnvModalOpen,
      shortcutsHelpOpen: s.shortcutsHelpOpen,
      setShortcutsHelpOpen: s.setShortcutsHelpOpen,
      appSettingsOpen: s.appSettingsOpen,
      setAppSettingsOpen: s.setAppSettingsOpen,
      setAppSettingsTab: s.setAppSettingsTab,
    }))
  );

  const hasRunningWorkflow = useWorkflowRunStore((s) =>
    Object.values(s.runs).some((r) => r.isRunning)
  );

  const isCollectionsActive = sidebarTab === 'collections' && !sidebarCollapsed;
  const isWorkflowsActive = sidebarTab === 'workflows' && !sidebarCollapsed;

  return (
    <nav
      aria-label="Primary sections"
      className="w-11 flex-shrink-0 h-full bg-zinc-950 border-r border-zinc-800/80 flex flex-col items-center justify-between py-2 select-none"
    >
      {/* Top primary workspace navigation */}
      <div className="flex flex-col items-center gap-1 w-full">
        <button
          type="button"
          onClick={() => selectRailTab('collections')}
          aria-label="Collections"
          aria-pressed={isCollectionsActive}
          title={
            isCollectionsActive
              ? 'Collections (click to collapse sidebar)'
              : 'Collections'
          }
          className={`relative w-9 h-9 rounded-[5px] flex items-center justify-center transition-colors ${
            isCollectionsActive
              ? 'bg-zinc-900 text-primary'
              : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900/60'
          }`}
        >
          {isCollectionsActive && (
            <span
              aria-hidden="true"
              className="absolute -left-[5px] top-1/2 -translate-y-1/2 w-[2px] h-5 rounded-r bg-primary"
            />
          )}
          <Folder size={17} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          onClick={() => selectRailTab('workflows')}
          aria-label="Workflows"
          aria-pressed={isWorkflowsActive}
          title={
            isWorkflowsActive
              ? 'Workflows (click to collapse sidebar)'
              : 'Workflows'
          }
          className={`relative w-9 h-9 rounded-[5px] flex items-center justify-center transition-colors ${
            isWorkflowsActive
              ? 'bg-zinc-900 text-primary'
              : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900/60'
          }`}
        >
          {isWorkflowsActive && (
            <span
              aria-hidden="true"
              className="absolute -left-[5px] top-1/2 -translate-y-1/2 w-[2px] h-5 rounded-r bg-primary"
            />
          )}
          <Share2 size={17} strokeWidth={1.75} />
          {hasRunningWorkflow && (
            <span
              className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
              title="Workflow running"
            />
          )}
        </button>

        <button
          type="button"
          onClick={() => setEnvModalOpen(!envModalOpen)}
          aria-label="Environments"
          aria-pressed={envModalOpen}
          title="Environments (Ctrl+E)"
          className={`relative w-9 h-9 rounded-[5px] flex items-center justify-center transition-colors ${
            envModalOpen
              ? 'bg-zinc-900 text-primary'
              : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900/60'
          }`}
        >
          <Layers size={17} strokeWidth={1.75} />
        </button>
      </div>

      {/* Bottom utility actions */}
      <div className="flex flex-col items-center gap-1 w-full">
        <button
          type="button"
          onClick={() => setShortcutsHelpOpen(!shortcutsHelpOpen)}
          aria-label="Keyboard Shortcuts"
          aria-pressed={shortcutsHelpOpen}
          title="Keyboard Shortcuts (Ctrl+/)"
          className={`w-9 h-9 rounded-[5px] flex items-center justify-center transition-colors ${
            shortcutsHelpOpen
              ? 'bg-zinc-900 text-primary'
              : 'text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900/60'
          }`}
        >
          <Keyboard size={16} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          onClick={() => {
            setAppSettingsTab('profile');
            setAppSettingsOpen(!appSettingsOpen);
          }}
          aria-label="App Settings"
          aria-pressed={appSettingsOpen}
          title="App Settings (Ctrl+,)"
          className={`w-9 h-9 rounded-[5px] flex items-center justify-center transition-colors ${
            appSettingsOpen
              ? 'bg-zinc-900 text-primary'
              : 'text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900/60'
          }`}
        >
          <Settings size={16} strokeWidth={1.75} />
        </button>
      </div>
    </nav>
  );
};
