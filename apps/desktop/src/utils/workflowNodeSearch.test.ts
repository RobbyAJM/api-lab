import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkspaceEndpointSummary } from '@api-lab/api-types';
import {
  searchWorkflowNodes,
  searchWorkspaceEndpoints,
  splitTextByTokens,
  tokenizeSearchQuery,
} from './workflowNodeSearch.ts';

function makeSummary(
  id: string,
  name: string,
  collectionName: string,
  protocol: WorkspaceEndpointSummary['protocol'],
  config: Record<string, any>
): WorkspaceEndpointSummary {
  return {
    id,
    collection_id: 'col-1',
    collection_name: collectionName,
    name,
    protocol,
    config,
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

describe('workflowNodeSearch', () => {
  it('tokenizes queries cleanly with deduplication and whitespace normalization', () => {
    assert.deepEqual(tokenizeSearchQuery('   '), []);
    assert.deepEqual(tokenizeSearchQuery('  Client   Login  client '), ['client', 'login']);
  });

  it('matches workspace endpoints with SQL-like OR semantics (%client% OR %login%) and ranks multi-token matches first', () => {
    const endpoints: WorkspaceEndpointSummary[] = [
      makeSummary('ep_mgr_login', 'Login', 'NuTrade HTTP', 'http', {
        method: 'POST',
        url: '{{NUGATEWAY_URL}}/manager/api/v1/auth/login',
      }),
      makeSummary('ep_client_sym', 'ActiveSymbol', 'NuTrade HTTP', 'http', {
        method: 'GET',
        url: '{{NUGATEWAY_URL}}/client/api/v1/symbols',
      }),
      makeSummary('ep_client_login', 'Login', 'NuTrade HTTP', 'http', {
        method: 'POST',
        url: '{{NUGATEWAY_URL}}/client/api/v1/auth/login',
      }),
      makeSummary('ep_unrelated', 'HealthCheck', 'System', 'http', {
        method: 'GET',
        url: 'https://status.local/ping',
      }),
      makeSummary('ep_grpc_login', 'AuthLogin', 'Core gRPC', 'grpc', {
        server_address: 'localhost:50051',
        service: 'auth.ClientService',
        method: 'Login',
        stream_type: 'unary',
      }),
    ];

    const results = searchWorkspaceEndpoints(endpoints, 'client login');
    const ids = results.map((e) => e.id);

    // Must include endpoints matching client OR login, and exclude unrelated endpoints
    assert.equal(ids.includes('ep_unrelated'), false);
    assert.equal(ids.includes('ep_client_login'), true);
    assert.equal(ids.includes('ep_grpc_login'), true);
    assert.equal(ids.includes('ep_mgr_login'), true);
    assert.equal(ids.includes('ep_client_sym'), true);

    // Endpoints matching BOTH `client` AND `login` must appear before single-token matches
    const topTwo = ids.slice(0, 2);
    assert.ok(topTwo.includes('ep_client_login'));
    assert.ok(topTwo.includes('ep_grpc_login'));
    assert.equal(ids[0], 'ep_client_login');

    // Protocol filter composes cleanly with OR search
    const grpcOnly = searchWorkspaceEndpoints(endpoints, 'client login', 'grpc');
    assert.deepEqual(
      grpcOnly.map((e) => e.id),
      ['ep_grpc_login']
    );
  });

  it('searches built-in workflow nodes with OR semantics and ranks best matches first', () => {
    const items = [
      { type: 'http_request', label: 'HTTP Request', desc: 'Standalone or bound HTTP' },
      { type: 'evaluate', label: 'Evaluate', desc: 'JS/TS tests & expressions' },
      { type: 'display', label: 'Display', desc: 'Live tests, JSON & table' },
      { type: 'note', label: 'Text Note', desc: 'Canvas annotation' },
    ];

    const res = searchWorkflowNodes(items, 'http note');
    assert.deepEqual(
      res.map((r) => r.type),
      ['http_request', 'note']
    );

    const testRes = searchWorkflowNodes(items, 'evaluate tests');
    assert.equal(testRes[0].type, 'evaluate');
    assert.equal(testRes[1].type, 'display');
  });

  it('splits display text safely for highlight rendering including regex special chars', () => {
    const segs = splitTextByTokens('/client/api/v1/login', ['client', 'login']);
    assert.deepEqual(segs, [
      { text: '/', matched: false },
      { text: 'client', matched: true },
      { text: '/api/v1/', matched: false },
      { text: 'login', matched: true },
    ]);

    const special = splitTextByTokens('GET /v1/users?id=1', ['?id=1']);
    assert.deepEqual(special, [
      { text: 'GET /v1/users', matched: false },
      { text: '?id=1', matched: true },
    ]);
  });

  it('matches workspace endpoints by parent folder hierarchy segments', () => {
    const endpoints: WorkspaceEndpointSummary[] = [
      {
        ...makeSummary('ep_sessions', 'RevokeAll', 'NuTrade HTTP', 'http', {
          method: 'POST',
          url: 'http://localhost/api/v1/revoke',
        }),
        folder_path: ['Manager', 'Sessions'],
        collection_type: 'swagger',
      },
      {
        ...makeSummary('ep_tokens', 'RevokeAll', 'NuTrade HTTP', 'http', {
          method: 'POST',
          url: 'http://localhost/api/v1/revoke',
        }),
        folder_path: ['Client', 'Tokens'],
        collection_type: 'swagger',
      },
    ];

    const res = searchWorkspaceEndpoints(endpoints, 'sessions revokeall');
    assert.equal(res[0].id, 'ep_sessions');
  });
});
