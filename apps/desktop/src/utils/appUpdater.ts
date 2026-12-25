import { isTauriRuntime, normalizeVersion } from './appVersion.ts';

export const GITHUB_REPO_SLUG = 'RobbyAJM/api-lab';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases`;
export const UPDATE_MANIFEST_URL = `${GITHUB_RELEASES_URL}/latest/download/latest.json`;
export const GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases`;

/** Release notes of a single version, as shown in the update changelog. */
export interface ReleaseChangelogEntry {
  version: string;
  date?: string;
  notes?: string;
}

export interface AvailableUpdateInfo {
  version: string;
  currentVersion: string;
  date?: string;
  notes?: string;
  /** The oldest server this release works with, when its `latest.json` says so. */
  minServerVersion?: string;
  /**
   * Every release newer than `currentVersion` up to and including `version`, newest first.
   * Always contains at least the latest release.
   */
  releases: ReleaseChangelogEntry[];
}

/** Subset of a GitHub REST `GET /repos/{owner}/{repo}/releases` item that the changelog uses. */
export interface GitHubReleaseSummary {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
}

export type FetchChangelog = (range: {
  currentVersion: string;
  latestVersion: string;
}) => Promise<ReleaseChangelogEntry[]>;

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
  /** The whole `latest.json`. */
  rawJson?: Record<string, unknown>;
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
  /** Loads notes for every release between the current and latest version. */
  fetchChangelog?: FetchChangelog;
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
 * Compares two dotted versions (`0.1.10` vs `0.1.9`, optional `v` prefix and `-pre` suffix).
 * Returns a negative number when `a < b`, positive when `a > b`, 0 when equal.
 * A pre-release (`1.0.0-rc.1`) sorts before its release (`1.0.0`).
 */
export function compareVersions(a: string, b: string): number {
  const split = (raw: string) => {
    const normalized = normalizeVersion(raw) ?? '0';
    const dash = normalized.indexOf('-');
    const core = dash >= 0 ? normalized.slice(0, dash) : normalized;
    const pre = dash >= 0 ? normalized.slice(dash + 1) : '';
    return { parts: core.split('.').map((p) => Number.parseInt(p, 10) || 0), pre };
  };
  const left = split(a);
  const right = split(b);
  const len = Math.max(left.parts.length, right.parts.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre, undefined, { numeric: true });
}

/**
 * Removes GitHub's auto-generated release-note chrome (the "What's Changed" heading and
 * the "Full Changelog" compare link) so stacked notes from many releases stay compact.
 */
export function cleanReleaseNotes(body?: string | null): string | undefined {
  if (!body) return undefined;
  const lines = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*#{1,6}\s*what'?s changed\s*$/i.test(line))
    .filter((line) => !/^\s*\*\*full changelog\*\*/i.test(line));
  const cleaned = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Picks the published releases newer than `currentVersion` and no newer than
 * `latestVersion`, de-duplicated and sorted newest first.
 */
export function selectChangelogEntries(
  releases: readonly GitHubReleaseSummary[],
  currentVersion: string,
  latestVersion: string
): ReleaseChangelogEntry[] {
  const byVersion = new Map<string, ReleaseChangelogEntry>();
  for (const release of releases) {
    if (release.draft) continue;
    const version = normalizeVersion(release.tag_name);
    if (!version) continue;
    if (compareVersions(version, currentVersion) <= 0) continue;
    if (compareVersions(version, latestVersion) > 0) continue;
    // Pre-releases are not offered by the stable `latest.json` channel, so their notes only
    // belong in the list when the offered update is itself that pre-release.
    if (release.prerelease && compareVersions(version, latestVersion) !== 0) continue;
    if (byVersion.has(version)) continue;
    byVersion.set(version, {
      version,
      date: release.published_at ?? undefined,
      notes: cleanReleaseNotes(release.body),
    });
  }
  return [...byVersion.values()].sort((x, y) => compareVersions(y.version, x.version));
}

/**
 * Makes sure the offered (latest) version leads the changelog, falling back to the notes
 * shipped in `latest.json` when GitHub has no entry for it (API lag or fetch failure).
 */
export function mergeLatestIntoChangelog(
  entries: readonly ReleaseChangelogEntry[],
  latest: ReleaseChangelogEntry
): ReleaseChangelogEntry[] {
  const rest = entries.filter((e) => compareVersions(e.version, latest.version) !== 0);
  const fromGitHub = entries.find((e) => compareVersions(e.version, latest.version) === 0);
  const head: ReleaseChangelogEntry = {
    version: latest.version,
    date: fromGitHub?.date ?? latest.date,
    notes: fromGitHub?.notes ?? latest.notes,
  };
  return [head, ...rest].sort((x, y) => compareVersions(y.version, x.version));
}

export interface FetchReleaseChangelogDeps {
  fetchImpl?: typeof fetch;
  /** Pages of 100 releases to scan at most before giving up on older history. */
  maxPages?: number;
  timeoutMs?: number;
}

/**
 * Loads release notes for every GitHub release between `currentVersion` (exclusive) and
 * `latestVersion` (inclusive). Stops paging once it reaches a release at or below the
 * current version.
 */
export async function fetchReleaseChangelog(
  range: { currentVersion: string; latestVersion: string },
  deps: FetchReleaseChangelogDeps = {}
): Promise<ReleaseChangelogEntry[]> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxPages = deps.maxPages ?? 5;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const collected: GitHubReleaseSummary[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let batch: GitHubReleaseSummary[];
    try {
      const res = await fetchImpl(`${GITHUB_RELEASES_API_URL}?per_page=100&page=${page}`, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`GitHub releases request failed (${res.status})`);
      }
      batch = (await res.json()) as GitHubReleaseSummary[];
    } finally {
      clearTimeout(timer);
    }
    if (!Array.isArray(batch) || batch.length === 0) break;
    collected.push(...batch);

    const reachedCurrent = batch.some((r) => {
      const v = normalizeVersion(r.tag_name);
      return v !== null && compareVersions(v, range.currentVersion) <= 0;
    });
    if (reachedCurrent || batch.length < 100) break;
  }

  return selectChangelogEntries(collected, range.currentVersion, range.latestVersion);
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

  const version = normalizeVersion(update.version) ?? update.version;
  const currentVersion = normalizeVersion(update.currentVersion) ?? update.currentVersion;
  const notes = update.body?.trim() ? update.body.trim() : undefined;
  const latestEntry: ReleaseChangelogEntry = { version, date: update.date, notes };
  const minServerVersion = update.rawJson?.min_server_version;

  // `latest.json` only carries the newest release's notes; pull the rest from GitHub so
  // users who skipped several releases see everything they are about to get.
  const fetchChangelog = deps.fetchChangelog ?? ((range) => fetchReleaseChangelog(range));
  let history: ReleaseChangelogEntry[] = [];
  try {
    history = await fetchChangelog({ currentVersion, latestVersion: version });
  } catch {
    history = [];
  }

  return {
    status: 'available',
    info: {
      version,
      currentVersion,
      date: update.date,
      notes,
      minServerVersion: typeof minServerVersion === 'string' ? minServerVersion : undefined,
      releases: mergeLatestIntoChangelog(history, latestEntry),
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
