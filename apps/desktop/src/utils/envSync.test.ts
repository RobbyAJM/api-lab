import test from 'node:test';
import assert from 'node:assert/strict';
import { syncEnvironmentVariables, type EnvSyncApi } from './envSync.ts';

function mockApi(existing: any[]) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const api: EnvSyncApi = {
    get: async (path: string) => {
      calls.push({ method: 'GET', path });
      return existing as any;
    },
    post: async (path: string, body: any) => {
      calls.push({ method: 'POST', path, body });
      return body;
    },
    put: async (path: string, body: any) => {
      calls.push({ method: 'PUT', path, body });
      return body;
    },
  };
  return { api, calls };
}

test('syncEnvironmentVariables: new key is created with empty shared value and a local value', async () => {
  const { api, calls } = mockApi([{ id: 'var-1', key: 'EXISTING', value: 'old_val', local_value: null }]);
  const res = await syncEnvironmentVariables(
    { EXISTING: 'old_val' },
    { EXISTING: 'old_val', nutrade_token: 'jwt_secret_token_123' },
    'env-100',
    api
  );

  assert.equal(res.syncedCount, 1);
  assert.deepEqual(res.syncedKeys, ['nutrade_token']);
  const postCall = calls.find((c) => c.method === 'POST');
  assert.ok(postCall);
  assert.equal(postCall.path, '/environments/env-100/variables');
  assert.deepEqual(postCall.body, {
    key: 'nutrade_token',
    value: '',
    is_sensitive: false,
    local_value: 'jwt_secret_token_123',
  });
});

test('syncEnvironmentVariables: existing key writes the local value, never the shared value', async () => {
  const { api, calls } = mockApi([{ id: 'var-jwt', key: 'nutrade_token', value: 'shared_jwt', local_value: null }]);
  const res = await syncEnvironmentVariables(
    { nutrade_token: 'shared_jwt' },
    { nutrade_token: 'new_refreshed_jwt' },
    'env-100',
    api
  );

  assert.equal(res.syncedCount, 1);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  const putCall = calls.find((c) => c.method === 'PUT');
  assert.ok(putCall);
  assert.equal(putCall.path, '/variables/var-jwt/local-value');
  assert.deepEqual(putCall.body, { value: 'new_refreshed_jwt' });
});

test('syncEnvironmentVariables: no call when the effective (local) value already matches', async () => {
  const { api, calls } = mockApi([{ id: 'v', key: 'T', value: 'shared', local_value: 'mine' }]);
  const res = await syncEnvironmentVariables({ T: 'shared' }, { T: 'mine' }, 'env-1', api);
  assert.equal(res.syncedCount, 0);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
});

test('syncEnvironmentVariables: returns 0 when no variables changed or environment is null', async () => {
  const { api } = mockApi([]);
  assert.equal((await syncEnvironmentVariables({ A: '1' }, { A: '1' }, 'env-1', api)).syncedCount, 0);
  assert.equal((await syncEnvironmentVariables({ A: '1' }, { A: '2' }, null, api)).syncedCount, 0);
});
