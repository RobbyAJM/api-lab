import type {
  CollectionSettings,
  CollectionFolder,
  CollectionAuthSettings,
} from '@api-lab/api-types';

export interface ResolvedInheritedAuth {
  auth: CollectionAuthSettings;
  sourceType: 'folder' | 'collection';
  sourceId: string;
  sourceName: string;
}

export interface InheritedAuthHeader {
  key: string;
  value: string;
  description: string;
  sourceType: 'folder' | 'collection';
  sourceId: string;
  sourceName: string;
}

function substitute(val: string, vars?: Record<string, string>): string {
  if (!val || !vars) return val;
  return val.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`);
}

/**
 * Resolves inherited authorization from the hierarchy:
 * Folder (deepest subfolder -> parent folders -> root folder) -> Collection.
 * Deeper folders have higher priority over parent folders and collection.
 * If a folder specifies 'none', inherited auth is disabled.
 * If a folder specifies 'inherit', it defers to its parent or collection.
 */
export function resolveInheritedAuth(
  collection: { id: string; name: string; settings?: CollectionSettings } | undefined,
  folders: CollectionFolder[],
  folderId: string | null | undefined
): ResolvedInheritedAuth | null {
  if (folderId) {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const visited = new Set<string>();
    let current = byId.get(folderId);

    // Check chain from leaf folder up to root ancestor
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      const folderAuth = (current.settings as CollectionSettings | undefined)?.auth;
      if (folderAuth) {
        if (folderAuth.auth_type === 'none') {
          return null; // Explicit 'none' breaks inheritance
        }
        if (folderAuth.auth_type && folderAuth.auth_type !== 'inherit') {
          return {
            auth: folderAuth,
            sourceType: 'folder',
            sourceId: current.id,
            sourceName: current.name,
          };
        }
      }
      current = current.parent_folder_id ? byId.get(current.parent_folder_id) : undefined;
    }
  }

  // Fallback to collection auth
  const colAuth = collection?.settings?.auth;
  if (colAuth && colAuth.auth_type && colAuth.auth_type !== 'none' && colAuth.auth_type !== 'inherit') {
    return {
      auth: colAuth,
      sourceType: 'collection',
      sourceId: collection?.id || '',
      sourceName: collection?.name || 'Collection',
    };
  }

  return null;
}

/**
 * Generates the uneditable inherited authorization header row for HTTP or gRPC.
 * Case-sensitive: preserves exact casing of header_name.
 */
export function getInheritedAuthHeader(
  resolved: ResolvedInheritedAuth | null,
  protocol: 'http' | 'grpc',
  variables?: Record<string, string>
): InheritedAuthHeader | null {
  if (!resolved || !resolved.auth || resolved.auth.auth_type === 'none') {
    return null;
  }

  const { auth, sourceType, sourceId, sourceName } = resolved;
  const header = buildAuthHeader(auth, protocol, variables);
  if (!header) return null;
  return {
    ...header,
    description: `Inherited from ${sourceType}: ${sourceName}`,
    sourceType,
    sourceId,
    sourceName,
  };
}

/**
 * Base64 of `user:pass` as UTF-8 bytes, matching what the native sender (reqwest `basic_auth`)
 * puts on the wire. Never throws: plain `btoa` rejects characters above U+00FF (e.g. `密码`),
 * which would crash the editor during render.
 */
export function encodeBasicCredentials(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

type AuthLike = Pick<
  CollectionAuthSettings,
  'auth_type' | 'token' | 'username' | 'password' | 'header_name' | 'header_value'
>;

/**
 * The header/metadata pair a bearer, basic or custom auth produces (variables substituted).
 * Custom header names keep their exact case. Returns null for inherit/none or incomplete auth.
 */
export function buildAuthHeader(
  auth: AuthLike,
  protocol: 'http' | 'grpc',
  variables?: Record<string, string>
): { key: string; value: string } | null {
  const authKey = protocol === 'grpc' ? 'authorization' : 'Authorization';

  if (auth.auth_type === 'bearer' && auth.token) {
    const rawToken = substitute(auth.token.trim(), variables).trim();
    const value = rawToken.toLowerCase().startsWith('bearer ') ? rawToken : `Bearer ${rawToken}`;
    return { key: authKey, value };
  }

  if (auth.auth_type === 'basic') {
    const user = substitute(auth.username || '', variables);
    const pass = substitute(auth.password || '', variables);
    return { key: authKey, value: `Basic ${encodeBasicCredentials(user, pass)}` };
  }

  if (auth.auth_type === 'custom' && auth.header_name && auth.header_value) {
    const key = substitute(auth.header_name.trim(), variables).trim();
    const value = substitute(auth.header_value.trim(), variables).trim();
    return { key, value };
  }

  return null;
}

const AUTH_TYPE_LABELS: Record<string, string> = {
  bearer: 'Bearer Token',
  basic: 'Basic Auth',
  custom: 'Custom Header',
};

/** A locked auth row for the Headers / Metadata tab, whatever the request's auth type. */
export interface AuthHeaderRow {
  key: string;
  value: string;
  description: string;
  /** Short badge shown on the key cell. */
  badge: string;
  /** Hover text explaining where the header comes from. */
  tooltip: string;
  /** Where to edit it: this request's Auth tab, or the folder/collection settings. */
  origin: 'request' | 'folder' | 'collection';
}

/**
 * Resolves the auth header a request will send, for display as a locked row:
 * - `inherit` (or unset): the nearest folder/collection auth, labelled with its source.
 * - `bearer` / `basic` / `custom`: the request's own auth, labelled as coming from the Auth tab.
 * - `none`: no row.
 */
export function getAuthHeaderRow(
  auth: AuthLike | undefined | null,
  inherited: ResolvedInheritedAuth | null,
  protocol: 'http' | 'grpc',
  variables?: Record<string, string>
): AuthHeaderRow | null {
  const type = String(auth?.auth_type || 'inherit').toLowerCase();
  if (type === 'none') return null;

  if (type === 'inherit') {
    const header = getInheritedAuthHeader(inherited, protocol, variables);
    if (!header) return null;
    const source = `${header.sourceType}: ${header.sourceName}`;
    return {
      key: header.key,
      value: header.value,
      description: header.description,
      badge: 'Inherited',
      tooltip: `Inherited authorization from ${source}. Cannot be edited directly here.`,
      origin: header.sourceType,
    };
  }

  const header = buildAuthHeader(auth as AuthLike, protocol, variables);
  if (!header) return null;
  const label = AUTH_TYPE_LABELS[type] || type;
  return {
    ...header,
    description: `From Auth tab: ${label}`,
    badge: 'Auth',
    tooltip: `Set by this request's Auth tab (${label}). Edit it there.`,
    origin: 'request',
  };
}

