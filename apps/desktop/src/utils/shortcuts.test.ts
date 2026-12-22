import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAllShortcuts,
  matchesShortcut,
  getTabNumberFromEvent,
  searchEndpointsForCommandPalette,
  searchCommandsForPalette,
  searchUnifiedCommandPalette,
  navigateListIndex,
  recordPaletteAction,
  loadPaletteRecency,
  savePaletteRecency,
  PALETTE_RECENCY_STORAGE_KEY,
  COMMAND_PALETTE_ACTIONS,
  type PaletteActionRecord,
} from './shortcuts.ts';
import type { Endpoint, Collection } from '@api-lab/api-types';

test('getAllShortcuts: returns registered shortcuts list', () => {
  const shortcuts = getAllShortcuts();
  assert.ok(shortcuts.length >= 5);
  const send = shortcuts.find((s) => s.id === 'send_request');
  assert.ok(send);
  assert.equal(send.keyLabel, 'Ctrl + Enter');
  const save = shortcuts.find((s) => s.id === 'save_endpoint');
  assert.ok(save);
  assert.equal(save.keyLabel, 'Ctrl + S');
  const endpointSearch = shortcuts.find((s) => s.id === 'open_endpoint_search');
  assert.ok(endpointSearch);
  assert.equal(endpointSearch.keyLabel, 'Ctrl + K');
  const commandPalette = shortcuts.find((s) => s.id === 'open_command_palette');
  assert.ok(commandPalette);
  assert.equal(commandPalette.keyLabel, 'Ctrl + P');
  const help = shortcuts.find((s) => s.id === 'open_shortcuts');
  assert.ok(help);
  assert.equal(help.keyLabel, 'Ctrl + /');
  const settings = shortcuts.find((s) => s.id === 'open_settings');
  assert.ok(settings);
  assert.equal(settings.keyLabel, 'Ctrl + ,');
  assert.equal(settings.macKeyLabel, '⌘ + ,');
  const zoomIn = shortcuts.find((s) => s.id === 'zoom_in');
  assert.ok(zoomIn);
  assert.equal(zoomIn.keyLabel, 'Ctrl + +');
  assert.equal(zoomIn.macKeyLabel, '⌘ + +');
  const zoomOut = shortcuts.find((s) => s.id === 'zoom_out');
  assert.ok(zoomOut);
  assert.equal(zoomOut.keyLabel, 'Ctrl + -');
  assert.equal(zoomOut.macKeyLabel, '⌘ + -');
  const zoomReset = shortcuts.find((s) => s.id === 'zoom_reset');
  assert.ok(zoomReset);
  assert.equal(zoomReset.keyLabel, 'Ctrl + 0');
  assert.equal(zoomReset.macKeyLabel, '⌘ + 0');
});

