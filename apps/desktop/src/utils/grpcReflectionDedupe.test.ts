import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint, GrpcServiceSummary } from '@api-lab/api-types';
import { planReflectionSync, executeReflectionSync } from './grpcReflectionSync.ts';

const ROOT = 'root';

function folder(id: string, name: string, parent: string): CollectionFolder {
  return { id, collection_id: 'c', parent_folder_id: parent, name, sort_order: 0, created_at: '', updated_at: '' };
}

function grpcEp(id: string, folderId: string, name: string, cfg: Record<string, any> = {}, extra: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    collection_id: 'c',
    folder_id: folderId,
    name,
    protocol: 'grpc',
    config: { service: 'pkg.Auth', method: name, stream_type: 'unary', payload: {}, ...cfg },
    sort_order: 0,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

const folders = [
  { id: ROOT, collection_id: 'c', parent_folder_id: null, name: 'Root', sort_order: 0, created_at: '', updated_at: '' },
  folder('f-pkg', 'pkg', ROOT),
  folder('f-auth', 'Auth', 'f-pkg'),
] as CollectionFolder[];

const services: GrpcServiceSummary[] = [
  {
    name: 'pkg.Auth',
    methods: [{ name: 'Login', input_type: 'Req', output_type: 'Res', stream_type: 'unary' }],
  } as GrpcServiceSummary,
];

test('reflection sync: duplicate methods are removed, customized one kept and merged', () => {
  const plain = grpcEp('plain', 'f-auth', 'Login', { metadata: {} }, { updated_at: '2026-06-01T00:00:00Z' });
  const custom = grpcEp('custom', 'f-auth', 'Login', { auth: { auth_type: 'bearer', token: 't' } });
  const scripted = grpcEp('scripted', 'f-auth', 'Login copy', { method: 'Login', post_response_script: 'ok()' });

  const plan = planReflectionSync(ROOT, folders, [plain, custom, scripted], services, { 'pkg.Auth/Login': {} });

  assert.equal(plan.methodsToCreate.length, 0);
  const dupes = plan.methodsToDelete.filter((m) => m.reason === 'duplicate');
  assert.deepEqual(dupes.map((d) => d.endpointId).sort(), ['plain', 'scripted']);
  assert.ok(dupes.every((d) => d.duplicateOfId === 'custom'));
  assert.equal(plan.methodsToDelete.filter((m) => m.reason === 'stale').length, 0);

  const u = plan.methodsToUpdate.find((x) => x.endpoint.id === 'custom');
  assert.ok(u);
  assert.equal(u!.configOverrides?.post_response_script, 'ok()');
});

test('reflection sync: renamed endpoint matches by configured method, not by name', () => {
  const renamed = grpcEp('renamed', 'f-auth', 'My login', { method: 'Login' });
  const plan = planReflectionSync(ROOT, folders, [renamed], services, { 'pkg.Auth/Login': {} });
  assert.equal(plan.methodsToCreate.length, 0);
  assert.equal(plan.methodsToDelete.length, 0);
});

test('reflection sync: stale method removed, no-op otherwise', () => {
  const login = grpcEp('login', 'f-auth', 'Login');
  const old = grpcEp('old', 'f-auth', 'Logout');
  const plan = planReflectionSync(ROOT, folders, [login, old], services, { 'pkg.Auth/Login': {} });
  assert.deepEqual(plan.methodsToDelete.map((m) => [m.endpointId, m.reason]), [['old', 'stale']]);
  assert.equal(plan.methodsToUpdate.length, 0);
  assert.equal(plan.methodsToCreate.length, 0);
});

test('reflection sync: stray copy of a service method elsewhere in the tree is a duplicate', () => {
  const misc = folder('f-misc', 'Misc', ROOT);
  const kept = grpcEp('kept', 'f-auth', 'Login', { pre_request_script: 'a()' });
  const stray = grpcEp('stray', 'f-misc', 'Login');
  const plan = planReflectionSync(ROOT, [...folders, misc], [kept, stray], services, { 'pkg.Auth/Login': {} });
  assert.deepEqual(plan.methodsToDelete.map((m) => [m.endpointId, m.reason]), [['stray', 'duplicate']]);
});

test('executeReflectionSync: applies merged overrides and tolerates already-deleted duplicates', async () => {
  const patches: any[] = [];
  const api = {
    post: async () => ({ id: 'x' }),
    patch: async (_p: string, body: any) => {
      patches.push(body);
      return body;
    },
    delete: async () => {
      throw new Error('404');
    },
  };
  const plain = grpcEp('plain', 'f-auth', 'Login', {}, { updated_at: '2026-06-01T00:00:00Z' });
  const custom = grpcEp('custom', 'f-auth', 'Login', { auth: { auth_type: 'bearer', token: 't' } });
  const scripted = grpcEp('scripted', 'f-auth', 'Login copy', { method: 'Login', post_response_script: 'ok()' });
  const plan = planReflectionSync(ROOT, folders, [plain, custom, scripted], services, { 'pkg.Auth/Login': {} });
  const res = await executeReflectionSync('c', ROOT, '', plan, {}, api, folders);
  assert.equal(res.methodsDeleted, 0);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].config.post_response_script, 'ok()');
  assert.deepEqual(patches[0].config.auth, { auth_type: 'bearer', token: 't' });
});
