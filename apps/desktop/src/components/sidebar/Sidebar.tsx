import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import appLogo from '../../assets/api-lab-logo.png';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import { Avatar } from '../common/Avatar';
import type {
  Collection,
  CollectionFolder,
  Endpoint,
  Environment,
  Protocol,
} from '@api-lab/api-types';
import {
  Folder,
  FolderSync,
  ChevronRight,
  ChevronDown,
  Plus,
  Trash2,
  Settings,
  Radio,
  ArrowDownUp,
  ArrowLeftRight,
  X,
  Shield,
  Edit2,
  Check,
  FolderPlus,
  ChevronsDownUp,
  Download,
  Upload,
  RefreshCw,
  Search,
  Copy,
} from 'lucide-react';
import { WorkflowSidebarPanel } from './WorkflowSidebarPanel';
import {
  computeSidebarWidth,
  LEFT_RAIL_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../../utils/sidebarLayout';
import { GenerateGrpcModal } from './GenerateGrpcModal';
import { GenerateSwaggerModal } from './GenerateSwaggerModal';
import { Select } from '../common/Select';
import { FloatingPortal } from '../common/FloatingPortal';
import { CollectionSettingsModal } from '../collections/CollectionSettingsModal';
import { SyncReflectionModal } from '../collections/SyncReflectionModal';
import { SyncSwaggerModal } from '../collections/SyncSwaggerModal';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';
import { Skeleton } from '../common/Skeleton';
import { closeAllContextMenus, CONTEXT_MENU_CLOSE_EVENT } from '../../utils/contextMenu';
import { getHttpMethodColor } from '../../utils/httpMethodUtils';
import {
  buildFolderTree,
  filterCollectionTree,
  isReflectionFolder,
  getFolderGrpcUrl,
  isSwaggerFolder,
  getFolderSwaggerUrl,
  canAddEndpointToFolder,
  getAncestorFolderIds,
  isCollectionHighlighted,
  type FolderTreeNode,
} from '../../utils/folderTree';
import {
  validateCollectionName,
  buildCreateCollectionPayload,
} from '../../utils/collectionCreation';
import {
  getStoredWorkspaceEnvironment,
  resolveWorkspaceEnvironment,
  NO_ENVIRONMENT_VALUE,
} from '../../utils/environmentDropdown';
import { defaultEndpointConfig } from '../../utils/endpointDefaults';
import { formatVersionLabel, formatVersionTooltip } from '../../utils/appVersion';
import { useClientVersion, useServerVersion } from '../../hooks/useAppVersion';
import {
  getCollectionRowClasses,
  getCollectionLabelClasses,
  getTreeChevronClasses,
  getFolderRowClasses,
  getFolderGuideClasses,
  getEndpointRowClasses,
} from '../../utils/sidebarTreeStyles';
import {
  sidebarItemKey,
  parseSidebarItemKey,
  isNodeExpanded,
  isRenameShortcut,
  isTextEntryTarget,
  getSelectedRowClasses,
  buildDuplicateName,
  planDuplicatePlacement,
  buildDuplicateEndpointPayload,
} from '../../utils/sidebarTree';
import { useSidebarTreeStore } from '../../store/useSidebarTreeStore';
import { InlineRenameInput } from './InlineRenameInput';

// Stable empty defaults so memoized tree derivations don't recompute while loading.
const EMPTY_FOLDERS: CollectionFolder[] = [];
const EMPTY_ENDPOINTS: Endpoint[] = [];

export const Sidebar: React.FC = () => {
  const queryClient = useQueryClient();
  const {
    token,
    user,
    workspaces,
    activeWorkspaceId,
    activeEnvironmentId,
    setActiveEnvironmentId,
    sidebarTab,
    sidebarCollapsed,
    setImportModalOpen,
  } = useAppStore();

  const [searchQuery, setSearchQuery] = useState('');
  const collapseAll = useSidebarTreeStore((s) => s.collapseAll);
  const [isScrolling, setIsScrolling] = useState(false);

  // F2 renames the selected sidebar item (collections tab), unless typing somewhere.
  useEffect(() => {
    if (sidebarCollapsed || sidebarTab !== 'collections') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isRenameShortcut(e) || isTextEntryTarget(e.target as HTMLElement | null)) return;
      const { selectedKey, renamingKey, startRename } = useSidebarTreeStore.getState();
      const selected = parseSidebarItemKey(selectedKey);
      if (!selected || selected.kind === 'workflow' || renamingKey) return;
      e.preventDefault();
      startRename(selectedKey!);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sidebarCollapsed, sidebarTab]);
  const scrollTimeoutRef = useRef<any>(null);
  const clientVersion = useClientVersion();
  const { data: serverVersionInfo } = useServerVersion();

  const handleSidebarScroll = () => {
    setIsScrolling(true);
    if (scrollTimeoutRef.current) clearTimeout(scrollTimeoutRef.current);
    scrollTimeoutRef.current = setTimeout(() => setIsScrolling(false), 800);
  };

  // Resizable sidebar state (compensated for far-left activity rail)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = localStorage.getItem('api_lab_sidebar_width');
    return saved
      ? Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Number(saved)))
      : SIDEBAR_DEFAULT_WIDTH;
  });
  const asideRef = useRef<HTMLElement>(null);
  const isResizingRef = useRef(false);

  const startResizing = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizingRef.current = true;
    const asideLeft = asideRef.current?.getBoundingClientRect().left ?? LEFT_RAIL_WIDTH;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isResizingRef.current) return;
      setSidebarWidth(computeSidebarWidth(moveEvent.clientX, asideLeft));
    };

    const onMouseUp = () => {
      isResizingRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      setSidebarWidth((w) => {
        localStorage.setItem('api_lab_sidebar_width', String(w));
        return w;
      });
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, []);

  // 1. Fetch environments for active workspace
  const { data: environments = [] } = useQuery<Environment[]>({
    queryKey: ['environments', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest(`/workspaces/${activeWorkspaceId}/environments`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId,
  });

  // Auto-select and reconcile environment for active workspace
  useEffect(() => {
    if (!activeWorkspaceId || environments.length === 0) return;
    const stored = getStoredWorkspaceEnvironment(activeWorkspaceId);
    if (stored === NO_ENVIRONMENT_VALUE) {
      if (activeEnvironmentId !== null) {
        setActiveEnvironmentId(null);
      }
      return;
    }
    const resolved = resolveWorkspaceEnvironment(environments, stored);
    if (resolved && resolved !== activeEnvironmentId) {
      setActiveEnvironmentId(resolved);
    }
  }, [environments, activeWorkspaceId, activeEnvironmentId, setActiveEnvironmentId]);

  // 2. Fetch collections for active workspace
  const { data: collections = [], isLoading: isCollectionsQueryLoading } = useQuery<Collection[]>({
    queryKey: ['collections', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest(`/workspaces/${activeWorkspaceId}/collections`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId,
  });

  const isCollectionsLoading =
    (!!token && (!user || workspaces.length === 0)) ||
    (isCollectionsQueryLoading && collections.length === 0);

  // Delete Collection
  const [collectionToDelete, setCollectionToDelete] = useState<{ id: string; name: string } | null>(null);
  const deleteCollectionMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/collections/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['collections', activeWorkspaceId] });
      setCollectionToDelete(null);
    },
  });

  // Create Collection
  const [isCreatingCollection, setIsCreatingCollection] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState('');
  const [createCollectionError, setCreateCollectionError] = useState<string | null>(null);

  const createCollectionMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest(`/workspaces/${activeWorkspaceId}/collections`, {
        method: 'POST',
        body: JSON.stringify(buildCreateCollectionPayload(name)),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['collections', activeWorkspaceId] });
      setNewCollectionName('');
      setCreateCollectionError(null);
      setIsCreatingCollection(false);
    },
    onError: (err: any) => {
      setCreateCollectionError(err.message || 'Failed to create collection');
    },
  });

  const handleCreateCollection = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!activeWorkspaceId) return;
    const validation = validateCollectionName(newCollectionName);
    if (!validation.valid) {
      setCreateCollectionError(validation.error || 'Invalid collection name');
      return;
    }
    setCreateCollectionError(null);
    createCollectionMutation.mutate(validation.name);
  };

  if (sidebarCollapsed) {
    return null;
  }

  return (
    <aside
      ref={asideRef}
      style={{ width: `${sidebarWidth}px` }}
      className="relative bg-zinc-950 border-r border-zinc-800/60 flex flex-col h-full select-none text-zinc-300 flex-shrink-0"
    >
      {/* Brand & Active Section Header */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between bg-zinc-950 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <img src={appLogo} alt="API Lab" className="w-5 h-5 rounded object-contain flex-shrink-0" />
          <span className="font-semibold text-xs text-zinc-100 tracking-tight truncate">
            {sidebarTab === 'workflows' ? 'Workflows' : 'Collections'}
          </span>
        </div>
        <span
          className="text-[10px] font-mono text-zinc-500 font-medium tabular-nums flex-shrink-0"
          title={formatVersionTooltip(clientVersion, serverVersionInfo?.version)}
        >
          {formatVersionLabel(clientVersion)}
        </span>
      </div>

      {sidebarTab === 'workflows' ? (
        <WorkflowSidebarPanel
          isScrolling={isScrolling}
          onScroll={handleSidebarScroll}
        />
      ) : (
        <>
          {/* Collections Header with Search (Task 14) */}
      <div className="flex items-center justify-between px-2.5 pt-2 pb-1.5 gap-1.5 select-none">
        <div className="relative flex-1 flex items-center">
          <Search size={11} className="absolute left-2 text-zinc-500 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search collections, folders, requests..."
            className="w-full bg-zinc-900/70 hover:bg-zinc-900 border border-zinc-800/80 rounded pl-6 pr-5 py-1 text-[11px] text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-zinc-700"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-1.5 text-zinc-500 hover:text-zinc-300 p-0.5"
              title="Clear search"
            >
              <X size={10} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-0.5 text-zinc-400 flex-shrink-0">
          <button
            onClick={() => {
              setIsCreatingCollection((prev) => !prev);
              setNewCollectionName('');
              setCreateCollectionError(null);
            }}
            className="hover:text-zinc-200 p-1 rounded hover:bg-zinc-900 transition"
            title="New Collection"
          >
            <FolderPlus size={13} />
          </button>
          <button
            onClick={() => setImportModalOpen(true)}
            className="hover:text-zinc-200 p-1 rounded hover:bg-zinc-900 transition"
            title="Import"
          >
            <Download size={13} />
          </button>
          <button
            onClick={collapseAll}
            className="hover:text-zinc-200 p-1 rounded hover:bg-zinc-900 transition"
            title="Collapse All"
          >
            <ChevronsDownUp size={13} />
          </button>
        </div>
      </div>

      {/* Collections & Folders List (Task 12) */}
      <div
        onScroll={handleSidebarScroll}
        className={`sidebar-scroll-area flex-1 overflow-y-auto pl-2 pr-2 mr-1 space-y-1 min-h-0 ${
          isScrolling ? 'is-scrolling' : ''
        }`}
      >
        {isCreatingCollection && (
          <div className="p-1.5 pl-2 flex flex-col gap-1 bg-zinc-900/60 border border-zinc-800 rounded mb-1">
            <div className="flex items-center gap-1">
              <Folder size={12} className="text-zinc-400 flex-shrink-0" />
              <input
                type="text"
                value={newCollectionName}
                onChange={(e) => {
                  setNewCollectionName(e.target.value);
                  if (createCollectionError) setCreateCollectionError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreateCollection();
                  if (e.key === 'Escape') {
                    setIsCreatingCollection(false);
                    setNewCollectionName('');
                    setCreateCollectionError(null);
                  }
                }}
                placeholder="Collection name..."
                autoFocus
                className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-700"
              />
              <button
                type="button"
                onClick={() => handleCreateCollection()}
                disabled={!newCollectionName.trim() || createCollectionMutation.isPending}
                className="p-1 hover:text-emerald-400 text-zinc-400 disabled:opacity-40 transition"
                title="Save"
              >
                <Check size={12} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsCreatingCollection(false);
                  setNewCollectionName('');
                  setCreateCollectionError(null);
                }}
                className="p-1 hover:text-zinc-200 text-zinc-400 transition"
                title="Cancel"
              >
                <X size={12} />
              </button>
            </div>
            {createCollectionError && (
              <span className="text-[10px] text-red-400 font-mono pl-4">{createCollectionError}</span>
            )}
          </div>
        )}
        {isCollectionsLoading && collections.length === 0 ? (
          <div className="px-2.5 py-2 space-y-3" aria-busy="true" aria-label="Loading collections">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 py-0.5">
                <Skeleton className="w-3 h-3 rounded-sm" />
                <Skeleton className="w-28 h-3.5 rounded-sm" />
              </div>
              <div className="pl-4 space-y-1">
                <div className="flex items-center gap-2 py-0.5">
                  <Skeleton className="w-7 h-3 rounded-sm" />
                  <Skeleton className="w-24 h-3 rounded-sm" />
                </div>
                <div className="flex items-center gap-2 py-0.5">
                  <Skeleton className="w-7 h-3 rounded-sm" />
                  <Skeleton className="w-20 h-3 rounded-sm" />
                </div>
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 py-0.5">
                <Skeleton className="w-3 h-3 rounded-sm" />
                <Skeleton className="w-32 h-3.5 rounded-sm" />
              </div>
              <div className="pl-4 space-y-1">
                <div className="flex items-center gap-2 py-0.5">
                  <Skeleton className="w-3 h-3 rounded-sm" />
                  <Skeleton className="w-16 h-3 rounded-sm" />
                </div>
              </div>
            </div>
          </div>
        ) : (
          collections.map((coll) => (
            <CollectionNode
              key={coll.id}
              collection={coll}
              searchQuery={searchQuery}
              onDelete={setCollectionToDelete}
            />
          ))
        )}
      </div>
        </>
      )}

      {/* Footer / User Profile */}
      <div className="p-2 border-t border-zinc-800/60 flex items-center text-xs bg-zinc-950 flex-shrink-0">
        {!user ? (
          <div className="flex items-center gap-2 min-w-0 flex-1" aria-busy="true" aria-label="Loading user profile">
            <Skeleton className="w-6 h-6 rounded-full flex-shrink-0" />
            <div className="space-y-1">
              <Skeleton className="w-16 h-3 rounded-sm" />
              <Skeleton className="w-24 h-2.5 rounded-sm" />
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Avatar avatar={user.avatar} name={user.name} size={24} />
            <div className="truncate min-w-0">
              <div className="font-medium text-zinc-200 text-xs truncate leading-tight">{user.name}</div>
              <div className="text-[10px] text-zinc-500 font-mono truncate leading-tight">{user.email}</div>
            </div>
          </div>
        )}
      </div>

      {/* Horizontal Resizable Splitter Handle (Task 12) */}
      <div
        onMouseDown={startResizing}
        className="absolute top-0 right-0 bottom-0 w-1 cursor-col-resize hover:bg-zinc-700/80 active:bg-zinc-600 transition-colors z-20"
        title="Drag to resize sidebar width"
      />

      <ConfirmDeleteModal
        isOpen={!!collectionToDelete}
        type="collection"
        name={collectionToDelete?.name}
        isPending={deleteCollectionMutation.isPending}
        onConfirm={async () => {
          if (collectionToDelete) {
            await deleteCollectionMutation.mutateAsync(collectionToDelete.id);
          }
        }}
        onClose={() => setCollectionToDelete(null)}
      />
    </aside>
  );
};

