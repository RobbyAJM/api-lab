/**
 * The send pipeline shared by the HTTP/gRPC editors and the MCP execution tools (pure: the
 * network, the collection loader and the response sink are injected).
 *
 *   pre-request chain → collection/folder settings → execute → before-response chain
 *   → post-response chain
 *
 * Environment sync (`pm.environment.set`) stays with the caller, which knows the
 * environment and how to refresh caches.
 *
 * The `*DraftFromConfig` helpers turn a saved endpoint config into the same values the
 * editors start from, so a saved endpoint sent here goes out exactly as its open tab would
 * send it.
 */

import type {
  Collection,
  CollectionFolder,
  CollectionSettings,
  Endpoint,
  GrpcExecutionRequest,
  GrpcExecutionResponse,
  HttpAuth,
  HttpExecutionRequest,
  HttpExecutionResponse,
} from '@api-lab/api-types';
import { applyCollectionSettingsToGrpc, applyCollectionSettingsToHttp } from './collectionSettings.ts';
import { mergeFolderSettings } from './folderSettings.ts';
import { buildEffectiveSwaggerEndpointUrl, resolveInheritedGrpcAddress, resolveInheritedSwaggerConfig } from './folderTree.ts';
import { shouldAutoDetectTls } from './grpcReflectionGenerator.ts';
import { createScriptSendContext, withOriginalResponse, type HookTestResult } from './hookRunner.ts';
import { parseUrlQueryParams, serializeQueryParamsToUrl, type HttpBodyType, type QueryParamRow } from './httpRequest.ts';
import { parseJsonWithComments, stripJsonComments } from './jsonComments.ts';
import { convertSwaggerPathToApiPath, extractPathVariables, interpolatePathVariables, syncPathVariablesWithKeys } from './pathVariables.ts';
import { bodyBeforeScriptsMeta, substituteVariables, type ExecutedRequestMeta } from './responseViewerUtils.ts';
import { getScriptPriorities, resolveScriptChains, type RequestScript } from './scriptChain.ts';
import {
  loadScriptScope,
  runBeforeResponseChain,
  runPostResponseChain,
  runPreRequestChain,
} from './scriptChainRunner.ts';
import { normalizeSubstitutedHttpUrl } from './swaggerParser.ts';
import type { ScriptPhase } from '@api-lab/api-types';

/** `[name, value, description, enabled]`, as edited in the key/value tables. */
export type KeyValueRow = [string, string, string, boolean];

export interface MultipartField {
  name: string;
  value: string;
  enabled?: boolean;
  filename?: string;
  data?: string;
  content_type?: string;
}

export type RequestScripts = Record<ScriptPhase, RequestScript>;

/** Default send timeout of the editors. */
export const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_HTTP_URL = 'https://httpbin.org/get';
const DEFAULT_GRPC_ADDRESS = 'localhost:50051';

/** The request's own scripts and their priorities in the collection/folder chain. */
export function requestScriptsFromConfig(config: Record<string, any>): RequestScripts {
  const priorities = getScriptPriorities(config);
  return {
    pre_request: { code: config.pre_request_script || '', priority: priorities.pre_request },
    before_response: { code: config.before_response_script || '', priority: priorities.before_response },
    post_response: {
      code: config.post_response_script || config.post_request_script || '',
      priority: priorities.post_response,
    },
  };
}

/** `headers_list` / `metadata_list` rows, or the legacy `{name: value}` map with side tables. */
export function keyValueRowsFromConfig(config: Record<string, any>, kind: 'headers' | 'metadata'): KeyValueRow[] {
  const list = config[`${kind}_list`];
  if (Array.isArray(list)) {
    return list.map((item: any) => [String(item[0] || ''), String(item[1] || ''), String(item[2] || ''), item[3] !== false]);
  }
  const raw = (config[kind] || {}) as Record<string, string>;
  const descs = (kind === 'headers' ? config.header_descriptions : config.metadata_descriptions) || {};
  const disabled = (kind === 'headers' ? config.header_disabled : config.metadata_disabled) || {};
  return Object.entries(raw).map(([k, v]) => [k, v as string, descs[k] || '', !disabled[k]]);
}