test('matchesShortcut: verifies key combinations across Ctrl and Cmd', () => {
  // send_request: Ctrl+Enter or Cmd+Enter
  assert.equal(matchesShortcut({ key: 'Enter', ctrlKey: true }, 'send_request'), true);
  assert.equal(matchesShortcut({ key: 'Enter', metaKey: true }, 'send_request'), true);
  assert.equal(matchesShortcut({ key: 'Enter' }, 'send_request'), false);
  assert.equal(matchesShortcut({ key: 'a', ctrlKey: true }, 'send_request'), false);

  // save_endpoint: Ctrl+S or Cmd+S (without Shift)
  assert.equal(matchesShortcut({ key: 's', ctrlKey: true }, 'save_endpoint'), true);
  assert.equal(matchesShortcut({ key: 'S', metaKey: true }, 'save_endpoint'), true);
  assert.equal(matchesShortcut({ key: 's', ctrlKey: true, shiftKey: true }, 'save_endpoint'), false);
  assert.equal(matchesShortcut({ key: 's' }, 'save_endpoint'), false);

  // switch_workspace: Ctrl+Shift+S or Cmd+Shift+S
  assert.equal(matchesShortcut({ key: 's', ctrlKey: true, shiftKey: true }, 'switch_workspace'), true);
  assert.equal(matchesShortcut({ key: 'S', metaKey: true, shiftKey: true }, 'switch_workspace'), true);
  assert.equal(matchesShortcut({ key: 's', ctrlKey: true }, 'switch_workspace'), false);

  // open_endpoint_search: Ctrl+K or Cmd+K
  assert.equal(matchesShortcut({ key: 'k', ctrlKey: true }, 'open_endpoint_search'), true);
  assert.equal(matchesShortcut({ key: 'K', metaKey: true }, 'open_endpoint_search'), true);
  assert.equal(matchesShortcut({ key: 'k' }, 'open_endpoint_search'), false);
  // open_command backward compatibility
  assert.equal(matchesShortcut({ key: 'k', ctrlKey: true }, 'open_command'), true);

  // open_command_palette: Ctrl+P or Cmd+P
  assert.equal(matchesShortcut({ key: 'p', ctrlKey: true }, 'open_command_palette'), true);
  assert.equal(matchesShortcut({ key: 'P', metaKey: true }, 'open_command_palette'), true);
  assert.equal(matchesShortcut({ key: 'p' }, 'open_command_palette'), false);

  // open_shortcuts: Ctrl+/ or Cmd+/ or Ctrl+?
  assert.equal(matchesShortcut({ key: '/', ctrlKey: true }, 'open_shortcuts'), true);
  assert.equal(matchesShortcut({ key: '?', metaKey: true }, 'open_shortcuts'), true);
  assert.equal(matchesShortcut({ key: '/' }, 'open_shortcuts'), false);

  // open_environment: Ctrl+E or Cmd+E
  assert.equal(matchesShortcut({ key: 'e', ctrlKey: true }, 'open_environment'), true);
  assert.equal(matchesShortcut({ key: 'E', metaKey: true }, 'open_environment'), true);

  // open_settings: Ctrl+, or Cmd+,
  assert.equal(matchesShortcut({ key: ',', ctrlKey: true }, 'open_settings'), true);
  assert.equal(matchesShortcut({ key: ',', metaKey: true }, 'open_settings'), true);
  assert.equal(matchesShortcut({ key: ',' }, 'open_settings'), false);
  assert.equal(matchesShortcut({ key: ',', ctrlKey: true, shiftKey: true }, 'open_settings'), false);
  assert.equal(matchesShortcut({ key: ',', ctrlKey: true, altKey: true }, 'open_settings'), false);

  // close_tab: Ctrl+W or Cmd+W (without Shift or Alt)
  assert.equal(matchesShortcut({ key: 'w', ctrlKey: true }, 'close_tab'), true);
  assert.equal(matchesShortcut({ key: 'W', metaKey: true }, 'close_tab'), true);
  assert.equal(matchesShortcut({ key: 'w', ctrlKey: true, shiftKey: true }, 'close_tab'), false);

  // close_other_tabs: Ctrl+Alt+T or Cmd+Alt+T
  assert.equal(matchesShortcut({ key: 't', ctrlKey: true, altKey: true }, 'close_other_tabs'), true);
  assert.equal(matchesShortcut({ key: 'T', metaKey: true, altKey: true }, 'close_other_tabs'), true);
  assert.equal(matchesShortcut({ key: 't', ctrlKey: true }, 'close_other_tabs'), false);

  // close_all_tabs: Ctrl+Shift+W or Cmd+Shift+W
  assert.equal(matchesShortcut({ key: 'w', ctrlKey: true, shiftKey: true }, 'close_all_tabs'), true);
  assert.equal(matchesShortcut({ key: 'W', metaKey: true, shiftKey: true }, 'close_all_tabs'), true);
  assert.equal(matchesShortcut({ key: 'w', ctrlKey: true }, 'close_all_tabs'), false);

  // escape
  assert.equal(matchesShortcut({ key: 'Escape' }, 'escape'), true);
  assert.equal(matchesShortcut({ key: 'Enter' }, 'escape'), false);

  // prev_tab / next_tab
  assert.equal(matchesShortcut({ key: '[', ctrlKey: true }, 'prev_tab'), true);
  assert.equal(matchesShortcut({ key: '[', metaKey: true }, 'prev_tab'), true);
  assert.equal(matchesShortcut({ key: '[', ctrlKey: true, shiftKey: true }, 'prev_tab'), false);
  assert.equal(matchesShortcut({ key: ']', ctrlKey: true }, 'next_tab'), true);
  assert.equal(matchesShortcut({ key: ']', metaKey: true }, 'next_tab'), true);
  assert.equal(matchesShortcut({ key: ']', ctrlKey: true, altKey: true }, 'next_tab'), false);

  // zoom_in / zoom_out / zoom_reset
  assert.equal(matchesShortcut({ key: '+', ctrlKey: true }, 'zoom_in'), true);
  assert.equal(matchesShortcut({ key: '=', metaKey: true }, 'zoom_in'), true);
  assert.equal(matchesShortcut({ key: '+', ctrlKey: true, altKey: true }, 'zoom_in'), false);
  assert.equal(matchesShortcut({ key: '-', ctrlKey: true }, 'zoom_out'), true);
  assert.equal(matchesShortcut({ key: '_', metaKey: true }, 'zoom_out'), true);
  assert.equal(matchesShortcut({ key: '-', ctrlKey: true, altKey: true }, 'zoom_out'), false);
  assert.equal(matchesShortcut({ key: '0', ctrlKey: true }, 'zoom_reset'), true);
  assert.equal(matchesShortcut({ key: '0', metaKey: true }, 'zoom_reset'), true);
  assert.equal(matchesShortcut({ key: '0', ctrlKey: true, altKey: true }, 'zoom_reset'), false);
});

