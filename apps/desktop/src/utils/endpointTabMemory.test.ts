import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint } from '@api-lab/api-types';
import {
  ENDPOINT_TAB_MEMORY_STORAGE_KEY,
  HTTP_REQUEST_TABS,
  RESPONSE_TABS,
  forgetEndpointTabs,
  loadEndpointTabMemory,
  parseEndpointTabMemory,
  rememberEndpointTab,
  rememberTab,
  renameEndpointTabs,
  resolveRememberedTab,
  visibleHttpRequestTab,
  visibleResponseTab,
} from './endpointTabMemory.ts';
import { switchWorkspaceTabs, type TabState } from './tabManager.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  } as unknown as Storage;
}

describe('endpoint tab memory', () => {
  it('keeps each endpoint and slot independent', () => {
    const storage = memoryStorage();
    rememberEndpointTab('a', 'request', 'scripts', storage);
    rememberEndpointTab('a', 'script', 'post', storage);
    rememberEndpointTab('b', 'request', 'headers', storage);
    rememberEndpointTab('a', 'response', 'saved', storage);
    assert.deepEqual(loadEndpointTabMemory(storage), {
      a: { request: 'scripts', script: 'post', response: 'saved' },
      b: { request: 'headers' },
    });
  });

  it('survives switching workspace away and back, and does not leak between workspaces', () => {
    const storage = memoryStorage();
    const ep = (id: string) => ({ id, name: id, protocol: 'http', config: {} }) as unknown as Endpoint;
    const tabs = (...ids: string[]): TabState => ({
      openEndpoints: ids.map(ep),
      activeEndpointId: ids[0],
      activeEndpoint: ep(ids[0]),
    });

    rememberEndpointTab('a1', 'request', 'scripts', storage);
    rememberEndpointTab('a2', 'request', 'body', storage);
    const toB = switchWorkspaceTabs({ wsB: tabs('b1') }, 'wsA', tabs('a1', 'a2'), 'wsB', storage);
    rememberEndpointTab('b1', 'request', 'auth', storage);
    // Closing everything in B must leave A's selection alone.
    forgetEndpointTabs(toB.activeTabState.openEndpoints.map((e) => e.id), storage);

    const backToA = switchWorkspaceTabs(toB.workspaceTabs, 'wsB', toB.activeTabState, 'wsA', storage);
    const memory = loadEndpointTabMemory(storage);
    assert.deepEqual(
      backToA.activeTabState.openEndpoints.map((e) => memory[e.id]?.request),
      ['scripts', 'body']
    );
    assert.equal(memory.b1, undefined);
  });

  it('returns the same map when nothing changes and caps the oldest entries', () => {
    let memory = rememberTab({}, 'a', 'request', 'body', 2);
    assert.equal(rememberTab(memory, 'a', 'request', 'body', 2), memory);
    memory = rememberTab(memory, 'b', 'request', 'body', 2);
    memory = rememberTab(memory, 'a', 'script', 'post', 2);
    memory = rememberTab(memory, 'c', 'request', 'body', 2);
    assert.deepEqual(Object.keys(memory), ['a', 'c']);
  });

  it('follows an untitled request to its saved id', () => {
    const storage = memoryStorage();
    rememberEndpointTab('untitled:1', 'request', 'scripts', storage);
    renameEndpointTabs('untitled:1', 'saved', storage);
    renameEndpointTabs('missing', 'other', storage);
    assert.deepEqual(loadEndpointTabMemory(storage), { saved: { request: 'scripts' } });
  });

  it('ignores corrupt and failing storage', () => {
    for (const raw of [null, '', '{', '[]', '"x"', '{"a":null,"b":{"request":5},"c":{"other":"x"}}']) {
      assert.deepEqual(parseEndpointTabMemory(raw), {});
    }
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    assert.deepEqual(loadEndpointTabMemory(broken), {});
    assert.doesNotThrow(() => rememberEndpointTab('a', 'request', 'body', broken));
    assert.doesNotThrow(() => rememberEndpointTab('a', 'request', 'body', null));
    const storage = memoryStorage();
    storage.setItem(ENDPOINT_TAB_MEMORY_STORAGE_KEY, 'garbage');
    rememberEndpointTab('a', 'request', 'body', storage);
    assert.deepEqual(loadEndpointTabMemory(storage), { a: { request: 'body' } });
  });

  it('falls back when the remembered tab is unknown for this editor', () => {
    assert.equal(resolveRememberedTab('scripts', HTTP_REQUEST_TABS, 'params'), 'scripts');
    assert.equal(resolveRememberedTab('payload', HTTP_REQUEST_TABS, 'params'), 'params');
    assert.equal(resolveRememberedTab(undefined, RESPONSE_TABS, 'body'), 'body');
  });

  it('adapts only the displayed tab', () => {
    assert.equal(visibleHttpRequestTab('specification', false), 'params');
    assert.equal(visibleHttpRequestTab('specification', true), 'specification');
    assert.equal(visibleHttpRequestTab('scripts', false), 'scripts');
    assert.equal(visibleResponseTab('body', true), 'stream');
    assert.equal(visibleResponseTab('stream', false), 'body');
    assert.equal(visibleResponseTab('saved', true), 'saved');
  });
});
