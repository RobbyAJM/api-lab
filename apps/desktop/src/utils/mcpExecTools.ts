/**
 * Phase 2 MCP tools: send saved endpoints and ad-hoc requests through the same pipeline as the
 * editors, read the last response, preview `{{var}}` substitution, export cURL, and gRPC
 * reflection (pure: every effect goes through {@link ExecToolDeps}).
 *
 * Output safety:
 * - values of sensitive or secret-named environment variables are replaced with `[masked]`
 *   anywhere in the output (request, response, logs), including values scripts set;
 * - request and response headers with secret names are `[redacted]`, other strings go through
 *   `redactText`;
 * - response bodies are returned as received (capped), because reading them is the point.
 */

import type {
  CollectionFolder,
  Collection,
  Endpoint,
  GrpcExecutionRequest,
  GrpcExecutionResponse,
  GrpcReflectionRequest,
  GrpcReflectionResponse,
  GrpcSamplePayloadRequest,
  GrpcSamplePayloadResponse,
  HttpAuth,
  HttpExecutionRequest,
  HttpExecutionResponse,
  VariableResponse,
} from '@api-lab/api-types';
import { buildCurlCommand } from './curlExport.ts';
import { syncEnvironmentVariables, type EnvSyncApi } from './envSync.ts';
import { buildAuthHeader, mergeFolderSettings } from './folderSettings.ts';
import type { HookTestResult } from './hookRunner.ts';
import { parseUrlQueryParams, type HttpBodyType, type QueryParamRow } from './httpRequest.ts';
import { MASKED, isTemplateOnly, redactForMcp, shouldMaskVariable } from './mcpRedact.ts';
import { defineTool, type McpToolDefinition } from './mcpTools.ts';
import { extractPathVariables, syncPathVariablesWithKeys } from './pathVariables.ts';
import { REDACTED, isSensitiveName, redactHeader, redactText } from './redact.ts';
import {
  applyGrpcRequestAuth,
  buildGrpcExecutionRequest,
  buildHttpExecutionRequest,
  describeGrpcDraftRequest,
  describeHttpDraftRequest,
  effectiveGrpcTarget,
  effectiveHttpUrl,
  enabledRowMap,
  grpcDraftFromConfig,
  grpcProtocol,
  httpDraftFromConfig,
  httpProtocol,
  requestScriptsFromConfig,
  runRequestPipeline,
  substituteDeep,
  type GrpcDraft,
  type HttpDraft,
  type KeyValueRow,
  type PipelineProtocol,
  type RequestScripts,
} from './requestPipeline.ts';
import type { ExecutedRequestMeta } from './responseViewerUtils.ts';
import { preRequestBlockedMessage } from './scriptChainRunner.ts';
import { effectiveValue } from './variableResolution.ts';
import { applyCollectionSettingsToHttp } from './collectionSettings.ts';

export interface LastResponse {
  executed: ExecutedRequestMeta | null;
  http: HttpExecutionResponse | null;
  grpc: GrpcExecutionResponse | null;
}

export interface ExecToolDeps {
  get: <T>(path: string) => Promise<T>;
  /** Writes for `pm.environment.set` sync. */
  envApi: EnvSyncApi;
  isSignedIn: () => boolean;
  getActiveEnvironmentId: () => string | null;
  executeHttp: (req: HttpExecutionRequest, variables: Record<string, string>) => Promise<HttpExecutionResponse>;
  executeGrpc: (req: GrpcExecutionRequest, variables: Record<string, string>) => Promise<GrpcExecutionResponse>;
  discoverGrpc: (req: GrpcReflectionRequest, variables: Record<string, string>) => Promise<GrpcReflectionResponse>;
  sampleGrpc: (req: GrpcSamplePayloadRequest, variables: Record<string, string>) => Promise<GrpcSamplePayloadResponse>;
  /** Shows a send of a saved endpoint in its tab, like a send from the UI. */
  sink: {
    executing: (endpointId: string, executing: boolean) => void;
    executed: (endpointId: string, meta: ExecutedRequestMeta) => void;
    httpResponse: (endpointId: string, response: HttpExecutionResponse) => void;
    grpcResponse: (endpointId: string, response: GrpcExecutionResponse) => void;
  };
  getLastResponse: (endpointId: string) => LastResponse;
  /** Variables of this environment changed (refresh caches). */
  onEnvironmentChanged: (environmentId: string) => void;
}

/** Calls wait up to 60 s for the webview; leave room for scripts. */
export const MAX_TIMEOUT_MS = 55_000;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const MAX_LOG_LINES = 100;
const MAX_LOG_CHARS = 1000;
const MIN_SECRET_LENGTH = 4;

const enc = encodeURIComponent;

// ------------------------------------------------------------------------------- environment

export interface LoadedEnvironment {
  id: string | null;
  variables: Record<string, string>;
  /** Keys whose values must never be shown. */
  maskedKeys: Set<string>;
}

export function environmentFromVariables(id: string | null, vars: VariableResponse[]): LoadedEnvironment {
  const variables: Record<string, string> = {};
  const maskedKeys = new Set<string>();
  for (const v of vars) {
    variables[v.key] = effectiveValue(v);
    if (shouldMaskVariable(v)) maskedKeys.add(v.key);
  }
  return { id, variables, maskedKeys };
}

