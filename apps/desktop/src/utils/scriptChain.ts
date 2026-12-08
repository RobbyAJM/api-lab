/**
 * Global script chain: collection, folder and request scripts for one phase,
 * resolved into the order they run in.
 *
 * Scripts CHAIN: the collection, every ancestor folder and the request all run.
 * Higher `priority` runs first; equal priority runs collection → outer folder →
 * inner folder → request. Pure helpers, testable without rendering any UI.
 */

import type {
  CollectionFolder,
  CollectionSettings,
  ScriptPhase,
  ScriptPriorities,
  ScriptSetting,
  ScriptSettings,
} from '@api-lab/api-types';

export type ScriptSourceType = 'collection' | 'folder' | 'request';

export interface ScriptChainEntry {
  /** `<sourceType>:<sourceId>:<phase>`, stable across runs (used to disable a script on a workflow node). */
  id: string;
  sourceType: ScriptSourceType;
  sourceId: string;
  sourceName: string;
  code: string;
  priority: number;
  /** Hierarchy depth: collection 0, root folder 1, … , request last. */
  depth: number;
}

/** A request's own script for one phase. */
export interface RequestScript {
  code: string;
  priority?: number;
}

export const SCRIPT_PHASES: readonly ScriptPhase[] = ['pre_request', 'before_response', 'post_response'];

export const SCRIPT_PHASE_LABELS: Record<ScriptPhase, string> = {
  pre_request: 'Pre Request',
  before_response: 'Before Response',
  post_response: 'After Response',
};

/** Endpoint config key holding the request's own script for each phase. */
export const REQUEST_SCRIPT_CONFIG_KEYS: Record<ScriptPhase, string> = {
  pre_request: 'pre_request_script',
  before_response: 'before_response_script',
  post_response: 'post_response_script',
};

export const REQUEST_SCRIPT_SOURCE_ID = 'request';

export function scriptChainEntryId(sourceType: ScriptSourceType, sourceId: string, phase: ScriptPhase): string {
  return `${sourceType}:${sourceId}:${phase}`;
}

/**
 * A priority as an integer (negative allowed: it runs after the default 0).
 * Non-integers, empty input and anything non-numeric fall back to 0.
 */
export function normalizePriority(value: unknown): number {
  if (typeof value === 'number') return Number.isInteger(value) ? value || 0 : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isInteger(n) ? n || 0 : 0;
  }
  return 0;
}

/** The script for `phase` stored in collection/folder settings, if it has any code. */
export function getScriptSetting(
  settings: CollectionSettings | Record<string, any> | null | undefined,
  phase: ScriptPhase
): ScriptSetting | undefined {
  const raw = (settings as CollectionSettings | undefined)?.scripts?.[phase];
  if (!raw || typeof raw !== 'object') return undefined;
  const code = typeof raw.code === 'string' ? raw.code : '';
  if (!code.trim()) return undefined;
  return { code, priority: normalizePriority(raw.priority) };
}

/** Folder ancestry for `folderId`, ordered root → leaf. Stops at a missing parent or a cycle. */
export function getFolderAncestry(
  folders: CollectionFolder[],
  folderId: string | null | undefined
): CollectionFolder[] {
  if (!folderId) return [];
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const visited = new Set<string>();
  const chain: CollectionFolder[] = [];
  let current = byId.get(folderId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    chain.unshift(current);
    current = current.parent_folder_id ? byId.get(current.parent_folder_id) : undefined;
  }
  return chain;
}

/**
 * Every script that runs for `phase` on a request in `folderId`, in run order.
 * Empty / whitespace-only scripts are skipped. Sorted by priority (high first),
 * ties by depth (collection first, request last).
 */
export function resolveScriptChain(
  collection: { id: string; name: string; settings?: CollectionSettings } | null | undefined,
  folders: CollectionFolder[],
  folderId: string | null | undefined,
  requestScript: RequestScript | null | undefined,
  phase: ScriptPhase
): ScriptChainEntry[] {
  const entries: ScriptChainEntry[] = [];
  const push = (sourceType: ScriptSourceType, sourceId: string, sourceName: string, script: ScriptSetting, depth: number) => {
    entries.push({
      id: scriptChainEntryId(sourceType, sourceId, phase),
      sourceType,
      sourceId,
      sourceName,
      code: script.code,
      priority: normalizePriority(script.priority),
      depth,
    });
  };

  const collectionScript = collection ? getScriptSetting(collection.settings, phase) : undefined;
  if (collection && collectionScript) {
    push('collection', collection.id, collection.name || 'Collection', collectionScript, 0);
  }

  const ancestry = getFolderAncestry(folders, folderId);
  ancestry.forEach((folder, index) => {
    const script = getScriptSetting(folder.settings, phase);
    if (script) push('folder', folder.id, folder.name || 'Folder', script, index + 1);
  });

  if (requestScript && typeof requestScript.code === 'string' && requestScript.code.trim()) {
    push('request', REQUEST_SCRIPT_SOURCE_ID, 'Request', requestScript, ancestry.length + 1);
  }

  // Array.prototype.sort is stable; entries are already in depth order.
  return entries.sort((a, b) => b.priority - a.priority || a.depth - b.depth);
}

