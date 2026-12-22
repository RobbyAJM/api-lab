/**
 * Remembers which request / script / response tab is selected in each open
 * endpoint tab. The editors remount on every endpoint, workflow, system-tab and
 * workspace switch, so this selection has to live outside of them.
 *
 * Memory is a flat map keyed by endpoint id, persisted to localStorage. Endpoint
 * ids are globally unique, so entries of different workspaces never collide and
 * switching workspace needs no bookkeeping. Entries are dropped when the tab is
 * closed. Storage is injected so everything is testable without a browser.
 */

export type HttpRequestTab = 'params' | 'headers' | 'body' | 'auth' | 'scripts' | 'specification';
export type GrpcRequestTab =
  | 'payload'
  | 'metadata'
  | 'authorization'
  | 'scripts'
  | 'options'
  | 'specification';
export type EndpointScriptTab = 'pre' | 'before-response' | 'post';
export type ResponseTab = 'body' | 'stream' | 'headers' | 'trailers' | 'saved';

export const HTTP_REQUEST_TABS: readonly HttpRequestTab[] = [
  'params',
  'headers',
  'body',
  'auth',
  'scripts',
  'specification',
];
export const GRPC_REQUEST_TABS: readonly GrpcRequestTab[] = [
  'payload',
  'metadata',
  'authorization',
  'scripts',
  'options',
  'specification',
];
export const ENDPOINT_SCRIPT_TABS: readonly EndpointScriptTab[] = ['pre', 'before-response', 'post'];
export const RESPONSE_TABS: readonly ResponseTab[] = ['body', 'stream', 'headers', 'trailers', 'saved'];

/** Independent tab strips remembered per endpoint. */
export type EndpointTabSlot = 'request' | 'script' | 'response';
export type EndpointTabMemoryEntry = Partial<Record<EndpointTabSlot, string>>;
export type EndpointTabMemory = Record<string, EndpointTabMemoryEntry>;

export const ENDPOINT_TAB_MEMORY_STORAGE_KEY = 'api-lab.endpoint-tabs.v1';
/** Upper bound on remembered endpoints; least recently changed entries are dropped first. */
export const ENDPOINT_TAB_MEMORY_LIMIT = 500;

const SLOTS: readonly EndpointTabSlot[] = ['request', 'script', 'response'];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Parse persisted memory, dropping anything malformed. Never throws. */
export function parseEndpointTabMemory(raw: string | null | undefined): EndpointTabMemory {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: EndpointTabMemory = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const entry: EndpointTabMemoryEntry = {};
    for (const slot of SLOTS) {
      const tab = (value as Record<string, unknown>)[slot];
      if (typeof tab === 'string') entry[slot] = tab;
    }
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return out;
}

/**
 * Sets one slot of an endpoint's entry. The entry moves to the end (most recent)
 * and the map is capped at `limit`. Returns the same object when nothing changed.
 */
export function rememberTab(
  memory: EndpointTabMemory,
  endpointId: string,
  slot: EndpointTabSlot,
  tab: string,
  limit: number = ENDPOINT_TAB_MEMORY_LIMIT
): EndpointTabMemory {
  if (memory[endpointId]?.[slot] === tab) return memory;
  const { [endpointId]: prev, ...rest } = memory;
  const entries = Object.entries({ ...rest, [endpointId]: { ...prev, [slot]: tab } });
  return Object.fromEntries(entries.slice(-Math.max(1, limit)));
}

/** Drops the entries of closed endpoint tabs. Returns the same object when none existed. */
export function forgetTabs(memory: EndpointTabMemory, endpointIds: Iterable<string>): EndpointTabMemory {
  const closed = new Set(endpointIds);
  const kept = Object.entries(memory).filter(([id]) => !closed.has(id));
  return kept.length === Object.keys(memory).length ? memory : Object.fromEntries(kept);
}

/** Moves an entry to a new endpoint id (an untitled request that was just saved). */
export function renameTabs(memory: EndpointTabMemory, oldId: string, newId: string): EndpointTabMemory {
  const entry = memory[oldId];
  if (!entry || oldId === newId) return memory;
  return { ...forgetTabs(memory, [oldId, newId]), [newId]: entry };
}

/** The remembered tab when it is one of `allowed`, otherwise `fallback`. */
export function resolveRememberedTab<T extends string>(
  remembered: string | undefined,
  allowed: readonly T[],
  fallback: T
): T {
  return allowed.includes(remembered as T) ? (remembered as T) : fallback;
}

/**
 * HTTP tab to display. Specification only exists for Swagger endpoints, which is
 * unknown until the parent collection has loaded (e.g. right after a workspace
 * switch), so this only affects display and never overwrites the selection.
 */
export function visibleHttpRequestTab(selected: HttpRequestTab, hasSpecification: boolean): HttpRequestTab {
  return selected === 'specification' && !hasSpecification ? 'params' : selected;
}

/** Response tab to display: stream RPCs have no Body tab, everything else has no Stream tab. */
export function visibleResponseTab(selected: ResponseTab, isStreamRpc: boolean): ResponseTab {
  if (isStreamRpc && selected === 'body') return 'stream';
  if (!isStreamRpc && selected === 'stream') return 'body';
  return selected;
}

export function loadEndpointTabMemory(storage: StorageLike | null = defaultStorage()): EndpointTabMemory {
  try {
    return parseEndpointTabMemory(storage?.getItem(ENDPOINT_TAB_MEMORY_STORAGE_KEY));
  } catch {
    return {};
  }
}

function updateStored(
  update: (memory: EndpointTabMemory) => EndpointTabMemory,
  storage: StorageLike | null
): void {
  const prev = loadEndpointTabMemory(storage);
  const next = update(prev);
  if (next === prev) return;
  try {
    storage?.setItem(ENDPOINT_TAB_MEMORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Quota / privacy mode: memory is a convenience, ignore failures.
  }
}

export function rememberEndpointTab(
  endpointId: string,
  slot: EndpointTabSlot,
  tab: string,
  storage: StorageLike | null = defaultStorage()
): void {
  updateStored((memory) => rememberTab(memory, endpointId, slot, tab), storage);
}

export function forgetEndpointTabs(
  endpointIds: Iterable<string>,
  storage: StorageLike | null = defaultStorage()
): void {
  updateStored((memory) => forgetTabs(memory, endpointIds), storage);
}

export function renameEndpointTabs(
  oldId: string,
  newId: string,
  storage: StorageLike | null = defaultStorage()
): void {
  updateStored((memory) => renameTabs(memory, oldId, newId), storage);
}
