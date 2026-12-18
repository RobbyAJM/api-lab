/**
 * MCP write and delete tools (Phase 3 of docs/plans/mcp-server.md).
 *
 * Every write goes through the same server routes, payload builders and sync planners as the
 * UI. Tiers: `write` tools are off until the user allows them; `destructive` tools are also
 * confirmed in the app before they run (the Rust gate does both). A sync that would remove
 * endpoints asks for the same confirmation mid-call through `deps.confirm`.
 *
 * Results never contain secrets: configs and settings pass through `redactForMcp`, variables
 * through `describeVariable`.
 */

import type {
  Collection,
  CollectionFolder,
  Endpoint,
  Environment,
  GrpcReflectionRequest,
  GrpcReflectionResponse,
  GrpcSamplePayloadRequest,
  GrpcSamplePayloadResponse,
  HttpAuth,
  Protocol,
  VariableResponse,
} from '@api-lab/api-types';
import { buildCreateCollectionPayload, validateCollectionName } from './collectionCreation.ts';
import { parseCurlCommand, type ParsedCurlRequest } from './curlImport.ts';
import { defaultEndpointConfig } from './endpointDefaults.ts';
import { duplicateEnvironment } from './environmentManager.ts';
import {
  canAddEndpointToFolder,
  cascadeDeleteFolder,
  getDescendantFolderIds,
  getFolderGrpcUrl,
  getFolderSwaggerConfig,
  isReflectionFolder,
  isSwaggerFolder,
  resolveRootFolderId,
} from './folderTree.ts';
import {
  executeReflectionSync,
  planReflectionSync,
  type SyncPlan as ReflectionSyncPlan,
} from './grpcReflectionSync.ts';
import { generateSamplePayloadsBatch, shouldAutoDetectTls } from './grpcReflectionGenerator.ts';
import { applyHttpOverrides, environmentFromVariables, syncPathRows, type HttpOverrides } from './mcpExecTools.ts';
import { describeVariable, summarizeEndpoint } from './mcpReadTools.ts';
import { redactForMcp } from './mcpRedact.ts';
import { defineTool, throwIfCancelled, type McpApprovalDescription, type McpCallContext, type McpToolDefinition } from './mcpTools.ts';
import { convertSwaggerPathToApiPath, extractPathVariables, syncPathVariablesWithKeys } from './pathVariables.ts';
import { httpConfigFromDraft, httpDraftFromConfig, type HttpDraft, type KeyValueRow } from './requestPipeline.ts';
import {
  buildSpecAuthHeaders,
  getStoredSpecAuth,
  resolveSpecFetchAuth,
  specAuthFormFromSettings,
  withAuthHint,
} from './specFetchAuth.ts';
import { combineSwaggerUrl, parseSwaggerSpec, type SwaggerDoc } from './swaggerParser.ts';
import { executeSwaggerSync, planSwaggerSync, swaggerKeptFoldersWarning, type SwaggerSyncPlan } from './swaggerSync.ts';

export interface WriteApi {
  get: <T>(path: string) => Promise<T>;
  post: <T>(path: string, body: unknown) => Promise<T>;
  patch: <T>(path: string, body: unknown) => Promise<T>;
  put: <T>(path: string, body: unknown) => Promise<T>;
  delete: (path: string) => Promise<unknown>;
}

export interface WriteToolDeps {
  api: WriteApi;
  isSignedIn: () => boolean;
  getActiveWorkspaceId: () => string | null;
  getActiveEnvironmentId: () => string | null;
  setActiveEnvironment: (id: string | null) => void;
  /** The endpoint's open tab has edits that are not saved. */
  isEndpointDirty: (endpointId: string) => boolean;
  /** Saved endpoints changed: drop their drafts and refresh open tabs. */
  endpointsChanged: (endpoints: Endpoint[]) => void;
  /** Endpoints are gone: close their tabs. */
  endpointsRemoved: (endpointIds: string[]) => void;
  /** Refresh cached queries (TanStack Query keys). */
  invalidate: (keys: ReadonlyArray<readonly unknown[]>) => void;
  /** Asks the user in the app. Throws with the reason when refused, declined or timed out. */
  confirm: (context: McpCallContext, request: { tool: string; arguments: unknown } & McpApprovalDescription) => Promise<void>;
  fetchSwaggerDoc: (url: string, options: { variables: Record<string, string>; headers: Record<string, string> }) => Promise<SwaggerDoc>;
  discoverGrpc: (req: GrpcReflectionRequest, variables: Record<string, string>) => Promise<GrpcReflectionResponse>;
  sampleGrpc: (req: GrpcSamplePayloadRequest, variables: Record<string, string>) => Promise<GrpcSamplePayloadResponse>;
}

/** Syncs touch many endpoints one request at a time. */
export const SYNC_TIMEOUT_MS = 300_000;
const MAX_LISTED = 25;

const enc = encodeURIComponent;

// ----------------------------------------------------------------------------- pure helpers

/** Shallow merge where `null` removes a key. */
export function applySettingsPatch(
  base: Record<string, any> | null | undefined,
  patch: Record<string, unknown> | null | undefined
): Record<string, any> {
  const next: Record<string, any> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  return next;
}

/**
 * {@link applySettingsPatch} for endpoint configs. A new `headers`/`metadata` map drops the
 * matching `*_list` rows, which the editors would otherwise prefer over the map.
 */
export function applyConfigPatch(base: Record<string, any>, patch: Record<string, unknown> | null | undefined): Record<string, any> {
  const next = applySettingsPatch(base, patch);
  for (const kind of ['headers', 'metadata'] as const) {
    if (patch && kind in patch && !(`${kind}_list` in patch)) delete next[`${kind}_list`];
  }
  return next;
}

export interface ScriptsPatch {
  pre_request?: string;
  before_response?: string;
  post_response?: string;
}

/** Script fields as the editors save them (`post_request_script` mirrors post-response). */
export function withScripts(config: Record<string, any>, scripts: ScriptsPatch | undefined): Record<string, any> {
  if (!scripts) return config;
  const next = { ...config };
  if (scripts.pre_request !== undefined) next.pre_request_script = scripts.pre_request;
  if (scripts.before_response !== undefined) next.before_response_script = scripts.before_response;
  if (scripts.post_response !== undefined) {
    next.post_response_script = scripts.post_response;
    next.post_request_script = scripts.post_response;
  }
  return next;
}

export interface HttpWriteRequest extends HttpOverrides {
  auth?: HttpAuth;
}

/** Applies request fields to a saved HTTP config the way editing them in the editor would. */
export function httpConfigWithRequest(base: Record<string, any>, request: HttpWriteRequest | undefined): Record<string, any> {
  if (!request) return base;
  let draft = applyHttpOverrides(httpDraftFromConfig(base), request);
  if (request.url !== undefined) draft = syncPathRows(draft, draft.url, request.path_variables);
  if (request.auth) draft = { ...draft, auth: request.auth };
  return httpConfigFromDraft(base, draft);
}

/** The draft for a parsed cURL command, as the editor's "Import cURL" fills it. */
export function draftFromCurl(req: ParsedCurlRequest): HttpDraft {
  const url = convertSwaggerPathToApiPath(req.url);
  return {
    method: req.method,
    url,
    queryParams: req.queryParams,
    pathVariables: syncPathVariablesWithKeys([], extractPathVariables(url)) as KeyValueRow[],
    headers: req.headers,
    bodyType: req.bodyType,
    body: req.bodyType === 'multipart' ? '' : req.body,
    multipartFields: req.multipartFields,
    auth: req.auth,
  };
}

