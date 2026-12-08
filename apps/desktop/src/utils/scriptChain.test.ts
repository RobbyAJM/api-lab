import assert from 'node:assert/strict';
import test from 'node:test';
import type { CollectionFolder, CollectionSettings } from '@api-lab/api-types';
import {
  buildScriptSettings,
  countConfiguredScripts,
  effectiveWorkflowScriptSubTab,
  filterDisabledScripts,
  getFolderAncestry,
  getRequestScript,
  getRequestScriptPriority,
  getScriptPriorities,
  getScriptSetting,
  inheritedScriptListState,
  normalizePriority,
  previewScriptChain,
  resolveScriptChain,
  scriptChainEntryId,
  workflowNodeScriptSubTabs,
  scriptFormFromSettings,
  withRequestScriptPriority,
  withScriptSettings,
} from './scriptChain.ts';
import { mergeFolderSettings } from './folderSettings.ts';

function folder(id: string, parent: string | null, settings?: Record<string, any>, name = id.toUpperCase()): CollectionFolder {
  return {
    id,
    collection_id: 'c',
    parent_folder_id: parent,
    name,
    settings,
    sort_order: 0,
    created_at: '',
    updated_at: '',
  };
}

function col(settings?: CollectionSettings) {
  return { id: 'c', name: 'Payments', settings };
}

const pre = (code: string, priority?: number) => ({ scripts: { pre_request: { code, priority } } });

test('resolveScriptChain: chains collection, every ancestor folder and the request in hierarchy order at equal priority', () => {
  const folders = [folder('root', null, pre('root()')), folder('mid', 'root', pre('mid()')), folder('leaf', 'mid', pre('leaf()'))];
  const chain = resolveScriptChain(col(pre('col()')), folders, 'leaf', { code: 'req()' }, 'pre_request');
  assert.deepEqual(chain.map((e) => e.id), [
    'collection:c:pre_request',
    'folder:root:pre_request',
    'folder:mid:pre_request',
    'folder:leaf:pre_request',
    'request:request:pre_request',
  ]);
  assert.deepEqual(chain.map((e) => e.depth), [0, 1, 2, 3, 4]);
  assert.deepEqual(chain.map((e) => e.code), ['col()', 'root()', 'mid()', 'leaf()', 'req()']);
  assert.equal(chain[0].sourceName, 'Payments');
  assert.equal(chain[1].sourceName, 'ROOT');
  assert.equal(chain[4].sourceType, 'request');
  assert.equal(chain[4].sourceId, 'request');
  assert.equal(chain[4].sourceName, 'Request');
});

test('resolveScriptChain: higher priority runs first regardless of level', () => {
  const folders = [folder('root', null, pre('root()', 5)), folder('leaf', 'root', pre('leaf()', 10))];
  const chain = resolveScriptChain(col(pre('col()', -1)), folders, 'leaf', { code: 'req()', priority: 7 }, 'pre_request');
  assert.deepEqual(chain.map((e) => e.code), ['leaf()', 'req()', 'root()', 'col()']);
  assert.deepEqual(chain.map((e) => e.priority), [10, 7, 5, -1]);
});

test('resolveScriptChain: ties break by depth, collection first and request last', () => {
  const folders = [folder('root', null, pre('root()', 3)), folder('leaf', 'root', pre('leaf()', 1))];
  const chain = resolveScriptChain(col(pre('col()', 1)), folders, 'leaf', { code: 'req()', priority: 3 }, 'pre_request');
  assert.deepEqual(chain.map((e) => e.code), ['root()', 'req()', 'col()', 'leaf()']);
});

test('resolveScriptChain: missing priority defaults to 0 and garbage priorities become 0', () => {
  const folders = [folder('a', null, { scripts: { pre_request: { code: 'a()', priority: 'abc' } } })];
  const chain = resolveScriptChain(col(pre('col()')), folders, 'a', { code: 'req()', priority: Number.NaN }, 'pre_request');
  assert.deepEqual(chain.map((e) => e.priority), [0, 0, 0]);
  assert.deepEqual(chain.map((e) => e.code), ['col()', 'a()', 'req()']);
});

