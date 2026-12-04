import test from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint } from '@api-lab/api-types';
import {
  normalizeRoutePath,
  getHttpEndpointKey,
  getGrpcEndpointKey,
  endpointCustomizationScore,
  pickPreferredEndpoint,
  findDuplicateEndpoints,
  mergeUserCustomizations,
  routePathSimilarity,
  MOVED_ROUTE_SIMILARITY_THRESHOLD,
} from './endpointIdentity.ts';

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

test('normalizeRoutePath: strips base, query, trailing slash, case and param names', () => {
  assert.equal(normalizeRoutePath('{{BASE_URL}}/Manager/API/v1/users/{id}/?x=1'), '/manager/api/v1/users/{}');
  assert.equal(normalizeRoutePath('http://localhost:9090/manager/api/v1/users/:userId'), '/manager/api/v1/users/{}');
  assert.equal(normalizeRoutePath('manager//api/v1/auth/login'), '/manager/api/v1/auth/login');
  assert.equal(normalizeRoutePath(''), '/');
});

test('getHttpEndpointKey: prefers swagger_path and normalizes method', () => {
  const a = ep('a', { method: 'post', url: '{{BASE_URL}}/manager/api/v1/auth/login' });
  const b = ep('b', { method: 'POST', url: 'http://other/x', swagger_path: '/manager/api/v1/auth/login/' });
  assert.equal(getHttpEndpointKey(a), 'POST /manager/api/v1/auth/login');
  assert.equal(getHttpEndpointKey(a), getHttpEndpointKey(b));
});

test('getGrpcEndpointKey: uses configured service and method, falling back to name', () => {
  const a = ep('a', { service: 'pkg.Auth', method: 'Login' }, { protocol: 'grpc', name: 'Renamed' });
  const b = ep('b', {}, { protocol: 'grpc', name: 'Login' });
  assert.equal(getGrpcEndpointKey(a), 'pkg.Auth/Login');
  assert.equal(getGrpcEndpointKey(b, 'pkg.Auth'), 'pkg.Auth/Login');
});

test('pickPreferredEndpoint: customizations win, then newest', () => {
  const plain = ep('plain', { method: 'GET' }, { updated_at: '2026-06-01T00:00:00Z' });
  const custom = ep('custom', { method: 'GET', auth: { auth_type: 'bearer', token: 't' } });
  assert.ok(endpointCustomizationScore(custom) > endpointCustomizationScore(plain));
  assert.equal(pickPreferredEndpoint([plain, custom])?.id, 'custom');

  const older = ep('older', { method: 'GET' }, { updated_at: '2026-01-01T00:00:00Z' });
  const newer = ep('newer', { method: 'GET' }, { updated_at: '2026-03-01T00:00:00Z' });
  assert.equal(pickPreferredEndpoint([older, newer])?.id, 'newer');
});

test('findDuplicateEndpoints: groups by key and reports non-preferred members', () => {
  const a = ep('a', { method: 'POST', swagger_path: '/manager/api/v1/auth/login' });
  const b = ep('b', { method: 'POST', swagger_path: '/manager/api/v1/auth/login', pre_request_script: 'x()' });
  const c = ep('c', { method: 'GET', swagger_path: '/manager/api/v1/auth/login' });
  const groups = findDuplicateEndpoints([a, b, c], getHttpEndpointKey);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keep.id, 'b');
  assert.deepEqual(groups[0].duplicates.map((d) => d.id), ['a']);
});

test('mergeUserCustomizations: adopts missing user data from duplicates only', () => {
  const dup = ep('dup', { auth: { auth_type: 'basic', username: 'u' }, post_response_script: 'check()' });
  const { config, mergedKeys } = mergeUserCustomizations(
    { method: 'GET', auth: { auth_type: 'inherit' }, post_response_script: 'mine()' },
    [dup]
  );
  assert.deepEqual(config.auth, { auth_type: 'basic', username: 'u' });
  assert.equal(config.post_response_script, 'mine()');
  assert.deepEqual(mergedKeys, ['auth']);
});

test('routePathSimilarity: reordered prefix is a move, different action is not', () => {
  assert.equal(routePathSimilarity('/api/v1/manager/auth/login', '/manager/api/v1/auth/login'), 1);
  assert.ok(
    routePathSimilarity('/api/v1/manager/auth/login', '/manager/api/v1/auth/logout') < MOVED_ROUTE_SIMILARITY_THRESHOLD
  );
  assert.ok(routePathSimilarity('/users/{id}', '/users') < MOVED_ROUTE_SIMILARITY_THRESHOLD);
});
