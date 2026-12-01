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
