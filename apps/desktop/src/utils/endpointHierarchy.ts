import type {
  CollectionFolder,
  CollectionType,
  Endpoint,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';

/**
 * Formats an endpoint's location hierarchy as a readable breadcrumb:
 * e.g. `NuTrade HTTP / Manager / Sessions`, or `NuTrade HTTP` at collection root.
 */
export function formatEndpointLocationBreadcrumb(
  collectionName: string,
  folderPath?: readonly string[] | null
): string {
  const base = (collectionName || 'Collection').trim() || 'Collection';
  const cleanFolders = (folderPath || [])
    .map((segment) => (typeof segment === 'string' ? segment.trim() : ''))
    .filter(Boolean);
  if (cleanFolders.length === 0) return base;
  return [base, ...cleanFolders].join(' / ');
}

/**
 * Formats only the nested folder hierarchy portion (excluding the collection name):
 * e.g. `Manager / Sessions`, or empty string when at collection root.
 */
export function formatFolderSubpath(folderPath?: readonly string[] | null): string {
  return (folderPath || [])
    .map((segment) => (typeof segment === 'string' ? segment.trim() : ''))
    .filter(Boolean)
    .join(' / ');
}

/**
 * Resolves the ordered parent folder path (root -> immediate parent) from a flat
 * CollectionFolder list. Includes cycle protection.
 */
export function resolveFolderPathFromFolders(
  folderId: string | null | undefined,
  folders?: readonly CollectionFolder[] | null
): string[] {
  if (!folderId || !folders || folders.length === 0) return [];
  const byId = new Map<string, CollectionFolder>();
  for (const folder of folders) {
    byId.set(folder.id, folder);
  }
  const visited = new Set<string>();
  const names: string[] = [];
  let currId: string | null | undefined = folderId;
  while (currId && !visited.has(currId)) {
    visited.add(currId);
    const node = byId.get(currId);
    if (!node) break;
    names.push(node.name);
    currId = node.parent_folder_id;
  }
  names.reverse();
  return names;
}

/**
 * Resolves the collection type (`normal` | `grpc` | `swagger`) for an endpoint,
 * preferring the server-provided `collection_type` and gracefully falling back
 * to endpoint/folder hints for legacy or in-memory test fixtures.
 */
export function resolveCollectionTypeForEndpoint(
  endpoint: Endpoint | WorkspaceEndpointSummary,
  folders?: readonly CollectionFolder[] | null
): CollectionType {
  const summary = endpoint as Partial<WorkspaceEndpointSummary>;
  if (
    summary.collection_type === 'normal' ||
    summary.collection_type === 'grpc' ||
    summary.collection_type === 'swagger'
  ) {
    return summary.collection_type;
  }

  if (endpoint.folder_id && folders && folders.length > 0) {
    const byId = new Map<string, CollectionFolder>();
    for (const f of folders) byId.set(f.id, f);
    const visited = new Set<string>();
    let currId: string | null | undefined = endpoint.folder_id;
    while (currId && !visited.has(currId)) {
      visited.add(currId);
      const folder = byId.get(currId);
      if (!folder) break;
      const folderSwaggerBase = (folder.settings as Record<string, any> | undefined)
        ?.swagger_base_url;
      if (
        (typeof folder.swagger_url === 'string' && folder.swagger_url.trim().length > 0) ||
        (typeof folderSwaggerBase === 'string' && folderSwaggerBase.trim().length > 0)
      ) {
        return 'swagger';
      }
      if (typeof folder.grpc_url === 'string' && folder.grpc_url.trim().length > 0) {
        return 'grpc';
      }
      currId = folder.parent_folder_id;
    }
  }

  if (endpoint.config?.specification) {
    return 'swagger';
  }
  if (endpoint.protocol === 'grpc') {
    return 'grpc';
  }
  return 'normal';
}

/**
 * Returns the theme-aware text color class for a Collection Name based on collection type:
 * - `swagger`: `text-semantic-success` (theme success green, matching Sidebar Swagger folders)
 * - `grpc`: `text-secondary` (theme secondary accent, matching Sidebar gRPC reflection folders)
 * - `normal`: `text-semantic-info` (theme info accent, clearly distinct from muted folder paths)
 */
export function getCollectionTypeTextClass(collectionType?: CollectionType | null): string {
  switch (collectionType) {
    case 'swagger':
      return 'text-semantic-success';
    case 'grpc':
      return 'text-secondary';
    case 'normal':
    default:
      return 'text-semantic-info';
  }
}

export function getCollectionTypeLabel(collectionType?: CollectionType | null): string {
  switch (collectionType) {
    case 'swagger':
      return 'Swagger Collection';
    case 'grpc':
      return 'gRPC Collection';
    case 'normal':
    default:
      return 'Collection';
  }
}
