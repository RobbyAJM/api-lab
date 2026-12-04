import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEdge, WorkflowNode } from '@api-lab/api-types';
import { autoLayoutWorkflowNodes } from './workflowLayout.ts';
import { getNodeSizeBounds } from './workflowSchema.ts';

describe('workflowLayout', () => {
  it('lays out a multi-branch DAG left-to-right by topological depth', () => {
    const nodes: WorkflowNode[] = [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
      { id: 'step1', type: 'http_request', position: { x: 0, y: 0 }, data: { label: 'Step 1' } },
      { id: 'step2a', type: 'http_request', position: { x: 0, y: 0 }, data: { label: 'Step 2A' } },
      { id: 'step2b', type: 'grpc_unary', position: { x: 0, y: 0 }, data: { label: 'Step 2B' } },
      { id: 'assert', type: 'assert', position: { x: 0, y: 0 }, data: { label: 'Assert' } },
    ];
    const edges: WorkflowEdge[] = [
      { id: 'e1', source: 'start', target: 'step1' },
      { id: 'e2', source: 'step1', target: 'step2a' },
      { id: 'e3', source: 'step1', target: 'step2b' },
      { id: 'e4', source: 'step2a', target: 'assert' },
      { id: 'e5', source: 'step2b', target: 'assert' },
    ];

    const laidOut = autoLayoutWorkflowNodes(nodes, edges);
    const byId = new Map(laidOut.map((n) => [n.id, n.position]));

    assert.ok(byId.get('start')!.x < byId.get('step1')!.x);
    assert.ok(byId.get('step1')!.x < byId.get('step2a')!.x);
    assert.equal(byId.get('step2a')!.x, byId.get('step2b')!.x);
    assert.notEqual(byId.get('step2a')!.y, byId.get('step2b')!.y);
    assert.ok(byId.get('step2a')!.x < byId.get('assert')!.x);
  });

  it('respects custom manually resized node widths and heights so resized nodes never overlap', () => {
    const nodes: WorkflowNode[] = [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, width: 280, height: 140, data: { label: 'Start' } },
      { id: 'eval1', type: 'evaluate', position: { x: 0, y: 0 }, width: 560, height: 420, data: { label: 'Wide Eval A' } },
      { id: 'eval2', type: 'evaluate', position: { x: 0, y: 0 }, width: 480, height: 360, data: { label: 'Wide Eval B' } },
      { id: 'disp', type: 'display', position: { x: 0, y: 0 }, width: 400, height: 260, data: { label: 'Display' } },
    ];
    const edges: WorkflowEdge[] = [
      { id: 'e1', source: 'start', target: 'eval1' },
      { id: 'e2', source: 'start', target: 'eval2' },
      { id: 'e3', source: 'eval1', target: 'disp' },
      { id: 'e4', source: 'eval2', target: 'disp' },
    ];

    const laidOut = autoLayoutWorkflowNodes(nodes, edges);
    const byId = new Map(laidOut.map((n) => [n.id, n]));

    const e1 = byId.get('eval1')!;
    const e2 = byId.get('eval2')!;
    const disp = byId.get('disp')!;

    // Horizontal non-overlap: Display must start strictly after eval1 right edge (x + 560)
    assert.ok(disp.position.x >= e1.position.x + 560 + 40);
    // Vertical non-overlap: eval2 must start strictly below eval1 bottom edge (y + 420)
    const [topNode, botNode] = e1.position.y < e2.position.y ? [e1, e2] : [e2, e1];
    assert.ok(botNode.position.y >= topNode.position.y + (topNode.height || 0) + 20);
  });

  it('keeps loop children inside their loop and sizes the loop to fit', () => {
    const nodes: WorkflowNode[] = [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
      { id: 'L', type: 'loop', position: { x: 500, y: 500 }, width: 560, height: 320, data: { label: 'Loop' } },
      { id: 'c1', type: 'http_request', parentId: 'L', position: { x: 900, y: 900 }, data: { label: 'C1' } },
      { id: 'c2', type: 'http_request', parentId: 'L', position: { x: -300, y: 40 }, data: { label: 'C2' } },
      { id: 'c3', type: 'http_request', parentId: 'L', position: { x: 10, y: 10 }, data: { label: 'C3' } },
      { id: 'done', type: 'display', position: { x: 0, y: 0 }, data: { label: 'Done' } },
    ];
    const edges: WorkflowEdge[] = [
      { id: 'e1', source: 'start', target: 'L' },
      { id: 'e2', source: 'c1', target: 'c2' },
      { id: 'e3', source: 'c2', target: 'c3' },
      { id: 'e4', source: 'L', target: 'done' },
    ];

    const laidOut = autoLayoutWorkflowNodes(nodes, edges);
    const byId = new Map(laidOut.map((n) => [n.id, n]));
    const loop = byId.get('L')!;

    for (const id of ['c1', 'c2', 'c3']) {
      const child = byId.get(id)!;
      assert.equal(child.parentId, 'L');
      // relative positions sit inside the loop body (below the header band)
      assert.ok(child.position.x >= 32, `${id} x`);
      assert.ok(child.position.y >= 64, `${id} y`);
      const bounds = getNodeSizeBounds('http_request');
      const h = bounds.defaultHeight ?? bounds.minHeight;
      assert.ok(child.position.x + bounds.defaultWidth <= loop.width! - 32, `${id} right edge`);
      assert.ok(child.position.y + h <= loop.height! - 32, `${id} bottom edge`);
    }
    // inner chain flows left-to-right inside the loop
    assert.ok(byId.get('c1')!.position.x < byId.get('c2')!.position.x);
    assert.ok(byId.get('c2')!.position.x < byId.get('c3')!.position.x);
    // loop grew to contain three chained children
    assert.ok(loop.width! > 560);
    // top-level order is unaffected by the children
    assert.ok(byId.get('start')!.position.x < loop.position.x);
    assert.ok(loop.position.x + loop.width! < byId.get('done')!.position.x);
  });
});