/** Enabled rows with a name, as a map (later rows win). */
export function enabledRowMap(rows: readonly KeyValueRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v, _d, enabled] of rows) {
    if (k.trim() && enabled !== false) out[k.trim()] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------- HTTP

export interface HttpDraft {
  method: string;
  /** URL as shown in the editor: query string included, `{{vars}}` and `:path` vars kept. */
  url: string;
  queryParams: QueryParamRow[];
  pathVariables: KeyValueRow[];
  headers: KeyValueRow[];
  bodyType: HttpBodyType;
  body: string;
  multipartFields: MultipartField[];
  auth: HttpAuth;
}

export function httpDraftFromConfig(config: Record<string, any>): HttpDraft {
  const rawUrl: string = config.url !== undefined ? config.url : DEFAULT_HTTP_URL;
  const normalizedUrl = convertSwaggerPathToApiPath(rawUrl);
  const rawParams = (config.query_params || []) as QueryParamRow[];
  const queryParams: QueryParamRow[] = normalizedUrl.includes('?')
    ? parseUrlQueryParams(normalizedUrl, rawParams)
    : rawParams.map(([k, v, d, en]) => [k, v, d ?? '', en !== false]);
  const url =
    rawParams.length > 0 && !normalizedUrl.includes('?') ? serializeQueryParamsToUrl(normalizedUrl, rawParams) : normalizedUrl;
  let multipartFields: MultipartField[] = [];
  try {
    const parsed = JSON.parse(config.body || '[]');
    if (Array.isArray(parsed)) multipartFields = parsed.map((item: any) => ({ ...item, enabled: item.enabled !== false }));
  } catch {
    // Not multipart.
  }
  return {
    method: config.method || 'GET',
    url,
    queryParams,
    pathVariables: syncPathVariablesWithKeys(config.path_variables || [], extractPathVariables(normalizedUrl)) as KeyValueRow[],
    headers: keyValueRowsFromConfig(config, 'headers'),
    bodyType: config.body_type || 'json',
    body: config.body !== undefined ? config.body : '',
    multipartFields,
    auth: config.auth || { auth_type: 'inherit' },
  };
}

/**
 * The saved config for a draft, as the HTTP editor saves it: header rows also go to the
 * `headers` map, multipart fields to `body`. Other keys of `base` (scripts, Swagger data) stay.
 */
export function httpConfigFromDraft(base: Record<string, any>, draft: HttpDraft): Record<string, any> {
  const headerMap: Record<string, string> = {};
  const headerDescMap: Record<string, string> = {};
  const headerDisabledMap: Record<string, boolean> = {};
  for (const [k, v, d, enabled] of draft.headers) {
    if (k.trim()) {
      headerMap[k.trim()] = v;
      if (d && d.trim()) headerDescMap[k.trim()] = d.trim();
      if (enabled === false) headerDisabledMap[k.trim()] = true;
    }
  }
  return {
    ...base,
    method: draft.method,
    url: draft.url,
    query_params: draft.queryParams.filter(([k]) => k && k.trim()),
    path_variables: draft.pathVariables.filter(([k]) => k.trim()),
    headers: headerMap,
    headers_list: draft.headers.filter(([k]) => k.trim()),
    header_descriptions: headerDescMap,
    header_disabled: headerDisabledMap,
    body_type: draft.bodyType,
    body: draft.bodyType === 'multipart' ? JSON.stringify(draft.multipartFields) : draft.body,
    auth: draft.auth,
  };
}

/** The URL actually used: endpoints under a Swagger folder combine its base URL with their path. */
export function effectiveHttpUrl(
  url: string,
  endpoint: Pick<Endpoint, 'folder_id' | 'config'>,
  folders: CollectionFolder[],
  collectionSettings: CollectionSettings | undefined
): string {
  const inherited = resolveInheritedSwaggerConfig(endpoint as Endpoint, folders, collectionSettings);
  if (!inherited.isInherited || !inherited.baseUrl) return url;
  return buildEffectiveSwaggerEndpointUrl(url, inherited.baseUrl, endpoint.config?.swagger_path);
}

/** The request before scripts and inherited settings, as the editor's Send builds it. */
export function buildHttpExecutionRequest(
  draft: HttpDraft,
  effectiveUrl: string = draft.url,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): HttpExecutionRequest {
  const cleanBody =
    draft.bodyType === 'multipart'
      ? JSON.stringify(draft.multipartFields.filter((f) => f.enabled !== false && f.name.trim()))
      : draft.bodyType === 'json' && draft.body
        ? stripJsonComments(draft.body)
        : draft.body;
  return {
    url: interpolatePathVariables(effectiveUrl, draft.pathVariables),
    method: draft.method,
    headers: enabledRowMap(draft.headers),
    query_params: draft.queryParams
      .filter(([k, _v, _d, enabled]) => k && k.trim() && enabled !== false)
      .map(([k, v]) => [k, v] as [string, string]),
    body: draft.bodyType === 'none' ? undefined : cleanBody,
    body_type: draft.bodyType,
    auth: draft.auth,
    timeout_ms: timeoutMs,
  };
}

/** What the response viewer's "Request" tab shows for a request before it is resolved. */
export function describeHttpDraftRequest(req: HttpExecutionRequest): ExecutedRequestMeta {
  return {
    timestamp: new Date().toISOString(),
    protocol: 'http',
    http: {
      url: req.url,
      method: req.method,
      headers: req.headers,
      queryParams: req.query_params,
      body: req.body,
      bodyType: req.body_type,
    },
  };
}

export const httpProtocol = (
  execute: (req: HttpExecutionRequest, variables: Record<string, string>) => Promise<HttpExecutionResponse>
): PipelineProtocol<HttpExecutionRequest, HttpExecutionResponse> => ({
  applySettings: (req, settings, variables) => applyCollectionSettingsToHttp(req, settings, variables),
  describe: (sent, variables, original) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(sent.headers)) {
      headers[substituteVariables(k, variables)] = substituteVariables(v, variables);
    }
    return {
      timestamp: new Date().toISOString(),
      protocol: 'http',
      http: {
        url: normalizeSubstitutedHttpUrl(substituteVariables(sent.url, variables)),
        method: sent.method,
        headers,
        queryParams: sent.query_params.map(
          ([k, v]) => [substituteVariables(k, variables), substituteVariables(v, variables)] as [string, string]
        ),
        body: sent.body,
        bodyType: sent.body_type,
        ...bodyBeforeScriptsMeta(original, sent),
      },
    };
  },
  execute,
});

