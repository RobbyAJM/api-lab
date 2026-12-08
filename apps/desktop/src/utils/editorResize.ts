/**
 * Vertical resize helpers for embedded editors (e.g. the JSON editor in the
 * workflow node settings panel). Pure + storage-injected for unit tests.
 */

export interface EditorHeightBounds {
  min: number;
  max: number;
}

export const EDITOR_HEIGHT_STORAGE_PREFIX = 'api-lab.editor-height.';

export function clampEditorHeight(height: number, bounds: EditorHeightBounds): number {
  const max = Math.max(bounds.min, bounds.max);
  if (!Number.isFinite(height)) return bounds.min;
  return Math.round(Math.min(max, Math.max(bounds.min, height)));
}

/** New height while dragging the bottom handle from `startY` to `currentY`. */
export function computeDraggedEditorHeight(
  startHeight: number,
  startY: number,
  currentY: number,
  bounds: EditorHeightBounds
): number {
  return clampEditorHeight(startHeight + (currentY - startY), bounds);
}

/** Keyboard step for the resize handle (ArrowUp / ArrowDown). */
export function stepEditorHeight(
  height: number,
  key: string,
  bounds: EditorHeightBounds,
  step = 16
): number | null {
  if (key === 'ArrowDown') return clampEditorHeight(height + step, bounds);
  if (key === 'ArrowUp') return clampEditorHeight(height - step, bounds);
  return null;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadEditorHeight(
  storageKey: string,
  fallback: number,
  bounds: EditorHeightBounds,
  storage: StorageLike | null = defaultStorage()
): number {
  if (!storage) return clampEditorHeight(fallback, bounds);
  try {
    const raw = storage.getItem(EDITOR_HEIGHT_STORAGE_PREFIX + storageKey);
    const parsed = raw === null ? NaN : Number(raw);
    return clampEditorHeight(Number.isFinite(parsed) ? parsed : fallback, bounds);
  } catch {
    return clampEditorHeight(fallback, bounds);
  }
}

export function saveEditorHeight(
  storageKey: string,
  height: number,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(EDITOR_HEIGHT_STORAGE_PREFIX + storageKey, String(Math.round(height)));
  } catch {
    // ignore quota / privacy-mode failures
  }
}
