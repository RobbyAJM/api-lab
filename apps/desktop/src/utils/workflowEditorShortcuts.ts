import type { WorkflowEdge } from '@api-lab/api-types';

/**
 * Keyboard + layout helpers for the Workflow editor, kept framework-free so they are unit-testable.
 */

export interface EditorKeyEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/** Ctrl/Cmd + ` toggles the Execution Console. Matches by physical key too (non-US layouts). */
export function isToggleConsoleShortcut(e: EditorKeyEventLike): boolean {
  const mod = Boolean(e.ctrlKey || e.metaKey);
  if (!mod || e.altKey || e.shiftKey) return false;
  return e.key === '`' || e.code === 'Backquote';
}

export function isMacPlatform(platform: string | undefined): boolean {
  return /mac|iphone|ipad/i.test(platform || '');
}

export function formatToggleConsoleShortcut(isMac: boolean): string {
  return isMac ? '⌘`' : 'Ctrl+`';
}

export function getConsoleToggleTitle(consoleVisible: boolean, isMac: boolean): string {
  return `${consoleVisible ? 'Hide Console' : 'Show Console'} (${formatToggleConsoleShortcut(isMac)})`;
}

/** Delete / Backspace removes the selected connection(s) unless the user is typing. */
export function shouldDeleteSelectedEdges(
  e: EditorKeyEventLike,
  opts: { selectedEdgeCount: number; isEditableTarget: boolean; canvasLocked?: boolean }
): boolean {
  if (opts.selectedEdgeCount === 0 || opts.isEditableTarget || opts.canvasLocked) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  return e.key === 'Delete' || e.key === 'Backspace';
}

/** Removes edges by id; returns the same array when nothing matched. */
export function removeEdgesById(edges: WorkflowEdge[], ids: ReadonlySet<string>): WorkflowEdge[] {
  if (ids.size === 0) return edges;
  const next = edges.filter((e) => !ids.has(e.id));
  return next.length === edges.length ? edges : next;
}

// ---------------------------------------------------------------------------
// Full screen canvas layout
// ---------------------------------------------------------------------------

export type WorkflowRightDrawer = 'none' | 'inspector' | 'settings' | 'files';

export interface WorkflowEditorLayout {
  sidebarCollapsed: boolean;
  consoleExpanded: boolean;
  rightDrawer: WorkflowRightDrawer;
}

export const FULL_SCREEN_LAYOUT: Readonly<WorkflowEditorLayout> = Object.freeze({
  sidebarCollapsed: true,
  consoleExpanded: false,
  rightDrawer: 'none',
});

export interface FullScreenTransition {
  /** Layout to apply now */
  layout: WorkflowEditorLayout;
  /** Layout to restore on exit (null once restored) */
  saved: WorkflowEditorLayout | null;
}

/**
 * Toggles full screen: entering remembers the current layout and collapses sidebar, console and
 * right panel; leaving restores exactly what was remembered.
 */
export function toggleFullScreenLayout(
  current: WorkflowEditorLayout,
  saved: WorkflowEditorLayout | null
): FullScreenTransition {
  if (saved) {
    return { layout: { ...saved }, saved: null };
  }
  return { layout: { ...FULL_SCREEN_LAYOUT }, saved: { ...current } };
}

/** Esc leaves full screen when active and nothing else (an input, a modal) owns the key. */
export function shouldExitFullScreenOnKey(
  e: EditorKeyEventLike,
  opts: { isFullScreen: boolean; isEditableTarget: boolean; hasOpenOverlay?: boolean }
): boolean {
  return (
    e.key === 'Escape' && opts.isFullScreen && !opts.isEditableTarget && !opts.hasOpenOverlay
  );
}
