/**
 * Swagger 2.0 and OpenAPI 3.x parser and sample payload generator. Implemented in Rust
 * (packages/app-logic/src/openapi, where the tests live); this module keeps the types and
 * caches, and passes documents to the WebAssembly module as JSON text.
 */

import { appLogic, unwrapAppLogic } from './appLogic.ts';

export interface SwaggerFieldSummary {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
  example?: any;
  default?: any;
  enum?: string[];
}

export interface SwaggerEndpointSpecification {
  summary?: string;
  requestTypeName?: string;
  requestFields: SwaggerFieldSummary[];
  responseTypeName?: string;
  responseFields: SwaggerFieldSummary[];
  schemas?: Record<string, SwaggerFieldSummary[]>;
  enums?: Record<string, string[]>;
}

export interface ParsedHttpEndpoint {
  name: string;
  method: string; // 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
  path: string; // e.g. '/manager/api/v1/users' or '/manager/api/v1/users/:id'
  routePath?: string; // Path relative to folder Base URL (includes doc.basePath when applicable)
  fullUrl: string; // e.g. 'http://localhost:9090/manager/api/v1/users/:id' or '{{BASE_URL}}/manager/api/v1/users/:id'
  serviceTag: string; // e.g. 'UserAPI' or 'Default'
  operationId?: string;
  summary?: string;
  description?: string;
  queryParams: [string, string, string?][];
  pathVariables?: [string, string, string?][];
  headers: Record<string, string>;
  headerDescriptions?: Record<string, string>;
  bodyType: 'none' | 'json' | 'form' | 'multipart' | 'text' | 'binary';
  body: string; // JSON string, urlencoded string, or multipart JSON payload
  specification?: SwaggerEndpointSpecification;
}

export interface SwaggerMultipartField {
  name: string;
  value: string;
  enabled?: boolean;
  filename?: string;
  data?: string;
  content_type?: string;
}

export interface SwaggerSamplePayloadResult {
  bodyType: 'json' | 'form' | 'multipart' | 'text';
  body: string;
  multipartFields?: SwaggerMultipartField[];
}

export interface ParsedSwaggerService {
  name: string; // Tag name, e.g. 'AuthAPI'
  endpoints: ParsedHttpEndpoint[];
}

export interface ParsedSwaggerSpec {
  title: string;
  version: string;
  baseUrl: string;
  services: ParsedSwaggerService[];
  totalEndpoints: number;
}

export interface SwaggerDoc {
  swagger?: string;
  openapi?: string;
  info?: {
    title?: string;
    version?: string;
    description?: string;
  };
  host?: string;
  basePath?: string;
  schemes?: string[];
  consumes?: string[];
  produces?: string[];
  servers?: Array<{ url: string; description?: string }>;
  tags?: Array<{ name: string; description?: string }>;
  paths?: Record<string, Record<string, any>>;
  definitions?: Record<string, any>;
  components?: {
    schemas?: Record<string, any>;
  };
}

export interface SwaggerSampleParamsResult {
  queryParams: [string, string, string, boolean][];
  pathVariables: [string, string, string, boolean][];
}

type BodyTypeTarget = 'json' | 'form' | 'multipart' | 'text' | 'binary' | 'none';
type ParamRow = [string, string, string?, boolean?];

/** Documents are serialized once: they can be several megabytes. */
const docJsonCache = new WeakMap<object, string>();

function docJson(doc: SwaggerDoc | null | undefined): string {
  if (!doc || typeof doc !== 'object') return 'null';
  let json = docJsonCache.get(doc);
  if (json === undefined) {
    json = JSON.stringify(doc);
    docJsonCache.set(doc, json);
  }
  return json;
}

const swaggerSpecCache = new WeakMap<SwaggerDoc, Map<string, ParsedSwaggerSpec>>();

/**
 * Parses raw Swagger or OpenAPI JSON into structured services and endpoints. Repeated
 * calls with the same document object and URLs return the same result object.
 */
export function parseSwaggerSpec(
  doc: SwaggerDoc,
  sourceUrl: string,
  customBaseUrl?: string
): ParsedSwaggerSpec {
  const cacheKey = customBaseUrl ? `${sourceUrl}#${customBaseUrl}` : sourceUrl;
  const cacheable = !!doc && typeof doc === 'object';
  let urlMap = cacheable ? swaggerSpecCache.get(doc) : undefined;
  const cached = urlMap?.get(cacheKey);
  if (cached) return cached;

  const result = unwrapAppLogic<ParsedSwaggerSpec>(
    appLogic.openapiParseSpec(docJson(doc), sourceUrl ?? '', customBaseUrl ?? '')
  );
  if (cacheable) {
    if (!urlMap) {
      urlMap = new Map();
      swaggerSpecCache.set(doc, urlMap);
    }
    urlMap.set(cacheKey, result);
  }
  return result;
}

interface RouteIndex {
  endpoints: ParsedHttpEndpoint[];
  json: string;
}

/** What endpoint matching needs, serialized once per parsed spec. */
const routeCache = new WeakMap<ParsedSwaggerSpec, RouteIndex>();

function routesOf(parsed: ParsedSwaggerSpec): RouteIndex {
  let index = routeCache.get(parsed);
  if (!index) {
    const endpoints = parsed.services.flatMap((svc) => svc.endpoints);
    const rows = endpoints.map((ep) => [
      ep.name,
      typeof ep.operationId === 'string' ? ep.operationId : null,
      ep.method,
      ep.fullUrl,
      ep.path,
    ]);
    index = { endpoints, json: JSON.stringify(rows) };
    routeCache.set(parsed, index);
  }
  return index;
}

