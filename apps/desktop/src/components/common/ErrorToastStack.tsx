import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ClipboardCopy, X } from 'lucide-react';
import { API_ERROR_EVENT } from '../../api/client';
import { isApiError } from '../../utils/apiError.ts';
import { copyDiagnostics } from '../../utils/diagnosticsCollector.ts';
import { logger } from '../../utils/logger.ts';
import {
  formatToastTime,
  toastTitle,
  visibleToasts,
  type ErrorToast,
} from '../../utils/errorToasts.ts';
import { useErrorToastStore } from '../../store/useErrorToastStore';

const COPIED_NOTICE_MS = 1_800;

/**
 * Persistent error toasts for failed API Lab server requests (non-2xx).
 * A toast stays until the user copies diagnostics or dismisses it with X / Esc.
 */
export const ErrorToastStack: React.FC = () => {
  const toasts = useErrorToastStore((s) => s.toasts);
  const expanded = useErrorToastStore((s) => s.expanded);
  const pushApiError = useErrorToastStore((s) => s.pushApiError);
  const dismiss = useErrorToastStore((s) => s.dismiss);
  const dismissAll = useErrorToastStore((s) => s.dismissAll);
  const setExpanded = useErrorToastStore((s) => s.setExpanded);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const onApiError = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (isApiError(detail)) pushApiError(detail);
    };
    window.addEventListener(API_ERROR_EVENT, onApiError);
    return () => window.removeEventListener(API_ERROR_EVENT, onApiError);
  }, [pushApiError]);

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    []
  );

  const handleCopied = (id: string) => {
    dismiss(id);
    setCopiedNotice(true);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setCopiedNotice(false), COPIED_NOTICE_MS);
  };

  const { visible, hiddenCount } = visibleToasts(toasts, expanded);
  if (visible.length === 0 && !copiedNotice) return null;

  return (
    <div
      aria-live="assertive"
      className="fixed bottom-3 right-3 z-[70] w-[380px] max-w-[calc(100vw-24px)] flex flex-col gap-1.5 max-h-[70vh] overflow-y-auto"
    >
      {(hiddenCount > 0 || (expanded && toasts.length > 1)) && (
        <div className="flex items-center justify-between h-7 px-2.5 bg-zinc-900 border border-zinc-700 rounded-[5px] text-[11px] text-zinc-400">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            className="hover:text-zinc-100 transition cursor-pointer"
          >
            {expanded ? 'Show newest only' : `+${hiddenCount} more ${hiddenCount === 1 ? 'error' : 'errors'}`}
          </button>
          <button
            type="button"
            onClick={dismissAll}
            className="hover:text-zinc-100 transition cursor-pointer"
          >
            Dismiss all
          </button>
        </div>
      )}

      {visible.map((toast) => (
        <ErrorToastItem
          key={toast.id}
          toast={toast}
          onDismiss={() => dismiss(toast.id)}
          onCopied={() => handleCopied(toast.id)}
        />
      ))}

      {copiedNotice && (
        <div
          role="status"
          className="flex items-center gap-2 h-8 px-2.5 bg-zinc-900 border border-zinc-700 rounded-[5px] text-xs text-zinc-200"
        >
          <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
          Diagnostics copied to clipboard
        </div>
      )}
    </div>
  );
};

interface ErrorToastItemProps {
  toast: ErrorToast;
  onDismiss: () => void;
  onCopied: () => void;
}

const ErrorToastItem: React.FC<ErrorToastItemProps> = ({ toast, onDismiss, onCopied }) => {
  const [copying, setCopying] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const { error, count } = toast;

  const handleCopy = async () => {
    setCopying(true);
    setCopyFailed(false);
    try {
      await copyDiagnostics({ kind: 'api', error, count });
      onCopied();
    } catch (err) {
      logger.error('diagnostics', 'copy diagnostics failed', { error: err });
      setCopyFailed(true);
      setCopying(false);
    }
  };

  return (
    <div
      role="alert"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onDismiss();
        }
      }}
      className="bg-zinc-900 border border-zinc-700 rounded-[5px] px-2.5 py-2 text-xs focus:outline-none focus-visible:border-zinc-500"
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="w-3.5 h-3.5 text-rose-400 flex-shrink-0" aria-hidden="true" />
        <span className="font-medium text-zinc-100 truncate">{toastTitle(error)}</span>
        {count > 1 && (
          <span className="font-mono text-[10px] text-zinc-400 tabular-nums" title={`${count} identical failures`}>
            ×{count}
          </span>
        )}
        <span className="ml-auto font-mono text-[10px] text-zinc-500 tabular-nums">
          {formatToastTime(error.timestamp)}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          title="Dismiss (Esc)"
          className="p-0.5 -mr-1 rounded-[3px] text-zinc-500 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="mt-1 pl-[22px] font-mono text-[11px] text-zinc-300 truncate" title={`${error.method} ${error.path}`}>
        {error.method} {error.path}
      </div>
      <p className="mt-0.5 pl-[22px] text-[11px] text-zinc-400 break-words line-clamp-2">
        {error.serverMessage ?? error.message}
      </p>

      <div className="mt-2 pl-[22px] flex items-center justify-end gap-2">
        {copyFailed && <span className="text-[11px] text-rose-400">Copy failed, try again</span>}
        <button
          type="button"
          onClick={handleCopy}
          disabled={copying}
          className="inline-flex items-center gap-1.5 h-6 px-2 rounded-[3px] bg-primary hover:bg-primary-hover disabled:opacity-60 text-white text-[11px] font-medium transition cursor-pointer disabled:cursor-default"
        >
          <ClipboardCopy className="w-3 h-3" aria-hidden="true" />
          {copying ? 'Copying…' : 'Copy diagnostics'}
        </button>
      </div>
    </div>
  );
};
