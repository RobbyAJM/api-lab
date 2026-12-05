import { create } from 'zustand';
import { logger } from '../utils/logger.ts';
import {
  checkForAppUpdate,
  installAppUpdate,
  normalizeUpdaterError,
  relaunchApp,
  type AvailableUpdateInfo,
  type NativeUpdateHandle,
  type UpdateDownloadProgress,
} from '../utils/appUpdater';
import {
  getLocalDateKey,
  loadUpdaterPrefs,
  saveUpdaterPrefs,
  shouldMarkSlotConsumed,
} from '../utils/updateScheduler';
import { isTauriRuntime } from '../utils/appVersion';
import { useFixSessionStore } from './useFixSessionStore';
import { useWorkflowRunStore } from './useWorkflowRunStore';
import { disconnectAllFixSessions } from '../utils/fixSessionManager';
import { isFixSessionActive } from '../utils/fixSession';

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'installing'
  | 'ready'
  | 'error'
  | 'unsupported';

interface UpdateState {
  status: UpdateStatus;
  availableUpdate: AvailableUpdateInfo | null;
  downloadProgress: UpdateDownloadProgress | null;
  error: string | null;
  isTauri: boolean;
  autoCheckEnabled: boolean;
  lastScheduledCheckDate: string | null;
  lastCheckedAt: string | null;
  lastFailedAutoAttemptAt: number | null;

  checkForUpdates: (options?: { source?: 'scheduled' | 'manual' }) => Promise<void>;
  downloadAndInstallUpdate: () => Promise<void>;
  restartToApplyUpdate: () => Promise<void>;
  setAutoCheckEnabled: (enabled: boolean) => void;
  clearError: () => void;
}

// Keep the native Tauri Resource handle out of React/Zustand serializable state.
let pendingUpdateHandle: NativeUpdateHandle | null = null;

function disposePendingHandle(nextHandle: NativeUpdateHandle | null = null): void {
  const prev = pendingUpdateHandle;
  pendingUpdateHandle = nextHandle;
  if (prev && prev !== nextHandle) {
    prev.close().catch(() => {});
  }
}

function confirmInterruptActiveSessions(actionDescription: string): boolean {
  if (typeof window === 'undefined') return true;
  const fixSessions = useFixSessionStore.getState().sessions;
  const activeFixCount = Object.values(fixSessions).filter((s) =>
    isFixSessionActive(s.status)
  ).length;
  const workflowRuns = useWorkflowRunStore.getState().runs;
  const activeWorkflowCount = Object.values(workflowRuns).filter((r) =>
    Boolean(r.isRunning)
  ).length;

  const parts: string[] = [];
  if (activeFixCount > 0) {
    parts.push(`${activeFixCount} active FIX session${activeFixCount === 1 ? '' : 's'}`);
  }
  if (activeWorkflowCount > 0) {
    parts.push(`${activeWorkflowCount} running workflow${activeWorkflowCount === 1 ? '' : 's'}`);
  }
  if (parts.length === 0) return true;

  return window.confirm(
    `${parts.join(' and ')} will be stopped while ${actionDescription}. Continue?`
  );
}

async function cleanupActiveSessions(): Promise<void> {
  useWorkflowRunStore.getState().stopAllRuns();
  await disconnectAllFixSessions();
}

const initialPrefs = loadUpdaterPrefs();
const initialIsTauri = isTauriRuntime();

