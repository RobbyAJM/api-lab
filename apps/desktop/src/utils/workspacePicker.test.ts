import test from 'node:test';
import assert from 'node:assert/strict';
import { filterWorkspaces, sortWorkspaces, getWorkspaceInitials } from './workspacePicker.ts';
import type { WorkspaceSummary } from '@api-lab/api-types';

const ws1: WorkspaceSummary = { id: 'w1', name: 'RND', role: 'admin' };
const ws2: WorkspaceSummary = { id: 'w2', name: 'Personal Workspace', role: 'developer' };
const ws3: WorkspaceSummary = { id: 'w3', name: 'My Workspace', role: 'admin' };

test('filterWorkspaces: filters by case-insensitive name match', () => {
  assert.equal(filterWorkspaces([ws1, ws2, ws3], 'rnd').length, 1);
  assert.equal(filterWorkspaces([ws1, ws2, ws3], 'workspace').length, 2);
  assert.equal(filterWorkspaces([ws1, ws2, ws3], '').length, 3);
});

test('sortWorkspaces: keeps natural location for active workspace and prioritizes favorites then alphabetical', () => {
  const sorted = sortWorkspaces([ws1, ws2, ws3], 'w2', ['w3']);
  assert.equal(sorted[0].id, 'w3'); // favorite (My Workspace)
  assert.equal(sorted[1].id, 'w2'); // non-favorite (Personal Workspace)
  assert.equal(sorted[2].id, 'w1'); // non-favorite (RND)
});

test('getWorkspaceInitials: extracts max 2 uppercase letters from workspace name', () => {
  // Spec example
  assert.equal(getWorkspaceInitials('Dev Team Only'), 'DT');
  // Two words
  assert.equal(getWorkspaceInitials('Personal Workspace'), 'PW');
  // Single word
  assert.equal(getWorkspaceInitials('Engineering'), 'EN');
  // Single letter
  assert.equal(getWorkspaceInitials('X'), 'X');
  // Extra whitespace
  assert.equal(getWorkspaceInitials('  frontend  core  '), 'FC');
  // Empty or missing
  assert.equal(getWorkspaceInitials(''), 'WS');
});

test('getMemberAvatarStack: shows up to max and counts the rest from the true total', async () => {
  const { getMemberAvatarStack } = await import('./workspacePicker.ts');
  assert.deepEqual(getMemberAvatarStack(['a', 'b'], 2), { shown: ['a', 'b'], overflow: 0 });
  assert.deepEqual(getMemberAvatarStack(['a', 'b', 'c', 'd', 'e'], 12, 5), {
    shown: ['a', 'b', 'c', 'd', 'e'],
    overflow: 7,
  });
  assert.deepEqual(getMemberAvatarStack(['a', 'b', 'c'], 3, 2), { shown: ['a', 'b'], overflow: 1 });
  // Stale count lower than previews never goes negative
  assert.deepEqual(getMemberAvatarStack(['a', 'b'], 1), { shown: ['a', 'b'], overflow: 0 });
  assert.deepEqual(getMemberAvatarStack([], 0), { shown: [], overflow: 0 });
});

test('attachWorkspaceOverviews: keeps list order and tolerates missing stats', async () => {
  const { attachWorkspaceOverviews } = await import('./workspacePicker.ts');
  const rows = attachWorkspaceOverviews([ws1, ws2], [{ id: 'w2', member_count: 3 }]);
  assert.deepEqual(rows.map((r) => r.workspace.id), ['w1', 'w2']);
  assert.equal(rows[0].overview, null);
  assert.equal(rows[1].overview?.member_count, 3);
  assert.equal(attachWorkspaceOverviews([ws1], undefined)[0].overview, null);
});
