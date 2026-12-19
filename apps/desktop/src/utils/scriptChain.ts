/**
 * Global script chain: collection, folder and request scripts for one phase,
 * resolved into the order they run in.
 *
 * Scripts CHAIN: the collection, every ancestor folder and the request all run.
 * Higher `priority` runs first; equal priority runs collection → outer folder →
 * inner folder → request. The chain and the stored script forms are resolved in
 * packages/app-logic/src/script_chain; this module projects the inputs and keeps the UI glue.
 */

import type {
  CollectionFolder,
  CollectionSettings,
  ScriptPhase,
  ScriptPriorities,
  ScriptSettings,
} from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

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
  return unwrapAppLogic<number>(appLogic.scriptChainNormalizePriority(JSON.stringify(value) ?? 'null'));
}

type ChainCollection = { id: string; name: string; settings?: CollectionSettings } | null | undefined;

/** The fields of a collection or folder the chain reads: its scripts, never the rest of its settings. */
function chainSource(source: { id: string; name?: string; parent_folder_id?: string | null; settings?: unknown }) {
  return {
    id: source.id,
    name: source.name,
    parent_folder_id: source.parent_folder_id,
    settings: { scripts: (source.settings as { scripts?: unknown } | null | undefined)?.scripts },
  };
}

/**
 * The chain's inputs. Only the folders from the root down to `folderId` can contribute, so
 * their ancestry is resolved first from ids alone and only those folders' scripts are sent
 * (an editor resolves the chain on every keystroke).
 */
function chainInput(collection: ChainCollection, folders: readonly CollectionFolder[], folderId: string | null | undefined) {
  let path: number[] = [];
  if (folderId && folders.length > 0) {
    const links = JSON.stringify(folders.map((f) => ({ id: f.id, parent_folder_id: f.parent_folder_id })));
    path = unwrapAppLogic<number[]>(appLogic.scriptChainFolderAncestry(links, folderId));
  }
  return {
    collection: collection ? chainSource(collection) : null,
    folders: path.map((i) => chainSource(folders[i])),
    folderId: folderId || null,
  };
}

/**
 * Every script that runs for `phase` on a request in `folderId`, in run order.
 * Empty / whitespace-only scripts are skipped. Sorted by priority (high first),
 * ties by depth (collection first, request last).
 */
export function resolveScriptChain(
  collection: ChainCollection,
  folders: CollectionFolder[],
  folderId: string | null | undefined,
  requestScript: RequestScript | null | undefined,
  phase: ScriptPhase
): ScriptChainEntry[] {
  return unwrapAppLogic<ScriptChainEntry[]>(
    appLogic.scriptChainResolve(
      JSON.stringify({ ...chainInput(collection, folders, folderId), requestScript: requestScript ?? null, phase })
    )
  );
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
  return unwrapAppLogic<ScriptPriorities>(
    appLogic.scriptChainPriorities(JSON.stringify({ script_priorities: config?.script_priorities }))
  );
}

/** Priority of the request's own script for `phase` (default 0). */
export function getRequestScriptPriority(config: Record<string, any> | null | undefined, phase: ScriptPhase): number {
  return getScriptPriorities(config)[phase] ?? 0;
}

/** `config` with `script_priorities` set to `priorities`, or without the key when `null`. */
function withPriorityKey(config: Record<string, any> | null | undefined, priorities: ScriptPriorities | null) {
  const next = { ...(config || {}) };
  if (priorities) next.script_priorities = priorities;
  else delete next.script_priorities;
  return next;
}

/** Endpoint config with `script_priorities[phase]` set (0 / invalid removes the key). */
export function withRequestScriptPriority(
  config: Record<string, any> | null | undefined,
  phase: ScriptPhase,
  priority: unknown
): Record<string, any> {
  const priorities = unwrapAppLogic<ScriptPriorities | null>(
    appLogic.scriptChainWithRequestPriority(
      JSON.stringify({ script_priorities: config?.script_priorities }),
      phase,
      JSON.stringify(priority) ?? 'null'
    )
  );
  return withPriorityKey(config, priorities);
}

/** The request's own script for `phase` from its endpoint config (legacy `post_request_script` too). */
export function getRequestScript(
  config: Record<string, any> | null | undefined,
  phase: ScriptPhase
): RequestScript | undefined {
  const keys = {
    [REQUEST_SCRIPT_CONFIG_KEYS[phase]]: config?.[REQUEST_SCRIPT_CONFIG_KEYS[phase]],
    post_request_script: config?.post_request_script,
    script_priorities: config?.script_priorities,
  };
  return unwrapAppLogic<RequestScript | null>(appLogic.scriptChainRequestScript(JSON.stringify(keys), phase)) ?? undefined;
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
  const scripts = (settings as { scripts?: unknown } | null | undefined)?.scripts;
  return unwrapAppLogic<ScriptFormState>(appLogic.scriptChainFormFromSettings(JSON.stringify({ scripts })));
}

/** Persisted `scripts` value from the form; phases with no code are dropped, `undefined` if none. */
export function buildScriptSettings(form: ScriptFormState): ScriptSettings | undefined {
  return unwrapAppLogic<ScriptSettings | null>(appLogic.scriptChainBuildSettings(JSON.stringify(form))) ?? undefined;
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
  collection: ChainCollection,
  folders: CollectionFolder[],
  level: ScriptSettingsLevel,
  draft: ScriptFormState,
  phase: ScriptPhase
): ScriptChainEntry[] {
  return unwrapAppLogic<ScriptChainEntry[]>(
    appLogic.scriptChainPreview(
      JSON.stringify({ ...chainInput(collection, folders, level.type === 'folder' ? level.folderId : null), level, draft, phase })
    )
  );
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
  collection: ChainCollection,
  folders: CollectionFolder[],
  folderId: string | null | undefined,
  requestScripts: Partial<Record<ScriptPhase, RequestScript | null | undefined>>,
  disabledIds?: readonly string[] | null
): ScriptChains {
  return unwrapAppLogic<ScriptChains>(
    appLogic.scriptChainResolveAll(
      JSON.stringify({
        ...chainInput(collection, folders, folderId),
        requestScripts,
        disabledIds: disabledIds ?? null,
      })
    )
  );
}

/** Endpoint config with `script_priorities` replaced (zeros dropped; the key removed when empty). */
export function withScriptPriorities(
  config: Record<string, any> | null | undefined,
  priorities: ScriptPriorities | null | undefined
): Record<string, any> {
  const next = withPriorityKey(config, null);
  const merged = unwrapAppLogic<ScriptPriorities | null>(
    appLogic.scriptChainWithPriorities(JSON.stringify(priorities ?? null))
  );
  return merged ? { ...next, script_priorities: merged } : next;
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
  return appLogic.scriptChainPriorityInputText(draft, stored ?? undefined);
}
