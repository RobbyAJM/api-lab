import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { isReflectionFolder, isSwaggerFolder } from './folderTree.ts';

// Reveal, rename, duplicate and breadcrumb-menu logic lives in packages/app-logic/src/sidebar.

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

/** The fields of a folder the Rust sidebar logic reads; the folder kind is decided here. */
function sidebarFolders(
  folders: readonly CollectionFolder[] | null | undefined,
  kinds?: { collectionSettings?: Record<string, any> }
): string {
  return JSON.stringify(
    (folders ?? []).map((f) => ({
      id: f.id,
      parent_folder_id: f.parent_folder_id ?? null,
      reflection: kinds ? isReflectionFolder(f, kinds.collectionSettings) : false,
      swagger: kinds ? isSwaggerFolder(f, kinds.collectionSettings) : false,
    }))
  );
}

/**
 * Ordered folder ids from the root folder down to (and including) `folderId`.
 * Cycle-safe; stops at unknown parents.
 */
export function resolveFolderIdPath(
  folders: readonly CollectionFolder[] | null | undefined,
  folderId: string | null | undefined
): string[] {
  if (!folderId || !folders || folders.length === 0) return [];
  return unwrapAppLogic<string[]>(appLogic.sidebarFolderIdPath(sidebarFolders(folders), folderId));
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
  return unwrapAppLogic<SidebarRevealPlan>(
    appLogic.sidebarRevealPlan(collectionId, sidebarFolders(folders), folderId || undefined)
  );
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
  return unwrapAppLogic<RenameValidation>(appLogic.sidebarValidateRename(value ?? '', currentName ?? ''));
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
  return unwrapAppLogic<string>(
    appLogic.sidebarDuplicateName(name || '', JSON.stringify(siblingNames.map((n) => String(n))), Date.now())
  );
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
  const rows = siblings.map((s) => ({ id: s.id, name: s.name, sort_order: s.sort_order }));
  return unwrapAppLogic<DuplicatePlacementPlan>(
    appLogic.sidebarDuplicatePlacement(JSON.stringify(rows), originalId, copyName)
  );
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
  const { collectionSettings, endpointFolderId } = options;
  return unwrapAppLogic<BreadcrumbMenuItem[]>(
    appLogic.sidebarBreadcrumbMenu(
      JSON.stringify(segment),
      sidebarFolders(folders, { collectionSettings }),
      endpointFolderId || undefined
    )
  );
}

/* -------------------------------------------------------------------------- */
/* Styles                                                                     */
/* -------------------------------------------------------------------------- */

/** Extra row classes for the keyboard-selected sidebar item (flat tint, no side borders). */
export function getSelectedRowClasses(isSelected: boolean): string {
  return isSelected ? 'bg-zinc-800/60 text-zinc-100' : '';
}
