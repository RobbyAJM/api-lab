import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition } from '@api-lab/api-types';
import { createDefaultWorkflowDefinition, hasWorkflowContentChanged } from './workflowSchema.ts';
import { groupTimelineByStartNode, shouldShowTimelineGroups, toggleTimelineGroupCollapsed } from './workflowConsole.ts';

describe('hasWorkflowContentChanged', () => {
  const def = createDefaultWorkflowDefinition();
  it('ignores key order, volatile fields and whitespace', () => {
    const reordered = JSON.parse(JSON.stringify(def)) as WorkflowDefinition;
    (reordered as any).viewport = { x: 1, y: 2, zoom: 1 };
    (reordered.nodes[0] as any).selected = true;
    reordered.nodes[0].data = { stop_on_failure: true, variables: [], trigger_type: 'manual', label: 'Start' };
    assert.equal(hasWorkflowContentChanged({ name: 'A', definition: def }, { name: ' A ', description: '', definition: reordered }), false);
  });
  it('detects real changes', () => {
    const moved = JSON.parse(JSON.stringify(def)) as WorkflowDefinition;
    moved.nodes[0].position.x += 50;
    assert.equal(hasWorkflowContentChanged({ name: 'A', definition: def }, { name: 'A', definition: moved }), true);
    assert.equal(hasWorkflowContentChanged({ name: 'A', definition: def }, { name: 'B', definition: def }), true);
    assert.equal(hasWorkflowContentChanged({ name: 'A', description: 'x', definition: def }, { name: 'A', description: 'y', definition: def }), true);
  });
});

describe('groupTimelineByStartNode', () => {
  const step = (id: string, start?: string, status = 'passed') =>
    ({ step: { id, nodeId: id, nodeLabel: id, nodeType: 'http_request', status, startNodeId: start, startNodeLabel: start ? `L-${start}` : undefined, startedAt: '', finishedAt: '', durationMs: 0, assertions: [], logs: [] }, stepNumber: 0 }) as any;
  it('groups by start node keeping order and counting failures', () => {
    const groups = groupTimelineByStartNode([step('1', 'a'), step('2', 'b', 'failed'), step('3', 'a'), step('4')]);
    assert.deepEqual(groups.map((g) => [g.label, g.items.map((i) => i.step.id), g.failedCount]), [
      ['L-a', ['1', '3'], 0], ['L-b', ['2'], 1], ['Workflow', ['4'], 0],
    ]);
    assert.equal(shouldShowTimelineGroups(groups), true);
    assert.equal(shouldShowTimelineGroups(groupTimelineByStartNode([step('1', 'a')])), false);
    const c = toggleTimelineGroupCollapsed(new Set(), 'a');
    assert.equal(c.has('a'), true);
    assert.equal(toggleTimelineGroupCollapsed(c, 'a').has('a'), false);
  });
});
