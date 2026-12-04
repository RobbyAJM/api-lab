import test from 'node:test';
import assert from 'node:assert/strict';
import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import {
  sidebarItemKey,
  parseSidebarItemKey,
  INITIAL_TREE_EXPANSION,
  isNodeExpanded,
  setNodesExpanded,
  toggleNodeExpanded,
  collapseAllNodes,
  resolveFolderIdPath,
  planSidebarReveal,
  validateItemRename,
  MAX_ITEM_NAME_LENGTH,
  isRenameShortcut,
  isTextEntryTarget,
  buildDuplicateName,
  compareEndpointOrder,
  planDuplicatePlacement,
  buildDuplicateEndpointPayload,
  resolveFolderSettingsVariant,
  resolveBreadcrumbMenuItems,
  getSelectedRowClasses,
} from './sidebarTree.ts';

function folder(id: string, name: string, parent: string | null = null, extra: Partial<CollectionFolder> = {}): CollectionFolder {
  return {
    id,
    collection_id: 'c1',
    parent_folder_id: parent,
    name,
    sort_order: 0,
    created_at: '',
    updated_at: '',
    ...extra,
  };
}

function ep(id: string, name: string, sort_order = 0, folder_id: string | null = null): Endpoint {
  return {
    id,
    collection_id: 'c1',
    folder_id,
    name,
    protocol: 'http',
    config: { method: 'POST', url: 'https://x/login', headers: { a: '1' } },
    sort_order,
    version: 1,
    created_at: '',
    updated_at: '',
  } as Endpoint;
}

// NuTrade HTTP → NuTrade → AuthAPI (+ a sibling branch and a deeper child)
const FOLDERS: CollectionFolder[] = [
  folder('f-nutrade', 'NuTrade'),
  folder('f-auth', 'AuthAPI', 'f-nutrade'),
  folder('f-auth-v2', 'V2', 'f-auth'),
  folder('f-other', 'Other'),
];

/* ------------------------------- keys -------------------------------- */

test('sidebarItemKey / parseSidebarItemKey round-trip', () => {
  const key = sidebarItemKey('folder', 'abc-1');
  assert.equal(key, 'folder:abc-1');
  assert.deepEqual(parseSidebarItemKey(key), { kind: 'folder', id: 'abc-1' });
  assert.deepEqual(parseSidebarItemKey('endpoint:x:y'), { kind: 'endpoint', id: 'x:y' });
});

test('parseSidebarItemKey rejects malformed keys', () => {
  assert.equal(parseSidebarItemKey(null), null);
  assert.equal(parseSidebarItemKey(''), null);
  assert.equal(parseSidebarItemKey('folder:'), null);
  assert.equal(parseSidebarItemKey(':id'), null);
  assert.equal(parseSidebarItemKey('bogus:id'), null);
  assert.equal(parseSidebarItemKey('noseparator'), null);
});

/* ---------------------------- expansion ------------------------------ */

test('expansion: everything is expanded by default', () => {
  assert.equal(isNodeExpanded(INITIAL_TREE_EXPANSION, 'folder:any'), true);
});

test('expansion: toggle flips a single node', () => {
  const s1 = toggleNodeExpanded(INITIAL_TREE_EXPANSION, 'folder:a');
  assert.equal(isNodeExpanded(s1, 'folder:a'), false);
  assert.equal(isNodeExpanded(s1, 'folder:b'), true);
  const s2 = toggleNodeExpanded(s1, 'folder:a');
  assert.equal(isNodeExpanded(s2, 'folder:a'), true);
});

test('expansion: collapse all collapses every node, including never-seen ones', () => {
  const s = collapseAllNodes();
  assert.equal(isNodeExpanded(s, 'collection:c1'), false);
  assert.equal(isNodeExpanded(s, 'folder:brand-new'), false);
});

test('expansion: reopening after Collapse All keeps children collapsed (no expand-then-collapse)', () => {
  // Regression for the stutter: state is external, so a remounted child reads its
  // final state immediately instead of mounting expanded and collapsing in an effect.
  let s = collapseAllNodes();
  s = toggleNodeExpanded(s, 'collection:c1');
  assert.equal(isNodeExpanded(s, 'collection:c1'), true);
  assert.equal(isNodeExpanded(s, 'folder:f-nutrade'), false);
  assert.equal(isNodeExpanded(s, 'folder:f-auth'), false);
});

test('expansion: collapse all clears earlier overrides', () => {
  let s = setNodesExpanded(INITIAL_TREE_EXPANSION, ['folder:a'], true);
  s = collapseAllNodes();
  assert.equal(isNodeExpanded(s, 'folder:a'), false);
  assert.deepEqual(s.overrides, {});
});