test('getTabNumberFromEvent: parses 1-9 to 0-based tab index', () => {
  assert.equal(getTabNumberFromEvent({ key: '1', ctrlKey: true }), 0);
  assert.equal(getTabNumberFromEvent({ key: '2', ctrlKey: true }), 1);
  assert.equal(getTabNumberFromEvent({ key: '9', metaKey: true }), 8);
  assert.equal(getTabNumberFromEvent({ key: '0', ctrlKey: true }), null);
  assert.equal(getTabNumberFromEvent({ key: '1' }), null);
  assert.equal(getTabNumberFromEvent({ key: '1', ctrlKey: true, shiftKey: true }), null);
  assert.equal(getTabNumberFromEvent({ key: 'a', ctrlKey: true }), null);
});

test('searchEndpointsForCommandPalette: searches across names, methods, services, collections', () => {
  const collections: Collection[] = [
    { id: 'c1', workspace_id: 'w1', name: 'Users API', sort_order: 0, created_at: '', updated_at: '' },
    { id: 'c2', workspace_id: 'w1', name: 'Billing gRPC', sort_order: 1, created_at: '', updated_at: '' },
  ];

  const endpoints: Endpoint[] = [
    {
      id: 'e1',
      collection_id: 'c1',
      name: 'Get User Profile',
      protocol: 'http',
      config: { method: 'GET', url: 'https://api.example.com/users/123' },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'e2',
      collection_id: 'c1',
      name: 'Create User',
      protocol: 'http',
      config: { method: 'POST', url: 'https://api.example.com/users' },
      sort_order: 1,
      version: 1,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'e3',
      collection_id: 'c2',
      name: 'ProcessInvoice',
      protocol: 'grpc',
      config: {
        server_address: 'localhost:50051',
        service: 'billing.InvoiceService',
        method: 'ProcessInvoice',
        stream_type: 'unary',
      },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'e4',
      collection_id: 'c2',
      name: 'LiveTransactions',
      protocol: 'grpc',
      config: {
        server_address: 'localhost:50051',
        service: 'billing.InvoiceService',
        method: 'LiveTransactions',
        stream_type: 'bidi_stream',
      },
      sort_order: 1,
      version: 1,
      created_at: '',
      updated_at: '',
    },
  ];

  // 1. Empty query returns all 4
  const all = searchEndpointsForCommandPalette(endpoints, collections, '');
  assert.equal(all.length, 4);
  assert.equal(all[0].collectionName, 'Users API');
  assert.equal(all[0].methodLabel, 'GET');
  assert.equal(all[2].collectionName, 'Billing gRPC');
  assert.equal(all[3].methodLabel, 'STREAM');

  const fixEndpoint: Endpoint = {
    id: 'e5',
    collection_id: 'c2',
    name: 'Order Session',
    protocol: 'fix',
    config: {
      host: 'fix.example.com',
      port: '9876',
      sender_comp_id: 'CLIENT',
      target_comp_id: 'BROKER',
    },
    sort_order: 2,
    version: 1,
    created_at: '',
    updated_at: '',
  };
  const fixItems = searchEndpointsForCommandPalette(
    [fixEndpoint],
    collections,
    'BROKER'
  );
  assert.equal(fixItems.length, 1);
  assert.equal(fixItems[0].methodLabel, 'FIX');
  assert.match(fixItems[0].urlOrService, /fix\.example\.com:9876/);

  // 2. Search by endpoint name substring
  const byName = searchEndpointsForCommandPalette(endpoints, collections, 'Profile');
  assert.equal(byName.length, 1);
  assert.equal(byName[0].endpoint.id, 'e1');

  // 3. Search by HTTP method
  const byMethod = searchEndpointsForCommandPalette(endpoints, collections, 'POST');
  assert.equal(byMethod.length, 1);
  assert.equal(byMethod[0].endpoint.name, 'Create User');

  // 4. Search by gRPC service
  const byService = searchEndpointsForCommandPalette(endpoints, collections, 'InvoiceService');
  assert.equal(byService.length, 2);

  // 5. Search by collection name
  const byColl = searchEndpointsForCommandPalette(endpoints, collections, 'Billing');
  assert.equal(byColl.length, 2);

  // 6. Multi-keyword search across fields (e.g. collection + method: "billing invoice")
  const multiKeyword = searchEndpointsForCommandPalette(endpoints, collections, 'billing invoice');
  assert.equal(multiKeyword.length, 2);

  // 7. Multi-keyword in name (e.g. "create user" or "user create")
  const multiName = searchEndpointsForCommandPalette(endpoints, collections, 'user create');
  assert.equal(multiName.length, 1);
  assert.equal(multiName[0].endpoint.name, 'Create User');

  // 8. Multi-keyword across method + URL ("post users")
  const multiMethodUrl = searchEndpointsForCommandPalette(endpoints, collections, 'post users');
  assert.equal(multiMethodUrl.length, 1);
  assert.equal(multiMethodUrl[0].endpoint.id, 'e2');

  // 9. Extra whitespace between keywords
  const whitespaceMatch = searchEndpointsForCommandPalette(endpoints, collections, '   users   profile   ');
  assert.equal(whitespaceMatch.length, 1);
  assert.equal(whitespaceMatch[0].endpoint.id, 'e1');

  // 10. Multi-keyword with one non-matching term returns 0 (AND behavior like SQL)
  const partialMiss = searchEndpointsForCommandPalette(endpoints, collections, 'user nonexistingkeyword');
  assert.equal(partialMiss.length, 0);

  // 11. No matches
  const none = searchEndpointsForCommandPalette(endpoints, collections, 'NonExistentMethod');
  assert.equal(none.length, 0);
});

