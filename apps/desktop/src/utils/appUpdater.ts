import { isTauriRuntime, normalizeVersion } from './appVersion.ts';

export const GITHUB_REPO_SLUG = 'RobbyAJM/api-lab';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases`;
export const UPDATE_MANIFEST_URL = `${GITHUB_RELEASES_URL}/latest/download/latest.json`;

export interface AvailableUpdateInfo {
  version: string;
  currentVersion: string;
  date?: string;
  notes?: string;
}

export interface UpdateDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export type UpdateDownloadEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

export interface NativeUpdateHandle {
  version: string;
  currentVersion: string;
  date?: string;
  body?: string;
  downloadAndInstall: (
    onEvent?: (event: UpdateDownloadEvent) => void
  ) => Promise<void>;
  close: () => Promise<void>;
}

export type CheckUpdateResult =
  | { status: 'unsupported' }
  | { status: 'up-to-date' }
  | { status: 'available'; info: AvailableUpdateInfo; handle: NativeUpdateHandle };

export interface CheckUpdateDeps {
  isTauri?: boolean;
  checkNative?: () => Promise<NativeUpdateHandle | null>;
}

export interface RelaunchDeps {
  isTauri?: boolean;
  relaunchNative?: () => Promise<void>;
}

export interface OpenExternalUrlDeps {
  isTauri?: boolean;
  openNativeUrl?: (url: string) => Promise<void>;
  openBrowserUrl?: (url: string) => void;
}

/**
 * Builds the GitHub Release page URL for a specific version tag, or the releases index
 * when no valid version is provided.
 */
export function getReleaseTagUrl(version?: string | null): string {
  const normalized = normalizeVersion(version);
  if (!normalized) {
    return GITHUB_RELEASES_URL;
  }
  return `${GITHUB_RELEASES_URL}/tag/v${normalized}`;
}

/**
 * Formats byte counts concisely for download progress indicators.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  if (unitIdx === 0) {
    return `${Math.round(value)} B`;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`;
}

/**
 * Computes a clamped download percentage (0-100), or null when total length is unknown.
 */
export function calculateDownloadPercent(
  downloadedBytes: number,
  totalBytes: number | null | undefined
): number | null {
  if (
    typeof totalBytes !== 'number' ||
    !Number.isFinite(totalBytes) ||
    totalBytes <= 0
  ) {
    return null;
  }
  const ratio = Math.max(0, downloadedBytes) / totalBytes;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

/**
 * Translates raw Tauri updater / network errors into actionable user-facing copy.
 */
export function normalizeUpdaterError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : 'Unknown updater error';
  const cleaned = raw.trim();
  const lower = cleaned.toLowerCase();

  if (
    lower.includes('public key') ||
    lower.includes('pubkey') ||
    lower.includes('minisign') ||
    lower.includes('invalid base64') ||
    lower.includes('empty key') ||
    (lower.includes('plugin:updater') && lower.includes('not found'))
  ) {
    return 'Update signing key is not configured yet. Configure plugins.updater.pubkey in tauri.conf.json or download the release manually from GitHub.';
  }

  if (lower.includes('signature')) {
    return 'Update signature verification failed. Installation was blocked for safety — download the verified release from GitHub Releases.';
  }

  if (lower.includes('404') || lower.includes('not found')) {
    return 'No update manifest (latest.json) was found on the latest GitHub release yet.';
  }

  if (
    lower.includes('platform') &&
    (lower.includes('not found') || lower.includes('unsupported') || lower.includes('missing'))
  ) {
    return 'No compatible update package is listed for this platform in the latest GitHub release. You can download it manually from GitHub.';
  }

  if (
    lower.includes('permission denied') ||
    lower.includes('access is denied') ||
    lower.includes('os error 5') ||
    lower.includes('os error 13')
  ) {
    return 'Permission denied while installing update. Close other API Lab windows or download the installer from GitHub Releases.';
  }

  if (
    lower.includes('network') ||
    lower.includes('dns') ||
    lower.includes('connect') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('failed to send request') ||
    lower.includes('error sending request') ||
    lower.includes('502') ||
    lower.includes('503')
  ) {
    return 'Unable to reach GitHub Releases. Check your network connection and retry.';
  }

  return cleaned || 'Failed to check for updates. Please try again or download from GitHub Releases.';
}