test('resolveScriptChain: negative priorities run after default 0 (encrypt last, decrypt first)', () => {
  // Pre Request: collection encrypts the body last.
  const folders = [folder('root', null, pre('root()')), folder('leaf', 'root', pre('leaf()', -5))];
  const preChain = resolveScriptChain(col(pre('encrypt()', -100)), folders, 'leaf', { code: 'req()' }, 'pre_request');
  assert.deepEqual(preChain.map((e) => e.code), ['root()', 'req()', 'leaf()', 'encrypt()']);
  assert.deepEqual(preChain.map((e) => e.priority), [0, 0, -5, -100]);

  // Before Response: collection decrypts first, ahead of a request script at default 0.
  const settings: CollectionSettings = { scripts: { before_response: { code: 'decrypt()', priority: 100 } } };
  const beforeFolders = [folder('f', null, { scripts: { before_response: { code: 'f()', priority: -1 } } })];
  const beforeChain = resolveScriptChain(col(settings), beforeFolders, 'f', { code: 'req()' }, 'before_response');
  assert.deepEqual(beforeChain.map((e) => e.code), ['decrypt()', 'req()', 'f()']);

  // Equal negative priorities still tie-break collection → folder → request.
  const tie = resolveScriptChain(col(pre('c()', -3)), [folder('a', null, pre('a()', -3))], 'a', { code: 'r()', priority: -3 }, 'pre_request');
  assert.deepEqual(tie.map((e) => e.code), ['c()', 'a()', 'r()']);
});

test('resolveScriptChain: non-integer priorities fall back to 0', () => {
  const folders = [folder('a', null, { scripts: { pre_request: { code: 'a()', priority: 2.7 } } })];
  const chain = resolveScriptChain(col(pre('col()', -1)), folders, 'a', { code: 'req()', priority: 0.5 }, 'pre_request');
  assert.deepEqual(chain.map((e) => [e.code, e.priority]), [['a()', 0], ['req()', 0], ['col()', -1]]);
});

test('resolveScriptChain: deep nesting keeps root → leaf order', () => {
  const folders: CollectionFolder[] = [];
  for (let i = 0; i < 12; i++) folders.push(folder(`f${i}`, i === 0 ? null : `f${i - 1}`, pre(`f${i}()`)));
  // Shuffle so array order does not matter.
  folders.reverse();
  const chain = resolveScriptChain(undefined, folders, 'f11', undefined, 'pre_request');
  assert.equal(chain.length, 12);
  assert.deepEqual(chain.map((e) => e.sourceId), Array.from({ length: 12 }, (_, i) => `f${i}`));
  assert.equal(chain[11].depth, 12);
});

test('resolveScriptChain: a missing parent stops the walk but keeps the collection', () => {
  const folders = [folder('leaf', 'gone', pre('leaf()'))];
  const chain = resolveScriptChain(col(pre('col()')), folders, 'leaf', undefined, 'pre_request');
  assert.deepEqual(chain.map((e) => e.sourceId), ['c', 'leaf']);
});

test('resolveScriptChain: an unknown folder id yields collection + request only', () => {
  const chain = resolveScriptChain(col(pre('col()')), [], 'nope', { code: 'req()' }, 'pre_request');
  assert.deepEqual(chain.map((e) => e.sourceType), ['collection', 'request']);
  assert.equal(chain[1].depth, 1);
});

test('resolveScriptChain: cyclic parents terminate and include each folder once', () => {
  const folders = [folder('a', 'b', pre('a()')), folder('b', 'a', pre('b()'))];
  const chain = resolveScriptChain(undefined, folders, 'a', undefined, 'pre_request');
  assert.deepEqual(chain.map((e) => e.sourceId), ['b', 'a']);
  const self = resolveScriptChain(undefined, [folder('s', 's', pre('s()'))], 's', undefined, 'pre_request');
  assert.deepEqual(self.map((e) => e.sourceId), ['s']);
});

test('resolveScriptChain: empty and whitespace scripts are skipped at every level', () => {
  const folders = [
    folder('root', null, pre('   \n\t ')),
    folder('mid', 'root', { scripts: { pre_request: { code: '' } } }),
    folder('leaf', 'mid', { scripts: { pre_request: null } }),
    folder('x', 'leaf', { scripts: { pre_request: { code: 42 } } }),
  ];
  const chain = resolveScriptChain(col(pre(' ')), folders, 'x', { code: '  ' }, 'pre_request');
  assert.deepEqual(chain, []);
});

test('resolveScriptChain: only the requested phase is returned', () => {
  const settings: CollectionSettings = {
    scripts: {
      pre_request: { code: 'pre()' },
      before_response: { code: 'before()', priority: 2 },
      post_response: { code: 'post()' },
    },
  };
  const before = resolveScriptChain(col(settings), [], null, undefined, 'before_response');
  assert.deepEqual(before.map((e) => [e.id, e.code, e.priority]), [['collection:c:before_response', 'before()', 2]]);
  const post = resolveScriptChain(col(settings), [], null, { code: 'reqPost()' }, 'post_response');
  assert.deepEqual(post.map((e) => e.id), ['collection:c:post_response', 'request:request:post_response']);
});

