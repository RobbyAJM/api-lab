import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sortPresenceUsers,
  filterOtherPresenceUsers,
  mergePresenceJoin,
  mergePresenceLeave,
  getAvatarStackPreview,
  computeCurrentLocation,
  formatUserLocation,
  findConflictingUsers,
  formatConflictWarning,
  resolvePresenceTabTarget,
} from './presence.ts';
import type { PresenceUser, Endpoint } from '@api-lab/api-types';

const u1: PresenceUser = {
  user_id: 'u1',
  name: 'Charlie',
  email: 'c@example.com',
  avatar: 'bottts:c',
};
const u2: PresenceUser = {
  user_id: 'u2',
  name: 'Alice',
  email: 'a@example.com',
  avatar: 'bottts:a',
};
const u3: PresenceUser = {
  user_id: 'u3',
  name: 'Bob',
  email: 'b@example.com',
  avatar: 'bottts:b',
};

test('sortPresenceUsers: sorts current user to top, then alphabetical', () => {
  const sorted = sortPresenceUsers([u1, u2, u3], 'u3');
  assert.equal(sorted[0].user_id, 'u3'); // Bob (current user) first
  assert.equal(sorted[1].user_id, 'u2'); // Alice next
  assert.equal(sorted[2].user_id, 'u1'); // Charlie last
});

test('mergePresenceJoin: adds new user or updates existing without duplicates', () => {
  const step1 = mergePresenceJoin([u1], u2);
  assert.equal(step1.length, 2);

  const u2Updated: PresenceUser = { ...u2, name: 'Alice Updated' };
  const step2 = mergePresenceJoin(step1, u2Updated);
  assert.equal(step2.length, 2);
  assert.equal(step2.find((u) => u.user_id === 'u2')?.name, 'Alice Updated');
});

test('mergePresenceLeave: removes disconnected user', () => {
  const remaining = mergePresenceLeave([u1, u2, u3], 'u2');
  assert.equal(remaining.length, 2);
  assert.ok(!remaining.some((u) => u.user_id === 'u2'));
});

test('getAvatarStackPreview: slices max items and computes overflow', () => {
  const p1 = getAvatarStackPreview([u1, u2], 3);
  assert.equal(p1.visible.length, 2);
  assert.equal(p1.overflowCount, 0);

  const p2 = getAvatarStackPreview([u1, u2, u3, { ...u1, user_id: 'u4' }], 3);
  assert.equal(p2.visible.length, 3);
  assert.equal(p2.overflowCount, 1);
});

test('filterOtherPresenceUsers: returns empty list when only current user is online', () => {
  const others = filterOtherPresenceUsers([u1], 'u1');
  assert.equal(others.length, 0);
});

test('filterOtherPresenceUsers: excludes current user and sorts others alphabetically', () => {
  const others = filterOtherPresenceUsers([u1, u2, u3], 'u3');
  assert.equal(others.length, 2);
  assert.equal(others[0].user_id, 'u2'); // Alice
  assert.equal(others[1].user_id, 'u1'); // Charlie
  assert.ok(!others.some((u) => u.user_id === 'u3'));
});

test('filterOtherPresenceUsers: returns all users deduplicated when currentUserId is omitted', () => {
  const others = filterOtherPresenceUsers([u1, u2, u1]);
  assert.equal(others.length, 2);
});

