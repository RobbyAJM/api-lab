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
import { guardedEnvSyncApi, partiallySyncedKeys, syncEnvironmentVariables, type EnvSyncApi } from './envSync.ts';
import { shouldAutoDetectTls } from './grpcReflectionGenerator.ts';
import { buildAuthHeader, mergeFolderSettings } from './folderSettings.ts';
import { getDescendantFolderIds } from './folderTree.ts';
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
  type GrpcDraft,
  type HttpDraft,
  type KeyValueRow,
  type MultipartField,
  type PipelineProtocol,
  type RequestScripts,
} from './requestPipeline.ts';
import type { ExecutedRequestMeta } from './responseViewerUtils.ts';
import { preRequestBlockedMessage } from './scriptChainRunner.ts';
import { effectiveValue } from './variableResolution.ts';
import { applyCollectionSettingsToHttp } from './collectionSettings.ts';
import { builtinVariables, referencedNames, substituteDeep, substituteTemplate, templateTokens } from './template.ts';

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
  /** The signed-in account: a send that outlives it shows and returns nothing. */
  currentUserId?: () => string | null;
  executeHttp: (req: HttpExecutionRequest, variables: Record<string, string>) => Promise<HttpExecutionResponse>;
  executeGrpc: (req: GrpcExecutionRequest, variables: Record<string, string>) => Promise<GrpcExecutionResponse>;
  discoverGrpc: (req: GrpcReflectionRequest, variables: Record<string, string>) => Promise<GrpcReflectionResponse>;
  sampleGrpc: (req: GrpcSamplePayloadRequest, variables: Record<string, string>) => Promise<GrpcSamplePayloadResponse>;
  /** Shows a send of a saved endpoint in its tab, like a send from the UI. */
  sink: {
    executing: (endpointId: string, executing: boolean) => void;
    executed: (endpointId: string, meta: ExecutedRequestMeta) => void;
    /** `sent`: the request this response answers (another send of the tab may have started since). */
    httpResponse: (endpointId: string, response: HttpExecutionResponse, sent?: ExecutedRequestMeta | null) => void;
    grpcResponse: (endpointId: string, response: GrpcExecutionResponse, sent?: ExecutedRequestMeta | null) => void;
  };
  getLastResponse: (endpointId: string) => LastResponse;
  /**
   * Sensitive values of every environment this app session has loaded (UI and MCP), so a
   * response cached under one environment stays masked after switching to another.
   */
  knownSecrets?: () => string[];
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

/**
 * Values to hide, longest first. Values of variables flagged sensitive (or secret-named in the
 * environment) are hidden whatever their length; secret-named keys only scripts set need
 * {@link MIN_SECRET_LENGTH} characters, so a script's `token = "1"` does not blank every "1".
 * A secret built from other variables is hidden as written and as sent.
 */