/** Values to hide: masked keys and secret-named keys, longest first. */
export function secretValues(maskedKeys: Set<string>, ...maps: Record<string, string>[]): string[] {
  const out = new Set<string>();
  for (const map of maps) {
    for (const [key, value] of Object.entries(map)) {
      if ((maskedKeys.has(key) || isSensitiveName(key)) && typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) {
        out.add(value);
      }
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Replaces every occurrence of a secret value in strings, deeply. */
export function maskSecrets<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  if (typeof value === 'string') {
    let out: string = value;
    for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(MASKED);
    return out as T;
  }
  if (Array.isArray(value)) return value.map((item) => maskSecrets(item, secrets)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskSecrets(v, secrets);
    return out as T;
  }
  return value;
}

/** Variables with masked ones left as `{{KEY}}` references (for previews and cURL). */
export function previewVariables(env: LoadedEnvironment): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env.variables)) {
    if (!env.maskedKeys.has(key) && !isSensitiveName(key)) out[key] = value;
  }
  return out;
}

const VAR_RE = /\{\{\s*([\w.-]+)\s*\}\}/g;
const AUTH_SCHEME_RE = /^(Bearer|Basic|Token|Digest)\s+/i;

/**
 * A secret-named header/param value, redacted unless it is only a `{{variable}}` reference
 * (optionally after an auth scheme): `Bearer {{TOKEN}}` stays, `Bearer sk_live…` does not.
 */
export function redactUnlessTemplate(name: string, value: string): string {
  if (!isSensitiveName(name)) return value;
  const scheme = AUTH_SCHEME_RE.exec(value)?.[0] ?? '';
  const rest = value.slice(scheme.length);
  return isTemplateOnly(rest) ? value : `${scheme}${REDACTED}`;
}

/** `{{var}}` names left in a string after substitution. */
export function unresolvedVariables(text: string): string[] {
  return [...new Set([...text.matchAll(VAR_RE)].map((m) => m[1]))];
}

// --------------------------------------------------------------------------------- overrides

export interface HttpOverrides {
  method?: string;
  url?: string;
  headers?: Record<string, string | null>;
  query?: Record<string, string | null>;
  path_variables?: Record<string, string>;
  body?: unknown;
  body_type?: HttpBodyType;
}

function upsertRows<R extends [string, string, ...unknown[]]>(
  rows: R[],
  changes: Record<string, string | null> | undefined,
  make: (key: string, value: string) => R,
  enable: (row: R, value: string) => R,
  caseInsensitive: boolean
): R[] {
  if (!changes) return rows;
  let out = [...rows];
  const same = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (const [key, value] of Object.entries(changes)) {
    const matches = out.filter((row) => same(row[0], key));
    if (value === null) {
      out = out.filter((row) => !same(row[0], key));
    } else if (matches.length > 0) {
      let replaced = false;
      out = out.flatMap((row) => {
        if (!same(row[0], key)) return [row];
        if (replaced) return [];
        replaced = true;
        return [enable(row, value)];
      });
    } else {
      out.push(make(key, value));
    }
  }
  return out;
}

/** One-off changes on top of a saved HTTP request (the saved endpoint is not modified). */
export function applyHttpOverrides(draft: HttpDraft, o: HttpOverrides = {}): HttpDraft {
  let next: HttpDraft = { ...draft };
  if (o.method) next.method = o.method.toUpperCase();
  if (o.url !== undefined) {
    next.url = o.url;
    // A query string in the new URL replaces the saved query rows.
    if (o.url.includes('?')) next.queryParams = parseUrlQueryParams(o.url, []);
  }
  next.headers = upsertRows<KeyValueRow>(
    next.headers,
    o.headers,
    (k, v) => [k, v, '', true],
    (row, v) => [row[0], v, row[2], true],
    true
  );
  next.queryParams = upsertRows<QueryParamRow>(
    next.queryParams,
    o.query,
    (k, v) => [k, v, '', true],
    (row, v) => [row[0], v, row[2] ?? '', true],
    false
  );
  if (o.body !== undefined) {
    if (typeof o.body === 'string') {
      next.body = o.body;
    } else {
      next.body = JSON.stringify(o.body, null, 2);
      if (!o.body_type) next.bodyType = 'json';
    }
  }
  if (o.body_type) next.bodyType = o.body_type;
  if (o.path_variables) {
    next = {
      ...next,
      pathVariables: next.pathVariables.map((row) =>
        Object.prototype.hasOwnProperty.call(o.path_variables, row[0]) ? [row[0], String(o.path_variables![row[0]]), row[2], true] : row
      ),
    };
  }
  return next;
}

/** Path variable rows matching the keys in `url`, keeping values (overrides applied again after). */
export function syncPathRows(draft: HttpDraft, url: string, overrides: Record<string, string> | undefined): HttpDraft {
  const synced = syncPathVariablesWithKeys(draft.pathVariables, extractPathVariables(url)) as KeyValueRow[];
  return applyHttpOverrides({ ...draft, pathVariables: synced }, { path_variables: overrides });
}

