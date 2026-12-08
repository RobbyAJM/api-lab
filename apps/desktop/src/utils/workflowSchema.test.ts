import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint, WorkflowDefinition } from '@api-lab/api-types';
import {
  WORKFLOW_DISPLAY_FORMAT_OPTIONS,
  WORKFLOW_MAX_FILE_BYTES,
  normalizeWorkflowDisplayFormat,
  clampNodeSize,
  createDefaultWorkflowDefinition,
  createNodeForEndpoint,
  createUtilityNode,
  doesWorkflowNodeUseFile,
  duplicateWorkflowNode,
  findMissingEndpointNodeIds,
  formatFileSize,
  getDefaultSettingsTabForNodeType,
  getNodePortLayout,
  getWorkflowProtocols,
  isConfigurableWorkflowNodeType,
  isWorkflowDirty,
  isWorkflowEmpty,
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

    // Standalone HTTP node with override_url is NOT flagged as missing
    modified.nodes.push({
      id: 'n-standalone',
      type: 'http_request',
      position: { x: 400, y: 100 },
      data: { label: 'Echo', override_url: 'https://httpbin.org/post' },
    });
    const missing2 = findMissingEndpointNodeIds(modified, [makeEndpoint({ id: 'existing-ep' })]);
    assert.equal(missing2.has('n-standalone'), false);
  });

  it('supports evaluate, display, and note port layouts, connection rules, resizing bounds, duplication, and empty detection', () => {
    const def = createDefaultWorkflowDefinition();
    assert.equal(isWorkflowEmpty(def), true);

    const evalNode = createUtilityNode('evaluate', { x: 400, y: 120 }, () => 'n-eval');
    const displayNode = createUtilityNode('display', { x: 800, y: 120 }, () => 'n-disp');
    const noteNode = createUtilityNode('note', { x: 100, y: 400 }, () => 'n-note');
    def.nodes.push(evalNode, displayNode, noteNode);
    assert.equal(isWorkflowEmpty(def), false);

    assert.deepEqual(
      getNodePortLayout('evaluate').outputs.map((p) => p.id),
      ['result', 'tests', 'evals']
    );
    assert.deepEqual(getNodePortLayout('display').outputs, []);
    assert.deepEqual(getNodePortLayout('note').inputs, []);

    // Valid: evaluate.tests -> display.in
    assert.equal(
      validateWorkflowConnection(def.nodes, def.edges, {
        source: 'n-eval',
        target: 'n-disp',
        sourceHandle: 'tests',
        targetHandle: 'in',
      }).valid,
      true
    );
    // Blocked: display cannot have outgoing edges; note cannot connect
    assert.equal(
      validateWorkflowConnection(def.nodes, def.edges, { source: 'n-disp', target: 'n-eval' }).valid,
      false
    );
    assert.equal(
      validateWorkflowConnection(def.nodes, def.edges, { source: 'n-note', target: 'n-eval' }).valid,
      false
    );

    // Manual size clamping
    assert.deepEqual(clampNodeSize('evaluate', 50, 50), { width: 280, height: 248 });
    assert.deepEqual(clampNodeSize('evaluate', 9999, 9999), { width: 880, height: 780 });

    // Resizing marks workflow dirty
    const beforeResize = structuredClone(def);
    def.nodes[1].width = 480;
    def.nodes[1].height = 380;
    assert.equal(isWorkflowDirty(beforeResize, def), true);

    // Duplication deep-clones overrides, scripts, size, and refreshes nested IDs without overlap
    const sourceHttp = createUtilityNode('http_request', { x: 200, y: 200 }, () => 'n-src');
    sourceHttp.width = 420;
    sourceHttp.height = 280;
    sourceHttp.data.override_headers = [['X-Test', '1', true]];
    sourceHttp.data.pre_script_mode = 'override';
    sourceHttp.data.override_pre_script = 'console.log(1);';
    sourceHttp.data.rules = [{ id: 'rule_orig', target: 'status_code', operator: 'equals', expected: '200' }];

    let seq = 0;
    const dup = duplicateWorkflowNode(sourceHttp, [sourceHttp], (p) => `${p}_dup_${++seq}`);
    assert.notEqual(dup.id, sourceHttp.id);
    assert.equal(dup.width, 420);
    assert.equal(dup.height, 280);
    assert.equal(dup.data.label, 'HTTP Request (Copy)');
    assert.equal(dup.data.pre_script_mode, 'override');
    assert.equal(dup.data.override_pre_script, 'console.log(1);');
    assert.notEqual(dup.data.rules![0].id, 'rule_orig');
    assert.notDeepEqual(dup.position, sourceHttp.position);

    // Mutating duplicate does not mutate original
    dup.data.override_headers![0][1] = 'mutated';
    assert.equal(sourceHttp.data.override_headers![0][1], '1');
  });

  it('determines configurable node types, default settings tab, and workflow file usage accurately', () => {
    assert.equal(isConfigurableWorkflowNodeType('http_request'), true);
    assert.equal(isConfigurableWorkflowNodeType('condition'), true);
    assert.equal(isConfigurableWorkflowNodeType('display'), true);
    assert.equal(isConfigurableWorkflowNodeType('note'), false);

    assert.equal(getDefaultSettingsTabForNodeType('http_request'), 'inputs');
    assert.equal(getDefaultSettingsTabForNodeType('grpc_unary'), 'inputs');
    assert.equal(getDefaultSettingsTabForNodeType('condition'), 'assert');
    assert.equal(getDefaultSettingsTabForNodeType('assert'), 'assert');
    assert.equal(getDefaultSettingsTabForNodeType('display'), 'config');
    assert.equal(getDefaultSettingsTabForNodeType('transform'), 'config');

    // No file configured or connected -> File row hidden
    assert.equal(doesWorkflowNodeUseFile({}), false);
    assert.equal(
      doesWorkflowNodeUseFile({
        multipart_bindings: [
          { field_name: 'note', text_value: 'plain text', enabled: true },
          { field_name: 'disabled_file', workflow_file_id: 'f1', enabled: false },
        ],
      }),
      false
    );

    // Binary file, enabled multipart workflow file, connected file edge, or active file drag -> File row shown
    assert.equal(doesWorkflowNodeUseFile({ binary_file_id: 'file-123' }), true);
    assert.equal(
      doesWorkflowNodeUseFile({
        multipart_bindings: [{ field_name: 'avatar', workflow_file_id: 'file-456', enabled: true }],
      }),
      true
    );
    assert.equal(doesWorkflowNodeUseFile({}, { hasConnectedFileEdge: true }), true);
    assert.equal(doesWorkflowNodeUseFile({}, { isDraggingFileConnection: true }), true);
  });

  it('normalizes display formats and lists Custom last', () => {
    assert.equal(normalizeWorkflowDisplayFormat('custom'), 'custom');
    assert.equal(normalizeWorkflowDisplayFormat('table'), 'table');
    assert.equal(normalizeWorkflowDisplayFormat(undefined), 'auto');
    assert.equal(normalizeWorkflowDisplayFormat('markdown'), 'auto');
    assert.deepEqual(WORKFLOW_DISPLAY_FORMAT_OPTIONS.at(-1), { value: 'custom', label: 'Custom' });
  });
});
