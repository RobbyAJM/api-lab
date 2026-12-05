/**
 * Undo / redo for the avatar playground. A step is the whole config (style,
 * options and seed together). Consecutive edits that share a `coalesceKey`
 * (a slider drag, typing a seed) fold into one step.
 */
import type { AvatarConfig } from './avatarConfig.ts';

export interface AvatarHistory {
  past: AvatarConfig[];
  present: AvatarConfig;
  future: AvatarConfig[];
  /** Key of the edit that produced `present`, for coalescing. */
  lastKey: string | null;
}

export const HISTORY_LIMIT = 100;

export function createHistory(present: AvatarConfig): AvatarHistory {
  return { past: [], present, future: [], lastKey: null };
}

function sameConfig(a: AvatarConfig, b: AvatarConfig): boolean {
  return a.style === b.style && JSON.stringify(a.options) === JSON.stringify(b.options);
}

export function pushHistory(h: AvatarHistory, next: AvatarConfig, coalesceKey: string | null = null): AvatarHistory {
  if (sameConfig(h.present, next)) return h;
  if (coalesceKey !== null && coalesceKey === h.lastKey && h.past.length > 0) {
    return { ...h, present: next, future: [] };
  }
  const past = [...h.past, h.present].slice(-HISTORY_LIMIT);
  return { past, present: next, future: [], lastKey: coalesceKey };
}

export function undoHistory(h: AvatarHistory): AvatarHistory {
  if (h.past.length === 0) return h;
  const previous = h.past[h.past.length - 1];
  return { past: h.past.slice(0, -1), present: previous, future: [h.present, ...h.future], lastKey: null };
}

export function redoHistory(h: AvatarHistory): AvatarHistory {
  if (h.future.length === 0) return h;
  const [next, ...rest] = h.future;
  return { past: [...h.past, h.present], present: next, future: rest, lastKey: null };
}

export const canUndo = (h: AvatarHistory) => h.past.length > 0;
export const canRedo = (h: AvatarHistory) => h.future.length > 0;