export function secretValues(maskedKeys: Set<string>, ...maps: Record<string, string>[]): string[] {
  const out = new Set<string>();
  for (const map of maps) {
    for (const [key, value] of Object.entries(map)) {
      if (typeof value !== 'string' || !value) continue;
      if (maskedKeys.has(key) || (isSensitiveName(key) && value.length >= MIN_SECRET_LENGTH)) {
        out.add(value);
        out.add(substituteTemplate(value, map));
      }
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Merges secret lists, longest first (so a longer secret is replaced before its prefix). */
export function mergeSecrets(...lists: readonly string[][]): string[] {
  return [...new Set(lists.flat().filter(Boolean))].sort((a, b) => b.length - a.length);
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
    // Keys can hold values too (a gRPC map keyed by a token). Keys that masking leaves alone are
    // reserved first, so a masked key never takes (and loses) the slot of a literal key such as
    // `[masked]`, whatever the input order; masked keys that collide get a ` #n` suffix.
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => [k, maskSecrets(k, secrets), v] as const
    );
    const taken = new Set(entries.filter(([k, masked]) => masked === k).map(([k]) => k));
    const out: Record<string, unknown> = {};
    for (const [k, masked, v] of entries) {
      let key = masked;
      if (masked !== k) {
        for (let n = 2; taken.has(key); n++) key = `${masked} #${n}`;
        taken.add(key);
      }
      out[key] = maskSecrets(v, secrets);
    }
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

/**
 * The variables an ad-hoc request that inherits no collection may use. Its destination is the
 * caller's choice, so sensitive values are not resolved there (they could be sent anywhere);
 * a request that references one is refused before anything is sent.
 */
export function adHocVariables(env: LoadedEnvironment, ...parts: unknown[]): Record<string, string> {
  const allowed = previewVariables(env);
  const withheld = new Set<string>();
  // Also through the values of other variables: those would resolve on the way out.
  for (const name of referencedNames(JSON.stringify(parts), env.variables)) {
    if (Object.prototype.hasOwnProperty.call(env.variables, name) && !Object.prototype.hasOwnProperty.call(allowed, name)) {
      withheld.add(name);
    }
  }
  if (withheld.size > 0) {
    const names = [...withheld].map((n) => `{{${n}}}`).join(', ');
    throw new Error(
      `${names} ${withheld.size === 1 ? 'is a sensitive variable' : 'are sensitive variables'}; an ad-hoc request ` +
        'resolves those only with inherit_from (to hosts the saved requests use). Use send_endpoint or inherit_from.'
    );
  }
  return allowed;
}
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

/** `{{var}}` names left in a string after substitution (built-ins resolve on each send). */
export function unresolvedVariables(text: string): string[] {
  return [...new Set(templateTokens(text).map((t) => t.name))].filter((name) => !builtinVariables().has(name));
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
  if (o.body_type) next.bodyType = o.body_type;
  if (o.body !== undefined) {
    // A string body for a multipart request (saved or overridden) is its parts as JSON.
    if (next.bodyType === 'multipart') {
      next.multipartFields = multipartFieldsFrom(o.body);
      next.body = JSON.stringify(next.multipartFields);
    } else if (typeof o.body === 'string') {
      next.body = o.body;
    } else {
      next.body = JSON.stringify(o.body, null, 2);
      if (!o.body_type) next.bodyType = 'json';
    }
  }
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

/**
 * Multipart parts from an override: `{ name: value }` text fields, or
 * `[{ name, value, filename?, data?, content_type? }]` (files as base64 `data`).
 */
export function multipartFieldsFrom(body: unknown): MultipartField[] {
  if (typeof body === 'string') {
    try {
      return multipartFieldsFrom(JSON.parse(body));
    } catch {
      throw new Error('A multipart body must be an object of text fields or an array of parts.');
    }
  }
  if (Array.isArray(body)) {
    return body.map((part, i) => {
      if (!part || typeof part !== 'object' || typeof (part as any).name !== 'string' || !(part as any).name.trim()) {
        throw new Error(`Multipart part ${i + 1} needs a name.`);
      }
      const p = part as Record<string, unknown>;
      const str = (key: string) => (p[key] === undefined || p[key] === null ? undefined : String(p[key]));
      return {
        name: String(p.name),
        value: str('value') ?? '',
        enabled: p.enabled !== false,
        ...(str('filename') !== undefined ? { filename: str('filename') } : {}),
        ...(str('data') !== undefined ? { data: str('data') } : {}),
        ...(str('content_type') !== undefined ? { content_type: str('content_type') } : {}),
      };
    });
  }
  if (body && typeof body === 'object') {
    return Object.entries(body as Record<string, unknown>).map(([name, value]) => ({
      name,
      value: typeof value === 'string' ? value : JSON.stringify(value),
      enabled: true,
    }));
  }
  throw new Error('A multipart body must be an object of text fields or an array of parts.');
}

// ------------------------------------------------------------------------------- destinations

/** `scheme://host[:port]` of a URL after `{{variables}}` (http:// assumed without a scheme). */
export function httpOrigin(url: string, variables: Record<string, string>): string | null {
  const resolved = substituteDeep(url.trim(), variables);
  if (!resolved) return null;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(resolved) ? resolved : `http://${resolved}`);
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/** `host:port` of a gRPC address after `{{variables}}`, without scheme or path. */
export function grpcHost(address: string, variables: Record<string, string>): string {
  return substituteDeep(address.trim(), variables)
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/\/.*$/, '');
}

/**
 * Saved and inherited credentials (auth, headers, scripts) go only where the user saved them.
 * Throws when `requested` is not one of `allowed`.
 */
export function assertSameDestination(requested: string | null, allowed: Array<string | null>, what: string): void {
  const ok = requested !== null && allowed.some((a) => a !== null && a === requested);
  if (!ok) {
    const saved = [...new Set(allowed.filter(Boolean))].slice(0, 3).join(', ') || 'none';
    throw new Error(
      `${what} would send saved credentials to ${requested ?? 'an unparseable address'}, which is not where they are saved (${saved}). ` +
        'Change only the path, or call that host without the saved endpoint or inherit_from.'
    );
  }
}

/**
 * Where a saved target (URL or gRPC address template) may send: resolved with the environment,
 * and resolved with the variables after the saved pre-request scripts only when those scripts
 * merely initialised variables the environment does not define at all (an empty value is
 * defined). A script may fill in a destination; it may not change one, which would move saved
 * credentials elsewhere.
 */
export function savedTargetDestinations(
  template: string,
  envVariables: Record<string, string>,
  sentVariables: Record<string, string>,
  resolve: (template: string, variables: Record<string, string>) => string | null
): Array<string | null> {
  const before = resolve(template, envVariables);
  // Substitution also matches a name's other cases (exact, then lower/upper, or any case), so a
  // name counts as set when any of its case variants is defined (even empty: a prefix of the
  // host can be one), and then none of them may change:
  // neither an existing key's value nor a new key in another case that would win the lookup.
  // Names used inside the values of other variables count as well: they are part of the host too.
  const names = new Set(
    [envVariables, sentVariables].flatMap((vars) => referencedNames(template, vars)).map((name) => name.toLowerCase())
  );
  const keys = [...new Set([...Object.keys(envVariables), ...Object.keys(sentVariables)])];
  const changedASetValue = [...names].some((name) => {
    const variants = keys.filter((k) => k.toLowerCase() === name);
    return variants.some((k) => k in envVariables) && variants.some((k) => envVariables[k] !== sentVariables[k]);
  });
  return changedASetValue ? [before] : [before, resolve(template, sentVariables)];
}

export interface SavedDestination {
  dest: string | null;
  tls: boolean;
}

/** Whether an endpoint in `endpointFolderId` gets the credentials of `scopeFolderId` (null: the collection). */
export function inCredentialScope(folders: CollectionFolder[], scopeFolderId: string | null, endpointFolderId: string | null): boolean {
  return credentialScope(folders, scopeFolderId)(endpointFolderId);
}

/** {@link inCredentialScope} for many endpoints: the descendant set is computed once. */
export function credentialScope(folders: CollectionFolder[], scopeFolderId: string | null): (endpointFolderId: string | null) => boolean {
  if (!scopeFolderId) return () => true;
  const ids = getDescendantFolderIds(folders, scopeFolderId);
  return (endpointFolderId) => endpointFolderId !== null && ids.has(endpointFolderId);
}

/**
 * The transport for an ad-hoc gRPC call that inherits credentials saved for `host`: TLS when any
 * saved request to it uses TLS. Throws when the caller asks for plaintext there; null when no
 * saved request to that host uses TLS (the caller's choice or auto-detection stands).
 */
export function grpcInheritedTls(host: string, saved: SavedDestination[], requested: boolean | undefined): boolean | null {
  if (!saved.some((s) => s.dest === host && s.tls)) return null;
  if (requested === false) {
    throw new Error(`${host} is saved with TLS; use_tls: false would send its inherited credentials in plaintext.`);
  }
  return true;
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

function shapeHttpBody(r: HttpExecutionResponse, maxBytes: number): ShapedBody {
  const contentType = headerValue(r.headers, 'content-type');
  if (r.body_base64 !== undefined) {
    return { content_type: contentType, total_bytes: r.response_size_bytes, truncated: false, binary: true };
  }
  return shapeBody(r.body, contentType, maxBytes);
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
    body: shapeHttpBody(r, maxBytes),
  };
}

/** A JSON value within `maxBytes` UTF-8 bytes: itself when it fits, else a text prefix. */
export function shapeJsonValue(value: unknown, maxBytes: number): ShapedBody {
  const raw = value === null || value === undefined ? '' : JSON.stringify(value);
  const bytes = new TextEncoder().encode(raw);
  return bytes.length > maxBytes
    ? {
        content_type: 'application/json',
        total_bytes: bytes.length,
        truncated: true,
        // A cut inside a character decodes to U+FFFD; drop it.
        text: new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/\uFFFD$/, ''),
      }
    : { content_type: 'application/json', total_bytes: bytes.length, truncated: false, json: value ?? null };
}

export function shapeGrpcResponse(r: GrpcExecutionResponse, maxBytes: number) {
  const body = shapeJsonValue(r.body, maxBytes);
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
      payload: shapeJsonValue(redactForMcp(g.payload ?? null), maxBytes),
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
  /** Variables substituted into the request, when not all of `env` (ad-hoc sends). */
  sendVariables?: Record<string, string>;
  syncEnvironment: boolean;
  maxBytes: number;
  /** The account that called the tool, captured before its first await. */
  owner: string | null;
  /**
   * Where saved or inherited credentials may go, given the variables the request is sent with
   * (after pre-request scripts). The final request must go to one of them: a saved script may
   * set the variables its saved URL uses, but not move the request elsewhere.
   */
  destinations?: (variables: Record<string, string>) => Array<string | null>;
}

interface ProtocolBinding<TReq, TRes> {
  protocol: PipelineProtocol<TReq, TRes>;
  describeDraft: (req: TReq) => ExecutedRequestMeta;
  record: (endpointId: string, response: TRes, sent?: ExecutedRequestMeta | null) => void;
  failed: (error: string) => TRes;
  blocked: (error: string) => TRes;
  shape: (response: TRes, maxBytes: number) => unknown;
  /** Where a final request goes (HTTP origin, gRPC host), as destination checks compare it. */
  destination: (req: TReq, variables: Record<string, string>) => string | null;
}

/**
 * Per stored response, the secrets in effect when it was sent (see `get_last_response`), and
 * when they are complete: the response is stored before post-response scripts run, and values
 * those set are only known once the send settles.
 */
/** How long `get_last_response` waits for a send still running post-response scripts. */
const REPLAY_SETTLE_MS = 10_000;

type ResponseSecrets = WeakMap<object, { secrets: () => string[]; settled: Promise<void> }>;

/** Waits for the masking context of `responses`, at most `timeoutMs`; false when it timed out. */
export async function awaitResponseSecrets(
  map: ResponseSecrets,
  responses: Array<object | null | undefined>,
  timeoutMs: number
): Promise<boolean> {
  const pending = responses.flatMap((r) => (r ? [map.get(r)?.settled ?? Promise.resolve()] : []));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([Promise.all(pending).then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function runAndShape<TReq extends object, TRes extends object>(
  deps: ExecToolDeps,
  ctx: RunContext<TReq>,
  binding: ProtocolBinding<TReq, TRes>,
  responseSecrets?: ResponseSecrets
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
  // The values in effect when the request went out (a post-response script may replace them).
  let sentVariables = ctx.env.variables;
  const base = { endpoint: ctx.endpoint, environment_id: ctx.env.id };
  const secrets = () => secretValues(ctx.env.maskedKeys, ctx.env.variables, sentVariables, finalVariables);
  // Mask before shaping: truncation could cut a secret so the final pass no longer matches it.
  const hide = <T,>(value: T) => maskSecrets(value, secrets());
  const finish = hide;
  // The account that asked, captured when the tool was called (before the endpoint, scope and
  // environment loads). Once another signs in, this send no longer feeds the app's tabs, writes
  // its environment or returns its result.
  const owner = ctx.owner;
  const sameAccount = () => (deps.currentUserId?.() ?? null) === owner;
  const accountChanged = 'The signed-in account changed while the request ran; its result is not returned.';
  // Data loaded for one account is never sent once another has signed in.
  if (!sameAccount()) throw new Error(accountChanged);
  // Checked again right before the native send: pre-request scripts can await, and an account
  // switch meanwhile must not send the previous account's request at all. A script may also
  // rewrite the target: saved credentials still go only where they were checked to go.
  const protocol: PipelineProtocol<TReq, TRes> = {
    ...binding.protocol,
    applySettings: (req, settings, vars) => {
      if (!sameAccount()) throw new Error(accountChanged);
      return binding.protocol.applySettings(req, settings, vars);
    },
    execute: (req, vars) => {
      if (!sameAccount()) return Promise.reject(new Error(accountChanged));
      // Known before anything can fail: a refused send still masks what its scripts set.
      sentVariables = vars;
      // Fails closed: a send bound to saved destinations goes nowhere when none of them resolves.
      if (ctx.destinations) assertSameDestination(binding.destination(req, vars), ctx.destinations(vars), 'A pre-request script');
      return binding.protocol.execute(req, vars);
    },
  };
  // Replays of this send's responses wait until its masking context is complete.
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const record = (endpointId: string, response: TRes) => {
    if (!sameAccount()) return;
    // A replay masks with the values of this send, not ones loaded later.
    responseSecrets?.set(response, { secrets, settled });
    binding.record(endpointId, response, executed);
  };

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
        variables: ctx.sendVariables ?? ctx.env.variables,
        requestScripts: ctx.requestScripts,
        loadScope,
      },
      protocol,
      {
        onExecuted: (meta) => {
          executed = meta;
          if (id && sameAccount()) deps.sink.executed(id, meta);
        },
        onResponse: (response) => {
          if (id) record(id, response);
        },
      }
    );
    if (!sameAccount()) throw new Error(accountChanged);
    finalVariables = result.variables;
    if (result.outcome === 'sent') sentVariables = result.sentVariables;

    if (result.outcome === 'blocked') {
      if (id) record(id, binding.blocked(result.error));
      return finish({
        ...base,
        outcome: 'blocked',
        error: preRequestBlockedMessage(result.error),
        request: shapeExecuted(hide(executed), ctx.maxBytes),
        tests: shapeTests(result.tests),
        logs: shapeLogs(hide(result.logs)),
      });
    }

    const changed = Object.keys(result.variables).filter((k) => ctx.env.variables[k] !== result.variables[k]);
    const masked = (k: string) => ctx.env.maskedKeys.has(k) || isSensitiveName(k);
    const environment: Record<string, unknown> = {
      variables_set: Object.fromEntries(changed.map((k) => [k, masked(k) ? MASKED : result.variables[k]])),
      synced_keys: [] as string[],
    };
    if (ctx.syncEnvironment && ctx.env.id && changed.length > 0) {
      // Each environment write checks the account first, so none lands for the next one.
      const envApi = guardedEnvSyncApi(deps.envApi, sameAccount, accountChanged);
      try {
        const sync = await syncEnvironmentVariables(ctx.env.variables, result.variables, ctx.env.id, envApi);
        environment.synced_keys = sync.syncedKeys;
        if (sync.syncedCount > 0) deps.onEnvironmentChanged(ctx.env.id);
      } catch (err) {
        environment.sync_error = err instanceof Error ? err.message : String(err);
        // Writes before the failure are stored: report them and refresh.
        environment.synced_keys = partiallySyncedKeys(err);
        if (partiallySyncedKeys(err).length > 0) deps.onEnvironmentChanged(ctx.env.id);
      }
    }
    if (!sameAccount()) throw new Error(accountChanged);
    const tests = shapeTests(result.tests);
    return finish({
      ...base,
      outcome: 'sent',
      request: shapeExecuted(hide(result.executed), ctx.maxBytes),
      response: binding.shape(hide(result.response), ctx.maxBytes),
      tests,
      tests_failed: tests.filter((t) => t.status === 'fail').length,
      script_error: result.scriptError,
      logs: shapeLogs(hide(result.logs)),
      environment,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!sameAccount()) return { ...base, outcome: 'failed', error: accountChanged };
    if (id) record(id, binding.failed(message));
    return finish({ ...base, outcome: 'failed', error: message, request: shapeExecuted(hide(executed), ctx.maxBytes) });
  } finally {
    settle();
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
  const protocol = httpProtocol(deps.executeHttp);
  return {
    protocol: {
      ...protocol,
      // After inherited settings: the collection timeout applies, capped for the bridge, and
      // redirects to another origin are not followed (they would carry custom auth headers).
      applySettings: (req, settings, vars) => {
        const applied = protocol.applySettings(req, settings, vars);
        return { ...applied, timeout_ms: finalTimeout(applied.timeout_ms), same_origin_redirects: true };
      },
    },
    describeDraft: describeHttpDraftRequest,
    record: deps.sink.httpResponse,
    failed: (error) => empty('Execution Failed', error),
    blocked: (error) => empty('Pre-request Script Error', preRequestBlockedMessage(error)),
    shape: shapeHttpResponse,
    destination: (req, vars) => httpOrigin(req.url, vars),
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
  const protocol = grpcProtocol(deps.executeGrpc, auth);
  return {
    protocol: {
      ...protocol,
      applySettings: (req, settings, vars) => {
        const applied = protocol.applySettings(req, settings, vars);
        return { ...applied, timeout_ms: finalTimeout(applied.timeout_ms) };
      },
    },
    describeDraft: describeGrpcDraftRequest,
    record: deps.sink.grpcResponse,
    failed: (error) => empty(14, 'Execution Failed', error),
    blocked: (error) => empty(2, 'Pre-request Script Error', preRequestBlockedMessage(error)),
    shape: shapeGrpcResponse,
    destination: (req, vars) => grpcHost(req.server_address, vars),
  };
}

function clampTimeout(value: number | undefined): number {
  return Math.max(1000, Math.min(value ?? 30_000, MAX_TIMEOUT_MS));
}

/** The caller's timeout, or 0 so inherited collection/folder settings may supply one. */
function requestTimeout(value: number | undefined): number {
  return value === undefined ? 0 : clampTimeout(value);
}

/** The timeout sent: explicit, else inherited, else 30 s; never past what the bridge waits. */
export function finalTimeout(value: number | undefined): number {
  return clampTimeout(value && value > 0 ? value : undefined);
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
  const responseSecrets: ResponseSecrets = new WeakMap();
  const caller = () => deps.currentUserId?.() ?? null;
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

  /**
   * Where the saved requests that share `folderId`'s credentials go: their origins (HTTP) or
   * hosts (gRPC), with whether they use TLS. Only endpoints in that folder or below count (the
   * whole collection without a folder), so one folder's auth never reaches a sibling's host.
   */
  const savedDestinations = async (
    scope: { collection: Collection; folders: CollectionFolder[] },
    protocol: 'http' | 'grpc',
    variables: Record<string, string>,
    folderId: string | null
  ): Promise<SavedDestination[]> => {
    const endpoints = await deps.get<Endpoint[]>(`/collections/${enc(scope.collection.id)}/endpoints`);
    const inScope = credentialScope(scope.folders, folderId);
    return endpoints
      .filter((ep) => ep.protocol === protocol && inScope(ep.folder_id ?? null))
      .map((ep) => {
        const config = (ep.config ?? {}) as Record<string, any>;
        if (protocol === 'http') {
          return {
            dest: httpOrigin(effectiveHttpUrl(httpDraftFromConfig(config).url, ep, scope.folders, scope.collection.settings), variables),
            tls: false,
          };
        }
        const target = effectiveGrpcTarget(grpcDraftFromConfig(config), ep, scope.folders, scope.collection.settings, variables);
        return { dest: grpcHost(target.serverAddress, variables), tls: target.useTls };
      });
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
        const owner = caller();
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
          owner,
        };

        if (ep.protocol === 'grpc') {
          let draft: GrpcDraft = grpcDraftFromConfig(config);
          // The saved target, before any override replaces the address.
          const saved = effectiveGrpcTarget(draft, ep, scope.folders, scope.collection.settings, env.variables);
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
          if (o.server_address) {
            assertSameDestination(grpcHost(o.server_address, env.variables), [grpcHost(saved.serverAddress, env.variables)], 'overrides.server_address');
          }
          const target = o.server_address ? { serverAddress: o.server_address, useTls: saved.useTls } : saved;
          const built = buildGrpcExecutionRequest(draft, target, requestTimeout(args.timeout_ms));
          if (!built.ok) throw new Error(built.error);
          // The saved address, or one its scripts only filled in.
          const destinations = (vars: Record<string, string>) =>
            savedTargetDestinations(saved.serverAddress, env.variables, vars, grpcHost);
          return runAndShape(deps, { ...common, request: built.request, destinations }, grpcBinding(deps, draft.auth), responseSecrets);
        }

        const savedDraft = httpDraftFromConfig(config);
        let draft = applyHttpOverrides(savedDraft, o);
        const url = o.url !== undefined ? draft.url : effectiveHttpUrl(draft.url, ep, scope.folders, scope.collection.settings);
        if (o.url !== undefined) {
          const savedUrl = effectiveHttpUrl(savedDraft.url, ep, scope.folders, scope.collection.settings);
          assertSameDestination(httpOrigin(url, env.variables), [httpOrigin(savedUrl, env.variables)], 'overrides.url');
        }
        draft = syncPathRows(draft, url, o.path_variables);
        const request = buildHttpExecutionRequest(draft, url, requestTimeout(args.timeout_ms));
        const savedUrl = effectiveHttpUrl(savedDraft.url, ep, scope.folders, scope.collection.settings);
        // The saved URL, or one its scripts only filled in.
        const destinations = (vars: Record<string, string>) => savedTargetDestinations(savedUrl, env.variables, vars, httpOrigin);
        return runAndShape(deps, { ...common, request, destinations }, httpBinding(deps), responseSecrets);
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
        const owner = caller();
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
        let draft = applyHttpOverrides(base, { headers: args.headers, query: args.query, body: args.body, body_type: args.body_type });
        draft = syncPathRows(draft, draft.url, undefined);
        let destinations: (() => Array<string | null>) | undefined;
        if (scope) {
          // The collection's auth, headers and scripts go only to hosts its requests use.
          const saved = (await savedDestinations(scope, 'http', env.variables, folderId)).map((s) => s.dest);
          destinations = () => saved;
          assertSameDestination(httpOrigin(draft.url, env.variables), saved, 'inherit_from');
        }
        const request = buildHttpExecutionRequest(draft, draft.url, requestTimeout(args.timeout_ms));
        const sendVariables = scope ? undefined : adHocVariables(env, request, draft.auth);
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
            sendVariables,
            destinations,
            syncEnvironment: args.sync_environment !== false,
            maxBytes: clampBodyBytes(args.max_body_bytes),
            owner,
          },
          httpBinding(deps),
          responseSecrets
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
        const owner = caller();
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
        const folderId = args.inherit_from?.folder_id ?? null;
        if (scope && folderId && !scope.folders.some((f) => f.id === folderId)) {
          throw new Error(`Folder ${folderId} is not in collection ${scope.collection.name}.`);
        }
        // TLS from the resolved address when not given ({{TARGET}} may be https://…).
        let useTls = args.use_tls ?? shouldAutoDetectTls(draft.serverAddress, env.variables);
        let destinations: (() => Array<string | null>) | undefined;
        if (scope) {
          const host = grpcHost(draft.serverAddress, env.variables);
          const saved = await savedDestinations(scope, 'grpc', env.variables, folderId);
          const dests = saved.map((s) => s.dest);
          destinations = () => dests;
          assertSameDestination(host, dests, 'inherit_from');
          // Inherited credentials keep the transport they are saved with.
          useTls = grpcInheritedTls(host, saved, args.use_tls) ?? useTls;
        }
        const built = buildGrpcExecutionRequest(draft, { serverAddress: draft.serverAddress, useTls }, requestTimeout(args.timeout_ms));
        if (!built.ok) throw new Error(built.error);
        const sendVariables = scope ? undefined : adHocVariables(env, built.request, draft.auth);
        return runAndShape(
          deps,
          {
            endpoint: null,
            collectionId: scope ? scope.collection.id : null,
            folderId,
            request: built.request,
            requestScripts: args.run_scripts === false || !scope ? null : requestScriptsFromConfig({}),
            scope,
            env,
            sendVariables,
            destinations,
            syncEnvironment: args.sync_environment !== false,
            maxBytes: clampBodyBytes(args.max_body_bytes),
            owner,
          },
          grpcBinding(deps, draft.auth),
          responseSecrets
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
        requireSignIn();
        const last = deps.getLastResponse(endpoint_id);
        const maxBytes = clampBodyBytes(max_body_bytes);
        if (!last.http && !last.grpc) {
          return { endpoint_id, response: null, note: 'No response yet in this session. Use send_endpoint.' };
        }
        // The UI showed these unmasked. Mask the secrets of every environment loaded this session
        // (the response may come from another one than the active), before truncating.
        // An MCP send stores its response before its post-response scripts run: wait for them, so
        // the values they set are masked too.
        if (!(await awaitResponseSecrets(responseSecrets, [last.http, last.grpc], REPLAY_SETTLE_MS))) {
          throw new Error('The request is still running its post-response scripts; retry get_last_response shortly.');
        }
        const env = await loadEnvironment(undefined).catch(() => null);
        // Plus the values in effect when an MCP send produced it: a script may have set a secret
        // the response echoes and that no environment holds any more.
        const sentWith = [last.http, last.grpc].flatMap((r) => (r ? responseSecrets.get(r)?.secrets() ?? [] : []));
        const secrets = mergeSecrets(env ? secretValues(env.maskedKeys, env.variables) : [], deps.knownSecrets?.() ?? [], sentWith);
        if (!env && secrets.length === 0) {
          throw new Error('Could not load the environment to mask secrets in the response; retry.');
        }
        const raw = maskSecrets(last, secrets);
        return maskSecrets(
          {
            endpoint_id,
            sent_at: raw.executed?.timestamp ?? null,
            request: shapeExecuted(raw.executed, maxBytes),
            response: raw.http ? shapeHttpResponse(raw.http, maxBytes) : shapeGrpcResponse(raw.grpc!, maxBytes),
          },
          secrets
        );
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
        // Masked: a sensitive value deliberately left as its placeholder.
        const isMasked = (k: string) => k in env.variables && (env.maskedKeys.has(k) || isSensitiveName(k));
        return {
          environment_id: env.id,
          resolved,
          masked: left.filter(isMasked),
          unresolved: left.filter((k) => !isMasked(k)),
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
        // A caller-chosen address gets no sensitive values (they would leave as a DNS name).
        const variables = target.saved ? env.variables : adHocVariables(env, { server_address: target.serverAddress });
        const res = await deps.discoverGrpc(
          { server_address: target.serverAddress, use_tls: target.useTls, metadata: target.metadata },
          variables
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
        const variables = target.saved ? env.variables : adHocVariables(env, { server_address: target.serverAddress });
        const res = await deps.sampleGrpc(
          { server_address: target.serverAddress, service, method, use_tls: target.useTls, metadata: target.metadata },
          variables
        );
        if (res.error) {
          throw new Error(`Sample generation failed: ${maskSecrets(res.error, secretValues(env.maskedKeys, env.variables))}`);
        }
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
): Promise<{
  serverAddress: string;
  useTls: boolean;
  metadata: Record<string, string>;
  service: string;
  method: string;
  /** The endpoint's own saved server: its variables may be resolved there in full. */
  saved: boolean;
}> {
  if (args.endpoint_id) {
    const ep = await deps.get<Endpoint>(`/endpoints/${enc(args.endpoint_id)}`);
    if (ep.protocol !== 'grpc') throw new Error(`${ep.name} is not a gRPC endpoint.`);
    const draft = grpcDraftFromConfig(ep.config ?? {});
    const scope = await loadScope(ep.collection_id);
    const saved = effectiveGrpcTarget(draft, ep, scope.folders, scope.collection.settings, env.variables);
    const elsewhere =
      args.server_address !== undefined && grpcHost(args.server_address, env.variables) !== grpcHost(saved.serverAddress, env.variables);
    const base = { service: draft.service, method: draft.method };
    if (elsewhere) {
      // Another server than the saved one: the endpoint's credentials stay home.
      const useTls = args.use_tls ?? shouldAutoDetectTls(args.server_address!, env.variables);
      return { ...base, serverAddress: args.server_address!, useTls, metadata: {}, saved: false };
    }
    const settings = mergeFolderSettings(scope.collection.settings, scope.folders, ep.folder_id);
    const own = applyGrpcRequestAuth(enabledRowMap(draft.metadata), draft.auth);
    const inheritedAuth = draft.auth.auth_type === 'inherit' && settings?.auth ? buildAuthHeader(settings.auth, 'grpc', env.variables) : null;
    const metadata = substituteDeep({ ...(inheritedAuth ? { [inheritedAuth.key]: inheritedAuth.value } : {}), ...own }, env.variables);
    if (args.use_tls === false && saved.useTls && Object.keys(metadata).length > 0) {
      throw new Error(`${ep.name} uses TLS and sends credentials; use_tls: false would send them in plaintext.`);
    }
    return { ...base, serverAddress: saved.serverAddress, useTls: args.use_tls ?? saved.useTls, metadata, saved: true };
  }
  if (!args.server_address) throw new Error('Pass endpoint_id or server_address.');
  const useTls = args.use_tls ?? shouldAutoDetectTls(args.server_address, env.variables);
  return { serverAddress: args.server_address, useTls, metadata: {}, service: '', method: '', saved: false };
}
