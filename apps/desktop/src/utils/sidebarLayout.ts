export type SidebarSectionTab = 'collections' | 'workflows';

export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 500;
export const SIDEBAR_DEFAULT_WIDTH = 256;
export const LEFT_RAIL_WIDTH = 44;
export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'api_lab_sidebar_collapsed';

/**
 * Computes clamped sidebar width relative to the sidebar's left edge
 * (compensating for the far-left activity rail width).
 */
export function computeSidebarWidth(
  clientX: number,
  asideLeft: number,
  minWidth = SIDEBAR_MIN_WIDTH,
  maxWidth = SIDEBAR_MAX_WIDTH
): number {
  const raw = Math.round(clientX - asideLeft);
  if (!Number.isFinite(raw)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.max(minWidth, Math.min(maxWidth, raw));
}

/**
 * Resolves clicking a primary left-pane rail item:
 * - Clicking the currently active tab toggles sidebar collapsed state.
 * - Clicking a different tab switches to that tab and expands the sidebar.
 */
export function resolveRailTabSelection(
  currentTab: SidebarSectionTab,
  currentCollapsed: boolean,
  clickedTab: SidebarSectionTab
): { tab: SidebarSectionTab; collapsed: boolean } {
  if (clickedTab === currentTab) {
    return { tab: currentTab, collapsed: !currentCollapsed };
  }
  return { tab: clickedTab, collapsed: false };
}

export function parseStoredSidebarCollapsed(raw: string | null | undefined): boolean {
  return raw === '1' || raw === 'true';
}

/** Next collapsed state when the sidebar toggle (Ctrl/Cmd+B, palette) fires. */
export function resolveSidebarToggle(currentCollapsed: boolean): boolean {
  return !currentCollapsed;
}

export interface SidebarToggleKeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
}

/**
 * Whether a keydown should toggle the main sidebar (Ctrl+B on Windows/Linux,
 * Cmd+B on macOS).
 *
 * Ctrl/Cmd+B is global: it also fires while focus is inside text inputs and the
 * code editors, because the app's editors are plain textareas with no "bold"
 * binding (same behaviour as VS Code). A component that genuinely needs Ctrl+B
 * (e.g. a future rich-text field) can claim it by calling `preventDefault()` in
 * its own keydown handler, which this function respects. Shift/Alt variants are
 * excluded (AltGr on Windows reports Ctrl+Alt), and auto-repeat is ignored so a
 * held key does not flicker the sidebar.
 */
export function shouldToggleSidebarFromKeyEvent(event: SidebarToggleKeyEventLike): boolean {
  if (event.defaultPrevented || event.repeat) return false;
  const isMod = !!(event.ctrlKey || event.metaKey);
  if (!isMod || event.shiftKey || event.altKey) return false;
  return event.key === 'b' || event.key === 'B';
}

/** Platform-aware label for the sidebar toggle shortcut (used in tooltips). */
export function getSidebarToggleShortcutLabel(isMac: boolean): string {
  return isMac ? '⌘B' : 'Ctrl+B';
}

/** Tooltip for a rail tab button, including the sidebar toggle shortcut. */
export function getRailTabTitle(label: string, isActive: boolean, isMac: boolean): string {
  const shortcut = getSidebarToggleShortcutLabel(isMac);
  return isActive ? `${label} (click or ${shortcut} to collapse sidebar)` : `${label} (${shortcut} toggles sidebar)`;
}

export interface SystemTabSidebarTransition {
  /** Sidebar collapsed state to apply now. */
  collapsed: boolean;
  /** User's own collapsed state to remember while a system tab is focused (null when not on one). */
  saved: boolean | null;
  /** True when leaving a system tab: the restored value is the user's choice and should be persisted. */
  persist: boolean;
}

/**
 * Sidebar behaviour when focus moves into or out of a system tab
 * (Environments, Settings, Workspaces). Entering hides the sidebar and
 * remembers the user's state; leaving restores exactly that state, so a user
 * who had collapsed the sidebar keeps it collapsed. Returns null when focus
 * stays on the same side (nothing to do).
 */
export function resolveSystemTabSidebar(
  wasSystem: boolean,
  isSystem: boolean,
  currentCollapsed: boolean,
  saved: boolean | null
): SystemTabSidebarTransition | null {
  if (!wasSystem && isSystem) {
    return { collapsed: true, saved: currentCollapsed, persist: false };
  }
  if (wasSystem && !isSystem) {
    return { collapsed: saved ?? currentCollapsed, saved: null, persist: true };
  }
  return null;
}
