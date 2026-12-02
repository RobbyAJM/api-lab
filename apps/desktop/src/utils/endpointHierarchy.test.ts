import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, WorkspaceEndpointSummary } from '@api-lab/api-types';
import {
  formatEndpointLocationBreadcrumb,
  formatFolderSubpath,
  getCollectionTypeLabel,
  getCollectionTypeTextClass,
  resolveCollectionTypeForEndpoint,
  resolveFolderPathFromFolders,
} from './endpointHierarchy.ts';

describe('endpointHierarchy', () => {
  it('formats breadcrumbs with and without nested folder paths', () => {
    assert.equal(formatEndpointLocationBreadcrumb('NuTrade HTTP', []), 'NuTrade HTTP');
    assert.equal(
      formatEndpointLocationBreadcrumb('NuTrade HTTP', ['Manager', 'Sessions']),
      'NuTrade HTTP / Manager / Sessions'
    );
    assert.equal(formatFolderSubpath(['Manager', 'Sessions']), 'Manager / Sessions');
    assert.equal(formatFolderSubpath([]), '');
  });

  it('resolves ordered folder ancestry with cycle protection', () => {
    const folders: CollectionFolder[] = [
      { id: 'f1', collection_id: 'c1', parent_folder_id: null, name: 'Manager', sort_order: 0, created_at: '', updated_at: '' },
      { id: 'f2', collection_id: 'c1', parent_folder_id: 'f1', name: 'Auth', sort_order: 0, created_at: '', updated_at: '' },
      { id: 'f3', collection_id: 'c1', parent_folder_id: 'f2', name: 'Sessions', sort_order: 0, created_at: '', updated_at: '' },
      { id: 'cyc1', collection_id: 'c1', parent_folder_id: 'cyc2', name: 'LoopA', sort_order: 0, created_at: '', updated_at: '' },
      { id: 'cyc2', collection_id: 'c1', parent_folder_id: 'cyc1', name: 'LoopB', sort_order: 0, created_at: '', updated_at: '' },
    ];

    assert.deepEqual(resolveFolderPathFromFolders(null, folders), []);
    assert.deepEqual(resolveFolderPathFromFolders('f3', folders), ['Manager', 'Auth', 'Sessions']);
    assert.deepEqual(resolveFolderPathFromFolders('cyc1', folders), ['LoopB', 'LoopA']);
  });

  it('maps collection types to distinct theme-aware classes', () => {
    const normal = getCollectionTypeTextClass('normal');
    const grpc = getCollectionTypeTextClass('grpc');
    const swagger = getCollectionTypeTextClass('swagger');

    assert.equal(normal, 'text-semantic-info');
    assert.equal(grpc, 'text-secondary');
    assert.equal(swagger, 'text-semantic-success');
    assert.equal(new Set([normal, grpc, swagger]).size, 3);

    assert.equal(getCollectionTypeLabel('normal'), 'Collection');
    assert.equal(getCollectionTypeLabel('grpc'), 'gRPC Collection');
    assert.equal(getCollectionTypeLabel('swagger'), 'Swagger Collection');
  });

  it('resolves collection type from server summary or falls back to folder/endpoint signals', () => {
    const swaggerSummary: WorkspaceEndpointSummary = {
      id: 'e1',
      collection_id: 'c1',
      collection_name: 'NuTrade HTTP',
      collection_type: 'swagger',
      folder_path: ['Manager'],
      name: 'RevokeAll',
      protocol: 'http',
      config: {},
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    };
    assert.equal(resolveCollectionTypeForEndpoint(swaggerSummary), 'swagger');

    const grpcFallback: WorkspaceEndpointSummary = {
      ...swaggerSummary,
      id: 'e2',
      collection_type: undefined,
      protocol: 'grpc',
    };
    assert.equal(resolveCollectionTypeForEndpoint(grpcFallback), 'grpc');

    const normalFallback: WorkspaceEndpointSummary = {
      ...swaggerSummary,
      id: 'e3',
      collection_type: undefined,
      protocol: 'http',
    };
    assert.equal(resolveCollectionTypeForEndpoint(normalFallback), 'normal');
  });
});