test('searchUnifiedCommandPalette: finds both commands and endpoints in Ctrl+K', () => {
  const collections: Collection[] = [
    { id: 'c1', workspace_id: 'w1', name: 'Auth API', sort_order: 0, created_at: '', updated_at: '' },
  ];
  const endpoints: Endpoint[] = [
    {
      id: 'e1',
      collection_id: 'c1',
      name: 'Manager Login',
      protocol: 'http',
      config: { method: 'POST', url: '/auth/manager/login' },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
  ];

  // 1. Search "close tab" finds Close Tab command
  const res1 = searchUnifiedCommandPalette(endpoints, collections, 'close tab');
  assert.ok(res1.length >= 1);
  assert.equal(res1[0].type, 'command');
  if (res1[0].type === 'command') {
    assert.equal(res1[0].actionId, 'close_tab');
  }

  // 2. Search "close other" finds Close All Other Tabs command
  const res2 = searchUnifiedCommandPalette(endpoints, collections, 'close other');
  assert.ok(res2.length >= 1);
  assert.equal(res2[0].type, 'command');
  if (res2[0].type === 'command') {
    assert.equal(res2[0].actionId, 'close_other_tabs');
  }

  // 3. Search "close all" finds Close All Tabs command
  const res3 = searchUnifiedCommandPalette(endpoints, collections, 'close all');
  assert.ok(res3.length >= 1);
  const foundCloseAll = res3.find(
    (item) => item.type === 'command' && item.actionId === 'close_all_tabs'
  );
  assert.ok(foundCloseAll);

  // 4. Search "manager login" finds endpoint
  const res4 = searchUnifiedCommandPalette(endpoints, collections, 'manager login');
  assert.equal(res4.length, 1);
  assert.equal(res4[0].type, 'endpoint');
  if (res4[0].type === 'endpoint') {
    assert.equal(res4[0].endpoint.name, 'Manager Login');
  }

  // 5. Search "switch workspace" finds switch workspace command
  const resSwitch = searchUnifiedCommandPalette(endpoints, collections, 'switch workspace');
  assert.equal(resSwitch.length, 1);
  assert.equal(resSwitch[0].type, 'command');
  if (resSwitch[0].type === 'command') {
    assert.equal(resSwitch[0].actionId, 'switch_workspace');
  }

  // 6. Empty search returns commands plus endpoints
  const all = searchUnifiedCommandPalette(endpoints, collections, '');
  assert.ok(all.length >= 5);
});

test('searchCommandsForPalette: filters commands by title, category, and handles shortcuts', () => {
  // 1. Search by title
  const closeTabs = searchCommandsForPalette('close tab');
  assert.ok(closeTabs.length >= 1);
  assert.equal(closeTabs[0].actionId, 'close_tab');
  assert.equal(closeTabs[0].keyLabel, 'Ctrl + W');

  // 2. Command without shortcut
  const themeCmd = searchCommandsForPalette('theme');
  assert.ok(themeCmd.length >= 1);
  assert.equal(themeCmd[0].actionId, 'open_theme_picker');
  assert.equal(themeCmd[0].keyLabel, undefined);

  // 3. Command by category
  const viewCmds = searchCommandsForPalette('view');
  assert.ok(viewCmds.length >= 2);
  assert.ok(viewCmds.some((c) => c.actionId === 'zoom_in'));
  assert.ok(viewCmds.some((c) => c.actionId === 'open_theme_picker'));

  // 4. Empty search returns all registered commands
  const allCmds = searchCommandsForPalette('');
  assert.ok(allCmds.length >= 10);

  // 5. Recency ordering
  const history: PaletteActionRecord[] = [
    { id: 'cmd_open_settings', type: 'command', timestamp: 2000 },
    { id: 'cmd_close_tab', type: 'command', timestamp: 1000 },
  ];
  const sorted = searchCommandsForPalette('', history);
  assert.equal(sorted[0].id, 'cmd_open_settings');
  assert.equal(sorted[1].id, 'cmd_close_tab');
});

test('navigateListIndex: wraps correctly for up and down arrow keys', () => {
  // Down
  assert.equal(navigateListIndex(0, 3, 'down'), 1);
  assert.equal(navigateListIndex(1, 3, 'down'), 2);
  assert.equal(navigateListIndex(2, 3, 'down'), 0); // wrap to top

  // Up
  assert.equal(navigateListIndex(2, 3, 'up'), 1);
  assert.equal(navigateListIndex(1, 3, 'up'), 0);
  assert.equal(navigateListIndex(0, 3, 'up'), 2); // wrap to bottom

  // Empty
  assert.equal(navigateListIndex(0, 0, 'down'), 0);
});

test('recordPaletteAction: deduplicates and places most recent action at index 0', () => {
  const initial: PaletteActionRecord[] = [
    { id: 'ep1', type: 'endpoint', timestamp: 100 },
    { id: 'cmd_close_tab', type: 'command', timestamp: 200 },
  ];

  // 1. Add new action
  const updated1 = recordPaletteAction(initial, { id: 'ep2', type: 'endpoint' }, 300);
  assert.equal(updated1.length, 3);
  assert.equal(updated1[0].id, 'ep2');
  assert.equal(updated1[0].timestamp, 300);

  // 2. Re-trigger existing action (moves to top with updated timestamp, no duplicates)
  const updated2 = recordPaletteAction(updated1, { id: 'ep1', type: 'endpoint' }, 400);
  assert.equal(updated2.length, 3);
  assert.equal(updated2[0].id, 'ep1');
  assert.equal(updated2[0].timestamp, 400);
  assert.equal(updated2[1].id, 'ep2');
  assert.equal(updated2[2].id, 'cmd_close_tab');

  // 3. Respects max history size
  const capped = recordPaletteAction(updated2, { id: 'ep3', type: 'endpoint' }, 500, 2);
  assert.equal(capped.length, 2);
  assert.equal(capped[0].id, 'ep3');
  assert.equal(capped[1].id, 'ep1');
});

test('loadPaletteRecency and savePaletteRecency: roundtrips through storage mock', () => {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
    key: (index) => Array.from(store.keys())[index] ?? null,
    length: store.size,
  };

  assert.deepEqual(loadPaletteRecency(mockStorage), []);

  const history: PaletteActionRecord[] = [
    { id: 'ep_test', type: 'endpoint', timestamp: 12345 },
    { id: 'cmd_close_tab', type: 'command', timestamp: 12340 },
  ];
  savePaletteRecency(history, mockStorage);

  const loaded = loadPaletteRecency(mockStorage);
  assert.deepEqual(loaded, history);
});