test('expansion: setNodesExpanded returns the same object when nothing changes', () => {
  const s1 = setNodesExpanded(INITIAL_TREE_EXPANSION, ['folder:a'], true);
  const s2 = setNodesExpanded(s1, ['folder:a'], true);
  assert.equal(s1, s2);
  const s3 = setNodesExpanded(s2, [], false);
  assert.equal(s3, s2);
});

test('expansion: setNodesExpanded does not mutate the previous state', () => {
  const before = collapseAllNodes();
  const after = setNodesExpanded(before, ['folder:a', 'folder:b'], true);
  assert.deepEqual(before.overrides, {});
  assert.equal(isNodeExpanded(after, 'folder:a'), true);
  assert.equal(isNodeExpanded(after, 'folder:b'), true);
});

/* ------------------------------ reveal ------------------------------- */

test('resolveFolderIdPath: root → target inclusive', () => {
  assert.deepEqual(resolveFolderIdPath(FOLDERS, 'f-auth'), ['f-nutrade', 'f-auth']);
  assert.deepEqual(resolveFolderIdPath(FOLDERS, 'f-auth-v2'), ['f-nutrade', 'f-auth', 'f-auth-v2']);
  assert.deepEqual(resolveFolderIdPath(FOLDERS, 'f-other'), ['f-other']);
});

test('resolveFolderIdPath: empty for unknown/missing input', () => {
  assert.deepEqual(resolveFolderIdPath(FOLDERS, 'nope'), []);
  assert.deepEqual(resolveFolderIdPath(FOLDERS, null), []);
  assert.deepEqual(resolveFolderIdPath([], 'f-auth'), []);
  assert.deepEqual(resolveFolderIdPath(undefined, 'f-auth'), []);
});

test('resolveFolderIdPath: survives parent cycles and dangling parents', () => {
  const cyclic = [folder('a', 'A', 'b'), folder('b', 'B', 'a')];
  assert.deepEqual(resolveFolderIdPath(cyclic, 'a'), ['b', 'a']);
  const dangling = [folder('x', 'X', 'missing')];
  assert.deepEqual(resolveFolderIdPath(dangling, 'x'), ['x']);
});

test('planSidebarReveal: clicking AuthAPI expands collection, NuTrade and AuthAPI, selects AuthAPI', () => {
  const plan = planSidebarReveal('c1', FOLDERS, 'f-auth');
  assert.deepEqual(plan.expandKeys, ['collection:c1', 'folder:f-nutrade', 'folder:f-auth']);
  assert.equal(plan.selectKey, 'folder:f-auth');
});

test('planSidebarReveal: applying the plan after Collapse All makes AuthAPI children visible', () => {
  const plan = planSidebarReveal('c1', FOLDERS, 'f-auth');
  const s = setNodesExpanded(collapseAllNodes(), plan.expandKeys, true);
  for (const key of plan.expandKeys) assert.equal(isNodeExpanded(s, key), true);
  // Unrelated branches stay as they were.
  assert.equal(isNodeExpanded(s, 'folder:f-other'), false);
  assert.equal(isNodeExpanded(s, 'folder:f-auth-v2'), false);
});

test('planSidebarReveal: intermediate segment (NuTrade) only expands down to it', () => {
  const plan = planSidebarReveal('c1', FOLDERS, 'f-nutrade');
  assert.deepEqual(plan.expandKeys, ['collection:c1', 'folder:f-nutrade']);
  assert.equal(plan.selectKey, 'folder:f-nutrade');
});

test('planSidebarReveal: collection segment selects the collection', () => {
  const plan = planSidebarReveal('c1', FOLDERS, null);
  assert.deepEqual(plan.expandKeys, ['collection:c1']);
  assert.equal(plan.selectKey, 'collection:c1');
});

test('planSidebarReveal: unknown folder falls back to the collection', () => {
  const plan = planSidebarReveal('c1', FOLDERS, 'ghost');
  assert.deepEqual(plan.expandKeys, ['collection:c1']);
  assert.equal(plan.selectKey, 'collection:c1');
});

/* ------------------------------ rename ------------------------------- */

test('validateItemRename: trims and reports change', () => {
  assert.deepEqual(validateItemRename('  Login v2 ', 'Login'), { ok: true, name: 'Login v2', changed: true });
});

test('validateItemRename: same name (after trim) is a no-op', () => {
  assert.deepEqual(validateItemRename(' Login ', 'Login'), { ok: true, name: 'Login', changed: false });
});

