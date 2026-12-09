import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder } from '@api-lab/api-types';
import {
  buildSpecAuthHeaders,
  isSpecAuthChanged,
  resolveSpecFetchAuth,
  specAuthFormFromSettings,
  specAuthSummary,
  withAuthHint,
  getStoredSpecAuth,
  withSourceSpecAuth,
  inheritBlockReason,
  isLoopbackHost,
  insecureHttpCredentialWarning,
  insecureGrpcCredentialWarning,
} from './specFetchAuth.ts';

const collection = {
  id: 'col',
  name: 'Collection',
  settings: { auth: { auth_type: 'bearer' as const, token: '{{COL_TOKEN}}' } },
};

function folder(id: string, parent: string | null, auth?: Record<string, any>): CollectionFolder {
  return {
    id,
    collection_id: 'col',
    parent_folder_id: parent,
    name: id,
    sort_order: 0,
    created_at: '',
    updated_at: '',
    settings: auth ? { auth } : {},
  };
}

test('spec auth defaults to No Auth when nothing is stored', () => {
  assert.equal(specAuthFormFromSettings(undefined).authType, 'none');
  assert.equal(specAuthFormFromSettings(null).authType, 'none');
  assert.equal(specAuthSummary(specAuthFormFromSettings(undefined)), 'No Auth');
});

test('none resolves to no auth even when the collection has auth', () => {
  const form = specAuthFormFromSettings({ auth_type: 'none' });
  assert.equal(resolveSpecFetchAuth(form, collection, [], null), null);
});

test('inherit with no folder falls back to collection auth', () => {
  const form = specAuthFormFromSettings({ auth_type: 'inherit' });
  assert.deepEqual(resolveSpecFetchAuth(form, collection, [], null), collection.settings.auth);
});

test('inherit follows the folder chain and stops at a folder set to none', () => {
  const folders = [
    folder('root', null, { auth_type: 'custom', header_name: 'X-Key', header_value: 'k' }),
    folder('blocked', null, { auth_type: 'none' }),
  ];
  const form = specAuthFormFromSettings({ auth_type: 'inherit' });
  assert.equal(resolveSpecFetchAuth(form, collection, folders, 'root')?.auth_type, 'custom');
  assert.equal(resolveSpecFetchAuth(form, collection, folders, 'blocked'), null);
});

test('explicit types resolve to their own payload', () => {
  const form = specAuthFormFromSettings({ auth_type: 'bearer', token: ' abc ' });
  assert.deepEqual(resolveSpecFetchAuth(form, collection, [], null), {
    auth_type: 'bearer',
    token: 'abc',
    username: undefined,
    password: undefined,
    header_name: undefined,
    header_value: undefined,
  });
});

test('bearer header substitutes variables and adds the prefix once', () => {
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'bearer', token: '{{TOKEN}}' }, { token: 'xyz' }), {
    Authorization: 'Bearer xyz',
  });
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'bearer', token: 'Bearer xyz' }), {
    Authorization: 'Bearer xyz',
  });
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'bearer', token: '  ' }), {});
});

test('basic header is base64 encoded with variables resolved', () => {
  const headers = buildSpecAuthHeaders(
    { auth_type: 'basic', username: '{{USER}}', password: 'p@ss' },
    { USER: 'alice' }
  );
  assert.equal(headers.Authorization, `Basic ${Buffer.from('alice:p@ss').toString('base64')}`);
});

test('custom header requires both name and value', () => {
  assert.deepEqual(
    buildSpecAuthHeaders({ auth_type: 'custom', header_name: 'X-API-KEY', header_value: '{{K}}' }, { K: '1' }),
    { 'X-API-KEY': '1' }
  );
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'custom', header_name: 'X', header_value: '' }), {});
});

test('unknown variables are left in place', () => {
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'bearer', token: '{{MISSING}}' }, {}), {
    Authorization: 'Bearer {{MISSING}}',
  });
});

test('none/inherit/null produce no headers', () => {
  assert.deepEqual(buildSpecAuthHeaders(null), {});
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'none' }), {});
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'inherit' }), {});
});

test('isSpecAuthChanged compares persisted shapes', () => {
  assert.equal(isSpecAuthChanged(undefined, specAuthFormFromSettings(undefined)), false);
  assert.equal(isSpecAuthChanged(undefined, specAuthFormFromSettings({ auth_type: 'bearer', token: 't' })), true);
  assert.equal(
    isSpecAuthChanged({ auth_type: 'bearer', token: 't' }, specAuthFormFromSettings({ auth_type: 'bearer', token: 't' })),
    false
  );
});