test('computeCurrentLocation: prioritizes modals over active endpoint and idle', () => {
  const mockHttpEndpoint: Endpoint = {
    id: 'ep-1',
    collection_id: 'col-1',
    name: 'Get Users',
    protocol: 'http',
    config: {
      method: 'GET',
      url: 'https://api.example.com/users',
    },
    version: 1,
    sort_order: 0,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };

  // Focused Settings tab takes precedence over the remembered endpoint
  const locSettings = computeCurrentLocation({
    activeWorkbenchTabKind: 'system',
    activeSystemTabId: 'settings',
    activeEndpoint: mockHttpEndpoint,
  });
  assert.equal(locSettings.location_type, 'settings');

  // Workspaces tab
  const locWs = computeCurrentLocation({
    activeWorkbenchTabKind: 'system',
    activeSystemTabId: 'workspaces',
    activeEndpoint: mockHttpEndpoint,
  });
  assert.equal(locWs.location_type, 'workspace_settings');

  // Members modal
  const locMembers = computeCurrentLocation({
    membersModalOpen: true,
  });
  assert.equal(locMembers.location_type, 'members');

  // Environments tab
  const locEnv = computeCurrentLocation({
    activeWorkbenchTabKind: 'system',
    activeSystemTabId: 'environments',
  });
  assert.equal(locEnv.location_type, 'environments');

  // A system tab that is open but not focused does not win over the endpoint
  const locBg = computeCurrentLocation({
    activeWorkbenchTabKind: 'endpoint',
    activeSystemTabId: 'environments',
    activeEndpoint: mockHttpEndpoint,
  });
  assert.notEqual(locBg.location_type, 'environments');

  // Members modal sits on top of a focused system tab
  const locMembersOverTab = computeCurrentLocation({
    membersModalOpen: true,
    activeWorkbenchTabKind: 'system',
    activeSystemTabId: 'workspaces',
  });
  assert.equal(locMembersOverTab.location_type, 'members');

  // Collection settings modal
  const locCol = computeCurrentLocation({
    collectionSettingsModal: { isOpen: true, collectionId: 'c1' },
  });
  assert.equal(locCol.location_type, 'collection_settings');

  // Folder settings modal
  const locFolder = computeCurrentLocation({
    folderSettingsModal: { isOpen: true, folderId: 'f1' },
  });
  assert.equal(locFolder.location_type, 'folder_settings');

  // Active HTTP endpoint
  const locHttp = computeCurrentLocation({
    activeEndpoint: mockHttpEndpoint,
  });
  assert.equal(locHttp.location_type, 'http');
  assert.equal(locHttp.endpoint_id, 'ep-1');
  assert.equal(locHttp.name, 'Get Users');
  assert.equal(locHttp.method, 'GET');

  // Active gRPC endpoint
  const mockGrpcEndpoint: Endpoint = {
    ...mockHttpEndpoint,
    id: 'ep-2',
    name: 'SayHello',
    protocol: 'grpc',
  };
  const locGrpc = computeCurrentLocation({
    activeEndpoint: mockGrpcEndpoint,
  });
  assert.equal(locGrpc.location_type, 'grpc');
  assert.equal(locGrpc.endpoint_id, 'ep-2');
  assert.equal(locGrpc.method, 'gRPC');

  // Active FIX endpoint
  const mockFixEndpoint: Endpoint = {
    ...mockHttpEndpoint,
    id: 'ep-3',
    name: 'Order Session',
    protocol: 'fix',
  };
  const locFix = computeCurrentLocation({ activeEndpoint: mockFixEndpoint });
  assert.equal(locFix.location_type, 'fix');
  assert.equal(locFix.endpoint_id, 'ep-3');
  assert.equal(locFix.method, 'FIX');
  assert.equal(formatUserLocation(locFix).badge, 'FIX');

  // Idle when nothing open
  const locIdle = computeCurrentLocation({});
  assert.equal(locIdle.location_type, 'idle');
});

test('formatUserLocation: formats HTTP, gRPC, settings, and idle states', () => {
  const fIdle = formatUserLocation(null);
  assert.equal(fIdle.label, 'Idle');
  assert.equal(fIdle.isEditingEndpoint, false);

  const fHttp = formatUserLocation({
    location_type: 'http',
    endpoint_id: 'e1',
    name: 'Create User',
    method: 'POST',
  });
  assert.equal(fHttp.label, 'Create User');
  assert.equal(fHttp.badge, 'POST');
  assert.equal(fHttp.isEditingEndpoint, true);
  assert.ok(fHttp.badgeClass.includes('text-sky-400'));

  const fGrpc = formatUserLocation({
    location_type: 'grpc',
    endpoint_id: 'e2',
    name: 'GetUserStream',
  });
  assert.equal(fGrpc.label, 'GetUserStream');
  assert.equal(fGrpc.badge, 'gRPC');
  assert.equal(fGrpc.isEditingEndpoint, true);

  const fSettings = formatUserLocation({ location_type: 'settings' });
  assert.equal(fSettings.label, 'Settings');
  assert.equal(fSettings.isEditingEndpoint, false);
});

test('findConflictingUsers: detects other users on the same endpoint', () => {
  const usersWithLoc: PresenceUser[] = [
    {
      user_id: 'u1',
      name: 'Alice',
      email: 'alice@example.com',
      avatar: 'a',
      current_location: { location_type: 'http', endpoint_id: 'ep-common' },
    },
    {
      user_id: 'u2',
      name: 'Bob',
      email: 'bob@example.com',
      avatar: 'b',
      current_location: { location_type: 'http', endpoint_id: 'ep-common' },
    },
    {
      user_id: 'u3',
      name: 'Charlie',
      email: 'charlie@example.com',
      avatar: 'c',
      current_location: { location_type: 'http', endpoint_id: 'ep-other' },
    },
  ];

  // Current user is Alice ('u1') opening 'ep-common' -> conflicting should be Bob ('u2')
  const conflicts = findConflictingUsers(usersWithLoc, 'u1', 'ep-common');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].user_id, 'u2');

  // No conflict for Charlie ('u3') on 'ep-other'
  const conflictsCharlie = findConflictingUsers(usersWithLoc, 'u3', 'ep-other');
  assert.equal(conflictsCharlie.length, 0);

  // Missing endpointId returns empty
  assert.equal(findConflictingUsers(usersWithLoc, 'u1', undefined).length, 0);
});