test('validateItemRename: rejects empty and whitespace-only names', () => {
  assert.equal(validateItemRename('', 'Login').ok, false);
  assert.equal(validateItemRename('   ', 'Login').ok, false);
  const r = validateItemRename('\t\n', 'Login');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /empty/i);
});

test('validateItemRename: rejects overly long names', () => {
  const r = validateItemRename('x'.repeat(MAX_ITEM_NAME_LENGTH + 1), 'Login');
  assert.equal(r.ok, false);
  assert.equal(validateItemRename('x'.repeat(MAX_ITEM_NAME_LENGTH), 'Login').ok, true);
});

test('isRenameShortcut: bare F2 only', () => {
  assert.equal(isRenameShortcut({ key: 'F2' }), true);
  assert.equal(isRenameShortcut({ key: 'F2', ctrlKey: true }), false);
  assert.equal(isRenameShortcut({ key: 'F2', shiftKey: true }), false);
  assert.equal(isRenameShortcut({ key: 'F2', altKey: true }), false);
  assert.equal(isRenameShortcut({ key: 'F2', metaKey: true }), false);
  assert.equal(isRenameShortcut({ key: 'F3' }), false);
});

test('isTextEntryTarget: inputs and editors swallow F2', () => {
  assert.equal(isTextEntryTarget({ tagName: 'INPUT' }), true);
  assert.equal(isTextEntryTarget({ tagName: 'textarea' }), true);
  assert.equal(isTextEntryTarget({ tagName: 'SELECT' }), true);
  assert.equal(isTextEntryTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTextEntryTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isTextEntryTarget({ tagName: 'BODY' }), false);
  assert.equal(isTextEntryTarget(null), false);
});

/* ----------------------------- duplicate ----------------------------- */

test('buildDuplicateName: first copy', () => {
  assert.equal(buildDuplicateName('Login', ['Login', 'Logout']), 'Login (copy)');
});

test('buildDuplicateName: increments when copies exist', () => {
  assert.equal(buildDuplicateName('Login', ['Login', 'Login (copy)']), 'Login (copy 2)');
  assert.equal(
    buildDuplicateName('Login', ['Login', 'Login (copy)', 'Login (copy 2)']),
    'Login (copy 3)'
  );
});

test('buildDuplicateName: duplicating a copy reuses the base name', () => {
  assert.equal(buildDuplicateName('Login (copy)', ['Login', 'Login (copy)']), 'Login (copy 2)');
  assert.equal(buildDuplicateName('Login (copy 2)', ['Login (copy 2)']), 'Login (copy)');
});

test('buildDuplicateName: blank names get a fallback', () => {
  assert.equal(buildDuplicateName('   ', []), 'Untitled (copy)');
});

test('compareEndpointOrder: sort_order then name', () => {
  const list = [ep('b', 'B', 1), ep('a', 'A', 1), ep('z', 'Z', 0)].sort(compareEndpointOrder);
  assert.deepEqual(list.map((e) => e.id), ['z', 'a', 'b']);
});

function orderWithCopy(siblings: Endpoint[], originalId: string, copyName: string) {
  const plan = planDuplicatePlacement(siblings, originalId, copyName);
  const updated = siblings.map((s) => {
    const u = plan.siblingUpdates.find((x) => x.id === s.id);
    return u ? { ...s, sort_order: u.sort_order } : s;
  });
  const copy = ep('copy', copyName, plan.sortOrder);
  return { plan, ids: [...updated, copy].sort(compareEndpointOrder).map((e) => e.id) };
}

test('planDuplicatePlacement: default sort_order 0, name ordering already places copy after original', () => {
  const siblings = [ep('login', 'Login'), ep('logout', 'Logout'), ep('me', 'Me')];
  const { plan, ids } = orderWithCopy(siblings, 'login', 'Login (copy)');
  assert.deepEqual(plan.siblingUpdates, []);
  assert.equal(plan.sortOrder, 0);
  assert.deepEqual(ids, ['login', 'copy', 'logout', 'me']);
});

test('planDuplicatePlacement: keeps non-zero sort_order buckets without touching siblings', () => {
  const siblings = [ep('a', 'Alpha', 2), ep('login', 'Login', 4), ep('next', 'Next', 4), ep('z', 'Zed', 9)];
  const { plan, ids } = orderWithCopy(siblings, 'login', 'Login (copy)');
  assert.deepEqual(plan, { sortOrder: 4, siblingUpdates: [] });
  assert.deepEqual(ids, ['a', 'login', 'copy', 'next', 'z']);
});

