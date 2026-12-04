import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import { isReflectionFolder, isSwaggerFolder } from './folderTree.ts';

/* -------------------------------------------------------------------------- */
/* Node keys                                                                  */
/* -------------------------------------------------------------------------- */

export type SidebarItemKind = 'collection' | 'folder' | 'endpoint' | 'workflow';

/** Stable, kind-prefixed key for any sidebar item (collections and folders share UUID space). */
export function sidebarItemKey(kind: SidebarItemKind, id: string): string {
  return `${kind}:${id}`;
}

export function parseSidebarItemKey(
  key: string | null | undefined
): { kind: SidebarItemKind; id: string } | null {
  if (!key) return null;
  const idx = key.indexOf(':');
  if (idx <= 0) return null;
  const kind = key.slice(0, idx);
  const id = key.slice(idx + 1);
  if (!id) return null;
  if (kind !== 'collection' && kind !== 'folder' && kind !== 'endpoint' && kind !== 'workflow') {
    return null;
  }
  return { kind, id };
}

/* -------------------------------------------------------------------------- */
/* Expansion state                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Expansion state for collections and folders, kept outside the components so it
 * survives unmount/remount. `defaultExpanded` applies to nodes without an explicit
 * override: "Collapse All" flips it to false and clears overrides in O(1), without
 * needing to know every folder id up front.
 */
export interface TreeExpansionState {
  defaultExpanded: boolean;
  overrides: Readonly<Record<string, boolean>>;
}

export const INITIAL_TREE_EXPANSION: TreeExpansionState = {
  defaultExpanded: true,
  overrides: {},
};

export function isNodeExpanded(state: TreeExpansionState, key: string): boolean {
  const override = state.overrides[key];
  return override === undefined ? state.defaultExpanded : override;
}

export function setNodesExpanded(
  state: TreeExpansionState,
  keys: readonly string[],
  expanded: boolean
): TreeExpansionState {
  let changed = false;
  const overrides: Record<string, boolean> = { ...state.overrides };
  for (const key of keys) {
    if (overrides[key] !== expanded) {
      overrides[key] = expanded;
      changed = true;
    }
  }
  return changed ? { defaultExpanded: state.defaultExpanded, overrides } : state;
}

export function toggleNodeExpanded(state: TreeExpansionState, key: string): TreeExpansionState {
  return setNodesExpanded(state, [key], !isNodeExpanded(state, key));
}

export function collapseAllNodes(): TreeExpansionState {
  return { defaultExpanded: false, overrides: {} };
}

/* -------------------------------------------------------------------------- */
/* Breadcrumb reveal                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Ordered folder ids from the root folder down to (and including) `folderId`.
 * Cycle-safe; stops at unknown parents.
 */
export function resolveFolderIdPath(
  folders: readonly CollectionFolder[] | null | undefined,
  folderId: string | null | undefined
): string[] {
  if (!folderId || !folders || folders.length === 0) return [];
  const byId = new Map<string, CollectionFolder>();
  for (const f of folders) byId.set(f.id, f);
  if (!byId.has(folderId)) return [];
  const path: string[] = [];
  const visited = new Set<string>();
  let curr: string | null | undefined = folderId;
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const node = byId.get(curr);
    if (!node) break;
    path.push(node.id);
    curr = node.parent_folder_id;
  }
  return path.reverse();
}

export interface SidebarRevealPlan {
  /** Node keys (collection, ancestor folders, the target folder) that must be expanded. */
  expandKeys: string[];
  /** Key of the item to select and scroll into view. */
  selectKey: string;
}

/**
 * Plans revealing a breadcrumb segment in the sidebar: every ancestor down to the
 * clicked folder (inclusive) is expanded so the folder's children are visible.
 * With no folder (collection segment) only the collection is expanded and selected.
 */
export function planSidebarReveal(
  collectionId: string,
  folders: readonly CollectionFolder[] | null | undefined,
  folderId?: string | null
): SidebarRevealPlan {
  const collectionKey = sidebarItemKey('collection', collectionId);
  const folderPath = resolveFolderIdPath(folders, folderId);
  const expandKeys = [collectionKey, ...folderPath.map((id) => sidebarItemKey('folder', id))];
  const selectKey =
    folderPath.length > 0
      ? sidebarItemKey('folder', folderPath[folderPath.length - 1])
      : collectionKey;
  return { expandKeys, selectKey };
}