/** Drops entries a workflow node has switched off (by `ScriptChainEntry.id`). */
export function filterDisabledScripts(
  chain: ScriptChainEntry[],
  disabledIds?: readonly string[] | null
): ScriptChainEntry[] {
  if (!disabledIds || disabledIds.length === 0) return chain;
  const disabled = new Set(disabledIds);
  return chain.filter((entry) => !disabled.has(entry.id));
}

// ---------------------------------------------------------------------------
// Request-level helpers (endpoint config)
// ---------------------------------------------------------------------------

/** Reads `script_priorities` from an endpoint config, keeping only integers (negatives included). */
export function getScriptPriorities(config: Record<string, any> | null | undefined): ScriptPriorities {
  const raw = config?.script_priorities;
  const out: ScriptPriorities = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const phase of SCRIPT_PHASES) {
    const v = raw[phase];
    if (v === undefined || v === null || v === '') continue;
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isInteger(n)) out[phase] = n || 0;
  }
  return out;
}

/** Priority of the request's own script for `phase` (default 0). */
export function getRequestScriptPriority(config: Record<string, any> | null | undefined, phase: ScriptPhase): number {
  return getScriptPriorities(config)[phase] ?? 0;
}

/** Endpoint config with `script_priorities[phase]` set (0 / invalid removes the key). */
export function withRequestScriptPriority(
  config: Record<string, any> | null | undefined,
  phase: ScriptPhase,
  priority: unknown
): Record<string, any> {
  const next = { ...(config || {}) };
  const priorities: ScriptPriorities = { ...getScriptPriorities(config) };
  const n = normalizePriority(priority);
  if (n === 0) delete priorities[phase];
  else priorities[phase] = n;
  if (Object.keys(priorities).length === 0) delete next.script_priorities;
  else next.script_priorities = priorities;
  return next;
}

/** The request's own script for `phase` from its endpoint config (legacy `post_request_script` too). */
export function getRequestScript(
  config: Record<string, any> | null | undefined,
  phase: ScriptPhase
): RequestScript | undefined {
  let code = config?.[REQUEST_SCRIPT_CONFIG_KEYS[phase]];
  if (phase === 'post_response' && (typeof code !== 'string' || !code.trim())) {
    code = config?.post_request_script;
  }
  if (typeof code !== 'string' || !code.trim()) return undefined;
  return { code, priority: getRequestScriptPriority(config, phase) };
}

// ---------------------------------------------------------------------------
// Settings form helpers (collection / folder settings dialogs)
// ---------------------------------------------------------------------------

export interface ScriptFormEntry {
  code: string;
  /** Raw input text so a half-typed "-" is not lost while editing. */
  priority: string;
}

export type ScriptFormState = Record<ScriptPhase, ScriptFormEntry>;

/** Editable form state from stored settings (missing phases are empty, priority "0"). */
export function scriptFormFromSettings(settings: CollectionSettings | Record<string, any> | null | undefined): ScriptFormState {
  const scripts = (settings as CollectionSettings | undefined)?.scripts;
  const form = {} as ScriptFormState;
  for (const phase of SCRIPT_PHASES) {
    const raw = scripts?.[phase];
    form[phase] = {
      code: typeof raw?.code === 'string' ? raw.code : '',
      priority: String(normalizePriority(raw?.priority)),
    };
  }
  return form;
}

