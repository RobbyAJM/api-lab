import React, { useEffect, useRef, useState } from 'react';
import { Check, ClipboardCopy, FolderOpen } from 'lucide-react';
import type { DiagnosticsTrigger } from '../../utils/diagnostics.ts';
import {
  canOpenLogFolder,
  copyDiagnostics,
  openLogFolder,
} from '../../utils/diagnosticsCollector.ts';
import { logger } from '../../utils/logger.ts';

interface DiagnosticsActionsProps {
  /** Called at click time so the report describes the latest state. */
  getTrigger: () => DiagnosticsTrigger | undefined;
  /** Copy diagnostics as the primary (filled) action. */
  primary?: boolean;
  /** Hide "Open logs" where the surrounding UI already offers it. */
  hideOpenLogs?: boolean;
  className?: string;
}

type CopyState = 'idle' | 'copying' | 'copied' | 'failed';
const RESET_MS = 2_000;

/** "Copy diagnostics" and (desktop only) "Open logs" buttons with inline status. */
export const DiagnosticsActions: React.FC<DiagnosticsActionsProps> = ({
  getTrigger,
  primary = false,
  hideOpenLogs = false,
  className = '',
}) => {
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const [openFailed, setOpenFailed] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showOpenLogs = !hideOpenLogs && canOpenLogFolder();

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    []
  );

  const scheduleReset = () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => {
      setCopyState('idle');
      setOpenFailed(false);
    }, RESET_MS);
  };

  const handleCopy = async () => {
    setCopyState('copying');
    try {
      await copyDiagnostics(getTrigger());
      setCopyState('copied');
    } catch (error) {
      logger.error('diagnostics', 'copy diagnostics failed', { error });
      setCopyState('failed');
    }
    scheduleReset();
  };

  const handleOpenLogs = async () => {
    setOpenFailed(false);
    try {
      await openLogFolder();
    } catch {
      setOpenFailed(true);
      scheduleReset();
    }
  };

  const copyClass = primary
    ? 'bg-primary hover:bg-primary-hover text-white'
    : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700';

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={handleCopy}
        disabled={copyState === 'copying'}
        className={`inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[3px] text-xs font-medium font-sans transition cursor-pointer disabled:opacity-60 disabled:cursor-default ${copyClass}`}
      >
        {copyState === 'copied' ? (
          <Check className="w-3.5 h-3.5" aria-hidden="true" />
        ) : (
          <ClipboardCopy className="w-3.5 h-3.5" aria-hidden="true" />
        )}
        {copyState === 'copying' ? 'Copying…' : copyState === 'copied' ? 'Copied' : 'Copy diagnostics'}
      </button>
      {showOpenLogs && (
        <button
          type="button"
          onClick={handleOpenLogs}
          className="inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[3px] bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-xs font-medium font-sans transition cursor-pointer"
        >
          <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
          Open logs
        </button>
      )}
      <span role="status" className="text-[11px] font-sans text-zinc-400">
        {copyState === 'failed' && <span className="text-rose-400">Copy failed, try again</span>}
        {openFailed && <span className="text-rose-400">Could not open the log folder</span>}
      </span>
    </div>
  );
};
