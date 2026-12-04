import React, { useEffect, useRef, useState } from 'react';
import { FloatingPortal } from './FloatingPortal';
import {
  CONTEXT_MENU_CLOSE_EVENT,
  appContextMenuRegistry,
  getNextContextMenuIndex,
  isContextMenuSeparator,
  resolveContextMenuPoint,
  resolveNativeContextMenuDecision,
  type ContextMenuEntry,
} from '../../utils/contextMenu';
import { useContextMenuStore } from '../../store/useContextMenuStore';

export interface ContextMenuProps {
  /** Viewport point (clientX/clientY) the menu opens at; null = closed. */
  position: { x: number; y: number } | null;
  entries: ContextMenuEntry[];
  onClose: () => void;
  /** Changes whenever the menu is re-opened so the panel repositions. */
  menuKey?: string | number;
  width?: number;
  ariaLabel?: string;
}

/**
 * Presentational context menu primitive: a FloatingPortal anchored at a point,
 * rendering action entries and separators with arrow-key navigation.
 */
export const ContextMenu: React.FC<ContextMenuProps> = ({
  position,
  entries,
  onClose,
  menuKey,
  width = 176,
  ariaLabel = 'Context menu',
}) => {
  const [activeIndex, setActiveIndex] = useState(-1);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isOpen = Boolean(position) && entries.length > 0;

  useEffect(() => {
    if (!isOpen) return;
    const first = getNextContextMenuIndex(entries, -1, 1);
    setActiveIndex(first);
  }, [isOpen, menuKey, entries]);

  useEffect(() => {
    if (activeIndex >= 0) itemRefs.current[activeIndex]?.focus({ preventScroll: true });
  }, [activeIndex]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((idx) => getNextContextMenuIndex(entries, idx, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Tab') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <FloatingPortal
      isOpen={isOpen}
      getAnchorRect={() =>
        position
          ? { left: position.x, right: position.x, top: position.y, bottom: position.y, width: 0, height: 0 }
          : null
      }
      anchorKey={position ? `${menuKey ?? ''}:${position.x},${position.y}` : undefined}
      onClose={onClose}
      width={width}
      offset={0}
      role="menu"
      ariaLabel={ariaLabel}
      restoreFocusOnEscape={false}
      onKeyDown={handleKeyDown}
      className="bg-zinc-900 border border-zinc-700 rounded-md shadow-xl py-1 text-xs select-none"
    >
      {entries.map((entry, idx) => {
        if (isContextMenuSeparator(entry)) {
          return <div key={entry.id} role="separator" className="h-px bg-zinc-800 my-1" />;
        }
        return (
          <button
            key={entry.id}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            tabIndex={idx === activeIndex ? 0 : -1}
            onMouseEnter={() => !entry.disabled && setActiveIndex(idx)}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
            className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 focus:outline-none disabled:opacity-40 disabled:cursor-default ${
              entry.danger
                ? 'text-red-400 hover:bg-red-950/40 focus:bg-red-950/40'
                : 'text-zinc-200 hover:bg-zinc-800 focus:bg-zinc-800'
            }`}
          >
            <span className="truncate">{entry.label}</span>
            {entry.shortcut && (
              <span className="text-[10px] font-mono text-zinc-500 flex-shrink-0">{entry.shortcut}</span>
            )}
          </button>
        );
      })}
    </FloatingPortal>
  );
};

/**
 * Mount once at the app root. Suppresses the OS/webview context menu for every
 * right-click that no feature handled and opens the shared app menu instead,
 * with entries resolved from `data-context-menu` scopes (default: Refresh).
 *
 * Copy/paste/select-all keyboard shortcuts in inputs and editors are untouched:
 * only the `contextmenu` event is intercepted.
 */
export const ContextMenuHost: React.FC = () => {
  const menu = useContextMenuStore((s) => s.menu);
  const open = useContextMenuStore((s) => s.open);
  const close = useContextMenuStore((s) => s.close);

  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      const decision = resolveNativeContextMenuDecision(e, { isDev: import.meta.env.DEV });
      if (decision === 'native') return;
      e.preventDefault();
      if (decision === 'feature') {
        close();
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      const entries = appContextMenuRegistry.resolve(target);
      const point = resolveContextMenuPoint(e, target?.getBoundingClientRect());
      open({ ...point, entries });
    };
    const handleCloseAll = () => close();

    // Bubble phase on window: feature handlers that stopPropagation never reach here.
    window.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener(CONTEXT_MENU_CLOSE_EVENT, handleCloseAll);
    window.addEventListener('blur', handleCloseAll);
    return () => {
      window.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener(CONTEXT_MENU_CLOSE_EVENT, handleCloseAll);
      window.removeEventListener('blur', handleCloseAll);
    };
  }, [open, close]);

  return (
    <ContextMenu
      position={menu ? { x: menu.x, y: menu.y } : null}
      entries={menu?.entries ?? []}
      menuKey={menu?.key}
      onClose={close}
    />
  );
};
