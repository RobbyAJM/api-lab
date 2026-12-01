import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition, WorkflowEdge, WorkflowNode } from '@api-lab/api-types';
import {
  applyWorkflowEdgeChanges,
  applyWorkflowNodeChanges,
  applyWorkflowNodeResize,
  areStringSetsEqual,
  createWorkflowDraftSyncController,
  detectNodeDragStateChange,
  filterProtectedNodeRemovals,
  getPrimarySelectedNodeId,
  hasSelectionChanges,
  hasWorkflowEdgeDataChanges,
  hasWorkflowNodeDataChanges,
  normalizeWorkflowDefinition,
  projectWorkflowEdgesToReactFlow,
  projectWorkflowNodesToReactFlow,
  recordNodeDimensionChanges,
  resolveSelectedIdsFromChanges,
  resolveSelectionFromChanges,
  type NodeMeasuredSize,
  type ProjectedEdgeCacheEntry,
  type ProjectedNodeCacheEntry,
} from './workflowCanvasSync.ts';
import {
  createDefaultWorkflowDefinition,
  normalizeWorkflowDefinitionForDirtyCheck,
} from './workflowSchema.ts';

describe('workflowCanvasSync', () => {
  const baseNodes: WorkflowNode[] = [
    { id: 'n1', type: 'start', position: { x: 80, y: 180 }, data: { label: 'Start' } },
    { id: 'n2', type: 'http_request', position: { x: 360, y: 180 }, data: { label: 'Register' } },
    { id: 'n3', type: 'assert', position: { x: 640, y: 180 }, data: { label: 'Check 200' } },
  ];
  const baseEdges: WorkflowEdge[] = [
    { id: 'e1', source: 'n1', target: 'n2', sourceHandle: 'next', targetHandle: 'in' },
    { id: 'e2', source: 'n2', target: 'n3', sourceHandle: 'success', targetHandle: 'in' },
  ];

  it('ignores dimensions and select changes without mutating nodes reference (prevents React #185 loops)', () => {
    const measured = new Map<string, NodeMeasuredSize>();
    const res = applyWorkflowNodeChanges(
      baseNodes,
      baseEdges,
      [
        { type: 'dimensions', id: 'n1', dimensions: { width: 248, height: 84 } },
        { type: 'select', id: 'n1', selected: true },
      ],
      measured
    );

    assert.equal(res.changed, false);
    assert.equal(res.nodes, baseNodes);
    assert.equal(res.edges, baseEdges);
    assert.equal(res.hasSelectionChange, true);
    assert.equal(res.selectedNodeId, 'n1');
    assert.deepEqual(measured.get('n1'), { width: 248, height: 84 });
  });

  it('records valid dimensions synchronously, skips invalid/identical values, and cleans up removed IDs', () => {
    const measured = new Map<string, NodeMeasuredSize>();
    assert.equal(
      recordNodeDimensionChanges(
        [{ type: 'dimensions', id: 'n1', dimensions: { width: 248, height: 84 } }],
        measured
      ),
      true
    );
    const firstEntry = measured.get('n1');
    assert.deepEqual(firstEntry, { width: 248, height: 84 });

    // Identical measurement preserves object identity and returns false
    assert.equal(
      recordNodeDimensionChanges(
        [{ type: 'dimensions', id: 'n1', dimensions: { width: 248, height: 84 } }],
        measured
      ),
      false
    );
    assert.equal(measured.get('n1'), firstEntry);

    // Non-positive or NaN dimensions are ignored
    assert.equal(
      recordNodeDimensionChanges(
        [
          { type: 'dimensions', id: 'n1', dimensions: { width: 0, height: 84 } },
          { type: 'dimensions', id: 'n2', dimensions: { width: Number.NaN, height: 80 } },
        ],
        measured
      ),
      false
    );
    assert.equal(measured.get('n1'), firstEntry);
    assert.equal(measured.has('n2'), false);

    // Removing node deletes measurement
    assert.equal(recordNodeDimensionChanges([{ type: 'remove', id: 'n1' }], measured), true);
    assert.equal(measured.has('n1'), false);
  });

  it('classifies change batches accurately for data, selection, and drag state transitions', () => {
    assert.equal(hasWorkflowNodeDataChanges([{ type: 'dimensions', id: 'n1' }]), false);
    assert.equal(hasWorkflowNodeDataChanges([{ type: 'select', id: 'n1', selected: true }]), false);
    assert.equal(
      hasWorkflowNodeDataChanges([{ type: 'position', id: 'n1', position: { x: 1, y: 2 } }]),
      true
    );
    assert.equal(hasWorkflowNodeDataChanges([{ type: 'remove', id: 'n1' }]), true);

    assert.equal(hasWorkflowEdgeDataChanges([{ type: 'select', id: 'e1', selected: true }]), false);
    assert.equal(hasWorkflowEdgeDataChanges([{ type: 'remove', id: 'e1' }]), true);

    assert.equal(
      hasSelectionChanges([{ type: 'position', id: 'n1', position: { x: 1, y: 2 } }]),
      false
    );
    assert.equal(hasSelectionChanges([{ type: 'select', id: 'n1', selected: true }]), true);
    assert.equal(hasSelectionChanges([{ type: 'remove', id: 'n1' }]), true);

    assert.equal(
      detectNodeDragStateChange([{ type: 'position', id: 'n1', position: { x: 1, y: 2 }, dragging: true }]),
      'dragging'
    );
    assert.equal(
      detectNodeDragStateChange([{ type: 'position', id: 'n1', position: { x: 1, y: 2 }, dragging: false }]),
      'idle'
    );
    assert.equal(
      detectNodeDragStateChange([{ type: 'position', id: 'n1', position: { x: 1, y: 2 } }]),
      null
    );
  });

  it('ignores identical and non-finite position changes without mutating state', () => {
    const same = applyWorkflowNodeChanges(baseNodes, baseEdges, [
      { type: 'position', id: 'n1', position: { x: 80, y: 180 } },
    ]);
    assert.equal(same.changed, false);
    assert.equal(same.nodes, baseNodes);

    const invalid = applyWorkflowNodeChanges(baseNodes, baseEdges, [
      { type: 'position', id: 'n1', position: { x: Number.NaN, y: 180 } },
      { type: 'position', id: 'n2', position: { x: 360, y: Number.POSITIVE_INFINITY } },
    ]);
    assert.equal(invalid.changed, false);
    assert.equal(invalid.nodes, baseNodes);
  });

  it('preserves untouched node object references when moving one node and cascades edge removal on delete', () => {
    const moved = applyWorkflowNodeChanges(baseNodes, baseEdges, [
      { type: 'position', id: 'n2', position: { x: 420, y: 210 }, dragging: true },
    ]);
    assert.equal(moved.changed, true);
    assert.equal(moved.nodes[0], baseNodes[0]); // untouched node keeps exact reference
    assert.notEqual(moved.nodes[1], baseNodes[1]);
    assert.deepEqual(moved.nodes[1].position, { x: 420, y: 210 });
    assert.equal(moved.nodes[2], baseNodes[2]); // untouched node keeps exact reference
    assert.equal(moved.edges, baseEdges);

    const measured = new Map<string, NodeMeasuredSize>([['n2', { width: 248, height: 96 }]]);
    const removed = applyWorkflowNodeChanges(
      moved.nodes,
      moved.edges,
      [{ type: 'remove', id: 'n2' }],
      measured
    );
    assert.equal(removed.changed, true);
    assert.equal(removed.nodes.length, 2);
    assert.equal(removed.edges.length, 0); // both e1 (n1->n2) and e2 (n2->n3) removed
    assert.equal(measured.has('n2'), false);
  });

  it('ignores edge select changes and removes deleted edges cleanly', () => {
    const selectOnly = applyWorkflowEdgeChanges(baseEdges, [
      { type: 'select', id: 'e1', selected: true },
    ]);
    assert.equal(selectOnly.changed, false);
    assert.equal(selectOnly.edges, baseEdges);

    const removed = applyWorkflowEdgeChanges(baseEdges, [{ type: 'remove', id: 'e1' }]);
    assert.equal(removed.changed, true);
    assert.equal(removed.edges.length, 1);
    assert.equal(removed.edges[0].id, 'e2');
  });

  it('resolves single and multi-selection changes while keeping Set reference stable on no-ops', () => {
    // Legacy single-ID helper
    assert.equal(
      resolveSelectionFromChanges(null, [{ type: 'select', id: 'n1', selected: true }]),
      'n1'
    );
    assert.equal(
      resolveSelectionFromChanges('n1', [
        { type: 'select', id: 'n1', selected: false },
        { type: 'select', id: 'n2', selected: true },
      ]),
      'n2'
    );
    assert.equal(
      resolveSelectionFromChanges('n1', [{ type: 'select', id: 'n2', selected: false }]),
      'n1'
    );
    assert.equal(
      resolveSelectionFromChanges('n1', [{ type: 'remove', id: 'n1' }]),
      null
    );

    // Multi-selection set helper
    const empty: ReadonlySet<string> = new Set();
    const afterNoop = resolveSelectedIdsFromChanges(empty, [
      { type: 'position', id: 'n1' },
      { type: 'select', id: 'n1', selected: false },
    ]);
    assert.equal(afterNoop, empty);

    const afterMulti = resolveSelectedIdsFromChanges(empty, [
      { type: 'select', id: 'n1', selected: true },
      { type: 'select', id: 'n2', selected: true },
    ]);
    assert.deepEqual(Array.from(afterMulti), ['n1', 'n2']);
    assert.equal(getPrimarySelectedNodeId(afterMulti, baseNodes), 'n2');

    // Re-selecting already selected IDs returns exact same Set reference
    const afterSame = resolveSelectedIdsFromChanges(afterMulti, [
      { type: 'select', id: 'n1', selected: true },
    ]);
    assert.equal(afterSame, afterMulti);

    // Removing n2 leaves n1 selected
    const afterRemove = resolveSelectedIdsFromChanges(afterMulti, [
      { type: 'remove', id: 'n2' },
    ]);
    assert.deepEqual(Array.from(afterRemove), ['n1']);
    assert.equal(getPrimarySelectedNodeId(afterRemove, baseNodes), 'n1');
  });

  it('projects React Flow nodes with strict per-node object identity caching and array bailout', () => {
    const cache = new Map<string, ProjectedNodeCacheEntry>();
    const measured = new Map<string, NodeMeasuredSize>([
      ['n1', { width: 248, height: 80 }],
      ['n2', { width: 248, height: 96 }],
      ['n3', { width: 248, height: 88 }],
    ]);
    const selected: ReadonlySet<string> = new Set(['n2']);
    const missing: ReadonlySet<string> = new Set();
    const nodeStates: Record<string, unknown> = {};

    const first = projectWorkflowNodesToReactFlow({
      nodes: baseNodes,
      selectedNodeIds: selected,
      measuredMap: measured,
      nodeStates,
      missingEndpointNodeIds: missing,
      cache,
    });
    assert.equal(first.length, 3);
    assert.equal(first[1].selected, true);
    assert.deepEqual(first[1].measured, { width: 248, height: 96 });

    // Re-projecting with identical inputs returns exact same array reference
    const identical = projectWorkflowNodesToReactFlow({
      nodes: baseNodes,
      selectedNodeIds: selected,
      measuredMap: measured,
      nodeStates,
      missingEndpointNodeIds: missing,
      cache,
      prevArray: first,
    });
    assert.equal(identical, first);

    // Moving ONLY n2 reuses exact projected object references for n1 and n3
    const moved = applyWorkflowNodeChanges(baseNodes, baseEdges, [
      { type: 'position', id: 'n2', position: { x: 410, y: 240 }, dragging: true },
    ]);
    const second = projectWorkflowNodesToReactFlow({
      nodes: moved.nodes,
      selectedNodeIds: selected,
      measuredMap: measured,
      nodeStates,
      missingEndpointNodeIds: missing,
      cache,
      prevArray: first,
    });
    assert.notEqual(second, first);
    assert.equal(second[0], first[0]); // untouched node n1 reused
    assert.notEqual(second[1], first[1]); // moved node n2 updated
    assert.deepEqual(second[1].position, { x: 410, y: 240 });
    assert.equal(second[2], first[2]); // untouched node n3 reused

    // Deleting n3 prunes it from cache
    const pruned = projectWorkflowNodesToReactFlow({
      nodes: moved.nodes.slice(0, 2),
      selectedNodeIds: selected,
      measuredMap: measured,
      nodeStates,
      missingEndpointNodeIds: missing,
      cache,
      prevArray: second,
    });
    assert.equal(pruned.length, 2);
    assert.equal(cache.has('n3'), false);
  });

  it('projects React Flow edges with per-edge identity caching and array bailout', () => {
    const cache = new Map<string, ProjectedEdgeCacheEntry>();
    const onDeleteEdge = () => {};
    const selected: ReadonlySet<string> = new Set();

    const first = projectWorkflowEdgesToReactFlow({
      edges: baseEdges,
      selectedEdgeIds: selected,
      animateEdges: true,
      isWorkflowRunning: false,
      nodeStates: {},
      edgePulses: {},
      onDeleteEdge,
      cache,
    });

    const same = projectWorkflowEdgesToReactFlow({
      edges: baseEdges,
      selectedEdgeIds: selected,
      animateEdges: true,
      isWorkflowRunning: false,
      nodeStates: {},
      edgePulses: {},
      onDeleteEdge,
      cache,
      prevArray: first,
    });
    assert.equal(same, first);

    // Selecting only e1 preserves e2 object identity
    const selE1 = projectWorkflowEdgesToReactFlow({
      edges: baseEdges,
      selectedEdgeIds: new Set(['e1']),
      animateEdges: true,
      isWorkflowRunning: false,
      nodeStates: {},
      edgePulses: {},
      onDeleteEdge,
      cache,
      prevArray: first,
    });
    assert.notEqual(selE1[0], first[0]);
    assert.equal(selE1[0].selected, true);
    assert.equal(selE1[1], first[1]);
  });

  it('defers workflow draft sync while dragging, flushes on drag end, deduplicates identical definitions, and clears when reverted', async () => {
    const savedDef: WorkflowDefinition = {
      schema_version: 1,
      nodes: baseNodes,
      edges: baseEdges,
      variables: [],
      settings: { stop_on_failure: true, animate_edges: true, default_timeout_ms: 30000 },
    };
    const savedDigest = normalizeWorkflowDefinitionForDirtyCheck(savedDef);

    const synced: WorkflowDefinition[] = [];
    let clears = 0;

    const ctrl = createWorkflowDraftSyncController({
      savedDigest,
      onSyncDraft: (d) => synced.push(d),
      onClearDraft: () => {
        clears += 1;
      },
      dragFallbackMs: 60,
    });

    // Initial clean notification clears at most once
    ctrl.notifyDefinition(savedDef);
    ctrl.notifyDefinition({ ...savedDef, nodes: [...savedDef.nodes] });
    assert.equal(synced.length, 0);
    assert.equal(clears, 1);

    // Begin dragging: 50 rapid position updates must NOT call onSyncDraft
    ctrl.setDragging(true);
    let lastDragged = savedDef;
    for (let i = 1; i <= 50; i++) {
      lastDragged = {
        ...savedDef,
        nodes: [
          baseNodes[0],
          { ...baseNodes[1], position: { x: 360 + i * 3, y: 180 + i } },
          baseNodes[2],
        ],
      };
      ctrl.notifyDefinition(lastDragged);
    }
    assert.equal(synced.length, 0);

    // Releasing drag flushes ONCE with the final dragged position
    ctrl.setDragging(false);
    assert.equal(synced.length, 1);
    assert.deepEqual(synced[0].nodes[1].position, { x: 510, y: 230 });

    // Re-notifying with a brand new object reference having identical coordinates is a no-op
    ctrl.notifyDefinition({
      ...lastDragged,
      nodes: lastDragged.nodes.map((n) => ({ ...n, position: { ...n.position } })),
    });
    assert.equal(synced.length, 1);

    // Pausing mid-drag flushes via safety fallback timer
    ctrl.setDragging(true);
    const pausedDef: WorkflowDefinition = {
      ...savedDef,
      nodes: [
        baseNodes[0],
        { ...baseNodes[1], position: { x: 600, y: 300 } },
        baseNodes[2],
      ],
    };
    ctrl.notifyDefinition(pausedDef);
    assert.equal(synced.length, 1);
    await new Promise((r) => setTimeout(r, 95));
    assert.equal(synced.length, 2);
    assert.deepEqual(synced[1].nodes[1].position, { x: 600, y: 300 });
    ctrl.setDragging(false);

    // Reverting node back to saved position clears draft
    ctrl.notifyDefinition(savedDef);
    assert.equal(clears, 2);

    // markSaved prevents stale draft syncs after saving
    ctrl.setDragging(true);
    ctrl.notifyDefinition(pausedDef);
    ctrl.markSaved(pausedDef);
    ctrl.dispose();
    assert.equal(synced.length, 2);
  });

  it('compares string sets accurately and normalizes empty, partial, or undefined workflow definitions safely', () => {
    assert.equal(areStringSetsEqual(new Set(['a', 'b']), new Set(['b', 'a'])), true);
    assert.equal(areStringSetsEqual(new Set(['a']), new Set(['a', 'b'])), false);

    const fallbackDef = normalizeWorkflowDefinition(undefined, createDefaultWorkflowDefinition);
    assert.equal(fallbackDef.nodes.length, 1);
    assert.equal(fallbackDef.nodes[0].type, 'start');

    const emptyPartial = normalizeWorkflowDefinition(
      { schema_version: 1 } as unknown as WorkflowDefinition,
      createDefaultWorkflowDefinition
    );
    assert.deepEqual(emptyPartial.nodes, []);
    assert.deepEqual(emptyPartial.edges, []);
    assert.deepEqual(emptyPartial.variables, []);
    assert.equal(emptyPartial.settings?.animate_edges, true);
  });

  it('handles manual corner resize cleanly without breaking untouched references or looping on passive measurements', () => {
    // Passive ResizeObserver dimensions (resizing undefined/false) never trigger data changes
    assert.equal(
      hasWorkflowNodeDataChanges([{ type: 'dimensions', id: 'n2', dimensions: { width: 320, height: 220 } }]),
      false
    );
    // Explicit user resize (resizing: true) DOES trigger data changes & pauses draft sync
    assert.equal(
      hasWorkflowNodeDataChanges([
        { type: 'dimensions', id: 'n2', dimensions: { width: 420, height: 310 }, resizing: true },
      ]),
      true
    );
    assert.equal(
      detectNodeDragStateChange([{ type: 'dimensions', id: 'n2', resizing: true }]),
      'dragging'
    );
    assert.equal(
      detectNodeDragStateChange([{ type: 'dimensions', id: 'n2', resizing: false }]),
      'idle'
    );

    const resized = applyWorkflowNodeResize(baseNodes, 'n2', { width: 460, height: 320 });
    assert.equal(resized.changed, true);
    assert.equal(resized.nodes[0], baseNodes[0]); // untouched ref preserved
    assert.equal(resized.nodes[2], baseNodes[2]); // untouched ref preserved
    assert.equal(resized.nodes[1].width, 460);
    assert.equal(resized.nodes[1].height, 320);

    // Projection forwards explicit width/height and preserves untouched node references
    const cache = new Map<string, ProjectedNodeCacheEntry>();
    const measured = new Map<string, NodeMeasuredSize>();
    const p1 = projectWorkflowNodesToReactFlow({
      nodes: baseNodes,
      selectedNodeIds: new Set(),
      measuredMap: measured,
      nodeStates: {},
      missingEndpointNodeIds: new Set(),
      cache,
    });
    const p2 = projectWorkflowNodesToReactFlow({
      nodes: resized.nodes,
      selectedNodeIds: new Set(),
      measuredMap: measured,
      nodeStates: {},
      missingEndpointNodeIds: new Set(),
      cache,
      prevArray: p1,
    });
    assert.equal(p2[0], p1[0]);
    assert.equal(p2[2], p1[2]);
    assert.equal(p2[1].width, 460);
    assert.equal(p2[1].height, 320);

    // Double-click reset clears width & height cleanly
    const resetRes = applyWorkflowNodeResize(resized.nodes, 'n2', null);
    assert.equal(resetRes.changed, true);
    assert.equal(resetRes.nodes[1].width, undefined);
    assert.equal(resetRes.nodes[1].height, undefined);

    // Protecting sole start node from keyboard Delete/Backspace removal
    const startOnly: WorkflowNode[] = [baseNodes[0]];
    const blocked = filterProtectedNodeRemovals(startOnly, [{ type: 'remove', id: 'n1' }]);
    assert.equal(blocked.length, 0);

    // Deleting non-start nodes or deleting start when other executable nodes survive is allowed
    const allowed = filterProtectedNodeRemovals(baseNodes, [{ type: 'remove', id: 'n1' }]);
    assert.equal(allowed.length, 1);
  });
});
