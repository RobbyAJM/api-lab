import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEdge, WorkflowNode } from '@api-lab/api-types';
import { autoLayoutWorkflowNodes } from './workflowLayout.ts';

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
});
