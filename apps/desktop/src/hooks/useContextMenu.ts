import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';
import {
  closeAllContextMenus,
  registerContextMenuProvider,
  resolveContextMenuPoint,
  type ContextMenuEntry,
  type ContextMenuProvider,
} from '../utils/contextMenu';
import { openContextMenu } from '../store/useContextMenuStore';

/**
 * Registers a provider for a `data-context-menu="<scope>"` subtree while the
 * calling component is mounted. The latest `provider` closure is always used,
 * so it can read fresh props/state without re-registering.
 *
 * ```tsx
 * useContextMenuProvider('breadcrumbs', ({ target }) => [
 *   { id: 'copy-path', label: 'Copy Path', onSelect: copyPath },
 * ]);
 * return <nav data-context-menu="breadcrumbs">…</nav>;
 * ```
 */
export function useContextMenuProvider(scope: string, provider: ContextMenuProvider): void {
  const providerRef = useRef(provider);
  providerRef.current = provider;

  useEffect(
    () => registerContextMenuProvider(scope, (ctx) => providerRef.current(ctx)),
    [scope]
  );
}

/**
 * Returns an `onContextMenu` handler that opens the shared app menu with
 * entries computed at click time. Use it for one-off elements instead of
 * declaring a scope. Returning null/empty falls back to the default menu by
 * letting the event bubble to `<ContextMenuHost />`.
 */
export function useContextMenuTrigger<E extends Element = Element>(
  getEntries: (event: React.MouseEvent<E>) => ContextMenuEntry[] | null | undefined
): (event: React.MouseEvent<E>) => void {
  const getEntriesRef = useRef(getEntries);
  getEntriesRef.current = getEntries;

  return useCallback((event: React.MouseEvent<E>) => {
    const entries = getEntriesRef.current(event);
    if (!entries || entries.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    closeAllContextMenus();
    const rect = (event.currentTarget as Element).getBoundingClientRect?.();
    const point = resolveContextMenuPoint(event, rect);
    openContextMenu({ ...point, entries });
  }, []);
}