test('resolveScriptChain: no folder and no collection returns just the request', () => {
  const chain = resolveScriptChain(null, [], null, { code: 'r()', priority: 1 }, 'pre_request');
  assert.deepEqual(chain.map((e) => [e.id, e.depth]), [['request:request:pre_request', 1]]);
});

test('filterDisabledScripts removes disabled ids and keeps order', () => {
  const folders = [folder('root', null, pre('root()')), folder('leaf', 'root', pre('leaf()'))];
  const chain = resolveScriptChain(col(pre('col()')), folders, 'leaf', { code: 'req()' }, 'pre_request');
  const filtered = filterDisabledScripts(chain, ['folder:root:pre_request', 'request:request:pre_request', 'unknown:x:pre_request']);
  assert.deepEqual(filtered.map((e) => e.id), ['collection:c:pre_request', 'folder:leaf:pre_request']);
  assert.equal(filterDisabledScripts(chain), chain);
  assert.equal(filterDisabledScripts(chain, []), chain);
  assert.equal(filterDisabledScripts(chain, null), chain);
  // A disabled id for another phase does not affect this phase.
  assert.equal(filterDisabledScripts(chain, ['collection:c:post_response']).length, 4);
});

test('scriptChainEntryId format', () => {
  assert.equal(scriptChainEntryId('folder', 'f1', 'before_response'), 'folder:f1:before_response');
});

test('getFolderAncestry orders root → leaf and handles empty ids', () => {
  const folders = [folder('leaf', 'root'), folder('root', null)];
  assert.deepEqual(getFolderAncestry(folders, 'leaf').map((f) => f.id), ['root', 'leaf']);
  assert.deepEqual(getFolderAncestry(folders, null), []);
  assert.deepEqual(getFolderAncestry(folders, ''), []);
});

test('normalizePriority and getScriptSetting', () => {
  assert.equal(normalizePriority(3), 3);
  assert.equal(normalizePriority(-100), -100);
  assert.equal(normalizePriority('-100'), -100);
  assert.equal(normalizePriority(' -3 '), -3);
  assert.equal(normalizePriority(-2.5), 0);
  assert.equal(normalizePriority('1.5'), 0);
  assert.equal(normalizePriority(''), 0);
  assert.equal(normalizePriority('-'), 0);
  assert.equal(normalizePriority('abc'), 0);
  assert.equal(normalizePriority(-0), 0);
  assert.ok(Object.is(normalizePriority(-0), 0));
  assert.equal(normalizePriority(null), 0);
  assert.equal(normalizePriority('7'), 7);
  assert.equal(normalizePriority(' '), 0);
  assert.equal(normalizePriority(Infinity), 0);
  assert.equal(normalizePriority(undefined), 0);
  assert.deepEqual(getScriptSetting(pre('x()', 4), 'pre_request'), { code: 'x()', priority: 4 });
  assert.equal(getScriptSetting(pre('x()'), 'post_response'), undefined);
  assert.equal(getScriptSetting(undefined, 'pre_request'), undefined);
});

test('mergeFolderSettings never carries scripts (they run via the chain, not twice)', () => {
  const folders = [folder('root', null, { ...pre('root()'), timeout_ms: 5 }), folder('leaf', 'root', pre('leaf()'))];
  const merged = mergeFolderSettings({ ...pre('col()'), timeout_ms: 1 }, folders, 'leaf');
  assert.equal(merged?.scripts, undefined);
  assert.equal(merged?.timeout_ms, 5);
  const noFolder = mergeFolderSettings({ ...pre('col()'), timeout_ms: 1 }, folders, null);
  assert.equal(noFolder?.scripts, undefined);
  assert.equal(noFolder?.timeout_ms, 1);
});