// ----------------------------------------------------------------------------------- shaping

const BINARY_TYPE_RE =
  /^(image|audio|video|font)\/|application\/(octet-stream|pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-protobuf|vnd\.ms-|vnd\.openxmlformats)/i;

export interface ShapedBody {
  content_type: string | null;
  total_bytes: number;
  truncated: boolean;
  /** Parsed JSON when the whole body is JSON. */
  json?: unknown;
  /** Text body (or the first `max_body_bytes` of it). */
  text?: string;
  /** Binary bodies are described, not returned. */
  binary?: true;
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | null {
  if (!headers) return null;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

export function shapeBody(body: string | null | undefined, contentType: string | null, maxBytes: number): ShapedBody {
  const text = body ?? '';
  const bytes = new TextEncoder().encode(text);
  const base = { content_type: contentType, total_bytes: bytes.length };
  if (contentType && BINARY_TYPE_RE.test(contentType)) return { ...base, truncated: false, binary: true };
  const truncated = bytes.length > maxBytes;
  if (!truncated) {
    const trimmed = text.trim();
    if ((contentType?.includes('json') || /^[[{]/.test(trimmed)) && trimmed) {
      try {
        return { ...base, truncated: false, json: JSON.parse(trimmed) };
      } catch {
        // Not JSON after all.
      }
    }
    return { ...base, truncated: false, text };
  }
  return { ...base, truncated: true, text: new TextDecoder().decode(bytes.slice(0, maxBytes)) };
}

export function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k] = redactHeader(k, String(v));
  return out;
}

export function shapeHttpResponse(r: HttpExecutionResponse, maxBytes: number) {
  return {
    status_code: r.status_code,
    status_text: r.status_text,
    time_ms: r.response_time_ms,
    size_bytes: r.response_size_bytes,
    headers: redactHeaders(r.headers),
    ...(r.error ? { error: r.error } : {}),
    rewritten_by_script: Boolean(r.original_response),
    body: shapeBody(r.body, headerValue(r.headers, 'content-type'), maxBytes),
  };
}

export function shapeGrpcResponse(r: GrpcExecutionResponse, maxBytes: number) {
  const raw = r.body === null || r.body === undefined ? '' : JSON.stringify(r.body);
  const body: ShapedBody =
    raw.length > maxBytes
      ? { content_type: 'application/json', total_bytes: raw.length, truncated: true, text: raw.slice(0, maxBytes) }
      : { content_type: 'application/json', total_bytes: raw.length, truncated: false, json: r.body ?? null };
  return {
    status_code: r.status_code,
    status_message: r.status_message,
    time_ms: r.response_time_ms,
    size_bytes: r.response_size_bytes,
    metadata: redactHeaders(r.metadata),
    ...(r.error ? { error: r.error } : {}),
    rewritten_by_script: Boolean(r.original_response),
    body,
  };
}

export function shapeExecuted(meta: ExecutedRequestMeta | null, maxBytes: number) {
  if (!meta) return null;
  if (meta.http) {
    const h = meta.http;
    return {
      protocol: 'http',
      method: h.method,
      url: redactText(h.url),
      headers: redactHeaders(h.headers),
      query: (h.queryParams ?? []).map(([k, v]) => [k, isSensitiveName(k) ? REDACTED : redactText(v)]),
      body_type: h.bodyType ?? null,
      body: h.body === undefined ? null : shapeBody(redactText(h.body), null, maxBytes),
      ...(h.bodyBeforeScripts !== undefined ? { body_changed_by_scripts: true } : {}),
    };
  }
  if (meta.grpc) {
    const g = meta.grpc;
    return {
      protocol: 'grpc',
      server_address: g.serverAddress,
      service: g.service,
      method: g.method,
      metadata: redactHeaders(g.metadata),
      payload: redactForMcp(g.payload ?? null),
    };
  }
  return null;
}

export function shapeTests(tests: HookTestResult[]) {
  return tests.map((t) => ({
    name: t.name,
    status: t.status ?? (t.passed ? 'pass' : 'fail'),
    ...(t.error ? { error: t.error } : {}),
    ...(t.warning ? { warning: t.warning } : {}),
  }));
}

export function shapeLogs(logs: string[]): string[] {
  return logs.slice(-MAX_LOG_LINES).map((line) => (line.length > MAX_LOG_CHARS ? `${line.slice(0, MAX_LOG_CHARS)}…` : line));
}

// ----------------------------------------------------------------------------------- running

interface RunContext<TReq> {
  endpoint: { id: string; name: string } | null;
  collectionId: string | null;
  folderId: string | null;
  request: TReq;
  requestScripts: RequestScripts | null;
  scope: { collection: Collection; folders: CollectionFolder[] } | null;
  env: LoadedEnvironment;
  syncEnvironment: boolean;
  maxBytes: number;
}

interface ProtocolBinding<TReq, TRes> {
  protocol: PipelineProtocol<TReq, TRes>;
  describeDraft: (req: TReq) => ExecutedRequestMeta;
  record: (endpointId: string, response: TRes) => void;
  failed: (error: string) => TRes;
  blocked: (error: string) => TRes;
  shape: (response: TRes, maxBytes: number) => unknown;
}

async function runAndShape<TReq extends object, TRes extends object>(
  deps: ExecToolDeps,
  ctx: RunContext<TReq>,
  binding: ProtocolBinding<TReq, TRes>
) {
  const id = ctx.endpoint?.id ?? null;
  const loadScope = ctx.scope
    ? { collection: async () => ctx.scope!.collection, folders: async () => ctx.scope!.folders }
    : {
        collection: () => deps.get<Collection>(`/collections/${enc(ctx.collectionId ?? '')}`),
        folders: () => deps.get<CollectionFolder[]>(`/collections/${enc(ctx.collectionId ?? '')}/folders`),
      };
  let executed: ExecutedRequestMeta | null = binding.describeDraft(ctx.request);
  let finalVariables = ctx.env.variables;
  const base = { endpoint: ctx.endpoint, environment_id: ctx.env.id };
  const finish = <T,>(value: T) => maskSecrets(value, secretValues(ctx.env.maskedKeys, ctx.env.variables, finalVariables));

  if (id) {
    deps.sink.executing(id, true);
    deps.sink.executed(id, executed);
  }
  try {
    const result = await runRequestPipeline(
      {
        collectionId: ctx.collectionId,
        folderId: ctx.folderId,
        request: ctx.request,
        variables: ctx.env.variables,
        requestScripts: ctx.requestScripts,
        loadScope,
      },
      binding.protocol,
      {
        onExecuted: (meta) => {
          executed = meta;
          if (id) deps.sink.executed(id, meta);
        },
        onResponse: (response) => {
          if (id) binding.record(id, response);
        },
      }
    );
    finalVariables = result.variables;

    if (result.outcome === 'blocked') {
      if (id) binding.record(id, binding.blocked(result.error));
      return finish({
        ...base,
        outcome: 'blocked',
        error: preRequestBlockedMessage(result.error),
        request: shapeExecuted(executed, ctx.maxBytes),
        tests: shapeTests(result.tests),
        logs: shapeLogs(result.logs),
      });
    }

    const changed = Object.keys(result.variables).filter((k) => ctx.env.variables[k] !== result.variables[k]);
    const masked = (k: string) => ctx.env.maskedKeys.has(k) || isSensitiveName(k);
    const environment: Record<string, unknown> = {
      variables_set: Object.fromEntries(changed.map((k) => [k, masked(k) ? MASKED : result.variables[k]])),
      synced_keys: [] as string[],
    };
    if (ctx.syncEnvironment && ctx.env.id && changed.length > 0) {
      try {
        const sync = await syncEnvironmentVariables(ctx.env.variables, result.variables, ctx.env.id, deps.envApi);
        environment.synced_keys = sync.syncedKeys;
        if (sync.syncedCount > 0) deps.onEnvironmentChanged(ctx.env.id);
      } catch (err) {
        environment.sync_error = err instanceof Error ? err.message : String(err);
      }
    }
    const tests = shapeTests(result.tests);
    return finish({
      ...base,
      outcome: 'sent',
      request: shapeExecuted(result.executed, ctx.maxBytes),
      response: binding.shape(result.response, ctx.maxBytes),
      tests,
      tests_failed: tests.filter((t) => t.status === 'fail').length,
      script_error: result.scriptError,
      logs: shapeLogs(result.logs),
      environment,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (id) binding.record(id, binding.failed(message));
    return finish({ ...base, outcome: 'failed', error: message, request: shapeExecuted(executed, ctx.maxBytes) });
  } finally {
    if (id) deps.sink.executing(id, false);
  }
}

function httpBinding(deps: ExecToolDeps): ProtocolBinding<HttpExecutionRequest, HttpExecutionResponse> {
  const empty = (status_text: string, error: string): HttpExecutionResponse => ({
    status_code: 0,
    status_text,
    response_time_ms: 0,
    response_size_bytes: 0,
    headers: {},
    body: '',
    error,
  });
  return {
    protocol: httpProtocol(deps.executeHttp),
    describeDraft: describeHttpDraftRequest,
    record: deps.sink.httpResponse,
    failed: (error) => empty('Execution Failed', error),
    blocked: (error) => empty('Pre-request Script Error', preRequestBlockedMessage(error)),
    shape: shapeHttpResponse,
  };
}

function grpcBinding(deps: ExecToolDeps, auth: HttpAuth | undefined): ProtocolBinding<GrpcExecutionRequest, GrpcExecutionResponse> {
  const empty = (status_code: number, status_message: string, error: string): GrpcExecutionResponse => ({
    status_code,
    status_message,
    response_time_ms: 0,
    response_size_bytes: 0,
    metadata: {},
    body: null,
    error,
  });
  return {
    protocol: grpcProtocol(deps.executeGrpc, auth),
    describeDraft: describeGrpcDraftRequest,
    record: deps.sink.grpcResponse,
    failed: (error) => empty(14, 'Execution Failed', error),
    blocked: (error) => empty(2, 'Pre-request Script Error', preRequestBlockedMessage(error)),
    shape: shapeGrpcResponse,
  };
}

function clampTimeout(value: number | undefined): number {
  return Math.max(1000, Math.min(value ?? 30_000, MAX_TIMEOUT_MS));
}

function clampBodyBytes(value: number | undefined): number {
  return Math.max(256, Math.min(value ?? DEFAULT_MAX_BODY_BYTES, 1024 * 1024));
}

function isStreamingGrpc(config: Record<string, any>): boolean {
  const type = config.stream_type;
  return type === 'omni_stream' || type === 'bidi_stream';
}

// --------------------------------------------------------------------------------------- tools

const sendOptions = {
  environment_id: { type: 'string', description: 'Environment for {{variables}}. Defaults to the active one.' },
  run_scripts: { type: 'boolean', description: 'Run pre-request/before-response/post-response scripts (default true).' },
  sync_environment: {
    type: 'boolean',
    description: 'Save variables set by pm.environment.set to the environment, as the app does (default true).',
  },
  timeout_ms: { type: 'integer', description: `Request timeout (default 30000, max ${MAX_TIMEOUT_MS}).` },
  max_body_bytes: { type: 'integer', description: 'Cap for returned bodies (default 65536, max 1048576).' },
} as const;

const inheritFrom = {
  type: 'object',
  description: 'Use this collection (and folder) for inherited auth, headers, timeout and scripts.',
  properties: { collection_id: { type: 'string' }, folder_id: { type: 'string' } },
  required: ['collection_id'],
  additionalProperties: false,
} as const;

interface SendOptions {
  environment_id?: string;
  run_scripts?: boolean;
  sync_environment?: boolean;
  timeout_ms?: number;
  max_body_bytes?: number;
}

export function createExecTools(deps: ExecToolDeps): McpToolDefinition[] {
  const requireSignIn = () => {
    if (!deps.isSignedIn()) throw new Error('Not signed in. Sign in to API Lab, then retry.');
  };

  // Environments live on the server; signed out, only an explicit environment_id is an error.
  const loadEnvironment = async (explicit: string | undefined): Promise<LoadedEnvironment> => {
    if (explicit) requireSignIn();
    if (!deps.isSignedIn()) return { id: null, variables: {}, maskedKeys: new Set() };
    const id = explicit || deps.getActiveEnvironmentId();
    if (!id) return { id: null, variables: {}, maskedKeys: new Set() };
    const vars = await deps.get<VariableResponse[]>(`/environments/${enc(id)}/variables`);
    return environmentFromVariables(id, vars);
  };

  const loadScope = async (collectionId: string) => {
    requireSignIn();
    const [collection, folders] = await Promise.all([
      deps.get<Collection>(`/collections/${enc(collectionId)}`),
      deps.get<CollectionFolder[]>(`/collections/${enc(collectionId)}/folders`),
    ]);
    return { collection, folders };
  };

  return [
    defineTool<SendOptions & { endpoint_id: string; overrides?: HttpOverrides & { payload?: unknown; metadata?: Record<string, string | null>; server_address?: string } }>({
      name: 'send_endpoint',
      title: 'Send endpoint',
      description:
        'Sends a saved HTTP or unary gRPC endpoint exactly like the Send button: environment variables, ' +
        'collection/folder auth and headers, and pre-request/before-response/post-response scripts. ' +
        'The response also appears in the endpoint tab. Optional one-off overrides do not change the saved endpoint. ' +
        'Returns the resolved request, response, script test results, logs and variables scripts set.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          overrides: {
            type: 'object',
            description:
              'HTTP: method, url (a query string in it replaces saved params), headers / query ({name: value}, null removes), ' +
              'path_variables, body (string, or object sent as JSON), body_type. gRPC: payload, metadata, server_address.',
            properties: {
              method: { type: 'string' },
              url: { type: 'string' },
              headers: { type: 'object' },
              query: { type: 'object' },
              path_variables: { type: 'object' },
              body: {},
              body_type: { type: 'string', enum: ['none', 'json', 'text', 'form', 'multipart', 'binary'] },
              payload: {},
              metadata: { type: 'object' },
              server_address: { type: 'string' },
            },
            additionalProperties: false,
          },
          ...sendOptions,
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        requireSignIn();
        const ep = await deps.get<Endpoint>(`/endpoints/${enc(args.endpoint_id)}`);
        const config = (ep.config ?? {}) as Record<string, any>;
        if (ep.protocol === 'fix') throw new Error('FIX endpoints use sessions; send_endpoint supports HTTP and unary gRPC.');
        if (ep.protocol === 'grpc' && isStreamingGrpc(config)) {
          throw new Error(`${ep.name} is a streaming gRPC method; send_endpoint supports unary calls only.`);
        }
        const [scope, env] = await Promise.all([loadScope(ep.collection_id), loadEnvironment(args.environment_id)]);
        const o = args.overrides ?? {};
        const common = {
          endpoint: { id: ep.id, name: ep.name },
          collectionId: ep.collection_id,
          folderId: ep.folder_id ?? null,
          requestScripts: args.run_scripts === false ? null : requestScriptsFromConfig(config),
          scope,
          env,
          syncEnvironment: args.sync_environment !== false,
          maxBytes: clampBodyBytes(args.max_body_bytes),
        };

        if (ep.protocol === 'grpc') {
          let draft: GrpcDraft = grpcDraftFromConfig(config);
          if (o.server_address) draft = { ...draft, serverAddress: o.server_address };
          if (o.payload !== undefined) {
            draft = { ...draft, payload: typeof o.payload === 'string' ? o.payload : JSON.stringify(o.payload) };
          }
          if (o.metadata) {
            draft = {
              ...draft,
              metadata: upsertRows<KeyValueRow>(draft.metadata, o.metadata, (k, v) => [k, v, '', true], (r, v) => [r[0], v, r[2], true], true),
            };
          }
          const target = o.server_address
            ? { serverAddress: o.server_address, useTls: draft.useTls }
            : effectiveGrpcTarget(draft, ep, scope.folders, scope.collection.settings, env.variables);
          const built = buildGrpcExecutionRequest(draft, target, clampTimeout(args.timeout_ms));
          if (!built.ok) throw new Error(built.error);
          return runAndShape(deps, { ...common, request: built.request }, grpcBinding(deps, draft.auth));
        }

        let draft = applyHttpOverrides(httpDraftFromConfig(config), o);
        const url = o.url !== undefined ? draft.url : effectiveHttpUrl(draft.url, ep, scope.folders, scope.collection.settings);
        draft = syncPathRows(draft, url, o.path_variables);
        const request = buildHttpExecutionRequest(draft, url, clampTimeout(args.timeout_ms));
        return runAndShape(deps, { ...common, request }, httpBinding(deps));
      },
    }),

    defineTool<
      SendOptions & {
        method?: string;
        url: string;
        headers?: Record<string, string>;
        query?: Record<string, string>;
        body?: unknown;
        body_type?: HttpBodyType;
        auth?: HttpAuth;
        inherit_from?: { collection_id: string; folder_id?: string };
      }
    >({
      name: 'send_http_request',
      title: 'Send HTTP request',
      description:
        'Sends an ad-hoc HTTP request with {{variable}} substitution. With inherit_from it also gets that ' +
        "collection/folder's auth, headers, timeout and scripts. Nothing is saved.",
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', description: 'Default GET.' },
          url: { type: 'string' },
          headers: { type: 'object', description: '{name: value}' },
          query: { type: 'object', description: '{name: value}, added to any query string in url.' },
          body: { description: 'String, or an object sent as JSON.' },
          body_type: { type: 'string', enum: ['none', 'json', 'text', 'form', 'multipart', 'binary'] },
          auth: {
            type: 'object',
            description: 'auth_type: inherit | none | bearer | basic | custom, with token / username, password / header_name, header_value.',
          },
          inherit_from: inheritFrom,
          ...sendOptions,
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const [scope, env] = await Promise.all([
          args.inherit_from ? loadScope(args.inherit_from.collection_id) : Promise.resolve(null),
          loadEnvironment(args.environment_id),
        ]);
        const folderId = args.inherit_from?.folder_id ?? null;
        if (scope && folderId && !scope.folders.some((f) => f.id === folderId)) {
          throw new Error(`Folder ${folderId} is not in collection ${scope.collection.name}.`);
        }
        const hasBody = args.body !== undefined && args.body !== '';
        const base = httpDraftFromConfig({
          method: args.method?.toUpperCase() || 'GET',
          url: args.url,
          body_type: args.body_type ?? (hasBody ? (typeof args.body === 'string' ? 'text' : 'json') : 'none'),
          auth: args.auth ?? { auth_type: scope ? 'inherit' : 'none' },
        });
        let draft = applyHttpOverrides(base, { headers: args.headers, query: args.query, body: args.body });
        draft = syncPathRows(draft, draft.url, undefined);
        const request = buildHttpExecutionRequest(draft, draft.url, clampTimeout(args.timeout_ms));
        return runAndShape(
          deps,
          {
            endpoint: null,
            collectionId: scope ? scope.collection.id : null,
            folderId,
            request,
            requestScripts: args.run_scripts === false || !scope ? null : requestScriptsFromConfig({}),
            scope,
            env,
            syncEnvironment: args.sync_environment !== false,
            maxBytes: clampBodyBytes(args.max_body_bytes),
          },
          httpBinding(deps)
        );
      },
    }),

    defineTool<
      SendOptions & {
        server_address: string;
        service: string;
        method: string;
        payload?: unknown;
        metadata?: Record<string, string>;
        use_tls?: boolean;
        auth?: HttpAuth;
        inherit_from?: { collection_id: string; folder_id?: string };
      }
    >({
      name: 'send_grpc_request',
      title: 'Send gRPC request',
      description:
        'Ad-hoc unary gRPC call (server reflection must be enabled on the server, or the method known from a ' +
        'proto in API Lab). Use grpc_discover_services and grpc_sample_payload to find methods and build payloads.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          server_address: { type: 'string', description: 'host:port, may use {{variables}}.' },
          service: { type: 'string', description: 'Fully qualified, e.g. shop.v1.Orders.' },
          method: { type: 'string' },
          payload: { description: 'Request message as JSON (object or string). Default {}.' },
          metadata: { type: 'object' },
          use_tls: { type: 'boolean', description: 'Default: detected from the address.' },
          auth: { type: 'object' },
          inherit_from: inheritFrom,
          ...sendOptions,
        },
        required: ['server_address', 'service', 'method'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const [scope, env] = await Promise.all([
          args.inherit_from ? loadScope(args.inherit_from.collection_id) : Promise.resolve(null),
          loadEnvironment(args.environment_id),
        ]);
        const draft = grpcDraftFromConfig({
          server_address: args.server_address,
          use_tls: args.use_tls,
          service: args.service,
          method: args.method,
          metadata: args.metadata ?? {},
          payload: args.payload ?? {},
          auth: args.auth ?? { auth_type: scope ? 'inherit' : 'none' },
        });
        const built = buildGrpcExecutionRequest(
          draft,
          { serverAddress: draft.serverAddress, useTls: draft.useTls },
          clampTimeout(args.timeout_ms)
        );
        if (!built.ok) throw new Error(built.error);
        return runAndShape(
          deps,
          {
            endpoint: null,
            collectionId: scope ? scope.collection.id : null,
            folderId: args.inherit_from?.folder_id ?? null,
            request: built.request,
            requestScripts: args.run_scripts === false || !scope ? null : requestScriptsFromConfig({}),
            scope,
            env,
            syncEnvironment: args.sync_environment !== false,
            maxBytes: clampBodyBytes(args.max_body_bytes),
          },
          grpcBinding(deps, draft.auth)
        );
      },
    }),

    defineTool<{ endpoint_id: string; max_body_bytes?: number }>({
      name: 'get_last_response',
      title: 'Get last response',
      description: 'The last response of an endpoint in this app session, whether sent from the UI or by an agent.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: { endpoint_id: { type: 'string' }, max_body_bytes: sendOptions.max_body_bytes },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async ({ endpoint_id, max_body_bytes }) => {
        const last = deps.getLastResponse(endpoint_id);
        const maxBytes = clampBodyBytes(max_body_bytes);
        if (!last.http && !last.grpc) {
          return { endpoint_id, response: null, note: 'No response yet in this session. Use send_endpoint.' };
        }
        // Mask values of the active environment's secrets, which the UI showed unmasked.
        const env = deps.isSignedIn() ? await loadEnvironment(undefined).catch(() => null) : null;
        const shaped = {
          endpoint_id,
          sent_at: last.executed?.timestamp ?? null,
          request: shapeExecuted(last.executed, maxBytes),
          response: last.http ? shapeHttpResponse(last.http, maxBytes) : shapeGrpcResponse(last.grpc!, maxBytes),
        };
        return env ? maskSecrets(shaped, secretValues(env.maskedKeys, env.variables)) : shaped;
      },
    }),

