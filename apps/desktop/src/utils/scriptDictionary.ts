/**
 * Script Dictionary: in-app reference of everything a request / workflow script can do.
 *
 * The content, filtering and Markdown export live in Rust
 * (packages/app-logic/src/editor/dictionary.rs), next to the script completion catalog the
 * entries document; its tests keep the two in sync. These wrappers serve
 * `components/request/ScriptDictionary.tsx` and keep the keyboard rules.
 */
import { appLogic, unwrapAppLogic } from './appLogic.ts';

export type ScriptPhase = 'pre' | 'before-response' | 'after-response' | 'workflow';
export type ScriptProtocol = 'http' | 'grpc';

export const SCRIPT_PHASES: readonly ScriptPhase[] = ['pre', 'before-response', 'after-response', 'workflow'];
export const SCRIPT_PROTOCOLS: readonly ScriptProtocol[] = ['http', 'grpc'];

export const SCRIPT_PHASE_LABELS: Record<ScriptPhase, string> = {
  pre: 'Pre Request',
  'before-response': 'Before Response',
  'after-response': 'After Response',
  workflow: 'Workflow',
};

export const SCRIPT_PROTOCOL_LABELS: Record<ScriptProtocol, string> = {
  http: 'HTTP',
  grpc: 'gRPC',
};

export interface ScriptDictionaryEntry {
  /** Stable id, unique across the dictionary. */
  id: string;
  /** API signature, or the recipe title when `kind` is `'recipe'`. */
  signature: string;
  description: string;
  phases: readonly ScriptPhase[];
  protocols: readonly ScriptProtocol[];
  example: string;
  /** `scriptCompletions.ts` catalog paths this entry documents. */
  paths: readonly string[];
  /** `'recipe'` = complete worked example rather than a single API member. */
  kind?: 'api' | 'recipe';
}

export interface ScriptDictionarySection {
  id: string;
  title: string;
  description: string;
  /** Extra prose shown before the entries (ordered steps, rules). */
  notes?: readonly string[];
  entries: readonly ScriptDictionaryEntry[];
}

let dictionary: readonly ScriptDictionarySection[] | null = null;

/** Every section, in display order (loaded from Rust on first use). */
export function getScriptDictionary(): readonly ScriptDictionarySection[] {
  dictionary ??= unwrapAppLogic<ScriptDictionarySection[]>(appLogic.scriptDictionary());
  return dictionary;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export interface ScriptDictionaryFilter {
  query?: string;
  protocol?: ScriptProtocol | 'all';
}

interface FilteredSection {
  section: number;
  /** Matching entry indices; null = notes-only section kept whole. */
  entries: number[] | null;
}

/**
 * Sections with only the entries matching the protocol and (all-terms, case-insensitive) text
 * filter. Notes-only sections (Basics) are kept when there is no text query or their prose
 * matches it; other empty sections are dropped.
 */
export function filterScriptDictionary(filter: ScriptDictionaryFilter): ScriptDictionarySection[] {
  const sections = getScriptDictionary();
  const kept = unwrapAppLogic<FilteredSection[]>(
    appLogic.scriptDictionaryFilter(filter.query ?? '', filter.protocol ?? '')
  );
  return kept.map(({ section, entries }) => {
    const source = sections[section];
    return entries ? { ...source, entries: entries.map((i) => source.entries[i]) } : source;
  });
}

/** Every entry, flattened in display order. */
export function allScriptDictionaryEntries(): ScriptDictionaryEntry[] {
  return getScriptDictionary().flatMap((s) => s.entries);
}

// ---------------------------------------------------------------------------
// Labels & Markdown
// ---------------------------------------------------------------------------

/** Short name for the method index: the signature up to its first space, paren, colon or `=`. */
export function scriptDictionaryEntryLabel(entry: Pick<ScriptDictionaryEntry, 'signature' | 'kind'>): string {
  return appLogic.scriptDictionaryEntryLabel(entry.signature, entry.kind === 'recipe');
}

/** Phase / protocol line for the panel; parts covering everything are omitted ('' when universal). */
export function formatScriptScope(entry: Pick<ScriptDictionaryEntry, 'phases' | 'protocols'>): string {
  return unwrapAppLogic<string>(
    appLogic.scriptDictionaryScope(JSON.stringify(entry.phases), JSON.stringify(entry.protocols))
  );
}

export function scriptDictionaryEntryToMarkdown(entry: ScriptDictionaryEntry, headingLevel = 3): string {
  return unwrapAppLogic<string>(appLogic.scriptDictionaryEntryMarkdown(JSON.stringify(entry), headingLevel));
}

export function scriptDictionarySectionToMarkdown(section: ScriptDictionarySection, headingLevel = 2): string {
  return unwrapAppLogic<string>(appLogic.scriptDictionarySectionMarkdown(JSON.stringify(section), headingLevel));
}

/** The whole built-in dictionary as one Markdown document. */
export function scriptDictionaryToMarkdown(): string {
  return appLogic.scriptDictionaryMarkdown();
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

/** Shortcut that toggles the dictionary while a script editor has focus: F1. */
export const SCRIPT_DICTIONARY_SHORTCUT_LABEL = 'F1';

export function isScriptDictionaryShortcut(e: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  return e.key === 'F1' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

/**
 * What F1 does: inside the open panel it closes it and returns focus to the button (the same
 * path as Escape, so the next F1 is still in scope); inside the editor it toggles; elsewhere
 * nothing.
 */
export function scriptDictionaryShortcutAction(focus: {
  inScope: boolean;
  inPanel: boolean;
}): 'close-and-refocus' | 'toggle' | null {
  if (focus.inPanel) return 'close-and-refocus';
  if (focus.inScope) return 'toggle';
  return null;
}
