/**
 * Endpoint identity, preference and duplicate detection helpers shared by
 * Swagger/OpenAPI sync and gRPC Reflection sync.
 *
 * Pure functions only: no React, no Tauri, no network.
 */

import type { Endpoint } from '@api-lab/api-types';

/** Config keys that hold data the user authored and must survive a sync. */
export const USER_DATA_CONFIG_KEYS = [
  'auth',
  'pre_request_script',
  'before_response_script',
  'post_request_script',
  'post_response_script',
  'examples',
  'docs',
  'notes',
] as const;

function extractPathname(u: string): string {
  const trimmed = (u || '').trim();
  if (!trimmed) return '/';
  const qh = trimmed.search(/[?#]/);
  let rest = qh === -1 ? trimmed : trimmed.slice(0, qh);
  const schemeIdx = rest.indexOf('://');
  if (schemeIdx !== -1) {
    rest = rest.slice(schemeIdx + 3);
    const slash = rest.indexOf('/');
    return slash === -1 ? '/' : rest.slice(slash);
  }
  // Template base like {{BASE_URL}}/api/x or host:port/api/x
  if (rest.startsWith('{{')) {
    const close = rest.indexOf('}}');
    const after = close === -1 ? '' : rest.slice(close + 2);
    return after.startsWith('/') ? after : `/${after}`;
  }
  if (rest.startsWith('/')) return rest;
  const slash = rest.indexOf('/');
  if (slash === -1) {
    return rest.includes(':') || rest.includes('.') ? '/' : `/${rest}`;
  }
  const first = rest.slice(0, slash);
  const looksLikeHost = first.includes('.') || first.includes(':') || first.toLowerCase() === 'localhost';
  return looksLikeHost ? rest.slice(slash) : `/${rest}`;
}

/**
 * Normalizes a route path for identity comparison:
 * - strips query/hash and scheme/host/`{{BASE_URL}}` prefixes
 * - collapses duplicate slashes, drops trailing slash, forces a leading slash
 * - lowercases static segments
 * - replaces path params (`{id}`, `:id`) with a generic `{}` placeholder
 */
export function normalizeRoutePath(rawPath: string | undefined | null): string {
  const pathname = extractPathname(String(rawPath ?? ''));
  const segments = pathname
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg.startsWith(':') || (seg.startsWith('{') && seg.endsWith('}') && !seg.startsWith('{{'))) {
        return '{}';
      }
      return seg.toLowerCase();
    });
  return `/${segments.join('/')}`;
}

/** The normalized route path of an existing HTTP endpoint (prefers `swagger_path`). */
export function getEndpointRoutePath(ep: Endpoint): string {
  const cfg = ep.config || {};
  if (cfg.swagger_path) return normalizeRoutePath(String(cfg.swagger_path));
  return normalizeRoutePath(String(cfg.url || ''));
}

/** Identity key `METHOD /normalized/path` for an HTTP endpoint. */
export function httpIdentityKey(method: string | undefined, path: string | undefined | null): string {
  return `${String(method || 'GET').toUpperCase()} ${normalizeRoutePath(path)}`;
}

export function getHttpEndpointKey(ep: Endpoint): string {
  return `${String(ep.config?.method || 'GET').toUpperCase()} ${getEndpointRoutePath(ep)}`;
}

/** Identity key `package.Service/Method` for a gRPC endpoint. */
export function grpcIdentityKey(service: string | undefined, method: string | undefined): string {
  return `${String(service || '').trim()}/${String(method || '').trim()}`;
}

export function getGrpcEndpointKey(ep: Endpoint, fallbackService?: string): string {
  return grpcIdentityKey(ep.config?.service || fallbackService, ep.config?.method || ep.name);
}