test('searchUnifiedCommandPalette: sorts items descending by latest action timestamp', () => {
  const collections: Collection[] = [
    { id: 'c1', workspace_id: 'w1', name: 'Users', sort_order: 0, created_at: '', updated_at: '' },
  ];
  const endpoints: Endpoint[] = [
    {
      id: 'ep1',
      collection_id: 'c1',
      name: 'List Users',
      protocol: 'http',
      config: { method: 'GET', url: '/users' },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'ep2',
      collection_id: 'c1',
      name: 'Create User',
      protocol: 'http',
      config: { method: 'POST', url: '/users' },
      sort_order: 1,
      version: 1,
      created_at: '',
      updated_at: '',
    },
  ];

  // Action history: ep2 opened at t=100, cmd_close_all_tabs executed at t=300, ep1 opened at t=200
  const history: PaletteActionRecord[] = [
    { id: 'cmd_close_all_tabs', type: 'command', timestamp: 300 },
    { id: 'ep1', type: 'endpoint', timestamp: 200 },
    { id: 'ep2', type: 'endpoint', timestamp: 100 },
  ];

  const results = searchUnifiedCommandPalette(endpoints, collections, '', history);

  // Expected top 3 ordered by descending timestamp:
  // 1. cmd_close_all_tabs (300)
  // 2. ep1 (200)
  // 3. ep2 (100)
  // 4. other commands that had no actions (cmd_close_tab, cmd_close_other_tabs)
  assert.equal(results[0].id, 'cmd_close_all_tabs');
  assert.equal(results[1].id, 'ep1');
  assert.equal(results[2].id, 'ep2');

  // When filtered by query "user":
  const userResults = searchUnifiedCommandPalette(endpoints, collections, 'user', history);
  assert.equal(userResults.length, 2);
  assert.equal(userResults[0].id, 'ep1'); // ep1 timestamp 200 > ep2 timestamp 100
  assert.equal(userResults[1].id, 'ep2');

  // searchEndpointsForCommandPalette with history
  const epResults = searchEndpointsForCommandPalette(endpoints, collections, '', history);
  assert.equal(epResults[0].endpoint.id, 'ep1');
  assert.equal(epResults[1].endpoint.id, 'ep2');
});

