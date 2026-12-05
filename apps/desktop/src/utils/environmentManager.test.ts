import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getDuplicateEnvironmentName,
  validateEnvironmentName,
  filterVariables,
  duplicateEnvironment,
  serializeVariablesToBulkText,
  parseBulkVariables,
  diffBulkVariables,
  serializeLocalValuesToBulkText,
  diffBulkLocalValues,
  resolveLocalEdit,
} from './environmentManager.ts';
import type { VariableResponse } from '@api-lab/api-types';

test('getDuplicateEnvironmentName: generates standard duplicate name', () => {
  assert.equal(getDuplicateEnvironmentName('DEV'), 'DEV [Duplicate]');
  assert.equal(getDuplicateEnvironmentName('LOCAL'), 'LOCAL [Duplicate]');
  assert.equal(getDuplicateEnvironmentName('DEV [Duplicate]'), 'DEV [Duplicate] [Duplicate]');
  assert.equal(getDuplicateEnvironmentName('  Production  '), 'Production [Duplicate]');
  assert.equal(getDuplicateEnvironmentName(''), '[Duplicate]');
});

test('validateEnvironmentName: rejects empty names and enforces length limit', () => {
  assert.equal(validateEnvironmentName('').valid, false);
  assert.equal(validateEnvironmentName('   ').valid, false);
  assert.equal(validateEnvironmentName('DEV').valid, true);
  assert.equal(validateEnvironmentName('LOCAL').valid, true);
  assert.equal(validateEnvironmentName('a'.repeat(100)).valid, true);
  assert.equal(validateEnvironmentName('a'.repeat(101)).valid, false);
});

test('filterVariables: filters variables by key and value with multi-keyword support', () => {
  const vars: VariableResponse[] = [
    { id: '1', environment_id: 'e1', key: 'BASE_URL', value: 'https://api.dev.com', is_sensitive: false, created_at: '', updated_at: '' },
    { id: '2', environment_id: 'e1', key: 'API_KEY', value: 'secret_abc_123', is_sensitive: true, created_at: '', updated_at: '' },
    { id: '3', environment_id: 'e1', key: 'TIMEOUT', value: '5000', is_sensitive: false, created_at: '', updated_at: '' },
  ];

  // Empty query returns all
  assert.equal(filterVariables(vars, '').length, 3);
  assert.equal(filterVariables(vars, '   ').length, 3);

  // Match by key
  const matchKey = filterVariables(vars, 'BASE');
  assert.equal(matchKey.length, 1);
  assert.equal(matchKey[0].key, 'BASE_URL');

  // Match by value
  const matchVal = filterVariables(vars, 'dev.com');
  assert.equal(matchVal.length, 1);
  assert.equal(matchVal[0].key, 'BASE_URL');

  // Multi-keyword query
  const multiMatch = filterVariables(vars, 'api secret');
  assert.equal(multiMatch.length, 1);
  assert.equal(multiMatch[0].key, 'API_KEY');

  // No match
  assert.equal(filterVariables(vars, 'nonexistent').length, 0);
});

test('duplicateEnvironment: clones environment and all variables via API', async () => {
  const calls: Array<{ path: string; body: any }> = [];

  const mockApi = {
    post: async <T = any>(path: string, body: any): Promise<T> => {
      calls.push({ path, body });
      if (path.includes('/environments') && !path.includes('/variables')) {
        return {
          id: 'new_env_id',
          workspace_id: 'w1',
          name: body.name,
          is_default: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as T;
      }
      return { id: `var_${calls.length}`, ...body } as T;
    },
  };

  const sourceEnv = { id: 'source_env_id', name: 'DEV' };
  const sourceVars = [
    { key: 'API_HOST', value: 'localhost:8080', is_sensitive: false },
    { key: 'TOKEN', value: 'secret_token', is_sensitive: true },
  ];

  const result = await duplicateEnvironment(sourceEnv, sourceVars, 'w1', mockApi);

  assert.equal(result.newEnvironment.name, 'DEV [Duplicate]');
  assert.equal(result.newEnvironment.id, 'new_env_id');
  assert.equal(result.copiedVariablesCount, 2);

  // Check API calls: 1 create env, 2 create variables
  assert.equal(calls.length, 3);
  assert.equal(calls[0].path, '/workspaces/w1/environments');
  assert.equal(calls[0].body.name, 'DEV [Duplicate]');
  assert.equal(calls[1].path, '/environments/new_env_id/variables');
  assert.equal(calls[1].body.key, 'API_HOST');
  assert.equal(calls[2].path, '/environments/new_env_id/variables');
  assert.equal(calls[2].body.key, 'TOKEN');
  assert.equal(calls[2].body.is_sensitive, true);
});

test('duplicateEnvironment: works when source environment has zero variables', async () => {
  const calls: Array<{ path: string; body: any }> = [];
  const mockApi = {
    post: async <T = any>(path: string, body: any): Promise<T> => {
      calls.push({ path, body });
      return {
        id: 'empty_new_id',
        workspace_id: 'w1',
        name: body.name,
        is_default: false,
        created_at: '',
        updated_at: '',
      } as T;
    },
  };

  const result = await duplicateEnvironment({ id: 's1', name: 'STAGING' }, [], 'w1', mockApi);
  assert.equal(result.newEnvironment.name, 'STAGING [Duplicate]');
  assert.equal(result.copiedVariablesCount, 0);
  assert.equal(calls.length, 1);
});

function bulkVar(id: string, key: string, value: string, is_sensitive = false): VariableResponse {
  return { id, environment_id: 'env', key, value, is_sensitive, created_at: '', updated_at: '' };
}

test('serializeVariablesToBulkText: skips sensitive variables', () => {
  const text = serializeVariablesToBulkText([
    bulkVar('1', 'HOST', 'localhost'),
    bulkVar('2', 'TOKEN', 'secret', true),
    bulkVar('3', 'Q', 'a=b'),
  ]);
  assert.equal(text, 'HOST=localhost\nQ=a=b');
});

test('parseBulkVariables: parses lines, keeps = in values, ignores comments', () => {
  const res = parseBulkVariables('# comment\nHOST=localhost\n\n  PORT = 8080\nQ=a=b\r\nEMPTY=');
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.entries, [
    { key: 'HOST', value: 'localhost' },
    { key: 'PORT', value: ' 8080' },
    { key: 'Q', value: 'a=b' },
    { key: 'EMPTY', value: '' },
  ]);
});