// Shared hook: scroll a tree row into view when it becomes the reveal/focus target.
function useScrollIntoViewWhenTargeted(nodeKey: string, ref: React.RefObject<HTMLElement | null>) {
  const isScrollTarget = useSidebarTreeStore((s) => s.scrollTargetKey === nodeKey);
  useEffect(() => {
    if (!isScrollTarget) return;
    ref.current?.scrollIntoView({ block: 'nearest' });
    useSidebarTreeStore.getState().clearScrollTarget();
  }, [isScrollTarget, ref]);
}

// Shared hook: close a row's context menu on outside click / another menu opening.
function useCloseContextMenuOnOutside(isOpen: boolean, close: () => void) {
  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    window.addEventListener(CONTEXT_MENU_CLOSE_EVENT, close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', close);
      window.removeEventListener(CONTEXT_MENU_CLOSE_EVENT, close);
    };
  }, [isOpen, close]);
}

const menuItemClass =
  'w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2';
const menuDangerClass =
  'w-full px-3 py-1.5 text-left text-red-400 hover:bg-red-950/40 flex items-center gap-2';

function pointAnchor(pos: { x: number; y: number } | null) {
  return pos
    ? { left: pos.x, right: pos.x, top: pos.y, bottom: pos.y, width: 0, height: 0 }
    : null;
}

