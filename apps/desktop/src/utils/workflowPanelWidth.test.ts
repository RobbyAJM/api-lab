import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampWorkflowRightPanelWidth,
  computeWorkflowRightPanelDragWidth,
  parseStoredWorkflowRightPanelWidth,
  shouldShowWorkflowMinimap,
  WORKFLOW_MINIMAP_MIN_CANVAS_WIDTH,
  WORKFLOW_CANVAS_MIN_VISIBLE_WIDTH,
  WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH,
  WORKFLOW_RIGHT_PANEL_MAX_WIDTH,
  WORKFLOW_RIGHT_PANEL_MIN_WIDTH,
} from './workflowPanelWidth.ts';

describe('workflowPanelWidth', () => {
  it('clamps to min/max bounds', () => {
    assert.equal(clampWorkflowRightPanelWidth(10), WORKFLOW_RIGHT_PANEL_MIN_WIDTH);
    assert.equal(clampWorkflowRightPanelWidth(5000), WORKFLOW_RIGHT_PANEL_MAX_WIDTH);
    assert.equal(clampWorkflowRightPanelWidth(450.4), 450);
    assert.equal(clampWorkflowRightPanelWidth(Number.NaN), WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH);
  });

  it('keeps a minimum canvas width visible inside narrow containers', () => {
    assert.equal(clampWorkflowRightPanelWidth(700, 900), 900 - WORKFLOW_CANVAS_MIN_VISIBLE_WIDTH);
    // Never below the panel minimum, even in a tiny container.
    assert.equal(clampWorkflowRightPanelWidth(700, 400), WORKFLOW_RIGHT_PANEL_MIN_WIDTH);
  });

  it('widens when dragging the left-edge handle leftward', () => {
    assert.equal(computeWorkflowRightPanelDragWidth(400, 1000, 900), 500);
    assert.equal(computeWorkflowRightPanelDragWidth(400, 1000, 1050), 350);
    assert.equal(computeWorkflowRightPanelDragWidth(400, 1000, 1500), WORKFLOW_RIGHT_PANEL_MIN_WIDTH);
  });

  it('parses persisted widths defensively', () => {
    assert.equal(parseStoredWorkflowRightPanelWidth(null), WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH);
    assert.equal(parseStoredWorkflowRightPanelWidth(''), WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH);
    assert.equal(parseStoredWorkflowRightPanelWidth('abc'), WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH);
    assert.equal(parseStoredWorkflowRightPanelWidth('512'), 512);
    assert.equal(parseStoredWorkflowRightPanelWidth('99999'), WORKFLOW_RIGHT_PANEL_MAX_WIDTH);
  });

  it('hides the minimap only when the canvas is too narrow for it and the toolbar', () => {
    assert.equal(shouldShowWorkflowMinimap(WORKFLOW_MINIMAP_MIN_CANVAS_WIDTH), true);
    assert.equal(shouldShowWorkflowMinimap(WORKFLOW_MINIMAP_MIN_CANVAS_WIDTH - 1), false);
    assert.equal(shouldShowWorkflowMinimap(1200), true);
    assert.equal(shouldShowWorkflowMinimap(undefined), true);
    assert.equal(shouldShowWorkflowMinimap(0), true);
    assert.equal(shouldShowWorkflowMinimap(Number.NaN), true);
  });
});
