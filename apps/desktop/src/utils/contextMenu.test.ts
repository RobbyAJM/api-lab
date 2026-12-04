import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closeAllContextMenus,
  CONTEXT_MENU_CLOSE_EVENT,
  CONTEXT_MENU_SCOPE_ATTRIBUTE,
  REFRESH_CONTEXT_MENU_ITEM_ID,
  contextMenuSeparator,
  createContextMenuRegistry,
  createRefreshContextMenuEntry,
  getContextMenuScopes,
  getDefaultContextMenuEntries,
  getNextContextMenuIndex,
  isContextMenuSeparator,
  isEditableContextMenuTarget,
  normalizeContextMenuEntries,
  resolveContextMenuEntries,
  resolveContextMenuPoint,
  resolveNativeContextMenuDecision,
  type ContextMenuEntry,
  type ContextMenuProvider,
  type ContextMenuTargetLike,
} from './contextMenu.ts';

function el(
  attrs: Record<string, string> = {},
  parent: ContextMenuTargetLike | null = null,
  extra: Partial<ContextMenuTargetLike> = {}
): ContextMenuTargetLike {
  return {
    tagName: 'DIV',
    getAttribute: (name) => attrs[name] ?? null,
    parentElement: parent,
    ...extra,
  };
}

const item = (id: string, extra: Partial<ContextMenuEntry> = {}): ContextMenuEntry =>
  ({ id, label: id, onSelect: () => {}, ...extra }) as ContextMenuEntry;

const ids = (entries: ContextMenuEntry[]) => entries.map((e) => e.id);

test('closeAllContextMenus: dispatches CONTEXT_MENU_CLOSE_EVENT', () => {
  let eventDispatched = false;
  (globalThis as any).window = {
    dispatchEvent: (evt: CustomEvent) => {
      if (evt.type === CONTEXT_MENU_CLOSE_EVENT) eventDispatched = true;
    },
  };
  closeAllContextMenus();
  assert.equal(eventDispatched, true);
  delete (globalThis as any).window;
});

test('closeAllContextMenus: no-op without window', () => {
  assert.doesNotThrow(() => closeAllContextMenus());
});

test('default menu: only Refresh, which reloads the window', () => {
  let reloaded = 0;
  const entries = getDefaultContextMenuEntries(() => reloaded++);
  assert.equal(entries.length, 1);
  const [refresh] = entries;
  assert.ok(!isContextMenuSeparator(refresh));
  assert.equal(refresh.id, REFRESH_CONTEXT_MENU_ITEM_ID);
  assert.equal(refresh.label, 'Refresh');
  refresh.onSelect();
  assert.equal(reloaded, 1);
});

test('createRefreshContextMenuEntry: default reload calls window.location.reload', () => {
  let reloaded = false;
  (globalThis as any).window = { location: { reload: () => (reloaded = true) } };
  createRefreshContextMenuEntry().onSelect();
  assert.equal(reloaded, true);
  delete (globalThis as any).window;
});

test('normalizeContextMenuEntries: strips leading, trailing and duplicate separators', () => {
  const entries = [
    contextMenuSeparator('s0'),
    item('a'),
    contextMenuSeparator('s1'),
    contextMenuSeparator('s2'),
    item('b'),
    contextMenuSeparator('s3'),
  ];
  assert.deepEqual(ids(normalizeContextMenuEntries(entries)), ['a', 's1', 'b']);
  assert.deepEqual(normalizeContextMenuEntries([contextMenuSeparator('x')]), []);
  assert.deepEqual(normalizeContextMenuEntries([]), []);
});

test('getContextMenuScopes: collects scopes innermost-first, dedupes, splits whitespace', () => {
  const root = el({ [CONTEXT_MENU_SCOPE_ATTRIBUTE]: 'app' });
  const sidebar = el({ [CONTEXT_MENU_SCOPE_ATTRIBUTE]: 'sidebar  tree' }, root);
  const plain = el({}, sidebar);
  const row = el({ [CONTEXT_MENU_SCOPE_ATTRIBUTE]: 'tree-row tree' }, plain);
  assert.deepEqual(getContextMenuScopes(row), ['tree-row', 'tree', 'sidebar', 'app']);
  assert.deepEqual(getContextMenuScopes(el()), []);
  assert.deepEqual(getContextMenuScopes(null), []);
  assert.deepEqual(getContextMenuScopes({ tagName: 'SVG' }), []);
});

