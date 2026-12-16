/**
 * Phase 1 MCP tools: read workspaces, collections, endpoints, environments and logs, plus
 * switching the active workspace/environment (pure: every effect goes through {@link ReadToolDeps}).
 * Everything returned passes through `mcpRedact.ts`.
 */

import type {
  Collection,
  CollectionFolder,
  CollectionSettings,
  Endpoint,
  Environment,
  VariableResponse,
  WorkspaceEndpointSummary,
  WorkspaceOverview,
  WorkspaceSummary,
} from '@api-lab/api-types';
import { buildFolderTree, type FolderTreeNode } from './folderTree.ts';
import { mergeFolderSettings } from './folderSettings.ts';
import { MASKED, redactForMcp, shouldMaskVariable } from './mcpRedact.ts';
import { redactText } from './redact.ts';
import { defineTool, type McpToolDefinition } from './mcpTools.ts';

export interface ReadToolDeps {
  /** GET against the API server as the signed-in user (`apiRequest`). */
  get: <T>(path: string) => Promise<T>;
  isSignedIn: () => boolean;
  getWorkspaces: () => WorkspaceSummary[];
  getActiveWorkspaceId: () => string | null;
  getActiveEnvironmentId: () => string | null;
  setActiveWorkspace: (id: string) => void;
  setActiveEnvironment: (id: string | null) => void;
  /** Newest lines of the desktop log (already redacted when written). */
  readLogTail: (lines: number) => Promise<string[]>;
}

export interface EndpointSummary {
  id: string;
  name: string;
  protocol: string;
  /** HTTP method, gRPC `Service/Method`, or `FIX`. */
  method: string | null;
  /** URL, gRPC server address or FIX host:port. */
  target: string | null;
  collection_id: string;
  folder_id: string | null;
}

const enc = encodeURIComponent;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function summarizeEndpoint(ep: Pick<Endpoint, 'id' | 'name' | 'protocol' | 'config' | 'collection_id' | 'folder_id'>): EndpointSummary {
  const config = (ep.config ?? {}) as Record<string, unknown>;
  let method: string | null = null;
  let target: string | null = null;
  if (ep.protocol === 'grpc') {
    const service = str(config.service);
    const rpc = str(config.method);
    method = service && rpc ? `${service}/${rpc}` : rpc ?? service;
    target = str(config.server_address);
  } else if (ep.protocol === 'fix') {
    method = 'FIX';
    const host = str(config.host);
    target = host ? (config.port ? `${host}:${String(config.port)}` : host) : null;
  } else {
    method = str(config.method)?.toUpperCase() ?? 'GET';
    target = str(config.url);
  }
  return {
    id: ep.id,
    name: ep.name,
    protocol: ep.protocol,
    method,
    target: target ? redactText(target) : null,
    collection_id: ep.collection_id,
    folder_id: ep.folder_id ?? null,
  };
}

interface TreeFolderOut {
  id: string;
  name: string;
  folders: TreeFolderOut[];
  endpoints: Omit<EndpointSummary, 'collection_id' | 'folder_id'>[];
  truncated?: true;
  subfolders_omitted?: number;
}

function shortEndpoint(ep: Endpoint): Omit<EndpointSummary, 'collection_id' | 'folder_id'> {
  const { collection_id: _c, folder_id: _f, ...rest } = summarizeEndpoint(ep);
  return rest;
}

function treeFolder(node: FolderTreeNode, depthLeft: number): TreeFolderOut {
  const cut = depthLeft <= 0 && node.children.length > 0;
  return {
    id: node.folder.id,
    name: node.folder.name,
    folders: depthLeft > 0 ? node.children.map((child) => treeFolder(child, depthLeft - 1)) : [],
    endpoints: depthLeft >= 0 ? node.endpoints.map(shortEndpoint) : [],
    // Deeper folders exist: read them with get_collection_tree and a larger depth.
    ...(cut ? { truncated: true, subfolders_omitted: node.children.length } : {}),
  };
}

