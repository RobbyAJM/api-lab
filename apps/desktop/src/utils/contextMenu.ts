/**
 * App-wide context menu model.
 *
 * The OS / webview right-click menu is suppressed everywhere. Right-clicks resolve
 * to one of two things:
 *
 * 1. A feature menu: an element whose React `onContextMenu` handler calls
 *    `e.preventDefault()` + `e.stopPropagation()` keeps rendering its own menu
 *    (sidebar tree rows, workflow list, endpoint tab bar). Those handlers should
 *    call `closeAllContextMenus()` so any other open menu closes first.
 * 2. The shared app menu (`<ContextMenuHost />`). Its items are resolved from
 *    `data-context-menu="<scope>"` attributes on the target and its ancestors
 *    (innermost scope wins) against providers registered with
 *    `registerContextMenuProvider(scope, provider)`. When no provider returns
 *    entries, the default menu (Refresh only) is shown.
 *
 * Everything in this file is DOM-free so it can be unit tested with node:test.
 */

export const CONTEXT_MENU_CLOSE_EVENT = 'api-lab:close-context-menus';

/** Attribute that tags an element subtree with a context-menu scope id. */
export const CONTEXT_MENU_SCOPE_ATTRIBUTE = 'data-context-menu';

/**
 * Dispatches a global event to close any currently open context menus.
 */
export function closeAllContextMenus(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(CONTEXT_MENU_CLOSE_EVENT));
  }
}

// ---------------------------------------------------------------------------
// Entry model
// ---------------------------------------------------------------------------

export interface ContextMenuActionEntry {
  type?: 'item';
  id: string;
  label: string;
  /** Display-only shortcut hint, e.g. "Ctrl+R". */
  shortcut?: string;
  /** Renders the item in the destructive (red) style. */
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface ContextMenuSeparatorEntry {
  type: 'separator';
  id: string;
}

export type ContextMenuEntry = ContextMenuActionEntry | ContextMenuSeparatorEntry;

export function isContextMenuSeparator(entry: ContextMenuEntry): entry is ContextMenuSeparatorEntry {
  return entry.type === 'separator';
}

export function contextMenuSeparator(id: string): ContextMenuSeparatorEntry {
  return { type: 'separator', id };
}

/**
 * Removes leading, trailing and consecutive separators so providers can
 * concatenate groups freely without producing empty dividers.
 */
export function normalizeContextMenuEntries(entries: readonly ContextMenuEntry[]): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  for (const entry of entries) {
    if (isContextMenuSeparator(entry)) {
      if (out.length === 0 || isContextMenuSeparator(out[out.length - 1])) continue;
    }
    out.push(entry);
  }
  while (out.length > 0 && isContextMenuSeparator(out[out.length - 1])) out.pop();
  return out;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const REFRESH_CONTEXT_MENU_ITEM_ID = 'app.refresh';

function reloadWindow(): void {
  if (typeof window !== 'undefined') window.location.reload();
}

/** The "Refresh" item: reloads the app window. */
export function createRefreshContextMenuEntry(reload: () => void = reloadWindow): ContextMenuActionEntry {
  return { id: REFRESH_CONTEXT_MENU_ITEM_ID, label: 'Refresh', onSelect: reload };
}

/** Default app-wide menu shown wherever no feature supplies items. */
export function getDefaultContextMenuEntries(reload?: () => void): ContextMenuEntry[] {
  return [createRefreshContextMenuEntry(reload)];
}

// ---------------------------------------------------------------------------
// Target inspection
// ---------------------------------------------------------------------------

/** Minimal element shape used for scope / editable detection (DOM-free for tests). */
export interface ContextMenuTargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  readOnly?: boolean;
  getAttribute?: (name: string) => string | null;
  parentElement?: ContextMenuTargetLike | null;
}

/**
 * Collects `data-context-menu` scope ids from the target up through its ancestors,
 * innermost first. A single attribute may list several space-separated scopes.
 */