test('isEditableContextMenuTarget: text fields, textareas and contenteditable', () => {
  assert.equal(isEditableContextMenuTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableContextMenuTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableContextMenuTarget({ tagName: 'input', type: 'search' }), true);
  assert.equal(isEditableContextMenuTarget({ tagName: 'INPUT', type: 'password' }), true);
  assert.equal(isEditableContextMenuTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isEditableContextMenuTarget({ tagName: 'INPUT', type: 'Button' }), false);
  assert.equal(isEditableContextMenuTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableContextMenuTarget({ tagName: 'DIV' }), false);
  assert.equal(isEditableContextMenuTarget(null), false);
});

test('resolveNativeContextMenuDecision: feature menus, dev bypass, app menu', () => {
  assert.equal(resolveNativeContextMenuDecision({ defaultPrevented: true }), 'feature');
  assert.equal(resolveNativeContextMenuDecision({ defaultPrevented: true, shiftKey: true }, { isDev: true }), 'feature');
  assert.equal(resolveNativeContextMenuDecision({ defaultPrevented: false }), 'app');
  // Shift+right-click keeps the webview menu only in dev builds
  assert.equal(resolveNativeContextMenuDecision({ defaultPrevented: false, shiftKey: true }, { isDev: true }), 'native');
  assert.equal(resolveNativeContextMenuDecision({ defaultPrevented: false, shiftKey: true }, { isDev: false }), 'app');
  assert.equal(resolveNativeContextMenuDecision({ defaultPrevented: false, shiftKey: true }), 'app');
});

test('resolveContextMenuPoint: pointer position, keyboard fallback to target rect', () => {
  assert.deepEqual(resolveContextMenuPoint({ clientX: 40, clientY: 50 }, { left: 1, top: 2, height: 3 }), { x: 40, y: 50 });
  assert.deepEqual(resolveContextMenuPoint({ clientX: 0, clientY: 0 }, { left: 10, top: 20, height: 8 }), { x: 10, y: 28 });
  assert.deepEqual(resolveContextMenuPoint({ clientX: 0, clientY: 0 }, null), { x: 0, y: 0 });
  assert.deepEqual(resolveContextMenuPoint({ clientX: 0, clientY: 12 }, { left: 10, top: 20, height: 8 }), { x: 0, y: 12 });
});

test('resolveContextMenuEntries: no scopes -> defaults', () => {
  const defaults = getDefaultContextMenuEntries(() => {});
  const result = resolveContextMenuEntries(new Map(), { target: null, scopes: [], isEditable: false, defaults });
  assert.deepEqual(ids(result), [REFRESH_CONTEXT_MENU_ITEM_ID]);
});

test('resolveContextMenuEntries: innermost scope wins, falls back outward on null/empty', () => {
  const defaults = getDefaultContextMenuEntries(() => {});
  const providers = new Map<string, ContextMenuProvider[]>([
    ['outer', [() => [item('outer-item')]]],
    ['empty', [() => []]],
    ['nullish', [() => null]],
    ['only-separators', [() => [contextMenuSeparator('s')]]],
    ['inner', [() => [item('inner-item')]]],
  ]);
  const ctx = (scopes: string[]) => ({ target: null, scopes, isEditable: false, defaults });
  assert.deepEqual(ids(resolveContextMenuEntries(providers, ctx(['inner', 'outer']))), ['inner-item']);
  assert.deepEqual(ids(resolveContextMenuEntries(providers, ctx(['empty', 'outer']))), ['outer-item']);
  assert.deepEqual(ids(resolveContextMenuEntries(providers, ctx(['nullish', 'only-separators', 'outer']))), ['outer-item']);
  assert.deepEqual(ids(resolveContextMenuEntries(providers, ctx(['unknown', 'empty']))), [REFRESH_CONTEXT_MENU_ITEM_ID]);
});

