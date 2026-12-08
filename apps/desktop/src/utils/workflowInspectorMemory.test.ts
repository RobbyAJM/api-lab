import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INSPECTOR_TAB_MEMORY_STORAGE_KEY,
  inspectorMemoryKey,
  loadInspectorTabMemory,
  parseInspectorTabMemory,
  pruneInspectorTabMemory,
  recallInspectorTab,
  rememberInspectorTab,
  resolveRequestedInspectorTab,
  saveInspectorTabMemory,
} from './workflowInspectorMemory.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe('rememberInspectorTab / recallInspectorTab', () => {
  it('stores and merges tab + sub-tabs per workflow node', () => {
    let mem = rememberInspectorTab({}, 'wf1', 'n1', { tab: 'inputs' });
    mem = rememberInspectorTab(mem, 'wf1', 'n1', { inputSubTab: 'headers' });
    mem = rememberInspectorTab(mem, 'wf2', 'n1', { tab: 'assert' });
    assert.deepEqual(recallInspectorTab(mem, 'wf1', 'n1'), { tab: 'inputs', inputSubTab: 'headers' });
    assert.deepEqual(recallInspectorTab(mem, 'wf2', 'n1'), { tab: 'assert' });
    assert.equal(recallInspectorTab(mem, 'wf1', 'n2'), undefined);
  });

  it('returns the same object when nothing changes', () => {
    const mem = rememberInspectorTab({}, 'wf', 'n', { tab: 'scripts', scriptSubTab: 'post' });
    assert.equal(rememberInspectorTab(mem, 'wf', 'n', { scriptSubTab: 'post' }), mem);
  });

  it('caps the number of entries, dropping least recently written', () => {
    let mem = {};
    mem = rememberInspectorTab(mem, 'wf', 'a', { tab: 'inputs' }, 2);
    mem = rememberInspectorTab(mem, 'wf', 'b', { tab: 'inputs' }, 2);
    mem = rememberInspectorTab(mem, 'wf', 'a', { tab: 'output' }, 2); // refresh a
    mem = rememberInspectorTab(mem, 'wf', 'c', { tab: 'inputs' }, 2);
    assert.deepEqual(Object.keys(mem), [inspectorMemoryKey('wf', 'a'), inspectorMemoryKey('wf', 'c')]);
  });
});

describe('pruneInspectorTabMemory', () => {
  it('drops deleted nodes of the given workflow only', () => {
    let mem = rememberInspectorTab({}, 'wf1', 'keep', { tab: 'inputs' });
    mem = rememberInspectorTab(mem, 'wf1', 'gone', { tab: 'inputs' });
    mem = rememberInspectorTab(mem, 'wf2', 'gone', { tab: 'inputs' });
    const pruned = pruneInspectorTabMemory(mem, 'wf1', ['keep']);
    assert.deepEqual(Object.keys(pruned).sort(), [
      inspectorMemoryKey('wf1', 'keep'),
      inspectorMemoryKey('wf2', 'gone'),
    ]);
    assert.equal(pruneInspectorTabMemory(pruned, 'wf1', ['keep']), pruned);
  });
});

describe('parse / load / save', () => {
  it('drops malformed entries', () => {
    const raw = JSON.stringify({
      'wf::a': { tab: 'inputs', inputSubTab: 'bogus', scriptSubTab: 'pre' },
      'wf::b': { tab: 'nope' },
      nokey: { tab: 'inputs' },
    });
    assert.deepEqual(parseInspectorTabMemory(raw), { 'wf::a': { tab: 'inputs', scriptSubTab: 'pre' } });
    assert.deepEqual(parseInspectorTabMemory('not json'), {});
    assert.deepEqual(parseInspectorTabMemory('[1]'), {});
    assert.deepEqual(parseInspectorTabMemory(null), {});
  });

  it('round-trips through storage', () => {
    const storage = memoryStorage();
    const mem = rememberInspectorTab({}, 'wf', 'n', { tab: 'inputs', inputSubTab: 'auth' });
    saveInspectorTabMemory(mem, storage);
    assert.ok(storage.map.has(INSPECTOR_TAB_MEMORY_STORAGE_KEY));
    assert.deepEqual(loadInspectorTabMemory(storage), mem);
    assert.deepEqual(loadInspectorTabMemory(null), {});
  });
});

describe('resolveRequestedInspectorTab', () => {
  it('uses memory for a generic open-settings request', () => {
    const remembered = { tab: 'scripts' as const };
    assert.equal(
      resolveRequestedInspectorTab({ requestedTab: 'inputs', defaultTab: 'inputs', remembered }),
      'scripts'
    );
    assert.equal(
      resolveRequestedInspectorTab({ requestedTab: undefined, defaultTab: 'config', remembered }),
      'scripts'
    );
  });
  it('honors explicit non-default requests and falls back without memory', () => {
    assert.equal(
      resolveRequestedInspectorTab({
        requestedTab: 'assert',
        defaultTab: 'inputs',
        remembered: { tab: 'scripts' },
      }),
      'assert'
    );
    assert.equal(
      resolveRequestedInspectorTab({ requestedTab: 'inputs', defaultTab: 'inputs', remembered: undefined }),
      'inputs'
    );
  });
});