export const useUpdateStore = create<UpdateState>((set, get) => ({
  status: initialIsTauri ? 'idle' : 'unsupported',
  availableUpdate: null,
  downloadProgress: null,
  error: null,
  isTauri: initialIsTauri,
  autoCheckEnabled: initialPrefs.autoCheckEnabled,
  lastScheduledCheckDate: initialPrefs.lastScheduledCheckDate,
  lastCheckedAt: initialPrefs.lastCheckedAt,
  lastFailedAutoAttemptAt: null,

  checkForUpdates: async (options) => {
    const source = options?.source ?? 'manual';
    const state = get();
    if (
      state.status === 'checking' ||
      state.status === 'downloading' ||
      state.status === 'installing'
    ) {
      return;
    }

    const previousStatus = state.status;
    const previousUpdate = state.availableUpdate;

    set({
      status: 'checking',
      error: null,
    });

    try {
      const result = await checkForAppUpdate();

      if (result.status === 'unsupported') {
        disposePendingHandle(null);
        set({
          status: 'unsupported',
          isTauri: false,
          availableUpdate: null,
          downloadProgress: null,
          error: null,
        });
        return;
      }

      const now = new Date();
      const current = get();
      const nextScheduledDate = shouldMarkSlotConsumed(now)
        ? getLocalDateKey(now)
        : current.lastScheduledCheckDate;
      const lastCheckedAt = now.toISOString();

      saveUpdaterPrefs({
        autoCheckEnabled: current.autoCheckEnabled,
        lastScheduledCheckDate: nextScheduledDate,
        lastCheckedAt,
      });

      if (result.status === 'available') {
        disposePendingHandle(result.handle);
        set({
          status: 'available',
          isTauri: true,
          availableUpdate: result.info,
          downloadProgress: null,
          error: null,
          lastScheduledCheckDate: nextScheduledDate,
          lastCheckedAt,
          lastFailedAutoAttemptAt: null,
        });
      } else {
        disposePendingHandle(null);
        set({
          status: 'up-to-date',
          isTauri: true,
          availableUpdate: null,
          downloadProgress: null,
          error: null,
          lastScheduledCheckDate: nextScheduledDate,
          lastCheckedAt,
          lastFailedAutoAttemptAt: null,
        });
      }
    } catch (err) {
      const message = normalizeUpdaterError(err);
      logger.warn('update', `update check failed: ${message}`, { source, error: err });
      const nowMs = Date.now();

      // If an update was already discovered, preserve the TopBar update affordance on
      // background scheduled check failures (e.g., temporary offline state).
      if (source === 'scheduled' && previousUpdate && pendingUpdateHandle) {
        set({
          status: previousStatus === 'ready' ? 'ready' : 'available',
          error: null,
          lastFailedAutoAttemptAt: nowMs,
        });
        return;
      }

      set({
        status: 'error',
        error: message,
        lastFailedAutoAttemptAt: source === 'scheduled' ? nowMs : get().lastFailedAutoAttemptAt,
      });
    }
  },

  downloadAndInstallUpdate: async () => {
    const state = get();
    if (
      !pendingUpdateHandle ||
      !state.availableUpdate ||
      state.status === 'downloading' ||
      state.status === 'installing'
    ) {
      return;
    }

    if (!confirmInterruptActiveSessions('installing the update')) {
      return;
    }

    set({
      status: 'downloading',
      downloadProgress: {
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
      },
      error: null,
    });

    try {
      const handle = pendingUpdateHandle;
      await cleanupActiveSessions();
      await installAppUpdate(handle, (progress) => {
        const isFinished =
          progress.totalBytes !== null &&
          progress.downloadedBytes >= progress.totalBytes &&
          progress.percent === 100;
        set({
          status: isFinished ? 'installing' : 'downloading',
          downloadProgress: progress,
        });
      });

      // On Windows, the native installer terminates the app before this resolves.
      // On macOS/Linux, installation finishes in-place and awaits an app relaunch.
      disposePendingHandle(null);
      set({
        status: 'ready',
        error: null,
      });
    } catch (err) {
      logger.error('update', 'update download/install failed', { error: err });
      set({
        status: 'error',
        error: normalizeUpdaterError(err),
      });
    }
  },

  restartToApplyUpdate: async () => {
    if (!confirmInterruptActiveSessions('restarting API Lab')) {
      return;
    }
    try {
      await cleanupActiveSessions();
      await relaunchApp();
    } catch (err) {
      logger.error('update', 'restart to apply update failed', { error: err });
      set({
        status: 'error',
        error: normalizeUpdaterError(err),
      });
    }
  },

  setAutoCheckEnabled: (enabled) => {
    const current = get();
    saveUpdaterPrefs({
      autoCheckEnabled: enabled,
      lastScheduledCheckDate: current.lastScheduledCheckDate,
      lastCheckedAt: current.lastCheckedAt,
    });
    set({ autoCheckEnabled: enabled });
  },

  clearError: () => {
    const current = get();
    if (current.status === 'error') {
      set({
        status: current.availableUpdate && pendingUpdateHandle ? 'available' : 'idle',
        error: null,
      });
    } else {
      set({ error: null });
    }
  },
}));
