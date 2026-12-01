import React, { useEffect, useMemo, useState } from 'react';
import type { Collection, WorkspaceEndpointSummary } from '@api-lab/api-types';
import { Check, Folder, Layers, X } from 'lucide-react';
import { getHttpMethodColor } from '../../utils/httpMethodUtils';

interface WorkflowCollectionImportModalProps {
  isOpen: boolean;
  collections: Collection[];
  workspaceEndpoints: WorkspaceEndpointSummary[];
  onClose: () => void;
  onImport: (endpoints: WorkspaceEndpointSummary[], appendDisplay: boolean) => void;
}

export const WorkflowCollectionImportModal: React.FC<WorkflowCollectionImportModalProps> = ({
  isOpen,
  collections,
  workspaceEndpoints,
  onClose,
  onImport,
}) => {
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>('');
  const [selectedEndpointIds, setSelectedEndpointIds] = useState<Set<string>>(new Set());
  const [appendDisplay, setAppendDisplay] = useState(true);

  const collectionEndpoints = useMemo(() => {
    if (!selectedCollectionId) return [];
    return workspaceEndpoints.filter((ep) => ep.collection_id === selectedCollectionId);
  }, [workspaceEndpoints, selectedCollectionId]);

  useEffect(() => {
    if (!isOpen) return;
    const firstWithEndpoints =
      collections.find((c) => workspaceEndpoints.some((ep) => ep.collection_id === c.id)) ||
      collections[0];
    const nextColId = firstWithEndpoints?.id || '';
    setSelectedCollectionId(nextColId);
    const matching = workspaceEndpoints.filter((ep) => ep.collection_id === nextColId);
    setSelectedEndpointIds(new Set(matching.slice(0, 8).map((ep) => ep.id)));
  }, [isOpen, collections, workspaceEndpoints]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSelectCollection = (colId: string) => {
    setSelectedCollectionId(colId);
    const matching = workspaceEndpoints.filter((ep) => ep.collection_id === colId);
    setSelectedEndpointIds(new Set(matching.slice(0, 8).map((ep) => ep.id)));
  };

  const toggleEndpoint = (id: string) => {
    setSelectedEndpointIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const chosenEndpoints = collectionEndpoints.filter((ep) => selectedEndpointIds.has(ep.id));

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overlay-backdrop-enter"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-zinc-950 border border-zinc-800 rounded-[6px] shadow-2xl overflow-hidden flex flex-col overlay-modal-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="h-10 px-4 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/60">
          <div className="flex items-center gap-2">
            <Layers size={14} className="text-emerald-400" />
            <h3 className="text-xs font-semibold text-zinc-100">Create Workflow from Collection</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-200 p-0.5 rounded transition-colors"
            title="Close"
          >
            <X size={14} />
          </button>
        </div>

        {/* Body */}
        {collections.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-400 space-y-1">
            <Folder size={22} className="mx-auto text-zinc-600 mb-2" />
            <p className="text-zinc-200 font-medium">No collections in this workspace</p>
            <p className="text-zinc-500">Create a collection with requests first, then import them into a workflow.</p>
          </div>
        ) : (
          <div className="grid grid-cols-[180px_1fr] min-h-[280px] max-h-[420px] divide-x divide-zinc-800/80">
            {/* Collections list */}
            <div className="overflow-y-auto p-2 space-y-0.5 bg-zinc-950">
              {collections.map((col) => {
                const count = workspaceEndpoints.filter((e) => e.collection_id === col.id).length;
                const active = col.id === selectedCollectionId;
                return (
                  <button
                    key={col.id}
                    type="button"
                    onClick={() => handleSelectCollection(col.id)}
                    className={`w-full px-2.5 py-1.5 rounded-[4px] flex items-center justify-between gap-2 text-left text-xs transition-colors ${
                      active
                        ? 'bg-zinc-900 text-zinc-100 font-medium border border-zinc-750'
                        : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50 border border-transparent'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <Folder size={12} className={active ? 'text-primary' : 'text-zinc-500'} />
                      <span className="truncate">{col.name}</span>
                    </span>
                    <span className="text-[10px] font-mono text-zinc-500 tabular-nums">{count}</span>
                  </button>
                );
              })}
            </div>

            {/* Endpoints checklist */}
            <div className="flex flex-col min-h-0">
              <div className="px-3 py-1.5 border-b border-zinc-800/70 flex items-center justify-between text-[11px] bg-zinc-900/30">
                <span className="text-zinc-400">
                  {chosenEndpoints.length} of {collectionEndpoints.length} selected
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedEndpointIds(new Set(collectionEndpoints.map((e) => e.id)))}
                    className="text-primary hover:underline text-[10px]"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedEndpointIds(new Set())}
                    className="text-zinc-400 hover:text-zinc-200 text-[10px]"
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
                {collectionEndpoints.length === 0 ? (
                  <div className="py-10 text-center text-xs text-zinc-500">
                    No requests in this collection
                  </div>
                ) : (
                  collectionEndpoints.map((ep) => {
                    const checked = selectedEndpointIds.has(ep.id);
                    const method =
                      ep.protocol === 'http'
                        ? (ep.config?.method || 'GET').toUpperCase()
                        : ep.protocol.toUpperCase();
                    return (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() => toggleEndpoint(ep.id)}
                        className={`w-full px-2.5 py-1.5 rounded-[4px] flex items-center gap-2 text-xs text-left transition-colors ${
                          checked
                            ? 'bg-zinc-900 text-zinc-100 border border-zinc-800'
                            : 'text-zinc-400 hover:bg-zinc-900/50 border border-transparent'
                        }`}
                      >
                        <span
                          className={`w-3.5 h-3.5 rounded-[3px] border flex items-center justify-center flex-shrink-0 ${
                            checked
                              ? 'bg-primary border-primary text-zinc-950'
                              : 'border-zinc-700 bg-zinc-950'
                          }`}
                        >
                          {checked && <Check size={10} strokeWidth={3} />}
                        </span>
                        <span
                          className={`w-10 text-[10px] font-mono font-bold flex-shrink-0 ${
                            ep.protocol === 'http'
                              ? getHttpMethodColor(method)
                              : ep.protocol === 'fix'
                              ? 'text-blue-400'
                              : 'text-amber-400'
                          }`}
                        >
                          {method.slice(0, 5)}
                        </span>
                        <span className="truncate flex-1">{ep.name}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="px-4 py-2.5 border-t border-zinc-800 bg-zinc-900/40 flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={appendDisplay}
              onChange={(e) => setAppendDisplay(e.target.checked)}
              className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
            />
            <span>Append Display node at end</span>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-[4px] text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={chosenEndpoints.length === 0}
              onClick={() => {
                onImport(chosenEndpoints, appendDisplay);
                onClose();
              }}
              className="px-3 py-1.5 rounded-[4px] text-xs font-semibold bg-primary hover:bg-primary-hover text-zinc-950 disabled:opacity-40 transition-colors"
            >
              Generate Flow ({chosenEndpoints.length})
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
