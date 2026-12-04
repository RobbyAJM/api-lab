/**
 * System tabs: singleton workbench tabs for app-level screens (Environments,
 * App Settings, Workspaces) that used to live in modals. They sit next to
 * endpoint and workflow tabs in the tab bar and survive workspace switches.
 */

export type SystemTabId = 'environments' | 'settings' | 'workspaces';
export type WorkbenchKind = 'endpoint' | 'workflow' | 'system';

export const SYSTEM_TAB_IDS: readonly SystemTabId[] = ['environments', 'settings', 'workspaces'];

export const SYSTEM_TAB_LABELS: Record<SystemTabId, string> = {
  environments: 'Environments',
  settings: 'Settings',
  workspaces: 'Workspaces',
};

export const SYSTEM_TABS_STORAGE_KEY = 'api_lab_system_tabs';

export interface SystemTabState {
  openSystemTabs: SystemTabId[];
  activeSystemTabId: SystemTabId | null;
}

export function isSystemTabId(value: unknown): value is SystemTabId {
  return typeof value === 'string' && (SYSTEM_TAB_IDS as readonly string[]).includes(value);
}

/** Opens (or focuses) a singleton system tab. Order of already-open tabs is kept. */
export function openSystemTabInState(state: SystemTabState, id: SystemTabId): SystemTabState {
  const openSystemTabs = state.openSystemTabs.includes(id)
    ? state.openSystemTabs
    : [...state.openSystemTabs, id];
  return { openSystemTabs, activeSystemTabId: id };
}

/**
 * Closes a system tab. When the closed tab was the remembered active one, the
 * neighbour to its left (or the new first tab) becomes the remembered active one.
 */
export function closeSystemTabInState(state: SystemTabState, id: SystemTabId): SystemTabState {
  const idx = state.openSystemTabs.indexOf(id);
  if (idx === -1) return state;
  const openSystemTabs = state.openSystemTabs.filter((t) => t !== id);
  if (state.activeSystemTabId !== id) {
    return { openSystemTabs, activeSystemTabId: state.activeSystemTabId };
  }
  const next = openSystemTabs[Math.max(0, idx - 1)] ?? null;
  return { openSystemTabs, activeSystemTabId: next };
}

export interface WorkbenchFallbackInput {
  activeEndpointId: string | null;
  openEndpointIds: string[];
  activeWorkflowId: string | null;
  openWorkflowIds: string[];
  preferredKind?: WorkbenchKind | null;
}

/**
 * Decides which non-system tab kind to show when leaving a system tab.
 * Prefers the kind that was active before the system tab was opened.
 */
export function resolveNonSystemFallbackKind(input: WorkbenchFallbackInput): 'endpoint' | 'workflow' | null {
  const hasEndpoint =
    !!input.activeEndpointId && input.openEndpointIds.includes(input.activeEndpointId);
  const hasWorkflow =
    !!input.activeWorkflowId && input.openWorkflowIds.includes(input.activeWorkflowId);
  if (input.preferredKind === 'workflow' && hasWorkflow) return 'workflow';
  if (input.preferredKind === 'endpoint' && hasEndpoint) return 'endpoint';
  if (hasEndpoint) return 'endpoint';
  if (hasWorkflow) return 'workflow';
  return null;
}

export type WorkbenchTabRef =
  | { kind: 'endpoint'; id: string }
  | { kind: 'workflow'; id: string }
  | { kind: 'system'; id: SystemTabId };

/** Visual order of all tabs in the tab bar: endpoints, then workflows, then system tabs. */
export function buildWorkbenchTabOrder(
  endpointIds: string[],
  workflowIds: string[],
  systemTabs: SystemTabId[]
): WorkbenchTabRef[] {
  return [
    ...endpointIds.map((id) => ({ kind: 'endpoint' as const, id })),
    ...workflowIds.map((id) => ({ kind: 'workflow' as const, id })),
    ...systemTabs.map((id) => ({ kind: 'system' as const, id })),
  ];
}

/** Index of the currently active tab in the combined order, or -1. */
export function findActiveWorkbenchIndex(
  order: WorkbenchTabRef[],
  activeKind: WorkbenchKind | null,
  activeIds: { endpoint: string | null; workflow: string | null; system: SystemTabId | null }
): number {
  if (!activeKind) return -1;
  const activeId = activeIds[activeKind];
  if (!activeId) return -1;
  return order.findIndex((t) => t.kind === activeKind && t.id === activeId);
}

/** Wrapping prev/next across every tab kind. Returns null when there is nothing to move to. */
export function getAdjacentWorkbenchTab(
  order: WorkbenchTabRef[],
  activeIndex: number,
  direction: 'prev' | 'next'
): WorkbenchTabRef | null {
  if (order.length === 0) return null;
  if (activeIndex < 0) return direction === 'next' ? order[0] : order[order.length - 1];
  if (order.length === 1) return null;
  const delta = direction === 'next' ? 1 : -1;
  return order[(activeIndex + delta + order.length) % order.length];
}

export interface StoredSystemTabs extends SystemTabState {
  systemActive: boolean;
}

/** Parses persisted system tab state, dropping anything unknown or duplicated. */
export function parseStoredSystemTabs(raw: string | null): StoredSystemTabs {
  const empty: StoredSystemTabs = { openSystemTabs: [], activeSystemTabId: null, systemActive: false };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    const open: SystemTabId[] = [];
    if (Array.isArray(parsed.openSystemTabs)) {
      for (const id of parsed.openSystemTabs) {
        if (isSystemTabId(id) && !open.includes(id)) open.push(id);
      }
    }
    const active =
      isSystemTabId(parsed.activeSystemTabId) && open.includes(parsed.activeSystemTabId)
        ? parsed.activeSystemTabId
        : open[0] ?? null;
    return {
      openSystemTabs: open,
      activeSystemTabId: active,
      systemActive: parsed.systemActive === true && active !== null,
    };
  } catch {
    return empty;
  }
}

export function serializeSystemTabs(state: StoredSystemTabs): string {
  return JSON.stringify({
    openSystemTabs: state.openSystemTabs,
    activeSystemTabId: state.activeSystemTabId,
    systemActive: state.systemActive,
  });
}