test('planDuplicatePlacement: renumbers siblings when no free slot exists', () => {
  const siblings = [ep('login', 'Login', 0), ep('login-a', 'Login (a)', 0), ep('next', 'Next', 1)];
  const { plan, ids } = orderWithCopy(siblings, 'login', 'Login (copy)');
  assert.deepEqual(ids, ['login', 'copy', 'login-a', 'next']);
  assert.equal(plan.sortOrder, 1);
  assert.deepEqual(plan.siblingUpdates, [
    { id: 'login-a', sort_order: 2 },
    { id: 'next', sort_order: 3 },
  ]);
});

test('planDuplicatePlacement: always lands directly after the original', () => {
  const cases: Endpoint[][] = [
    [ep('o', 'Alpha', 3), ep('b', 'Beta', 4), ep('c', 'Gamma', 4)],
    [ep('a', 'A', 0), ep('o', 'B', 0), ep('c', 'B (b)', 0), ep('d', 'C', 1)],
    [ep('o', 'Last', 9)],
    [ep('x', 'X', 2), ep('o', 'O', 2), ep('y', 'O (copz)', 3), ep('z', 'Z', 3)],
  ];
  for (const siblings of cases) {
    const original = siblings.find((s) => s.id === 'o')!;
    const name = buildDuplicateName(original.name, siblings.map((s) => s.name));
    const { ids } = orderWithCopy(siblings, 'o', name);
    assert.equal(ids[ids.indexOf('o') + 1], 'copy', JSON.stringify(ids));
  }
});

test('planDuplicatePlacement: unknown original appends at the end', () => {
  const plan = planDuplicatePlacement([ep('a', 'A', 2), ep('b', 'B', 7)], 'ghost', 'X');
  assert.deepEqual(plan, { sortOrder: 8, siblingUpdates: [] });
});

test('buildDuplicateEndpointPayload: same parent/protocol, deep-copied config', () => {
  const original = ep('login', 'Login', 0, 'f-auth');
  const payload = buildDuplicateEndpointPayload(original, 'Login (copy)');
  assert.equal(payload.name, 'Login (copy)');
  assert.equal(payload.protocol, 'http');
  assert.equal(payload.folder_id, 'f-auth');
  assert.deepEqual(payload.config, original.config);
  payload.config.headers.a = 'changed';
  assert.equal(original.config.headers.a, '1');
});

test('buildDuplicateEndpointPayload: root endpoints and grpc/fix protocols', () => {
  const grpc = { ...ep('g', 'Call'), protocol: 'grpc', folder_id: undefined } as unknown as Endpoint;
  assert.equal(buildDuplicateEndpointPayload(grpc, 'Call (copy)').folder_id, null);
  assert.equal(buildDuplicateEndpointPayload(grpc, 'Call (copy)').protocol, 'grpc');
  const fix = { ...ep('f', 'Logon'), protocol: 'fix', config: undefined } as unknown as Endpoint;
  assert.deepEqual(buildDuplicateEndpointPayload(fix, 'Logon (copy)').config, {});
});

/* -------------------------- breadcrumb menu -------------------------- */

const SWAGGER_ROOT = folder('f-sw', 'Petstore', null, { swagger_url: 'https://x/swagger.json' });
const SWAGGER_ROOT_2 = folder('f-sw2', 'Billing', null, { swagger_url: 'https://y/swagger.json' });
const REFLECT_ROOT = folder('f-rf', 'Orders', null, { grpc_url: 'localhost:50051' });
const SW_CHILD = folder('f-sw2-child', 'Invoices', 'f-sw2');

test('resolveFolderSettingsVariant: matches the sidebar folder menu', () => {
  assert.equal(resolveFolderSettingsVariant(REFLECT_ROOT), 'reflection');
  assert.equal(resolveFolderSettingsVariant(SWAGGER_ROOT), 'swagger');
  assert.equal(resolveFolderSettingsVariant(folder('p', 'Plain')), 'folder');
  assert.equal(
    resolveFolderSettingsVariant(folder('p', 'Plain'), { swagger_sources: { p: { swagger_url: 'u' } } }),
    'swagger'
  );
  assert.equal(
    resolveFolderSettingsVariant(folder('p', 'Plain'), { grpc_sources: { p: { server_address: 'h:1' } } }),
    'reflection'
  );
});