// ---------------------------------------------------------------------------------------- gRPC

export interface GrpcDraft {
  serverAddress: string;
  /** Saved TLS choice; undefined when never set (then detected from the address). */
  useTls: boolean;
  service: string;
  method: string;
  metadata: KeyValueRow[];
  payload: string;
  auth: HttpAuth;
}

export function grpcDraftFromConfig(config: Record<string, any>): GrpcDraft {
  const payload =
    config.payload !== undefined && config.payload !== null
      ? typeof config.payload === 'string'
        ? config.payload
        : JSON.stringify(config.payload, null, 2)
      : '{}';
  return {
    serverAddress: config.server_address !== undefined ? config.server_address : DEFAULT_GRPC_ADDRESS,
    useTls:
      config.use_tls !== undefined
        ? Boolean(config.use_tls)
        : shouldAutoDetectTls(config.server_address || DEFAULT_GRPC_ADDRESS),
    service: config.service || '',
    method: config.method || '',
    metadata: keyValueRowsFromConfig(config, 'metadata'),
    payload,
    auth: config.auth || { auth_type: 'inherit' },
  };
}

/** Address and TLS the editor uses: Reflection folders pin the address; TLS is auto-detected. */
export function effectiveGrpcTarget(
  draft: Pick<GrpcDraft, 'serverAddress' | 'useTls'>,
  endpoint: Pick<Endpoint, 'folder_id' | 'config'>,
  folders: CollectionFolder[],
  collectionSettings: CollectionSettings | undefined,
  variables: Record<string, string>
): { serverAddress: string; useTls: boolean } {
  const inherited = resolveInheritedGrpcAddress(endpoint as Endpoint, folders, collectionSettings);
  const serverAddress = inherited.isInherited ? inherited.inheritedAddress || '' : draft.serverAddress;
  const useTls = inherited.isInherited
    ? shouldAutoDetectTls(serverAddress, variables)
    : draft.useTls || shouldAutoDetectTls(serverAddress, variables);
  return { serverAddress, useTls };
}

