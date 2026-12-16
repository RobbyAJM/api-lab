// Regression tests for the third round of PR #86 review feedback (MCP server).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint, WorkflowDefinition } from '@api-lab/api-types';
import { adHocVariables, credentialScope, environmentFromVariables, inCredentialScope, maskSecrets } from './mcpExecTools.ts';
import { MASKED } from './mcpRedact.ts';
import { summarizeDefinition } from './mcpWorkflowTools.ts';
import { guardedEnvSyncApi, type EnvSyncApi } from './envSync.ts';
import { duplicateStatusFor, partialDuplicateStatus } from './environmentManager.ts';
import { executeSwaggerSync, type SwaggerSyncPlan } from './swaggerSync.ts';
import { executeReflectionSync, type SyncPlan } from './grpcReflectionSync.ts';

const folder = (id: string, parent: string | null = null): CollectionFolder =>
  ({ id, name: id, collection_id: 'c', parent_folder_id: parent, settings: {} }) as unknown as CollectionFolder;
const endpoint = (id: string, folderId: string | null): Endpoint =>
  ({ id, name: id, collection_id: 'c', folder_id: folderId, protocol: 'grpc', config: {} }) as unknown as Endpoint;

test('maskSecrets keeps a literal masked key and a masked secret key apart, in any order', () => {
  const secret = 'sk_live_abcdef';
  const forward = maskSecrets({ [secret]: 1, [MASKED]: 2 }, [secret]);
  const backward = maskSecrets({ [MASKED]: 2, [secret]: 1 }, [secret]);
  for (const out of [forward, backward] as Record<string, number>[]) {
    assert.equal(out[MASKED], 2, 'the literal key keeps its own value');
    assert.equal(out[`${MASKED} #2`], 1, 'the masked key gets a suffix');
    assert.equal(Object.keys(out).length, 2);
  }
});

test('adHocVariables withholds sensitive variables from requests that inherit nothing', () => {
  const env = environmentFromVariables('e', [
    { id: '1', key: 'BASE', value: 'https://api.example.com', is_sensitive: false },
    { id: '2', key: 'API_TOKEN', value: 'tok_123456789', is_sensitive: false },
    { id: '3', key: 'PIN', value: '9999', is_sensitive: true },
  ] as never);
  assert.deepEqual(adHocVariables(env, { url: '{{BASE}}/x' }), { BASE: 'https://api.example.com' });
  assert.throws(() => adHocVariables(env, { headers: { Authorization: 'Bearer {{ API_TOKEN }}' } }), /API_TOKEN.*inherit_from/);
  assert.throws(() => adHocVariables(env, { url: '{{BASE}}' }, { auth_type: 'bearer', token: '{{PIN}}' }), /\{\{PIN\}\}/);
  // An unknown name is not an environment secret: left for the usual unresolved-variable handling.
  assert.doesNotThrow(() => adHocVariables(env, { url: '{{OTHER}}' }));
});

test('credentialScope matches inCredentialScope with one descendant search', () => {
  const folders = [folder('b', 'a'), folder('a'), folder('c'), folder('d', 'b')];
  const inA = credentialScope(folders, 'a');
  for (const id of ['a', 'b', 'd', 'c', null]) {
    assert.equal(inA(id), inCredentialScope(folders, 'a', id), String(id));
  }
  assert.equal(credentialScope(folders, null)(null), true, 'no folder: the whole collection');
});

test('summarizeDefinition tolerates variable entries the validator rejected', () => {
  const def = {
    nodes: [{ id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } }],
    edges: [],
    variables: [null, { key: 'A' }, { key: 'B', enabled: false }, 'x'],
  } as unknown as WorkflowDefinition;
  assert.deepEqual(summarizeDefinition(def).variables, ['A']);
});