test('request config helpers: script_priorities read/write and request script lookup', () => {
  const config = {
    pre_request_script: 'pre()',
    before_response_script: '  ',
    post_request_script: 'legacyPost()',
    script_priorities: { pre_request: 4, before_response: 'x', post_response: '2' },
  };
  assert.deepEqual(getScriptPriorities(config), { pre_request: 4, post_response: 2 });
  assert.deepEqual(getScriptPriorities({ script_priorities: { pre_request: -100, before_response: 1.5, post_response: '-7' } }), {
    pre_request: -100,
    post_response: -7,
  });
  assert.deepEqual(withRequestScriptPriority({}, 'pre_request', '2.5'), {});
  assert.equal(getRequestScriptPriority(config, 'before_response'), 0);
  assert.deepEqual(getRequestScript(config, 'pre_request'), { code: 'pre()', priority: 4 });
  assert.equal(getRequestScript(config, 'before_response'), undefined);
  assert.deepEqual(getRequestScript(config, 'post_response'), { code: 'legacyPost()', priority: 2 });
  assert.deepEqual(getRequestScript({ post_response_script: 'p()', post_request_script: 'old()' }, 'post_response'), {
    code: 'p()',
    priority: 0,
  });
  assert.deepEqual(getScriptPriorities(undefined), {});
  assert.deepEqual(getScriptPriorities({ script_priorities: 'nope' }), {});

  const set = withRequestScriptPriority({ url: 'u' }, 'before_response', '9');
  assert.deepEqual(set, { url: 'u', script_priorities: { before_response: 9 } });
  const cleared = withRequestScriptPriority(set, 'before_response', 0);
  assert.deepEqual(cleared, { url: 'u' });
  const kept = withRequestScriptPriority({ script_priorities: { pre_request: 1 } }, 'post_response', -3);
  assert.deepEqual(kept.script_priorities, { pre_request: 1, post_response: -3 });
});

test('settings form helpers round-trip and preserve other keys', () => {
  const existing = {
    auth: { auth_type: 'bearer', token: 't' },
    swagger_base_url: 'http://x',
    scripts: { pre_request: { code: 'old()', priority: 2 }, post_response: { code: 'p()' } },
  };
  const form = scriptFormFromSettings(existing);
  assert.deepEqual(form.pre_request, { code: 'old()', priority: '2' });
  assert.deepEqual(form.before_response, { code: '', priority: '0' });
  assert.deepEqual(form.post_response, { code: 'p()', priority: '0' });
  assert.equal(countConfiguredScripts(form), 2);

  form.before_response = { code: 'b()', priority: '-1' };
  form.post_response = { code: '   ', priority: '5' };
  const next = withScriptSettings(existing, form);
  assert.deepEqual(next.auth, existing.auth);
  assert.equal(next.swagger_base_url, 'http://x');
  assert.deepEqual(next.scripts, {
    pre_request: { code: 'old()', priority: 2 },
    before_response: { code: 'b()', priority: -1 },
  });

  const empty = scriptFormFromSettings(undefined);
  assert.equal(buildScriptSettings(empty), undefined);
  assert.equal('scripts' in withScriptSettings(existing, empty), false);
  assert.deepEqual(withScriptSettings(null, empty), {});
});

test('previewScriptChain applies the unsaved draft at folder and collection level', () => {
  const folders = [folder('root', null, pre('root()', 1)), folder('leaf', 'root', pre('savedLeaf()'))];
  const draft = scriptFormFromSettings(undefined);
  draft.pre_request = { code: 'draftLeaf()', priority: '2' };
  const chain = previewScriptChain(col(pre('col()')), folders, { type: 'folder', folderId: 'leaf' }, draft, 'pre_request');
  assert.deepEqual(chain.map((e) => [e.sourceId, e.code]), [
    ['leaf', 'draftLeaf()'],
    ['root', 'root()'],
    ['c', 'col()'],
  ]);

  const colDraft = scriptFormFromSettings(undefined);
  colDraft.pre_request = { code: 'newCol()', priority: '0' };
  const colChain = previewScriptChain(col(pre('col()')), folders, { type: 'collection' }, colDraft, 'pre_request');
  assert.deepEqual(colChain.map((e) => e.code), ['newCol()']);
  assert.deepEqual(previewScriptChain(undefined, [], { type: 'collection' }, scriptFormFromSettings(undefined), 'pre_request'), []);
});

test('workflow gRPC stream nodes only offer the Pre Request script tab', () => {
  assert.deepEqual(workflowNodeScriptSubTabs('grpc_stream'), ['pre']);
  assert.deepEqual(workflowNodeScriptSubTabs('http_request'), ['pre', 'before-response', 'post']);
  assert.equal(effectiveWorkflowScriptSubTab('grpc_stream', 'post'), 'pre');
  assert.equal(effectiveWorkflowScriptSubTab('grpc_stream', 'before-response'), 'pre');
  assert.equal(effectiveWorkflowScriptSubTab('grpc_unary', 'post'), 'post');
});

test('inheritedScriptListState: empty state only after both queries succeed or with no collection', () => {
  assert.equal(inheritedScriptListState(false, { pending: true, error: true }), 'ready');
  assert.equal(inheritedScriptListState(true, { pending: true, error: false }), 'loading');
  assert.equal(inheritedScriptListState(true, { pending: false, error: true }), 'error');
  assert.equal(inheritedScriptListState(true, { pending: false, error: false }), 'ready');
});
