import type {
  Collection,
  CollectionFolder,
  CollectionType,
  Endpoint,
  Protocol,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import {
  formatEndpointLocationBreadcrumb,
  resolveCollectionTypeForEndpoint,
  resolveFolderPathFromFolders,
} from './endpointHierarchy.ts';

export interface ShortcutDefinition {
  id: string;
  keyLabel: string;
  macKeyLabel: string;
  description: string;
  category: 'Request' | 'Navigation' | 'General';
}

export const SHORTCUTS: ShortcutDefinition[] = [
  {
    id: 'send_request',
    keyLabel: 'Ctrl + Enter',
    macKeyLabel: '⌘ + Enter',
    description: 'Send HTTP request / Invoke gRPC method / Send FIX message',
    category: 'Request',
  },
  {
    id: 'save_endpoint',
    keyLabel: 'Ctrl + S',
    macKeyLabel: '⌘ + S',
    description: 'Save endpoint changes to database',
    category: 'Request',
  },
  {
    id: 'open_endpoint_search',
    keyLabel: 'Ctrl + K',
    macKeyLabel: '⌘ + K',
    description: 'Quick search endpoints across collections',
    category: 'Navigation',
  },
  {
    id: 'open_command_palette',
    keyLabel: 'Ctrl + P',
    macKeyLabel: '⌘ + P',
    description: 'Open command palette to execute actions',
    category: 'General',
  },
  {
    id: 'switch_workspace',
    keyLabel: 'Ctrl + Shift + S',
    macKeyLabel: '⌘ + ⇧ + S',
    description: 'Switch Workspace (Search and switch active workspace)',
    category: 'Navigation',
  },
  {
    id: 'open_shortcuts',
    keyLabel: 'Ctrl + /',
    macKeyLabel: '⌘ + /',
    description: 'Open keyboard shortcuts reference',
    category: 'General',
  },
  {
    id: 'toggle_sidebar',
    keyLabel: 'Ctrl + B',
    macKeyLabel: '⌘ + B',
    description: 'Show / hide the sidebar (works in editors too)',
    category: 'Navigation',
  },
  {
    id: 'open_environment',
    keyLabel: 'Ctrl + E',
    macKeyLabel: '⌘ + E',
    description: 'Open Environments & Variables tab',
    category: 'General',
  },
  {
    id: 'open_settings',
    keyLabel: 'Ctrl + ,',
    macKeyLabel: '⌘ + ,',
    description: 'Open App Settings tab',
    category: 'General',
  },
  {
    id: 'close_tab',
    keyLabel: 'Ctrl + W',
    macKeyLabel: '⌘ + W',
    description: 'Close active tab',
    category: 'Navigation',
  },
  {
    id: 'close_other_tabs',
    keyLabel: 'Ctrl + Alt + T',
    macKeyLabel: '⌘ + ⌥ + T',
    description: 'Close all other endpoint tabs',
    category: 'Navigation',
  },
  {
    id: 'close_all_tabs',
    keyLabel: 'Ctrl + Shift + W',
    macKeyLabel: '⌘ + ⇧ + W',
    description: 'Close all open endpoint tabs',
    category: 'Navigation',
  },
  {
    id: 'prev_tab',
    keyLabel: 'Ctrl + [',
    macKeyLabel: '⌘ + [',
    description: 'Switch to previous tab',
    category: 'Navigation',
  },
  {
    id: 'next_tab',
    keyLabel: 'Ctrl + ]',
    macKeyLabel: '⌘ + ]',
    description: 'Switch to next tab',
    category: 'Navigation',
  },
  {
    id: 'move_tab_left',
    keyLabel: 'Ctrl + Shift + PageUp',
    macKeyLabel: '⌘ + ⇧ + PageUp',
    description: 'Move active endpoint tab left',
    category: 'Navigation',
  },
  {
    id: 'move_tab_right',
    keyLabel: 'Ctrl + Shift + PageDown',
    macKeyLabel: '⌘ + ⇧ + PageDown',
    description: 'Move active endpoint tab right',
    category: 'Navigation',
  },
  {
    id: 'switch_tab_number',
    keyLabel: 'Ctrl + 1-9',
    macKeyLabel: '⌘ + 1-9',
    description: 'Switch to tab 1-9',
    category: 'Navigation',
  },
  {
    id: 'escape',
    keyLabel: 'Esc',
    macKeyLabel: 'Esc',
    description: 'Close active modal / command palette',
    category: 'General',
  },
  {
    id: 'open_devtools',
    keyLabel: 'Ctrl + Shift + I / F12',
    macKeyLabel: '⌥ + ⌘ + I / F12',
    description: 'Open developer tools (WebView inspector)',
    category: 'General',
  },
  {
    id: 'zoom_in',
    keyLabel: 'Ctrl + +',
    macKeyLabel: '⌘ + +',
    description: 'Zoom in UI',
    category: 'General',
  },
  {
    id: 'zoom_out',
    keyLabel: 'Ctrl + -',
    macKeyLabel: '⌘ + -',
    description: 'Zoom out UI',
    category: 'General',
  },
  {
    id: 'zoom_reset',
    keyLabel: 'Ctrl + 0',
    macKeyLabel: '⌘ + 0',
    description: 'Reset UI zoom',
    category: 'General',
  },
];

export function getAllShortcuts(): ShortcutDefinition[] {
  return SHORTCUTS;
}

export interface ShortcutGroup {
  category: string;
  items: ShortcutDefinition[];
}

const SHORTCUT_CATEGORY_ORDER = ['Request', 'Navigation', 'General'];

/**
 * Groups shortcuts by category for display, filtered by a free-text query that
 * matches description and Windows/macOS key labels (all keywords must match).
 * Categories come from the data so new ones are never silently dropped; known
 * categories keep a fixed order and unknown ones follow alphabetically.
 */
export function groupShortcuts(shortcuts: ShortcutDefinition[], query = ''): ShortcutGroup[] {
  const q = query.trim().toLowerCase();
  const keywords = q.split(/\s+/).filter(Boolean);
  const compactQuery = q.replace(/\s+/g, '');
  const compact = (v: string) => v.toLowerCase().replace(/\s+/g, '');
  const matches = keywords.length
    ? shortcuts.filter((s) => {
        // Key combos ("ctrl+k", "Ctrl + K") match against the labels as a whole.
        if (compact(s.keyLabel).includes(compactQuery) || compact(s.macKeyLabel).includes(compactQuery)) {
          return true;
        }
        const text = `${s.description} ${s.category}`.toLowerCase();
        return keywords.every((kw) => text.includes(kw));
      })
    : shortcuts;

  const byCategory = new Map<string, ShortcutDefinition[]>();
  for (const s of matches) {
    const list = byCategory.get(s.category);
    if (list) list.push(s);
    else byCategory.set(s.category, [s]);
  }

  const rank = (c: string) => {
    const i = SHORTCUT_CATEGORY_ORDER.indexOf(c);
    return i === -1 ? SHORTCUT_CATEGORY_ORDER.length : i;
  };
  return [...byCategory.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((category) => ({ category, items: byCategory.get(category)! }));
}

export interface KeyboardEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/**
 * Checks if a keyboard event matches a registered shortcut ID.
 * Works seamlessly across both Windows/Linux (Ctrl) and macOS (Cmd).
 */
export function matchesShortcut(event: KeyboardEventLike, shortcutId: string): boolean {
  const isMod = !!(event.ctrlKey || event.metaKey);
  const key = event.key;

  switch (shortcutId) {
    case 'send_request':
      return isMod && key === 'Enter';
    case 'save_endpoint':
      return isMod && !event.shiftKey && (key === 's' || key === 'S');
    case 'switch_workspace':
      return isMod && !!event.shiftKey && (key === 's' || key === 'S');
    case 'open_endpoint_search':
    case 'open_command':
      return isMod && !event.shiftKey && (key === 'k' || key === 'K');
    case 'open_command_palette':
      return isMod && !event.shiftKey && (key === 'p' || key === 'P');
    case 'open_shortcuts':
      return isMod && (key === '/' || key === '?');
    case 'toggle_sidebar':
      return isMod && !event.shiftKey && !event.altKey && (key === 'b' || key === 'B');
    case 'open_environment':
      return isMod && (key === 'e' || key === 'E');
    case 'open_settings':
      return isMod && !event.shiftKey && !event.altKey && key === ',';
    case 'close_tab':
      return isMod && !event.shiftKey && !event.altKey && (key === 'w' || key === 'W');
    case 'close_other_tabs':
      return isMod && !!event.altKey && (key === 't' || key === 'T');
    case 'close_all_tabs':
      return isMod && !!event.shiftKey && (key === 'w' || key === 'W');
    case 'prev_tab':
      return isMod && !event.shiftKey && !event.altKey && key === '[';
    case 'next_tab':
      return isMod && !event.shiftKey && !event.altKey && key === ']';
    case 'move_tab_left':
      return isMod && !!event.shiftKey && !event.altKey && key === 'PageUp';
    case 'move_tab_right':
      return isMod && !!event.shiftKey && !event.altKey && key === 'PageDown';
    case 'escape':
      return key === 'Escape';
    case 'open_devtools':
      return (
        key === 'F12' ||
        (!!event.ctrlKey && !!event.shiftKey && !event.altKey && (key === 'i' || key === 'I')) ||
        (!!event.metaKey && !!event.altKey && (key === 'i' || key === 'I' || key === 'ˆ'))
      );
    case 'zoom_in':
      return isMod && !event.altKey && (key === '=' || key === '+');
    case 'zoom_out':
      return isMod && !event.altKey && (key === '-' || key === '_');
    case 'zoom_reset':
      return isMod && !event.altKey && key === '0';
    default:
      return false;
  }
}

/**
 * Resolves 0-based tab index if event is Ctrl+1..9 / Cmd+1..9.
 * Returns null if event is not a numeric tab shortcut.
 * ponytail: 1-9 direct indexing covers typical tabs; add overflow switcher if 10+ open tabs common.
 */
export function getTabNumberFromEvent(event: KeyboardEventLike): number | null {
  const isMod = !!(event.ctrlKey || event.metaKey);
  if (!isMod || event.shiftKey || event.altKey) return null;
  const num = parseInt(event.key, 10);
  if (num >= 1 && num <= 9) {
    return num - 1;
  }
  return null;
}

export interface CommandPaletteItem {
  endpoint: Endpoint;
  collectionName: string;
  collectionType: CollectionType;
  folderPath: string[];
  breadcrumb: string;
  methodLabel: string;
  protocol: Protocol;
  urlOrService: string;
}

/**
 * Filters endpoints across collections for the command palette.
 * Searches by endpoint name, collection name, parent folder hierarchy, HTTP method, gRPC service, or URL.
 * ponytail: in-memory linear filter scales to ~10k endpoints; add indexed trie if collections exceed 50k.
 */
export function searchEndpointsForCommandPalette(
  endpoints: Array<Endpoint | WorkspaceEndpointSummary>,
  collections: Collection[],
  query: string,
  history: PaletteActionRecord[] = [],
  folders?: CollectionFolder[]
): CommandPaletteItem[] {
  const collMap = new Map<string, string>();
  for (const c of collections) {
    collMap.set(c.id, c.name);
  }

  const q = query.trim().toLowerCase();

  const items: CommandPaletteItem[] = endpoints.map((ep) => {
    const summary = ep as Partial<WorkspaceEndpointSummary>;
    const collName = summary.collection_name || collMap.get(ep.collection_id) || 'Collection';
    const folderPath = Array.isArray(summary.folder_path)
      ? summary.folder_path.filter((seg): seg is string => typeof seg === 'string' && seg.trim().length > 0)
      : resolveFolderPathFromFolders(ep.folder_id, folders);
    const breadcrumb = formatEndpointLocationBreadcrumb(collName, folderPath);
    const collectionType = resolveCollectionTypeForEndpoint(ep, folders);
    const isHttp = ep.protocol === 'http';
    const isFix = ep.protocol === 'fix';
    const methodLabel = isHttp
      ? ep.config?.method || 'GET'
      : isFix
      ? 'FIX'
      : ep.config?.stream_type === 'bidi_stream' || ep.config?.stream_type === 'omni_stream'
      ? 'STREAM'
      : 'gRPC';
    const urlOrService = isHttp
      ? ep.config?.url || ''
      : isFix
      ? `${ep.config?.sender_comp_id || 'CLIENT'} → ${
          ep.config?.target_comp_id || 'SERVER'
        } · ${ep.config?.host || ''}:${ep.config?.port || ''}`
      : ep.config?.service
      ? `${ep.config.service}/${ep.config.method || ''}`
      : ep.config?.server_address || '';

    return {
      endpoint: ep,
      collectionName: collName,
      collectionType,
      folderPath,
      breadcrumb,
      methodLabel,
      protocol: ep.protocol,
      urlOrService,
    };
  });

  let filtered = items;
  if (q) {
    // Multi-keyword search: all whitespace-separated keywords must match any field
    // (equivalent to SQL: field LIKE '%k1%' AND field LIKE '%k2%')
    const keywords = q.split(/\s+/).filter(Boolean);
    filtered = items.filter((item) => {
      const folderText = item.folderPath.join(' ');
      const searchable = `${item.endpoint.name} ${item.collectionName} ${folderText} ${item.breadcrumb} ${item.methodLabel} ${item.urlOrService} ${item.protocol}`.toLowerCase();
      return keywords.every((kw) => searchable.includes(kw));
    });
  }

  if (!history || history.length === 0) {
    return filtered;
  }

  const recencyMap = new Map<string, number>();
  for (const h of history) {
    if (h.type === 'endpoint' && !recencyMap.has(h.id)) {
      recencyMap.set(h.id, h.timestamp);
    }
  }

  return filtered
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      timestamp: recencyMap.get(item.endpoint.id) ?? -1,
    }))
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) {
        return b.timestamp - a.timestamp;
      }
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

