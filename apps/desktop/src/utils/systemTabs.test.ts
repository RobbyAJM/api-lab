import test from 'node:test';
import assert from 'node:assert/strict';
import {
  openSystemTabInState,
  closeSystemTabInState,
  resolveNonSystemFallbackKind,
  buildWorkbenchTabOrder,
  findActiveWorkbenchIndex,
  getAdjacentWorkbenchTab,
  parseStoredSystemTabs,
  serializeSystemTabs,
} from './systemTabs.ts';

test('openSystemTabInState: appends new tab and focuses it', () => {
  const s = openSystemTabInState({ openSystemTabs: ['settings'], activeSystemTabId: 'settings' }, 'environments');
  assert.deepEqual(s.openSystemTabs, ['settings', 'environments']);
  assert.equal(s.activeSystemTabId, 'environments');
});

test('openSystemTabInState: singleton — reopening focuses without duplicating', () => {
  const s = openSystemTabInState(
    { openSystemTabs: ['settings', 'environments'], activeSystemTabId: 'environments' },
    'settings'
  );
  assert.deepEqual(s.openSystemTabs, ['settings', 'environments']);
  assert.equal(s.activeSystemTabId, 'settings');
});

test('closeSystemTabInState: closing active picks left neighbour', () => {
  const s = closeSystemTabInState(
    { openSystemTabs: ['settings', 'environments', 'workspaces'], activeSystemTabId: 'environments' },
    'environments'
  );
  assert.deepEqual(s.openSystemTabs, ['settings', 'workspaces']);
  assert.equal(s.activeSystemTabId, 'settings');
});

test('closeSystemTabInState: closing first active picks new first', () => {
  const s = closeSystemTabInState(
    { openSystemTabs: ['settings', 'environments'], activeSystemTabId: 'settings' },
    'settings'
  );
  assert.equal(s.activeSystemTabId, 'environments');
});

test('closeSystemTabInState: closing last leaves no active', () => {
  const s = closeSystemTabInState({ openSystemTabs: ['settings'], activeSystemTabId: 'settings' }, 'settings');
  assert.deepEqual(s.openSystemTabs, []);
  assert.equal(s.activeSystemTabId, null);
});

test('closeSystemTabInState: closing inactive keeps active; unknown is a no-op', () => {
  const base = { openSystemTabs: ['settings', 'environments'] as const, activeSystemTabId: 'settings' as const };
  const s = closeSystemTabInState({ ...base, openSystemTabs: [...base.openSystemTabs] }, 'environments');
  assert.equal(s.activeSystemTabId, 'settings');
  const same = { openSystemTabs: ['settings' as const], activeSystemTabId: 'settings' as const };
  assert.equal(closeSystemTabInState(same, 'workspaces'), same);
});

test('resolveNonSystemFallbackKind: honours preferred kind, then endpoint, then workflow', () => {
  const base = {
    activeEndpointId: 'e1',
    openEndpointIds: ['e1'],
    activeWorkflowId: 'w1',
    openWorkflowIds: ['w1'],
  };
  assert.equal(resolveNonSystemFallbackKind({ ...base, preferredKind: 'workflow' }), 'workflow');
  assert.equal(resolveNonSystemFallbackKind({ ...base, preferredKind: null }), 'endpoint');
  assert.equal(
    resolveNonSystemFallbackKind({ ...base, activeEndpointId: null, preferredKind: 'endpoint' }),
    'workflow'
  );
  assert.equal(
    resolveNonSystemFallbackKind({ activeEndpointId: null, openEndpointIds: [], activeWorkflowId: null, openWorkflowIds: [] }),
    null
  );
});

test('buildWorkbenchTabOrder + findActiveWorkbenchIndex across kinds', () => {
  const order = buildWorkbenchTabOrder(['e1', 'e2'], ['w1'], ['settings']);
  assert.equal(order.length, 4);
  assert.deepEqual(order[3], { kind: 'system', id: 'settings' });
  const ids = { endpoint: 'e2', workflow: 'w1', system: 'settings' as const };
  assert.equal(findActiveWorkbenchIndex(order, 'endpoint', ids), 1);
  assert.equal(findActiveWorkbenchIndex(order, 'workflow', ids), 2);
  assert.equal(findActiveWorkbenchIndex(order, 'system', ids), 3);
  assert.equal(findActiveWorkbenchIndex(order, null, ids), -1);
});

test('getAdjacentWorkbenchTab wraps across kinds', () => {
  const order = buildWorkbenchTabOrder(['e1'], ['w1'], ['settings']);
  assert.deepEqual(getAdjacentWorkbenchTab(order, 2, 'next'), { kind: 'endpoint', id: 'e1' });
  assert.deepEqual(getAdjacentWorkbenchTab(order, 0, 'prev'), { kind: 'system', id: 'settings' });
  assert.deepEqual(getAdjacentWorkbenchTab(order, 0, 'next'), { kind: 'workflow', id: 'w1' });
  assert.equal(getAdjacentWorkbenchTab([], 0, 'next'), null);
  assert.equal(getAdjacentWorkbenchTab(order.slice(0, 1), 0, 'next'), null);
  assert.deepEqual(getAdjacentWorkbenchTab(order, -1, 'next'), { kind: 'endpoint', id: 'e1' });
});

test('parseStoredSystemTabs: round-trips and sanitises input', () => {
  const raw = serializeSystemTabs({
    openSystemTabs: ['settings', 'environments'],
    activeSystemTabId: 'environments',
    systemActive: true,
  });
  assert.deepEqual(parseStoredSystemTabs(raw), {
    openSystemTabs: ['settings', 'environments'],
    activeSystemTabId: 'environments',
    systemActive: true,
  });

  const dirty = JSON.stringify({
    openSystemTabs: ['settings', 'bogus', 'settings', 'workspaces'],
    activeSystemTabId: 'environments',
    systemActive: true,
  });
  assert.deepEqual(parseStoredSystemTabs(dirty), {
    openSystemTabs: ['settings', 'workspaces'],
    activeSystemTabId: 'settings',
    systemActive: true,
  });

  assert.deepEqual(parseStoredSystemTabs('not json'), {
    openSystemTabs: [],
    activeSystemTabId: null,
    systemActive: false,
  });
  assert.equal(parseStoredSystemTabs(null).systemActive, false);
});