/**
 * The operation a request corresponds to: a unique name/operationId for the method, then
 * the full URL, the path, the static full path, path templates, then a unique name.
 */
export function findMatchingSwaggerEndpoint(
  parsed: ParsedSwaggerSpec,
  method: string,
  url: string,
  endpointName: string
): ParsedHttpEndpoint | null {
  const { endpoints, json } = routesOf(parsed);
  const index = appLogic.openapiFindRoute(json, method, url, endpointName);
  return index >= 0 ? endpoints[index] : null;
}

interface SampleRequest {
  method: string;
  url: string;
  endpointName: string;
  sourceUrl?: string;
  matched?: ParsedHttpEndpoint | null;
  specification?: SwaggerEndpointSpecification | null;
  targetBodyType?: BodyTypeTarget;
  currentParams?: ParamRow[];
  currentPathVars?: ParamRow[];
}

function sampleRequestJson(request: SampleRequest): string {
  return JSON.stringify({
    ...request,
    matched: request.matched ?? undefined,
    specification: request.specification ?? undefined,
  });
}

/**
 * Resolves example sample payload with detailed format results (JSON, Form, Multipart).
 */
export function resolveSwaggerSampleResult(
  method: string,
  url: string,
  endpointName: string,
  swaggerDoc?: SwaggerDoc | null,
  sourceUrl?: string,
  matchedEndpoint?: ParsedHttpEndpoint | null,
  targetBodyType?: BodyTypeTarget,
  specification?: SwaggerEndpointSpecification | null
): SwaggerSamplePayloadResult | null {
  const request = { method, url, endpointName, sourceUrl, matched: matchedEndpoint, specification, targetBodyType };
  return unwrapAppLogic<SwaggerSamplePayloadResult | null>(
    appLogic.openapiSampleResult(sampleRequestJson(request), docJson(swaggerDoc))
  );
}

/** The body of {@link resolveSwaggerSampleResult}. */
export function resolveSwaggerSamplePayload(
  method: string,
  url: string,
  endpointName: string,
  swaggerDoc?: SwaggerDoc | null,
  sourceUrl?: string,
  matchedEndpoint?: ParsedHttpEndpoint | null,
  targetBodyType?: BodyTypeTarget,
  specification?: SwaggerEndpointSpecification | null
): string | null {
  const result = resolveSwaggerSampleResult(
    method,
    url,
    endpointName,
    swaggerDoc,
    sourceUrl,
    matchedEndpoint,
    targetBodyType,
    specification
  );
  return result ? result.body : null;
}

/**
 * Resolves example query and path parameters from Swagger/OpenAPI spec.
 */
export function resolveSwaggerSampleParams(
  method: string,
  url: string,
  endpointName: string,
  swaggerDoc?: SwaggerDoc | null,
  sourceUrl?: string,
  matchedEndpoint?: ParsedHttpEndpoint | null,
  currentParams: ParamRow[] = [],
  currentPathVars: ParamRow[] = [],
  specification?: SwaggerEndpointSpecification | null
): SwaggerSampleParamsResult | null {
  const request = {
    method,
    url,
    endpointName,
    sourceUrl,
    matched: matchedEndpoint,
    specification,
    currentParams,
    currentPathVars,
  };
  return unwrapAppLogic<SwaggerSampleParamsResult>(
    appLogic.openapiSampleParams(sampleRequestJson(request), docJson(swaggerDoc))
  );
}

/**
 * Normalizes a Base URL template while preserving {{VAR}} variable placeholders.
 * Bare host:port values (e.g. "localhost:8080") default to http://, and trailing slashes are removed.
 */
export function normalizeBaseUrlTemplate(baseUrl: string): string {
  return appLogic.openapiNormalizeBaseUrlTemplate(baseUrl ?? '');
}

/** Combines a Base URL (supporting ports and {{VAR}} templates) and a Swagger JSON path. */
export function combineSwaggerUrl(baseUrl: string, path: string): string {
  return appLogic.openapiCombineUrl(baseUrl ?? '', path ?? '');
}

/** Splits a combined Swagger URL into separate Base URL and Swagger JSON Path parts. */
export function splitSwaggerUrl(swaggerUrl: string): { baseUrl: string; swaggerPath: string } {
  const [baseUrl, swaggerPath] = JSON.parse(appLogic.openapiSplitUrl(swaggerUrl ?? '')) as [string, string];
  return { baseUrl, swaggerPath };
}

/**
 * Normalizes a URL after {{VAR}} substitution: adds http:// when the scheme is missing and
 * collapses duplicate slashes at the authority/path boundary. Unresolved leading {{VAR}}
 * templates are left untouched.
 */
export function normalizeSubstitutedHttpUrl(rawUrl: string): string {
  return appLogic.openapiNormalizeSubstitutedUrl(rawUrl ?? '');
}

/** The URL's path without query, hash or trailing slash; `/` when there is none. */
export function extractUrlPathname(u: string): string {
  return appLogic.openapiUrlPathname(u ?? '');
}

/** True when `actual` matches the path template `pattern` (`{id}` or `:id` segments). */
export function matchPathSegments(pattern: string, actual: string): boolean {
  return appLogic.openapiMatchPathSegments(pattern ?? '', actual ?? '');
}
