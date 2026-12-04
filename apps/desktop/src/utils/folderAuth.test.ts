import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, HttpExecutionRequest } from '@api-lab/api-types';
import {
  authFormFromSettings,
  buildAuthPayload,
  withFolderAuth,
  resolveEffectiveAuth,
} from './folderAuth.ts';
import { mergeFolderSettings } from './folderSettings.ts';
import { applyCollectionSettingsToHttp } from './collectionSettings.ts';

const collection = {
  id: 'col',
  name: 'Collection',
  settings: { auth: { auth_type: 'bearer' as const, token: 'collection-token' } },
};

function f(id: string, parent: string | null, auth?: Record<string, any>, extra: Record<string, any> = {}): CollectionFolder {
  return {
    id,
    collection_id: 'col',
    parent_folder_id: parent,
    name: id,
    sort_order: 0,
    created_at: '',
    updated_at: '',
    settings: { ...extra, ...(auth ? { auth } : {}) },
  };
}

// Swagger root -> service folder -> subfolder
const swaggerRoot = f('swagger-root', null, undefined, { swagger_base_url: '{{BASE_URL}}', swagger_path: '/doc.json' });
const service = f('service', 'swagger-root', { auth_type: 'inherit' });
const sub = f('sub', 'service');

function endpoint(folderId: string, auth?: Record<string, any>) {
  return { id: 'ep', name: 'Login', folder_id: folderId, config: auth ? { auth } : {} };
}

function runHttp(folders: CollectionFolder[], folderId: string, endpointAuth?: any): HttpExecutionRequest {
  const req: HttpExecutionRequest = {
    url: 'https://x/login',
    method: 'POST',
    headers: {},
    query_params: [],
    auth: endpointAuth,
  };
  return applyCollectionSettingsToHttp(req, mergeFolderSettings(collection.settings, folders, folderId));
}

test('form helpers: defaults to inherit and only persists fields of the chosen type', () => {
  const form = authFormFromSettings(undefined);
  assert.equal(form.authType, 'inherit');
  assert.equal(form.headerName, 'Authorization');
  assert.deepEqual(buildAuthPayload({ ...form, authType: 'bearer', token: ' tok ', username: 'ignored' }), {
    auth_type: 'bearer',
    token: 'tok',
    username: undefined,
    password: undefined,
    header_name: undefined,
    header_value: undefined,
  });
  const settings = withFolderAuth({ swagger_base_url: 'b', swagger_path: 'p' }, { ...form, authType: 'custom', headerName: 'X-Key', headerValue: '{{K}}' });
  assert.equal(settings.swagger_base_url, 'b');
  assert.equal(settings.swagger_path, 'p');
  assert.deepEqual(settings.auth, {
    auth_type: 'custom',
    token: undefined,
    username: undefined,
    password: undefined,
    header_name: 'X-Key',
    header_value: '{{K}}',
  });
});

test('nested inheritance: inherit endpoint in a subfolder resolves to the Swagger root folder auth', () => {
  const root = { ...swaggerRoot, settings: { ...swaggerRoot.settings, auth: { auth_type: 'bearer', token: 'root-token' } } };
  const folders = [root, service, sub];
  const eff = resolveEffectiveAuth(endpoint('sub', { auth_type: 'inherit' }), collection, folders);
  assert.equal(eff?.sourceType, 'folder');
  assert.equal(eff?.sourceId, 'swagger-root');
  assert.equal(runHttp(folders, 'sub', { auth_type: 'inherit' }).headers['Authorization'], 'Bearer root-token');
});

test('folder override: nearest folder auth overrides parent folders and collection', () => {
  const root = { ...swaggerRoot, settings: { ...swaggerRoot.settings, auth: { auth_type: 'bearer', token: 'root-token' } } };
  const overriding = f('service', 'swagger-root', { auth_type: 'custom', header_name: 'X-Api-Key', header_value: 'svc' });
  const folders = [root, overriding, sub];
  const eff = resolveEffectiveAuth(endpoint('sub'), collection, folders);
  assert.equal(eff?.sourceId, 'service');
  const req = runHttp(folders, 'sub', { auth_type: 'inherit' });
  assert.equal(req.headers['X-Api-Key'], 'svc');
  assert.equal(req.headers['Authorization'], undefined);
});

test('collection fallback: no folder auth -> collection auth applies', () => {
  const folders = [swaggerRoot, service, sub];
  const eff = resolveEffectiveAuth(endpoint('sub'), collection, folders);
  assert.equal(eff?.sourceType, 'collection');
  assert.equal(runHttp(folders, 'sub', { auth_type: 'inherit' }).headers['Authorization'], 'Bearer collection-token');
});

test('folder none: disables collection auth for inheriting endpoints', () => {
  const folders = [swaggerRoot, f('service', 'swagger-root', { auth_type: 'none' }), sub];
  assert.equal(resolveEffectiveAuth(endpoint('sub'), collection, folders), null);
  assert.equal(runHttp(folders, 'sub', { auth_type: 'inherit' }).headers['Authorization'], undefined);
});

test('endpoint override: explicit endpoint auth beats folder and collection', () => {
  const folders = [swaggerRoot, f('service', 'swagger-root', { auth_type: 'bearer', token: 'svc' }), sub];
  const own = { auth_type: 'basic', username: 'u', password: 'p' };
  const eff = resolveEffectiveAuth(endpoint('sub', own), collection, folders);
  assert.equal(eff?.sourceType, 'endpoint');
  assert.equal(resolveEffectiveAuth(endpoint('sub', { auth_type: 'none' }), collection, folders), null);
  // Runner keeps endpoint auth untouched (no inherited Authorization header injected)
  assert.equal(runHttp(folders, 'sub', own).headers['Authorization'], undefined);
});