test('searchEndpointsForCommandPalette: resolves parent folder hierarchy, collection type, and matches folder queries', () => {
  const collections: Collection[] = [
    { id: 'c1', workspace_id: 'w1', name: 'NuTrade HTTP', sort_order: 0, created_at: '', updated_at: '' },
  ];
  const endpoints = [
    {
      id: 'ep_mgr',
      collection_id: 'c1',
      collection_name: 'NuTrade HTTP',
      collection_type: 'swagger' as const,
      folder_id: 'f2',
      folder_path: ['Manager', 'Sessions'],
      name: 'RevokeAll',
      protocol: 'http' as const,
      config: { method: 'POST', url: 'http://localhost/manager/api/v1/sessions/revoke-all' },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'ep_cli',
      collection_id: 'c1',
      collection_name: 'NuTrade HTTP',
      collection_type: 'normal' as const,
      folder_id: 'f3',
      folder_path: ['Client', 'Profile'],
      name: 'RevokeAll',
      protocol: 'http' as const,
      config: { method: 'POST', url: 'http://localhost/client/api/v1/profile/revoke-all' },
      sort_order: 1,
      version: 1,
      created_at: '',
      updated_at: '',
    },
  ];

  const results = searchEndpointsForCommandPalette(endpoints, collections, 'sessions revokeall');
  assert.equal(results.length, 1);
  assert.equal(results[0].endpoint.id, 'ep_mgr');
  assert.deepEqual(results[0].folderPath, ['Manager', 'Sessions']);
  assert.equal(results[0].breadcrumb, 'NuTrade HTTP / Manager / Sessions');
  assert.equal(results[0].collectionType, 'swagger');
});

