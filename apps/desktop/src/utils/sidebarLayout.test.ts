import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSidebarWidth,
  LEFT_RAIL_WIDTH,
  parseStoredSidebarCollapsed,
  resolveRailTabSelection,
  resolveSidebarToggle,
  shouldToggleSidebarFromKeyEvent,
  getSidebarToggleShortcutLabel,
  getRailTabTitle,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from './sidebarLayout.ts';

describe('sidebarLayout', () => {
  it('computes clamped sidebar width compensated for the far-left activity rail', () => {
    assert.equal(computeSidebarWidth(300, LEFT_RAIL_WIDTH), 256);
    assert.equal(computeSidebarWidth(100, LEFT_RAIL_WIDTH), SIDEBAR_MIN_WIDTH);
    assert.equal(computeSidebarWidth(900, LEFT_RAIL_WIDTH), SIDEBAR_MAX_WIDTH);
    assert.equal(computeSidebarWidth(Number.NaN, LEFT_RAIL_WIDTH), SIDEBAR_DEFAULT_WIDTH);
  });

  it('toggles collapse when re-clicking the active rail tab and expands when switching tabs', () => {
    assert.deepEqual(resolveRailTabSelection('collections', false, 'collections'), {
      tab: 'collections',
      collapsed: true,
    });
    assert.deepEqual(resolveRailTabSelection('collections', true, 'collections'), {
      tab: 'collections',
      collapsed: false,
    });
    assert.deepEqual(resolveRailTabSelection('collections', true, 'workflows'), {
      tab: 'workflows',
      collapsed: false,
    });
    assert.deepEqual(resolveRailTabSelection('workflows', false, 'collections'), {
      tab: 'collections',
      collapsed: false,
    });
  });

  it('parses persisted sidebar collapsed values safely', () => {
    assert.equal(parseStoredSidebarCollapsed('1'), true);
    assert.equal(parseStoredSidebarCollapsed('true'), true);
    assert.equal(parseStoredSidebarCollapsed('0'), false);
    assert.equal(parseStoredSidebarCollapsed('false'), false);
    assert.equal(parseStoredSidebarCollapsed(null), false);
    assert.equal(parseStoredSidebarCollapsed(undefined), false);
  });
});

describe('resolveSidebarToggle', () => {
  it('flips collapsed state both ways and round-trips', () => {
    assert.equal(resolveSidebarToggle(false), true);
    assert.equal(resolveSidebarToggle(true), false);
    assert.equal(resolveSidebarToggle(resolveSidebarToggle(false)), false);
  });
});

describe('shouldToggleSidebarFromKeyEvent', () => {
  it('matches Ctrl+B (Windows/Linux) and Cmd+B (macOS), either case', () => {
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', ctrlKey: true }), true);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', metaKey: true }), true);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'B', ctrlKey: true }), true);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'B', metaKey: true }), true);
  });

  it('rejects plain B, other keys and modifier variants', () => {
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b' }), false);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'n', ctrlKey: true }), false);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', ctrlKey: true, shiftKey: true }), false);
    // AltGr on Windows reports Ctrl+Alt
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', ctrlKey: true, altKey: true }), false);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', metaKey: true, altKey: true }), false);
  });

  it('ignores key auto-repeat and events already claimed by a focused component', () => {
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', ctrlKey: true, repeat: true }), false);
    assert.equal(shouldToggleSidebarFromKeyEvent({ key: 'b', ctrlKey: true, defaultPrevented: true }), false);
  });
});

describe('sidebar toggle labels', () => {
  it('uses platform-specific shortcut label', () => {
    assert.equal(getSidebarToggleShortcutLabel(false), 'Ctrl+B');
    assert.equal(getSidebarToggleShortcutLabel(true), '⌘B');
  });

  it('includes the shortcut in rail tab tooltips', () => {
    assert.equal(getRailTabTitle('Collections', true, false), 'Collections (click or Ctrl+B to collapse sidebar)');
    assert.equal(getRailTabTitle('Workflows', false, false), 'Workflows (Ctrl+B toggles sidebar)');
    assert.equal(getRailTabTitle('Collections', true, true), 'Collections (click or ⌘B to collapse sidebar)');
  });
});

it('resolveSystemTabSidebar: entering a system tab collapses and remembers expanded state', async () => {
  const { resolveSystemTabSidebar } = await import('./sidebarLayout.ts');
  assert.deepEqual(resolveSystemTabSidebar(false, true, false, null), {
    collapsed: true,
    saved: false,
    persist: false,
  });
});

it('resolveSystemTabSidebar: leaving restores the remembered state (expanded or collapsed)', async () => {
  const { resolveSystemTabSidebar } = await import('./sidebarLayout.ts');
  assert.deepEqual(resolveSystemTabSidebar(true, false, true, false), {
    collapsed: false,
    saved: null,
    persist: true,
  });
  // User had collapsed it before: stays collapsed even if they expanded it on the system tab.
  assert.deepEqual(resolveSystemTabSidebar(true, false, false, true), {
    collapsed: true,
    saved: null,
    persist: true,
  });
});

it('resolveSystemTabSidebar: no-op when staying on the same side; falls back without memory', async () => {
  const { resolveSystemTabSidebar } = await import('./sidebarLayout.ts');
  assert.equal(resolveSystemTabSidebar(true, true, true, false), null);
  assert.equal(resolveSystemTabSidebar(false, false, false, null), null);
  assert.equal(resolveSystemTabSidebar(true, false, true, null)?.collapsed, true);
});
