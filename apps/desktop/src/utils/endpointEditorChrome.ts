/**
 * Shared chrome for endpoint editors (HTTP, gRPC, FIX): breadcrumb row, command bar,
 * tab strip, section headers and form controls. The class strings mirror the markup in
 * `HttpRequestEditor` / `GrpcRequestEditor` so editors built on these constants line up
 * pixel-for-pixel with them.
 */

// ── Breadcrumb row ────────────────────────────────────────────────────────────
export const EDITOR_BREADCRUMB_ROW_CLASS =
  'px-4 py-2 flex items-center justify-between text-xs select-none flex-shrink-0';
export const EDITOR_BREADCRUMB_TRAIL_CLASS =
  'flex items-center gap-1.5 font-mono text-[11px] truncate mr-2 min-w-0';
export const EDITOR_BREADCRUMB_SEGMENT_CLASS =
  'text-zinc-400 hover:text-zinc-200 hover:underline flex-shrink-0 transition';
export const EDITOR_BREADCRUMB_SEPARATOR_CLASS = 'text-zinc-600 flex-shrink-0';
export const EDITOR_BREADCRUMB_UNSAVED_CLASS = 'text-zinc-500 flex-shrink-0';
export const EDITOR_RENAME_INPUT_CLASS =
  'bg-zinc-900 border border-primary/50 text-white font-semibold text-[11px] font-mono px-1.5 py-0.5 rounded outline-none h-5 flex-shrink-0';
export const EDITOR_RENAME_BUTTON_CLASS =
  'text-white font-semibold hover:text-primary transition truncate text-left flex-shrink-0';
export const EDITOR_BREADCRUMB_ACTIONS_CLASS = 'flex items-center gap-2 flex-shrink-0';
export const EDITOR_STATUS_CHIP_CLASS =
  'text-[10px] font-mono text-zinc-300 bg-zinc-900 border border-zinc-800 px-2 py-0.5 rounded select-text';
export const EDITOR_SAVE_BUTTON_CLASS =
  'flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:text-white bg-zinc-900 hover:bg-zinc-850 border border-zinc-800 rounded-md transition shadow-sm disabled:opacity-50';

// ── Command bar (URL / address bar + primary action) ─────────────────────────
export const EDITOR_COMMAND_ROW_CLASS = 'px-4 pb-2.5 flex items-center gap-2 flex-shrink-0';
export const EDITOR_COMMAND_FIELD_CLASS =
  'flex-1 min-w-0 flex items-center bg-zinc-900 border border-zinc-800 rounded h-9 focus-within:border-primary transition overflow-hidden';
export const EDITOR_COMMAND_DIVIDER_CLASS = 'h-4 w-px bg-zinc-800 mx-1 flex-shrink-0';
export const EDITOR_COMMAND_INPUT_CLASS =
  'w-full h-full text-xs font-mono bg-transparent border-0 focus:outline-none';
export const EDITOR_PRIMARY_ACTION_CLASS =
  'px-4 py-2 bg-primary hover:bg-primary-hover active:bg-amber-700 disabled:opacity-50 text-white font-semibold rounded text-xs flex items-center gap-1.5 transition h-9 flex-shrink-0 cursor-pointer shadow-sm';
/** Stop/cancel state of the primary action (gRPC "Cancel", FIX "Disconnect"). */
export const EDITOR_SECONDARY_ACTION_CLASS =
  'px-4 py-2 bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 disabled:opacity-50 text-zinc-200 font-semibold rounded text-xs flex items-center gap-1.5 transition h-9 flex-shrink-0 cursor-pointer shadow-sm';

// ── Tab strip ────────────────────────────────────────────────────────────────
export const EDITOR_TAB_STRIP_CLASS =
  'px-4 border-b border-zinc-800 flex items-center justify-between gap-4 text-xs select-none bg-zinc-950 flex-shrink-0';

/** Class for one tab in the editor tab strip; matches HTTP/gRPC tab buttons. */
export function getEditorTabClass(active: boolean): string {
  return `py-2 flex items-center gap-1.5 font-medium border-b-2 transition ${
    active ? 'border-primary text-zinc-100' : 'border-transparent text-zinc-400 hover:text-zinc-200'
  }`;
}

// ── Section headers & form controls ──────────────────────────────────────────
export const EDITOR_SECTION_BAR_CLASS =
  'h-8 flex items-center gap-2 px-4 border-b border-zinc-800 bg-zinc-950 flex-shrink-0';
export const EDITOR_SECTION_TITLE_CLASS =
  'text-[11px] font-semibold uppercase tracking-wider text-zinc-400';
export const EDITOR_FIELD_LABEL_CLASS =
  'block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1 truncate';
/** Bordered h-7 shell that hosts a `VariableInput` (same as KeyValueTable value cells). */
export const EDITOR_INPUT_SHELL_CLASS =
  'w-full bg-zinc-900 border border-zinc-800 rounded focus-within:border-zinc-700 h-7 flex items-center';
export const EDITOR_INPUT_CLASS = 'w-full h-full text-xs font-mono';
/** Native input inside an `EDITOR_INPUT_SHELL_CLASS` shell. */
export const EDITOR_NATIVE_INPUT_CLASS =
  'w-full h-full bg-transparent px-3 text-xs font-mono text-zinc-200 focus:outline-none';
/** Trigger override for `<Select>` so it lines up with h-7 inputs. */
export const EDITOR_SELECT_TRIGGER_CLASS = 'h-7';
/** Small secondary button used inside h-8 section bars. */
export const EDITOR_BAR_BUTTON_CLASS =
  'h-6 px-2 inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 hover:border-zinc-700 text-[11px] font-medium text-zinc-400 hover:text-zinc-200 transition disabled:opacity-40 disabled:cursor-not-allowed';
/** Segmented control (e.g. Raw / Advanced, All / In / Out) inside h-8 section bars. */
export const EDITOR_SEGMENTED_GROUP_CLASS =
  'flex items-center h-6 border border-zinc-800 rounded overflow-hidden';

export function getEditorSegmentClass(active: boolean): string {
  return `h-full px-2 inline-flex items-center gap-1 text-[10px] font-mono uppercase transition ${
    active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
  }`;
}

// ── Breadcrumb logic ─────────────────────────────────────────────────────────

/** Collection segment label: upper-cased collection name, or a neutral fallback while loading. */
export function getBreadcrumbCollectionLabel(name: string | null | undefined): string {
  const trimmed = (name || '').trim();
  return trimmed ? trimmed.toUpperCase() : 'COLLECTION';
}

export type EndpointRenameOutcome =
  /** Empty or unchanged input: restore the current name, no request. */
  | { kind: 'unchanged'; name: string }
  /** Untitled (never persisted) endpoint: rename the open tab only. */
  | { kind: 'local'; name: string }
  /** Persisted endpoint: PATCH the new name to the server. */
  | { kind: 'remote'; name: string };

/**
 * Decides what committing the inline breadcrumb rename does, mirroring the HTTP editor:
 * blank or unchanged → no-op, untitled tabs rename locally, saved endpoints PATCH.
 */
export function resolveEndpointRename(
  input: string,
  currentName: string,
  isUntitled: boolean
): EndpointRenameOutcome {
  const trimmed = input.trim();
  if (!trimmed || trimmed === currentName) return { kind: 'unchanged', name: currentName };
  return isUntitled ? { kind: 'local', name: trimmed } : { kind: 'remote', name: trimmed };
}
