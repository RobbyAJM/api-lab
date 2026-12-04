import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDITOR_BREADCRUMB_ROW_CLASS,
  EDITOR_COMMAND_FIELD_CLASS,
  EDITOR_FIELD_LABEL_CLASS,
  EDITOR_INPUT_SHELL_CLASS,
  EDITOR_PRIMARY_ACTION_CLASS,
  EDITOR_SECONDARY_ACTION_CLASS,
  EDITOR_SECTION_BAR_CLASS,
  EDITOR_SELECT_TRIGGER_CLASS,
  EDITOR_TAB_STRIP_CLASS,
  getBreadcrumbCollectionLabel,
  getEditorSegmentClass,
  getEditorTabClass,
  resolveEndpointRename,
} from './endpointEditorChrome.ts';

const tokens = (cls: string) => new Set(cls.split(/\s+/).filter(Boolean));

test('getBreadcrumbCollectionLabel upper-cases the collection name', () => {
  assert.equal(getBreadcrumbCollectionLabel('Trading Desk'), 'TRADING DESK');
  assert.equal(getBreadcrumbCollectionLabel('  fix uat '), 'FIX UAT');
});

test('getBreadcrumbCollectionLabel falls back while the collection is loading', () => {
  assert.equal(getBreadcrumbCollectionLabel(undefined), 'COLLECTION');
  assert.equal(getBreadcrumbCollectionLabel(null), 'COLLECTION');
  assert.equal(getBreadcrumbCollectionLabel('   '), 'COLLECTION');
});

test('resolveEndpointRename ignores blank and unchanged names', () => {
  assert.deepEqual(resolveEndpointRename('', 'Logon', false), { kind: 'unchanged', name: 'Logon' });
  assert.deepEqual(resolveEndpointRename('   ', 'Logon', true), { kind: 'unchanged', name: 'Logon' });
  assert.deepEqual(resolveEndpointRename(' Logon ', 'Logon', false), {
    kind: 'unchanged',
    name: 'Logon',
  });
});

test('resolveEndpointRename renames untitled tabs locally and saved endpoints remotely', () => {
  assert.deepEqual(resolveEndpointRename(' New Order ', 'Untitled request', true), {
    kind: 'local',
    name: 'New Order',
  });
  assert.deepEqual(resolveEndpointRename('Market Data', 'Logon', false), {
    kind: 'remote',
    name: 'Market Data',
  });
});

test('getEditorTabClass marks only the active tab with the primary underline', () => {
  assert.ok(tokens(getEditorTabClass(true)).has('border-primary'));
  assert.ok(tokens(getEditorTabClass(false)).has('border-transparent'));
  assert.ok(!tokens(getEditorTabClass(false)).has('border-primary'));
  for (const active of [true, false]) {
    const t = tokens(getEditorTabClass(active));
    assert.ok(t.has('py-2') && t.has('border-b-2') && t.has('font-medium'));
  }
});

test('getEditorSegmentClass highlights the active segment', () => {
  assert.ok(tokens(getEditorSegmentClass(true)).has('bg-zinc-800'));
  assert.ok(!tokens(getEditorSegmentClass(false)).has('bg-zinc-800'));
});

test('shared chrome keeps the HTTP/gRPC editor metrics', () => {
  // Breadcrumb row and tab strip use the same horizontal gutter as the HTTP/gRPC editors.
  assert.ok(tokens(EDITOR_BREADCRUMB_ROW_CLASS).has('px-4'));
  assert.ok(tokens(EDITOR_BREADCRUMB_ROW_CLASS).has('py-2'));
  assert.ok(tokens(EDITOR_TAB_STRIP_CLASS).has('px-4'));
  assert.ok(tokens(EDITOR_SECTION_BAR_CLASS).has('px-4'));
  assert.ok(tokens(EDITOR_SECTION_BAR_CLASS).has('h-8'));
  // Command bar field and its primary/secondary action share the h-9 height.
  for (const cls of [EDITOR_COMMAND_FIELD_CLASS, EDITOR_PRIMARY_ACTION_CLASS, EDITOR_SECONDARY_ACTION_CLASS]) {
    assert.ok(tokens(cls).has('h-9'), cls);
  }
  // Form inputs and selects line up at h-7.
  assert.ok(tokens(EDITOR_INPUT_SHELL_CLASS).has('h-7'));
  assert.equal(EDITOR_SELECT_TRIGGER_CLASS, 'h-7');
  assert.ok(tokens(EDITOR_FIELD_LABEL_CLASS).has('text-[10px]'));
});
