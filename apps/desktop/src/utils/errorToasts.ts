/**
 * Pure state logic for persistent error toasts (API Lab server non-2xx responses).
 *
 * Rules:
 *  - Toasts never expire. They leave only through "Copy diagnostics" or the X button.
 *  - The same `method + path + status` within {@link GROUP_WINDOW_MS} bumps a counter on
 *    the existing toast instead of stacking a duplicate.
 *  - At most {@link MAX_VISIBLE} are shown; older ones collapse into "+N more".
 */

import type { ApiError } from './apiError.ts';

export const GROUP_WINDOW_MS = 10_000;
export const MAX_VISIBLE = 3;
/** Hard cap so a long-running session cannot accumulate unbounded toasts. */
export const MAX_TOASTS = 50;

/** Plain copy of an ApiError, safe to keep in state and put in a report. */
export interface ApiErrorSnapshot {
  method: string;
  path: string;
  status: number;
  statusText: string;
  message: string;
  serverMessage?: string;
  requestId?: string;
  durationMs: number;
  timestamp: string;
}

export interface ErrorToast {
  id: string;
  groupKey: string;
  error: ApiErrorSnapshot;
  /** How many identical failures this toast represents. */
  count: number;
  firstAtMs: number;
  lastAtMs: number;
}

export function snapshotApiError(error: ApiError): ApiErrorSnapshot {
  return {
    method: error.method,
    path: error.path,
    status: error.status,
    statusText: error.statusText,
    message: error.message,
    serverMessage: error.serverMessage,
    requestId: error.requestId,
    durationMs: error.durationMs,
    timestamp: error.timestamp,
  };
}

export function toastGroupKey(error: Pick<ApiErrorSnapshot, 'method' | 'path' | 'status'>): string {
  return `${error.method} ${error.path} ${error.status}`;
}

/** Adds a toast, or folds it into a matching recent one (which moves to newest). */
export function addToast(
  toasts: ErrorToast[],
  error: ApiErrorSnapshot,
  id: string,
  nowMs: number
): ErrorToast[] {
  const groupKey = toastGroupKey(error);
  const existing = toasts.find(
    (t) => t.groupKey === groupKey && nowMs - t.lastAtMs <= GROUP_WINDOW_MS
  );
  if (existing) {
    const merged: ErrorToast = {
      ...existing,
      error, // latest message / request ID
      count: existing.count + 1,
      lastAtMs: nowMs,
    };
    return [...toasts.filter((t) => t.id !== existing.id), merged];
  }
  const next = [...toasts, { id, groupKey, error, count: 1, firstAtMs: nowMs, lastAtMs: nowMs }];
  return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next;
}

export function dismissToast(toasts: ErrorToast[], id: string): ErrorToast[] {
  return toasts.filter((t) => t.id !== id);
}

/** Toasts to render (newest last) and how many are collapsed into "+N more". */
export function visibleToasts(
  toasts: ErrorToast[],
  expanded: boolean
): { visible: ErrorToast[]; hiddenCount: number } {
  if (expanded || toasts.length <= MAX_VISIBLE) return { visible: toasts, hiddenCount: 0 };
  return {
    visible: toasts.slice(toasts.length - MAX_VISIBLE),
    hiddenCount: toasts.length - MAX_VISIBLE,
  };
}

/** "Request failed · 500 Internal Server Error". */
export function toastTitle(error: Pick<ApiErrorSnapshot, 'status' | 'statusText'>): string {
  return `Request failed · ${error.status}${error.statusText ? ` ${error.statusText}` : ''}`;
}

/** Local HH:MM:SS for the toast's corner. */
export function formatToastTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