export type PaletteActionId =
  | 'switch_workspace'
  | 'open_collections_tab'
  | 'open_workflows_tab'
  | 'toggle_sidebar'
  | 'close_tab'
  | 'close_other_tabs'
  | 'close_all_tabs'
  | 'prev_tab'
  | 'next_tab'
  | 'open_endpoint_search'
  | 'open_environment'
  | 'open_settings'
  | 'open_workspaces'
  | 'check_for_updates'
  | 'open_shortcuts'
  | 'open_theme_picker'
  | 'open_members'
  | 'open_import'
  | 'zoom_in'
  | 'zoom_out'
  | 'zoom_reset'
  | 'logout';

export interface PaletteCommandAction {
  id: string;
  actionId: PaletteActionId;
  title: string;
  description: string;
  category: 'Tabs' | 'Navigation' | 'View' | 'Settings' | 'Workspace';
  keyLabel?: string;
}

export const COMMAND_PALETTE_ACTIONS: PaletteCommandAction[] = [
  {
    id: 'cmd_open_endpoint_search',
    actionId: 'open_endpoint_search',
    title: 'Quick Search Endpoints',
    description: 'Search and navigate to any endpoint',
    category: 'Navigation',
    keyLabel: 'Ctrl + K',
  },
  {
    id: 'cmd_open_collections_tab',
    actionId: 'open_collections_tab',
    title: 'Sidebar: Collections',
    description: 'Switch sidebar tab to Collections',
    category: 'Navigation',
  },
  {
    id: 'cmd_open_workflows_tab',
    actionId: 'open_workflows_tab',
    title: 'Sidebar: Workflows',
    description: 'Switch sidebar tab to Workflows',
    category: 'Navigation',
  },
  {
    id: 'cmd_toggle_sidebar',
    actionId: 'toggle_sidebar',
    title: 'Toggle Sidebar',
    description: 'Show or hide the collections / workflows sidebar',
    category: 'View',
    keyLabel: 'Ctrl + B',
  },
  {
    id: 'cmd_switch_workspace',
    actionId: 'switch_workspace',
    title: 'Switch Workspace',
    description: 'Open workspace picker and search workspaces',
    category: 'Workspace',
    keyLabel: 'Ctrl + Shift + S',
  },
  {
    id: 'cmd_close_tab',
    actionId: 'close_tab',
    title: 'Close Tab',
    description: 'Force close active endpoint tab',
    category: 'Tabs',
    keyLabel: 'Ctrl + W',
  },
  {
    id: 'cmd_close_other_tabs',
    actionId: 'close_other_tabs',
    title: 'Close All Other Tabs',
    description: 'Force close all tabs except current active tab',
    category: 'Tabs',
    keyLabel: 'Ctrl + Alt + T',
  },
  {
    id: 'cmd_close_all_tabs',
    actionId: 'close_all_tabs',
    title: 'Close All Tabs',
    description: 'Force close all open tabs',
    category: 'Tabs',
    keyLabel: 'Ctrl + Shift + W',
  },
  {
    id: 'cmd_prev_tab',
    actionId: 'prev_tab',
    title: 'Previous Tab',
    description: 'Switch to previous open tab',
    category: 'Tabs',
    keyLabel: 'Ctrl + [',
  },
  {
    id: 'cmd_next_tab',
    actionId: 'next_tab',
    title: 'Next Tab',
    description: 'Switch to next open tab',
    category: 'Tabs',
    keyLabel: 'Ctrl + ]',
  },
  {
    id: 'cmd_open_environment',
    actionId: 'open_environment',
    title: 'Environments & Variables',
    description: 'Open the Environments & Variables tab',
    category: 'Workspace',
    keyLabel: 'Ctrl + E',
  },
  {
    id: 'cmd_open_workspaces',
    actionId: 'open_workspaces',
    title: 'Workspaces',
    description: 'Open the Workspaces tab to create, join or configure workspaces',
    category: 'Workspace',
  },
  {
    id: 'cmd_open_settings',
    actionId: 'open_settings',
    title: 'App Settings',
    description: 'Open the App Settings tab (profile, appearance, connection, shortcuts, update)',
    category: 'Settings',
    keyLabel: 'Ctrl + ,',
  },
  {
    id: 'cmd_check_for_updates',
    actionId: 'check_for_updates',
    title: 'Check for Updates',
    description: 'Open Software Update settings and check GitHub Releases',
    category: 'Settings',
  },
  {
    id: 'cmd_open_shortcuts',
    actionId: 'open_shortcuts',
    title: 'Keyboard Shortcuts Reference',
    description: 'View full cheat sheet of keyboard shortcuts',
    category: 'Settings',
    keyLabel: 'Ctrl + /',
  },
  {
    id: 'cmd_open_theme_picker',
    actionId: 'open_theme_picker',
    title: 'Change Color Theme',
    description: 'Select visual theme and color palette',
    category: 'View',
  },
  {
    id: 'cmd_open_members',
    actionId: 'open_members',
    title: 'Workspace Members',
    description: 'Manage collaborators and invitation tokens',
    category: 'Workspace',
  },
  {
    id: 'cmd_open_import',
    actionId: 'open_import',
    title: 'Import Collections',
    description: 'Import Postman collections and environments',
    category: 'Workspace',
  },
  {
    id: 'cmd_zoom_in',
    actionId: 'zoom_in',
    title: 'Zoom In UI',
    description: 'Increase desktop interface scale',
    category: 'View',
    keyLabel: 'Ctrl + +',
  },
  {
    id: 'cmd_zoom_out',
    actionId: 'zoom_out',
    title: 'Zoom Out UI',
    description: 'Decrease desktop interface scale',
    category: 'View',
    keyLabel: 'Ctrl + -',
  },
  {
    id: 'cmd_zoom_reset',
    actionId: 'zoom_reset',
    title: 'Reset UI Zoom',
    description: 'Reset interface zoom to 100%',
    category: 'View',
    keyLabel: 'Ctrl + 0',
  },
  {
    id: 'cmd_logout',
    actionId: 'logout',
    title: 'Sign Out',
    description: 'Log out of current account and return to login',
    category: 'Settings',
  },
];