test('toggle_sidebar: registered shortcut, Ctrl/Cmd+B matching, palette action', () => {
  const def = getAllShortcuts().find((s) => s.id === 'toggle_sidebar');
  assert.ok(def);
  assert.equal(def.keyLabel, 'Ctrl + B');
  assert.equal(def.macKeyLabel, '⌘ + B');

  assert.equal(matchesShortcut({ key: 'b', ctrlKey: true }, 'toggle_sidebar'), true);
  assert.equal(matchesShortcut({ key: 'b', metaKey: true }, 'toggle_sidebar'), true);
  assert.equal(matchesShortcut({ key: 'B', ctrlKey: true }, 'toggle_sidebar'), true);
  assert.equal(matchesShortcut({ key: 'b' }, 'toggle_sidebar'), false);
  assert.equal(matchesShortcut({ key: 'b', ctrlKey: true, shiftKey: true }, 'toggle_sidebar'), false);
  assert.equal(matchesShortcut({ key: 'b', ctrlKey: true, altKey: true }, 'toggle_sidebar'), false);

  // Ctrl+B must not collide with any other registered shortcut
  const others = getAllShortcuts().filter((s) => s.id !== 'toggle_sidebar');
  for (const other of others) {
    assert.equal(matchesShortcut({ key: 'b', ctrlKey: true }, other.id), false, other.id);
    assert.equal(matchesShortcut({ key: 'b', metaKey: true }, other.id), false, other.id);
  }

  const palette = COMMAND_PALETTE_ACTIONS.find((a) => a.actionId === 'toggle_sidebar');
  assert.ok(palette);
  assert.equal(palette.keyLabel, 'Ctrl + B');
});

