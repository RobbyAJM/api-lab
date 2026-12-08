import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowDefinition, WorkflowNode } from '@api-lab/api-types';
import {
  applyQuickAddNode,
  canQuickAddFromNode,
  computeQuickAddPosition,
  QUICK_ADD_HORIZONTAL_GAP,
} from './workflowQuickAdd.ts';

const node = (
  id: string,
  type: WorkflowNode['type'],
  x: number,
  y: number,
  extra: Partial<WorkflowNode> = {}
): WorkflowNode => ({
  id,
  type,
  position: { x, y },
  width: 300,
  height: 200,
  data: { label: id },
  ...extra,
});

const def = (nodes: WorkflowNode[], edges: WorkflowDefinition['edges'] = []): WorkflowDefinition =>
  ({ nodes, edges }) as WorkflowDefinition;

describe('workflowQuickAdd', () => {
  it('only allows quick-add from nodes with a regular output', () => {
    assert.equal(canQuickAddFromNode({ type: 'start' }), true);
    assert.equal(canQuickAddFromNode({ type: 'http_request' }), true);
    assert.equal(canQuickAddFromNode({ type: 'loop' }), true);
    assert.equal(canQuickAddFromNode({ type: 'display' }), false);
    assert.equal(canQuickAddFromNode({ type: 'note' }), false);
    assert.equal(canQuickAddFromNode({ type: 'file_asset' }), false);
  });

  it('places the new node level with and right of the source when free', () => {
    const src = node('a', 'http_request', 100, 50);
    const pos = computeQuickAddPosition(src, [src], { width: 300, height: 200 });
    assert.deepEqual(pos, { x: 100 + 300 + QUICK_ADD_HORIZONTAL_GAP, y: 50 });
  });

  it('steps below existing nodes occupying the slot', () => {
    const src = node('a', 'http_request', 0, 0);
    const x = 300 + QUICK_ADD_HORIZONTAL_GAP;
    const b = node('b', 'http_request', x, 0);
    const c = node('c', 'http_request', x, 240);
    const pos = computeQuickAddPosition(src, [src, b, c], { width: 300, height: 200 });
    assert.equal(pos.x, x);
    assert.ok(pos.y >= 440, `expected below c, got ${pos.y}`);
  });

  it('ignores nodes in other loop scopes when placing', () => {
    const src = node('a', 'http_request', 0, 0);
    const x = 300 + QUICK_ADD_HORIZONTAL_GAP;
    const inner = node('inner', 'http_request', x, 0, { parentId: 'loop1' });
    const pos = computeQuickAddPosition(src, [src, inner], { width: 300, height: 200 });
    assert.deepEqual(pos, { x, y: 0 });
  });

  it('inserts and connects source to the new node via default handles', () => {
    const start = node('s', 'start', 0, 0);
    const added = node('n', 'http_request', 0, 0);
    const res = applyQuickAddNode(def([start]), 's', null, added, undefined, 'e1');
    assert.equal(res.connected, true);
    assert.equal(res.definition.nodes.length, 2);
    const placed = res.definition.nodes.find((n) => n.id === 'n')!;
    assert.equal(placed.position.x, 300 + QUICK_ADD_HORIZONTAL_GAP);
    assert.deepEqual(res.definition.edges, [
      { id: 'e1', source: 's', target: 'n', sourceHandle: 'next', targetHandle: 'in', animated: true },
    ]);
  });

  it('keeps the explicit source handle', () => {
    const a = node('a', 'condition', 0, 0);
    const res = applyQuickAddNode(def([a]), 'a', 'false', node('n', 'display', 0, 0));
    assert.equal(res.definition.edges[0].sourceHandle, 'false');
  });

  it('adds the node inside the source loop and grows the loop to fit', () => {
    const loop = node('loop1', 'loop', 0, 0, { width: 400, height: 300 });
    const inner = node('i', 'http_request', 20, 60, { parentId: 'loop1' });
    const res = applyQuickAddNode(def([loop, inner]), 'i', null, node('n', 'transform', 0, 0));
    assert.equal(res.connected, true);
    const placed = res.definition.nodes.find((n) => n.id === 'n')!;
    assert.equal(placed.parentId, 'loop1');
    const grown = res.definition.nodes.find((n) => n.id === 'loop1')!;
    assert.ok((grown.width ?? 0) >= placed.position.x + 300);
  });

  it('does not connect when validation rejects the edge (still inserts the node)', () => {
    const loop = node('loop1', 'loop', 0, 0, { width: 400, height: 300 });
    const inner = node('i', 'http_request', 20, 60, { parentId: 'loop1' });
    // A Loop cannot be nested, so it lands outside, and crossing the boundary is invalid.
    const res = applyQuickAddNode(def([loop, inner]), 'i', null, node('l2', 'loop', 0, 0));
    assert.equal(res.connected, false);
    assert.ok(res.reason);
    const placed = res.definition.nodes.find((n) => n.id === 'l2')!;
    assert.equal(placed.parentId, undefined);
    assert.ok(placed.position.x >= 400);
    assert.equal(res.definition.edges.length, 0);
  });

  it('rejects connecting from a terminal display node', () => {
    const d = node('d', 'display', 0, 0);
    const res = applyQuickAddNode(def([d]), 'd', null, node('n', 'transform', 0, 0));
    assert.equal(res.connected, false);
  });
});