export type UnifiedPaletteItem =
  | ({
      type: 'endpoint';
      id: string;
    } & CommandPaletteItem)
  | {
      type: 'command';
      id: string;
      actionId: PaletteActionId;
      title: string;
      description: string;
      category?: string;
      keyLabel?: string;
    };

export interface PaletteActionRecord {
  id: string;
  type: 'endpoint' | 'command';
  timestamp: number;
}

export const PALETTE_RECENCY_STORAGE_KEY = 'api_lab_palette_recency';

/**
 * Records an endpoint open or command execution in recency history.
 * Deduplicates by ID, places target at index 0, and caps history size.
 */
export function recordPaletteAction(
  history: PaletteActionRecord[],
  item: { id: string; type: 'endpoint' | 'command' },
  timestamp: number = Date.now(),
  maxHistory: number = 100
): PaletteActionRecord[] {
  const filtered = history.filter((h) => h.id !== item.id);
  const updated: PaletteActionRecord[] = [
    { id: item.id, type: item.type, timestamp },
    ...filtered,
  ];
  return updated.slice(0, maxHistory);
}

/**
 * Loads recorded palette recency from storage.
 */
export function loadPaletteRecency(storage?: Storage): PaletteActionRecord[] {
  try {
    const s = storage || (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!s) return [];
    const raw = s.getItem(PALETTE_RECENCY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PaletteActionRecord =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        (item.type === 'endpoint' || item.type === 'command') &&
        typeof item.timestamp === 'number'
    );
  } catch {
    return [];
  }
}

