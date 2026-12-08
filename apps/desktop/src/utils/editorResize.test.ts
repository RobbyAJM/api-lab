import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EDITOR_HEIGHT_STORAGE_PREFIX,
  clampEditorHeight,
  computeDraggedEditorHeight,
  loadEditorHeight,
  saveEditorHeight,
  stepEditorHeight,
} from './editorResize.ts';

const bounds = { min: 96, max: 800 };

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe('editorResize', () => {
  it('clamps heights to bounds', () => {
    assert.equal(clampEditorHeight(10, bounds), 96);
    assert.equal(clampEditorHeight(5000, bounds), 800);
    assert.equal(clampEditorHeight(200.4, bounds), 200);
    assert.equal(clampEditorHeight(NaN, bounds), 96);
  });

  it('computes drag height from pointer delta', () => {
    assert.equal(computeDraggedEditorHeight(176, 300, 350, bounds), 226);
    assert.equal(computeDraggedEditorHeight(176, 300, 100, bounds), 96);
  });

  it('steps with arrow keys', () => {
    assert.equal(stepEditorHeight(200, 'ArrowDown', bounds), 216);
    assert.equal(stepEditorHeight(100, 'ArrowUp', bounds), 96);
    assert.equal(stepEditorHeight(200, 'Enter', bounds), null);
  });

  it('persists and loads heights with fallback', () => {
    const storage = memoryStorage();
    assert.equal(loadEditorHeight('k', 176, bounds, storage), 176);
    saveEditorHeight('k', 321.7, storage);
    assert.equal(storage.map.get(EDITOR_HEIGHT_STORAGE_PREFIX + 'k'), '322');
    assert.equal(loadEditorHeight('k', 176, bounds, storage), 322);
    storage.setItem(EDITOR_HEIGHT_STORAGE_PREFIX + 'bad', 'abc');
    assert.equal(loadEditorHeight('bad', 176, bounds, storage), 176);
    assert.equal(loadEditorHeight('k', 50, bounds, null), 96);
  });
});
