import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Upload, X } from 'lucide-react';
import { apiRequest } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { getBuildTimeAppVersion } from '../../utils/appVersion';
import { exportFile, loadExportSource, type ExportFormat, type ExportTarget } from '../../utils/exportFiles';
import { shouldDismissOnEscape } from '../../utils/modalDismiss';
import { downloadBlob } from '../../utils/responseFile';
import { WarningList } from './WarningList';

const FORMATS: { id: ExportFormat; label: string; hint: string }[] = [
  { id: 'api-lab', label: 'API Lab JSON', hint: 'Keeps everything. For backups, git and other API Lab workspaces.' },
  { id: 'postman', label: 'Postman v2.1', hint: 'HTTP requests only. For Postman and tools that read its files.' },
];

/** Export of a collection, folder or environment: choose, review what is left out, save. */
export const ExportModal: React.FC = () => {
  const target = useAppStore((s) => s.exportTarget);
  return target ? <ExportDialog target={target} /> : null;
};

const ExportDialog: React.FC<{ target: ExportTarget }> = ({ target }) => {
  const setTarget = useAppStore((s) => s.setExportTarget);
  const [format, setFormat] = useState<ExportFormat>('api-lab');
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [withResponses, setWithResponses] = useState(false);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const isEnvironment = target.kind === 'environment';
  const close = () => setTarget(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  // Always the server's current state, and not kept: it can hold secrets.
  const source = useQuery({
    queryKey: ['export', target, withResponses],
    queryFn: () => loadExportSource(target, withResponses, (path) => apiRequest(path, { silent: true })),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const result = useMemo(() => {
    if (!source.data) return null;
    try {
      return { file: exportFile(source.data, { format, includeSecrets, appVersion: getBuildTimeAppVersion() }) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : 'The file could not be written.' };
    }
  }, [source.data, format, includeSecrets]);
  const file = result?.file;
  const error = result?.error ?? (source.isError ? source.error.message || 'The data could not be loaded.' : null);

  useEffect(() => setSavedAs(null), [file]);

  const save = () => {
    if (!file) return;
    downloadBlob(new Blob([file.text], { type: 'application/json' }), file.file_name);
    setSavedAs(file.file_name);
  };

  const checkbox = (label: string, title: string, checked: boolean, onChange: (on: boolean) => void) => (
    <label className="flex items-center gap-1.5 cursor-pointer" title={title}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans select-none overlay-backdrop-enter">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (shouldDismissOnEscape(e.key)) {
            e.stopPropagation();
            close();
          }
        }}
        className="bg-zinc-900 border border-zinc-800 rounded-md w-full max-w-2xl max-h-[85vh] overflow-hidden shadow-2xl flex flex-col text-zinc-100 outline-none overlay-modal-enter"
      >
        <div className="flex items-center justify-between pl-4 pr-2 h-10 border-b border-zinc-800 bg-zinc-950/80 flex-shrink-0">
          <h2 id="export-title" className="text-xs font-semibold flex items-center gap-2 min-w-0">
            <Upload size={14} className="text-zinc-400 flex-shrink-0" />
            <span className="truncate">Export {target.name}</span>
          </h2>
          <button
            type="button"
            onClick={close}
            className="text-zinc-400 hover:text-zinc-200 p-1.5 rounded hover:bg-zinc-800 transition"
            title="Close (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        <fieldset className="px-4 py-3 border-b border-zinc-800 flex-shrink-0 space-y-1.5">
          <legend className="sr-only">Format</legend>
          {FORMATS.map((option) => (
            <label key={option.id} className="flex items-baseline gap-2 text-xs cursor-pointer">
              <input
                type="radio"
                name="exportFormat"
                className="self-center"
                checked={format === option.id}
                onChange={() => setFormat(option.id)}
              />
              <span className="w-24 flex-shrink-0 text-zinc-100">{option.label}</span>
              <span className="text-zinc-400">
                {isEnvironment && option.id === 'postman' ? 'For Postman and tools that read its files.' : option.hint}
              </span>
            </label>
          ))}
        </fieldset>

        <div className="px-4 py-2.5 border-b border-zinc-800 flex-shrink-0 text-xs text-zinc-300 space-y-1.5">
          <div className="flex items-center gap-5">
            {checkbox(
              'Include secrets',
              'Tokens, passwords and the Shared values of sensitive variables. Local values are never exported.',
              includeSecrets,
              setIncludeSecrets
            )}
            {!isEnvironment &&
              checkbox('Include saved responses', 'Responses can contain personal data.', withResponses, setWithResponses)}
          </div>
          <p className={includeSecrets ? 'text-amber-400' : 'text-zinc-400'}>
            {includeSecrets
              ? 'Anyone who gets this file can read its tokens and passwords.'
              : isEnvironment
                ? 'Values of sensitive variables are left blank.'
                : 'Tokens and passwords are left blank. Scripts and bodies are exported as they are.'}
          </p>
        </div>

        <div className="flex-1 min-h-[180px] flex">
          {file ? (
            <WarningList warnings={file.warnings} emptyText="Everything can be exported as it is." />
          ) : (
            <p className="px-4 py-3 text-xs text-zinc-400">{error ? '' : 'Loading…'}</p>
          )}
        </div>

        {error && (
          <div role="alert" className="flex items-start gap-2 px-4 py-2 border-t border-zinc-800 text-xs text-red-400 select-text">
            <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" />
            <span className="break-words min-w-0">{error}</span>
          </div>
        )}

        <div className="flex items-center gap-3 px-4 py-2.5 border-t border-zinc-800 bg-zinc-950/60 flex-shrink-0 text-xs">
          <span className="flex-1 min-w-0 flex items-center gap-2 text-zinc-400" role="status">
            {savedAs ? (
              <>
                <CheckCircle2 size={13} className="text-emerald-400 flex-shrink-0" />
                <span className="truncate" title={savedAs}>
                  Downloading {savedAs}
                </span>
              </>
            ) : (
              file && (
                <span className="font-mono text-[11px] truncate" title={file.file_name}>
                  {file.file_name}
                </span>
              )
            )}
          </span>
          <button
            type="button"
            onClick={close}
            className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-xs font-medium transition"
          >
            {savedAs ? 'Close' : 'Cancel'}
          </button>
          <button
            type="button"
            onClick={save}
            disabled={!file || source.isFetching}
            className="px-3.5 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white rounded text-xs font-medium transition"
          >
            {isEnvironment || !file ? 'Save' : `Save ${file.requests} request${file.requests === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  );
};