export function getContextMenuScopes(target: ContextMenuTargetLike | null | undefined): string[] {
  const scopes: string[] = [];
  let node = target ?? null;
  while (node) {
    const raw = node.getAttribute?.(CONTEXT_MENU_SCOPE_ATTRIBUTE);
    if (raw) {
      for (const scope of raw.split(/\s+/)) {
        if (scope && !scopes.includes(scope)) scopes.push(scope);
      }
    }
    node = node.parentElement ?? null;
  }
  return scopes;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/** True when the target is a text field, textarea or contenteditable region. */
export function isEditableContextMenuTarget(target: ContextMenuTargetLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUT_TYPES.has((target.type ?? 'text').toLowerCase());
  return false;
}

// ---------------------------------------------------------------------------
// Native event handling decision
// ---------------------------------------------------------------------------

export interface NativeContextMenuEventLike {
  defaultPrevented: boolean;
  shiftKey?: boolean;
}

export type NativeContextMenuDecision =
  /** A feature handler already took over (it called preventDefault). */
  | 'feature'
  /** Dev escape hatch: Shift+right-click in dev builds keeps the webview menu (Inspect Element). */
  | 'native'
  /** Suppress the OS menu and show the shared app menu. */
  | 'app';

export function resolveNativeContextMenuDecision(
  event: NativeContextMenuEventLike,
  options: { isDev?: boolean } = {}
): NativeContextMenuDecision {
  if (event.defaultPrevented) return 'feature';
  if (options.isDev && event.shiftKey) return 'native';
  return 'app';
}

/**
 * Keyboard-invoked context menus (Shift+F10 / Menu key) report a (0,0) pointer.
 * Fall back to the target's top-left corner in that case.
 */
export function resolveContextMenuPoint(
  event: { clientX: number; clientY: number },
  targetRect?: { left: number; top: number; height: number } | null
): { x: number; y: number } {
  if ((event.clientX !== 0 || event.clientY !== 0) || !targetRect) {
    return { x: event.clientX, y: event.clientY };
  }
  return { x: targetRect.left, y: targetRect.top + targetRect.height };
}

// ---------------------------------------------------------------------------
// Provider registry
// ---------------------------------------------------------------------------

export interface ContextMenuResolveContext {
  /** The element that was right-clicked. */
  target: ContextMenuTargetLike | null;
  /** Scope ids from innermost to outermost. */
  scopes: string[];
  /** True when the target is a text input / textarea / contenteditable. */
  isEditable: boolean;
  /** Default entries (Refresh) so providers can append them if desired. */
  defaults: ContextMenuEntry[];
}

/**
 * Returns entries for a right-click inside its scope, or null/empty to defer to
 * the next outer scope (and ultimately the default Refresh-only menu).
 */
export type ContextMenuProvider = (
  context: ContextMenuResolveContext
) => ContextMenuEntry[] | null | undefined;

export interface ContextMenuRegistry {
  register: (scope: string, provider: ContextMenuProvider) => () => void;
  resolve: (target: ContextMenuTargetLike | null, defaults?: ContextMenuEntry[]) => ContextMenuEntry[];
  /** Number of providers currently registered for a scope (for tests / diagnostics). */
  count: (scope: string) => number;
}

/**
 * Pure resolution step: innermost scope whose (most recently registered) provider
 * returns non-empty entries wins; otherwise the defaults are used.
 */
export function resolveContextMenuEntries(
  providers: ReadonlyMap<string, readonly ContextMenuProvider[]>,
  context: ContextMenuResolveContext
): ContextMenuEntry[] {
  for (const scope of context.scopes) {
    const list = providers.get(scope);
    if (!list) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      const entries = list[i](context);
      if (entries && entries.length > 0) {
        const normalized = normalizeContextMenuEntries(entries);
        if (normalized.length > 0) return normalized;
      }
    }
  }
  return normalizeContextMenuEntries(context.defaults);
}

export function createContextMenuRegistry(): ContextMenuRegistry {
  const providers = new Map<string, ContextMenuProvider[]>();

  return {
    register(scope, provider) {
      const list = providers.get(scope) ?? [];
      list.push(provider);
      providers.set(scope, list);
      return () => {
        const current = providers.get(scope);
        if (!current) return;
        const idx = current.indexOf(provider);
        if (idx >= 0) current.splice(idx, 1);
        if (current.length === 0) providers.delete(scope);
      };
    },
    resolve(target, defaults = getDefaultContextMenuEntries()) {
      return resolveContextMenuEntries(providers, {
        target,
        scopes: getContextMenuScopes(target),
        isEditable: isEditableContextMenuTarget(target),
        defaults,
      });
    },
    count(scope) {
      return providers.get(scope)?.length ?? 0;
    },
  };
}

/** Shared registry used by `<ContextMenuHost />`. */
export const appContextMenuRegistry: ContextMenuRegistry = createContextMenuRegistry();

/** Registers a provider on the shared app registry. Returns an unregister function. */
export function registerContextMenuProvider(scope: string, provider: ContextMenuProvider): () => void {
  return appContextMenuRegistry.register(scope, provider);
}

// ---------------------------------------------------------------------------
// Keyboard navigation inside the menu
// ---------------------------------------------------------------------------

/**
 * Index of the next focusable (non-separator, enabled) entry in `direction`,
 * wrapping around. `current = -1` starts from the edge. Returns -1 when none.
 */
export function getNextContextMenuIndex(
  entries: readonly ContextMenuEntry[],
  current: number,
  direction: 1 | -1
): number {
  const n = entries.length;
  if (n === 0) return -1;
  let idx = current < 0 ? (direction === 1 ? -1 : n) : current;
  for (let step = 0; step < n; step++) {
    idx = (idx + direction + n) % n;
    const entry = entries[idx];
    if (!isContextMenuSeparator(entry) && !entry.disabled) return idx;
  }
  return -1;
}