function isMeaningful(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

function hasCustomAuth(auth: any): boolean {
  if (!auth || typeof auth !== 'object') return false;
  const t = String(auth.auth_type || '').toLowerCase();
  return t !== '' && t !== 'inherit';
}

/**
 * Scores how much user-authored data an endpoint carries. Higher means the
 * user invested more in it, so it should win when duplicates are merged.
 */
export function endpointCustomizationScore(ep: Endpoint): number {
  const cfg = ep.config || {};
  let score = 0;
  if (hasCustomAuth(cfg.auth)) score += 4;
  for (const key of USER_DATA_CONFIG_KEYS) {
    if (key === 'auth') continue;
    if (isMeaningful(cfg[key])) score += 3;
  }
  if (Array.isArray(cfg.headers_list) && cfg.headers_list.length > 0) score += 1;
  if ((ep.version ?? 1) > 1) score += Math.min(ep.version - 1, 5);
  return score;
}

function timeOf(value: string | undefined): number {
  const t = value ? Date.parse(value) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Orders endpoints from most to least preferred: user customizations first,
 * then most recently updated, then most recently created, then id (stable).
 */
export function compareEndpointPreference(a: Endpoint, b: Endpoint): number {
  const scoreDiff = endpointCustomizationScore(b) - endpointCustomizationScore(a);
  if (scoreDiff !== 0) return scoreDiff;
  const updatedDiff = timeOf(b.updated_at) - timeOf(a.updated_at);
  if (updatedDiff !== 0) return updatedDiff;
  const createdDiff = timeOf(b.created_at) - timeOf(a.created_at);
  if (createdDiff !== 0) return createdDiff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function pickPreferredEndpoint(candidates: Endpoint[]): Endpoint | undefined {
  if (candidates.length === 0) return undefined;
  return [...candidates].sort(compareEndpointPreference)[0];
}

export interface DuplicateGroup {
  key: string;
  keep: Endpoint;
  duplicates: Endpoint[];
}

/**
 * Groups endpoints by identity key and returns only groups with more than one
 * member. The preferred entry is kept, the rest are reported as duplicates.
 */
export function findDuplicateEndpoints(
  endpoints: Endpoint[],
  keyFn: (ep: Endpoint) => string
): DuplicateGroup[] {
  const groups = new Map<string, Endpoint[]>();
  for (const ep of endpoints) {
    const key = keyFn(ep);
    const list = groups.get(key);
    if (list) list.push(ep);
    else groups.set(key, [ep]);
  }
  const result: DuplicateGroup[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort(compareEndpointPreference);
    result.push({ key, keep: sorted[0], duplicates: sorted.slice(1) });
  }
  return result;
}

/**
 * Copies user-authored config values (auth, scripts, examples, docs) from
 * duplicates into the kept config when the kept entry does not have them.
 * Returns the merged config and the list of keys that were adopted.
 */
export function mergeUserCustomizations(
  keptConfig: Record<string, any>,
  duplicates: Endpoint[]
): { config: Record<string, any>; mergedKeys: string[] } {
  const config = { ...keptConfig };
  const mergedKeys: string[] = [];
  for (const key of USER_DATA_CONFIG_KEYS) {
    const present = key === 'auth' ? hasCustomAuth(config.auth) : isMeaningful(config[key]);
    if (present) continue;
    for (const dup of [...duplicates].sort(compareEndpointPreference)) {
      const candidate = dup.config?.[key];
      const usable = key === 'auth' ? hasCustomAuth(candidate) : isMeaningful(candidate);
      if (usable) {
        config[key] = candidate;
        mergedKeys.push(key);
        break;
      }
    }
  }
  return { config, mergedKeys };
}

/**
 * Similarity (0..1) between two normalized route paths. Detects moved routes
 * such as `/api/v1/manager/auth/login` -> `/manager/api/v1/auth/login`
 * (same segments, reordered => 1.0).
 */
export function routePathSimilarity(a: string, b: string): number {
  const aSegs = normalizeRoutePath(a).split('/').filter(Boolean);
  const bSegs = normalizeRoutePath(b).split('/').filter(Boolean);
  if (aSegs.length === 0 && bSegs.length === 0) return 1;
  if (aSegs.length === 0 || bSegs.length === 0) return 0;

  // Multiset overlap (Dice coefficient)
  const counts = new Map<string, number>();
  for (const s of aSegs) counts.set(s, (counts.get(s) || 0) + 1);
  let overlap = 0;
  for (const s of bSegs) {
    const c = counts.get(s) || 0;
    if (c > 0) {
      overlap++;
      counts.set(s, c - 1);
    }
  }
  let score = (2 * overlap) / (aSegs.length + bSegs.length);

  // The last static segment usually names the action (login, refresh, ...);
  // differing actions strongly suggest different operations.
  const lastA = [...aSegs].reverse().find((s) => s !== '{}');
  const lastB = [...bSegs].reverse().find((s) => s !== '{}');
  if (lastA && lastB && lastA !== lastB) score *= 0.5;

  // Param count mismatch means different resource shapes.
  const paramsA = aSegs.filter((s) => s === '{}').length;
  const paramsB = bSegs.filter((s) => s === '{}').length;
  if (paramsA !== paramsB) score *= 0.5;

  return score;
}

/** Minimum similarity for a stale endpoint to be treated as a moved one. */
export const MOVED_ROUTE_SIMILARITY_THRESHOLD = 0.75;
