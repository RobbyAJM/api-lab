import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Copy, Download, FileText, X } from 'lucide-react';
import type { Endpoint } from '@api-lab/api-types';
import { apiRequest, notifyApiError } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { shouldDismissOnEscape } from '../../utils/modalDismiss';
import {
  collectionLeaves,
  droppedFiles,
  environmentId,
  folderId,
  importableFiles,
  importedWarnings,
  importErrorMessage,
  importReport,
  keptSources,
  pickedFiles,
  prepareImport,
  readImport,
  readPickedFiles,
  selectedCounts,
  selectEverything,
  toggleSelection,
  type FileSummary,
  type ImportedWarning,
  type ImportResponse,
  type PickedFile,
  type PreparedImport,
  type ReadImport,
  type SourceFile,
} from '../../utils/importFiles';
import { WarningList } from './WarningList';

interface Done {
  response: ImportResponse;
  prepared: PreparedImport;
  warnings: ImportedWarning[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

/** Lets the browser show the busy state before a large import blocks it for a moment. */
const nextPaint = () => new Promise((resolve) => setTimeout(resolve, 0));

const buttonCls =
  'px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-200 rounded text-xs font-medium transition';

/** Import of files: pick, review, import, and what to check afterwards. */
export const ImportModal: React.FC = () => {
  const isOpen = useAppStore((s) => s.importModalOpen);
  // Mounted only while open, so every import starts from an empty dialog.
  return isOpen ? <ImportDialog /> : null;
};

const ImportDialog: React.FC = () => {
  const queryClient = useQueryClient();
  const workspaceId = useAppStore((s) => s.activeWorkspaceId);
  const activeEnvironmentId = useAppStore((s) => s.activeEnvironmentId);
  const setActiveEnvironmentId = useAppStore((s) => s.setActiveEnvironmentId);
  const openEndpoint = useAppStore((s) => s.openEndpoint);
  const setOpen = useAppStore((s) => s.setImportModalOpen);

  const [sources, setSources] = useState<SourceFile[]>([]);
  const [refused, setRefused] = useState<FileSummary[]>([]);
  const [read, setRead] = useState<ReadImport | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [shareSecrets, setShareSecrets] = useState(false);
  const [protectSecrets, setProtectSecrets] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<'reading' | 'importing' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const close = () => {
    // The server is creating everything in one transaction: wait for its answer.
    if (busy !== 'importing') setOpen(false);
  };

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  /** `pick` gives single files, and the content of folders, of which only a part is read. */
  const addFiles = async (pick: () => Promise<{ files: PickedFile[]; folder: PickedFile[] }>) => {
    if (busy || done) return;
    // A drop can be read only while its event is handled.
    const picking = pick();
    setBusy('reading');
    setError(null);
    try {
      const { files, folder } = await picking;
      const wanted = [...files, ...(folder.length > 0 ? importableFiles(folder) : [])];
      if (wanted.length === 0) return;
      const picked = await readPickedFiles(wanted);
      const paths = new Set(wanted.map((f) => f.path));
      const next = [...keptSources(sources, wanted), ...picked.sources];
      await nextPaint();
      const result = readImport(next);
      setSources(next);
      setRefused((prev) => [...prev.filter((f) => !paths.has(f.name)), ...picked.refused]);
      setRead(result);
      setSelected(selectEverything(result.outline));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The files could not be read.');
    } finally {
      setBusy(null);
    }
  };

  const removeFile = (file: FileSummary) => {
    if (file.sources.length === 0) {
      setRefused((prev) => prev.filter((f) => f !== file));
      return;
    }
    const removed = new Set(file.sources);
    const next = sources.filter((_, at) => !removed.has(at));
    const result = next.length > 0 ? readImport(next) : null;
    setSources(next);
    setRead(result);
    setSelected(result ? selectEverything(result.outline) : new Set());
    setError(null);
  };

  const runImport = async () => {
    if (!read || !workspaceId || busy) return;
    setBusy('importing');
    setError(null);
    try {
      await nextPaint();
      const prepared = prepareImport(read, selected, { shareSecrets, protectSecrets });
      const response = await apiRequest<ImportResponse>(`/workspaces/${workspaceId}/import`, {
        method: 'POST',
        body: JSON.stringify(prepared.body),
        silent: true,
      });
      setDone({ response, prepared, warnings: importedWarnings(read.warnings, prepared.places, response) });
      if (!activeEnvironmentId && response.environments[0]) setActiveEnvironmentId(response.environments[0].id);
      for (const key of ['collections', 'workspace_endpoints', 'environments']) {
        void queryClient.invalidateQueries({ queryKey: [key, workspaceId] });
      }
    } catch (e) {
      setError(importErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const openRequest = async (id: string) => {
    try {
      openEndpoint(await apiRequest<Endpoint>(`/endpoints/${id}`));
      setOpen(false);
    } catch (e) {
      notifyApiError(e);
    }
  };

  const copyReport = async (warnings: ImportedWarning[]) => {
    try {
      await navigator.clipboard.writeText(importReport('Import into API Lab', warnings));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('The report could not be copied to the clipboard.');
    }
  };

  const files = [...(read?.files ?? []), ...refused];
  const counts = read ? selectedCounts(read.outline, selected) : null;
  const hasContent = !!read && read.outline.collections.length + read.outline.environments.length > 0;
  const secretCount = read?.outline.environments.reduce((n, e) => n + e.secrets, 0) ?? 0;
  const literalCount = read?.outline.literal_secrets ?? 0;
  const warnings = done ? done.warnings : (read?.warnings ?? []);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans select-none overlay-backdrop-enter"
      onDragOver={(e) => {
        e.preventDefault();
        if (!done) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const data = e.dataTransfer;
        void addFiles(() => droppedFiles(data));
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (shouldDismissOnEscape(e.key)) {
            e.stopPropagation();
            close();
          }
        }}
        className="bg-zinc-900 border border-zinc-800 rounded-md w-full max-w-4xl max-h-[85vh] overflow-hidden shadow-2xl flex flex-col text-zinc-100 outline-none overlay-modal-enter"
      >
        <div className="flex items-center justify-between pl-4 pr-2 h-10 border-b border-zinc-800 bg-zinc-950/80 flex-shrink-0">
          <h2 id="import-title" className="text-xs font-semibold flex items-center gap-2">
            <Download size={14} className="text-zinc-400" />
            Import
          </h2>
          <button
            type="button"
            onClick={close}
            disabled={busy === 'importing'}
            className="text-zinc-400 hover:text-zinc-200 p-1.5 rounded hover:bg-zinc-800 transition disabled:opacity-40"
            title="Close (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        {done ? (
          <DoneSummary done={done} activeEnvironmentId={activeEnvironmentId} />
        ) : (
          <div className={`flex-shrink-0 border-b border-zinc-800 ${dragging ? 'bg-zinc-800' : ''}`}>
            <div className="flex items-center gap-2 px-4 py-2.5 text-xs text-zinc-400">
              <button type="button" onClick={() => inputRef.current?.click()} disabled={!!busy} className={buttonCls}>
                Choose files
              </button>
              <button type="button" onClick={() => folderRef.current?.click()} disabled={!!busy} className={buttonCls}>
                Choose folder
              </button>
              <span className="min-w-0">
                {dragging
                  ? 'Drop to add them'
                  : 'or drop them here: files from API Lab, Postman (v2.1, v2.0) or Insomnia (v5, v4), or the folder of a Bruno collection'}
              </span>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept=".json,.yaml,.yml,application/json"
                className="hidden"
                aria-label="Files to import"
                onChange={(e) => {
                  const files = pickedFiles(e.target.files ?? []);
                  void addFiles(async () => ({ files, folder: [] }));
                  e.target.value = '';
                }}
              />
              <input
                // React has no property for it.
                ref={(input) => {
                  folderRef.current = input;
                  input?.setAttribute('webkitdirectory', '');
                }}
                type="file"
                className="hidden"
                aria-label="Folder to import"
                onChange={(e) => {
                  const folder = pickedFiles(e.target.files ?? []);
                  void addFiles(async () => ({ files: [], folder }));
                  e.target.value = '';
                }}
              />
            </div>
            {files.length > 0 && (
              <ul className="max-h-36 overflow-y-auto border-t border-zinc-800 divide-y divide-zinc-800/80">
                {files.map((file) => (
                  <li key={file.name} className="flex items-center gap-3 pl-4 pr-2 min-h-7 text-[11px]">
                    <FileText size={12} className="text-zinc-500 flex-shrink-0" />
                    <span className="font-mono text-zinc-200 truncate w-2/5 flex-shrink-0" title={file.name}>
                      {file.name}
                    </span>
                    {file.error ? (
                      <span className="flex-1 min-w-0 py-1 text-red-400 break-words">{file.error}</span>
                    ) : (
                      <span className="flex-1 min-w-0 flex gap-3 text-zinc-400">
                        <span className="w-40 truncate">{file.format}</span>
                        {file.requests > 0 && <span>{plural(file.requests, 'request')}</span>}
                        {file.variables > 0 && <span>{plural(file.variables, 'variable')}</span>}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => removeFile(file)}
                      disabled={!!busy}
                      className="p-1 text-zinc-500 hover:text-zinc-200 rounded-[3px] hover:bg-zinc-800"
                      title={`Remove ${file.name}`}
                    >
                      <X size={11} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {(hasContent || done) && (
          <div className="flex-1 min-h-[220px] flex">
            {!done && read && (
              <SelectionTree
                read={read}
                selected={selected}
                disabled={!!busy}
                onToggle={(ids) => setSelected((prev) => toggleSelection(prev, ids))}
              />
            )}
            <WarningList
              warnings={warnings}
              emptyText="Everything in these files can be imported as it is."
              onOpenEndpoint={done ? (id) => void openRequest(id) : undefined}
              action={
                warnings.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void copyReport(warnings)}
                    className="flex items-center gap-1.5 h-6 px-2 rounded-[3px] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 transition"
                  >
                    <Copy size={11} />
                    {copied ? 'Copied' : 'Copy report'}
                  </button>
                )
              }
            />
          </div>
        )}

        {error && (
          <div role="alert" className="flex items-start gap-2 px-4 py-2 border-t border-zinc-800 text-xs text-red-400 select-text">
            <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" />
            <span className="break-words min-w-0">{error}</span>
          </div>
        )}

        <div className="flex items-center gap-4 px-4 py-2.5 border-t border-zinc-800 bg-zinc-950/60 flex-shrink-0 text-xs text-zinc-300">
          {hasContent && !done && secretCount + literalCount > 0 && (
            <>
              <fieldset className="flex items-center gap-3" disabled={!!busy}>
                <legend className="sr-only">Who gets the secret values</legend>
                <span className="text-zinc-400">Secret values</span>
                <label
                  className="flex items-center gap-1.5 cursor-pointer"
                  title="Saved as your Local values. Others in the workspace see the names, not the values."
                >
                  <input type="radio" name="importSecrets" checked={!shareSecrets} onChange={() => setShareSecrets(false)} />
                  Only me
                </label>
                <label
                  className="flex items-center gap-1.5 cursor-pointer"
                  title="Everyone in the workspace can read them."
                >
                  <input type="radio" name="importSecrets" checked={shareSecrets} onChange={() => setShareSecrets(true)} />
                  Shared
                </label>
              </fieldset>
              {literalCount > 0 && (
                <label
                  className="flex items-center gap-1.5 cursor-pointer"
                  title="Tokens and passwords written in requests become sensitive variables, and variables that look like a secret are marked sensitive. Otherwise everyone in the workspace can read them."
                >
                  <input
                    type="checkbox"
                    checked={protectSecrets}
                    disabled={!!busy}
                    onChange={(e) => setProtectSecrets(e.target.checked)}
                  />
                  Hide {plural(literalCount, 'unprotected secret')}
                </label>
              )}
            </>
          )}
          <span className="flex-1" />
          {done ? (
            <button
              type="button"
              autoFocus
              onClick={close}
              className="px-3.5 py-1.5 bg-primary hover:bg-primary-hover text-white rounded text-xs font-medium transition"
            >
              Done
            </button>
          ) : (
            <>
              <button type="button" onClick={close} disabled={busy === 'importing'} className={buttonCls}>
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void runImport()}
                disabled={!hasContent || !!busy || !workspaceId || !counts || counts.isEmpty}
                className="px-3.5 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white rounded text-xs font-medium transition"
              >
                {busy === 'importing' ? 'Importing…' : counts && counts.requests > 0 ? `Import ${counts.requests}` : 'Import'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

const DoneSummary: React.FC<{ done: Done; activeEnvironmentId: string | null }> = ({ done, activeEnvironmentId }) => {
  const { counts, collections, environments } = done.response;
  const { moved, marked } = done.prepared;
  const hidden = [...moved, ...marked];
  const other = environments.find((e) => e.id !== activeEnvironmentId);
  const isActive = environments.some((e) => e.id === activeEnvironmentId);
  return (
    <div className="flex-shrink-0 border-b border-zinc-800 px-4 py-2.5 text-xs space-y-1 select-text">
      <p className="flex items-center gap-2 text-zinc-100">
        <CheckCircle2 size={13} className="text-emerald-400 flex-shrink-0" />
        Imported {plural(counts.endpoints, 'request')}, {plural(counts.folders, 'folder')} and{' '}
        {plural(counts.variables, 'variable')}
        {collections.length > 0 && ` into ${collections.map((c) => c.name).join(', ')}`}.
      </p>
      {other && !isActive && (
        <p className="text-zinc-400 pl-[21px]">Select the environment “{other.name}” before sending these requests.</p>
      )}
      {hidden.length > 0 && (
        <p className="text-zinc-400 pl-[21px] break-words">
          Now sensitive variables:{' '}
          <span className="font-mono text-zinc-300">
            {hidden.slice(0, 12).join(', ')}
            {hidden.length > 12 && ` and ${hidden.length - 12} more`}
          </span>
        </p>
      )}
    </div>
  );
};

interface SelectionTreeProps {
  read: ReadImport;
  selected: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (ids: string[]) => void;
}

const SelectionTree: React.FC<SelectionTreeProps> = ({ read, selected, disabled, onToggle }) => {
  const { collections, environments } = read.outline;
  const rows = useMemo(
    () => [
      ...collections.flatMap((collection, index) => {
        const leaves = collectionLeaves(collection, index);
        const loose = leaves.find((leaf) => leaf.id.endsWith('/loose'));
        return [
          { key: `c${index}`, name: collection.name, count: collection.requests, ids: leaves.map((l) => l.id), depth: 0 },
          ...collection.folders.map((folder) => ({
            key: folderId(index, folder.key),
            name: folder.name,
            count: folder.requests,
            ids: [folderId(index, folder.key)],
            depth: 1,
          })),
          ...(loose && collection.folders.length > 0
            ? [{ key: loose.id, name: 'Requests in no folder', count: loose.requests, ids: [loose.id], depth: 1 }]
            : []),
        ];
      }),
      ...environments.map((environment, index) => ({
        key: environmentId(index),
        name: `Environment: ${environment.name}`,
        count: environment.variables,
        ids: [environmentId(index)],
        depth: 0,
      })),
    ],
    [collections, environments]
  );
  return (
    <ul className="w-2/5 flex-shrink-0 overflow-y-auto border-r border-zinc-800 py-1" aria-label="What to import">
      {rows.map((row) => {
        const ticked = row.ids.filter((id) => selected.has(id)).length;
        return (
          <li key={row.key}>
            <label
              className={`flex items-center gap-2 pr-3 min-h-6 text-xs cursor-pointer hover:bg-zinc-800/60 ${
                row.depth === 0 ? 'pl-3 text-zinc-100' : 'pl-8 text-zinc-300'
              }`}
            >
              <input
                type="checkbox"
                checked={ticked === row.ids.length}
                disabled={disabled}
                ref={(el) => {
                  if (el) el.indeterminate = ticked > 0 && ticked < row.ids.length;
                }}
                onChange={() => onToggle(row.ids)}
              />
              <span className="flex-1 min-w-0 truncate" title={row.name}>
                {row.name}
              </span>
              <span className="font-mono text-[11px] text-zinc-500">{row.count}</span>
            </label>
          </li>
        );
      })}
    </ul>
  );
};