/**
 * Checks GitHub Releases (`latest.json`) for a newer signed desktop release.
 */
export async function checkForAppUpdate(
  deps: CheckUpdateDeps = {}
): Promise<CheckUpdateResult> {
  const inTauri = deps.isTauri ?? isTauriRuntime();
  if (!inTauri) {
    return { status: 'unsupported' };
  }

  const checkNative =
    deps.checkNative ??
    (async (): Promise<NativeUpdateHandle | null> => {
      const { check } = await import('@tauri-apps/plugin-updater');
      const result = await check({ timeout: 20_000 });
      return result as NativeUpdateHandle | null;
    });

  const update = await checkNative();
  if (!update) {
    return { status: 'up-to-date' };
  }

  return {
    status: 'available',
    info: {
      version: normalizeVersion(update.version) ?? update.version,
      currentVersion: normalizeVersion(update.currentVersion) ?? update.currentVersion,
      date: update.date,
      notes: update.body?.trim() ? update.body.trim() : undefined,
    },
    handle: update,
  };
}

/**
 * Downloads and installs a discovered update while emitting aggregated progress updates.
 * Note: On Windows, the native installer exits the application once launched;
 * on macOS and Linux, the promise resolves and the app should be relaunched.
 */
export async function installAppUpdate(
  handle: NativeUpdateHandle,
  onProgress?: (progress: UpdateDownloadProgress) => void
): Promise<void> {
  let downloadedBytes = 0;
  let totalBytes: number | null = null;

  await handle.downloadAndInstall((event) => {
    if (event.event === 'Started') {
      totalBytes =
        typeof event.data.contentLength === 'number' && event.data.contentLength > 0
          ? event.data.contentLength
          : null;
      downloadedBytes = 0;
      onProgress?.({
        downloadedBytes,
        totalBytes,
        percent: calculateDownloadPercent(downloadedBytes, totalBytes),
      });
    } else if (event.event === 'Progress') {
      downloadedBytes += Math.max(0, event.data.chunkLength);
      onProgress?.({
        downloadedBytes,
        totalBytes,
        percent: calculateDownloadPercent(downloadedBytes, totalBytes),
      });
    } else if (event.event === 'Finished') {
      const finalDownloaded =
        totalBytes !== null ? Math.max(downloadedBytes, totalBytes) : downloadedBytes;
      onProgress?.({
        downloadedBytes: finalDownloaded,
        totalBytes,
        percent: totalBytes !== null ? 100 : null,
      });
    }
  });
}

/**
 * Relaunches the desktop application after an update is installed.
 */
export async function relaunchApp(deps: RelaunchDeps = {}): Promise<void> {
  const inTauri = deps.isTauri ?? isTauriRuntime();
  if (!inTauri) {
    return;
  }

  const relaunchNative =
    deps.relaunchNative ??
    (async () => {
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    });

  await relaunchNative();
}

/**
 * Opens an external URL in the user's default browser via `tauri-plugin-opener`,
 * falling back to `window.open` outside Tauri.
 */
export async function openExternalUrl(
  url: string,
  deps: OpenExternalUrlDeps = {}
): Promise<void> {
  const inTauri = deps.isTauri ?? isTauriRuntime();
  if (inTauri) {
    const openNative =
      deps.openNativeUrl ??
      (async (target: string) => {
        const { openUrl } = await import('@tauri-apps/plugin-opener');
        await openUrl(target);
      });
    await openNative(url);
    return;
  }

  if (deps.openBrowserUrl) {
    deps.openBrowserUrl(url);
    return;
  }

  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