test('breadcrumb menu: plain collection shows only Settings', () => {
  const items = resolveBreadcrumbMenuItems({ kind: 'collection', collectionId: 'c1' }, FOLDERS);
  assert.deepEqual(items.map((i) => i.label), ['Settings']);
  assert.deepEqual(items[0].action, { type: 'collection-settings' });
});

test('breadcrumb menu: swagger collection shows Sync Swagger then Settings', () => {
  const items = resolveBreadcrumbMenuItems({ kind: 'collection', collectionId: 'c1' }, [SWAGGER_ROOT]);
  assert.deepEqual(items.map((i) => i.label), ['Sync Swagger', 'Settings']);
  assert.deepEqual(items[0].action, { type: 'sync-swagger', folderId: 'f-sw' });
});

test('breadcrumb menu: reflection collection shows Sync Reflection then Settings', () => {
  const items = resolveBreadcrumbMenuItems({ kind: 'collection', collectionId: 'c1' }, [REFLECT_ROOT]);
  assert.deepEqual(items.map((i) => i.label), ['Sync Reflection', 'Settings']);
  assert.deepEqual(items[0].action, { type: 'sync-reflection', folderId: 'f-rf' });
});

test('breadcrumb menu: mixed collection lists both sync actions', () => {
  const items = resolveBreadcrumbMenuItems(
    { kind: 'collection', collectionId: 'c1' },
    [SWAGGER_ROOT, REFLECT_ROOT]
  );
  assert.deepEqual(items.map((i) => i.id), ['sync-swagger', 'sync-reflection', 'settings']);
});

test('breadcrumb menu: sync targets the root folder on the endpoint path', () => {
  const items = resolveBreadcrumbMenuItems(
    { kind: 'collection', collectionId: 'c1' },
    [SWAGGER_ROOT, SWAGGER_ROOT_2, SW_CHILD],
    { endpointFolderId: 'f-sw2-child' }
  );
  assert.deepEqual(items[0].action, { type: 'sync-swagger', folderId: 'f-sw2' });
});

test('breadcrumb menu: sync source from collection-level swagger_sources counts', () => {
  const items = resolveBreadcrumbMenuItems(
    { kind: 'collection', collectionId: 'c1' },
    [folder('p', 'Plain')],
    { collectionSettings: { swagger_sources: { p: { base_url: 'https://api' } } } }
  );
  assert.deepEqual(items.map((i) => i.id), ['sync-swagger', 'settings']);
});

test('breadcrumb menu: nested non-root swagger folders do not enable sync', () => {
  const nested = folder('n', 'Nested', 'f-nutrade', { swagger_url: 'https://z' });
  const items = resolveBreadcrumbMenuItems({ kind: 'collection', collectionId: 'c1' }, [...FOLDERS, nested]);
  assert.deepEqual(items.map((i) => i.id), ['settings']);
});

test('breadcrumb menu: folder segment shows Settings for the right dialog', () => {
  const plain = resolveBreadcrumbMenuItems(
    { kind: 'folder', collectionId: 'c1', folderId: 'f-auth' },
    FOLDERS
  );
  assert.deepEqual(plain.map((i) => i.label), ['Settings']);
  assert.deepEqual(plain[0].action, { type: 'folder-settings', variant: 'folder', folderId: 'f-auth' });

  const sw = resolveBreadcrumbMenuItems(
    { kind: 'folder', collectionId: 'c1', folderId: 'f-sw' },
    [SWAGGER_ROOT]
  );
  assert.deepEqual(sw[0].action, { type: 'folder-settings', variant: 'swagger', folderId: 'f-sw' });

  const rf = resolveBreadcrumbMenuItems(
    { kind: 'folder', collectionId: 'c1', folderId: 'f-rf' },
    [REFLECT_ROOT]
  );
  assert.deepEqual(rf[0].action, { type: 'folder-settings', variant: 'reflection', folderId: 'f-rf' });
});

test('breadcrumb menu: unknown folder yields no menu', () => {
  assert.deepEqual(
    resolveBreadcrumbMenuItems({ kind: 'folder', collectionId: 'c1', folderId: 'ghost' }, FOLDERS),
    []
  );
  assert.deepEqual(
    resolveBreadcrumbMenuItems({ kind: 'folder', collectionId: 'c1', folderId: 'f-auth' }, null),
    []
  );
});

/* ------------------------------ styles ------------------------------- */

test('getSelectedRowClasses: flat tint only, no side-tab borders', () => {
  assert.equal(getSelectedRowClasses(false), '');
  const cls = getSelectedRowClasses(true);
  assert.ok(cls.includes('bg-'));
  assert.ok(!/border-l/.test(cls));
});
