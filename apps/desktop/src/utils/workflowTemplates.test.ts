import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkspaceEndpointSummary } from '@api-lab/api-types';
import {
  buildApiExampleWorkflow,
  buildCollectionWorkflow,
  getDefaultSourceHandleForNode,
  getDefaultTargetHandleForNode,
} from './workflowTemplates.ts';
import {
  createDefaultWorkflowDefinition,
  createUtilityNode,
  findMissingEndpointNodeIds,
  validateWorkflowConnection,
} from './workflowSchema.ts';

function makeWorkspaceEndpoint(
  overrides: Partial<WorkspaceEndpointSummary>
): WorkspaceEndpointSummary {
  return {
    id: 'ep-1',
    collection_id: 'col-1',
    collection_name: 'Day 00: Pre-requisites',
    name: 'Send POST Request to Echo',
    protocol: 'http',
    config: { method: 'POST', url: 'https://httpbin.org/post', body_type: 'json', body: '{}' },
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('workflowTemplates', () => {
  it('builds a valid 4-node API example pipeline using workspace HTTP endpoint when present', () => {
    const base = createDefaultWorkflowDefinition();
    const ep = makeWorkspaceEndpoint({});
    let seq = 0;
    const def = buildApiExampleWorkflow(base, [ep], (p) => `${p}_${++seq}`);

    assert.equal(def.nodes.length, 4);
    assert.deepEqual(
      def.nodes.map((n) => n.type),
      ['start', 'http_request', 'evaluate', 'display']
    );
    assert.equal(def.nodes[1].data.endpoint_id, 'ep-1');
    assert.equal(def.nodes[1].data.endpoint_collection_name, 'Day 00: Pre-requisites');
    assert.equal(def.edges.length, 3);
    assert.equal(def.edges[2].sourceHandle, 'tests');
    assert.equal(findMissingEndpointNodeIds(def, [ep]).size, 0);

    // Every generated edge must pass strict graph connection validation
    const accumulatedEdges = [];
    for (const edge of def.edges) {
      const check = validateWorkflowConnection(def.nodes, accumulatedEdges, edge);
      assert.equal(check.valid, true, check.reason);
      accumulatedEdges.push(edge);
    }
  });

  it('builds a standalone runnable API example even when workspace has zero endpoints', () => {
    const base = createDefaultWorkflowDefinition();
    let seq = 0;
    const def = buildApiExampleWorkflow(base, [], (p) => `${p}_${++seq}`);

    assert.equal(def.nodes.length, 4);
    assert.equal(def.nodes[1].data.endpoint_id, undefined);
    assert.equal(def.nodes[1].data.override_url, 'https://httpbin.org/post');
    assert.equal(def.nodes[1].data.override_method, 'POST');
    assert.equal(findMissingEndpointNodeIds(def, []).size, 0);
  });

  it('builds a connected multi-protocol flow from collection endpoints with optional Display', () => {
    const base = createDefaultWorkflowDefinition();
    const eps: WorkspaceEndpointSummary[] = [
      makeWorkspaceEndpoint({ id: 'ep-http', name: 'Login', protocol: 'http' }),
      makeWorkspaceEndpoint({
        id: 'ep-grpc',
        name: 'Verify',
        protocol: 'grpc',
        config: { stream_type: 'unary', service: 'Auth', method: 'Verify' },
      }),
    ];

    let seq = 0;
    const withDisplay = buildCollectionWorkflow(base, eps, {
      appendDisplay: true,
      idFactory: (p) => `${p}_${++seq}`,
    });
    assert.deepEqual(
      withDisplay.nodes.map((n) => n.type),
      ['start', 'http_request', 'grpc_unary', 'display']
    );
    assert.equal(withDisplay.edges.length, 3);

    const withoutDisplay = buildCollectionWorkflow(base, eps, { appendDisplay: false });
    assert.equal(withoutDisplay.nodes.length, 3);
    assert.equal(withoutDisplay.edges.length, 2);

    const emptyRes = buildCollectionWorkflow(base, []);
    assert.equal(emptyRes, base);
  });

  it('resolves default source/target handles cleanly for all block types', () => {
    assert.equal(getDefaultSourceHandleForNode(createUtilityNode('start', { x: 0, y: 0 })), 'next');
    assert.equal(getDefaultTargetHandleForNode(createUtilityNode('evaluate', { x: 0, y: 0 })), 'in');
    assert.equal(getDefaultSourceHandleForNode(createUtilityNode('display', { x: 0, y: 0 })), null);
    assert.equal(getDefaultTargetHandleForNode(createUtilityNode('note', { x: 0, y: 0 })), null);
  });
});