/** "POST /users/:id" for a URL (path only, variables kept). */
export function defaultRequestName(method: string, url: string): string {
  const withoutQuery = url.split('?')[0];
  const path = withoutQuery.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/^\{\{[^}]+\}\}/, '') || '/';
  return `${method.toUpperCase()} ${path}`.slice(0, 120);
}

export function endpointResult(ep: Endpoint) {
  return { ...summarizeEndpoint(ep), version: ep.version, config: redactForMcp(ep.config ?? {}) };
}

export function folderResult(f: CollectionFolder) {
  return {
    id: f.id,
    name: f.name,
    collection_id: f.collection_id,
    parent_folder_id: f.parent_folder_id ?? null,
    grpc_url: f.grpc_url ?? null,
    swagger_url: f.swagger_url ?? null,
    settings: redactForMcp(f.settings ?? {}),
  };
}

export function collectionResult(c: Collection) {
  return { id: c.id, name: c.name, workspace_id: c.workspace_id, settings: redactForMcp(c.settings ?? {}) };
}

function listed<T>(items: T[], line: (item: T) => string): string[] {
  const lines = items.slice(0, MAX_LISTED).map(line);
  if (items.length > MAX_LISTED) lines.push(`… ${items.length - MAX_LISTED} more`);
  return lines;
}

/** Saved endpoints inside the given folders (and their subfolders); they go when the folders go. */
export function endpointsInFolders(folderIds: string[], folders: CollectionFolder[], endpoints: Endpoint[]): Endpoint[] {
  const inside = new Set<string>();
  for (const id of folderIds) for (const d of getDescendantFolderIds(folders, id)) inside.add(d);
  return endpoints.filter((ep) => ep.folder_id && inside.has(ep.folder_id));
}

/** Endpoints a Swagger plan removes: stale ones, duplicates folded into updates, and those in removed folders. */
export function swaggerPlanRemovals(plan: SwaggerSyncPlan, folders: CollectionFolder[], endpoints: Endpoint[]): Endpoint[] {
  const ids = new Set([
    ...plan.endpointsToDelete.map((d) => d.endpointId),
    ...plan.endpointsToUpdate.flatMap((u) => (u.mergedDuplicates ?? []).map((m) => m.endpointId)),
    ...endpointsInFolders(plan.servicesToDelete.map((s) => s.folderId), folders, endpoints).map((e) => e.id),
  ]);
  return endpoints.filter((e) => ids.has(e.id));
}

export function reflectionPlanRemovals(plan: ReflectionSyncPlan, folders: CollectionFolder[], endpoints: Endpoint[]): Endpoint[] {
  const ids = new Set([
    ...plan.methodsToDelete.map((d) => d.endpointId),
    ...plan.methodsToUpdate.flatMap((u) => (u.mergedDuplicates ?? []).map((m) => m.endpointId)),
    ...endpointsInFolders(plan.servicesToDelete.map((s) => s.folderId), folders, endpoints).map((e) => e.id),
  ]);
  return endpoints.filter((e) => ids.has(e.id));
}

/** A Swagger sync plan as counts and short lines (no configs, no bodies). */
export function summarizeSwaggerPlan(plan: SwaggerSyncPlan, folders: CollectionFolder[], endpoints: Endpoint[]) {
  const created = [
    ...plan.endpointsToCreate.map((c) => `${c.endpoint.method} ${c.endpoint.routePath ?? c.endpoint.path} (${c.serviceName})`),
    ...plan.servicesToCreate.flatMap((s) => s.endpoints.map((e) => `${e.method} ${e.routePath ?? e.path} (${s.name}, new folder)`)),
  ];
  const removed = swaggerPlanRemovals(plan, folders, endpoints);
  return {
    folders_to_create: plan.servicesToCreate.map((s) => s.name),
    folders_to_delete: plan.servicesToDelete.map((s) => s.serviceName),
    endpoints_to_create: listed(created, (line) => line),
    endpoints_to_update: listed(plan.endpointsToUpdate, (u) => {
      const changes = Object.keys(u.diffSummary ?? {}).filter((k) => k !== 'oldBody' && k !== 'newBody');
      return `${u.endpoint.name}${changes.length ? ` (${changes.join(', ')})` : ''}`;
    }),
    endpoints_to_delete: listed(removed, (e) => e.name),
    counts: { create: created.length, update: plan.endpointsToUpdate.length, delete: removed.length },
  };
}

export function summarizeReflectionPlan(plan: ReflectionSyncPlan, folders: CollectionFolder[], endpoints: Endpoint[]) {
  const created = [
    ...plan.methodsToCreate.map((m) => `${m.serviceName}/${m.methodName} (${m.streamType})`),
    ...plan.servicesToCreate.flatMap((s) => s.methods.map((m) => `${s.name}/${m.name} (new service)`)),
  ];
  const removed = reflectionPlanRemovals(plan, folders, endpoints);
  return {
    services_to_create: plan.servicesToCreate.map((s) => s.name),
    services_to_delete: plan.servicesToDelete.map((s) => s.serviceName),
    methods_to_create: listed(created, (line) => line),
    methods_to_update: listed(plan.methodsToUpdate, (u) => u.endpoint.name),
    methods_to_delete: listed(removed, (e) => e.name),
    counts: { create: created.length, update: plan.methodsToUpdate.length, delete: removed.length },
  };
}

type SourceKind = 'swagger' | 'grpc';

/**
 * The spec-managed root folder a sync works on: the root of `folderId`, or the only root
 * folder of that kind in the collection.
 */
export function pickSourceRoot(
  folders: CollectionFolder[],
  settings: Record<string, any> | undefined,
  folderId: string | undefined,
  kind: SourceKind
): CollectionFolder {
  const isKind = (f: CollectionFolder) => (kind === 'swagger' ? isSwaggerFolder(f, settings) : isReflectionFolder(f, settings));
  const label = kind === 'swagger' ? 'Swagger' : 'gRPC reflection';
  if (folderId) {
    const rootId = resolveRootFolderId(folders, folderId);
    const root = folders.find((f) => f.id === rootId);
    if (!root) throw new Error(`Unknown folder: ${folderId}.`);
    if (!isKind(root)) {
      throw new Error(`Folder "${root.name}" is not a ${label} folder. Set its source with update_folder first.`);
    }
    return root;
  }
  const roots = folders.filter((f) => !f.parent_folder_id && isKind(f));
  if (roots.length === 1) return roots[0];
  if (roots.length === 0) {
    throw new Error(`This collection has no ${label} folder. Create one with create_folder (${kind === 'swagger' ? 'swagger_base_url, swagger_path' : 'grpc_url'}).`);
  }
  throw new Error(`Several ${label} folders; pass folder_id: ${roots.map((f) => `${f.name} (${f.id})`).join(', ')}.`);
}

/** Saved endpoints inside `rootId` with unsaved edits in their tabs. */
export function dirtyEndpointsIn(
  endpoints: Endpoint[],
  folders: CollectionFolder[],
  rootId: string,
  isDirty: (id: string) => boolean
): Endpoint[] {
  const inside = getDescendantFolderIds(folders, rootId);
  return endpoints.filter((ep) => ep.folder_id && inside.has(ep.folder_id) && isDirty(ep.id));
}

function unsavedError(tool: string, endpoints: Endpoint[]): Error {
  return new Error(
    `${tool}: ${endpoints.map((e) => `"${e.name}"`).join(', ')} ${endpoints.length === 1 ? 'has' : 'have'} unsaved changes in API Lab. Ask the user to save or discard them first; nothing was changed.`
  );
}

// --------------------------------------------------------------------------------- schemas