test('formatConflictWarning: produces concise labels and tooltip strings', () => {
  const empty = formatConflictWarning([]);
  assert.equal(empty.shortLabel, '');

  const single = formatConflictWarning([u2]);
  assert.equal(single.shortLabel, 'Alice viewing');
  assert.ok(single.fullMessage.includes('Alice is currently viewing this endpoint'));

  const multi = formatConflictWarning([u2, u3]);
  assert.equal(multi.shortLabel, 'Alice +1 viewing');
  assert.ok(multi.fullMessage.includes('Alice, Bob are currently viewing'));
});

test('formatConflictWarning: workflow subject reads as live editing', () => {
  const single = formatConflictWarning([u2], 'workflow');
  assert.equal(single.shortLabel, 'Alice editing');
  assert.ok(single.fullMessage.includes('Alice is currently editing this workflow'));
  assert.ok(single.fullMessage.includes('sync live'));
  assert.equal(formatConflictWarning([u2, u3], 'workflow').shortLabel, 'Alice +1 editing');
});

test('computeCurrentLocation & formatUserLocation: workflow tab presence', () => {
  const loc = computeCurrentLocation({
    activeWorkbenchTabKind: 'workflow',
    activeWorkflow: {
      id: 'wf-1',
      workspace_id: 'ws-1',
      name: 'Registration KYC',
      description: '',
      definition: { schema_version: 1, nodes: [], edges: [] },
      sort_order: 0,
      version: 1,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
  });
  assert.equal(loc.location_type, 'workflow');
  assert.equal(loc.workflow_id, 'wf-1');
  assert.equal(loc.name, 'Registration KYC');

  const formatted = formatUserLocation(loc);
  assert.equal(formatted.badge, 'WF');
  assert.equal(formatted.iconType, 'workflow');
  assert.equal(formatted.label, 'Registration KYC');
});

test('computeCurrentLocation: untitled HTTP tab omits client-only endpoint_id', () => {
  const untitled: Endpoint = {
    id: 'untitled:abc',
    collection_id: '',
    name: 'Untitled request',
    protocol: 'http',
    config: { method: 'post', url: '' },
    sort_order: 0,
    version: 0,
    created_at: '',
    updated_at: '',
  };
  const loc = computeCurrentLocation({ activeEndpoint: untitled, activeWorkbenchTabKind: 'endpoint' });
  assert.equal(loc.location_type, 'http');
  assert.equal(loc.endpoint_id, undefined);
  assert.equal('endpoint_id' in loc, false);
  assert.equal(loc.name, 'Untitled request');
  assert.equal(loc.method, 'POST');
});

test('resolvePresenceTabTarget maps endpoint locations to endpoint tabs', () => {
  for (const location_type of ['http', 'grpc', 'fix'] as const) {
    assert.deepEqual(
      resolvePresenceTabTarget({ location_type, endpoint_id: 'ep-1', name: 'X' }),
      { kind: 'endpoint', id: 'ep-1' }
    );
  }
});

test('resolvePresenceTabTarget maps workflow locations to workflow tabs', () => {
  assert.deepEqual(
    resolvePresenceTabTarget({ location_type: 'workflow', workflow_id: 'wf-1', name: 'Flow' }),
    { kind: 'workflow', id: 'wf-1' }
  );
});

test('resolvePresenceTabTarget returns null for non-openable locations', () => {
  assert.equal(resolvePresenceTabTarget(null), null);
  assert.equal(resolvePresenceTabTarget(undefined), null);
  assert.equal(resolvePresenceTabTarget({ location_type: 'idle', name: 'Idle' }), null);
  assert.equal(resolvePresenceTabTarget({ location_type: 'settings', name: 'Settings' }), null);
  // Untitled requests carry no endpoint id
  assert.equal(resolvePresenceTabTarget({ location_type: 'http', name: 'Untitled', method: 'GET' }), null);
  assert.equal(resolvePresenceTabTarget({ location_type: 'workflow', name: 'WF' }), null);
});