test('groupShortcuts: groups every shortcut by category in fixed order', async () => {
  const { groupShortcuts } = await import('./shortcuts.ts');
  const groups = groupShortcuts(getAllShortcuts());
  assert.deepEqual(groups.map((g) => g.category), ['Request', 'Navigation', 'General']);
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  assert.equal(total, getAllShortcuts().length);
});

test('groupShortcuts: filters by description and key label, drops empty groups', async () => {
  const { groupShortcuts } = await import('./shortcuts.ts');
  const byKey = groupShortcuts(getAllShortcuts(), 'ctrl + k');
  assert.equal(byKey.length, 1);
  assert.equal(byKey[0].items.length, 1);
  assert.equal(byKey[0].items[0].id, 'open_endpoint_search');
  const byWords = groupShortcuts(getAllShortcuts(), 'zoom reset');
  assert.deepEqual(byWords.flatMap((g) => g.items.map((i) => i.id)), ['zoom_reset']);
  assert.deepEqual(groupShortcuts(getAllShortcuts(), 'nothing-matches-this'), []);
});

test('groupShortcuts: unknown categories are kept after known ones', async () => {
  const { groupShortcuts } = await import('./shortcuts.ts');
  const custom = [
    { id: 'x', keyLabel: 'X', macKeyLabel: 'X', description: 'x', category: 'Zeta' as never },
    { id: 'y', keyLabel: 'Y', macKeyLabel: 'Y', description: 'y', category: 'General' as const },
  ];
  assert.deepEqual(groupShortcuts(custom).map((g) => g.category), ['General', 'Zeta']);
});

test('command palette: all three system tabs are reachable by name', () => {
  const ids = (q: string) => searchCommandsForPalette(q).map((a) => a.actionId);
  assert.ok(ids('workspaces').includes('open_workspaces'));
  assert.ok(ids('environments').includes('open_environment'));
  assert.ok(ids('variables').includes('open_environment'));
  assert.ok(ids('app settings').includes('open_settings'));
});

test('matchesShortcut: open_devtools via Ctrl+Shift+I, Cmd+Alt+I and F12', () => {
  assert.equal(matchesShortcut({ key: 'I', ctrlKey: true, shiftKey: true }, 'open_devtools'), true);
  assert.equal(matchesShortcut({ key: 'i', ctrlKey: true, shiftKey: true }, 'open_devtools'), true);
  assert.equal(matchesShortcut({ key: 'i', metaKey: true, altKey: true }, 'open_devtools'), true);
  assert.equal(matchesShortcut({ key: 'F12' }, 'open_devtools'), true);
  assert.equal(matchesShortcut({ key: 'i', ctrlKey: true }, 'open_devtools'), false);
  assert.equal(matchesShortcut({ key: 'I', shiftKey: true }, 'open_devtools'), false);
  assert.equal(matchesShortcut({ key: 'I', ctrlKey: true, shiftKey: true, altKey: true }, 'open_devtools'), false);
});

test('matchesShortcut: move tab left / right', () => {
  const chord = { ctrlKey: true, shiftKey: true };
  assert.equal(matchesShortcut({ key: 'PageUp', ...chord }, 'move_tab_left'), true);
  assert.equal(matchesShortcut({ key: 'PageDown', ...chord }, 'move_tab_right'), true);
  assert.equal(matchesShortcut({ key: 'PageDown', metaKey: true, shiftKey: true }, 'move_tab_right'), true);
  assert.equal(matchesShortcut({ key: 'PageDown', ...chord }, 'move_tab_left'), false);
  assert.equal(matchesShortcut({ key: 'PageUp', ctrlKey: true }, 'move_tab_left'), false);
  assert.equal(matchesShortcut({ key: 'PageUp', ...chord, altKey: true }, 'move_tab_left'), false);
  for (const id of ['move_tab_left', 'move_tab_right']) {
    assert.ok(getAllShortcuts().some((s) => s.id === id));
  }
});
