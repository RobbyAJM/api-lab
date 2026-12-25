import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCw,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useUpdateStore } from '../../store/useUpdateStore';
import { useClientVersion, useServerMismatch, useServerVersion } from '../../hooks/useAppVersion';
import { formatVersionLabel } from '../../utils/appVersion';
import {
  GITHUB_REPO_SLUG,
  formatBytes,
  getReleaseTagUrl,
  openExternalUrl,
} from '../../utils/appUpdater';
import {
  formatLastCheckedLabel,
  formatNextCheckLabel,
} from '../../utils/updateScheduler';
import { updateServerWarning } from '../../utils/serverCompatibility';
import { CompatibilityWarning } from './CompatibilityWarning';

function formatReleaseDate(raw?: string): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export const UpdateSettingsTab: React.FC = () => {
  const clientVersion = useClientVersion();
  const { data: serverVersion } = useServerVersion();
  const mismatch = useServerMismatch();
  const {
    status,
    availableUpdate,
    downloadProgress,
    error,
    isTauri,
    autoCheckEnabled,
    lastCheckedAt,
    checkForUpdates,
    downloadAndInstallUpdate,
    restartToApplyUpdate,
    setAutoCheckEnabled,
  } = useUpdateStore(
    useShallow((s) => ({
      status: s.status,
      availableUpdate: s.availableUpdate,
      downloadProgress: s.downloadProgress,
      error: s.error,
      isTauri: s.isTauri,
      autoCheckEnabled: s.autoCheckEnabled,
      lastCheckedAt: s.lastCheckedAt,
      checkForUpdates: s.checkForUpdates,
      downloadAndInstallUpdate: s.downloadAndInstallUpdate,
      restartToApplyUpdate: s.restartToApplyUpdate,
      setAutoCheckEnabled: s.setAutoCheckEnabled,
    }))
  );

  // Refresh relative labels ("Today at 2:05 PM", "Due now") every minute while tab is open.
  const [now, setNow] = useState<Date>(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const isChecking = status === 'checking';
  const isDownloading = status === 'downloading';
  const isInstalling = status === 'installing';
  const isBusy = isChecking || isDownloading || isInstalling;

  const latestReleaseLabel = (() => {
    if (availableUpdate) {
      return formatVersionLabel(availableUpdate.version);
    }
    if (isChecking) return 'Checking...';
    if (status === 'up-to-date') return 'Up to date';
    if (status === 'unsupported') return 'Desktop runtime required';
    return 'Not checked yet';
  })();

  const releaseUrl = getReleaseTagUrl(availableUpdate?.version);
  const releaseDateLabel = formatReleaseDate(availableUpdate?.date);
  const releases = availableUpdate
    ? availableUpdate.releases?.length
      ? availableUpdate.releases
      : [{ version: availableUpdate.version, date: availableUpdate.date, notes: availableUpdate.notes }]
    : [];

  // The update's own warning first: it says what to do before pressing Install.
  const compatibilityWarning =
    updateServerWarning(availableUpdate, serverVersion?.version) ??
    (mismatch?.outdated === 'app' ? mismatch.message : null);

  const handleOpenReleases = () => {
    void openExternalUrl(releaseUrl);
  };

  return (
    <div className="space-y-4 max-w-lg">
      <p className="text-xs text-zinc-400">
        Keep API Lab desktop up to date with signed releases published on GitHub Releases.
      </p>

      {/* Version & Schedule Summary Table */}
      <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded bg-zinc-900/40 text-xs">
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-zinc-400">Current Version</span>
          <span className="font-mono text-zinc-200 tabular-nums">
            {formatVersionLabel(clientVersion)}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-zinc-400">Latest Release</span>
          <span
            className={`font-mono tabular-nums ${
              availableUpdate
                ? 'text-primary font-semibold'
                : status === 'up-to-date'
                ? 'text-emerald-400'
                : 'text-zinc-200'
            }`}
          >
            {latestReleaseLabel}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2 gap-3">
          <span className="text-zinc-400">Update Source</span>
          <button
            type="button"
            onClick={handleOpenReleases}
            className="inline-flex items-center gap-1 font-mono text-zinc-300 hover:text-zinc-100 transition truncate"
            title={`Open ${releaseUrl}`}
          >
            <span className="truncate">GitHub Releases ({GITHUB_REPO_SLUG})</span>
            <ExternalLink size={11} className="flex-shrink-0 text-zinc-400" />
          </button>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-zinc-400">Last Checked</span>
          <span className="text-zinc-200 tabular-nums">
            {formatLastCheckedLabel(lastCheckedAt, now)}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-zinc-400">Next Auto-Check</span>
          <span className="text-zinc-200 tabular-nums">
            {formatNextCheckLabel(now, lastCheckedAt, autoCheckEnabled)}
          </span>
        </div>
      </div>

      {compatibilityWarning && <CompatibilityWarning message={compatibilityWarning} />}

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void checkForUpdates({ source: 'manual' })}
          disabled={isBusy || !isTauri}
          className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-xs flex items-center gap-1.5 transition disabled:opacity-50"
        >
          <RefreshCw size={12} className={isChecking ? 'animate-spin' : ''} />
          <span>{isChecking ? 'Checking...' : 'Check for Updates'}</span>
        </button>

        {status === 'available' && availableUpdate && (
          <button
            type="button"
            onClick={() => void downloadAndInstallUpdate()}
            className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium flex items-center gap-1.5 transition"
          >
            <Download size={12} />
            <span>
              Download &amp; Install {formatVersionLabel(availableUpdate.version)}
            </span>
          </button>
        )}

        {status === 'ready' && (
          <button
            type="button"
            onClick={() => void restartToApplyUpdate()}
            className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium flex items-center gap-1.5 transition"
          >
            <RotateCw size={12} />
            <span>Restart to Apply</span>
          </button>
        )}

        <button
          type="button"
          onClick={handleOpenReleases}
          className="px-2.5 py-1.5 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 border border-zinc-800 rounded text-xs flex items-center gap-1.5 transition"
        >
          <ExternalLink size={12} />
          <span>View Releases</span>
        </button>
      </div>

      {/* Download / Install Progress */}
      {(isDownloading || isInstalling) && (
        <div className="space-y-1.5 border border-zinc-800/80 rounded bg-zinc-900/40 px-3 py-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-zinc-200 font-medium">
              {isInstalling
                ? 'Installing update...'
                : `Downloading ${formatVersionLabel(availableUpdate?.version)}...`}
            </span>
            <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
              {downloadProgress
                ? downloadProgress.totalBytes !== null
                  ? `${formatBytes(downloadProgress.downloadedBytes)} / ${formatBytes(
                      downloadProgress.totalBytes
                    )}${
                      downloadProgress.percent !== null ? ` · ${downloadProgress.percent}%` : ''
                    }`
                  : formatBytes(downloadProgress.downloadedBytes)
                : 'Starting...'}
            </span>
          </div>
          <div className="h-1.5 w-full rounded bg-zinc-800 overflow-hidden">
            {isInstalling || downloadProgress?.percent === null ? (
              <div className="h-full w-full bg-blue-500/80 animate-pulse" />
            ) : (
              <div
                className="h-full bg-blue-500 transition-[width] duration-150"
                style={{ width: `${downloadProgress?.percent ?? 0}%` }}
              />
            )}
          </div>
        </div>
      )}

      {/* Inline Status Feedback */}
      {status === 'up-to-date' && (
        <p className="text-xs text-emerald-400 flex items-center gap-1.5">
          <Check size={13} className="flex-shrink-0" />
          <span>You are running the latest version ({formatVersionLabel(clientVersion)}).</span>
        </p>
      )}

      {status === 'ready' && (
        <p className="text-xs text-emerald-400 flex items-center gap-1.5">
          <Check size={13} className="flex-shrink-0" />
          <span>Update installed. Restart API Lab to run the new version.</span>
        </p>
      )}

      {status === 'unsupported' && (
        <p className="text-xs text-zinc-400">
          In-app automatic updates require the native API Lab desktop app. You can still inspect
          releases directly on GitHub.
        </p>
      )}

      {error && (
        <div className="flex items-start gap-2 border border-red-500/30 bg-red-500/10 rounded px-3 py-2 text-xs text-red-300">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5 text-red-400" />
          <div className="space-y-1 min-w-0">
            <p className="break-words">{error}</p>
            <button
              type="button"
              onClick={handleOpenReleases}
              className="text-red-200 underline hover:text-white transition"
            >
              Open GitHub Releases to download manually
            </button>
          </div>
        </div>
      )}

      {/* Release Notes */}
      {availableUpdate && (
        <div className="space-y-1.5 pt-1">
          <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
            <span>
              {releases.length > 1
                ? `Release Notes · ${formatVersionLabel(
                    availableUpdate.currentVersion
                  )} → ${formatVersionLabel(availableUpdate.version)} · ${releases.length} releases`
                : `Release Notes · ${formatVersionLabel(availableUpdate.version)}`}
            </span>
            {releases.length <= 1 && releaseDateLabel && (
              <span className="font-mono text-zinc-500 tabular-nums">{releaseDateLabel}</span>
            )}
          </div>
          <div className="border border-zinc-800/80 rounded bg-zinc-900/40 max-h-72 overflow-y-auto divide-y divide-zinc-800/60 text-xs select-text">
            {releases.map((entry) => {
              const entryDate = formatReleaseDate(entry.date);
              return (
                <section key={entry.version} className="px-3 py-2.5 space-y-1">
                  {releases.length > 1 && (
                    <div className="flex items-center justify-between text-[11px]">
                      <button
                        type="button"
                        onClick={() => void openExternalUrl(getReleaseTagUrl(entry.version))}
                        className="font-mono font-semibold text-zinc-200 hover:text-zinc-50 transition"
                        title={`Open ${getReleaseTagUrl(entry.version)}`}
                      >
                        {formatVersionLabel(entry.version)}
                      </button>
                      {entryDate && (
                        <span className="font-mono text-zinc-500 tabular-nums">{entryDate}</span>
                      )}
                    </div>
                  )}
                  <div className="text-zinc-300 whitespace-pre-wrap break-words leading-relaxed">
                    {entry.notes || 'No release notes provided for this version.'}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      )}

      {/* Automatic Check Schedule Preference */}
      <div className="pt-4 mt-2 border-t border-zinc-800/80">
        <label className="flex items-start gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={autoCheckEnabled}
            onChange={(e) => setAutoCheckEnabled(e.target.checked)}
            className="mt-0.5 rounded border-zinc-700 bg-zinc-900 text-blue-600 focus:ring-0 focus:ring-offset-0"
          />
          <span className="space-y-0.5">
            <span className="block text-xs font-medium text-zinc-200">
              Automatically check for updates every hour
            </span>
            <span className="block text-[11px] text-zinc-400">
              Runs one hour after the last check. If API Lab is opened more than an hour after the
              last check, it will check immediately.
            </span>
          </span>
        </label>
      </div>
    </div>
  );
};
