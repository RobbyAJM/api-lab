import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSidebarWidth,
  LEFT_RAIL_WIDTH,
  parseStoredSidebarCollapsed,
  resolveRailTabSelection,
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
