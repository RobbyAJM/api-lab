import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SavedResponse } from '@api-lab/api-types';
import {
  extractResponsePathSuggestions,
  resolveExtractorPreview,
  resolveNodeSampleResponse,
} from './workflowExtractorAssist.ts';

// Path suggestions, ranking and variable names are computed in Rust
// (packages/app-logic/src/workflow); these tests check that suggested paths resolve.
import type { WorkflowNodeOutput } from './workflowExpressions.ts';

describe('workflowExtractorAssist', () => {
  it('resolves sample responses in strict priority order: live run > endpoint tab > saved response', () => {
    const saved: SavedResponse = {
      id: 'sr_1',
      endpoint_id: 'ep_1',
      workspace_id: 'ws_1',
      created_by: 'u_1',
      status_code: 200,
      response_headers: { 'x-src': 'saved' },
      response_body: JSON.stringify({ token: 'from_saved' }),
      response_time_ms: 40,
      response_size_bytes: 24,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    const tabHttp = {
      status_code: 200,
      status_text: 'OK',
      response_time_ms: 25,
      response_size_bytes: 22,
      headers: { 'x-src': 'tab' },
      body: JSON.stringify({ token: 'from_tab' }),
    };

    const liveOutput: WorkflowNodeOutput = {
      nodeId: 'n_1',
      protocol: 'http',
      status_code: 201,
      status_text: 'Created',
      headers: { 'x-src': 'live' },
      body: { token: 'from_live' },
      body_text: '{"token":"from_live"}',
    };

    // Priority 1: Live run wins over tab and saved
    const p1 = resolveNodeSampleResponse({
      nodeId: 'n_1',
      nodeType: 'http_request',
      liveOutput,
      tabHttpResponse: tabHttp,
      savedResponse: saved,
    });
    assert.equal(p1?.source, 'live');
    assert.equal(p1?.sourceLabel, 'Last run');
    assert.equal(p1?.output.body.token, 'from_live');

    // Priority 2: Endpoint tab response wins over saved response
    const p2 = resolveNodeSampleResponse({
      nodeId: 'n_1',
      nodeType: 'http_request',
      tabHttpResponse: tabHttp,
      savedResponse: saved,
    });
    assert.equal(p2?.source, 'tab');
    assert.equal(p2?.sourceLabel, 'Endpoint tab');
    assert.equal(p2?.output.body.token, 'from_tab');

    // Priority 3: Saved response fallback
    const p3 = resolveNodeSampleResponse({
      nodeId: 'n_1',
      nodeType: 'http_request',
      savedResponse: saved,
    });
    assert.equal(p3?.source, 'saved');
    assert.equal(p3?.sourceLabel, 'Saved response');
    assert.equal(p3?.output.body.token, 'from_saved');

    // Transform / Assert nodes fall back to upstream live run output
    const pUpstream = resolveNodeSampleResponse({
      nodeId: 'n_assert',
      nodeType: 'assert',
      upstreamLiveOutput: liveOutput,
    });
    assert.equal(pUpstream?.source, 'live');
    assert.equal(pUpstream?.sourceLabel, 'Upstream run');
    assert.equal(pUpstream?.output.body.token, 'from_live');

    // Returns null when no sample response is available
    assert.equal(
      resolveNodeSampleResponse({ nodeId: 'n_empty', nodeType: 'http_request' }),
      null
    );
  });

  it('suggests paths that the workflow resolver reads back', () => {
    const httpOutput: WorkflowNodeOutput = {
      nodeId: 'n_http',
      protocol: 'http',
      status_code: 200,
      status_text: 'OK',
      response_time_ms: 42,
      headers: { 'x-request-id': 'req_77', 'content-type': 'application/json' },
      body: {
        ok: true,
        'access-token': 'jwt_secret_123',
        user: { id: 9, name: 'Alex' },
        roles: ['admin', 'trader', 'ops', 'extra_4th'],
      },
    };

    const suggestions = extractResponsePathSuggestions(httpOutput);
    const paths = suggestions.map((s) => s.path);

    assert.ok(paths.includes('body.json.ok'));
    assert.ok(paths.includes('body.json["access-token"]'));
    assert.ok(paths.includes('body.json.user.id'));
    assert.ok(paths.includes('body.json.user.name'));
    assert.ok(paths.includes('body.json.roles'));
    assert.ok(paths.includes('body.json.roles[0]'));
    assert.ok(paths.includes('body.json.roles[2]'));
    // Default array sampling caps at 3 items
    assert.equal(paths.includes('body.json.roles[3]'), false);
    assert.ok(paths.includes('headers.x-request-id'));
    assert.ok(paths.includes('status_code'));

    // Every generated path resolves accurately via resolveExtractorPreview
    const specialPreview = resolveExtractorPreview('body.json["access-token"]', httpOutput);
    assert.equal(specialPreview.found, true);
    assert.equal(specialPreview.fullValue, 'jwt_secret_123');
    assert.equal(specialPreview.valueType, 'string');

    const nestedPreview = resolveExtractorPreview('body.json.user.id', httpOutput);
    assert.equal(nestedPreview.found, true);
    assert.equal(nestedPreview.preview, '9');
    assert.equal(nestedPreview.valueType, 'number');

    const headerPreview = resolveExtractorPreview('headers.x-request-id', httpOutput);
    assert.equal(headerPreview.found, true);
    assert.equal(headerPreview.fullValue, 'req_77');

    const missingPreview = resolveExtractorPreview('body.json.does_not_exist', httpOutput);
    assert.equal(missingPreview.found, false);

    // gRPC uses `body.` prefix and metadata
    const grpcOutput: WorkflowNodeOutput = {
      nodeId: 'n_grpc',
      protocol: 'grpc',
      status_code: 0,
      status_message: 'OK',
      metadata: { 'x-grpc-trace': 'tr_1' },
      body: { session: { jwt: 'grpc_jwt' } },
    };
    const grpcPaths = extractResponsePathSuggestions(grpcOutput).map((s) => s.path);
    assert.ok(grpcPaths.includes('body.session.jwt'));
    assert.ok(grpcPaths.includes('metadata.x-grpc-trace'));

    // FIX repeating group tags
    const fixOutput: WorkflowNodeOutput = {
      nodeId: 'n_fix',
      protocol: 'fix',
      fix_message: {
        direction: 'in',
        raw: '35=W|55=XAUUSD|270=3650.1|270=3650.5',
        fields: [
          ['35', 'W'],
          ['55', 'XAUUSD'],
          ['270', '3650.1'],
          ['270', '3650.5'],
        ],
        message_type: 'W',
        is_admin: false,
        timestamp: '2026-01-01T00:00:00Z',
      },
    };
    const fixPaths = extractResponsePathSuggestions(fixOutput).map((s) => s.path);
    assert.ok(fixPaths.includes('tag.55'));
    assert.ok(fixPaths.includes('tag.270'));
    assert.ok(fixPaths.includes('tag.270[1]'));
    assert.ok(fixPaths.includes('msg_type'));
    assert.equal(resolveExtractorPreview('tag.270[1]', fixOutput).fullValue, '3650.5');

    // Root-level JSON array response (`body.json[0].id`)
    const rootArrayOutput: WorkflowNodeOutput = {
      nodeId: 'n_arr',
      protocol: 'http',
      status_code: 200,
      body: [{ id: 'row_1', label: 'First' }],
    };
    const arrPaths = extractResponsePathSuggestions(rootArrayOutput).map((s) => s.path);
    assert.ok(arrPaths.includes('body.json[0].id'));
    assert.equal(resolveExtractorPreview('body.json[0].id', rootArrayOutput).fullValue, 'row_1');
  });

  it('suggests paths for deeply nested bodies and returns none instead of throwing past the limit', () => {
    const nested = (depth: number): unknown => {
      let value: unknown = 0;
      for (let i = 0; i < depth; i++) value = { child: value };
      return value;
    };
    const output = (body: unknown) => ({ protocol: 'http', status_code: 200, body }) as WorkflowNodeOutput;

    // 130 levels: past serde_json's default limit of 128, which used to throw here.
    const deep = extractResponsePathSuggestions(output(nested(130))).map((s) => s.path);
    assert.ok(deep.includes('status_code'));
    assert.ok(deep.some((path) => path.startsWith('body.json.child.child')));
    assert.deepEqual(extractResponsePathSuggestions(output(nested(2000))), []);
  });
});