/* -------------------------------------------------------------------------- */
/* Rename                                                                     */
/* -------------------------------------------------------------------------- */

export const MAX_ITEM_NAME_LENGTH = 200;

export type RenameValidation =
  | { ok: true; name: string; changed: boolean }
  | { ok: false; error: string };

/** Validates an inline rename. Empty names are rejected; unchanged names are a no-op. */
export function validateItemRename(value: string, currentName: string): RenameValidation {
  const name = (value ?? '').trim();
  if (!name) return { ok: false, error: 'Name cannot be empty' };
  if (name.length > MAX_ITEM_NAME_LENGTH) {
    return { ok: false, error: `Name must be ${MAX_ITEM_NAME_LENGTH} characters or fewer` };
  }
  return { ok: true, name, changed: name !== (currentName ?? '').trim() };
}

/** True for a bare F2 press (no modifiers). */
export function isRenameShortcut(e: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  return e.key === 'F2' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

/** True when keyboard focus is in a text-entry surface where F2 must not hijack input. */
export function isTextEntryTarget(
  target: { tagName?: string; isContentEditable?: boolean } | null | undefined
): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/* -------------------------------------------------------------------------- */
/* Duplicate                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Builds a unique duplicate name among siblings: `Login (copy)`, then
 * `Login (copy 2)`, `Login (copy 3)`… Duplicating a copy reuses its base name.
 */
export function buildDuplicateName(name: string, siblingNames: readonly string[]): string {
  const trimmed = (name || '').trim() || 'Untitled';
  const base = trimmed.replace(/\s\(copy(?: \d+)?\)$/, '') || trimmed;
  const taken = new Set(siblingNames.map((n) => n.trim()));
  const first = `${base} (copy)`;
  if (!taken.has(first)) return first;
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${base} (copy ${i})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base} (copy ${Date.now()})`;
}

type Sortable = Pick<Endpoint, 'id' | 'name' | 'sort_order'>;

/** Sidebar ordering for endpoints: sort_order asc, then name (matches buildFolderTree). */
export function compareEndpointOrder(a: Sortable, b: Sortable): number {
  if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
  return a.name.localeCompare(b.name);
}

export interface DuplicatePlacementPlan {
  /** sort_order to give the copy. */
  sortOrder: number;
  /** Siblings whose sort_order must change so the copy sits right after the original. */
  siblingUpdates: { id: string; sort_order: number }[];
}

const COPY_PLACEHOLDER_ID = '__api_lab_copy__';

function landsRightAfter(
  siblings: readonly Sortable[],
  originalId: string,
  copy: Sortable
): boolean {
  const ordered = [...siblings, copy].sort(compareEndpointOrder);
  const idx = ordered.findIndex((s) => s.id === originalId);
  return idx >= 0 && ordered[idx + 1]?.id === copy.id;
}

/**
 * Plans where a duplicated endpoint goes so it renders immediately after the original
 * within the same parent. Prefers touching no siblings (reusing the original's
 * sort_order); only renumbers siblings when another name would sort in between.
 */
export function planDuplicatePlacement(
  siblings: readonly Sortable[],
  originalId: string,
  copyName: string
): DuplicatePlacementPlan {
  const original = siblings.find((s) => s.id === originalId);
  if (!original) {
    const max = siblings.reduce((m, s) => Math.max(m, s.sort_order), 0);
    return { sortOrder: max + 1, siblingUpdates: [] };
  }
  // Sharing the original's sort_order works whenever no sibling name sorts between
  // "Name" and "Name (copy)" (the common case): no sibling is touched.
  const copy = { id: COPY_PLACEHOLDER_ID, name: copyName, sort_order: original.sort_order };
  if (landsRightAfter(siblings, originalId, copy)) {
    return { sortOrder: original.sort_order, siblingUpdates: [] };
  }

  // No free slot: renumber everything sequentially with the copy inserted after the original.
  const ordered = [...siblings].sort(compareEndpointOrder);
  const insertAt = ordered.findIndex((s) => s.id === originalId) + 1;
  const sequence: (Sortable | null)[] = [
    ...ordered.slice(0, insertAt),
    null,
    ...ordered.slice(insertAt),
  ];
  let sortOrder = 0;
  const siblingUpdates: { id: string; sort_order: number }[] = [];
  sequence.forEach((item, index) => {
    if (item === null) {
      sortOrder = index;
    } else if (item.sort_order !== index) {
      siblingUpdates.push({ id: item.id, sort_order: index });
    }
  });
  return { sortOrder, siblingUpdates };
}

/** Body for POST /collections/{id}/endpoints that clones an endpoint under a new name. */
export function buildDuplicateEndpointPayload(
  endpoint: Pick<Endpoint, 'protocol' | 'folder_id' | 'config'>,
  name: string
): { name: string; protocol: Endpoint['protocol']; folder_id: string | null; config: Record<string, any> } {
  return {
    name,
    protocol: endpoint.protocol,
    folder_id: endpoint.folder_id ?? null,
    config: JSON.parse(JSON.stringify(endpoint.config ?? {})),
  };
}

/* -------------------------------------------------------------------------- */
/* Breadcrumb context menu                                                    */
/* -------------------------------------------------------------------------- */

export type BreadcrumbMenuAction =
  | { type: 'sync-swagger'; folderId?: string }
  | { type: 'sync-reflection'; folderId?: string }
  | { type: 'collection-settings' }
  | { type: 'folder-settings'; variant: FolderSettingsVariant; folderId: string };

export interface BreadcrumbMenuItem {
  id: string;
  label: string;
  action: BreadcrumbMenuAction;
}

export type FolderSettingsVariant = 'reflection' | 'swagger' | 'folder';

/** Which settings dialog a folder uses (same choice the sidebar folder menu makes). */
export function resolveFolderSettingsVariant(
  folder: CollectionFolder,
  collectionSettings?: Record<string, any>
): FolderSettingsVariant {
  if (isReflectionFolder(folder, collectionSettings)) return 'reflection';
  if (isSwaggerFolder(folder, collectionSettings)) return 'swagger';
  return 'folder';
}

export type BreadcrumbSegment =
  | { kind: 'collection'; collectionId: string }
  | { kind: 'folder'; collectionId: string; folderId: string };

/**
 * Resolves the right-click menu for a breadcrumb segment.
 * - Collection: Sync Swagger / Sync Reflection (only for kinds the collection has),
 *   then Settings. The sync target prefers the root folder on the endpoint's own path.
 * - Folder: Settings (reflection/swagger/plain dialog, matching the sidebar).
 */
export function resolveBreadcrumbMenuItems(
  segment: BreadcrumbSegment,
  folders: readonly CollectionFolder[] | null | undefined,
  options: { collectionSettings?: Record<string, any>; endpointFolderId?: string | null } = {}
): BreadcrumbMenuItem[] {
  const list = folders ?? [];
  const { collectionSettings, endpointFolderId } = options;

  if (segment.kind === 'folder') {
    const folder = list.find((f) => f.id === segment.folderId);
    if (!folder) return [];
    return [
      {
        id: 'settings',
        label: 'Settings',
        action: {
          type: 'folder-settings',
          variant: resolveFolderSettingsVariant(folder, collectionSettings),
          folderId: folder.id,
        },
      },
    ];
  }

  const roots = list.filter((f) => !f.parent_folder_id);
  const endpointRootId = resolveFolderIdPath(list, endpointFolderId)[0];
  const pick = (match: (f: CollectionFolder) => boolean): CollectionFolder | undefined => {
    const own = roots.find((f) => f.id === endpointRootId);
    if (own && match(own)) return own;
    return roots.find(match);
  };

  const items: BreadcrumbMenuItem[] = [];
  const swaggerRoot = pick((f) => isSwaggerFolder(f, collectionSettings));
  if (swaggerRoot) {
    items.push({
      id: 'sync-swagger',
      label: 'Sync Swagger',
      action: { type: 'sync-swagger', folderId: swaggerRoot.id },
    });
  }
  const reflectionRoot = pick((f) => isReflectionFolder(f, collectionSettings));
  if (reflectionRoot) {
    items.push({
      id: 'sync-reflection',
      label: 'Sync Reflection',
      action: { type: 'sync-reflection', folderId: reflectionRoot.id },
    });
  }
  items.push({ id: 'settings', label: 'Settings', action: { type: 'collection-settings' } });
  return items;
}

/* -------------------------------------------------------------------------- */
/* Styles                                                                     */
/* -------------------------------------------------------------------------- */

/** Extra row classes for the keyboard-selected sidebar item (flat tint, no side borders). */
export function getSelectedRowClasses(isSelected: boolean): string {
  return isSelected ? 'bg-zinc-800/60 text-zinc-100' : '';
}
