import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition } from '@api-lab/api-types';
import {
  canRedoWorkflowHistory,
  canUndoWorkflowHistory,
  createWorkflowHistory,
  pushWorkflowHistory,
  redoWorkflowHistory,
  resetWorkflowHistory,
  undoWorkflowHistory,
} from './workflowHistory.ts';
import { createDefaultWorkflowDefinition, createUtilityNode } from './workflowSchema.ts';

function withAddedNode(base: WorkflowDefinition, label: string, x: number): WorkflowDefinition {
  const node = createUtilityNode('evaluate', { x, y: 120 }, () => `node_${label}`);
  node.data.label = label;
  return {
    ...base,
    nodes: [...base.nodes, node],
  };
}

describe('workflowHistory', () => {
  it('supports undo, redo, branch truncation, and structural deduplication', () => {
    const v0 = createDefaultWorkflowDefinition();
    const v1 = withAddedNode(v0, 'step1', 320);
    const v2 = withAddedNode(v1, 'step2', 640);

    let hist = createWorkflowHistory(v0);
    assert.equal(canUndoWorkflowHistory(hist), false);
    assert.equal(canRedoWorkflowHistory(hist), false);

    // Pushing an identical snapshot is a no-op
    const dedup = pushWorkflowHistory(hist, structuredClone(v0));
    assert.equal(dedup, hist);

    hist = pushWorkflowHistory(hist, v1);
    hist = pushWorkflowHistory(hist, v2);
    assert.equal(hist.past.length, 2);
    assert.equal(hist.present.nodes.length, 3);
    assert.equal(canUndoWorkflowHistory(hist), true);

    // Undo back to v1
    hist = undoWorkflowHistory(hist);
    assert.equal(hist.present.nodes.length, 2);
    assert.equal(canRedoWorkflowHistory(hist), true);

    // Redo forward to v2
    hist = redoWorkflowHistory(hist);
    assert.equal(hist.present.nodes.length, 3);
    assert.equal(canRedoWorkflowHistory(hist), false);

    // Undo to v1 then push new branch v3 -> clears redo stack
    hist = undoWorkflowHistory(hist);
    const v3 = withAddedNode(v1, 'branch3', 700);
    hist = pushWorkflowHistory(hist, v3);
    assert.equal(canRedoWorkflowHistory(hist), false);
    assert.equal(hist.present.nodes[2].data.label, 'branch3');

    // Reset clears past & future
    const reset = resetWorkflowHistory(v0);
    assert.equal(canUndoWorkflowHistory(reset), false);
    assert.equal(canRedoWorkflowHistory(reset), false);
  });

  it('evicts oldest snapshots beyond maxEntries cap', () => {
    let curr = createDefaultWorkflowDefinition();
    let hist = createWorkflowHistory(curr, 3);
    for (let i = 1; i <= 5; i++) {
      curr = withAddedNode(curr, `n${i}`, i * 200);
      hist = pushWorkflowHistory(hist, curr);
    }
    assert.equal(hist.past.length, 3);
    assert.equal(hist.present.nodes.length, 6);
  });
});
