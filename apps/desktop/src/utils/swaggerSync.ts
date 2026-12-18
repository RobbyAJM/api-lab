/**
 * Reconciles and synchronizes local Swagger Folders and endpoints with fresh Swagger specifications.
 * Pure logic and testable without UI or active Tauri window.
 */

import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import {
  extractUrlPathname,
  matchPathSegments,
  type ParsedSwaggerSpec,
  type ParsedSwaggerService,
  type ParsedHttpEndpoint,
} from './swaggerParser.ts';
import { computePayloadFieldDiff, type PayloadFieldDiff } from './grpcReflectionSync.ts';
import { getDescendantFolderIds } from './folderTree.ts';
import {
  compareEndpointPreference,
  findDuplicateEndpoints,
  getEndpointRoutePath,
  getHttpEndpointKey,
  httpIdentityKey,
  mergeUserCustomizations,
  MOVED_ROUTE_SIMILARITY_THRESHOLD,
  normalizeRoutePath,
  routePathSimilarity,
} from './endpointIdentity.ts';

export interface SwaggerEndpointDiffSummary {
  methodChange?: { old: string; new: string };
  urlChange?: { old: string; new: string };
  nameChange?: { old: string; new: string };
  summaryChange?: { old: string; new: string };
  queryParamsDiff?: { added: string[]; removed: string[] };
  headersDiff?: { added: string[]; removed: string[] };
  bodyDiff?: PayloadFieldDiff;
  oldBody?: any;
  newBody?: any;
  /** Endpoint is relocated to another service folder (tag changed or old folder removed). */
  folderChange?: { old: string; new: string };
}

export interface SwaggerEndpointUpdateItem {
  endpoint: Endpoint;
  oldEndpoint?: Endpoint;
  newName?: string;
  newConfig: Record<string, any>;
  diffSummary?: SwaggerEndpointDiffSummary;
  /** How the existing endpoint was matched to the spec operation. */
  matchedBy?: SwaggerMatchReason;
  /** Move the endpoint into this existing service folder. */
  targetFolderId?: string;
  /** Move the endpoint into the service folder created for this service during the sync. */
  targetServiceName?: string;
  /** Duplicate endpoints folded into this one (they are deleted). */
  mergedDuplicates?: { endpointId: string; endpointName: string }[];
  /** User data keys adopted from duplicates (auth, scripts, examples...). */
  mergedKeys?: string[];
}

export interface SwaggerEndpointCreateItem {
  folderId: string;
  serviceName: string;
  endpoint: ParsedHttpEndpoint;
  payload?: any;
  headers?: Record<string, string>;
}

export type SyncRemovalReason = 'stale' | 'duplicate';

export interface SwaggerEndpointDeleteItem {
  endpointId: string;
  endpointName: string;
  /** 'stale': operation no longer in the spec. 'duplicate': same method + path as a kept endpoint. */
  reason?: SyncRemovalReason;
  method?: string;
  path?: string;
  duplicateOfId?: string;
  duplicateOfName?: string;
}

export interface SwaggerSyncPlan {
  servicesToDelete: { folderId: string; serviceName: string; reason?: SyncRemovalReason }[];
  servicesToCreate: ParsedSwaggerService[];
  endpointsToCreate: SwaggerEndpointCreateItem[];
  endpointsToDelete: SwaggerEndpointDeleteItem[];
  endpointsToUpdate: SwaggerEndpointUpdateItem[];
}

/**
 * Reconciles an existing JSON payload with a fresh schema-generated payload:
 * 1. Preserves non-empty values the user already edited.
 * 2. Injects new keys present in the fresh schema.
 * 3. Prunes keys removed from the fresh schema.
 */
export function reconcileHttpPayload(
  current: any,
  fresh: any
): { updatedPayload: any; changed: boolean } {
  // If either is not an object or is null/array, fallback to fresh if current empty
  if (
    typeof current !== 'object' ||
    current === null ||
    Array.isArray(current) ||
    typeof fresh !== 'object' ||
    fresh === null ||
    Array.isArray(fresh)
  ) {
    const isCurrentEmpty =
      current === null ||
      current === undefined ||
      current === '' ||
      (typeof current === 'object' && Object.keys(current).length === 0);

    if (isCurrentEmpty) {
      return { updatedPayload: fresh, changed: true };
    }
    return { updatedPayload: current, changed: false };
  }

  let changed = false;
  const result: Record<string, any> = {};

  // 1. Reconcile matching keys and add new keys
  for (const [key, freshVal] of Object.entries(fresh)) {
    if (key in current) {
      const curVal = current[key];
      if (
        typeof curVal === 'object' &&
        curVal !== null &&
        typeof freshVal === 'object' &&
        freshVal !== null
      ) {
        const nested = reconcileHttpPayload(curVal, freshVal);
        result[key] = nested.updatedPayload;
        if (nested.changed) changed = true;
      } else {
        result[key] = curVal;
      }
    } else {
      result[key] = freshVal;
      changed = true;
    }
  }

  // 2. Detect if keys were dropped
  for (const key of Object.keys(current)) {
    if (!(key in fresh)) {
      changed = true;
    }
  }

  return { updatedPayload: result, changed };
}

export type SwaggerMatchReason = 'operationId' | 'path' | 'name' | 'similarity';