/** Settings without `scripts`: global scripts chain via `resolveScriptChain`, never via merged settings. */
function withoutScripts(settings: CollectionSettings | undefined): CollectionSettings | undefined {
  if (!settings || !('scripts' in settings)) return settings;
  const rest = { ...settings };
  delete rest.scripts;
  return rest;
}

/**
 * Effective settings for a request in `folderId` (collection overridden by folders, root → leaf).
 * `scripts` is always left out: global scripts run as a chain (see `utils/scriptChain.ts`), so a
 * folder's scripts must not also surface here, where they would shadow the others or run twice.
 */
export function mergeFolderSettings(
  collectionSettings: CollectionSettings | undefined,
  folders: CollectionFolder[],
  folderId: string | null | undefined
): CollectionSettings | undefined {
  return withoutScripts(mergeFolderSettingsInner(collectionSettings, folders, folderId));
}

function mergeFolderSettingsInner(
  collectionSettings: CollectionSettings | undefined,
  folders: CollectionFolder[],
  folderId: string | null | undefined
): CollectionSettings | undefined {
  if (!folderId) return collectionSettings;
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const chain: CollectionFolder[] = [];
  const visited = new Set<string>();
  let current = byId.get(folderId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    chain.unshift(current); // root to leaf
    current = current.parent_folder_id ? byId.get(current.parent_folder_id) : undefined;
  }

  // Use resolveInheritedAuth logic to resolve auth
  const resolved = resolveInheritedAuth(
    collectionSettings ? { id: '', name: '', settings: collectionSettings } : undefined,
    folders,
    folderId
  );

  let result = collectionSettings ? { ...collectionSettings } : undefined;
  for (const folder of chain) {
    const settings = folder.settings as CollectionSettings | undefined;
    if (!settings) continue;
    result = {
      ...(result || {}),
      ...settings,
      headers: settings.headers || result?.headers,
      timeout_ms: settings.timeout_ms || result?.timeout_ms,
    };
  }

  if (result || resolved) {
    return {
      ...(result || {}),
      auth: resolved ? resolved.auth : (result?.auth?.auth_type === 'none' ? { auth_type: 'none' } : undefined),
    };
  }
  return undefined;
}