/** Lower-cased tokens that must all appear somewhere in the haystack. */
export function matchesQuery(haystack: string, query: string): boolean {
  const text = haystack.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => text.includes(token));
}

/** Ranks name hits above url/path hits; ties keep server order. */
function searchScore(ep: WorkspaceEndpointSummary, summary: EndpointSummary, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const name = ep.name.toLowerCase();
  if (name === q) return 3;
  if (name.includes(q)) return 2;
  if ((summary.target ?? '').toLowerCase().includes(q)) return 1;
  return 0;
}

export function createReadTools(deps: ReadToolDeps): McpToolDefinition[] {
  const requireSignIn = () => {
    if (!deps.isSignedIn()) throw new Error('Not signed in. Sign in to API Lab, then retry.');
  };
  const workspaceId = (explicit: unknown): string => {
    requireSignIn();
    const id = typeof explicit === 'string' && explicit ? explicit : deps.getActiveWorkspaceId();
    if (!id) throw new Error('No active workspace. Pick one in API Lab or pass workspace_id (see list_workspaces).');
    return id;
  };
  const environmentId = (explicit: unknown): string => {
    requireSignIn();
    const id = typeof explicit === 'string' && explicit ? explicit : deps.getActiveEnvironmentId();
    if (!id) throw new Error('No active environment. Pass environment_id (see list_environments).');
    return id;
  };

  const workspaceArg = {
    workspace_id: { type: 'string', description: 'Workspace id. Defaults to the active workspace.' },
  };

  return [
    defineTool<Record<string, never>>({
      name: 'list_workspaces',
      title: 'List workspaces',
      description: 'Workspaces you belong to, with your role, item counts and which one is active.',
      tier: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        requireSignIn();
        const active = deps.getActiveWorkspaceId();
        const overviews = await deps.get<WorkspaceOverview[]>('/workspaces/overview');
        return {
          workspaces: overviews.map((w) => ({
            id: w.id,
            name: w.name,
            role: w.role,
            active: w.id === active,
            member_count: w.member_count,
            collection_count: w.collection_count,
            endpoint_count: w.endpoint_count,
            workflow_count: w.workflow_count,
            environment_count: w.environment_count,
            last_activity_at: w.last_activity_at,
          })),
        };
      },
    }),

    defineTool<{ workspace_id: string }>({
      name: 'set_active_workspace',
      title: 'Switch workspace',
      description: 'Makes a workspace active in the API Lab window. Other tools then default to it.',
      tier: 'ui',
      inputSchema: {
        type: 'object',
        properties: { workspace_id: { type: 'string', description: 'Workspace id from list_workspaces.' } },
        required: ['workspace_id'],
        additionalProperties: false,
      },
      handler: ({ workspace_id }) => {
        requireSignIn();
        const ws = deps.getWorkspaces().find((w) => w.id === workspace_id);
        if (!ws) throw new Error(`Unknown workspace: ${workspace_id}. See list_workspaces.`);
        deps.setActiveWorkspace(ws.id);
        return { active_workspace: { id: ws.id, name: ws.name, role: ws.role } };
      },
    }),

    defineTool<{ workspace_id?: string }>({
      name: 'list_collections',
      title: 'List collections',
      description: 'Collections in a workspace. Use get_collection_tree to see folders and endpoints.',
      tier: 'read',
      inputSchema: { type: 'object', properties: workspaceArg, additionalProperties: false },
      handler: async (args) => {
        const ws = workspaceId(args.workspace_id);
        const collections = await deps.get<Array<Collection & { collection_type?: string }>>(
          `/workspaces/${enc(ws)}/collections`
        );
        return {
          workspace_id: ws,
          collections: [...collections]
            .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
            .map((c) => ({
              id: c.id,
              name: c.name,
              type: c.collection_type ?? null,
              description: c.settings?.description ?? null,
              auth_type: c.settings?.auth?.auth_type ?? null,
              updated_at: c.updated_at,
            })),
        };
      },
    }),

    defineTool<{ collection_id: string; depth?: number }>({
      name: 'get_collection_tree',
      title: 'Get collection tree',
      description:
        'Folders and endpoints of one collection as a tree. Each endpoint shows protocol, method and URL ' +
        '(gRPC: Service/Method and server; FIX: host). Use get_endpoint for the full definition.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          depth: { type: 'integer', description: 'Folder levels to include (default 20).' },
        },
        required: ['collection_id'],
        additionalProperties: false,
      },
      handler: async ({ collection_id, depth }) => {
        requireSignIn();
        const id = enc(collection_id);
        const [collection, folders, endpoints] = await Promise.all([
          deps.get<Collection>(`/collections/${id}`),
          deps.get<CollectionFolder[]>(`/collections/${id}/folders`),
          deps.get<Endpoint[]>(`/collections/${id}/endpoints`),
        ]);
        const tree = buildFolderTree(folders, endpoints);
        const levels = Math.max(0, Math.min(depth ?? 20, 50));
        return {
          collection: { id: collection.id, name: collection.name },
          endpoint_count: endpoints.length,
          folder_count: folders.length,
          endpoints: tree.rootEndpoints.map(shortEndpoint),
          folders: tree.rootFolders.map((node) => treeFolder(node, levels - 1)),
        };
      },
    }),

    defineTool<{ query?: string; protocol?: string; method?: string; collection_id?: string; limit?: number; workspace_id?: string }>({
      name: 'search_endpoints',
      title: 'Search endpoints',
      description:
        'Finds endpoints across the workspace by words in their name, URL, collection or folder path. ' +
        'Every word must match. Filter by protocol (http, grpc, fix), HTTP method or collection.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words to match, e.g. "orders create".' },
          protocol: { type: 'string', enum: ['http', 'grpc', 'fix'] },
          method: { type: 'string', description: 'HTTP method, e.g. POST.' },
          collection_id: { type: 'string' },
          limit: { type: 'integer', description: 'Max results (default 25, max 200).' },
          ...workspaceArg,
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const ws = workspaceId(args.workspace_id);
        const all = await deps.get<WorkspaceEndpointSummary[]>(`/workspaces/${enc(ws)}/endpoints`);
        const query = args.query?.trim() ?? '';
        const method = args.method?.trim().toUpperCase();
        const limit = Math.max(1, Math.min(args.limit ?? 25, 200));
        const hits = all
          .map((ep) => ({ ep, summary: summarizeEndpoint(ep) }))
          .filter(({ ep, summary }) => {
            if (args.protocol && ep.protocol !== args.protocol) return false;
            if (args.collection_id && ep.collection_id !== args.collection_id) return false;
            if (method && summary.method?.toUpperCase() !== method) return false;
            if (!query) return true;
            const haystack = [ep.name, summary.method, summary.target, ep.collection_name, ...(ep.folder_path ?? [])]
              .filter(Boolean)
              .join(' ');
            return matchesQuery(haystack, query);
          })
          .map((hit, index) => ({ ...hit, index, score: searchScore(hit.ep, hit.summary, query) }))
          .sort((a, b) => b.score - a.score || a.index - b.index);
        return {
          total: hits.length,
          truncated: hits.length > limit,
          endpoints: hits.slice(0, limit).map(({ ep, summary }) => ({
            ...summary,
            collection_name: ep.collection_name,
            folder_path: ep.folder_path ?? [],
          })),
        };
      },
    }),

    defineTool<{ endpoint_id: string }>({
      name: 'get_endpoint',
      title: 'Get endpoint',
      description:
        'Full saved definition of one endpoint: URL, method, headers, query, body, auth, scripts and ' +
        'gRPC/FIX settings. Secrets are redacted; {{variable}} references are kept.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: { endpoint_id: { type: 'string' } },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async ({ endpoint_id }) => {
        requireSignIn();
        const ep = await deps.get<Endpoint>(`/endpoints/${enc(endpoint_id)}`);
        return {
          ...summarizeEndpoint(ep),
          version: ep.version,
          updated_at: ep.updated_at,
          config: redactForMcp(ep.config ?? {}),
        };
      },
    }),

    defineTool<{ collection_id: string; folder_id?: string }>({
      name: 'get_collection_settings',
      title: 'Get collection settings',
      description:
        'Auth, headers, timeout and global scripts set on a collection and its folders. With folder_id, ' +
        'also returns the effective settings a request in that folder inherits, and the script chain.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          folder_id: { type: 'string', description: 'Folder whose inherited settings to resolve.' },
        },
        required: ['collection_id'],
        additionalProperties: false,
      },
      handler: async ({ collection_id, folder_id }) => {
        requireSignIn();
        const id = enc(collection_id);
        const [collection, folders] = await Promise.all([
          deps.get<Collection>(`/collections/${id}`),
          deps.get<CollectionFolder[]>(`/collections/${id}/folders`),
        ]);
        if (folder_id && !folders.some((f) => f.id === folder_id)) {
          throw new Error(`Folder ${folder_id} is not in collection ${collection.name}.`);
        }
        const chain = folderChain(folders, folder_id);
        return {
          collection: { id: collection.id, name: collection.name, settings: redactForMcp(collection.settings ?? {}) },
          folders: chain.map((f) => ({ id: f.id, name: f.name, settings: redactForMcp(f.settings ?? {}) })),
          effective: redactForMcp(mergeFolderSettings(collection.settings, folders, folder_id) ?? {}),
          scripts: scriptChain(collection, chain),
        };
      },
    }),

    defineTool<{ workspace_id?: string }>({
      name: 'list_environments',
      title: 'List environments',
      description: 'Environments in a workspace and which one is active.',
      tier: 'read',
      inputSchema: { type: 'object', properties: workspaceArg, additionalProperties: false },
      handler: async (args) => {
        const ws = workspaceId(args.workspace_id);
        const active = deps.getActiveEnvironmentId();
        const envs = await deps.get<Environment[]>(`/workspaces/${enc(ws)}/environments`);
        return {
          workspace_id: ws,
          active_environment_id: envs.some((e) => e.id === active) ? active : null,
          environments: envs.map((e) => ({ id: e.id, name: e.name, is_default: e.is_default, active: e.id === active })),
        };
      },
    }),

    defineTool<{ environment_id?: string; query?: string }>({
      name: 'get_environment_variables',
      title: 'Get environment variables',
      description:
        'Variables of an environment (default: active): shared value, your local value and the effective ' +
        'value used in requests. Sensitive or secret-named values are masked.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          environment_id: { type: 'string', description: 'Defaults to the active environment.' },
          query: { type: 'string', description: 'Only keys containing this text.' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const env = environmentId(args.environment_id);
        const vars = await deps.get<VariableResponse[]>(`/environments/${enc(env)}/variables`);
        const q = args.query?.trim().toLowerCase();
        return {
          environment_id: env,
          variables: vars
            .filter((v) => !q || v.key.toLowerCase().includes(q))
            .sort((a, b) => a.key.localeCompare(b.key))
            .map((v) => describeVariable(v)),
        };
      },
    }),

    defineTool<{ environment_id: string | null }>({
      name: 'set_active_environment',
      title: 'Switch environment',
      description: 'Makes an environment active in the API Lab window, or clears it with null.',
      tier: 'ui',
      inputSchema: {
        type: 'object',
        properties: { environment_id: { type: ['string', 'null'], description: 'Environment id, or null for none.' } },
        required: ['environment_id'],
        additionalProperties: false,
      },
      handler: async ({ environment_id }) => {
        const ws = workspaceId(undefined);
        if (environment_id === null) {
          deps.setActiveEnvironment(null);
          return { active_environment: null };
        }
        const envs = await deps.get<Environment[]>(`/workspaces/${enc(ws)}/environments`);
        const env = envs.find((e) => e.id === environment_id);
        if (!env) throw new Error(`Environment ${environment_id} is not in the active workspace. See list_environments.`);
        // The user may have switched workspaces during the lookup: never store this
        // environment as another workspace's selection.
        if (deps.getActiveWorkspaceId() !== ws) {
          throw new Error('The active workspace changed meanwhile; nothing was selected. Retry in the current workspace.');
        }
        deps.setActiveEnvironment(env.id);
        return { active_environment: { id: env.id, name: env.name } };
      },
    }),

    defineTool<{ lines?: number; level?: 'all' | 'warn' | 'error'; contains?: string }>({
      name: 'read_app_logs',
      title: 'Read app logs',
      description: 'Newest lines of the API Lab desktop log (secrets already redacted), for debugging failures.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          lines: { type: 'integer', description: 'Lines to read before filtering (default 200, max 2000).' },
          level: { type: 'string', enum: ['all', 'warn', 'error'], description: 'Minimum level (default all).' },
          contains: { type: 'string', description: 'Only lines containing this text.' },
        },
        additionalProperties: false,
      },
      handler: async ({ lines, level, contains }) => {
        const count = Math.max(1, Math.min(lines ?? 200, 2000));
        const tail = await deps.readLogTail(count);
        return { lines: filterLogLines(tail, level ?? 'all', contains) };
      },
    }),
  ];
}