test('guardedEnvSyncApi refuses every call once the owner is gone, before making it', async () => {
  const calls: string[] = [];
  const api: EnvSyncApi = {
    get: async (path) => (calls.push(`get ${path}`), [] as never),
    post: async (path) => (calls.push(`post ${path}`), {} as never),
    put: async (path) => (calls.push(`put ${path}`), {} as never),
  };
  let owned = true;
  const guarded = guardedEnvSyncApi(api, () => owned, 'account changed');
  await guarded.get('/a');
  owned = false;
  await assert.rejects(guarded.get('/b'), /account changed/);
  await assert.rejects(guarded.post('/c', {}), /account changed/);
  await assert.rejects(guarded.put('/d', {}), /account changed/);
  assert.deepEqual(calls, ['get /a']);
});

test('duplicate status shows only beside the environment it is about', () => {
  const partial = partialDuplicateStatus('Prod', { newEnvironment: { id: 'copy' } as never, failedKeys: ['K'] }, 'ws');
  assert.ok(partial);
  assert.match(partial.message, /"Prod".*K/);
  assert.equal(duplicateStatusFor(partial, 'copy', 'ws'), partial.message);
  assert.equal(duplicateStatusFor(partial, 'source', 'ws'), null, 'another environment selected');
  assert.equal(duplicateStatusFor(partial, 'copy', 'other-ws'), null, 'another workspace');
  assert.equal(partialDuplicateStatus('Prod', { newEnvironment: { id: 'copy' } as never, failedKeys: [] }, 'ws'), null);
});

test('executeSwaggerSync keeps a folder whose retained endpoint could not move out', async () => {
  const deleted: string[] = [];
  const api = {
    post: async () => ({}),
    patch: async (path: string) => {
      if (path === '/endpoints/kept') throw new Error('500');
      return { id: path.split('/').pop() };
    },
    delete: async (path: string) => void deleted.push(path),
  };
  const plan: SwaggerSyncPlan = {
    servicesToCreate: [],
    endpointsToCreate: [],
    endpointsToDelete: [],
    endpointsToUpdate: [
      { endpoint: { ...endpoint('kept', 'inner'), protocol: 'http' }, newConfig: {}, targetFolderId: 'target' },
      { endpoint: { ...endpoint('moved', 'gone2'), protocol: 'http' }, newConfig: {}, targetFolderId: 'target' },
    ] as never,
    servicesToDelete: [
      { folderId: 'old', serviceName: 'Old' },
      { folderId: 'gone2', serviceName: 'Gone' },
    ],
  };
  const folders = [folder('root'), folder('old', 'root'), folder('inner', 'old'), folder('gone2', 'root'), folder('target', 'root')];
  const result = await executeSwaggerSync('c', 'root', plan, api, undefined, undefined, folders);
  assert.deepEqual(result.keptServiceFolderIds, ['old'], 'the failed move was in a subfolder of "old"');
  assert.deepEqual(deleted, ['/folders/gone2'], 'a folder whose endpoints all moved is still deleted');
});

test('executeReflectionSync does not prune a parent folder that still holds endpoints', async () => {
  const deleted: string[] = [];
  const api = { post: async () => ({}), patch: async () => ({}), delete: async (path: string) => void deleted.push(path) };
  const plan: SyncPlan = {
    servicesToDelete: [
      { folderId: 'svcA', serviceName: 'pkg.A' },
      { folderId: 'svcB', serviceName: 'other.B' },
    ],
    servicesToCreate: [],
    methodsToCreate: [],
    methodsToDelete: [{ endpointId: 'stale', methodName: 'Stale', reason: 'stale' }] as never,
    methodsToUpdate: [],
  };
  const folders = [folder('root'), folder('pkg', 'root'), folder('svcA', 'pkg'), folder('other', 'root'), folder('svcB', 'other')];
  // "pkg" holds a kept endpoint directly; "other" holds only one the plan deletes.
  const endpoints = [endpoint('direct', 'pkg'), endpoint('stale', 'other')];
  await executeReflectionSync('c', 'root', 'host:443', plan, {}, api, folders, undefined, undefined, endpoints);
  assert.ok(deleted.includes('/folders/svcA'));
  assert.ok(!deleted.includes('/folders/pkg'), 'pkg still holds an endpoint');
  assert.ok(deleted.includes('/folders/other'), 'an emptied parent is still pruned');
});
