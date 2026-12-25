import React, { useRef } from 'react';
import {
  ChevronDown,
  ArrowLeft,
  ArrowRight,
  Search,
  UserPlus,
  AlertTriangle,
  ArrowUpCircle,
  RefreshCw,
} from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../store/useAppStore';
import { useUpdateStore } from '../../store/useUpdateStore';
import { useServerMismatch } from '../../hooks/useAppVersion';
import { formatVersionLabel } from '../../utils/appVersion';
import { WorkspaceDropdown } from './WorkspaceDropdown';
import { OnlineUsersPopover } from './OnlineUsersPopover';
import { NotificationPopover } from './NotificationPopover';
import { ProfileDropdown } from './ProfileDropdown';
import { WindowControls } from '../common/WindowControls';

export const TopBar: React.FC = () => {
  const setEndpointSearchOpen = useAppStore((s) => s.setEndpointSearchOpen);
  const setMembersModalOpen = useAppStore((s) => s.setMembersModalOpen);
  const openSystemTab = useAppStore((s) => s.openSystemTab);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const { updateStatus, availableUpdate, downloadProgress } = useUpdateStore(
    useShallow((s) => ({
      updateStatus: s.status,
      availableUpdate: s.availableUpdate,
      downloadProgress: s.downloadProgress,
    }))
  );
  const serverMismatch = useServerMismatch();
  const lastToggleRef = useRef(0);

  const showUpdateButton =
    updateStatus === 'available' ||
    updateStatus === 'downloading' ||
    updateStatus === 'installing' ||
    updateStatus === 'ready';
  const isUpdating = updateStatus === 'downloading' || updateStatus === 'installing';
  const updateButtonLabel =
    updateStatus === 'ready'
      ? 'Restart'
      : updateStatus === 'installing'
      ? 'Installing...'
      : updateStatus === 'downloading'
      ? downloadProgress?.percent !== null && downloadProgress?.percent !== undefined
        ? `Updating ${downloadProgress.percent}%`
        : 'Updating...'
      : 'Update';
  const updateButtonTooltip =
    updateStatus === 'ready'
      ? 'Update installed — click to open Update settings and restart'
      : availableUpdate
      ? `Update available: ${formatVersionLabel(availableUpdate.version)} — click to review & install`
      : 'Update available — click to open Update settings';

  const toggleMaximize = () => {
    const now = Date.now();
    if (now - lastToggleRef.current < 300) return;
    lastToggleRef.current = now;
    if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__) {
      invoke('toggle_maximize_window').catch(() => {});
    }
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, select, textarea, [data-tauri-no-drag]')) {
      return;
    }

    if (typeof window === 'undefined' || !window.__TAURI_INTERNALS__) {
      return;
    }

    // Double-click toggle maximize
    if (e.detail === 2) {
      toggleMaximize();
      return;
    }

    // Drag detection on move threshold to allow clean single & double clicks
    const startX = e.clientX;
    const startY = e.clientY;
    const startScreenX = e.screenX;
    const startScreenY = e.screenY;
    let hasStartedDrag = false;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (hasStartedDrag) return;
      const dx = Math.abs(moveEvent.clientX - startX);
      const dy = Math.abs(moveEvent.clientY - startY);
      if (dx > 4 || dy > 4) {
        hasStartedDrag = true;
        cleanup();
        invoke('start_dragging_window', {
          screenX: moveEvent.screenX || startScreenX,
          screenY: moveEvent.screenY || startScreenY,
        }).catch(() => {
          getCurrentWindow().startDragging().catch(() => {});
        });
      }
    };

    const onMouseUp = () => {
      cleanup();
    };

    const cleanup = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, input, select, textarea, [data-tauri-no-drag]')) {
      return;
    }
    toggleMaximize();
  };

  return (
    <header
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      className="h-9 w-full bg-zinc-950 border-b border-zinc-800/80 flex items-center justify-between px-2 select-none flex-shrink-0 cursor-default"
    >
      {/* Left: Navigation & Workspace */}
      <div className="flex items-center gap-1 flex-shrink-0" data-tauri-no-drag>
        {/* Navigation arrows */}
        <div className="flex items-center text-zinc-500 mr-1">
          <button
            type="button"
            className="p-1 hover:text-zinc-300 hover:bg-zinc-800/50 rounded transition"
            title="Menu"
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="p-1 hover:text-zinc-300 hover:bg-zinc-800/50 rounded transition opacity-50 cursor-default"
            title="Back"
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="p-1 hover:text-zinc-300 hover:bg-zinc-800/50 rounded transition opacity-50 cursor-default"
            title="Forward"
          >
            <ArrowRight size={13} />
          </button>
        </div>

        {/* Divider */}
        <div className="h-3.5 w-px bg-zinc-800 mr-1" />

        {/* Workspace Switcher */}
        <WorkspaceDropdown />
      </div>

      {/* Flexible Drag Region between left and center */}
      <div
        className="flex-1 h-full min-w-4 cursor-default"
      />

      {/* Center: Global Search Bar */}
      <div className="w-80 min-w-0 mx-2" data-tauri-no-drag>
        <button
          type="button"
          onClick={() => setEndpointSearchOpen(true)}
          className="w-full h-6 px-2.5 bg-zinc-900 hover:bg-zinc-800/90 border border-zinc-800 hover:border-zinc-700 rounded flex items-center justify-between text-xs text-zinc-400 transition group focus:outline-none"
          title="Search endpoints, methods, services (Ctrl+K)"
        >
          <div className="flex items-center gap-2 truncate">
            <Search size={12} className="text-zinc-500 group-hover:text-zinc-400" />
            <span className="truncate">Search endpoints...</span>
          </div>
          <kbd className="px-1.5 py-0.2 bg-zinc-950 border border-zinc-800 rounded text-[10px] font-mono text-zinc-500 group-hover:text-zinc-400 flex-shrink-0">
            Ctrl K
          </kbd>
        </button>
      </div>

      {/* Flexible Drag Region between center and right */}
      <div
        className="flex-1 h-full min-w-4 cursor-default"
      />

      {/* Right: Presence, Invite, Notification, Profile, Window Controls */}
      <div className="flex items-center gap-1.5 h-full flex-shrink-0" data-tauri-no-drag>
        {/* Online users in workspace */}
        <OnlineUsersPopover />

        {/* Invite team members button */}
        {activeWorkspaceId && (
          <button
            type="button"
            onClick={() => setMembersModalOpen(true, 'members')}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium text-zinc-300 hover:text-zinc-100 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 hover:border-zinc-700 transition"
            title="Invite collaborators to workspace"
          >
            <UserPlus size={12} className="text-zinc-400" />
            <span>Invite</span>
          </button>
        )}

        {/* Shown while the app and its server do not match */}
        {serverMismatch && (
          <button
            type="button"
            onClick={() =>
              openSystemTab('settings', {
                section: serverMismatch.outdated === 'server' ? 'general' : 'update',
              })
            }
            className="flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium text-amber-200 bg-amber-950/20 hover:bg-amber-950/40 border border-amber-700/70 transition whitespace-nowrap"
            title={serverMismatch.message}
            aria-label={serverMismatch.message}
          >
            <AlertTriangle size={12} className="text-amber-400" />
            <span>{serverMismatch.outdated === 'server' ? 'Server outdated' : 'App outdated'}</span>
          </button>
        )}

        {/* Update button (appears beside Invite when an update is available) */}
        {showUpdateButton && (
          <button
            type="button"
            onClick={() => {
              openSystemTab('settings', { section: 'update' });
            }}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium text-primary bg-primary/15 hover:bg-primary/25 border border-primary/35 transition tabular-nums"
            title={updateButtonTooltip}
            aria-label={updateButtonTooltip}
          >
            {isUpdating ? (
              <RefreshCw size={12} className="animate-spin" />
            ) : (
              <ArrowUpCircle size={12} />
            )}
            <span>{updateButtonLabel}</span>
          </button>
        )}

        {/* Notifications */}
        <NotificationPopover />

        {/* User profile dropdown */}
        <ProfileDropdown />

        {/* Native frameless window controls (Minimize, Maximize, Close) */}
        <div className="h-full ml-1 border-l border-zinc-800/60 pl-1">
          <WindowControls />
        </div>
      </div>
    </header>
  );
};