test('parseBulkVariables: reports missing =, empty key and duplicates', () => {
  const res = parseBulkVariables('NOEQ\n=x\nA=1\nA=2');
  assert.equal(res.entries.length, 1);
  assert.deepEqual(res.errors, [
    'Line 1: expected KEY=value',
    'Line 2: key is empty',
    'Line 4: duplicate key "A"',
  ]);
});

test('diffBulkVariables: creates, updates, removes plain vars and never touches sensitive', () => {
  const existing = [
    bulkVar('1', 'HOST', 'localhost'),
    bulkVar('2', 'PORT', '80'),
    bulkVar('3', 'OLD', 'x'),
    bulkVar('4', 'TOKEN', 'secret', true),
  ];
  const diff = diffBulkVariables(existing, [
    { key: 'HOST', value: 'localhost' },
    { key: 'PORT', value: '8080' },
    { key: 'NEW', value: 'n' },
    { key: 'TOKEN', value: 'leak' },
  ]);
  assert.deepEqual(diff.create, [{ key: 'NEW', value: 'n' }]);
  assert.deepEqual(diff.update, [{ id: '2', key: 'PORT', value: '8080', is_sensitive: false }]);
  assert.deepEqual(diff.remove, ['3']);
  assert.deepEqual(diff.conflicts, ['TOKEN']);
});

function lv(id: string, key: string, value: string, local_value: string | null, is_sensitive = false): VariableResponse {
  return {
    id,
    environment_id: 'e',
    key,
    value,
    local_value,
    is_sensitive,
    created_at: '',
    updated_at: '',
  };
}

test('filterVariables: matches local values too', () => {
  const vars = [lv('1', 'TOKEN', 'shared', 'my-private-token'), lv('2', 'HOST', 'x', null)];
  assert.deepEqual(filterVariables(vars, 'private').map((v) => v.id), ['1']);
});

test('serializeLocalValuesToBulkText: only non-sensitive vars with a local value', () => {
  const vars = [
    lv('1', 'A', 's', 'one'),
    lv('2', 'B', 's', null),
    lv('3', 'C', 's', ''),
    lv('4', 'S', 's', 'secret', true),
  ];
  assert.equal(serializeLocalValuesToBulkText(vars), 'A=one\nC=');
});

test('diffBulkLocalValues: set, clear, create and conflicts', () => {
  const vars = [
    lv('1', 'A', 's', 'one'), // unchanged
    lv('2', 'B', 's', 'two'), // removed line -> clear
    lv('3', 'C', 's', null), // newly set
    lv('4', 'D', 's', 'old'), // changed
    lv('5', 'S', 's', 'secret', true), // sensitive: conflict
    lv('6', 'E', 's', null), // untouched, no local -> nothing
  ];
  const diff = diffBulkLocalValues(vars, [
    { key: 'A', value: 'one' },
    { key: 'C', value: 'three' },
    { key: 'D', value: 'new' },
    { key: 'S', value: 'x' },
    { key: 'NEW_KEY', value: 'n' },
  ]);
  assert.deepEqual(diff.set, [
    { id: '3', key: 'C', value: 'three' },
    { id: '4', key: 'D', value: 'new' },
  ]);
  assert.deepEqual(diff.clear, ['2']);
  assert.deepEqual(diff.createWithLocal, [{ key: 'NEW_KEY', value: 'n' }]);
  assert.deepEqual(diff.conflicts, ['S']);
});

test('diffBulkLocalValues: sensitive local values are never cleared by bulk edit', () => {
  const diff = diffBulkLocalValues([lv('1', 'S', 's', 'secret', true)], []);
  assert.deepEqual(diff.clear, []);
});

test('duplicateEnvironment: carries the caller\'s local values', async () => {
  const bodies: any[] = [];
  const api = {
    post: async <T = any>(path: string, body: any): Promise<T> => {
      bodies.push(body);
      return { id: 'new', name: body.name } as T;
    },
  };
  await duplicateEnvironment(
    { id: 'src', name: 'DEV' },
    [
      { key: 'A', value: '1', is_sensitive: false, local_value: 'mine' },
      { key: 'B', value: '2', is_sensitive: false, local_value: null },
    ],
    'w1',
    api
  );
  assert.equal(bodies[1].local_value, 'mine');
  assert.equal('local_value' in bodies[2], false);
});

test('resolveLocalEdit: set, clear and no-op cases', () => {
  assert.deepEqual(resolveLocalEdit(null, ''), { action: 'none' });
  assert.deepEqual(resolveLocalEdit(undefined, 'x'), { action: 'set', value: 'x' });
  assert.deepEqual(resolveLocalEdit('x', 'x'), { action: 'none' });
  assert.deepEqual(resolveLocalEdit('x', 'y'), { action: 'set', value: 'y' });
  assert.deepEqual(resolveLocalEdit('x', ''), { action: 'clear' });
  assert.deepEqual(resolveLocalEdit('', ''), { action: 'none' });
});
