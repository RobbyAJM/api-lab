/**
 * Remembers the last opened inspector tab / sub-tab per workflow node so that
 * reopening a node's settings lands where the user left off.
 *
 * Memory is a flat map keyed by `${workflowId}::${nodeId}`, persisted to
 * localStorage. All helpers are pure (storage is injected) so they can be
 * unit-tested without a browser.
 */

export type InspectorTabId = 'config' | 'inputs' | 'scripts' | 'assert' | 'output';
export type InspectorInputSubTab = 'general' | 'params' | 'headers' | 'body' | 'auth';
export type InspectorScriptSubTab = 'pre' | 'before-response' | 'post';

export interface InspectorTabMemoryEntry {
  tab: InspectorTabId;
  inputSubTab?: InspectorInputSubTab;
  scriptSubTab?: InspectorScriptSubTab;
}

export type InspectorTabMemory = Record<string, InspectorTabMemoryEntry>;

export const INSPECTOR_TAB_MEMORY_STORAGE_KEY = 'api-lab.workflow-inspector-tabs.v1';
/** Upper bound on remembered nodes; oldest entries are dropped first. */
export const INSPECTOR_TAB_MEMORY_LIMIT = 500;

const TABS: readonly InspectorTabId[] = ['config', 'inputs', 'scripts', 'assert', 'output'];
const INPUT_SUB_TABS: readonly InspectorInputSubTab[] = ['general', 'params', 'headers', 'body', 'auth'];
const SCRIPT_SUB_TABS: readonly InspectorScriptSubTab[] = ['pre', 'before-response', 'post'];

const SEP = '::';

export function inspectorMemoryKey(workflowId: string, nodeId: string): string {
  return `${workflowId}${SEP}${nodeId}`;
}

function sanitizeEntry(raw: unknown): InspectorTabMemoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!TABS.includes(r.tab as InspectorTabId)) return null;
  const entry: InspectorTabMemoryEntry = { tab: r.tab as InspectorTabId };
  if (INPUT_SUB_TABS.includes(r.inputSubTab as InspectorInputSubTab)) {
    entry.inputSubTab = r.inputSubTab as InspectorInputSubTab;
  }
  if (SCRIPT_SUB_TABS.includes(r.scriptSubTab as InspectorScriptSubTab)) {
    entry.scriptSubTab = r.scriptSubTab as InspectorScriptSubTab;
  }
  return entry;
}

/** Parse persisted memory, dropping anything malformed. Never throws. */
export function parseInspectorTabMemory(raw: string | null | undefined): InspectorTabMemory {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: InspectorTabMemory = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!key.includes(SEP)) continue;
    const entry = sanitizeEntry(value);
    if (entry) out[key] = entry;
  }
  return out;
}

export function recallInspectorTab(
  memory: InspectorTabMemory,
  workflowId: string,
  nodeId: string
): InspectorTabMemoryEntry | undefined {
  return memory[inspectorMemoryKey(workflowId, nodeId)];
}

/**
 * Merge `patch` into the node's entry. The updated entry moves to the end
 * (most recent), and the map is capped at `limit` entries. Returns the same
 * object when nothing changed.
 */
export function rememberInspectorTab(
  memory: InspectorTabMemory,
  workflowId: string,
  nodeId: string,
  patch: Partial<InspectorTabMemoryEntry>,
  limit: number = INSPECTOR_TAB_MEMORY_LIMIT
): InspectorTabMemory {
  const key = inspectorMemoryKey(workflowId, nodeId);
  const prev = memory[key];
  const next: InspectorTabMemoryEntry = {
    ...prev,
    ...patch,
    tab: patch.tab ?? prev?.tab ?? 'config',
  };
  if (
    prev &&
    prev.tab === next.tab &&
    prev.inputSubTab === next.inputSubTab &&
    prev.scriptSubTab === next.scriptSubTab
  ) {
    return memory;
  }
  const out: InspectorTabMemory = {};
  for (const [k, v] of Object.entries(memory)) {
    if (k !== key) out[k] = v;
  }
  out[key] = next;
  const keys = Object.keys(out);
  for (let i = 0; i < keys.length - Math.max(1, limit); i++) {
    delete out[keys[i]];
  }
  return out;
}

/**
 * Drop entries of `workflowId` whose node no longer exists. Entries of other
 * workflows are kept. Returns the same object when nothing was removed.
 */
export function pruneInspectorTabMemory(
  memory: InspectorTabMemory,
  workflowId: string,
  existingNodeIds: Iterable<string>
): InspectorTabMemory {
  const prefix = `${workflowId}${SEP}`;
  const alive = new Set(existingNodeIds);
  let changed = false;
  const out: InspectorTabMemory = {};
  for (const [key, value] of Object.entries(memory)) {
    if (key.startsWith(prefix) && !alive.has(key.slice(prefix.length))) {
      changed = true;
      continue;
    }
    out[key] = value;
  }
  return changed ? out : memory;
}

/**
 * Decide which tab to show when the inspector is opened through a request
 * (toolbar "Settings" button, node card click, ...).
 *
 * A request for the node type's generic default tab is treated as "open
 * settings" and yields the remembered tab; any other explicit tab (e.g. the
 * Vars row asking for `assert`) wins over memory.
 */
export function resolveRequestedInspectorTab(params: {
  requestedTab: InspectorTabId | undefined;
  defaultTab: InspectorTabId;
  remembered: InspectorTabMemoryEntry | undefined;
}): InspectorTabId {
  const { requestedTab, defaultTab, remembered } = params;
  if (!requestedTab || requestedTab === defaultTab) {
    return remembered?.tab ?? requestedTab ?? defaultTab;
  }
  return requestedTab;
}

interface StorageLike {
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

export function loadInspectorTabMemory(storage: StorageLike | null = defaultStorage()): InspectorTabMemory {
  if (!storage) return {};
  try {
    return parseInspectorTabMemory(storage.getItem(INSPECTOR_TAB_MEMORY_STORAGE_KEY));
  } catch {
    return {};
  }
}

export function saveInspectorTabMemory(
  memory: InspectorTabMemory,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(INSPECTOR_TAB_MEMORY_STORAGE_KEY, JSON.stringify(memory));
  } catch {
    // Quota / privacy mode: memory is a convenience, ignore failures.
  }
}