test('resolveContextMenuEntries: providers can append defaults and see editable flag', () => {
  const defaults = getDefaultContextMenuEntries(() => {});
  let sawEditable: boolean | null = null;
  const providers = new Map<string, ContextMenuProvider[]>([
    [
      'crumbs',
      [
        ({ defaults: d, isEditable }) => {
          sawEditable = isEditable;
          return [item('copy-path'), contextMenuSeparator('sep'), ...d];
        },
      ],
    ],
  ]);
  const result = resolveContextMenuEntries(providers, { target: null, scopes: ['crumbs'], isEditable: true, defaults });
  assert.deepEqual(ids(result), ['copy-path', 'sep', REFRESH_CONTEXT_MENU_ITEM_ID]);
  assert.equal(sawEditable, true);
});

test('createContextMenuRegistry: register / resolve / unregister lifecycle', () => {
  const registry = createContextMenuRegistry();
  const defaults = getDefaultContextMenuEntries(() => {});
  const crumb = el({ [CONTEXT_MENU_SCOPE_ATTRIBUTE]: 'breadcrumbs' });
  const span = el({}, crumb);

  assert.deepEqual(ids(registry.resolve(span, defaults)), [REFRESH_CONTEXT_MENU_ITEM_ID]);

  const unregisterA = registry.register('breadcrumbs', () => [item('a')]);
  assert.equal(registry.count('breadcrumbs'), 1);
  assert.deepEqual(ids(registry.resolve(span, defaults)), ['a']);

  // Most recently registered provider for the same scope takes precedence
  const unregisterB = registry.register('breadcrumbs', () => [item('b')]);
  assert.deepEqual(ids(registry.resolve(span, defaults)), ['b']);

  unregisterB();
  assert.deepEqual(ids(registry.resolve(span, defaults)), ['a']);
  unregisterA();
  unregisterA(); // idempotent
  assert.equal(registry.count('breadcrumbs'), 0);
  assert.deepEqual(ids(registry.resolve(span, defaults)), [REFRESH_CONTEXT_MENU_ITEM_ID]);
});

test('createContextMenuRegistry: passes target and editable flag to providers', () => {
  const registry = createContextMenuRegistry();
  const scope = el({ [CONTEXT_MENU_SCOPE_ATTRIBUTE]: 'editor' });
  const input = el({}, scope, { tagName: 'TEXTAREA' });
  let received: { target: unknown; isEditable: boolean; scopes: string[] } | null = null;
  registry.register('editor', (ctx) => {
    received = { target: ctx.target, isEditable: ctx.isEditable, scopes: ctx.scopes };
    return null;
  });
  const result = registry.resolve(input, getDefaultContextMenuEntries(() => {}));
  assert.deepEqual(ids(result), [REFRESH_CONTEXT_MENU_ITEM_ID]);
  assert.ok(received);
  assert.equal(received!.target, input);
  assert.equal(received!.isEditable, true);
  assert.deepEqual(received!.scopes, ['editor']);
});

test('getNextContextMenuIndex: skips separators and disabled items, wraps around', () => {
  const entries = [
    item('a'),
    contextMenuSeparator('s'),
    item('b', { disabled: true } as Partial<ContextMenuEntry>),
    item('c'),
  ];
  assert.equal(getNextContextMenuIndex(entries, -1, 1), 0);
  assert.equal(getNextContextMenuIndex(entries, -1, -1), 3);
  assert.equal(getNextContextMenuIndex(entries, 0, 1), 3);
  assert.equal(getNextContextMenuIndex(entries, 3, 1), 0);
  assert.equal(getNextContextMenuIndex(entries, 0, -1), 3);
  assert.equal(getNextContextMenuIndex([], -1, 1), -1);
  assert.equal(getNextContextMenuIndex([contextMenuSeparator('x')], -1, 1), -1);
  assert.equal(getNextContextMenuIndex([item('only')], 0, 1), 0);
});