/**
 * Persists palette recency list to storage.
 */
export function savePaletteRecency(
  records: PaletteActionRecord[],
  storage?: Storage
): void {
  try {
    const s = storage || (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!s) return;
    s.setItem(PALETTE_RECENCY_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // ignore storage exceptions
  }
}

/**
 * Searches executable commands in Command Palette (Ctrl+P).
 * Matches are sorted descending by latest action timestamp.
 */
export function searchCommandsForPalette(
  query: string,
  history: PaletteActionRecord[] = []
): PaletteCommandAction[] {
  const q = query.trim().toLowerCase();
  const keywords = q.split(/\s+/).filter(Boolean);

  const matchedCommands = COMMAND_PALETTE_ACTIONS.filter((action) => {
    if (!q) return true;
    const searchable = `${action.title} ${action.description} ${action.category} ${action.keyLabel || ''}`.toLowerCase();
    return keywords.every((kw) => searchable.includes(kw));
  });

  if (!history || history.length === 0) {
    return matchedCommands;
  }

  const recencyMap = new Map<string, number>();
  for (const h of history) {
    if (h.type === 'command' && !recencyMap.has(h.id)) {
      recencyMap.set(h.id, h.timestamp);
    }
  }

  return matchedCommands
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      timestamp: recencyMap.get(item.id) ?? -1,
    }))
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) {
        return b.timestamp - a.timestamp;
      }
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