export interface SwaggerEndpointMatch {
  existing: Endpoint;
  fresh: ParsedHttpEndpoint;
  matchedBy: SwaggerMatchReason;
  /** Other existing endpoints that are duplicates of the same operation. */
  duplicates: Endpoint[];
}

export interface SwaggerMatchResult {
  matches: SwaggerEndpointMatch[];
  unmatchedExisting: Endpoint[];
  unmatchedFresh: ParsedHttpEndpoint[];
}

/** Normalized route path of a parsed spec operation (relative to the folder Base URL). */
export function getFreshRoutePath(fep: ParsedHttpEndpoint): string {
  return normalizeRoutePath(fep.routePath || fep.path || extractUrlPathname(fep.fullUrl));
}

/** Identity key `METHOD /normalized/path` of a parsed spec operation. */
export function getFreshEndpointKey(fep: ParsedHttpEndpoint): string {
  return httpIdentityKey(fep.method, getFreshRoutePath(fep));
}

function freshPathCandidates(fep: ParsedHttpEndpoint): Set<string> {
  return new Set([
    getFreshRoutePath(fep),
    normalizeRoutePath(fep.path),
    normalizeRoutePath(extractUrlPathname(fep.fullUrl)),
  ]);
}

function existingPathCandidates(ep: Endpoint): Set<string> {
  const out = new Set<string>([getEndpointRoutePath(ep)]);
  if (ep.config?.url) out.add(normalizeRoutePath(extractUrlPathname(String(ep.config.url))));
  return out;
}

function sameMethod(ep: Endpoint, fep: ParsedHttpEndpoint): boolean {
  return String(ep.config?.method || '').toUpperCase() === fep.method.toUpperCase();
}

function matchesByOperationId(ep: Endpoint, fep: ParsedHttpEndpoint): boolean {
  const opId = fep.operationId?.trim();
  if (!opId) return false;
  if (ep.config?.operation_id) return String(ep.config.operation_id).trim() === opId;
  return ep.name === opId;
}

/**
 * Values that occur more than once among the fresh operations. Combined specs
 * often reuse short operationIds (`List`, `Get`) across services, so such
 * values cannot identify a single operation and must not drive matching.
 */
export function findAmbiguousValues(
  freshEndpoints: ParsedHttpEndpoint[],
  pick: (fep: ParsedHttpEndpoint) => string | undefined
): Set<string> {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const fep of freshEndpoints) {
    const value = pick(fep)?.trim();
    if (!value) continue;
    if (seen.has(value)) ambiguous.add(value);
    else seen.add(value);
  }
  return ambiguous;
}

function matchesByMethodAndPath(ep: Endpoint, fep: ParsedHttpEndpoint): boolean {
  if (!sameMethod(ep, fep)) return false;
  const freshPaths = freshPathCandidates(fep);
  for (const p of existingPathCandidates(ep)) {
    if (freshPaths.has(p)) return true;
  }
  return false;
}

/** Same method and same canonical route (`swagger_path`, else URL pathname) as the operation. */
function matchesByCanonicalRoute(ep: Endpoint, fep: ParsedHttpEndpoint): boolean {
  return getHttpEndpointKey(ep) === getFreshEndpointKey(fep);
}

/** A stored operation_id, when present, agrees with the operation's operationId. */
function operationIdsCompatible(ep: Endpoint, fep: ParsedHttpEndpoint): boolean {
  const stored = ep.config?.operation_id ? String(ep.config.operation_id).trim() : '';
  const fresh = fep.operationId?.trim() || '';
  return !stored || !fresh || stored === fresh;
}

function urlRouteKey(method: string | undefined, url: string): string {
  return httpIdentityKey(method, normalizeRoutePath(extractUrlPathname(url)));
}

/**
 * Builds a veto: `veto(ep, fep)` is true when `ep` carries positive evidence that it
 * belongs to a *different* operation of the fresh spec, so a route alias, name,
 * template or similarity match must not pair it with `fep`.
 *
 * Evidence: its stored `operation_id` is the unique operationId of another
 * operation, or its stored URL pathname is exactly another operation's URL pathname
 * (and not this one's). Stored `swagger_path` values are not comparable across a
 * Base URL change (a spec basePath moves between the Base URL and the route), while
 * the effective URL pathname stays put.
 */
export function createOwnershipVeto(
  freshEndpoints: ParsedHttpEndpoint[],
  ambiguousOpIds: Set<string> = findAmbiguousValues(freshEndpoints, (f) => f.operationId)
): (ep: Endpoint, fep: ParsedHttpEndpoint) => boolean {
  const opIdOwner = new Map<string, ParsedHttpEndpoint>();
  const urlOwners = new Map<string, ParsedHttpEndpoint[]>();
  for (const fep of freshEndpoints) {
    const opId = fep.operationId?.trim();
    if (opId && !ambiguousOpIds.has(opId)) opIdOwner.set(opId, fep);
    const key = urlRouteKey(fep.method, fep.fullUrl);
    urlOwners.set(key, [...(urlOwners.get(key) || []), fep]);
  }
  return (ep, fep) => {
    const stored = ep.config?.operation_id ? String(ep.config.operation_id).trim() : '';
    const opOwner = stored ? opIdOwner.get(stored) : undefined;
    if (opOwner && opOwner !== fep) return true;
    if (!ep.config?.url) return false;
    const owners = urlOwners.get(urlRouteKey(ep.config.method, String(ep.config.url)));
    return Boolean(owners && !owners.includes(fep));
  };
}

