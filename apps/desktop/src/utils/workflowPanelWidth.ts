/** Width bounds and persistence for the workflow editor's resizable right panel. */
export const WORKFLOW_RIGHT_PANEL_MIN_WIDTH = 320;
export const WORKFLOW_RIGHT_PANEL_MAX_WIDTH = 760;
export const WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH = 380;
/** Canvas width the panel must always leave visible (wide enough for the ~392px bottom toolbar). */
export const WORKFLOW_CANVAS_MIN_VISIBLE_WIDTH = 420;
export const WORKFLOW_RIGHT_PANEL_WIDTH_STORAGE_KEY = 'api_lab_workflow_right_panel_width';
/** Keyboard step (px) for arrow keys on the resize handle. */
export const WORKFLOW_RIGHT_PANEL_KEY_STEP = 16;

/**
 * Clamps a requested panel width to [min, max]. When the editor's container width is
 * known, the max also shrinks so the canvas keeps at least WORKFLOW_CANVAS_MIN_VISIBLE_WIDTH.
 */
export function clampWorkflowRightPanelWidth(width: number, containerWidth?: number): number {
  if (!Number.isFinite(width)) return WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH;
  let max = WORKFLOW_RIGHT_PANEL_MAX_WIDTH;
  if (typeof containerWidth === 'number' && Number.isFinite(containerWidth) && containerWidth > 0) {
    max = Math.min(max, containerWidth - WORKFLOW_CANVAS_MIN_VISIBLE_WIDTH);
  }
  max = Math.max(WORKFLOW_RIGHT_PANEL_MIN_WIDTH, max);
  return Math.round(Math.max(WORKFLOW_RIGHT_PANEL_MIN_WIDTH, Math.min(max, width)));
}

/**
 * Width while dragging the handle on the panel's left edge: moving the pointer left widens it.
 */
export function computeWorkflowRightPanelDragWidth(
  startWidth: number,
  startClientX: number,
  clientX: number,
  containerWidth?: number
): number {
  return clampWorkflowRightPanelWidth(startWidth + (startClientX - clientX), containerWidth);
}

export function parseStoredWorkflowRightPanelWidth(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === '') return WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH;
  const n = Number(raw);
  return Number.isFinite(n) ? clampWorkflowRightPanelWidth(n) : WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH;
}

/**
 * Narrowest canvas on which the bottom-right minimap still clears the centered bottom toolbar
 * (toolbar ~392px + minimap 152px + 12px inset + gap on each side).
 */
export const WORKFLOW_MINIMAP_MIN_CANVAS_WIDTH = 740;

/** Whether the canvas is wide enough to show the minimap without covering the toolbar. */
export function shouldShowWorkflowMinimap(canvasWidth: number | null | undefined): boolean {
  if (typeof canvasWidth !== 'number' || !Number.isFinite(canvasWidth) || canvasWidth <= 0) return true;
  return canvasWidth >= WORKFLOW_MINIMAP_MIN_CANVAS_WIDTH;
}