/**
 * Searches both executable actions and workspace endpoints in Command Palette.
 * Matches are sorted descending by latest action timestamp.
 */
export function searchUnifiedCommandPalette(
  endpoints: Endpoint[],
  collections: Collection[],
  query: string,
  history: PaletteActionRecord[] = []
): UnifiedPaletteItem[] {
  const matchedCommands: UnifiedPaletteItem[] = searchCommandsForPalette(query, history).map((action) => ({
    type: 'command',
    id: action.id,
    actionId: action.actionId,
    title: action.title,
    description: action.description,
    category: action.category,
    keyLabel: action.keyLabel,
  }));

  const endpointItems: UnifiedPaletteItem[] = searchEndpointsForCommandPalette(
    endpoints,
    collections,
    query,
    history
  ).map((item) => ({
    type: 'endpoint',
    id: item.endpoint.id,
    ...item,
  }));

  const allItems = [...matchedCommands, ...endpointItems];

  if (!history || history.length === 0) {
    return allItems;
  }

  const recencyMap = new Map<string, number>();
  for (const h of history) {
    if (!recencyMap.has(h.id)) {
      recencyMap.set(h.id, h.timestamp);
    }
  }

  return allItems
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      timestamp: recencyMap.get(item.id) ?? -1,
    }))
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) {
        return b.timestamp - a.timestamp;
      }
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

/**
 * Computes wrapped index for keyboard arrow navigation in lists.
 */
export function navigateListIndex(
  currentIndex: number,
  totalCount: number,
  direction: 'up' | 'down'
): number {
  if (totalCount <= 0) return 0;
  if (direction === 'down') {
    return (currentIndex + 1) % totalCount;
  } else {
    return (currentIndex - 1 + totalCount) % totalCount;
  }
}
