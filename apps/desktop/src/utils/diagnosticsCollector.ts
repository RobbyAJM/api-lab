/**
 * Gathers the data for a diagnostics report and copies it to the clipboard.
 *
 * Uses only Zustand `getState()`, the logger and Tauri `invoke` (never React hooks), so
 * it also works from the crash screen after React itself has failed. Every source is
 * optional: a failing source leaves its section `unavailable`.
 */

import { useAppStore } from '../store/useAppStore';
import { logger } from './logger.ts';
import { getBuildTimeAppVersion, isTauriRuntime, resolveClientVersion } from './appVersion.ts';
import { fetchServerVersion, getServerUrl } from './serverConfig.ts';
import {
  buildDiagnosticsReport,
  filterProblemLines,
  type DiagnosticsInput,
  type DiagnosticsSystemInfo,
  type DiagnosticsTrigger,
} from './diagnostics.ts';

interface NativeSystemInfo {
  os: string;
  os_family: string;
  arch: string;
  app_version: string;
  tauri_version: string;
  webview_version: string | null;
}

export interface NativeLogInfo {
  dir: string;
  current_file: string | null;
  files: Array<{ name: string; size_bytes: number }>;
  max_files: number;
  verbose: boolean;
}

/** Log folder details (desktop only). */
export async function getLogInfo(): Promise<NativeLogInfo> {
  return invokeNative<NativeLogInfo>('get_log_info');
}

/** Switches verbose (debug-level) logging in Rust and the frontend logger, persisted. */
export async function setVerboseLogging(enabled: boolean): Promise<void> {
  if (isTauriRuntime()) await invokeNative<void>('set_verbose_logging', { enabled });
  logger.setVerbose(enabled);
  logger.info('diagnostics', `verbose logging ${enabled ? 'enabled' : 'disabled'}`);
}

const SOURCE_TIMEOUT_MS = 1_500;

/** Resolves to `undefined` instead of rejecting or hanging past the timeout. */
async function soft<T>(promise: Promise<T>, label: string): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), SOURCE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    logger.debug('diagnostics', `${label} unavailable`, { error });
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

function browserSystemInfo(): DiagnosticsSystemInfo {
  if (typeof navigator === 'undefined') return {};
  return {
    userAgent: navigator.userAgent,
    language: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    devicePixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio : undefined,
  };
}

function webRecentErrors(): string[] {
  return logger
    .recent()
    .filter((e) => e.level === 'error' || e.level === 'warn')
    .map((e) => `${e.ts} ${e.level.toUpperCase()} ${e.scope}: ${e.message}`);
}

export async function collectDiagnosticsInput(trigger?: DiagnosticsTrigger): Promise<DiagnosticsInput> {
  const desktop = isTauriRuntime();
  const serverUrl = getServerUrl();

  const [clientVersion, serverVersion, nativeSystem, logInfo, tail] = await Promise.all([
    soft(resolveClientVersion(), 'client version'),
    soft(fetchServerVersion(serverUrl), 'server version'),
    desktop ? soft(invokeNative<NativeSystemInfo>('get_system_info'), 'system info') : undefined,
    desktop ? soft(invokeNative<NativeLogInfo>('get_log_info'), 'log info') : undefined,
    desktop ? soft(invokeNative<string[]>('read_log_tail', { lines: 200 }), 'log tail') : undefined,
  ]);

  let session: DiagnosticsInput['session'];
  let backendUnavailable = false;
  try {
    const s = useAppStore.getState();
    backendUnavailable = s.backendUnavailable;
    session = {
      signedIn: Boolean(s.token && s.user),
      userId: s.user?.id,
      workspaceId: s.activeWorkspaceId ?? undefined,
      workspaceRole: s.activeWorkspaceRole ?? undefined,
      openEndpoints: s.openEndpoints.length,
      openWorkflows: s.openWorkflows.length,
      activeView:
        s.activeWorkbenchTabKind === 'system'
          ? `system:${s.activeSystemTabId ?? '?'}`
          : (s.activeWorkbenchTabKind ?? undefined),
    };
  } catch (error) {
    logger.debug('diagnostics', 'session state unavailable', { error });
  }

  return {
    generatedAt: new Date().toISOString(),
    trigger,
    app: {
      clientVersion: clientVersion ?? nativeSystem?.app_version ?? getBuildTimeAppVersion(),
      serverVersion: serverVersion?.version,
      verbose: logInfo?.verbose ?? logger.isVerbose(),
      runtime: desktop ? 'desktop' : 'web',
    },
    system: {
      ...browserSystemInfo(),
      os: nativeSystem?.os,
      osFamily: nativeSystem?.os_family,
      arch: nativeSystem?.arch,
      webviewVersion: nativeSystem?.webview_version ?? undefined,
      tauriVersion: nativeSystem?.tauri_version,
    },
    server: { url: serverUrl, backendUnavailable },
    session,
    recentErrors: filterProblemLines(tail && tail.length > 0 ? tail : webRecentErrors()),
    log: logInfo ? { dir: logInfo.dir, currentFile: logInfo.current_file ?? undefined } : undefined,
  };
}

/** True when the native log folder can be opened (desktop runtime only). */
export function canOpenLogFolder(): boolean {
  return isTauriRuntime();
}

/** Opens the log folder in the OS file manager. */
export async function openLogFolder(): Promise<void> {
  try {
    await invokeNative<void>('open_log_dir');
  } catch (error) {
    logger.error('diagnostics', 'could not open the log folder', { error });
    throw error;
  }
}

/**
 * Opens DevTools. Desktop: the native inspector via `open_devtools`. Browser build:
 * returns false (the browser's own F12 applies).
 */
export async function openDevtools(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    await invokeNative<void>('open_devtools');
    logger.info('devtools', 'developer tools opened', {});
    return true;
  } catch (error) {
    logger.error('devtools', 'could not open developer tools', { error });
    return false;
  }
}

/** Writes text to the clipboard, falling back to a hidden textarea. */
export async function writeClipboard(text: string): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // fall through to the legacy path
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(area);
  if (!ok) throw new Error('Clipboard is not available');
}

/** Builds the report for `trigger` and copies it. Returns the copied text. */
export async function copyDiagnostics(trigger?: DiagnosticsTrigger): Promise<string> {
  const report = buildDiagnosticsReport(await collectDiagnosticsInput(trigger));
  await writeClipboard(report);
  logger.info('diagnostics', 'diagnostics copied to clipboard', { trigger: trigger?.kind ?? 'manual' });
  return report;
}