    defineTool<{ text: string; environment_id?: string }>({
      name: 'resolve_template',
      title: 'Resolve template',
      description:
        'Shows how {{variables}} in a string resolve in an environment (default: active). Secret variables stay as ' +
        '{{NAME}} and are listed in masked; names with no value are listed in unresolved.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' }, environment_id: sendOptions.environment_id },
        required: ['text'],
        additionalProperties: false,
      },
      handler: async ({ text, environment_id }) => {
        const env = await loadEnvironment(environment_id);
        const resolved = substituteDeep(text, previewVariables(env));
        const left = unresolvedVariables(resolved);
        const masked = left.filter((k) => k in env.variables);
        return {
          environment_id: env.id,
          resolved,
          masked,
          unresolved: left.filter((k) => !(k in env.variables)),
        };
      },
    }),

    defineTool<{ endpoint_id: string; resolve?: boolean; environment_id?: string }>({
      name: 'export_curl',
      title: 'Export cURL',
      description:
        'A saved HTTP endpoint as a cURL command, with inherited collection/folder auth and headers. With ' +
        'resolve=true, {{variables}} are filled from the environment except secrets, which stay as {{NAME}}. Scripts do not run.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          resolve: { type: 'boolean', description: 'Fill in variables (default false).' },
          environment_id: sendOptions.environment_id,
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async ({ endpoint_id, resolve, environment_id }) => {
        requireSignIn();
        const ep = await deps.get<Endpoint>(`/endpoints/${enc(endpoint_id)}`);
        if (ep.protocol !== 'http') throw new Error('export_curl supports HTTP endpoints only.');
        const scope = await loadScope(ep.collection_id);
        const vars = resolve ? previewVariables(await loadEnvironment(environment_id)) : undefined;
        let draft = httpDraftFromConfig(ep.config ?? {});
        const url = effectiveHttpUrl(draft.url, ep, scope.folders, scope.collection.settings);
        draft = syncPathRows(draft, url, undefined);
        const settings = mergeFolderSettings(scope.collection.settings, scope.folders, ep.folder_id);
        const req = applyCollectionSettingsToHttp(buildHttpExecutionRequest(draft, url), settings, vars);
        const auth = req.auth ? buildAuthHeader(req.auth, 'http', vars) : null;
        const resolved = vars ? substituteDeep(req, vars) : req;
        // Hard-coded secrets are redacted by name; {{references}} are kept (secret ones unresolved).
        const headers = Object.fromEntries(
          Object.entries(resolved.headers).map(([k, v]) => [k, redactUnlessTemplate(k, v)])
        );
        const extra = auth ? { [auth.key]: redactUnlessTemplate(auth.key, auth.value) } : {};
        const command = buildCurlCommand(
          {
            ...resolved,
            url: redactText(resolved.url),
            headers,
            query_params: resolved.query_params.map(([k, v]) => [k, redactUnlessTemplate(k, v)] as [string, string]),
          },
          extra
        );
        return { endpoint: { id: ep.id, name: ep.name }, command, unresolved: unresolvedVariables(command) };
      },
    }),

    defineTool<{ endpoint_id?: string; server_address?: string; use_tls?: boolean; environment_id?: string }>({
      name: 'grpc_discover_services',
      title: 'Discover gRPC services',
      description:
        'Lists services and methods (with streaming kind and request fields) of a gRPC server via server ' +
        "reflection. Pass endpoint_id to use that endpoint's server, TLS and auth, or server_address.",
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          server_address: { type: 'string' },
          use_tls: { type: 'boolean' },
          environment_id: sendOptions.environment_id,
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        if (args.endpoint_id) requireSignIn();
        const env = await loadEnvironment(args.environment_id);
        const target = await grpcTarget(deps, loadScope, args, env);
        const res = await deps.discoverGrpc(
          { server_address: target.serverAddress, use_tls: target.useTls, metadata: target.metadata },
          env.variables
        );
        if (res.error) throw new Error(`Reflection failed: ${maskSecrets(res.error, secretValues(env.maskedKeys, env.variables))}`);
        return {
          server_address: target.serverAddress,
          use_tls: target.useTls,
          services: (res.services ?? []).map((s) => ({
            name: s.name,
            methods: s.methods.map((m) => ({
              name: m.name,
              input_type: m.input_type,
              output_type: m.output_type,
              stream_type:
                m.stream_type ?? (m.is_client_streaming || m.is_server_streaming ? 'omni_stream' : 'unary'),
              request_fields: m.request_fields ?? [],
            })),
          })),
        };
      },
    }),

    defineTool<{ endpoint_id?: string; server_address?: string; service?: string; method?: string; use_tls?: boolean; environment_id?: string }>({
      name: 'grpc_sample_payload',
      title: 'gRPC sample payload',
      description:
        'Builds an example JSON request for a gRPC method from the server\'s reflection schema. With endpoint_id, ' +
        "service and method default to the endpoint's.",
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          server_address: { type: 'string' },
          service: { type: 'string' },
          method: { type: 'string' },
          use_tls: { type: 'boolean' },
          environment_id: sendOptions.environment_id,
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        if (args.endpoint_id) requireSignIn();
        const env = await loadEnvironment(args.environment_id);
        const target = await grpcTarget(deps, loadScope, args, env);
        const service = args.service || target.service;
        const method = args.method || target.method;
        if (!service || !method) throw new Error('Pass service and method (or an endpoint_id of a gRPC endpoint).');
        const res = await deps.sampleGrpc(
          { server_address: target.serverAddress, service, method, use_tls: target.useTls, metadata: target.metadata },
          env.variables
        );
        if (res.error) throw new Error(`Sample generation failed: ${res.error}`);
        return { service, method, payload: res.payload ?? {}, enums: res.enums ?? {} };
      },
    }),
  ];
}