/** Folders from the root down to `folderId` (empty without a folder). */
export function folderChain(folders: CollectionFolder[], folderId: string | null | undefined): CollectionFolder[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: CollectionFolder[] = [];
  const seen = new Set<string>();
  let current = folderId ? byId.get(folderId) : undefined;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = current.parent_folder_id ? byId.get(current.parent_folder_id) : undefined;
  }
  return chain;
}

const PHASES = ['pre_request', 'before_response', 'post_response'] as const;

/** Global scripts that run for a request in the chain's last folder, per phase, in source order. */
export function scriptChain(collection: Collection, chain: CollectionFolder[]) {
  const sources: Array<{ source: string; settings: CollectionSettings | undefined }> = [
    { source: `collection:${collection.name}`, settings: collection.settings },
    ...chain.map((f) => ({ source: `folder:${f.name}`, settings: f.settings as CollectionSettings | undefined })),
  ];
  const out: Record<string, Array<{ source: string; priority: number; code: string }>> = {};
  for (const phase of PHASES) {
    out[phase] = sources
      .map(({ source, settings }) => ({ source, script: settings?.scripts?.[phase] }))
      .filter(({ script }) => !!script?.code?.trim())
      .map(({ source, script }) => ({ source, priority: script?.priority ?? 0, code: script?.code ?? '' }));
  }
  return out;
}

