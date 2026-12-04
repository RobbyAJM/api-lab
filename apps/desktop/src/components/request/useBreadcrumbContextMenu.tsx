import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Settings } from 'lucide-react';
import type { CollectionFolder } from '@api-lab/api-types';
import { FloatingPortal } from '../common/FloatingPortal';
import { closeAllContextMenus, CONTEXT_MENU_CLOSE_EVENT } from '../../utils/contextMenu';
import {
  resolveBreadcrumbMenuItems,
  type BreadcrumbMenuAction,
  type BreadcrumbMenuItem,
  type BreadcrumbSegment,
} from '../../utils/sidebarTree';
import { useAppStore } from '../../store/useAppStore';
import { useSidebarTreeStore } from '../../store/useSidebarTreeStore';

interface UseBreadcrumbContextMenuArgs {
  collectionId: string;
  collectionSettings?: Record<string, any>;
  folders: readonly CollectionFolder[];
  endpointFolderId?: string | null;
}

/**
 * Breadcrumb segment behaviour for endpoint editors:
 * - `reveal(folderId?)`: opens every ancestor in the sidebar down to the segment,
 *   expands it, scrolls it into view and selects it.
 * - `onContextMenu(segment)`: right-click menu (Sync Swagger/Reflection + Settings for a
 *   collection, Settings for a folder) reusing the sidebar's actions and dialogs.
 */
export function useBreadcrumbContextMenu({
  collectionId,
  collectionSettings,
  folders,
  endpointFolderId,
}: UseBreadcrumbContextMenuArgs) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: BreadcrumbMenuItem[] } | null>(
    null
  );
  const close = useCallback(() => setMenu(null), []);

  useEffect(() => {
    if (!menu) return;
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    window.addEventListener(CONTEXT_MENU_CLOSE_EVENT, close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', close);
      window.removeEventListener(CONTEXT_MENU_CLOSE_EVENT, close);
    };
  }, [menu, close]);

  const reveal = useCallback(
    (folderId?: string | null) => {
      useSidebarTreeStore.getState().revealInSidebar(collectionId, folders, folderId);
    },
    [collectionId, folders]
  );

  const onContextMenu = useCallback(
    (segment: BreadcrumbSegment) => (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const items = resolveBreadcrumbMenuItems(segment, folders, {
        collectionSettings,
        endpointFolderId,
      });
      closeAllContextMenus();
      if (items.length === 0) return;
      setMenu({ x: e.clientX, y: e.clientY, items });
    },
    [folders, collectionSettings, endpointFolderId]
  );

  const runAction = useCallback(
    (action: BreadcrumbMenuAction) => {
      const app = useAppStore.getState();
      switch (action.type) {
        case 'sync-swagger':
          useSidebarTreeStore
            .getState()
            .requestSync({ collectionId, kind: 'swagger', folderId: action.folderId });
          break;
        case 'sync-reflection':
          useSidebarTreeStore
            .getState()
            .requestSync({ collectionId, kind: 'reflection', folderId: action.folderId });
          break;
        case 'collection-settings':
          app.openCollectionSettingsModal(collectionId);
          break;
        case 'folder-settings':
          if (action.variant === 'reflection') {
            app.openReflectionSettingsModal(action.folderId, collectionId);
          } else if (action.variant === 'swagger') {
            app.openSwaggerSettingsModal(action.folderId, collectionId);
          } else {
            app.openFolderSettingsModal(action.folderId, collectionId);
          }
          break;
      }
    },
    [collectionId]
  );

  const menuElement = (
    <FloatingPortal
      isOpen={Boolean(menu)}
      getAnchorRect={() =>
        menu ? { left: menu.x, right: menu.x, top: menu.y, bottom: menu.y, width: 0, height: 0 } : null
      }
      anchorKey={menu ? `${menu.x},${menu.y}` : undefined}
      onClose={close}
      width={176}
      offset={0}
      role="menu"
      restoreFocusOnEscape={false}
      className="bg-zinc-900 border border-zinc-700 rounded-md shadow-xl py-1 text-xs select-none"
    >
      {menu?.items.map((item, index) => {
        const isSync = item.action.type === 'sync-swagger' || item.action.type === 'sync-reflection';
        const nextIsSettings = menu.items[index + 1]?.id === 'settings';
        return (
          <React.Fragment key={item.id}>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                runAction(item.action);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              {isSync ? (
                <RefreshCw
                  size={12}
                  className={item.action.type === 'sync-swagger' ? 'text-emerald-400' : 'text-secondary'}
                />
              ) : (
                <Settings size={12} className="text-zinc-400" />
              )}
              <span>{item.label}</span>
            </button>
            {isSync && nextIsSettings && <div className="h-px bg-zinc-800 my-1" />}
          </React.Fragment>
        );
      })}
    </FloatingPortal>
  );

  return { reveal, onContextMenu, menuElement };
}