async function grpcTarget(
  deps: ExecToolDeps,
  loadScope: (collectionId: string) => Promise<{ collection: Collection; folders: CollectionFolder[] }>,
  args: { endpoint_id?: string; server_address?: string; use_tls?: boolean },
  env: LoadedEnvironment
): Promise<{ serverAddress: string; useTls: boolean; metadata: Record<string, string>; service: string; method: string }> {
  if (args.endpoint_id) {
    const ep = await deps.get<Endpoint>(`/endpoints/${enc(args.endpoint_id)}`);
    if (ep.protocol !== 'grpc') throw new Error(`${ep.name} is not a gRPC endpoint.`);
    const draft = grpcDraftFromConfig(ep.config ?? {});
    const scope = await loadScope(ep.collection_id);
    const target = args.server_address
      ? { serverAddress: args.server_address, useTls: args.use_tls ?? draft.useTls }
      : effectiveGrpcTarget(draft, ep, scope.folders, scope.collection.settings, env.variables);
    const settings = mergeFolderSettings(scope.collection.settings, scope.folders, ep.folder_id);
    const own = applyGrpcRequestAuth(enabledRowMap(draft.metadata), draft.auth);
    const inheritedAuth = draft.auth.auth_type === 'inherit' && settings?.auth ? buildAuthHeader(settings.auth, 'grpc', env.variables) : null;
    const metadata = substituteDeep({ ...(inheritedAuth ? { [inheritedAuth.key]: inheritedAuth.value } : {}), ...own }, env.variables);
    return { ...target, useTls: args.use_tls ?? target.useTls, metadata, service: draft.service, method: draft.method };
  }
  if (!args.server_address) throw new Error('Pass endpoint_id or server_address.');
  const draft = grpcDraftFromConfig({ server_address: args.server_address, use_tls: args.use_tls });
  return { serverAddress: draft.serverAddress, useTls: draft.useTls, metadata: {}, service: '', method: '' };
}