export function describeVariable(v: VariableResponse) {
  const masked = shouldMaskVariable(v);
  const hasLocal = v.local_value !== null && v.local_value !== undefined;
  const show = (value: string | null | undefined) => (value === null || value === undefined ? null : masked ? MASKED : value);
  return {
    key: v.key,
    shared_value: show(v.value),
    local_value: show(v.local_value),
    effective_value: show(hasLocal ? v.local_value : v.value),
    uses_local_value: hasLocal,
    is_sensitive: v.is_sensitive,
    masked,
  };
}

/** The severity field of a native log record: `<timestamp> <LEVEL> <target>: <message>`. */
const RECORD_LEVEL_RE = /^\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s/;
const MIN_LEVEL = { warn: new Set(['WARN', 'ERROR']), error: new Set(['ERROR']) } as const;

/** Filters by the record's own severity (not words in its message) and an optional substring. */
export function filterLogLines(lines: string[], level: 'all' | 'warn' | 'error', contains?: string): string[] {
  const needle = contains?.toLowerCase();
  return lines.filter((line) => {
    if (level !== 'all') {
      const severity = RECORD_LEVEL_RE.exec(line)?.[1];
      if (!severity || !MIN_LEVEL[level].has(severity)) return false;
    }
    return !needle || line.toLowerCase().includes(needle);
  });
}