/** The request's own auth written into metadata before scripts run (replaces `authorization`). */
export function applyGrpcRequestAuth(metadata: Record<string, string>, auth: HttpAuth): Record<string, string> {
  if (auth.auth_type === 'inherit') return metadata;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) if (k.toLowerCase() !== 'authorization') out[k] = v;
  if (auth.auth_type === 'none') return out;
  if (auth.auth_type === 'bearer' && auth.token?.trim()) {
    const token = auth.token.trim();
    out.authorization = token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`;
  } else if (auth.auth_type === 'custom' && auth.header_name?.trim() && auth.header_value?.trim()) {
    out[auth.header_name.trim()] = auth.header_value.trim();
  }
  return out;
}

export type GrpcBuildResult = { ok: true; request: GrpcExecutionRequest } | { ok: false; error: string };

/** The unary request before scripts, or the payload's JSON error. */
export function buildGrpcExecutionRequest(
  draft: GrpcDraft,
  target: { serverAddress: string; useTls: boolean },
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): GrpcBuildResult {
  let payload: unknown;
  try {
    payload = parseJsonWithComments(draft.payload || '{}');
  } catch (err) {
    return { ok: false, error: `Payload is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  return {
    ok: true,
    request: {
      server_address: target.serverAddress,
      service: draft.service,
      method: draft.method,
      metadata: applyGrpcRequestAuth(enabledRowMap(draft.metadata), draft.auth),
      payload,
      use_tls: target.useTls,
      timeout_ms: timeoutMs,
      auth: draft.auth,
    },
  };
}

/** `{{var}}` substitution through strings, arrays and objects (gRPC metadata/payload). */
export function substituteDeep<T>(value: T, variables: Record<string, string>): T {
  if (!value || !variables) return value;
  if (typeof value === 'string') {
    return value.replace(
      /\{\{([A-Za-z0-9_]+)\}\}/g,
      (_m, k: string) => variables[k] ?? variables[k.toLowerCase()] ?? variables[k.toUpperCase()] ?? `{{${k}}}`
    ) as T;
  }
  if (Array.isArray(value)) return value.map((item) => substituteDeep(item, variables)) as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = substituteDeep(v, variables);
    return out as T;
  }
  return value;
}

