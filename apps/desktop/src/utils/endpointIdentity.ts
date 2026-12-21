/**
 * Endpoint identity, preference and duplicate detection helpers shared by
 * Swagger/OpenAPI sync and gRPC Reflection sync. Implemented in Rust
 * (packages/app-logic/src/sync/identity.rs, where the tests live).
 */

import type { Endpoint } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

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

/** Minimum similarity for a stale endpoint to be treated as a moved one. */
export const MOVED_ROUTE_SIMILARITY_THRESHOLD = 0.75;

type EndpointFacts = [routePath: string, httpKey: string, grpcKey: string, score: number];

function describe(ep: Endpoint, fallbackService = ''): EndpointFacts {
  return unwrapAppLogic<EndpointFacts>(appLogic.identityDescribeEndpoint(JSON.stringify(ep ?? null), fallbackService));
}

/**
 * Normalizes a route path for identity comparison: no scheme/host/`{{BASE_URL}}`/query,
 * no duplicate or trailing slashes, lowercase static segments, `{}` for path params.
 */
export function normalizeRoutePath(rawPath: string | undefined | null): string {
  return appLogic.identityNormalizeRoutePath(String(rawPath ?? ''));
}

/** The normalized route path of an existing HTTP endpoint (prefers `swagger_path`). */
export function getEndpointRoutePath(ep: Endpoint): string {
  return describe(ep)[0];
}

/** Identity key `METHOD /normalized/path` for an HTTP endpoint. */
export function httpIdentityKey(method: string | undefined, path: string | undefined | null): string {
  return appLogic.identityHttpKey(String(method || 'GET'), String(path ?? ''));
}

export function getHttpEndpointKey(ep: Endpoint): string {
  return describe(ep)[1];
}

/** Identity key `package.Service/Method` for a gRPC endpoint. */
export function grpcIdentityKey(service: string | undefined, method: string | undefined): string {
  return appLogic.identityGrpcKey(String(service || ''), String(method || ''));
}

export function getGrpcEndpointKey(ep: Endpoint, fallbackService?: string): string {
  return describe(ep, fallbackService ?? '')[2];
}

/** How much user-authored data an endpoint carries (the most customized wins merges). */
export function endpointCustomizationScore(ep: Endpoint): number {
  return describe(ep)[3];
}

/** Most preferred first: customizations, then newest update, newest creation, id. */
function preferenceOrder(endpoints: Endpoint[]): Endpoint[] {
  const order = unwrapAppLogic<number[]>(appLogic.identityPreferenceOrder(JSON.stringify(endpoints)));
  return order.map((i) => endpoints[i]);
}

export function pickPreferredEndpoint(candidates: Endpoint[]): Endpoint | undefined {
  return candidates.length === 0 ? undefined : preferenceOrder(candidates)[0];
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
  const keys = endpoints.map(keyFn);
  const groups = unwrapAppLogic<{ key: string; keep: number; duplicates: number[] }[]>(
    appLogic.identityFindDuplicates(JSON.stringify(endpoints), JSON.stringify(keys))
  );
  return groups.map((g) => ({
    key: g.key,
    keep: endpoints[g.keep],
    duplicates: g.duplicates.map((i) => endpoints[i]),
  }));
}

/**
 * Copies user-authored config values (auth, scripts, examples, docs) from
 * duplicates into the kept config when the kept entry does not have them.
 */
export function mergeUserCustomizations(
  keptConfig: Record<string, any>,
  duplicates: Endpoint[]
): { config: Record<string, any>; mergedKeys: string[] } {
  return unwrapAppLogic(
    appLogic.identityMergeCustomizations(JSON.stringify(keptConfig ?? {}), JSON.stringify(duplicates))
  );
}

/**
 * Similarity (0..1) between two route paths. Detects moved routes such as
 * `/api/v1/manager/auth/login` -> `/manager/api/v1/auth/login`.
 */
export function routePathSimilarity(a: string, b: string): number {
  return appLogic.identityRouteSimilarity(String(a ?? ''), String(b ?? ''));
}
