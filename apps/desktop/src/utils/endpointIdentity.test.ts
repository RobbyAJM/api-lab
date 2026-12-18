import test from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint } from '@api-lab/api-types';
import {
  normalizeRoutePath,
  getEndpointRoutePath,
  httpIdentityKey,
  getHttpEndpointKey,
  grpcIdentityKey,
  getGrpcEndpointKey,
  endpointCustomizationScore,
  pickPreferredEndpoint,
  findDuplicateEndpoints,
  mergeUserCustomizations,
  routePathSimilarity,
} from './endpointIdentity.ts';

// The identity rules are tested in Rust (packages/app-logic/src/sync/tests.rs); these cover
// the wrapper: arguments reach Rust and results come back as the caller's own objects.

function ep(id: string, config: Record<string, any>, extra: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    collection_id: 'c',
    folder_id: 'f',
    name: id,
    protocol: 'http',
    config,
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

test('identity keys and scores cross the bridge', () => {
  const a = ep('a', { method: 'post', url: '{{BASE_URL}}/Users/{id}?x=1' });
  assert.equal(normalizeRoutePath('{{BASE_URL}}/Users/:id/'), '/users/{}');
  assert.equal(normalizeRoutePath(undefined), '/');
  assert.equal(getEndpointRoutePath(a), '/users/{}');
  assert.equal(getHttpEndpointKey(a), 'POST /users/{}');
  assert.equal(httpIdentityKey(undefined, '/x'), 'GET /x');
  assert.equal(grpcIdentityKey('pkg.Svc', 'Call'), 'pkg.Svc/Call');
  assert.equal(getGrpcEndpointKey(ep('g', {}, { protocol: 'grpc', name: 'Call' }), 'pkg.Svc'), 'pkg.Svc/Call');
  assert.equal(endpointCustomizationScore(a), 0);
  assert.ok(endpointCustomizationScore(ep('c', { pre_request_script: 'x()' })) > 0);
  assert.equal(routePathSimilarity('/a/b', '/a/b'), 1);
});

test('preference and duplicates return the caller\'s objects', () => {
  const older = ep('older', { method: 'GET', swagger_path: '/x' });
  const newer = ep('newer', { method: 'GET', swagger_path: '/x' }, { updated_at: '2026-03-01T00:00:00Z' });
  const other = ep('other', { method: 'GET', swagger_path: '/y' });
  assert.equal(pickPreferredEndpoint([older, newer]), newer);
  assert.equal(pickPreferredEndpoint([]), undefined);
  const groups = findDuplicateEndpoints([older, other, newer], getHttpEndpointKey);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, 'GET /x');
  assert.equal(groups[0].keep, newer);
  assert.equal(groups[0].duplicates[0], older);
});

test('mergeUserCustomizations adopts user data from duplicates', () => {
  const dup = ep('dup', { auth: { auth_type: 'basic', username: 'u' } });
  assert.deepEqual(mergeUserCustomizations({ method: 'GET' }, [dup]), {
    config: { method: 'GET', auth: { auth_type: 'basic', username: 'u' } },
    mergedKeys: ['auth'],
  });
});
