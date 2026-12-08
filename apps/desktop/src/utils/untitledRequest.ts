import type { Endpoint, Collection, CollectionFolder } from '@api-lab/api-types';

/**
 * Untitled (unsaved, collection-less) request tabs and the "Save to collection" flow.
 */

export const UNTITLED_ENDPOINT_ID_PREFIX = 'untitled:';
export const UNTITLED_REQUEST_BASE_NAME = 'Untitled request';

/** True for client-only tabs that have never been persisted to a collection. */
export function isUntitledEndpoint(endpoint: Pick<Endpoint, 'id'> | null | undefined): boolean {
  return Boolean(endpoint && typeof endpoint.id === 'string' && endpoint.id.startsWith(UNTITLED_ENDPOINT_ID_PREFIX));
}

/**
 * Returns the next free untitled name: "Untitled request", then "Untitled request 2", "… 3".
 * Fills the lowest gap so closing "Untitled request 2" frees that name again.
 */
export function getNextUntitledName(existingNames: string[]): string {
  const used = new Set<number>();
  const re = new RegExp(`^${UNTITLED_REQUEST_BASE_NAME}(?: (\\d+))?$`, 'i');
  for (const name of existingNames) {
    const match = re.exec((name || '').trim());
    if (match) used.add(match[1] ? Number(match[1]) : 1);
  }
  let n = 1;
  while (used.has(n)) n++;
  return n === 1 ? UNTITLED_REQUEST_BASE_NAME : `${UNTITLED_REQUEST_BASE_NAME} ${n}`;
}

/** Empty HTTP config used as both the initial state and the dirty-check baseline. */
export function buildEmptyHttpConfig(): Record<string, any> {
  return {
    method: 'GET',
    url: '',
    query_params: [],
    path_variables: [],
    headers: {},
    headers_list: [],
    header_descriptions: {},
    header_disabled: {},
    body_type: 'json',
    body: '',
    auth: { auth_type: 'none' },
    pre_request_script: '',
    before_response_script: '',
    post_request_script: '',
    post_response_script: '',
  };
}

function randomId(): string {
  const c: any = (globalThis as any).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Creates a new client-only untitled HTTP endpoint named after the open tabs. */
export function createUntitledEndpoint(
  openEndpoints: Pick<Endpoint, 'id' | 'name'>[],
  options?: { id?: string; now?: string }
): Endpoint {
  const name = getNextUntitledName(
    openEndpoints.filter((e) => isUntitledEndpoint(e)).map((e) => e.name)
  );
  const now = options?.now || new Date().toISOString();
  return {
    id: `${UNTITLED_ENDPOINT_ID_PREFIX}${options?.id || randomId()}`,
    collection_id: '',
    folder_id: null,
    name,
    protocol: 'http',
    config: buildEmptyHttpConfig(),
    sort_order: 0,
    version: 0,
    created_at: now,
    updated_at: now,
  };
}

export interface SaveTarget {
  collectionId: string;
  folderId: string | null;
}

/**
 * Picks the default collection/folder for the save dialog:
 * last used target (if it still exists) → first collection → none.
 */
export function resolveDefaultSaveTarget(
  collections: Pick<Collection, 'id'>[],
  lastUsed?: Partial<SaveTarget> | null,
  lastUsedFolders?: Pick<CollectionFolder, 'id' | 'collection_id'>[]
): SaveTarget | null {
  if (!collections.length) return null;
  if (lastUsed?.collectionId && collections.some((c) => c.id === lastUsed.collectionId)) {
    const folderOk =
      lastUsed.folderId &&
      (lastUsedFolders || []).some(
        (f) => f.id === lastUsed.folderId && f.collection_id === lastUsed.collectionId
      );
    return { collectionId: lastUsed.collectionId, folderId: folderOk ? lastUsed.folderId! : null };
  }
  return { collectionId: collections[0].id, folderId: null };
}

export interface FolderOption {
  id: string;
  name: string;
  depth: number;
  /** "Parent / Child" path label */
  path: string;
}

/** Flattens a collection's folders into depth-first, sort-ordered options for a picker. */
export function flattenFolderOptions(
  folders: Pick<CollectionFolder, 'id' | 'name' | 'parent_folder_id' | 'sort_order'>[]
): FolderOption[] {
  const ids = new Set(folders.map((f) => f.id));
  const byParent = new Map<string | null, typeof folders>();
  for (const f of folders) {
    // Orphans (parent missing) are treated as root folders
    const parent = f.parent_folder_id && ids.has(f.parent_folder_id) ? f.parent_folder_id : null;
    const list = byParent.get(parent) || [];
    list.push(f);
    byParent.set(parent, list);
  }
  const out: FolderOption[] = [];
  const visited = new Set<string>();
  const walk = (parent: string | null, depth: number, prefix: string) => {
    const children = (byParent.get(parent) || [])
      .slice()
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));
    for (const f of children) {
      if (visited.has(f.id)) continue;
      visited.add(f.id);
      const path = prefix ? `${prefix} / ${f.name}` : f.name;
      out.push({ id: f.id, name: f.name, depth, path });
      walk(f.id, depth + 1, path);
    }
  };
  walk(null, 0, '');
  return out;
}

export interface SaveRequestInput {
  name: string;
  collectionId: string | null | undefined;
  folderId: string | null | undefined;
}

export type SaveRequestValidation =
  | { ok: true; name: string; collectionId: string; folderId: string | null }
  | { ok: false; error: string };

/** Validates the save dialog form against the known collections/folders. */
export function validateSaveRequest(
  input: SaveRequestInput,
  collections: Pick<Collection, 'id'>[],
  folders: Pick<CollectionFolder, 'id' | 'collection_id'>[]
): SaveRequestValidation {
  const name = (input.name || '').trim();
  if (!name) return { ok: false, error: 'Name is required' };
  if (name.length > 255) return { ok: false, error: 'Name must be 255 characters or fewer' };
  if (!input.collectionId) return { ok: false, error: 'Choose a collection' };
  if (!collections.some((c) => c.id === input.collectionId)) {
    return { ok: false, error: 'Selected collection no longer exists' };
  }
  const folderId = input.folderId || null;
  if (folderId && !folders.some((f) => f.id === folderId && f.collection_id === input.collectionId)) {
    return { ok: false, error: 'Selected folder is not in this collection' };
  }
  return { ok: true, name, collectionId: input.collectionId, folderId };
}

/** Body for `POST /collections/:id/endpoints` when persisting an untitled request. */
export function buildCreateEndpointPayload(
  name: string,
  folderId: string | null,
  config: Record<string, any>
): { name: string; protocol: 'http'; folder_id: string | null; config: Record<string, any> } {
  return { name, protocol: 'http', folder_id: folderId, config };
}