const RenameMenuItem: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <button onClick={onClick} className={menuItemClass}>
    <Edit2 size={12} className="text-zinc-400" />
    <span className="flex-1">Rename</span>
    <span className="text-[10px] font-mono text-zinc-500">F2</span>
  </button>
);

// Collection Node
interface CollectionNodeProps {
  collection: Collection;
  searchQuery: string;
  onDelete: (target: { id: string; name: string }) => void;
}

const CollectionNode = React.memo(function CollectionNode({
  collection,
  searchQuery,
  onDelete,
}: CollectionNodeProps) {
  const queryClient = useQueryClient();
  const nodeKey = sidebarItemKey('collection', collection.id);
  const rowRef = useRef<HTMLDivElement>(null);

  // Expansion/selection live in the sidebar tree store so remounts never reset them.
  const isOpen = useSidebarTreeStore((s) => isNodeExpanded(s.expansion, nodeKey));
  const isSelected = useSidebarTreeStore((s) => s.selectedKey === nodeKey);
  const isRenaming = useSidebarTreeStore((s) => s.renamingKey === nodeKey);
  const syncRequest = useSidebarTreeStore((s) =>
    s.syncRequest?.collectionId === collection.id ? s.syncRequest : null
  );
  useScrollIntoViewWhenTargeted(nodeKey, rowRef);

  const [showAddFolder, setShowAddFolder] = useState(false);
  const [showAddEndpoint, setShowAddEndpoint] = useState(false);
  const [showGrpcModal, setShowGrpcModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [syncTargetFolderId, setSyncTargetFolderId] = useState<string | undefined>(undefined);
  const [showSwaggerModal, setShowSwaggerModal] = useState(false);
  const [showSwaggerSyncModal, setShowSwaggerSyncModal] = useState(false);
  const [syncTargetSwaggerFolderId, setSyncTargetSwaggerFolderId] = useState<string | undefined>(undefined);

  // Right-click context menu state
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const closeContextMenu = useCallback(() => setContextMenuPos(null), []);
  useCloseContextMenuOnOutside(Boolean(contextMenuPos), closeContextMenu);

  const [folderName, setFolderName] = useState('');
  const [endpointName, setEndpointName] = useState('');
  const [endpointProtocol, setEndpointProtocol] = useState<
    'http' | 'grpc' | 'fix' | 'grpc_reflection' | 'swagger'
  >('http');

  // Narrow store subscriptions: rows must not re-render on unrelated app-store churn.
  const setExportTarget = useAppStore((s) => s.setExportTarget);
  const activeEnvironmentId = useAppStore((s) => s.activeEnvironmentId);
  const activeEndpointId = useAppStore((s) => s.activeEndpointId);
  const isCollHighlighted = useAppStore((s) => isCollectionHighlighted(collection.id, s.activeEndpoint));
  const activeFolderId = useAppStore((s) =>
    s.activeEndpoint?.collection_id === collection.id ? s.activeEndpoint.folder_id ?? null : null
  );
  const revealedFolderId = useAppStore((s) => s.revealedFolderId);

  // Fetch Folders
  const { data: folders = EMPTY_FOLDERS, isLoading: isFoldersLoading } = useQuery<CollectionFolder[]>({
    queryKey: ['folders', collection.id],
    queryFn: () => apiRequest(`/collections/${collection.id}/folders`),
  });

  // Fetch Endpoints
  const { data: endpoints = EMPTY_ENDPOINTS, isLoading: isEndpointsLoading } = useQuery<Endpoint[]>({
    queryKey: ['endpoints', collection.id],
    queryFn: () => apiRequest(`/collections/${collection.id}/endpoints`),
  });

  const containsRevealedFolder = Boolean(revealedFolderId && folders.some((f) => f.id === revealedFolderId));
  const highlightedFolderIds = useMemo(() => {
    const ids = isCollHighlighted ? getAncestorFolderIds(folders, activeFolderId) : new Set<string>();
    if (containsRevealedFolder && revealedFolderId) {
      for (const id of getAncestorFolderIds(folders, revealedFolderId)) {
        ids.add(id);
      }
    }
    return ids;
  }, [isCollHighlighted, folders, activeFolderId, containsRevealedFolder, revealedFolderId]);

  // Opening an endpoint expands its collection and ancestor folders (once per activation).
  const foldersLoaded = folders.length > 0;
  useEffect(() => {
    if (!isCollHighlighted) return;
    const keys = [nodeKey];
    for (const id of getAncestorFolderIds(folders, activeFolderId)) {
      keys.push(sidebarItemKey('folder', id));
    }
    useSidebarTreeStore.getState().setExpanded(keys, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCollHighlighted, activeEndpointId, foldersLoaded, nodeKey]);

  // Sync Swagger/Reflection requested from outside the sidebar (e.g. breadcrumb menu).
  useEffect(() => {
    if (!syncRequest) return;
    if (syncRequest.kind === 'swagger') {
      setSyncTargetSwaggerFolderId(syncRequest.folderId);
      setShowSwaggerSyncModal(true);
    } else {
      setSyncTargetFolderId(syncRequest.folderId);
      setShowSyncModal(true);
    }
    useSidebarTreeStore.getState().clearSyncRequest();
  }, [syncRequest]);

  const renameMutation = useMutation({
    mutationFn: (newName: string) =>
      apiRequest(`/collections/${collection.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: newName }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['collections'] });
    },
    onSettled: () => useSidebarTreeStore.getState().stopRename(),
  });

  const createFolderMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest(`/collections/${collection.id}/folders`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['folders', collection.id] });
      setFolderName('');
      setShowAddFolder(false);
    },
  });

  const createEndpointMutation = useMutation({
    mutationFn: (payload: { name: string; protocol: Protocol }) =>
      apiRequest(`/collections/${collection.id}/endpoints`, {
        method: 'POST',
        body: JSON.stringify({
          name: payload.name,
          protocol: payload.protocol,
          folder_id: null,
          config: defaultEndpointConfig(payload.protocol),
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['endpoints', collection.id] });
      setEndpointName('');
      setShowAddEndpoint(false);
    },
  });

  // Build recursive tree and apply search filter (memoized: stable node identities let
  // memoized folder/endpoint rows skip re-rendering).
  const fullTree = useMemo(() => buildFolderTree(folders, endpoints), [folders, endpoints]);
  const { filteredTree, matchedFolderIds } = useMemo(
    () => filterCollectionTree(fullTree, searchQuery),
    [fullTree, searchQuery]
  );
  const allFolderIds = useMemo(() => new Set(folders.map((f) => f.id)), [folders]);

  const onSyncReflection = useCallback((folderId: string) => {
    setSyncTargetFolderId(folderId);
    setShowSyncModal(true);
  }, []);
  const onSyncSwagger = useCallback((folderId: string) => {
    setSyncTargetSwaggerFolderId(folderId);
    setShowSwaggerSyncModal(true);
  }, []);

  const hasCollectionMatch =
    !searchQuery ||
    collection.name.toLowerCase().includes(searchQuery.trim().toLowerCase());

  const hasItems =
    filteredTree.rootEndpoints.length > 0 || filteredTree.rootFolders.length > 0;

  const isExpanded = searchQuery ? hasCollectionMatch || hasItems : isOpen;

  if (searchQuery && !hasCollectionMatch && !hasItems) {
    return null;
  }

  const visibleTree = hasCollectionMatch && searchQuery ? fullTree : filteredTree;
  const visibleExpandedFolderIds = hasCollectionMatch && searchQuery ? allFolderIds : matchedFolderIds;
  const expandCollection = () => useSidebarTreeStore.getState().setExpanded([nodeKey], true);

  return (
    <div
      className="relative"
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        closeAllContextMenus();
        useSidebarTreeStore.getState().select(nodeKey);
        setContextMenuPos({ x: e.clientX, y: e.clientY });
      }}
    >
      <div
        ref={rowRef}
        className={`${getCollectionRowClasses(isCollHighlighted)} ${getSelectedRowClasses(isSelected)}`}
      >
        {isRenaming ? (
          <div className="flex items-center gap-1 flex-1 py-0.5 min-w-0">
            <InlineRenameInput
              initialValue={collection.name}
              isPending={renameMutation.isPending}
              onCommit={(name) => renameMutation.mutate(name)}
              onCancel={() => useSidebarTreeStore.getState().stopRename()}
            />
          </div>
        ) : (
          <button
            onClick={() => {
              const tree = useSidebarTreeStore.getState();
              tree.select(nodeKey);
              tree.toggleExpanded(nodeKey);
            }}
            className="flex items-center gap-1.5 font-medium truncate flex-1 min-w-0 text-left py-0.5"
          >
            {isExpanded ? (
              <ChevronDown size={13} className={getTreeChevronClasses(isCollHighlighted)} />
            ) : (
              <ChevronRight size={13} className={getTreeChevronClasses(isCollHighlighted)} />
            )}
            <span className={getCollectionLabelClasses(isCollHighlighted)}>
              {collection.name}
            </span>
            {collection.settings?.auth && collection.settings.auth.auth_type !== 'none' && (
              <span title="Shared Auth configured">
                <Shield size={11} className="text-secondary flex-shrink-0" />
              </span>
            )}
          </button>
        )}

        <div className="hidden group-hover:flex items-center gap-0.5 flex-shrink-0 ml-1">
          <button
            onClick={() => setShowSettingsModal(true)}
            title="Collection Setting"
            className="p-1 hover:text-zinc-200 text-zinc-500"
          >
            <Settings size={12} />
          </button>
          <button
            onClick={() => setShowAddEndpoint(!showAddEndpoint)}
            title="Add Endpoint"
            className="p-1 hover:text-zinc-200 text-zinc-500"
          >
            <Plus size={12} />
          </button>
          <button
            onClick={() => setShowAddFolder(!showAddFolder)}
            title="Add Folder"
            className="p-1 hover:text-amber-400 text-zinc-500"
          >
            <Folder size={12} />
          </button>
          <button
            onClick={() => onDelete({ id: collection.id, name: collection.name })}
            title="Delete Collection"
            className="p-1 hover:text-red-400 text-zinc-500"
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {/* Right-click Context Menu */}
      <FloatingPortal
        isOpen={Boolean(contextMenuPos)}
        getAnchorRect={() => pointAnchor(contextMenuPos)}
        anchorKey={contextMenuPos ? `${contextMenuPos.x},${contextMenuPos.y}` : undefined}
        onClose={closeContextMenu}
        width={176}
        offset={0}
        role="menu"
        restoreFocusOnEscape={false}
        className="bg-zinc-900 border border-zinc-700 rounded-md shadow-xl py-1 text-xs select-none"
      >
        <RenameMenuItem
          onClick={() => {
            setContextMenuPos(null);
            useSidebarTreeStore.getState().startRename(nodeKey);
          }}
        />
        <button
          onClick={() => {
            setContextMenuPos(null);
            setShowSettingsModal(true);
          }}
          className={menuItemClass}
        >
          <Settings size={12} className="text-zinc-400" />
          <span>Setting</span>
        </button>
        <div className="h-px bg-zinc-800 my-1" />
        <button
          onClick={() => {
            setContextMenuPos(null);
            expandCollection();
            setShowAddEndpoint(true);
          }}
          className={menuItemClass}
        >
          <Plus size={12} className="text-zinc-400" />
          <span>Add Endpoint</span>
        </button>
        <button
          onClick={() => {
            setContextMenuPos(null);
            expandCollection();
            setShowAddFolder(true);
          }}
          className={menuItemClass}
        >
          <Folder size={12} className="text-amber-400" />
          <span>Add Folder</span>
        </button>
        <div className="h-px bg-zinc-800 my-1" />
        <button
          onClick={() => {
            setContextMenuPos(null);
            setExportTarget({ kind: 'collection', id: collection.id, name: collection.name });
          }}
          className={menuItemClass}
        >
          <Upload size={12} className="text-zinc-400" />
          <span>Export…</span>
        </button>
        <div className="h-px bg-zinc-800 my-1" />
        <button
          onClick={() => {
            setContextMenuPos(null);
            onDelete({ id: collection.id, name: collection.name });
          }}
          className={menuDangerClass}
        >
          <Trash2 size={12} />
          <span>Delete Collection</span>
        </button>
      </FloatingPortal>

      {showAddFolder && (
        <div className="p-1.5 pl-4 flex gap-1 bg-zinc-900/60 border-t border-zinc-800">
          <input
            type="text"
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            placeholder="Folder name"
            className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs"
          />
          <button
            onClick={() => folderName.trim() && createFolderMutation.mutate(folderName.trim())}
            className="bg-primary hover:bg-primary-hover px-2 rounded text-xs text-white"
          >
            +
          </button>
        </div>
      )}

      {showAddEndpoint && (
        <div className="p-1.5 pl-4 flex flex-col gap-1 bg-zinc-900/60 border-t border-zinc-800">
          <div className="flex gap-1 items-center">
            <Select
              value={endpointProtocol}
              onChange={(val) => {
                const p = val as 'http' | 'grpc' | 'fix' | 'grpc_reflection' | 'swagger';
                setEndpointProtocol(p);
                if (p === 'grpc_reflection') {
                  setShowGrpcModal(true);
                } else if (p === 'swagger') {
                  setShowSwaggerModal(true);
                }
              }}
              options={[
                { value: 'http', label: 'HTTP' },
                { value: 'grpc', label: 'gRPC' },
                { value: 'fix', label: 'FIX' },
                { value: 'grpc_reflection', label: 'Generate gRPC' },
                { value: 'swagger', label: 'Generate Swagger' },
              ]}
              size="xs"
              fontMono
              className="w-32 flex-shrink-0"
            />
            {endpointProtocol !== 'grpc_reflection' && endpointProtocol !== 'swagger' && (
              <input
                type="text"
                value={endpointName}
                onChange={(e) => setEndpointName(e.target.value)}
                placeholder="Endpoint name"
                className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs"
              />
            )}
            <button
              onClick={() => {
                if (endpointProtocol === 'grpc_reflection') {
                  setShowGrpcModal(true);
                } else if (endpointProtocol === 'swagger') {
                  setShowSwaggerModal(true);
                } else if (endpointName.trim()) {
                  createEndpointMutation.mutate({
                    name: endpointName.trim(),
                    protocol: endpointProtocol,
                  });
                }
              }}
              className="bg-primary hover:bg-primary-hover px-2 rounded text-xs text-white"
              title={
                endpointProtocol === 'grpc_reflection'
                  ? 'Generate gRPC'
                  : endpointProtocol === 'swagger'
                  ? 'Generate Swagger'
                  : 'Add Endpoint'
              }
            >
              +
            </button>
          </div>
        </div>
      )}

      {/* Generate gRPC Modal (Feature 3) */}
      <GenerateGrpcModal
        collectionId={collection.id}
        isOpen={showGrpcModal}
        onClose={() => {
          setShowGrpcModal(false);
          setShowAddEndpoint(false);
          setEndpointProtocol('http');
        }}
        activeEnvironmentId={activeEnvironmentId}
      />

      {/* Generate Swagger Modal */}
      <GenerateSwaggerModal
        collectionId={collection.id}
        isOpen={showSwaggerModal}
        onClose={() => {
          setShowSwaggerModal(false);
          setShowAddEndpoint(false);
          setEndpointProtocol('http');
        }}
        activeEnvironmentId={activeEnvironmentId}
      />

      {/* Collection Settings Modal (Feature 4) */}
      <CollectionSettingsModal
        collection={collection}
        isOpen={showSettingsModal}
        onClose={() => setShowSettingsModal(false)}
      />

      {/* Sync Reflection Modal (Feature 3) */}
      <SyncReflectionModal
        collection={collection}
        folders={folders}
        endpoints={endpoints}
        isOpen={showSyncModal}
        onClose={() => {
          setShowSyncModal(false);
          setSyncTargetFolderId(undefined);
        }}
        initialFolderId={syncTargetFolderId}
      />

      {/* Sync Swagger Modal */}
      <SyncSwaggerModal
        collection={collection}
        folders={folders}
        endpoints={endpoints}
        isOpen={showSwaggerSyncModal}
        onClose={() => {
          setShowSwaggerSyncModal(false);
          setSyncTargetSwaggerFolderId(undefined);
        }}
        initialFolderId={syncTargetSwaggerFolderId}
      />

      {/* Recursive Multi-Level Tree Rendering (Feature 2) */}
      {isExpanded && (
        <div className="pl-3 pb-1 space-y-0.5">
          {(isFoldersLoading || isEndpointsLoading) && folders.length === 0 && endpoints.length === 0 ? (
            <div className="pl-3 py-1 space-y-1.5" aria-busy="true" aria-label="Loading contents">
              <div className="flex items-center gap-2 py-0.5">
                <Skeleton className="w-3 h-3 rounded-sm" />
                <Skeleton className="w-20 h-3 rounded-sm" />
              </div>
              <div className="flex items-center gap-2 py-0.5">
                <Skeleton className="w-7 h-3 rounded-sm" />
                <Skeleton className="w-28 h-3 rounded-sm" />
              </div>
            </div>
          ) : (
            <>
              {/* Direct Collection Endpoints */}
              {visibleTree.rootEndpoints.map((endpoint) => (
                <EndpointItem key={endpoint.id} endpoint={endpoint} />
              ))}

              {/* Direct Collection Endpoints skeleton */}
              {isEndpointsLoading && endpoints.length === 0 && visibleTree.rootFolders.length === 0 && (
                <div className="flex items-center gap-2 py-1 px-1" aria-busy="true" aria-label="Loading endpoints">
                  <Skeleton className="w-6 h-3 rounded-sm" />
                  <Skeleton className="w-24 h-3 rounded-sm" />
                </div>
              )}

              {/* Root Folders and their recursive children */}
              {visibleTree.rootFolders.map((node) => (
                <FolderTreeNodeComponent
                  key={node.folder.id}
                  node={node}
                  collectionId={collection.id}
                  collectionSettings={collection.settings}
                  expandedFolderIds={visibleExpandedFolderIds}
                  highlightedFolderIds={highlightedFolderIds}
                  level={0}
                  isEndpointsLoading={isEndpointsLoading && endpoints.length === 0}
                  onSyncReflection={onSyncReflection}
                  onSyncSwagger={onSyncSwagger}
                />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
});

// Recursive Folder Tree Node Component (Feature 2)
interface FolderTreeNodeProps {
  node: FolderTreeNode;
  collectionId: string;
  collectionSettings?: Record<string, any>;
  expandedFolderIds: Set<string>;
  highlightedFolderIds?: Set<string>;
  level?: number;
  isEndpointsLoading?: boolean;
  onSyncReflection?: (folderId: string) => void;
  onSyncSwagger?: (folderId: string) => void;
  parentCanAddEndpoint?: boolean;
}

const FolderTreeNodeComponent = React.memo(function FolderTreeNodeComponent({
  node,
  collectionId,
  collectionSettings,
  expandedFolderIds,
  highlightedFolderIds,
  level = 0,
  isEndpointsLoading = false,
  onSyncReflection,
  onSyncSwagger,
  parentCanAddEndpoint = true,
}: FolderTreeNodeProps) {
  const queryClient = useQueryClient();
  const openReflectionSettingsModal = useAppStore((s) => s.openReflectionSettingsModal);
  const openSwaggerSettingsModal = useAppStore((s) => s.openSwaggerSettingsModal);
  const openFolderSettingsModal = useAppStore((s) => s.openFolderSettingsModal);
  const setExportTarget = useAppStore((s) => s.setExportTarget);
  const clearRevealedFolder = useAppStore((s) => s.clearRevealedFolder);
  const isTargetRevealed = useAppStore((s) => s.revealedFolderId === node.folder.id);
  const nodeKey = sidebarItemKey('folder', node.folder.id);
  const folderRowRef = useRef<HTMLDivElement>(null);
  // Expansion state survives remounts (no mount-expanded-then-collapse flash).
  const isOpen = useSidebarTreeStore((s) => isNodeExpanded(s.expansion, nodeKey));
  const isSelected = useSidebarTreeStore((s) => s.selectedKey === nodeKey);
  const isRenaming = useSidebarTreeStore((s) => s.renamingKey === nodeKey);
  useScrollIntoViewWhenTargeted(nodeKey, folderRowRef);
  const [showAddSubFolder, setShowAddSubFolder] = useState(false);
  const [showAddSubEndpoint, setShowAddSubEndpoint] = useState(false);
  const [subFolderName, setSubFolderName] = useState('');
  const [subEndpointName, setSubEndpointName] = useState('');
  const [subEndpointProtocol, setSubEndpointProtocol] = useState<Protocol>('http');
  const [folderContextMenuPos, setFolderContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const closeFolderContextMenu = useCallback(() => setFolderContextMenuPos(null), []);
  useCloseContextMenuOnOutside(Boolean(folderContextMenuPos), closeFolderContextMenu);

  const isFolderHighlighted = Boolean(highlightedFolderIds?.has(node.folder.id));
  const isAutoExpanded = expandedFolderIds.has(node.folder.id) || isOpen;
  const isReflection = isReflectionFolder(node.folder, collectionSettings);
  const grpcUrl = getFolderGrpcUrl(node.folder, collectionSettings);
  const isSwagger = isSwaggerFolder(node.folder, collectionSettings);
  const swaggerUrl = getFolderSwaggerUrl(node.folder, collectionSettings);
  const canAddEndpoint = parentCanAddEndpoint && canAddEndpointToFolder(node.folder, collectionSettings);
  const expandFolder = () => useSidebarTreeStore.getState().setExpanded([nodeKey], true);
  // A <button> cannot host the rename <input>; swap to a plain row while renaming.
  const FolderRowTag: React.ElementType = isRenaming ? 'div' : 'button';

  // Transient reveal highlight (ring) clears itself after a moment.
  useEffect(() => {
    if (!isTargetRevealed) return;
    const timer = setTimeout(() => clearRevealedFolder(), 2000);
    return () => clearTimeout(timer);
  }, [isTargetRevealed, clearRevealedFolder]);

  const renameFolderMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest(`/folders/${node.folder.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['folders', collectionId] });
    },
    onSettled: () => useSidebarTreeStore.getState().stopRename(),
  });

  const createSubFolderMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest(`/collections/${collectionId}/folders`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          parent_folder_id: node.folder.id,
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['folders', collectionId] });
      setSubFolderName('');
      setShowAddSubFolder(false);
    },
  });

  const createSubEndpointMutation = useMutation({
    mutationFn: (payload: { name: string; protocol: Protocol }) =>
      apiRequest(`/collections/${collectionId}/endpoints`, {
        method: 'POST',
        body: JSON.stringify({
          name: payload.name,
          protocol: payload.protocol,
          folder_id: node.folder.id,
          config: defaultEndpointConfig(payload.protocol),
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['endpoints', collectionId] });
      setSubEndpointName('');
      setShowAddSubEndpoint(false);
    },
  });

  const [showDeleteFolderModal, setShowDeleteFolderModal] = useState(false);

  const deleteFolderMutation = useMutation({
    mutationFn: () =>
      apiRequest(`/folders/${node.folder.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['folders', collectionId] });
      queryClient.invalidateQueries({ queryKey: ['endpoints', collectionId] });
      setShowDeleteFolderModal(false);
    },
  });

  return (
    <div
      className="pl-1 relative"
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        closeAllContextMenus();
        useSidebarTreeStore.getState().select(nodeKey);
        setFolderContextMenuPos({ x: e.clientX, y: e.clientY });
      }}
    >
      <div
        ref={folderRowRef}
        className={`${getFolderRowClasses({
          isHighlighted: isFolderHighlighted,
          isTargetRevealed,
        })} ${isTargetRevealed ? '' : getSelectedRowClasses(isSelected)}`}
      >
        <FolderRowTag
          onClick={() => {
            if (isRenaming) return;
            const tree = useSidebarTreeStore.getState();
            tree.select(nodeKey);
            tree.toggleExpanded(nodeKey);
          }}
          className="flex items-center gap-1.5 truncate flex-1 min-w-0 text-left"
        >
          {isAutoExpanded ? (
            <ChevronDown size={12} className={getTreeChevronClasses(isFolderHighlighted)} />
          ) : (
            <ChevronRight size={12} className={getTreeChevronClasses(isFolderHighlighted)} />
          )}
          {isReflection ? (
            <span
              title={`gRPC Reflection Folder (${grpcUrl || 'configured'})`}
              className="flex items-center"
            >
              <FolderSync size={13} className="text-secondary flex-shrink-0" />
            </span>
          ) : isSwagger ? (
            <span
              title={`Swagger Folder (${swaggerUrl || 'configured'})`}
              className="flex items-center"
            >
              <FolderSync size={13} className="text-emerald-400 flex-shrink-0" />
            </span>
          ) : (
            <Folder
              size={13}
              className={`${isFolderHighlighted ? 'text-amber-300' : 'text-amber-400/80'} flex-shrink-0`}
            />
          )}
          {isRenaming ? (
            <InlineRenameInput
              initialValue={node.folder.name}
              isPending={renameFolderMutation.isPending}
              onCommit={(name) => renameFolderMutation.mutate(name)}
              onCancel={() => useSidebarTreeStore.getState().stopRename()}
            />
          ) : (
            <span className="truncate">{node.folder.name}</span>
          )}
        </FolderRowTag>

        <div className="hidden group-hover:flex items-center gap-0.5 flex-shrink-0 ml-1">
          {canAddEndpoint && (
            <button
              onClick={() => setShowAddSubEndpoint(!showAddSubEndpoint)}
              title="Add Endpoint in this folder"
              className="p-0.5 hover:text-zinc-200 text-zinc-500"
            >
              <Plus size={11} />
            </button>
          )}
          <button
            onClick={() => setShowAddSubFolder(!showAddSubFolder)}
            title="Add Subfolder"
            className="p-0.5 hover:text-amber-400 text-zinc-500"
          >
            <Folder size={11} />
          </button>
          <button
            onClick={() => setShowDeleteFolderModal(true)}
            title="Delete Folder"
            className="p-0.5 hover:text-red-400 text-zinc-500"
          >
            <Trash2 size={11} />
          </button>
        </div>
      </div>

      {/* Right-click Context Menu */}
      <FloatingPortal
        isOpen={Boolean(folderContextMenuPos)}
        getAnchorRect={() =>
          folderContextMenuPos
            ? {
                left: folderContextMenuPos.x,
                right: folderContextMenuPos.x,
                top: folderContextMenuPos.y,
                bottom: folderContextMenuPos.y,
                width: 0,
                height: 0,
              }
            : null
        }
        anchorKey={
          folderContextMenuPos
            ? `${folderContextMenuPos.x},${folderContextMenuPos.y}`
            : undefined
        }
        onClose={closeFolderContextMenu}
        width={176}
        offset={0}
        role="menu"
        restoreFocusOnEscape={false}
        className="bg-zinc-900 border border-zinc-700 rounded-md shadow-xl py-1 text-xs select-none"
      >
        <RenameMenuItem
          onClick={() => {
            setFolderContextMenuPos(null);
            useSidebarTreeStore.getState().startRename(nodeKey);
          }}
        />
        <div className="h-px bg-zinc-800 my-1" />
        {isReflection && (
          <>
            {onSyncReflection && (
              <button
                onClick={() => {
                  setFolderContextMenuPos(null);
                  onSyncReflection(node.folder.id);
                }}
                className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
              >
                <RefreshCw size={12} className="text-secondary" />
                <span>Sync Reflection</span>
              </button>
            )}
            <button
              onClick={() => {
                setFolderContextMenuPos(null);
                openReflectionSettingsModal(node.folder.id, collectionId);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              <Settings size={12} className="text-zinc-400" />
              <span>Settings</span>
            </button>
            <div className="h-px bg-zinc-800 my-1" />
          </>
        )}
        {isSwagger && (
          <>
            {onSyncSwagger && (
              <button
                onClick={() => {
                  setFolderContextMenuPos(null);
                  onSyncSwagger(node.folder.id);
                }}
                className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
              >
                <RefreshCw size={12} className="text-emerald-400" />
                <span>Sync Swagger</span>
              </button>
            )}
            <button
              onClick={() => {
                setFolderContextMenuPos(null);
                openSwaggerSettingsModal(node.folder.id, collectionId);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              <Settings size={12} className="text-zinc-400" />
              <span>Settings</span>
            </button>
            <div className="h-px bg-zinc-800 my-1" />
          </>
        )}
        {!isReflection && !isSwagger && (
          <>
            <button
              onClick={() => {
                setFolderContextMenuPos(null);
                openFolderSettingsModal(node.folder.id, collectionId);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              <Settings size={12} className="text-zinc-400" />
              <span>Settings</span>
            </button>
            <div className="h-px bg-zinc-800 my-1" />
          </>
        )}
        {canAddEndpoint && (
          <button
            onClick={() => {
              setFolderContextMenuPos(null);
              expandFolder();
              setShowAddSubEndpoint(true);
            }}
            className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
          >
            <Plus size={12} className="text-zinc-400" />
            <span>Add Endpoint</span>
          </button>
        )}
        <button
          onClick={() => {
            setFolderContextMenuPos(null);
            expandFolder();
            setShowAddSubFolder(true);
          }}
          className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
        >
          <Folder size={12} className="text-amber-400" />
          <span>Add Subfolder</span>
        </button>
        <div className="h-px bg-zinc-800 my-1" />
        <button
          onClick={() => {
            setFolderContextMenuPos(null);
            setExportTarget({ kind: 'collection', id: collectionId, name: node.folder.name, folderId: node.folder.id });
          }}
          className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
        >
          <Upload size={12} className="text-zinc-400" />
          <span>Export…</span>
        </button>
        <div className="h-px bg-zinc-800 my-1" />
        <button
          onClick={() => {
            setFolderContextMenuPos(null);
            setShowDeleteFolderModal(true);
          }}
          className="w-full px-3 py-1.5 text-left text-red-400 hover:bg-red-950/40 flex items-center gap-2"
        >
          <Trash2 size={12} />
          <span>Delete Folder</span>
        </button>
      </FloatingPortal>

      {showAddSubFolder && (
        <div className="p-1 pl-4 flex gap-1 bg-zinc-900/60 border-t border-zinc-800 my-1 rounded">
          <input
            type="text"
            value={subFolderName}
            onChange={(e) => setSubFolderName(e.target.value)}
            placeholder="Subfolder name"
            className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs"
          />
          <button
            onClick={() => subFolderName.trim() && createSubFolderMutation.mutate(subFolderName.trim())}
            className="bg-primary hover:bg-primary-hover px-2 rounded text-xs text-white"
          >
            +
          </button>
        </div>
      )}

      {showAddSubEndpoint && (
        <div className="p-1 pl-4 flex gap-1 items-center bg-zinc-900/60 border-t border-zinc-800 my-1 rounded">
          <Select
            value={subEndpointProtocol}
            onChange={(val) => setSubEndpointProtocol(val as Protocol)}
            options={[
              { value: 'http', label: 'HTTP' },
              { value: 'grpc', label: 'gRPC' },
              { value: 'fix', label: 'FIX' },
            ]}
            size="xs"
            fontMono
            className="w-24 flex-shrink-0"
          />
          <input
            type="text"
            value={subEndpointName}
            onChange={(e) => setSubEndpointName(e.target.value)}
            placeholder="Endpoint name"
            className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs"
          />
          <button
            onClick={() =>
              subEndpointName.trim() &&
              createSubEndpointMutation.mutate({
                name: subEndpointName.trim(),
                protocol: subEndpointProtocol,
              })
            }
            className="bg-primary hover:bg-primary-hover px-2 rounded text-xs text-white"
          >
            +
          </button>
        </div>
      )}

      {isAutoExpanded && (
        <div
          className={getFolderGuideClasses({
            isHighlighted: isFolderHighlighted,
            isTargetRevealed,
          })}
        >
          {/* Skeleton while endpoints in folder are loading */}
          {isEndpointsLoading && node.endpoints.length === 0 && node.children.length === 0 && (
            <div className="flex items-center gap-2 py-1 px-0.5" aria-busy="true" aria-label="Loading endpoints">
              <Skeleton className="w-6 h-3 rounded-sm" />
              <Skeleton className="w-20 h-3 rounded-sm" />
            </div>
          )}

          {/* Child Endpoints */}
          {node.endpoints.map((ep) => (
            <EndpointItem key={ep.id} endpoint={ep} />
          ))}

          {/* Recursive Child Folders */}
          {node.children.map((childNode) => (
            <FolderTreeNodeComponent
              key={childNode.folder.id}
              node={childNode}
              collectionId={collectionId}
              collectionSettings={collectionSettings}
              expandedFolderIds={expandedFolderIds}
              highlightedFolderIds={highlightedFolderIds}
              level={level + 1}
              isEndpointsLoading={isEndpointsLoading}
              onSyncReflection={onSyncReflection}
              onSyncSwagger={onSyncSwagger}
              parentCanAddEndpoint={canAddEndpoint}
            />
          ))}
        </div>
      )}

      <ConfirmDeleteModal
        isOpen={showDeleteFolderModal}
        type="folder"
        name={node.folder.name}
        isPending={deleteFolderMutation.isPending}
        onConfirm={async () => {
          await deleteFolderMutation.mutateAsync();
        }}
        onClose={() => setShowDeleteFolderModal(false)}
      />
    </div>
  );
});

// Individual Endpoint item with 3 gRPC stream icons & delete action
const EndpointItem = React.memo(function EndpointItem({ endpoint }: { endpoint: Endpoint }) {
  const queryClient = useQueryClient();
  const isActive = useAppStore((s) => s.activeEndpointId === endpoint.id);
  const setActiveEndpoint = useAppStore((s) => s.setActiveEndpoint);
  const closeEndpoint = useAppStore((s) => s.closeEndpoint);
  const syncOpenEndpoints = useAppStore((s) => s.syncOpenEndpoints);
  const nodeKey = sidebarItemKey('endpoint', endpoint.id);
  const rowRef = useRef<HTMLDivElement>(null);
  const isSelected = useSidebarTreeStore((s) => s.selectedKey === nodeKey);
  const isRenaming = useSidebarTreeStore((s) => s.renamingKey === nodeKey);
  useScrollIntoViewWhenTargeted(nodeKey, rowRef);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const closeContextMenu = useCallback(() => setContextMenuPos(null), []);
  useCloseContextMenuOnOutside(Boolean(contextMenuPos), closeContextMenu);

  const openEndpoint = (target: Endpoint) => {
    setActiveEndpoint(target);
    localStorage.setItem('api_lab_active_endpoint_id', target.id);
  };

  const deleteEndpointMutation = useMutation({
    mutationFn: () => apiRequest(`/endpoints/${endpoint.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['endpoints', endpoint.collection_id] });
      closeEndpoint(endpoint.id, { skipFixConfirmation: true });
      setShowDeleteModal(false);
    },
  });

  const renameEndpointMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest<Endpoint>(`/endpoints/${endpoint.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Endpoint[]>(['endpoints', endpoint.collection_id], (prev) =>
        prev?.map((ep) => (ep.id === updated.id ? updated : ep))
      );
      syncOpenEndpoints([updated]);
      queryClient.invalidateQueries({ queryKey: ['endpoints', endpoint.collection_id] });
    },
    onSettled: () => useSidebarTreeStore.getState().stopRename(),
  });

  // Duplicate: same parent, unique "(copy)" name, placed right after the original.
  const duplicateEndpointMutation = useMutation({
    mutationFn: async () => {
      const all =
        queryClient.getQueryData<Endpoint[]>(['endpoints', endpoint.collection_id]) ?? [endpoint];
      const parentId = endpoint.folder_id ?? null;
      const siblings = all.filter((ep) => (ep.folder_id ?? null) === parentId);
      const name = buildDuplicateName(endpoint.name, siblings.map((ep) => ep.name));
      const plan = planDuplicatePlacement(siblings, endpoint.id, name);
      let created = await apiRequest<Endpoint>(`/collections/${endpoint.collection_id}/endpoints`, {
        method: 'POST',
        body: JSON.stringify(buildDuplicateEndpointPayload(endpoint, name)),
      });
      const shifted: Endpoint[] = [];
      for (const update of plan.siblingUpdates) {
        shifted.push(
          await apiRequest<Endpoint>(`/endpoints/${update.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ sort_order: update.sort_order }),
          })
        );
      }
      if (created.sort_order !== plan.sortOrder) {
        created = await apiRequest<Endpoint>(`/endpoints/${created.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ sort_order: plan.sortOrder }),
        });
      }
      return { created, shifted };
    },
    onSuccess: async ({ created, shifted }) => {
      if (shifted.length > 0) syncOpenEndpoints(shifted);
      await queryClient.invalidateQueries({ queryKey: ['endpoints', endpoint.collection_id] });
      openEndpoint(created);
      useSidebarTreeStore.getState().focusItem(sidebarItemKey('endpoint', created.id));
    },
  });

  const method = endpoint.protocol === 'http' ? endpoint.config?.method || 'GET' : 'gRPC';
  const streamType = endpoint.config?.stream_type || 'unary';
  const isFix = endpoint.protocol === 'fix';

  // Do not display summary in sidebar; show clean operation name or path
  const summary = endpoint.config?.summary || endpoint.config?.specification?.summary;
  let displayName = endpoint.name;
  if (
    (summary && displayName === summary) ||
    (endpoint.config?.specification && displayName.includes(' ') && endpoint.config?.url)
  ) {
    if (endpoint.config?.url) {
      try {
        displayName = new URL(endpoint.config.url).pathname;
      } catch {
        displayName = endpoint.config.url.split('?')[0].replace(/^https?:\/\/[^\/]+/, '') || endpoint.name;
      }
    }
  }

  return (
    <div
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        closeAllContextMenus();
        useSidebarTreeStore.getState().select(nodeKey);
        setContextMenuPos({ x: e.clientX, y: e.clientY });
      }}
      className="relative group"
    >
      <div
        ref={rowRef}
        draggable={!isRenaming}
        onDragStart={(e) => {
          e.dataTransfer.setData(
            'application/api-lab-endpoint',
            JSON.stringify({ id: endpoint.id, name: endpoint.name, protocol: endpoint.protocol })
          );
          e.dataTransfer.effectAllowed = 'copy';
        }}
        onClick={() => {
          if (isRenaming) return;
          openEndpoint(endpoint);
          useSidebarTreeStore.getState().select(nodeKey);
        }}
        className={`${getEndpointRowClasses(isActive)} ${isActive ? '' : getSelectedRowClasses(isSelected)}`}
      >
        <div className="flex items-center gap-2 truncate flex-1 min-w-0">
          {isFix ? (
            <span
              title={`FIX session (${endpoint.config?.begin_string || 'FIX.4.4'})`}
              className="w-7 flex-shrink-0 text-[9px] font-mono font-bold text-blue-300 text-left"
            >
              FIX
            </span>
          ) : endpoint.protocol === 'http' ? (
            <span
              className={`w-7 text-[9px] font-mono font-bold flex-shrink-0 text-left ${getHttpMethodColor(
                method
              )}`}
            >
              {method.slice(0, 4)}
            </span>
          ) : streamType === 'bidi_stream' ? (
            <span
              title="gRPC Bidirectional Stream"
              className="w-4 h-4 flex items-center justify-center flex-shrink-0 text-amber-400"
            >
              <ArrowLeftRight size={11} />
            </span>
          ) : streamType === 'omni_stream' ? (
            <span
              title="gRPC Stream"
              className="w-4 h-4 flex items-center justify-center flex-shrink-0 text-amber-400"
            >
              <ArrowDownUp size={11} />
            </span>
          ) : (
            <span
              title="gRPC Unary Call"
              className="w-4 h-4 flex items-center justify-center flex-shrink-0 text-zinc-500 group-hover:text-zinc-400"
            >
              <Radio size={11} />
            </span>
          )}
          {isRenaming ? (
            <InlineRenameInput
              initialValue={endpoint.name}
              isPending={renameEndpointMutation.isPending}
              onCommit={(name) => renameEndpointMutation.mutate(name)}
              onCancel={() => useSidebarTreeStore.getState().stopRename()}
            />
          ) : (
            <span className="truncate">{displayName}</span>
          )}
        </div>

        <div className="hidden group-hover:flex items-center flex-shrink-0 ml-1">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setShowDeleteModal(true);
            }}
            title="Delete"
            className="p-0.5 hover:text-red-400 text-zinc-400 transition"
          >
            <Trash2 size={11} />
          </button>
        </div>
      </div>

      {/* Right-click Context Menu */}
      <FloatingPortal
        isOpen={Boolean(contextMenuPos)}
        getAnchorRect={() => pointAnchor(contextMenuPos)}
        anchorKey={contextMenuPos ? `${contextMenuPos.x},${contextMenuPos.y}` : undefined}
        onClose={closeContextMenu}
        width={160}
        offset={0}
        role="menu"
        restoreFocusOnEscape={false}
        className="bg-zinc-900 border border-zinc-700 rounded-md shadow-xl py-1 text-xs select-none"
      >
        <RenameMenuItem
          onClick={() => {
            setContextMenuPos(null);
            useSidebarTreeStore.getState().startRename(nodeKey);
          }}
        />
        <button
          onClick={() => {
            setContextMenuPos(null);
            duplicateEndpointMutation.mutate();
          }}
          disabled={duplicateEndpointMutation.isPending}
          className={`${menuItemClass} disabled:opacity-50`}
        >
          <Copy size={12} className="text-zinc-400" />
          <span>Duplicate</span>
        </button>
        <div className="h-px bg-zinc-800 my-1" />
        <button
          onClick={() => {
            setContextMenuPos(null);
            setShowDeleteModal(true);
          }}
          className={menuDangerClass}
        >
          <Trash2 size={12} />
          <span>Delete</span>
        </button>
      </FloatingPortal>

      <ConfirmDeleteModal
        isOpen={showDeleteModal}
        type="endpoint"
        name={endpoint.name}
        isPending={deleteEndpointMutation.isPending}
        onConfirm={() => deleteEndpointMutation.mutate()}
        onClose={() => setShowDeleteModal(false)}
      />
    </div>
  );
});