const nullableString = (description: string) => ({ type: ['string', 'null'], description });

const scriptsSchema = {
  type: 'object',
  description: 'Scripts to set (JavaScript, pm.* API). Omitted phases are kept.',
  properties: {
    pre_request: { type: 'string' },
    before_response: { type: 'string' },
    post_response: { type: 'string' },
  },
  additionalProperties: false,
} as const;

const httpRequestSchema = {
  type: 'object',
  description: 'HTTP request fields, applied the way the editor applies edits.',
  properties: {
    method: { type: 'string' },
    url: { type: 'string', description: 'A query string here replaces the query rows. {{vars}} and :path vars are kept.' },
    headers: { type: 'object', description: 'Header name → value; null removes. Case-insensitive.' },
    query: { type: 'object', description: 'Query param → value; null removes.' },
    path_variables: { type: 'object', description: 'Value for each :name in the URL.' },
    body: { description: 'String, or JSON (stored pretty-printed, body_type json).' },
    body_type: { type: 'string', enum: ['none', 'json', 'text', 'form', 'multipart', 'binary'] },
    auth: {
      type: 'object',
      description: 'HttpAuth: {auth_type: inherit|none|bearer|basic|custom, token?, username?, password?, key?, value?}.',
    },
  },
  additionalProperties: false,
} as const;

const settingsPatchSchema = (what: string) => ({
  type: 'object',
  description: `${what} settings to merge (auth, headers, scripts, timeout…); a null value removes the key. See get_collection_settings.`,
});

const envArg = { type: 'string', description: 'Environment id. Defaults to the active one.' } as const;

// ----------------------------------------------------------------------------------- tools

/**
 * Per collection, sync results not yet confirmed because the reload after the sync failed, each
 * with the generation it was recorded in. An endpoint list settles only entries recorded before it
 * was requested (`generation()` read then): an older response must not discard work a concurrent
 * sync recorded while it was in flight.
 */
export function createReconcileLedger() {
  // Removal and update work are tracked apart, each with its own generation: a removal is only a
  // candidate until a load confirms it, and the endpoint may still need its update reloaded.
  type Entry = { removal?: number; update?: number };
  const entries = new Map<string, Map<string, Entry>>();
  let gen = 0;
  return {
    generation: () => gen,
    record(collectionId: string, removals: Iterable<string>, updates: Iterable<string>) {
      const g = ++gen;
      const own = entries.get(collectionId) ?? new Map<string, Entry>();
      for (const id of removals) own.set(id, { ...own.get(id), removal: g });
      for (const id of updates) own.set(id, { ...own.get(id), update: g });
      if (own.size > 0) entries.set(collectionId, own);
    },
    /** The unconfirmed work of `collectionId` recorded up to generation `upTo`. */
    pendingUpTo(collectionId: string, upTo: number) {
      const removals = new Set<string>();
      const updates = new Set<string>();
      for (const [id, e] of entries.get(collectionId) ?? []) {
        if (e.removal !== undefined && e.removal <= upTo) removals.add(id);
        if (e.update !== undefined && e.update <= upTo) updates.add(id);
      }
      return { removals, updates };
    },
    /** Drops what an endpoint list requested after generation `upTo` has confirmed. */
    settle(collectionId: string, upTo: number) {
      const own = entries.get(collectionId);
      if (!own) return;
      for (const [id, e] of own) {
        const left: Entry = {
          ...(e.removal !== undefined && e.removal > upTo ? { removal: e.removal } : {}),
          ...(e.update !== undefined && e.update > upTo ? { update: e.update } : {}),
        };
        if (left.removal === undefined && left.update === undefined) own.delete(id);
        else own.set(id, left);
      }
      if (own.size === 0) entries.delete(collectionId);
    },
  };
}