/** The request's bearer/custom auth again after settings, with variables substituted. */
function applyGrpcAuthAfterSettings(
  req: GrpcExecutionRequest,
  auth: HttpAuth | undefined,
  variables: Record<string, string>
): GrpcExecutionRequest {
  if (auth?.auth_type === 'bearer' && auth.token) {
    const token = substituteDeep(auth.token.trim(), variables);
    return {
      ...req,
      metadata: { ...req.metadata, authorization: token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}` },
    };
  }
  if (auth?.auth_type === 'custom' && auth.header_name && auth.header_value) {
    const name = substituteDeep(auth.header_name.trim(), variables);
    return { ...req, metadata: { ...req.metadata, [name]: substituteDeep(auth.header_value.trim(), variables) } };
  }
  return req;
}

export function describeGrpcDraftRequest(req: GrpcExecutionRequest): ExecutedRequestMeta {
  return {
    timestamp: new Date().toISOString(),
    protocol: 'grpc',
    grpc: {
      serverAddress: req.server_address,
      service: req.service,
      method: req.method,
      metadata: req.metadata,
      payload: req.payload,
    },
  };
}

/** `auth` is the request's own auth (the editor's Auth tab), re-applied after inherited settings. */
export const grpcProtocol = (
  execute: (req: GrpcExecutionRequest, variables: Record<string, string>) => Promise<GrpcExecutionResponse>,
  auth: HttpAuth | undefined
): PipelineProtocol<GrpcExecutionRequest, GrpcExecutionResponse> => ({
  applySettings: (req, settings, variables) =>
    applyGrpcAuthAfterSettings(applyCollectionSettingsToGrpc(req, settings, variables), auth, variables),
  describe: (sent, variables) => ({
    timestamp: new Date().toISOString(),
    protocol: 'grpc',
    grpc: {
      serverAddress: substituteDeep(sent.server_address, variables),
      service: sent.service,
      method: sent.method,
      metadata: substituteDeep(sent.metadata, variables),
      payload: sent.payload,
    },
  }),
  execute,
});

// ------------------------------------------------------------------------------------ pipeline

export interface PipelineProtocol<TReq, TRes> {
  /** Inherited collection/folder settings (auth, headers, …), applied after the pre-request chain. */
  applySettings: (req: TReq, settings: ReturnType<typeof mergeFolderSettings>, variables: Record<string, string>) => TReq;
  /** The resolved request for the viewer; `original` is the request before scripts. */
  describe: (sent: TReq, variables: Record<string, string>, original: TReq) => ExecutedRequestMeta;
  execute: (req: TReq, variables: Record<string, string>) => Promise<TRes>;
}

export interface PipelineInput<TReq> {
  collectionId: string | null | undefined;
  folderId: string | null | undefined;
  request: TReq;
  /** Environment (and editor) variables at send time. */
  variables: Record<string, string>;
  /** The request's own scripts; `null` runs no scripts at all (inherited ones included). */
  requestScripts: RequestScripts | null;
  /** Streams run no Before Response phase (as in the gRPC editor). */
  skipBeforeResponse?: boolean;
  loadScope: {
    collection: () => Promise<Collection>;
    folders: () => Promise<CollectionFolder[]>;
  };
}

export interface PipelineHooks<TReq, TRes> {
  /** After the pre-request chain, before anything is sent. */
  onPreRequest?: (result: { logs: string[]; tests: HookTestResult[]; request: TReq }) => void;
  /** The resolved request, right before it is sent. */
  onExecuted?: (meta: ExecutedRequestMeta) => void;
  /** The response as shown (after the before-response chain), before the post-response chain. */
  onResponse?: (response: TRes) => void;
}

export type PipelineResult<TReq, TRes> =
  | {
      outcome: 'blocked';
      /** The pre-request chain failed; nothing was sent. */
      error: string;
      logs: string[];
      tests: HookTestResult[];
      variables: Record<string, string>;
    }
  | {
      outcome: 'sent';
      request: TReq;
      executed: ExecutedRequestMeta;
      /** Response as shown: rewritten by before-response scripts, with `original_response` then. */
      response: TRes;
      logs: string[];
      tests: HookTestResult[];
      /** Variables after every script ran (environment sync compares them with the input). */
      variables: Record<string, string>;
      /** Variables the request was sent with (after pre-request scripts). */
      sentVariables: Record<string, string>;
      /** A before/post-response script error (the response is still valid). */
      scriptError: string | null;
    };

/**
 * Runs one send. Throws when the collection cannot be loaded or the native call fails, like
 * the editors did; a failing pre-request script returns `outcome: 'blocked'`.
 */
export async function runRequestPipeline<TReq extends object, TRes extends object>(
  input: PipelineInput<TReq>,
  protocol: PipelineProtocol<TReq, TRes>,
  hooks: PipelineHooks<TReq, TRes> = {}
): Promise<PipelineResult<TReq, TRes>> {
  // pm.context: in-memory values shared by every script of this send (all phases, whole chain).
  const context = createScriptSendContext();
  // Collection + folders are loaded before the chains are resolved: an inherited script (e.g.
  // encryption) must never be skipped because a query had not finished.
  const scope = await loadScriptScope<Collection, CollectionFolder>(input.collectionId, input.loadScope);
  // Collection / folder scripts run only here: mergeFolderSettings strips `scripts`.
  const resolved = input.requestScripts
    ? resolveScriptChains(scope.collection, scope.folders, input.folderId, input.requestScripts)
    : { pre_request: [], before_response: [], post_response: [] };
  const chains = input.skipBeforeResponse ? { ...resolved, before_response: [] } : resolved;

  // 1. Pre-request: an error stops the chain AND the send, so a failed signing or
  // encryption script never lets the plain request go out.
  const pre = await runPreRequestChain(chains.pre_request, input.request as any, input.variables, { context });
  hooks.onPreRequest?.({ logs: pre.logs, tests: pre.tests, request: pre.request as TReq });
  if (pre.error) {
    return { outcome: 'blocked', error: pre.error, logs: pre.logs, tests: pre.tests, variables: pre.variables };
  }

  // 2. Inherited collection / folder settings.
  const sent = protocol.applySettings(
    pre.request as TReq,
    mergeFolderSettings(scope.collection?.settings, scope.folders, input.folderId),
    pre.variables
  );
  const executed = protocol.describe(sent, pre.variables, input.request);
  hooks.onExecuted?.(executed);

  // 3. Send.
  const wire = await protocol.execute(sent, pre.variables);

  // 4. Before-response: may rewrite the response before anyone sees it.
  const beforeRes = await runBeforeResponseChain(chains.before_response, sent as any, wire as any, pre.variables, {
    context,
  });
  const shown = withOriginalResponse(wire as any, beforeRes) as TRes;
  hooks.onResponse?.(shown);

  // 5. Post-response, on the rewritten response.
  const post = await runPostResponseChain(chains.post_response, sent as any, beforeRes.response, beforeRes.variables, {
    context,
  });
  return {
    outcome: 'sent',
    request: sent,
    executed,
    response: shown,
    logs: [...pre.logs, ...beforeRes.logs, ...post.logs],
    tests: [...pre.tests, ...beforeRes.tests, ...post.tests],
    variables: post.variables,
    sentVariables: pre.variables,
    scriptError: beforeRes.error || post.error || null,
  };
}
