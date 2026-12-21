import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint, GrpcServiceSummary } from '@api-lab/api-types';
import {
  planReflectionSync,
  executeReflectionSync,
  getFolderDotPath,
  findServiceFolder,
  reconcilePayload,
  computePayloadFieldDiff,
} from './grpcReflectionSync.ts';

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

// The planning itself is tested in Rust (packages/app-logic/src/sync/tests.rs); these
// cover the wrapper: indices from Rust come back as the caller's own objects.

test('planReflectionSync: plan items reference the caller\'s objects', () => {
  const custom = grpcEp('custom', 'f-auth', 'Login', { auth: { auth_type: 'bearer', token: 't' } });
  const copy = grpcEp('copy', 'f-auth', 'Login', { pre_request_script: 'x()' }, { updated_at: '2025-01-01T00:00:00Z' });
  const fresh = [
    ...services,
    { name: 'pkg.Orders', methods: [{ name: 'List', input_type: 'A', output_type: 'B' }] } as GrpcServiceSummary,
  ];
  const plan = planReflectionSync(ROOT, folders, [custom, copy], fresh, { 'pkg.Auth/Login': { a: 1 } }, ' {{GRPC}} ');

  assert.equal(plan.servicesToCreate.length, 1);
  assert.equal(plan.servicesToCreate[0], fresh[1]);
  assert.deepEqual(plan.methodsToDelete, [{ endpointId: 'copy', methodName: 'Login', reason: 'duplicate', duplicateOfId: 'custom' }]);
  assert.equal(plan.methodsToUpdate.length, 1);
  const u = plan.methodsToUpdate[0];
  assert.equal(u.endpoint, custom);
  assert.deepEqual(u.newPayload, { a: 1 });
  assert.equal(u.newStreamType, 'unary');
  assert.equal(u.newServerAddress, '{{GRPC}}');
  assert.equal(u.oldServerAddress, undefined);
  assert.deepEqual(u.configOverrides, { pre_request_script: 'x()' });
  assert.deepEqual(u.mergedDuplicates, [{ endpointId: 'copy', methodName: 'Login' }]);
  assert.deepEqual(u.diff, { added: ['a'], removed: [], changed: [] });
});

test('folder lookup and payload helpers cross the bridge', () => {
  const byId = new Map(folders.map((f) => [f.id, f]));
  assert.equal(getFolderDotPath('f-auth', ROOT, byId), 'pkg.Auth');
  assert.equal(findServiceFolder('pkg.Auth', ROOT, folders, []), folders[2]);
  assert.equal(findServiceFolder('pkg.Missing', ROOT, folders, []), undefined);
  assert.deepEqual(reconcilePayload({ m: { mine: 1 } }, { m: { key: 0 }, n: true }), {
    updatedPayload: { m: { mine: 1 }, n: true },
    changed: true,
  });
  assert.deepEqual(reconcilePayload({ m: { mine: 1 } }, { m: { other: 0 } }, { knownMapFields: new Set(['m']) }), {
    updatedPayload: { m: { mine: 1 } },
    changed: false,
  });
  assert.deepEqual(computePayloadFieldDiff({ a: 1, b: { c: 1 } }, { b: { c: 2 }, d: 0 }), {
    added: ['d'],
    removed: ['a'],
    changed: ['b.c'],
  });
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
