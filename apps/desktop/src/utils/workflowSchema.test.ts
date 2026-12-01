import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint, WorkflowDefinition } from '@api-lab/api-types';
import {
  WORKFLOW_MAX_FILE_BYTES,
  createDefaultWorkflowDefinition,
  createNodeForEndpoint,
  createUtilityNode,
  findMissingEndpointNodeIds,
  formatFileSize,
  getWorkflowProtocols,
  isWorkflowDirty,
  validateWorkflowConnection,
  validateWorkflowFile,
} from './workflowSchema.ts';

function makeEndpoint(overrides: Partial<Endpoint>): Endpoint {
  return {
    id: 'ep-1',
    collection_id: 'col-1',
    name: 'Test Endpoint',
    protocol: 'http',
    config: { method: 'POST', url: 'https://api.example.com/register' },
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('workflowSchema', () => {
  it('enforces the 512 KB file size cap and max file count', () => {
    assert.equal(validateWorkflowFile({ name: 'ok.png', size: WORKFLOW_MAX_FILE_BYTES }).valid, true);
    assert.equal(validateWorkflowFile({ name: 'empty.bin', size: 0 }).valid, false);
    const over = validateWorkflowFile({ name: 'huge.png', size: WORKFLOW_MAX_FILE_BYTES + 1 });
    assert.equal(over.valid, false);
    assert.match(over.error || '', /512 KB/);

    const tooMany = validateWorkflowFile({ name: 'extra.png', size: 100 }, 20);
    assert.equal(tooMany.valid, false);
    assert.equal(formatFileSize(524288), '512 KB');
    assert.equal(formatFileSize(1536), '1.5 KB');
  });

  it('infers node types accurately for HTTP, gRPC Unary, gRPC Stream, and FIX endpoints', () => {
    const httpNode = createNodeForEndpoint(makeEndpoint({ protocol: 'http' }), { x: 0, y: 0 }, () => 'n-http');
    const grpcUnary = createNodeForEndpoint(
      makeEndpoint({ id: 'ep-2', protocol: 'grpc', config: { stream_type: 'unary', service: 'Auth', method: 'Verify' } }),
      { x: 0, y: 0 },
      () => 'n-unary'
    );
    const grpcStream = createNodeForEndpoint(
      makeEndpoint({ id: 'ep-3', protocol: 'grpc', config: { stream_type: 'bidi_stream', service: 'Feed', method: 'Prices' } }),
      { x: 0, y: 0 },
      () => 'n-stream'
    );
    const fixNode = createNodeForEndpoint(
      makeEndpoint({ id: 'ep-4', protocol: 'fix', config: { begin_string: 'FIX.4.4' } }),
      { x: 0, y: 0 },
      () => 'n-fix'
    );

    assert.equal(httpNode.type, 'http_request');
    assert.equal(grpcUnary.type, 'grpc_unary');
    assert.equal(grpcStream.type, 'grpc_stream');
    assert.equal(fixNode.type, 'fix_session');

    const def: WorkflowDefinition = {
      schema_version: 1,
      nodes: [httpNode, grpcUnary, grpcStream, fixNode],
      edges: [],
    };
    assert.deepEqual(getWorkflowProtocols(def), ['http', 'grpc', 'fix']);
  });

  it('validates graph connections: blocks self-loops, cycles, and mismatched file ports', () => {
    const start = createUtilityNode('start', { x: 0, y: 0 }, () => 'n-start');
    const http1 = createNodeForEndpoint(makeEndpoint({ id: 'ep-1' }), { x: 200, y: 0 }, () => 'n-1');
    const http2 = createNodeForEndpoint(makeEndpoint({ id: 'ep-2' }), { x: 400, y: 0 }, () => 'n-2');
    const fileNode = createUtilityNode('file_asset', { x: 200, y: 200 }, () => 'n-file');
    const nodes = [start, http1, http2, fileNode];

    const edges = [
      { id: 'e1', source: 'n-start', target: 'n-1', sourceHandle: 'next', targetHandle: 'in' },
      { id: 'e2', source: 'n-1', target: 'n-2', sourceHandle: 'success', targetHandle: 'in' },
    ];

    // Self-loop blocked
    assert.equal(validateWorkflowConnection(nodes, edges, { source: 'n-1', target: 'n-1' }).valid, false);
    // Cycle n-2 -> n-1 blocked
    assert.equal(validateWorkflowConnection(nodes, edges, { source: 'n-2', target: 'n-1' }).valid, false);
    // File asset -> HTTP file handle allowed
    assert.equal(
      validateWorkflowConnection(nodes, edges, {
        source: 'n-file',
        target: 'n-1',
        sourceHandle: 'file',
        targetHandle: 'file',
      }).valid,
      true
    );
    // File asset -> normal `in` handle blocked
    assert.equal(
      validateWorkflowConnection(nodes, edges, {
        source: 'n-file',
        target: 'n-1',
        sourceHandle: 'file',
        targetHandle: 'in',
      }).valid,
      false
    );
  });

  it('detects missing workspace endpoints and dirty definitions', () => {
    const base = createDefaultWorkflowDefinition();
    assert.equal(isWorkflowDirty(base, structuredClone(base)), false);

    const modified = structuredClone(base);
    modified.nodes.push(createNodeForEndpoint(makeEndpoint({ id: 'deleted-ep' }), { x: 300, y: 100 }, () => 'n-missing'));
    assert.equal(isWorkflowDirty(base, modified), true);

    const missing = findMissingEndpointNodeIds(modified, [makeEndpoint({ id: 'existing-ep' })]);
    assert.equal(missing.has('n-missing'), true);
  });
});
