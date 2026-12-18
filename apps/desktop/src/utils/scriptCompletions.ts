/**
 * Autocompletion for the JavaScript script editors (request pre/post scripts, workflow
 * assert/condition/transform scripts and workflow evaluate nodes).
 *
 * The logic lives in Rust (packages/app-logic/src/editor/script.rs): the catalog of the `pm`
 * API the runtimes actually expose (`hookRunner.ts` for request + workflow assert/transform
 * scripts, `workflowEvaluate.ts` for evaluate nodes), tagged with the script contexts each
 * entry is available in, the caret analysis, ranking and insertion. These wrappers keep the
 * types, the auto-open rule and runtime-registered entries.
 *
 * Adding entries: add them to the Rust catalog (or call `registerScriptCompletions` from the
 * module that implements the API). Every entry's parent path must exist too, e.g.
 * `pm.workflow.input.get` needs `pm.workflow` and `pm.workflow.input`. Call results are written
 * as `name()` segments (`pm.expect().to`). New runtimes get a new `ScriptContext` value.
 */
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import type { CompletionItem } from './specCompletion.ts';

/** Where a script runs; decides which globals and `pm` members exist. */
export type ScriptContext =
  /** HTTP request pre-request script (`runBeforeHook`). */
  | 'http-pre'
  /** HTTP request post-response script (`runAfterHook`). */
  | 'http-post'
  /** gRPC request pre-request script. */
  | 'grpc-pre'
  /** gRPC request post-response script. */
  | 'grpc-post'
  /** HTTP request Before Response script (`runBeforeResponseHook`): writable `pm.response`. */
  | 'http-before-response'
  /** gRPC request Before Response script: writable `pm.response` body and metadata. */
  | 'grpc-before-response'
  /** Workflow assert / condition / transform scripts (`evaluateAssertions` -> `runAfterHook`). */
  | 'workflow-script'
  /** Workflow evaluate node script (`executeEvaluateScript`). */
  | 'workflow-evaluate'
  /** Custom Display node script (`executeDisplayScript`: evaluate sandbox + `pm.workflow.input` / `.display`). */
  | 'workflow-display';

/** `'any'` offers the union of every context (used when the editor does not know its runtime). */
export type ScriptCompletionContext = ScriptContext | 'any';

export type ScriptEntryKind = 'global' | 'namespace' | 'property' | 'method';

export interface ScriptCompletionEntry {
  /** Dot path from the global scope; call results are `name()` segments, e.g. `pm.expect().to`. */
  path: string;
  kind: ScriptEntryKind;
  /** Shown in the detail footer, e.g. `get(key: string): string | undefined`. */
  signature: string;
  doc: string;
  /** Contexts the entry exists in; omitted = every context. */
  contexts?: readonly ScriptContext[];
}

export interface ScriptCompletionResult {
  kind: 'member' | 'root' | 'variable';
  /** Text range replaced when an item is accepted. */
  replaceStart: number;
  replaceEnd: number;
  query: string;
  items: CompletionItem[];
}

export interface ScriptCompletionOptions {
  context?: ScriptCompletionContext;
  /** Known variable names offered inside `pm.environment.get('|')` and friends. */
  variableNames?: readonly string[];
  catalog?: readonly ScriptCompletionEntry[];
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

let builtin: readonly ScriptCompletionEntry[] | null = null;

/** The built-in catalog, in display order (loaded from Rust on first use). */
export function getBuiltinScriptCompletions(): readonly ScriptCompletionEntry[] {
  builtin ??= unwrapAppLogic<ScriptCompletionEntry[]>(appLogic.scriptCatalog());
  return builtin;
}

const extraEntries: ScriptCompletionEntry[] = [];

/**
 * Adds entries to the default catalog (e.g. from the module implementing a new `pm.*` API).
 * Returns a function that removes them again.
 */
export function registerScriptCompletions(entries: readonly ScriptCompletionEntry[]): () => void {
  extraEntries.push(...entries);
  return () => {
    for (const entry of entries) {
      const idx = extraEntries.indexOf(entry);
      if (idx >= 0) extraEntries.splice(idx, 1);
    }
  };
}

export function getScriptCompletionCatalog(): readonly ScriptCompletionEntry[] {
  return extraEntries.length > 0 ? [...getBuiltinScriptCompletions(), ...extraEntries] : getBuiltinScriptCompletions();
}

// ---------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------

/**
 * Suggestions at `cursor`, or null when nothing applies. `items` is already ranked
 * (prefix matches first, then substring, catalog order within a group).
 */
export function getScriptCompletions(
  text: string,
  cursor: number,
  options: ScriptCompletionOptions = {}
): ScriptCompletionResult | null {
  // The built-in catalog is already in Rust; only a replaced or extended one is sent.
  const catalog = options.catalog ?? (extraEntries.length > 0 ? getScriptCompletionCatalog() : undefined);
  const request = JSON.stringify({
    context: options.context ?? 'any',
    variableNames: options.variableNames ?? [],
    ...(catalog ? { catalog } : {}),
  });
  return unwrapAppLogic<ScriptCompletionResult | null>(
    appLogic.scriptCompletions(text, Math.max(0, cursor), request)
  );
}

/** Whether suggestions should pop up while typing (Ctrl+Space always opens them). */
export function shouldAutoOpenScriptCompletion(result: ScriptCompletionResult | null): boolean {
  if (!result || result.items.length === 0) return false;
  if (result.kind === 'root') return result.query.length >= 2;
  return true;
}

/** Text after accepting `item`; methods get `()` with the caret inside when they take arguments. */
export function applyScriptCompletion(
  text: string,
  result: Pick<ScriptCompletionResult, 'replaceStart' | 'replaceEnd'>,
  item: CompletionItem
): { text: string; cursor: number } {
  return unwrapAppLogic<{ text: string; cursor: number }>(
    appLogic.scriptApplyCompletion(
      text,
      result.replaceStart,
      result.replaceEnd,
      item.label,
      item.kind === 'method',
      item.signature ?? '()'
    )
  );
}
