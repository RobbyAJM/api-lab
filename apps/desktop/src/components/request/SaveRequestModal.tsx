import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Folder, FolderRoot, Save, X } from 'lucide-react';
import type { Collection, CollectionFolder, Endpoint } from '@api-lab/api-types';
import { apiRequest } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { Select } from '../common/Select';
import {
  buildCreateEndpointPayload,
  flattenFolderOptions,
  resolveDefaultSaveTarget,
  validateSaveRequest,
  type SaveTarget,
} from '../../utils/untitledRequest';

const LAST_SAVE_TARGET_KEY = 'api_lab_last_save_target';

function readLastSaveTarget(): Partial<SaveTarget> | null {
  try {
    const raw = localStorage.getItem(LAST_SAVE_TARGET_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export interface SaveRequestModalProps {
  isOpen: boolean;
  initialName: string;
  /** Current editor config to persist with the new endpoint. */
  getConfig: () => Record<string, any>;
  onClose: () => void;
  onSaved: (endpoint: Endpoint) => void;
}

/** "Save request" dialog for untitled requests: pick collection (+ optional folder) and name. */
export const SaveRequestModal: React.FC<SaveRequestModalProps> = ({
  isOpen,
  initialName,
  getConfig,
  onClose,
  onSaved,
}) => {
  const queryClient = useQueryClient();
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);

  const [name, setName] = useState(initialName);
  const [collectionId, setCollectionId] = useState<string>('');
  const [folderId, setFolderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const { data: collections = [], isLoading: collectionsLoading } = useQuery<Collection[]>({
    queryKey: ['collections', activeWorkspaceId],
    queryFn: () => apiRequest<Collection[]>(`/workspaces/${activeWorkspaceId}/collections`),
    enabled: isOpen && !!activeWorkspaceId,
  });

  const { data: folders = [] } = useQuery<CollectionFolder[]>({
    queryKey: ['folders', collectionId],
    queryFn: () => apiRequest<CollectionFolder[]>(`/collections/${collectionId}/folders`),
    enabled: isOpen && !!collectionId,
  });

  const folderOptions = useMemo(() => flattenFolderOptions(folders), [folders]);

  // Reset form each time the dialog opens
  useEffect(() => {
    if (!isOpen) return;
    setName(initialName);
    setError(null);
    setSaving(false);
    setCollectionId('');
    setFolderId(null);
  }, [isOpen, initialName]);

  // Pick default target once collections are known
  useEffect(() => {
    if (!isOpen || collectionId || collections.length === 0) return;
    const last = readLastSaveTarget();
    const lastFolders = last?.collectionId
      ? queryClient.getQueryData<CollectionFolder[]>(['folders', last.collectionId]) || []
      : [];
    const target = resolveDefaultSaveTarget(collections, last, lastFolders);
    if (target) {
      setCollectionId(target.collectionId);
      setFolderId(target.folderId);
    }
  }, [isOpen, collections, collectionId, queryClient]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSave = async () => {
    const result = validateSaveRequest({ name, collectionId, folderId }, collections, folders);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const created = await apiRequest<Endpoint>(`/collections/${result.collectionId}/endpoints`, {
        method: 'POST',
        body: JSON.stringify(buildCreateEndpointPayload(result.name, result.folderId, getConfig())),
      });
      try {
        localStorage.setItem(
          LAST_SAVE_TARGET_KEY,
          JSON.stringify({ collectionId: result.collectionId, folderId: result.folderId })
        );
      } catch {
        // ignore storage errors
      }
      queryClient.invalidateQueries({ queryKey: ['endpoints', result.collectionId] });
      if (activeWorkspaceId) {
        queryClient.invalidateQueries({ queryKey: ['workspace_endpoints', activeWorkspaceId] });
      }
      onSaved(created);
    } catch (err: any) {
      setError(err?.message || 'Failed to save request');
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 font-sans overlay-backdrop-enter"
      onClick={onClose}
    >
      <form
        className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overlay-modal-enter"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <div className="flex items-center justify-between px-4 h-10 border-b border-zinc-800/80">
          <h3 className="text-sm font-semibold text-zinc-100">Save request</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-zinc-500 hover:text-zinc-200 rounded transition"
            title="Cancel (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        <div className="p-4 space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-zinc-400">Name</span>
            <input
              autoFocus
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              onFocus={(e) => e.currentTarget.select()}
              className="w-full h-8 px-2.5 bg-zinc-900 border border-zinc-800 focus:border-primary rounded text-xs text-zinc-100 outline-none"
              placeholder="Request name"
            />
          </label>

          <div className="space-y-1">
            <span className="block text-[11px] font-medium text-zinc-400">Collection</span>
            {collectionsLoading ? (
              <div className="h-8 flex items-center px-2.5 text-zinc-500 border border-zinc-800 rounded">Loading collections…</div>
            ) : collections.length === 0 ? (
              <div className="h-8 flex items-center px-2.5 text-zinc-400 border border-zinc-800 rounded">
                No collections yet. Create one in the sidebar first.
              </div>
            ) : (
              <Select
                value={collectionId}
                onChange={(next) => {
                  setCollectionId(next);
                  setFolderId(null);
                  setError(null);
                }}
                options={collections.map((c) => ({ value: c.id, label: c.name }))}
                placeholder="Choose a collection"
                className="w-full"
              />
            )}
          </div>

          {collectionId && (
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-zinc-400">
                Folder <span className="text-zinc-600 font-normal">(optional)</span>
              </span>
              <div
                role="listbox"
                aria-label="Folder"
                className="max-h-44 overflow-y-auto border border-zinc-800 rounded divide-y divide-zinc-900"
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={folderId === null}
                  onClick={() => setFolderId(null)}
                  className={`w-full flex items-center gap-2 px-2.5 h-7 text-left transition ${
                    folderId === null ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-900'
                  }`}
                >
                  <FolderRoot size={12} className="text-zinc-500 flex-shrink-0" />
                  <span>Collection root</span>
                </button>
                {folderOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={folderId === opt.id}
                    onClick={() => setFolderId(opt.id)}
                    title={opt.path}
                    style={{ paddingLeft: `${10 + opt.depth * 14}px` }}
                    className={`w-full flex items-center gap-2 pr-2.5 h-7 text-left transition ${
                      folderId === opt.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-900'
                    }`}
                  >
                    <Folder size={12} className="text-zinc-500 flex-shrink-0" />
                    <span className="truncate">{opt.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && <p className="text-[11px] text-red-400">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-zinc-800/80">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || collections.length === 0}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs bg-primary hover:bg-primary-hover text-white font-medium transition disabled:opacity-50"
          >
            <Save size={12} />
            <span>{saving ? 'Saving…' : 'Save'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