/** Legacy fuzzy fallback: the spec path template matches a concrete path the user typed. */
function matchesByPathTemplate(ep: Endpoint, fep: ParsedHttpEndpoint): boolean {
  if (!sameMethod(ep, fep)) return false;
  const curPath = ep.config?.swagger_path
    ? String(ep.config.swagger_path).replace(/\/+$/, '') || '/'
    : extractUrlPathname(String(ep.config?.url || ''));
  const freshPath = (fep.routePath || extractUrlPathname(fep.fullUrl)).replace(/\/+$/, '') || '/';
  return matchPathSegments(freshPath, curPath);
}

/**
 * Matches existing endpoints to fresh spec operations one-to-one.
 *
 * Tiers (each existing endpoint and each operation is used at most once):
 *  1. method + canonical route (`METHOD /normalized/route`, base path included)
 *  2. `operationId` (stored `config.operation_id`, or a name equal to the operationId),
 *     only when the operationId is unique in the fresh spec
 *  3. method + path alias (raw path without base path, or the URL pathname)
 *  4. name (legacy: endpoints named after the raw path or operationId), only unique names
 *  5. method + path template (concrete path typed over a `{param}` template)
 *  6. similarity: same method, route segments mostly equal (e.g. reordered
 *     prefix after an upstream move), only when the pairing is unambiguous
 *
 * Every tier except operationId skips a pairing when the endpoint provably
 * belongs to another operation (see `createOwnershipVeto`).
 *
 * When several existing endpoints match the same operation in one tier, the
 * one with the most user customizations (then the newest) wins. The others
 * are true duplicates and are reported on the match.
 */