export function createWriteTools(deps: WriteToolDeps): McpToolDefinition[] {
  const { api } = deps;

  const requireSignIn = () => {
    if (!deps.isSignedIn()) throw new Error('Not signed in. Sign in to API Lab, then retry.');
  };
  const workspaceId = (explicit: string | undefined) => {
    requireSignIn();
    const id = explicit || deps.getActiveWorkspaceId();
    if (!id) throw new Error('No active workspace. Pass workspace_id (see list_workspaces).');
    return id;
  };
  const environmentId = (explicit: string | undefined) => {
    requireSignIn();
    const id = explicit || deps.getActiveEnvironmentId();
    if (!id) throw new Error('No active environment. Pass environment_id (see list_environments).');
    return id;
  };

  const ledger = createReconcileLedger();
  /**
   * Closes tabs of endpoints confirmed gone and reloads updated ones, from an endpoint list
   * requested after generation `upTo`; unconfirmed work recorded up to then is settled by it.
   */
  const settleReconciliation = (
    collectionId: string,
    fresh: Endpoint[],
    removals: Set<string>,
    updates: Set<string>,
    upTo: number
  ) => {
    ledger.settle(collectionId, upTo);
    const present = new Set(fresh.map((e) => e.id));
    const gone = [...removals].filter((id) => !present.has(id));
    if (gone.length > 0) deps.endpointsRemoved(gone);
    const updated = fresh.filter((e) => updates.has(e.id));
    if (updated.length > 0) deps.endpointsChanged(updated);
  };

  /**
   * Runs a sync's writes, then tells the app what the server now holds, also when the sync fails
   * or is cancelled part way: only endpoints confirmed gone close their tabs, and still-present
   * `updatedIds` reload. The sync's own error is rethrown unchanged.
   */
  const reconcilingSync = async <T,>(
    collectionId: string,
    plannedRemovals: string[],
    updatedIds: Set<string>,
    run: () => Promise<T>,
    onReloadError?: (err: unknown) => void
  ): Promise<T> => {
    const reconcile = async () => {
      touchedCollection(collectionId);
      // Candidates an earlier sync of this collection could not confirm (its reload failed).
      const upTo = ledger.generation();
      const pending = ledger.pendingUpTo(collectionId, upTo);
      const removals = new Set([...plannedRemovals, ...pending.removals]);
      const updates = new Set([...updatedIds, ...pending.updates]);
      if (removals.size === 0 && updates.size === 0) return;
      let fresh: Endpoint[];
      try {
        fresh = await api.get<Endpoint[]>(`/collections/${enc(collectionId)}/endpoints`);
      } catch (err) {
        // Kept until a later load of this collection confirms them: the server may already have
        // deleted some, and a retry plans from that state, where they no longer appear.
        ledger.record(collectionId, plannedRemovals, updatedIds);
        throw err;
      }
      settleReconciliation(collectionId, fresh, removals, updates, upTo);
    };
    let result: T;
    try {
      result = await run();
    } catch (err) {
      await reconcile().catch(() => undefined);
      throw err;
    }
    await reconcile().catch((err) => onReloadError?.(err));
    return result;
  };

  /** Whether a folder is a Swagger or gRPC reflection source (its own fields, settings or the collection's legacy maps). */
  // The predicates the sync tools use to find a source root (a base URL alone already counts).
  const folderHasSource = (folder: CollectionFolder, collectionSettings?: Record<string, any>) =>
    isReflectionFolder(folder, collectionSettings) || isSwaggerFolder(folder, collectionSettings);

  /** For destructive calls: the environment the caller named, never the active one. */
  const explicitEnvironmentId = (explicit: string | undefined) => {
    requireSignIn();
    const id = typeof explicit === 'string' ? explicit.trim() : '';
    if (!id) throw new Error('environment_id is required (see list_environments); the active environment is not assumed for deletes.');
    return id;
  };

  const loadCollection = async (collectionId: string) => {
    requireSignIn();
    // Only work recorded before these requests go out can be settled by their answer.
    const upTo = ledger.generation();
    const [collection, folders, endpoints] = await Promise.all([
      api.get<Collection>(`/collections/${enc(collectionId)}`),
      api.get<CollectionFolder[]>(`/collections/${enc(collectionId)}/folders`),
      api.get<Endpoint[]>(`/collections/${enc(collectionId)}/endpoints`),
    ]);
    const pending = ledger.pendingUpTo(collectionId, upTo);
    if (pending.removals.size > 0 || pending.updates.size > 0) {
      settleReconciliation(collectionId, endpoints, pending.removals, pending.updates, upTo);
    }
    return { collection, folders, endpoints };
  };
  const loadVariables = (envId: string) => api.get<VariableResponse[]>(`/environments/${enc(envId)}/variables`);
  const findVariable = async (envId: string, key: string) =>
    (await loadVariables(envId)).find((v) => v.key === key) ?? null;
  /** Variables for resolving a spec URL; empty without an environment. */
  const specVariables = async (explicit: string | undefined) => {
    const id = explicit || deps.getActiveEnvironmentId();
    return id ? environmentFromVariables(id, await loadVariables(id)).variables : {};
  };

  const touchedCollection = (collectionId: string) =>
    deps.invalidate([['folders', collectionId], ['endpoints', collectionId], ['collection', collectionId], ['collections']]);

  /** After the user approved (which can take a while): still wanted, and no tab edited since. */
  const afterApproval = (tool: string, context: McpCallContext, endpoints: Endpoint[], touched: Set<string>) => {
    throwIfCancelled(context, tool);
    const dirty = endpoints.filter((e) => touched.has(e.id) && deps.isEndpointDirty(e.id));
    if (dirty.length > 0) throw unsavedError(tool, dirty);
  };

  /** Sync writes that stop once the call is cancelled (writes already made stay). */
  const guardedWrites = (tool: string, context: McpCallContext) => ({
    post: (path: string, body: unknown) => (throwIfCancelled(context, tool), api.post(path, body)),
    patch: (path: string, body: unknown) => (throwIfCancelled(context, tool), api.patch(path, body)),
    delete: (path: string) => (throwIfCancelled(context, tool), api.delete(path)),
  });

  /** A folder may hold manual endpoints (not inside a Swagger/reflection folder). */
  const assertManualFolder = (collection: Collection, folders: CollectionFolder[], folderId: string | null | undefined) => {
    if (!folderId) return;
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) throw new Error(`Unknown folder: ${folderId} (not in collection ${collection.name}).`);
    if (!canAddEndpointToFolder(folder, collection.settings as Record<string, any>, folders)) {
      throw new Error(
        `Folder "${folder.name}" is managed by a Swagger or gRPC reflection source; endpoints there come from sync_swagger_collection / sync_grpc_reflection_collection.`
      );
    }
  };

  const createEndpoint = async (
    collectionId: string,
    payload: { name: string; protocol: Protocol; folder_id: string | null; config: Record<string, any> }
  ) => {
    const { collection, folders } = await loadCollection(collectionId);
    assertManualFolder(collection, folders, payload.folder_id);
    const created = await api.post<Endpoint>(`/collections/${enc(collectionId)}/endpoints`, payload);
    deps.invalidate([['endpoints', collectionId]]);
    return created;
  };

  return [
    // ------------------------------------------------------------------- collections
    defineTool<{ name: string; workspace_id?: string; settings?: Record<string, unknown> }>({
      name: 'create_collection',
      title: 'Create collection',
      description:
        'Create an empty collection. Add folders and endpoints with create_folder / create_endpoint; for an API spec, create a folder with swagger_base_url + swagger_path (or grpc_url) and run the matching sync tool.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Up to 100 characters.' },
          workspace_id: { type: 'string', description: 'Defaults to the active workspace.' },
          settings: { type: 'object', description: 'Initial collection settings (auth, headers, scripts…).' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async ({ name, workspace_id, settings }) => {
        const ws = workspaceId(workspace_id);
        const valid = validateCollectionName(name);
        if (!valid.valid) throw new Error(valid.error ?? 'Invalid collection name');
        const created = await api.post<Collection>(`/workspaces/${enc(ws)}/collections`, buildCreateCollectionPayload(valid.name, settings));
        deps.invalidate([['collections', ws], ['collections']]);
        return { collection: collectionResult(created) };
      },
    }),

    defineTool<{ collection_id: string; name?: string; settings?: Record<string, unknown> }>({
      name: 'update_collection',
      title: 'Update collection',
      description: 'Rename a collection or merge changes into its settings (auth, headers, scripts…).',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          name: { type: 'string' },
          settings: settingsPatchSchema('Collection'),
        },
        required: ['collection_id'],
        additionalProperties: false,
      },
      handler: async ({ collection_id, name, settings }) => {
        requireSignIn();
        if (name === undefined && settings === undefined) throw new Error('Nothing to change: pass name and/or settings.');
        const body: Record<string, unknown> = {};
        if (name !== undefined) {
          const valid = validateCollectionName(name);
          if (!valid.valid) throw new Error(valid.error ?? 'Invalid collection name');
          body.name = valid.name;
        }
        if (settings !== undefined) {
          const current = await api.get<Collection>(`/collections/${enc(collection_id)}`);
          body.settings = applySettingsPatch(current.settings as Record<string, any>, settings);
        }
        const updated = await api.patch<Collection>(`/collections/${enc(collection_id)}`, body);
        touchedCollection(collection_id);
        return { collection: collectionResult(updated) };
      },
    }),

    defineTool<{ collection_id: string }>({
      name: 'delete_collection',
      title: 'Delete collection',
      description: 'Delete a collection with all its folders and endpoints. The user confirms in API Lab.',
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { collection_id: { type: 'string' } },
        required: ['collection_id'],
        additionalProperties: false,
      },
      describe: async ({ collection_id }) => {
        const { collection, folders, endpoints } = await loadCollection(collection_id);
        return {
          summary: `Delete collection "${collection.name}"`,
          details: [`${folders.length} folder${folders.length === 1 ? '' : 's'} and ${endpoints.length} endpoint${endpoints.length === 1 ? '' : 's'} are deleted with it.`],
        };
      },
      handler: async ({ collection_id }) => {
        const { collection, endpoints } = await loadCollection(collection_id);
        await api.delete(`/collections/${enc(collection_id)}`);
        deps.endpointsRemoved(endpoints.map((e) => e.id));
        deps.invalidate([['collections', collection.workspace_id], ['collections']]);
        return { deleted: { collection_id, name: collection.name, endpoints: endpoints.length } };
      },
    }),

    // ----------------------------------------------------------------------- folders
    defineTool<{
      collection_id: string;
      name: string;
      parent_folder_id?: string;
      grpc_url?: string;
      swagger_base_url?: string;
      swagger_path?: string;
      settings?: Record<string, unknown>;
    }>({
      name: 'create_folder',
      title: 'Create folder',
      description:
        'Create a folder. A root folder with swagger_base_url + swagger_path becomes a Swagger folder, one with grpc_url a gRPC reflection folder; fill them with the sync tools.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          name: { type: 'string' },
          parent_folder_id: { type: 'string', description: 'Omit for a root folder.' },
          grpc_url: { type: 'string', description: 'gRPC server address for reflection (host:port, {{vars}} allowed).' },
          swagger_base_url: { type: 'string', description: 'API base URL, e.g. {{BASE_URL}} or https://api.example.com.' },
          swagger_path: { type: 'string', description: 'Spec path under the base URL, e.g. openapi.json.' },
          settings: { type: 'object', description: 'Folder settings (auth, headers, scripts…).' },
        },
        required: ['collection_id', 'name'],
        additionalProperties: false,
      },
      handler: async (args) => {
        requireSignIn();
        const name = args.name.trim();
        if (!name) throw new Error('Folder name cannot be empty.');
        const swagger = args.swagger_base_url !== undefined || args.swagger_path !== undefined;
        const settingsSource = folderHasSource({ id: '', grpc_url: null, swagger_url: null, settings: args.settings ?? {} } as unknown as CollectionFolder);
        if ((swagger || args.grpc_url || settingsSource) && args.parent_folder_id) {
          throw new Error('Swagger and gRPC reflection sources go on root folders: omit parent_folder_id.');
        }
        if (swagger && args.grpc_url) throw new Error('A folder has either a Swagger source or a gRPC reflection source, not both.');
        let settings: Record<string, any> = { ...(args.settings ?? {}) };
        const body: Record<string, unknown> = { name, parent_folder_id: args.parent_folder_id ?? null };
        if (swagger) {
          const base = (args.swagger_base_url ?? '').trim();
          const path = (args.swagger_path ?? '').trim();
          if (!base || !path) throw new Error('Pass both swagger_base_url and swagger_path.');
          body.swagger_url = combineSwaggerUrl(base, path);
          settings = { ...settings, swagger_base_url: base, swagger_path: path };
        }
        if (args.grpc_url) body.grpc_url = args.grpc_url.trim();
        body.settings = settings;
        const created = await api.post<CollectionFolder>(`/collections/${enc(args.collection_id)}/folders`, body);
        touchedCollection(args.collection_id);
        return { folder: folderResult(created) };
      },
    }),

    defineTool<{
      collection_id: string;
      folder_id: string;
      name?: string;
      parent_folder_id?: string | null;
      grpc_url?: string | null;
      swagger_base_url?: string;
      swagger_path?: string;
      settings?: Record<string, unknown>;
    }>({
      name: 'update_folder',
      title: 'Update folder',
      description: 'Rename or move a folder, change its Swagger/gRPC source, or merge changes into its settings.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string', description: "The folder's collection." },
          folder_id: { type: 'string' },
          name: { type: 'string' },
          parent_folder_id: nullableString('New parent folder; null moves it to the root.'),
          grpc_url: nullableString('gRPC reflection server address; null clears it.'),
          swagger_base_url: { type: 'string' },
          swagger_path: { type: 'string' },
          settings: settingsPatchSchema('Folder'),
        },
        required: ['collection_id', 'folder_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        requireSignIn();
        const folders = await api.get<CollectionFolder[]>(`/collections/${enc(args.collection_id)}/folders`);
        const folder = folders.find((f) => f.id === args.folder_id);
        if (!folder) throw new Error(`Unknown folder: ${args.folder_id} (not in collection ${args.collection_id}).`);
        if (args.parent_folder_id && getDescendantFolderIds(folders, folder.id).has(args.parent_folder_id)) {
          throw new Error('A folder cannot move into itself or one of its subfolders.');
        }
        const finalParent = args.parent_folder_id !== undefined ? args.parent_folder_id : folder.parent_folder_id ?? null;
        const body: Record<string, unknown> = {};
        if (args.name !== undefined) {
          if (!args.name.trim()) throw new Error('Folder name cannot be empty.');
          body.name = args.name.trim();
        }
        if (args.parent_folder_id !== undefined) body.parent_folder_id = args.parent_folder_id;
        if (args.grpc_url !== undefined) body.grpc_url = args.grpc_url === null ? null : args.grpc_url.trim();
        let settings: Record<string, any> | undefined =
          args.settings !== undefined ? applySettingsPatch(folder.settings as Record<string, any>, args.settings) : undefined;
        if (args.swagger_base_url !== undefined || args.swagger_path !== undefined) {
          const current = getFolderSwaggerConfig(folder) ?? { baseUrl: '', swaggerPath: '' };
          const base = (args.swagger_base_url ?? current.baseUrl).trim();
          const path = (args.swagger_path ?? current.swaggerPath).trim();
          if (!base || !path) throw new Error('A Swagger folder needs both a base URL and a spec path.');
          body.swagger_url = combineSwaggerUrl(base, path);
          settings = { ...(settings ?? (folder.settings as Record<string, any>) ?? {}), swagger_base_url: base, swagger_path: path };
        }
        if (settings !== undefined) body.settings = settings;
        if (Object.keys(body).length === 0) throw new Error('Nothing to change.');
        // Sync finds Swagger/reflection sources on root folders only: check the folder as it will be
        // (settings may carry the source too), with sources the collection still keeps for it.
        if (finalParent) {
          const effective = { ...folder, ...body } as CollectionFolder;
          const collection = await api.get<Collection>(`/collections/${enc(args.collection_id)}`);
          if (folderHasSource(effective, collection.settings as Record<string, any> | undefined)) {
            throw new Error('Swagger and gRPC reflection folders stay at the root; clear the source first or keep parent_folder_id null.');
          }
        }
        const updated = await api.patch<CollectionFolder>(`/folders/${enc(folder.id)}`, body);
        touchedCollection(args.collection_id);
        return { folder: folderResult(updated) };
      },
    }),

    defineTool<{ collection_id: string; folder_id: string }>({
      name: 'delete_folder',
      title: 'Delete folder',
      description: 'Delete a folder with its subfolders and endpoints. The user confirms in API Lab.',
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { collection_id: { type: 'string', description: "The folder's collection." }, folder_id: { type: 'string' } },
        required: ['collection_id', 'folder_id'],
        additionalProperties: false,
      },
      describe: async ({ collection_id, folder_id }) => {
        const { collection, folders, endpoints } = await loadCollection(collection_id);
        const folder = folders.find((f) => f.id === folder_id);
        if (!folder) throw new Error(`Unknown folder: ${folder_id}`);
        const left = cascadeDeleteFolder(folders, endpoints, folder_id);
        const subfolders = folders.length - left.remainingFolders.length - 1;
        const gone = endpoints.length - left.remainingEndpoints.length;
        return {
          summary: `Delete folder "${folder.name}" from ${collection.name}`,
          details: [`${subfolders} subfolder${subfolders === 1 ? '' : 's'} and ${gone} endpoint${gone === 1 ? '' : 's'} are deleted with it.`],
        };
      },
      handler: async ({ collection_id, folder_id }) => {
        const { folders, endpoints } = await loadCollection(collection_id);
        const folder = folders.find((f) => f.id === folder_id);
        if (!folder) throw new Error(`Unknown folder: ${folder_id} (not in collection ${collection_id}).`);
        const left = new Set(cascadeDeleteFolder(folders, endpoints, folder_id).remainingEndpoints.map((e) => e.id));
        const removed = endpoints.filter((e) => !left.has(e.id)).map((e) => e.id);
        await api.delete(`/folders/${enc(folder_id)}`);
        deps.endpointsRemoved(removed);
        touchedCollection(collection_id);
        return { deleted: { folder_id, name: folder.name, endpoints: removed.length } };
      },
    }),

    // --------------------------------------------------------------------- endpoints
    defineTool<{
      collection_id: string;
      name: string;
      protocol: Protocol;
      folder_id?: string;
      request?: HttpWriteRequest;
      config?: Record<string, unknown>;
      scripts?: ScriptsPatch;
    }>({
      name: 'create_endpoint',
      title: 'Create endpoint',
      description:
        'Create an HTTP, gRPC or FIX endpoint, starting from the same defaults as the sidebar. For HTTP prefer `request`; `config` merges raw config keys (gRPC: server_address, service, method, stream_type, metadata, payload).',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          name: { type: 'string' },
          protocol: { type: 'string', enum: ['http', 'grpc', 'fix'] },
          folder_id: { type: 'string', description: 'Omit for the collection root.' },
          request: httpRequestSchema,
          config: { type: 'object', description: 'Raw config keys to set; null removes a key.' },
          scripts: scriptsSchema,
        },
        required: ['collection_id', 'name', 'protocol'],
        additionalProperties: false,
      },
      handler: async (args) => {
        requireSignIn();
        const name = args.name.trim();
        if (!name) throw new Error('Endpoint name cannot be empty.');
        if (args.request && args.protocol !== 'http') throw new Error('`request` is for HTTP endpoints; use `config` for gRPC/FIX.');
        let config = applyConfigPatch(defaultEndpointConfig(args.protocol), args.config);
        if (args.protocol === 'http') config = httpConfigWithRequest(config, args.request);
        config = withScripts(config, args.scripts);
        const created = await createEndpoint(args.collection_id, {
          name,
          protocol: args.protocol,
          folder_id: args.folder_id ?? null,
          config,
        });
        return { endpoint: endpointResult(created) };
      },
    }),

    defineTool<{
      endpoint_id: string;
      name?: string;
      folder_id?: string | null;
      request?: HttpWriteRequest;
      config?: Record<string, unknown>;
      scripts?: ScriptsPatch;
    }>({
      name: 'update_endpoint',
      title: 'Update endpoint',
      description:
        'Change a saved endpoint: name, folder, HTTP `request` fields, raw `config` keys, or scripts. Refused while its tab has unsaved edits. Open tabs show the new version.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          name: { type: 'string' },
          folder_id: nullableString('Move to this folder; null moves it to the collection root.'),
          request: httpRequestSchema,
          config: { type: 'object', description: 'Raw config keys to set; null removes a key.' },
          scripts: scriptsSchema,
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        requireSignIn();
        const current = await api.get<Endpoint>(`/endpoints/${enc(args.endpoint_id)}`);
        if (deps.isEndpointDirty(current.id)) throw unsavedError('update_endpoint', [current]);
        if (args.request && current.protocol !== 'http') throw new Error('`request` is for HTTP endpoints; use `config`.');
        const body: Record<string, unknown> = { version: current.version };
        if (args.name !== undefined) {
          if (!args.name.trim()) throw new Error('Endpoint name cannot be empty.');
          body.name = args.name.trim();
        }
        if (args.folder_id !== undefined) {
          const { collection, folders } = await loadCollection(current.collection_id);
          assertManualFolder(collection, folders, args.folder_id);
          body.folder_id = args.folder_id;
        }
        if (args.request || args.config || args.scripts) {
          let config = applyConfigPatch(current.config ?? {}, args.config);
          if (current.protocol === 'http') config = httpConfigWithRequest(config, args.request);
          body.config = withScripts(config, args.scripts);
        }
        if (Object.keys(body).length === 1) throw new Error('Nothing to change.');
        let updated: Endpoint;
        try {
          updated = await api.patch<Endpoint>(`/endpoints/${enc(current.id)}`, body);
        } catch (err: any) {
          if (err?.status === 409 || /version mismatch/i.test(String(err?.message))) {
            throw new Error('update_endpoint: the endpoint changed while updating (version conflict). Read it again and retry.');
          }
          throw err;
        }
        deps.endpointsChanged([updated]);
        deps.invalidate([['endpoints', updated.collection_id]]);
        return { endpoint: endpointResult(updated) };
      },
    }),

    defineTool<{ endpoint_id: string }>({
      name: 'delete_endpoint',
      title: 'Delete endpoint',
      description: 'Delete an endpoint (its tab closes). The user confirms in API Lab.',
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { endpoint_id: { type: 'string' } },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      describe: async ({ endpoint_id }) => {
        requireSignIn();
        const ep = await api.get<Endpoint>(`/endpoints/${enc(endpoint_id)}`);
        const s = summarizeEndpoint(ep);
        const details = [[s.method, s.target].filter(Boolean).join(' ')].filter(Boolean);
        if (deps.isEndpointDirty(ep.id)) details.push('Its open tab has unsaved changes; they are lost too.');
        return { summary: `Delete endpoint "${ep.name}"`, details };
      },
      handler: async ({ endpoint_id }) => {
        requireSignIn();
        const ep = await api.get<Endpoint>(`/endpoints/${enc(endpoint_id)}`);
        await api.delete(`/endpoints/${enc(endpoint_id)}`);
        deps.endpointsRemoved([endpoint_id]);
        deps.invalidate([['endpoints', ep.collection_id]]);
        return { deleted: { endpoint_id, name: ep.name } };
      },
    }),

    defineTool<{ curl: string; collection_id?: string; folder_id?: string; name?: string; dry_run?: boolean }>({
      name: 'import_curl',
      title: 'Import cURL',
      description:
        'Parse a cURL command the way pasting it in API Lab does. With collection_id (and dry_run false) it is saved as a new HTTP endpoint; otherwise the parsed request is returned.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          curl: { type: 'string' },
          collection_id: { type: 'string', description: 'Save into this collection.' },
          folder_id: { type: 'string' },
          name: { type: 'string', description: 'Defaults to "METHOD /path".' },
          dry_run: { type: 'boolean', description: 'Only parse (default false; always true without collection_id).' },
        },
        required: ['curl'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const parsed = parseCurlCommand(args.curl);
        if (!parsed.ok) throw new Error(`Could not parse the cURL command: ${parsed.error}`);
        const req = parsed.request;
        const config = httpConfigFromDraft(defaultEndpointConfig('http'), draftFromCurl(req));
        const notes = [...req.warnings];
        if (req.insecure) notes.push('--insecure is not stored: API Lab verifies TLS certificates.');
        const preview = {
          method: req.method,
          url: req.url,
          headers: req.headers.length,
          query_params: req.queryParams.length,
          body_type: req.bodyType,
          auth: req.auth.auth_type,
        };
        if (args.dry_run || !args.collection_id) {
          return { saved: false, request: preview, config: redactForMcp(config), warnings: notes };
        }
        const created = await createEndpoint(args.collection_id, {
          name: args.name?.trim() || defaultRequestName(req.method, req.url),
          protocol: 'http',
          folder_id: args.folder_id ?? null,
          config,
        });
        return { saved: true, endpoint: endpointResult(created), warnings: notes };
      },
    }),

    // ------------------------------------------------------------------ environments
    defineTool<{ name: string; workspace_id?: string; duplicate_from?: string }>({
      name: 'create_environment',
      title: 'Create environment',
      description: 'Create an environment, empty or as a copy of another one (its variables, sensitivity and your local values).',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          workspace_id: { type: 'string', description: 'Defaults to the active workspace.' },
          duplicate_from: { type: 'string', description: 'Environment id to copy variables from.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async ({ name, workspace_id, duplicate_from }) => {
        const ws = workspaceId(workspace_id);
        const trimmed = name.trim();
        if (!trimmed) throw new Error('Environment name cannot be empty.');
        let environment: Environment;
        let copied = 0;
        let failedKeys: string[] = [];
        if (duplicate_from) {
          const source = (await api.get<Environment[]>(`/workspaces/${enc(ws)}/environments`)).find((e) => e.id === duplicate_from);
          if (!source) throw new Error(`Unknown environment: ${duplicate_from} (not in this workspace).`);
          const result = await duplicateEnvironment(
            source,
            await loadVariables(source.id),
            ws,
            { post: (path, body) => api.post(path, body) },
            { name: trimmed }
          );
          copied = result.copiedVariablesCount;
          environment = result.newEnvironment;
          failedKeys = result.failedKeys;
        } else {
          environment = await api.post<Environment>(`/workspaces/${enc(ws)}/environments`, { name: trimmed });
        }
        deps.invalidate([['environments', ws], ['environments']]);
        return {
          environment: { id: environment.id, name: environment.name },
          copied_variables: copied,
          ...(failedKeys.length > 0 ? { failed_variables: failedKeys } : {}),
        };
      },
    }),

    defineTool<{ environment_id: string }>({
      name: 'delete_environment',
      title: 'Delete environment',
      description: 'Delete an environment and its variables. The user confirms in API Lab.',
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { environment_id: { type: 'string' } },
        required: ['environment_id'],
        additionalProperties: false,
      },
      describe: async ({ environment_id }) => {
        const ws = workspaceId(undefined);
        const env = (await api.get<Environment[]>(`/workspaces/${enc(ws)}/environments`)).find((e) => e.id === environment_id);
        const vars = await loadVariables(environment_id);
        const details = [`${vars.length} variable${vars.length === 1 ? '' : 's'} are deleted with it.`];
        if (deps.getActiveEnvironmentId() === environment_id) details.push('It is the active environment.');
        return { summary: `Delete environment "${env?.name ?? environment_id}"`, details };
      },
      handler: async ({ environment_id }) => {
        requireSignIn();
        await api.delete(`/environments/${enc(environment_id)}`);
        if (deps.getActiveEnvironmentId() === environment_id) deps.setActiveEnvironment(null);
        deps.invalidate([['environments'], ['variables', environment_id]]);
        return { deleted: { environment_id } };
      },
    }),

    defineTool<{ key: string; value: string; environment_id?: string; scope?: 'shared' | 'local'; sensitive?: boolean }>({
      name: 'set_variable',
      title: 'Set variable',
      description:
        'Create or update a variable. scope "shared" (default) changes the value everyone in the workspace sees; "local" sets your own override, kept for you only. Sensitive values are never shown back.',
      tier: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          environment_id: envArg,
          scope: { type: 'string', enum: ['shared', 'local'] },
          sensitive: { type: 'boolean', description: 'Mark as sensitive (masked in the app and in MCP results).' },
        },
        required: ['key', 'value'],
        additionalProperties: false,
      },
      handler: async ({ key, value, environment_id, scope = 'shared', sensitive }) => {
        const envId = environmentId(environment_id);
        const trimmed = key.trim();
        if (!trimmed) throw new Error('Variable key cannot be empty.');
        const existing = await findVariable(envId, trimmed);
        let action: 'created' | 'updated';
        if (!existing) {
          await api.post(`/environments/${enc(envId)}/variables`, {
            key: trimmed,
            value: scope === 'shared' ? value : '',
            is_sensitive: sensitive ?? false,
            ...(scope === 'local' ? { local_value: value } : {}),
          });
          action = 'created';
        } else {
          if (scope === 'shared' || (sensitive !== undefined && sensitive !== existing.is_sensitive)) {
            await api.patch(`/variables/${enc(existing.id)}`, {
              ...(scope === 'shared' ? { value } : {}),
              ...(sensitive !== undefined ? { is_sensitive: sensitive } : {}),
            });
          }
          if (scope === 'local') await api.put(`/variables/${enc(existing.id)}/local-value`, { value });
          action = 'updated';
        }
        deps.invalidate([['variables', envId]]);
        const saved = await findVariable(envId, trimmed);
        return { action, environment_id: envId, variable: saved ? describeVariable(saved) : { key: trimmed } };
      },
    }),

    defineTool<{ key: string; environment_id?: string; scope?: 'shared' | 'local' }>({
      name: 'delete_variable',
      title: 'Delete variable',
      description:
        'Delete a variable for everyone (scope "shared", default; the user confirms in API Lab), or clear only your local override (scope "local").',
      tier: 'destructive',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          environment_id: {
            type: 'string',
            minLength: 1,
            description: 'Required, so the approval and the delete name the same environment (see list_environments).',
          },
          scope: { type: 'string', enum: ['shared', 'local'] },
        },
        required: ['key', 'environment_id'],
        additionalProperties: false,
      },
      describe: async ({ key, environment_id, scope }) => {
        const envId = explicitEnvironmentId(environment_id);
        const ws = deps.getActiveWorkspaceId();
        const env = ws ? (await api.get<Environment[]>(`/workspaces/${enc(ws)}/environments`)).find((e) => e.id === envId) : undefined;
        const where = env ? `environment "${env.name}"` : `environment ${envId}`;
        return scope === 'local'
          ? { summary: `Clear your local value of "${key}" in ${where}`, details: ['The shared value stays.'] }
          : { summary: `Delete variable "${key}" from ${where}`, details: ['It is removed for everyone in the workspace.'] };
      },
      handler: async ({ key, environment_id, scope = 'shared' }) => {
        const envId = explicitEnvironmentId(environment_id);
        const existing = await findVariable(envId, key.trim());
        if (!existing) throw new Error(`No variable "${key}" in this environment.`);
        if (scope === 'local') await api.delete(`/variables/${enc(existing.id)}/local-value`);
        else await api.delete(`/variables/${enc(existing.id)}`);
        deps.invalidate([['variables', envId]]);
        return { deleted: { key: existing.key, scope, environment_id: envId } };
      },
    }),

    // ------------------------------------------------------------------------- syncs
    defineTool<{ collection_id: string; folder_id?: string; environment_id?: string; dry_run?: boolean }>({
      name: 'sync_swagger_collection',
      title: 'Sync Swagger folder',
      description:
        "Refresh a Swagger folder from its saved spec URL (and spec authentication), like the app's Sync Swagger. dry_run (default true) returns the plan; dry_run false applies it. If the plan removes endpoints, the user confirms in API Lab.",
      tier: 'write',
      timeoutMs: SYNC_TIMEOUT_MS,
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          folder_id: { type: 'string', description: 'The Swagger folder (or one inside it). Optional when there is only one.' },
          environment_id: { type: 'string', description: 'Resolves {{vars}} in the spec URL. Defaults to the active one.' },
          dry_run: { type: 'boolean' },
        },
        required: ['collection_id'],
        additionalProperties: false,
      },
      handler: async (args, context) => {
        const { collection, folders, endpoints } = await loadCollection(args.collection_id);
        const settings = collection.settings as Record<string, any> | undefined;
        const root = pickSourceRoot(folders, settings, args.folder_id, 'swagger');
        const cfg = getFolderSwaggerConfig(root, settings);
        if (!cfg?.baseUrl || !cfg.swaggerPath) throw new Error(`Folder "${root.name}" has no spec URL. Set swagger_base_url and swagger_path with update_folder.`);
        const variables = await specVariables(args.environment_id);
        const form = specAuthFormFromSettings(getStoredSpecAuth(root, settings, 'swagger'));
        const fetchAuth = resolveSpecFetchAuth(form, collection, folders, root.id);
        const specUrl = combineSwaggerUrl(cfg.baseUrl, cfg.swaggerPath);
        let doc: SwaggerDoc;
        try {
          doc = await deps.fetchSwaggerDoc(specUrl, { variables, headers: buildSpecAuthHeaders(fetchAuth, variables) });
        } catch (err) {
          throw new Error(withAuthHint(err instanceof Error ? err.message : String(err)));
        }
        const spec = parseSwaggerSpec(doc, specUrl, cfg.baseUrl.trim());
        if (spec.services.length === 0 || spec.totalEndpoints === 0) throw new Error('No endpoints found in the Swagger specification.');
        const plan = planSwaggerSync(root.id, folders, endpoints, spec);
        const summary = summarizeSwaggerPlan(plan, folders, endpoints);
        const base = { folder: { id: root.id, name: root.name }, spec: { title: spec.title, version: spec.version, endpoints: spec.totalEndpoints } };
        if (args.dry_run !== false) return { ...base, applied: false, plan: summary };

        const removals = swaggerPlanRemovals(plan, folders, endpoints).map((e) => e.id);
        const touched = new Set([...removals, ...plan.endpointsToUpdate.map((u) => u.endpoint.id)]);
        const dirty = endpoints.filter((e) => touched.has(e.id) && deps.isEndpointDirty(e.id));
        if (dirty.length > 0) throw unsavedError('sync_swagger_collection', dirty);
        if (removals.length > 0 || plan.servicesToDelete.length > 0) {
          await deps.confirm(context, {
            tool: 'sync_swagger_collection',
            arguments: args,
            summary: `Sync "${root.name}" removes ${removals.length} endpoint${removals.length === 1 ? '' : 's'}${plan.servicesToDelete.length ? ` and ${plan.servicesToDelete.length} folder${plan.servicesToDelete.length === 1 ? '' : 's'}` : ''}`,
            details: [...summary.folders_to_delete.map((f) => `folder ${f}`), ...summary.endpoints_to_delete].slice(0, 12),
          });
        }
        afterApproval('sync_swagger_collection', context, endpoints, touched);
        let refreshError: string | undefined;
        const result = await reconcilingSync(
          collection.id,
          removals,
          new Set(),
          () => executeSwaggerSync(collection.id, root.id, plan, guardedWrites('sync_swagger_collection', context), undefined, undefined, folders),
          (err) => (refreshError = `Applied, but reloading open tabs failed: ${err instanceof Error ? err.message : String(err)}`)
        );
        deps.endpointsChanged(result.updatedEndpoints);
        const keptWarning = swaggerKeptFoldersWarning(result.keptServiceFolderIds, folders);
        return {
          ...base,
          applied: true,
          ...(keptWarning ? { partial: true, warning: keptWarning } : {}),
          ...(refreshError ? { refresh_error: refreshError } : {}),
          result: {
            created: result.createdEndpointsCount,
            updated: result.updatedEndpointsCount,
            deleted: result.deletedEndpointsCount,
            folders_created: result.createdServicesCount,
            folders_deleted: result.deletedServicesCount,
          },
        };
      },
    }),

    defineTool<{ collection_id: string; folder_id?: string; environment_id?: string; use_tls?: boolean; dry_run?: boolean }>({
      name: 'sync_grpc_reflection_collection',
      title: 'Sync gRPC reflection folder',
      description:
        "Refresh a gRPC reflection folder from its saved server address via server reflection, like the app's Sync Reflection. dry_run (default true) returns the plan; dry_run false applies it. If the plan removes methods, the user confirms in API Lab.",
      tier: 'write',
      timeoutMs: SYNC_TIMEOUT_MS,
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: { type: 'string' },
          folder_id: { type: 'string', description: 'The reflection folder (or one inside it). Optional when there is only one.' },
          environment_id: { type: 'string', description: 'Resolves {{vars}} in the address. Defaults to the active one.' },
          use_tls: { type: 'boolean', description: 'Defaults to the saved setting, or auto-detects from the address.' },
          dry_run: { type: 'boolean' },
        },
        required: ['collection_id'],
        additionalProperties: false,
      },
      handler: async (args, context) => {
        const { collection, folders, endpoints } = await loadCollection(args.collection_id);
        const settings = collection.settings as Record<string, any> | undefined;
        const root = pickSourceRoot(folders, settings, args.folder_id, 'grpc');
        const address = getFolderGrpcUrl(root, settings);
        if (!address) throw new Error(`Folder "${root.name}" has no server address. Set grpc_url with update_folder.`);
        const variables = await specVariables(args.environment_id);
        const savedTls = settings?.grpc_sources?.[root.id]?.use_tls;
        const useTls = args.use_tls ?? (typeof savedTls === 'boolean' ? savedTls : shouldAutoDetectTls(address, variables));
        const form = specAuthFormFromSettings(getStoredSpecAuth(root, settings, 'grpc'));
        const metadata = buildSpecAuthHeaders(resolveSpecFetchAuth(form, collection, folders, root.id), variables);
        const res = await deps.discoverGrpc(
          { server_address: address, use_tls: useTls, ...(Object.keys(metadata).length > 0 ? { metadata } : {}) },
          variables
        );
        if (res.error) throw new Error(withAuthHint(`Reflection failed: ${res.error}`));
        if (!res.services?.length) throw new Error('No services found via gRPC server reflection.');
        const payloads = await generateSamplePayloadsBatch({
          services: res.services,
          serverAddress: address,
          useTls,
          variables,
          metadata,
          generateSamplePayload: deps.sampleGrpc,
          concurrency: 6,
        });
        const plan = planReflectionSync(root.id, folders, endpoints, res.services, payloads, address);
        const summary = summarizeReflectionPlan(plan, folders, endpoints);
        const base = { folder: { id: root.id, name: root.name }, server_address: address, use_tls: useTls, services: res.services.length };
        if (args.dry_run !== false) return { ...base, applied: false, plan: summary };

        const removals = reflectionPlanRemovals(plan, folders, endpoints).map((e) => e.id);
        const touched = new Set([...removals, ...plan.methodsToUpdate.map((u) => u.endpoint.id)]);
        const dirty = endpoints.filter((e) => touched.has(e.id) && deps.isEndpointDirty(e.id));
        if (dirty.length > 0) throw unsavedError('sync_grpc_reflection_collection', dirty);
        if (removals.length > 0 || plan.servicesToDelete.length > 0) {
          await deps.confirm(context, {
            tool: 'sync_grpc_reflection_collection',
            arguments: args,
            summary: `Sync "${root.name}" removes ${removals.length} method${removals.length === 1 ? '' : 's'}${plan.servicesToDelete.length ? ` and ${plan.servicesToDelete.length} service folder${plan.servicesToDelete.length === 1 ? '' : 's'}` : ''}`,
            details: [...summary.services_to_delete.map((s) => `service ${s}`), ...summary.methods_to_delete].slice(0, 12),
          });
        }
        afterApproval('sync_grpc_reflection_collection', context, endpoints, touched);
        // Updated method endpoints are rewritten on the server: open tabs reload them.
        const updatedIds = new Set(plan.methodsToUpdate.map((u) => u.endpoint.id));
        let refreshError: string | undefined;
        const result = await reconcilingSync(
          collection.id,
          removals,
          updatedIds,
          () =>
            executeReflectionSync(
              collection.id,
              root.id,
              address,
              plan,
              payloads,
              guardedWrites('sync_grpc_reflection_collection', context),
              folders,
              undefined,
              undefined,
              endpoints
            ),
          (err) => (refreshError = `Applied, but reloading open tabs failed: ${err instanceof Error ? err.message : String(err)}`)
        );
        return {
          ...base,
          applied: true,
          ...(refreshError ? { refresh_error: refreshError } : {}),
          result: {
            created: result.methodsCreated,
            updated: result.methodsUpdated,
            deleted: result.methodsDeleted,
            services_created: result.servicesCreated,
            services_deleted: result.servicesDeleted,
          },
        };
      },
    }),
  ];
}
