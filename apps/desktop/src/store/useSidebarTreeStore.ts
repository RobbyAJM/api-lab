import { create } from 'zustand';
import type { CollectionFolder } from '@api-lab/api-types';
import { useAppStore } from './useAppStore';
import {
  INITIAL_TREE_EXPANSION,
  collapseAllNodes,
  planSidebarReveal,
  setNodesExpanded,
  toggleNodeExpanded,
  type TreeExpansionState,
} from '../utils/sidebarTree';

export interface SidebarSyncRequest {
  collectionId: string;
  kind: 'swagger' | 'reflection';
  folderId?: string;
}

interface SidebarTreeState {
  /** Expansion of collections/folders; lives here so remounts never reset it. */
  expansion: TreeExpansionState;
  /** Keyboard-selected item key (`kind:id`), target of F2. */
  selectedKey: string | null;
  /** Item currently in inline-rename mode. */
  renamingKey: string | null;
  /** Item that should scroll itself into view once rendered. */
  scrollTargetKey: string | null;
  /** Pending "Sync Swagger/Reflection" request for a collection (e.g. from a breadcrumb). */
  syncRequest: SidebarSyncRequest | null;

  toggleExpanded: (key: string) => void;
  setExpanded: (keys: readonly string[], expanded: boolean) => void;
  collapseAll: () => void;
  select: (key: string | null) => void;
  startRename: (key: string) => void;
  stopRename: () => void;
  clearScrollTarget: () => void;
  /** Selects an item and scrolls it into view once rendered. */
  focusItem: (key: string) => void;
  revealInSidebar: (
    collectionId: string,
    folders: readonly CollectionFolder[] | null | undefined,
    folderId?: string | null
  ) => void;
  requestSync: (request: SidebarSyncRequest) => void;
  clearSyncRequest: () => void;
}

/** Makes sure the Collections sidebar is visible (un-collapsed, on the collections tab). */
function ensureCollectionsSidebarVisible(): void {
  const app = useAppStore.getState();
  if (app.sidebarCollapsed || app.sidebarTab !== 'collections') {
    app.setSidebarTab('collections');
  }
}

export const useSidebarTreeStore = create<SidebarTreeState>((set) => ({
  expansion: INITIAL_TREE_EXPANSION,
  selectedKey: null,
  renamingKey: null,
  scrollTargetKey: null,
  syncRequest: null,

  toggleExpanded: (key) => set((s) => ({ expansion: toggleNodeExpanded(s.expansion, key) })),
  setExpanded: (keys, expanded) =>
    set((s) => {
      const next = setNodesExpanded(s.expansion, keys, expanded);
      return next === s.expansion ? s : { expansion: next };
    }),
  collapseAll: () => set({ expansion: collapseAllNodes() }),
  select: (key) => set((s) => (s.selectedKey === key ? s : { selectedKey: key })),
  startRename: (key) => set({ renamingKey: key, selectedKey: key }),
  stopRename: () => set({ renamingKey: null }),
  clearScrollTarget: () => set({ scrollTargetKey: null }),
  focusItem: (key) => set({ selectedKey: key, scrollTargetKey: key }),

  revealInSidebar: (collectionId, folders, folderId) => {
    ensureCollectionsSidebarVisible();
    const plan = planSidebarReveal(collectionId, folders, folderId);
    set((s) => ({
      expansion: setNodesExpanded(s.expansion, plan.expandKeys, true),
      selectedKey: plan.selectKey,
      scrollTargetKey: plan.selectKey,
    }));
    if (folderId) {
      // Transient highlight ring on the revealed folder.
      useAppStore.getState().revealFolder(folderId);
    }
  },

  requestSync: (request) => {
    ensureCollectionsSidebarVisible();
    set({ syncRequest: request });
  },
  clearSyncRequest: () => set({ syncRequest: null }),
}));