export function matchSwaggerEndpoints(
  existingEndpoints: Endpoint[],
  freshEndpoints: ParsedHttpEndpoint[]
): SwaggerMatchResult {
  const pool = new Set<Endpoint>(existingEndpoints);
  const matchesByFresh = new Map<ParsedHttpEndpoint, SwaggerEndpointMatch>();

  const ambiguousOpIds = findAmbiguousValues(freshEndpoints, (f) => f.operationId);
  const ambiguousNames = findAmbiguousValues(freshEndpoints, (f) => f.name);
  const belongsElsewhere = createOwnershipVeto(freshEndpoints, ambiguousOpIds);

  const runTier = (
    reason: SwaggerMatchReason,
    predicate: (ep: Endpoint, fep: ParsedHttpEndpoint) => boolean
  ) => {
    for (const fep of freshEndpoints) {
      if (matchesByFresh.has(fep)) continue;
      // The operationId tier is itself ownership evidence; every other tier yields
      // to an endpoint's positive evidence that it belongs to another operation.
      const candidates = [...pool].filter(
        (ep) => predicate(ep, fep) && (reason === 'operationId' || !belongsElsewhere(ep, fep))
      );
      if (candidates.length === 0) continue;
      const sorted = [...candidates].sort(compareEndpointPreference);
      const keep = sorted[0];
      pool.delete(keep);
      // Only candidates with the operation's canonical identity are true duplicates.
      // A path alias (raw vs base-path-prefixed route) is not enough: it can belong
      // to a different operation, so such candidates stay in the pool.
      const freshKey = getFreshEndpointKey(fep);
      const duplicates: Endpoint[] = [];
      for (const other of sorted.slice(1)) {
        if ((reason === 'operationId' || reason === 'path') && getHttpEndpointKey(other) === freshKey) {
          duplicates.push(other);
          pool.delete(other);
        }
      }
      matchesByFresh.set(fep, { existing: keep, fresh: fep, matchedBy: reason, duplicates });
    }
  };

  // Canonical method + route is the strongest identity: lock those pairs first so a
  // shared operationId or name can never pull an endpoint onto another route.
  runTier('path', matchesByCanonicalRoute);
  runTier(
    'operationId',
    (ep, fep) => !ambiguousOpIds.has(fep.operationId?.trim() || '') && matchesByOperationId(ep, fep)
  );
  // Path aliases (raw vs base-path-prefixed route, URL pathname) after the stronger
  // identities (with a basePath, one operation's alias can equal another's route),
  // but before names: a display name must not override contradicting route evidence.
  runTier('path', matchesByMethodAndPath);
  runTier('name', (ep, fep) => !ambiguousNames.has(fep.name.trim()) && ep.name === fep.name);
  runTier('path', matchesByPathTemplate);

  // Similarity tier: mutual best, unambiguous pairs only.
  const unmatchedFresh = freshEndpoints.filter((f) => !matchesByFresh.has(f));
  const scored: { ep: Endpoint; fep: ParsedHttpEndpoint; score: number }[] = [];
  for (const fep of unmatchedFresh) {
    for (const ep of pool) {
      if (!sameMethod(ep, fep) || belongsElsewhere(ep, fep)) continue;
      const score = routePathSimilarity(getEndpointRoutePath(ep), getFreshRoutePath(fep));
      if (score >= MOVED_ROUTE_SIMILARITY_THRESHOLD) scored.push({ ep, fep, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const usedFresh = new Set<ParsedHttpEndpoint>();
  for (const cand of scored) {
    if (usedFresh.has(cand.fep) || !pool.has(cand.ep)) continue;
    const tiedForFresh = scored.filter(
      (s) => s.fep === cand.fep && s.score === cand.score && pool.has(s.ep) && s.ep !== cand.ep
    );
    const tiedForExisting = scored.filter(
      (s) => s.ep === cand.ep && s.score === cand.score && !usedFresh.has(s.fep) && s.fep !== cand.fep
    );
    if (tiedForFresh.length > 0 || tiedForExisting.length > 0) continue; // ambiguous
    usedFresh.add(cand.fep);
    pool.delete(cand.ep);
    matchesByFresh.set(cand.fep, { existing: cand.ep, fresh: cand.fep, matchedBy: 'similarity', duplicates: [] });
  }

  const matches = freshEndpoints
    .map((f) => matchesByFresh.get(f))
    .filter((m): m is SwaggerEndpointMatch => Boolean(m));

  // Leftover endpoints that collapse onto a matched operation are duplicates of it,
  // not stale entries: same canonical identity, or a legacy path alias of it (e.g.
  // stored without the base path) whose stored operationId does not contradict it.
  // Folding them merges their customizations instead of deleting them as stale.
  const matchByKey = new Map<string, SwaggerEndpointMatch>();
  for (const m of matches) matchByKey.set(getFreshEndpointKey(m.fresh), m);
  for (const ep of [...pool]) {
    const m =
      matchByKey.get(getHttpEndpointKey(ep)) ||
      matches.find(
        (c) => matchesByMethodAndPath(ep, c.fresh) && operationIdsCompatible(ep, c.fresh) && !belongsElsewhere(ep, c.fresh)
      );
    if (m) {
      m.duplicates.push(ep);
      pool.delete(ep);
    }
  }

  return {
    matches,
    unmatchedExisting: existingEndpoints.filter((ep) => pool.has(ep)),
    unmatchedFresh: freshEndpoints.filter((f) => !matchesByFresh.has(f)),
  };
}

function buildEndpointUpdate(
  match: Endpoint,
  fep: ParsedHttpEndpoint
): SwaggerEndpointUpdateItem | null {
  let curPayload: any = {};
  if (match.config?.body) {
    try {
      curPayload = JSON.parse(match.config.body);
    } catch {
      curPayload = match.config.body;
    }
  }

  let updatedPayload: any = curPayload;
  let changed = false;
  let bodyDiff: PayloadFieldDiff = { added: [], removed: [], changed: [] };

  if (fep.body) {
    let freshPayload: any = {};
    try {
      freshPayload = JSON.parse(fep.body);
    } catch {
      freshPayload = fep.body;
    }
    const rec = reconcileHttpPayload(curPayload, freshPayload);
    updatedPayload = rec.updatedPayload;
    changed = rec.changed;
    bodyDiff = computePayloadFieldDiff(curPayload, updatedPayload);
  }

  const curBaseAndPath = (match.config?.url || '').split('?')[0];
  const freshBaseAndPath = fep.fullUrl.split('?')[0];
  const nameChanged = match.name !== fep.name;
  const urlChanged = curBaseAndPath !== freshBaseAndPath;
  const methodChanged = match.config?.method?.toUpperCase() !== fep.method.toUpperCase();
  const summaryChanged = Boolean(
    match.config?.summary && fep.summary && match.config.summary !== fep.summary
  );

  const oldParamKeys = extractQueryParamKeys(match.config?.query_params, match.config?.url);
  const newParamKeys = extractQueryParamKeys(fep.queryParams, fep.fullUrl);
  const addedParams = newParamKeys.filter((k) => !oldParamKeys.includes(k));
  const removedParams = oldParamKeys.filter((k) => !newParamKeys.includes(k));
  const queryParamsDiff =
    addedParams.length > 0 || removedParams.length > 0
      ? { added: addedParams, removed: removedParams }
      : undefined;

  const oldHeaderKeys = extractHeaderKeys(match.config?.headers);
  const newHeaderKeys = extractHeaderKeys(fep.headers);
  const addedHeaders = newHeaderKeys.filter((k) => !oldHeaderKeys.includes(k));
  const removedHeaders = oldHeaderKeys.filter((k) => !newHeaderKeys.includes(k));
  const headersDiff =
    addedHeaders.length > 0 || removedHeaders.length > 0
      ? { added: addedHeaders, removed: removedHeaders }
      : undefined;

  const hasBodyDiff =
    bodyDiff.added.length > 0 || bodyDiff.removed.length > 0 || bodyDiff.changed.length > 0;

  const hasMeaningfulPayload = Boolean(
    fep.body || (match.config?.body && match.config.body !== '{}' && match.config.body !== '')
  );

  if (
    !changed &&
    !urlChanged &&
    !methodChanged &&
    !summaryChanged &&
    !nameChanged &&
    !queryParamsDiff &&
    !headersDiff
  ) {
    return null;
  }

  const curQueryString = (match.config?.url || '').includes('?')
    ? '?' + (match.config?.url || '').split('?')[1]
    : '';
  const targetUrl = `${freshBaseAndPath}${curQueryString}`;

  const newConfig: Record<string, any> = {
    ...match.config,
    url: targetUrl,
    swagger_path: fep.routePath ?? fep.path,
    method: fep.method,
    summary: fep.summary ?? match.config?.summary,
    specification: fep.specification ?? match.config?.specification,
    query_params: match.config?.query_params?.length ? match.config.query_params : fep.queryParams,
    path_variables: fep.pathVariables,
    headers: fep.headers,
    header_descriptions: fep.headerDescriptions,
    body_type: fep.bodyType,
    body: fep.body
      ? typeof updatedPayload === 'object' && updatedPayload !== null
        ? JSON.stringify(updatedPayload, null, 2)
        : String(updatedPayload || '')
      : match.config?.body || '',
  };
  if (fep.operationId) newConfig.operation_id = fep.operationId;

  return {
    endpoint: match,
    oldEndpoint: match,
    newName: nameChanged ? fep.name : undefined,
    newConfig,
    diffSummary: {
      methodChange: methodChanged ? { old: match.config?.method || 'GET', new: fep.method } : undefined,
      urlChange: urlChanged ? { old: curBaseAndPath, new: freshBaseAndPath } : undefined,
      nameChange: nameChanged ? { old: match.name, new: fep.name } : undefined,
      summaryChange: summaryChanged ? { old: match.config?.summary, new: fep.summary! } : undefined,
      queryParamsDiff,
      headersDiff,
      bodyDiff: hasBodyDiff ? bodyDiff : undefined,
      oldBody: hasMeaningfulPayload ? curPayload : undefined,
      newBody: hasMeaningfulPayload ? updatedPayload : undefined,
    },
  };
}

function extractQueryParamKeys(params: any, url?: string): string[] {
  const keys: string[] = [];
  if (Array.isArray(params) && params.length > 0) {
    for (const item of params) {
      if (Array.isArray(item) && item[0]) {
        keys.push(String(item[0]));
      } else if (item && typeof item === 'object' && item.key) {
        keys.push(String(item.key));
      }
    }
  } else if (url && url.includes('?')) {
    const qs = url.split('?')[1];
    if (qs) {
      const searchParams = new URLSearchParams(qs);
      for (const k of searchParams.keys()) {
        if (!keys.includes(k)) {
          keys.push(k);
        }
      }
    }
  }
  return keys;
}

function extractHeaderKeys(headers: any): string[] {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    const keys: string[] = [];
    for (const h of headers) {
      if (Array.isArray(h) && h[0]) {
        keys.push(String(h[0]));
      } else if (h && typeof h === 'object' && h.key) {
        keys.push(String(h.key));
      }
    }
    return keys;
  }
  if (typeof headers === 'object') {
    return Object.keys(headers);
  }
  return [];
}

/**
 * Plans the Swagger reconciliation between existing folders/endpoints and the freshly parsed Swagger spec.
 *
 * Matching runs across the whole Swagger root subtree (not per service folder), so endpoints
 * that moved between tags, live in user subfolders, or changed path upstream are updated in
 * place instead of being deleted and recreated. A dedupe pass guarantees that no two endpoints
 * in the subtree end up with the same method + normalized path.
 */
export function planSwaggerSync(
  rootFolderId: string,
  existingFolders: CollectionFolder[],
  existingEndpoints: Endpoint[],
  freshSpec: ParsedSwaggerSpec
): SwaggerSyncPlan {
  const subtreeIds = getDescendantFolderIds(existingFolders, rootFolderId);
  const serviceFolders = existingFolders.filter((f) => f.parent_folder_id === rootFolderId);
  const serviceFolderIds = new Set(serviceFolders.map((f) => f.id));

  const freshServiceMap = new Map<string, ParsedSwaggerService>();
  for (const s of freshSpec.services) {
    freshServiceMap.set(s.name, s);
  }

  const httpEndpoints = existingEndpoints.filter(
    (e) => e.protocol !== 'grpc' && Boolean(e.folder_id) && subtreeIds.has(e.folder_id as string)
  );

  // Canonical folder per service name; same-name siblings are duplicate folders.
  const directCount = new Map<string, number>();
  for (const ep of httpEndpoints) {
    if (ep.folder_id) directCount.set(ep.folder_id, (directCount.get(ep.folder_id) || 0) + 1);
  }
  const canonicalFolder = new Map<string, CollectionFolder>();
  for (const sf of serviceFolders) {
    const cur = canonicalFolder.get(sf.name);
    if (!cur || (directCount.get(sf.id) || 0) > (directCount.get(cur.id) || 0)) {
      canonicalFolder.set(sf.name, sf);
    }
  }

  const servicesToDelete: SwaggerSyncPlan['servicesToDelete'] = [];
  const servicesToCreate: ParsedSwaggerService[] = [];
  const endpointsToCreate: SwaggerSyncPlan['endpointsToCreate'] = [];
  const endpointsToDelete: SwaggerSyncPlan['endpointsToDelete'] = [];
  const endpointsToUpdate: SwaggerSyncPlan['endpointsToUpdate'] = [];

  // 1. Detect deleted (and duplicate) service folders
  for (const sf of serviceFolders) {
    if (!freshServiceMap.has(sf.name)) {
      servicesToDelete.push({ folderId: sf.id, serviceName: sf.name, reason: 'stale' });
    } else if (canonicalFolder.get(sf.name)?.id !== sf.id) {
      servicesToDelete.push({ folderId: sf.id, serviceName: sf.name, reason: 'duplicate' });
    }
  }
  const doomedFolderIds = new Set<string>();
  for (const s of servicesToDelete) {
    for (const id of getDescendantFolderIds(existingFolders, s.folderId)) doomedFolderIds.add(id);
  }

  // 2. Match every fresh operation against every endpoint in the subtree
  const serviceOfFresh = new Map<ParsedHttpEndpoint, string>();
  const freshAll: ParsedHttpEndpoint[] = [];
  for (const s of freshSpec.services) {
    for (const fep of s.endpoints) {
      serviceOfFresh.set(fep, s.name);
      freshAll.push(fep);
    }
  }
  const { matches, unmatchedExisting, unmatchedFresh } = matchSwaggerEndpoints(httpEndpoints, freshAll);

  const deleted = new Set<string>();
  const pushDelete = (item: SwaggerSyncPlan['endpointsToDelete'][number]) => {
    if (deleted.has(item.endpointId)) return;
    deleted.add(item.endpointId);
    endpointsToDelete.push(item);
  };

  // 3. Matched endpoints: update in place, move out of doomed/mismatched service folders,
  //    and fold duplicates into the kept entry.
  for (const m of matches) {
    const serviceName = serviceOfFresh.get(m.fresh) || m.fresh.serviceTag;
    const target = canonicalFolder.get(serviceName);
    const curFolderId = m.existing.folder_id || '';
    const curFolder = existingFolders.find((f) => f.id === curFolderId);
    const inWrongServiceFolder =
      serviceFolderIds.has(curFolderId) && curFolder !== undefined && curFolder.name !== serviceName;
    const mustMove =
      doomedFolderIds.has(curFolderId) || (inWrongServiceFolder && target?.id !== curFolderId);

    let update = buildEndpointUpdate(m.existing, m.fresh);

    let mergedKeys: string[] = [];
    if (m.duplicates.length > 0) {
      const merged = mergeUserCustomizations(update?.newConfig ?? m.existing.config ?? {}, m.duplicates);
      mergedKeys = merged.mergedKeys;
      if (mergedKeys.length > 0) {
        update = update
          ? { ...update, newConfig: merged.config }
          : { endpoint: m.existing, oldEndpoint: m.existing, newConfig: merged.config, diffSummary: {} };
      }
    }

    if (mustMove && !update) {
      update = {
        endpoint: m.existing,
        oldEndpoint: m.existing,
        newConfig: { ...m.existing.config },
        diffSummary: {},
      };
    }

    if (update) {
      update.matchedBy = m.matchedBy;
      if (mustMove) {
        if (target && !doomedFolderIds.has(target.id)) update.targetFolderId = target.id;
        else update.targetServiceName = serviceName;
        update.diffSummary = { ...(update.diffSummary || {}), folderChange: { old: curFolder?.name || '', new: serviceName } };
      }
      if (m.duplicates.length > 0) {
        update.mergedDuplicates = m.duplicates.map((d) => ({ endpointId: d.id, endpointName: d.name }));
        if (mergedKeys.length > 0) update.mergedKeys = mergedKeys;
      }
      endpointsToUpdate.push(update);
    }

    for (const dup of m.duplicates) {
      pushDelete({
        endpointId: dup.id,
        endpointName: dup.name,
        reason: 'duplicate',
        method: String(dup.config?.method || '').toUpperCase() || undefined,
        path: getEndpointRoutePath(dup),
        duplicateOfId: m.existing.id,
        duplicateOfName: m.existing.name,
      });
    }
  }

  // 4. Unmatched existing endpoints: stale in service folders, kept elsewhere (user subfolders/root)
  const keptLeftovers: Endpoint[] = [];
  for (const ep of unmatchedExisting) {
    const fid = ep.folder_id || '';
    if (doomedFolderIds.has(fid)) continue; // removed with its folder
    if (serviceFolderIds.has(fid)) {
      pushDelete({
        endpointId: ep.id,
        endpointName: ep.name,
        reason: 'stale',
        method: String(ep.config?.method || '').toUpperCase() || undefined,
        path: getEndpointRoutePath(ep),
      });
    } else {
      keptLeftovers.push(ep);
    }
  }

  // 5. Final dedupe safety net over everything that survives the sync
  const finalKey = new Map<string, string>();
  for (const m of matches) finalKey.set(m.existing.id, getFreshEndpointKey(m.fresh));
  const matchedIds = new Set(matches.map((m) => m.existing.id));
  const survivors = [...matches.map((m) => m.existing), ...keptLeftovers];
  for (const group of findDuplicateEndpoints(survivors, (ep) => finalKey.get(ep.id) || getHttpEndpointKey(ep))) {
    const members = [group.keep, ...group.duplicates];
    const keep = members.find((ep) => matchedIds.has(ep.id)) || group.keep;
    for (const dup of members) {
      if (dup.id === keep.id) continue;
      pushDelete({
        endpointId: dup.id,
        endpointName: dup.name,
        reason: 'duplicate',
        method: String(dup.config?.method || '').toUpperCase() || undefined,
        path: getEndpointRoutePath(dup),
        duplicateOfId: keep.id,
        duplicateOfName: keep.name,
      });
    }
  }

  // 6. New operations: into the existing service folder, or a new service folder
  const newByService = new Map<string, ParsedHttpEndpoint[]>();
  for (const fep of unmatchedFresh) {
    const serviceName = serviceOfFresh.get(fep) || fep.serviceTag;
    const folder = canonicalFolder.get(serviceName);
    if (folder && !doomedFolderIds.has(folder.id)) {
      let samplePayload: any = undefined;
      if (fep.body) {
        try {
          samplePayload = JSON.parse(fep.body);
        } catch {
          samplePayload = fep.body;
        }
      }
      endpointsToCreate.push({
        folderId: folder.id,
        serviceName,
        endpoint: fep,
        payload: samplePayload,
        headers: fep.headers,
      });
    } else {
      const list = newByService.get(serviceName) || [];
      list.push(fep);
      newByService.set(serviceName, list);
    }
  }

  // Services without a usable folder need one: for new operations and for moved endpoints
  const movedIntoNew = new Set(
    endpointsToUpdate.map((u) => u.targetServiceName).filter((n): n is string => Boolean(n))
  );
  for (const s of freshSpec.services) {
    const folder = canonicalFolder.get(s.name);
    if (folder && !doomedFolderIds.has(folder.id)) continue;
    const newEndpoints = newByService.get(s.name) || [];
    if (newEndpoints.length > 0 || movedIntoNew.has(s.name)) {
      servicesToCreate.push({ name: s.name, endpoints: newEndpoints });
    }
  }

  return {
    servicesToDelete,
    servicesToCreate,
    endpointsToCreate,
    endpointsToDelete,
    endpointsToUpdate,
  };
}

export interface SwaggerSyncProgressInfo {
  message: string;
  percent: number;
  current?: number;
  total?: number;
}

export interface SwaggerSyncAbortSignal {
  aborted: boolean;
}

export interface SyncApiCaller {
  post: (path: string, body: any) => Promise<any>;
  patch: (path: string, body: any) => Promise<any>;
  delete: (path: string) => Promise<any>;
}

function buildCreateConfig(ep: ParsedHttpEndpoint): Record<string, any> {
  const config: Record<string, any> = {
    method: ep.method,
    url: ep.fullUrl,
    swagger_path: ep.routePath ?? ep.path,
    summary: ep.summary,
    query_params: ep.queryParams,
    path_variables: ep.pathVariables,
    headers: ep.headers,
    header_descriptions: ep.headerDescriptions,
    body_type: ep.bodyType,
    body: ep.body,
    specification: ep.specification,
  };
  if (ep.operationId) config.operation_id = ep.operationId;
  return config;
}

/**
 * Executes the planned Swagger sync actions against the workspace API.
 */
/**
 * The warning for a sync that kept folders (see `keptServiceFolderIds`), or null when it kept
 * none: those folders still hold an endpoint the sync meant to move out of them.
 */
export function swaggerKeptFoldersWarning(
  keptFolderIds: readonly string[],
  folders: ReadonlyArray<{ id: string; name: string }>
): string | null {
  if (keptFolderIds.length === 0) return null;
  const names = keptFolderIds.map((id) => folders.find((f) => f.id === id)?.name ?? id);
  const n = names.length;
  return (
    `Kept ${n} folder${n === 1 ? '' : 's'} (${names.join(', ')}): an endpoint the sync keeps could not be moved out, ` +
    'and deleting the folder would delete it. Run the sync again.'
  );
}

export async function executeSwaggerSync(
  collectionId: string,
  rootFolderId: string,
  plan: SwaggerSyncPlan,
  api: SyncApiCaller,
  onProgress?: (info: SwaggerSyncProgressInfo | string) => void,
  signal?: SwaggerSyncAbortSignal,
  /** The collection's folders before the sync, so a kept folder also covers its subfolders. */
  folders?: CollectionFolder[]
): Promise<{
  deletedEndpointsCount: number;
  deletedServicesCount: number;
  createdServicesCount: number;
  createdEndpointsCount: number;
  updatedEndpointsCount: number;
  updatedEndpoints: Endpoint[];
  /** Folders not deleted because an endpoint the plan keeps could not be moved out of them. */
  keptServiceFolderIds: string[];
}> {
  if (signal?.aborted) {
    return {
      deletedEndpointsCount: 0,
      deletedServicesCount: 0,
      createdServicesCount: 0,
      createdEndpointsCount: 0,
      updatedEndpointsCount: 0,
      updatedEndpoints: [],
      keptServiceFolderIds: [],
    };
  }

  let deletedEndpointsCount = 0;
  let deletedServicesCount = 0;
  let createdServicesCount = 0;
  let createdEndpointsCount = 0;
  let updatedEndpointsCount = 0;
  const updatedEndpoints: Endpoint[] = [];

  const endpointsToCreate: Array<{
    name: string;
    protocol: 'http';
    folder_id: string;
    config: any;
  }> = [];
  const createdFolderByService = new Map<string, string>();

  // Order matters: create folders/endpoints and move matched endpoints first, delete last,
  // so a folder deletion (which cascades) never takes a moved endpoint with it.

  // 1. Create new service folders and collect their endpoints
  for (const s of plan.servicesToCreate) {
    if (signal?.aborted) break;
    try {
      const createdFolder = await api.post(`/collections/${collectionId}/folders`, {
        name: s.name,
        parent_folder_id: rootFolderId,
      });
      createdServicesCount++;
      if (createdFolder?.id) createdFolderByService.set(s.name, createdFolder.id);

      for (const ep of s.endpoints) {
        endpointsToCreate.push({
          name: ep.name,
          protocol: 'http',
          folder_id: createdFolder.id,
          config: buildCreateConfig(ep),
        });
      }
    } catch {
      // ignore
    }
  }

  // 2. Collect new endpoints in existing folders
  for (const c of plan.endpointsToCreate) {
    if (signal?.aborted) break;
    endpointsToCreate.push({
      name: c.endpoint.name,
      protocol: 'http',
      folder_id: c.folderId,
      config: buildCreateConfig(c.endpoint),
    });
  }

  const total =
    plan.servicesToDelete.length +
    plan.endpointsToDelete.length +
    endpointsToCreate.length +
    plan.endpointsToUpdate.length;
  let done = 0;

  // 3. Batch create endpoints in chunks of 50
  const CHUNK_SIZE = 50;
  for (let i = 0; i < endpointsToCreate.length; i += CHUNK_SIZE) {
    if (signal?.aborted) break;
    const chunk = endpointsToCreate.slice(i, i + CHUNK_SIZE);

    let batchSuccess = false;
    try {
      await api.post(`/collections/${collectionId}/endpoints/batch`, {
        endpoints: chunk,
      });
      batchSuccess = true;
      createdEndpointsCount += chunk.length;
      done += chunk.length;
    } catch {
      batchSuccess = false;
    }

    if (!batchSuccess) {
      for (const ep of chunk) {
        if (signal?.aborted) break;
        try {
          await api.post(`/collections/${collectionId}/endpoints`, ep);
          createdEndpointsCount++;
          done++;
        } catch {
          // ignore
        }
      }
    }

    const percent = 40 + Math.round((done / Math.max(total, 1)) * 55);
    onProgress?.({
      message: `Creating endpoints: ${createdEndpointsCount}/${endpointsToCreate.length}...`,
      percent: Math.min(percent, 95),
      current: done,
      total,
    });
  }

  // 4. Update (and relocate) existing endpoints. A move that fails leaves the endpoint in its
  // old folder: deleting that folder later would delete the endpoint with it.
  const unmovedFrom = new Set<string>();
  for (const u of plan.endpointsToUpdate) {
    if (signal?.aborted) break;
    let moving = false;
    try {
      const patchBody: Record<string, any> = {
        config: u.newConfig,
      };
      if (u.newName) {
        patchBody.name = u.newName;
      }
      const targetFolderId =
        u.targetFolderId || (u.targetServiceName ? createdFolderByService.get(u.targetServiceName) : undefined);
      if (targetFolderId && targetFolderId !== u.endpoint.folder_id) {
        patchBody.folder_id = targetFolderId;
        moving = true;
      } else if (!targetFolderId && u.targetServiceName && u.endpoint.folder_id) {
        // Its destination folder could not be created: the endpoint stays where it is, and that
        // folder must stay too (the config update below still applies).
        unmovedFrom.add(u.endpoint.folder_id);
      }
      const updated = await api.patch(`/endpoints/${u.endpoint.id}`, patchBody);
      if (updated && typeof updated === 'object' && updated.id) {
        updatedEndpoints.push(updated as Endpoint);
      }
      updatedEndpointsCount++;
      done++;

      const percent = 40 + Math.round((done / Math.max(total, 1)) * 55);
      onProgress?.({
        message: `Updating endpoints: ${updatedEndpointsCount}/${plan.endpointsToUpdate.length}...`,
        percent: Math.min(percent, 95),
        current: done,
        total,
      });
    } catch {
      if (moving && u.endpoint.folder_id) unmovedFrom.add(u.endpoint.folder_id);
    }
  }

  // 5. Delete stale and duplicate endpoints
  for (const d of plan.endpointsToDelete) {
    if (signal?.aborted) break;
    try {
      await api.delete(`/endpoints/${d.endpointId}`);
      deletedEndpointsCount++;
      done++;
    } catch {
      // ignore
    }
  }

  // 6. Delete removed (or duplicate) service folders, except those still holding an endpoint
  // the plan keeps (in the folder itself or one of its subfolders).
  const keptServiceFolderIds: string[] = [];
  const holdsUnmoved = (folderId: string) => {
    if (unmovedFrom.size === 0) return false;
    if (unmovedFrom.has(folderId)) return true;
    if (!folders) return false;
    const inside = getDescendantFolderIds(folders, folderId);
    return [...unmovedFrom].some((id) => inside.has(id));
  };
  for (const s of plan.servicesToDelete) {
    if (signal?.aborted) break;
    if (holdsUnmoved(s.folderId)) {
      keptServiceFolderIds.push(s.folderId);
      continue;
    }
    try {
      await api.delete(`/folders/${s.folderId}`);
      deletedServicesCount++;
      done++;
    } catch {
      // ignore
    }
  }

  if (!signal?.aborted) {
    onProgress?.({ message: 'Finalizing collection settings...', percent: 100 });
  }

  return {
    deletedEndpointsCount,
    deletedServicesCount,
    createdServicesCount,
    createdEndpointsCount,
    updatedEndpointsCount,
    updatedEndpoints,
    keptServiceFolderIds,
  };
}