/** Persisted `scripts` value from the form; phases with no code are dropped, `undefined` if none. */
export function buildScriptSettings(form: ScriptFormState): ScriptSettings | undefined {
  const out: ScriptSettings = {};
  for (const phase of SCRIPT_PHASES) {
    const entry = form[phase];
    if (!entry || !entry.code.trim()) continue;
    out[phase] = { code: entry.code, priority: normalizePriority(entry.priority) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Settings with `scripts` replaced from the form, every other key preserved. */
export function withScriptSettings(
  existingSettings: Record<string, any> | null | undefined,
  form: ScriptFormState
): Record<string, any> {
  const next: Record<string, any> = { ...(existingSettings || {}) };
  const scripts = buildScriptSettings(form);
  if (scripts) next.scripts = scripts;
  else delete next.scripts;
  return next;
}

/** Number of phases with code, for the tab badge. */
export function countConfiguredScripts(form: ScriptFormState): number {
  return SCRIPT_PHASES.filter((phase) => form[phase]?.code.trim()).length;
}

export type ScriptSettingsLevel = { type: 'collection' } | { type: 'folder'; folderId: string };

/**
 * Run order for one phase as seen from a settings dialog, with the unsaved draft of
 * that level applied. The request itself is not included (its scripts vary per request).
 */
export function previewScriptChain(
  collection: { id: string; name: string; settings?: CollectionSettings } | null | undefined,
  folders: CollectionFolder[],
  level: ScriptSettingsLevel,
  draft: ScriptFormState,
  phase: ScriptPhase
): ScriptChainEntry[] {
  if (level.type === 'collection') {
    const base = collection || { id: '', name: 'Collection' };
    const draftCollection = {
      ...base,
      settings: withScriptSettings(base.settings as Record<string, any> | undefined, draft) as CollectionSettings,
    };
    // Collection level: only the collection's own script applies to every request.
    return resolveScriptChain(draftCollection, [], null, undefined, phase);
  }
  const draftFolders = folders.map((folder) =>
    folder.id === level.folderId
      ? { ...folder, settings: withScriptSettings(folder.settings, draft) }
      : folder
  );
  return resolveScriptChain(collection, draftFolders, level.folderId, undefined, phase);
}

// ---------------------------------------------------------------------------
// Send pipeline helpers
// ---------------------------------------------------------------------------

/** One resolved chain per phase, for one send. */
export type ScriptChains = Record<ScriptPhase, ScriptChainEntry[]>;

/**
 * Chains for every phase of one send: collection, ancestor folders and the request's own
 * scripts (`requestScripts`, e.g. the editor's unsaved code + priorities), with the
 * `disabledIds` of a workflow node removed.
 */
export function resolveScriptChains(
  collection: { id: string; name: string; settings?: CollectionSettings } | null | undefined,
  folders: CollectionFolder[],
  folderId: string | null | undefined,
  requestScripts: Partial<Record<ScriptPhase, RequestScript | null | undefined>>,
  disabledIds?: readonly string[] | null
): ScriptChains {
  const out = {} as ScriptChains;
  for (const phase of SCRIPT_PHASES) {
    out[phase] = filterDisabledScripts(
      resolveScriptChain(collection, folders, folderId, requestScripts[phase], phase),
      disabledIds
    );
  }
  return out;
}

/** Endpoint config with `script_priorities` replaced (zeros dropped; the key removed when empty). */
export function withScriptPriorities(
  config: Record<string, any> | null | undefined,
  priorities: ScriptPriorities | null | undefined
): Record<string, any> {
  let next: Record<string, any> = { ...(config || {}) };
  delete next.script_priorities;
  for (const phase of SCRIPT_PHASES) {
    const value = priorities?.[phase];
    if (value !== undefined) next = withRequestScriptPriority(next, phase, value);
  }
  return next;
}

/** Editor sub-tab id (`ScriptEditorPane`) to settings phase. */
export function scriptPhaseFromSubTab(tab: 'pre' | 'before-response' | 'post'): ScriptPhase {
  return tab === 'pre' ? 'pre_request' : tab === 'before-response' ? 'before_response' : 'post_response';
}

/**
 * Script sub-tabs a workflow node supports. gRPC stream nodes run only the Pre Request chain
 * (a stream has no single response to rewrite or test), so they show only that tab.
 */
export function workflowNodeScriptSubTabs(nodeType: string): ('pre' | 'before-response' | 'post')[] {
  return nodeType === 'grpc_stream' ? ['pre'] : ['pre', 'before-response', 'post'];
}

/** The sub-tab to show: a remembered tab the node does not support falls back to Pre Request. */
export function effectiveWorkflowScriptSubTab(
  nodeType: string,
  tab: 'pre' | 'before-response' | 'post'
): 'pre' | 'before-response' | 'post' {
  return workflowNodeScriptSubTabs(nodeType).includes(tab) ? tab : 'pre';
}

/**
 * State of an inherited-script list (collection + folders). With no bound collection there is
 * nothing to load; otherwise "No scripts" may only be shown once both queries succeeded.
 */
export function inheritedScriptListState(
  hasCollection: boolean,
  queries: { pending: boolean; error: boolean }
): 'ready' | 'loading' | 'error' {
  if (!hasCollection) return 'ready';
  if (queries.error) return 'error';
  if (queries.pending) return 'loading';
  return 'ready';
}

/**
 * Text shown in a priority input: the in-progress draft while it still means the stored
 * value (so "-" or "-1" mid-typing survive), otherwise the stored value.
 */
export function priorityInputText(draft: string | undefined, stored: number | undefined): string {
  const value = stored ?? 0;
  if (draft !== undefined && normalizePriority(draft) === value) return draft;
  return String(value);
}
