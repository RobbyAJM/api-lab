import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEdge } from '@api-lab/api-types';
import {
  FULL_SCREEN_LAYOUT,
  formatToggleConsoleShortcut,
  getConsoleToggleTitle,
  isMacPlatform,
  isToggleConsoleShortcut,
  removeEdgesById,
  shouldDeleteSelectedEdges,
  shouldExitFullScreenOnKey,
  toggleFullScreenLayout,
} from './workflowEditorShortcuts.ts';
import { formatNodeOutputBody } from './workflowConsole.ts';

describe('workflow editor shortcuts', () => {
  it('matches Ctrl/Cmd + ` (by key or physical code) only', () => {
    assert.equal(isToggleConsoleShortcut({ key: '`', ctrlKey: true }), true);
    assert.equal(isToggleConsoleShortcut({ key: '`', metaKey: true }), true);
    assert.equal(isToggleConsoleShortcut({ key: 'ö', code: 'Backquote', ctrlKey: true }), true);
    assert.equal(isToggleConsoleShortcut({ key: '`' }), false);
    assert.equal(isToggleConsoleShortcut({ key: '`', ctrlKey: true, shiftKey: true }), false);
    assert.equal(isToggleConsoleShortcut({ key: 'b', ctrlKey: true }), false);
  });

  it('labels the console toggle with the platform shortcut', () => {
    assert.equal(isMacPlatform('MacIntel'), true);
    assert.equal(isMacPlatform('Win32'), false);
    assert.equal(formatToggleConsoleShortcut(true), '⌘`');
    assert.equal(getConsoleToggleTitle(true, false), 'Hide Console (Ctrl+`)');
    assert.equal(getConsoleToggleTitle(false, true), 'Show Console (⌘`)');
  });

  it('deletes selected connections on Delete/Backspace unless typing or locked', () => {
    const base = { selectedEdgeCount: 1, isEditableTarget: false };
    assert.equal(shouldDeleteSelectedEdges({ key: 'Delete' }, base), true);
    assert.equal(shouldDeleteSelectedEdges({ key: 'Backspace' }, base), true);
    assert.equal(shouldDeleteSelectedEdges({ key: 'Delete' }, { ...base, selectedEdgeCount: 0 }), false);
    assert.equal(shouldDeleteSelectedEdges({ key: 'Delete' }, { ...base, isEditableTarget: true }), false);
    assert.equal(shouldDeleteSelectedEdges({ key: 'Delete' }, { ...base, canvasLocked: true }), false);
    assert.equal(shouldDeleteSelectedEdges({ key: 'Backspace', ctrlKey: true }, base), false);
    assert.equal(shouldDeleteSelectedEdges({ key: 'x' }, base), false);
  });

  it('removes edges by id, preserving identity when nothing matches', () => {
    const edges: WorkflowEdge[] = [
      { id: 'a', source: '1', target: '2' },
      { id: 'b', source: '2', target: '3' },
    ];
    assert.deepEqual(removeEdgesById(edges, new Set(['a'])).map((e) => e.id), ['b']);
    assert.equal(removeEdgesById(edges, new Set(['zz'])), edges);
    assert.equal(removeEdgesById(edges, new Set()), edges);
  });

  it('enters full screen remembering layout and restores it exactly', () => {
    const before = { sidebarCollapsed: false, consoleExpanded: true, rightDrawer: 'files' as const };
    const enter = toggleFullScreenLayout(before, null);
    assert.deepEqual(enter.layout, FULL_SCREEN_LAYOUT);
    assert.deepEqual(enter.saved, before);
    const exit = toggleFullScreenLayout(enter.layout, enter.saved);
    assert.deepEqual(exit.layout, before);
    assert.equal(exit.saved, null);
  });

  it('exits full screen on Esc only when active and not owned by an input/overlay', () => {
    const opts = { isFullScreen: true, isEditableTarget: false };
    assert.equal(shouldExitFullScreenOnKey({ key: 'Escape' }, opts), true);
    assert.equal(shouldExitFullScreenOnKey({ key: 'Escape' }, { ...opts, isFullScreen: false }), false);
    assert.equal(shouldExitFullScreenOnKey({ key: 'Escape' }, { ...opts, isEditableTarget: true }), false);
    assert.equal(shouldExitFullScreenOnKey({ key: 'Escape' }, { ...opts, hasOpenOverlay: true }), false);
    assert.equal(shouldExitFullScreenOnKey({ key: 'Enter' }, opts), false);
  });
});

describe('formatNodeOutputBody (Inspector Output highlighting)', () => {
  it('detects JSON / HTML / text like the response viewer', () => {
    const json = formatNodeOutputBody(
      { nodeId: 'n', protocol: 'http', headers: { 'content-type': 'application/json' }, body: { a: 1 } },
      'http_request'
    );
    assert.equal(json.format, 'json');
    assert.equal(json.label, 'Response');
    assert.match(json.text, /"a": 1/);

    const loop = formatNodeOutputBody({ nodeId: 'l', protocol: 'utility', body: [{ index: 0 }] }, 'loop');
    assert.equal(loop.format, 'json');
    assert.equal(loop.label, 'Result');

    const html = formatNodeOutputBody(
      { nodeId: 'n', protocol: 'http', headers: { 'Content-Type': 'text/html' }, body_text: '<html><body>x</body></html>', body: '<html><body>x</body></html>' },
      'http_request'
    );
    assert.equal(html.format, 'html');
    assert.equal(formatNodeOutputBody(undefined, 'display').isEmpty, true);
  });
});
