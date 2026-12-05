import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, FolderOpen, RefreshCw, SquareTerminal } from 'lucide-react';
import { isTauriRuntime } from '../../utils/appVersion.ts';
import { buildDiagnosticsReport, summarizeLogFiles } from '../../utils/diagnostics.ts';
import {
  collectDiagnosticsInput,
  getLogInfo,
  openDevtools,
  openLogFolder,
  setVerboseLogging,
  writeClipboard,
  type NativeLogInfo,
} from '../../utils/diagnosticsCollector.ts';
import { logger } from '../../utils/logger.ts';
import { DiagnosticsActions } from '../common/DiagnosticsActions';

const SECTION_LABEL =
  'px-1 pb-1 mb-2 text-[10px] font-mono tracking-wider uppercase text-zinc-500 font-semibold border-b border-zinc-800/60';
const SECONDARY_BUTTON =
  'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[3px] bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-xs font-medium transition cursor-pointer disabled:opacity-50 disabled:cursor-default';

/** Settings → Diagnostics: log files, verbose logging, DevTools and the diagnostics report. */
export const DiagnosticsSettingsTab: React.FC = () => {
  const desktop = isTauriRuntime();
  const [logInfo, setLogInfo] = useState<NativeLogInfo | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [verbose, setVerbose] = useState(logger.isVerbose());
  const [savingVerbose, setSavingVerbose] = useState(false);
  const [pathCopied, setPathCopied] = useState(false);
  const [report, setReport] = useState<string>('');
  const [loadingReport, setLoadingReport] = useState(false);
  const [devtoolsFailed, setDevtoolsFailed] = useState(false);

  const refreshLogInfo = useCallback(async () => {
    if (!desktop) return;
    try {
      const info = await getLogInfo();
      setLogInfo(info);
      setVerbose(info.verbose);
      setLogError(null);
    } catch (error) {
      setLogError(error instanceof Error ? error.message : String(error));
    }
  }, [desktop]);

  const refreshReport = useCallback(async () => {
    setLoadingReport(true);
    try {
      setReport(buildDiagnosticsReport(await collectDiagnosticsInput()));
    } catch (error) {
      logger.error('diagnostics', 'could not build the diagnostics preview', { error });
    } finally {
      setLoadingReport(false);
    }
  }, []);

  useEffect(() => {
    void refreshLogInfo();
    void refreshReport();
  }, [refreshLogInfo, refreshReport]);

  const handleVerbose = async (enabled: boolean) => {
    setSavingVerbose(true);
    setVerbose(enabled);
    try {
      await setVerboseLogging(enabled);
    } catch (error) {
      setVerbose(!enabled);
      logger.error('diagnostics', 'could not change verbose logging', { error });
    } finally {
      setSavingVerbose(false);
      void refreshLogInfo();
    }
  };

  const handleCopyPath = async () => {
    if (!logInfo) return;
    try {
      await writeClipboard(logInfo.dir);
      setPathCopied(true);
      setTimeout(() => setPathCopied(false), 1_800);
    } catch (error) {
      logger.error('diagnostics', 'could not copy the log path', { error });
    }
  };

  const handleOpenDevtools = async () => {
    setDevtoolsFailed(!(await openDevtools()));
  };

  return (
    <div className="space-y-6 text-xs">
      {/* Log files */}
      <section>
        <div className={SECTION_LABEL}>Log files</div>
        {desktop ? (
          <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded bg-zinc-900/40">
            <div className="flex items-center gap-3 px-3 py-2">
              <span className="w-20 flex-shrink-0 text-zinc-400">Location</span>
              <span className="flex-1 min-w-0 font-mono text-zinc-200 truncate" title={logInfo?.dir}>
                {logInfo?.dir ?? (logError ? 'Unavailable' : 'Loading…')}
              </span>
              <button type="button" onClick={handleCopyPath} disabled={!logInfo} className={SECONDARY_BUTTON}>
                {pathCopied ? <Check size={12} /> : <Copy size={12} />}
                {pathCopied ? 'Copied' : 'Copy path'}
              </button>
              <button
                type="button"
                onClick={() => void openLogFolder().catch(() => undefined)}
                className={SECONDARY_BUTTON}
              >
                <FolderOpen size={12} />
                Open folder
              </button>
            </div>
            <div className="flex items-center gap-3 px-3 py-2">
              <span className="w-20 flex-shrink-0 text-zinc-400">Current</span>
              <span className="flex-1 min-w-0 font-mono text-zinc-200 truncate tabular-nums">
                {logError ? logError : logInfo ? summarizeLogFiles(logInfo) : 'Loading…'}
              </span>
              <button
                type="button"
                onClick={() => void refreshLogInfo()}
                aria-label="Refresh log file details"
                title="Refresh"
                className="p-1 rounded-[3px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer"
              >
                <RefreshCw size={12} />
              </button>
            </div>
            <label className="flex items-start gap-3 px-3 py-2 cursor-pointer">
              <span className="w-20 flex-shrink-0 text-zinc-400">Verbose</span>
              <input
                type="checkbox"
                checked={verbose}
                disabled={savingVerbose}
                onChange={(e) => void handleVerbose(e.target.checked)}
                className="mt-0.5 rounded border-zinc-700 bg-zinc-900 text-blue-600 focus:ring-0 focus:ring-offset-0"
              />
              <span className="space-y-0.5">
                <span className="block text-zinc-200">Include debug-level detail</span>
                <span className="block text-[11px] text-zinc-500">
                  Logs every server call and native command. Turn on while reproducing an issue, then off again.
                </span>
              </span>
            </label>
          </div>
        ) : (
          <p className="text-zinc-400">
            Log files are written by the desktop app. In the browser build, errors appear in the browser&apos;s
            developer console only.
          </p>
        )}
      </section>

      {/* Developer tools */}
      <section>
        <div className={SECTION_LABEL}>Developer tools</div>
        <div className="flex items-center gap-3 px-3 py-2 border border-zinc-800/80 rounded bg-zinc-900/40">
          <span className="w-20 flex-shrink-0 text-zinc-400">Inspector</span>
          <span className="flex-1 min-w-0 text-zinc-300">
            Elements, console, network and performance for this window.{' '}
            <span className="font-mono text-zinc-500">Ctrl+Shift+I</span> or{' '}
            <span className="font-mono text-zinc-500">F12</span>.
            {devtoolsFailed && <span className="ml-2 text-rose-400">Could not open developer tools.</span>}
          </span>
          {desktop ? (
            <button type="button" onClick={() => void handleOpenDevtools()} className={SECONDARY_BUTTON}>
              <SquareTerminal size={12} />
              Open DevTools
            </button>
          ) : (
            <span className="text-[11px] text-zinc-500">Use the browser&apos;s F12</span>
          )}
        </div>
      </section>

      {/* Diagnostics report */}
      <section>
        <div className={SECTION_LABEL}>Diagnostics report</div>
        <div className="flex items-center gap-3 mb-2">
          <span className="flex-1 text-zinc-400">
            App, system, server and recent errors as text for bug reports. Secrets are redacted.
          </span>
          <button
            type="button"
            onClick={() => void refreshReport()}
            disabled={loadingReport}
            className={SECONDARY_BUTTON}
          >
            <RefreshCw size={12} className={loadingReport ? 'animate-spin' : ''} />
            Refresh
          </button>
          <DiagnosticsActions primary hideOpenLogs getTrigger={() => undefined} />
        </div>
        {/* Scrolls as one viewer, never per line. */}
        <pre className="m-0 max-h-80 overflow-auto border border-zinc-800/80 rounded bg-zinc-950 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-zinc-300 whitespace-pre select-text">
          {report || (loadingReport ? 'Collecting…' : 'No report yet')}
        </pre>
      </section>
    </div>
  );
};