test('withAuthHint only annotates auth failures', () => {
  assert.match(withAuthHint('HTTP 401 Unauthorized: {}'), /requires authentication/);
  assert.match(withAuthHint('status: Unauthenticated'), /requires authentication/);
  assert.equal(withAuthHint('HTTP 500 boom'), 'HTTP 500 boom');
});

test('getStoredSpecAuth prefers folder settings, then collection sources', () => {
  const rootWith = { id: 'r', settings: { spec_auth: { auth_type: 'bearer', token: 'f' } } };
  const rootWithout = { id: 'r', settings: {} };
  const colSettings = {
    swagger_sources: { r: { swagger_url: 'u', spec_auth: { auth_type: 'custom', header_name: 'X', header_value: 'v' } } },
  };
  assert.equal(getStoredSpecAuth(rootWith, colSettings, 'swagger')?.token, 'f');
  assert.equal(getStoredSpecAuth(rootWithout, colSettings, 'swagger')?.auth_type, 'custom');
  assert.equal(getStoredSpecAuth(rootWithout, colSettings, 'grpc'), undefined);
  assert.equal(getStoredSpecAuth(null, colSettings, 'swagger'), undefined);
});

test('withSourceSpecAuth keeps existing source fields and other folders', () => {
  const sources = withSourceSpecAuth(
    { grpc_sources: { a: { server_address: 'x:1' }, b: { server_address: 'y:2' } } },
    'grpc',
    'a',
    { auth_type: 'bearer', token: 't' }
  );
  assert.deepEqual(sources, {
    a: { server_address: 'x:1', spec_auth: { auth_type: 'bearer', token: 't' } },
    b: { server_address: 'y:2' },
  });
});

test('inheritBlockReason waits for the collection only when inheriting', () => {
  const inherit = specAuthFormFromSettings({ auth_type: 'inherit' });
  const bearer = specAuthFormFromSettings({ auth_type: 'bearer', token: 't' });
  assert.match(inheritBlockReason(inherit, 'loading') ?? '', /Loading/);
  assert.match(inheritBlockReason(inherit, 'error') ?? '', /Could not load/);
  assert.equal(inheritBlockReason(inherit, 'ready'), null);
  assert.equal(inheritBlockReason(bearer, 'loading'), null);
  assert.equal(inheritBlockReason(specAuthFormFromSettings(undefined), 'error'), null);
});

test('custom header names resolve variables too', () => {
  assert.deepEqual(
    buildSpecAuthHeaders(
      { auth_type: 'custom', header_name: '{{AUTH_HEADER}}', header_value: '{{KEY}}' },
      { AUTH_HEADER: 'x-api-key', KEY: 'k1' }
    ),
    { 'x-api-key': 'k1' }
  );
  assert.deepEqual(buildSpecAuthHeaders({ auth_type: 'custom', header_name: 'X-Literal', header_value: 'v' }), {
    'X-Literal': 'v',
  });
});

test('isLoopbackHost recognises local hosts only', () => {
  for (const h of ['localhost', 'api.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['10.0.0.5', 'nu-gateway.dev.example', '128.0.0.1', 'localhost.evil.com']) assert.equal(isLoopbackHost(h), false, h);
});

test('insecureHttpCredentialWarning flags non-loopback http with credentials', () => {
  assert.match(insecureHttpCredentialWarning('http://gw.example.com/swagger.json', true) ?? '', /unencrypted/);
  assert.equal(insecureHttpCredentialWarning('http://localhost:8080/swagger.json', true), null);
  assert.equal(insecureHttpCredentialWarning('https://gw.example.com/swagger.json', true), null);
  assert.equal(insecureHttpCredentialWarning('http://gw.example.com/swagger.json', false), null);
  assert.equal(insecureHttpCredentialWarning('not a url', true), null);
});

test('insecureGrpcCredentialWarning flags plaintext gRPC to non-loopback hosts', () => {
  assert.match(insecureGrpcCredentialWarning('api.example.com:50051', false, true) ?? '', /unencrypted/);
  assert.match(insecureGrpcCredentialWarning('grpc://api.example.com:50051', true, true) ?? '', /unencrypted/);
  assert.equal(insecureGrpcCredentialWarning('api.example.com:50051', true, true), null);
  assert.equal(insecureGrpcCredentialWarning('grpcs://api.example.com', false, true), null);
  assert.equal(insecureGrpcCredentialWarning('localhost:50051', false, true), null);
  assert.equal(insecureGrpcCredentialWarning('[::1]:50051', false, true), null);
  assert.equal(insecureGrpcCredentialWarning('api.example.com:50051', false, false), null);
});
