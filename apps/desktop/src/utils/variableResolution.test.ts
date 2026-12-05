import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasLocalValue,
  effectiveValue,
  buildVariableMap,
  buildMaskedVariableMap,
} from './variableResolution.ts';

test('hasLocalValue: null/undefined are unset, empty string is set', () => {
  assert.equal(hasLocalValue({ local_value: null }), false);
  assert.equal(hasLocalValue({}), false);
  assert.equal(hasLocalValue({ local_value: '' }), true);
  assert.equal(hasLocalValue({ local_value: 'x' }), true);
});

test('effectiveValue: local overrides shared, empty string included', () => {
  assert.equal(effectiveValue({ key: 'A', value: 'shared', local_value: null }), 'shared');
  assert.equal(effectiveValue({ key: 'A', value: 'shared' }), 'shared');
  assert.equal(effectiveValue({ key: 'A', value: 'shared', local_value: 'mine' }), 'mine');
  assert.equal(effectiveValue({ key: 'A', value: 'shared', local_value: '' }), '');
});

test('buildVariableMap: uses effective values and skips empty keys', () => {
  const map = buildVariableMap([
    { key: 'A', value: '1', local_value: null },
    { key: 'B', value: '2', local_value: 'two' },
    { key: '', value: 'x' },
  ]);
  assert.deepEqual(map, { A: '1', B: 'two' });
  assert.deepEqual(buildVariableMap(undefined), {});
});

test('buildMaskedVariableMap: masks sensitive values only', () => {
  const map = buildMaskedVariableMap([
    { key: 'A', value: '1', local_value: 'one', is_sensitive: false },
    { key: 'S', value: 'secret', local_value: 'mine', is_sensitive: true },
  ]);
  assert.deepEqual(map, { A: 'one', S: '••••••' });
});
