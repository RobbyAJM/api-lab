/**
 * Script-facing views of requests and responses (`pm.request`, `pm.response`).
 *
 * Each builder wraps a plain request/response object that the hook runner owns and
 * writes every change straight back into it, so the object handed back to the send
 * pipeline is exactly what the script left behind.
 */

/** Body types the HTTP runner understands (mirrors `HttpBodyType` in `httpRequest.ts`). */
export type ScriptHttpBodyType = 'none' | 'json' | 'text' | 'form' | 'multipart' | 'binary';

const HTTP_BODY_TYPES: readonly ScriptHttpBodyType[] = ['none', 'json', 'text', 'form', 'multipart', 'binary'];

/** Postman body modes, as read from `pm.request.body.mode`. */
export type PostmanBodyMode = 'none' | 'raw' | 'urlencoded' | 'formdata' | 'file';

export interface ScriptHttpRequestShape {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  body_type?: string;
  [key: string]: any;
}

export interface ScriptGrpcRequestShape {
  metadata: Record<string, string>;
  payload: any;
  [key: string]: any;
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

/**
 * `pm.variables.replaceIn(text)`: resolves `{{NAME}}` with the same rules as the native
 * sender (`rust-core` `substitute_variables`): names are `[A-Za-z0-9_]+` with no spaces,
 * looked up exactly, then lower-cased, then upper-cased. Unknown names are left as-is
 * (Postman behaviour) instead of failing like the sender does. Objects are JSON-encoded first.
 */
export function replaceVariablesLikeSender(text: unknown, variables: Record<string, string>): string {
  const source =
    typeof text === 'string' ? text : text === undefined || text === null ? '' : typeof text === 'object' ? JSON.stringify(text) : String(text);
  return source.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, key: string) => {
    for (const candidate of [key, key.toLowerCase(), key.toUpperCase()]) {
      if (Object.prototype.hasOwnProperty.call(variables, candidate)) return String(variables[candidate]);
    }
    return match;
  });
}

// ---------------------------------------------------------------------------
// Header / metadata maps
// ---------------------------------------------------------------------------

/** Finds every key in `map` that equals `key` ignoring case. */
export function findKeysCaseInsensitive(map: Record<string, unknown>, key: string): string[] {
  const lower = String(key).toLowerCase();
  return Object.keys(map).filter((existing) => existing.toLowerCase() === lower);
}

/** Reads a header ignoring case (exact match wins). */
export function getHeaderCaseInsensitive(map: Record<string, string>, key: string): string | undefined {
  if (map[key] !== undefined) return map[key];
  const [match] = findKeysCaseInsensitive(map, key);
  return match === undefined ? undefined : map[match];
}

/** Replaces every case-insensitive match of `key` with `key: value`. */
export function upsertHeader(map: Record<string, string>, key: string, value: unknown): void {
  const name = String(key);
  for (const existing of findKeysCaseInsensitive(map, name)) delete map[existing];
  map[name] = value === undefined || value === null ? '' : String(value);
}

/** Removes every case-insensitive match of `key`. */
export function removeHeader(map: Record<string, string>, key: string): void {
  for (const existing of findKeysCaseInsensitive(map, String(key))) delete map[existing];
}

/** Accepts both `fn({ key, value })` (Postman) and `fn(key, value)`. */
function readKeyValue(keyOrPair: unknown, value?: unknown): { key: string; value: unknown } {
  if (keyOrPair && typeof keyOrPair === 'object') {
    const pair = keyOrPair as { key?: unknown; name?: unknown; value?: unknown };
    return { key: String(pair.key ?? pair.name ?? ''), value: pair.value };
  }
  return { key: String(keyOrPair ?? ''), value };
}

const HEADER_HELPERS = new Set(['get', 'set', 'add', 'upsert', 'remove', 'has', 'toObject']);

/**
 * Wraps a header (HTTP) or metadata (gRPC) map with Postman-style helpers:
 * `get`, `has`, `set`, `add`, `upsert`, `remove`, `toObject`. Bracket reads and
 * writes (`headers['X'] = v`) and `delete headers['X']` keep working on the map.
 *
 * With `readOnly`, every write throws `readOnlyMessage`.
 */
export function createHeaderMapApi(
  target: Record<string, string>,
  options: { readOnly?: boolean; readOnlyMessage?: string } = {}
): any {
  const denyWrite = () => {
    throw new Error(options.readOnlyMessage || 'Headers are read-only here');
  };
  const write = <T extends unknown[]>(fn: (...args: T) => void) =>
    (...args: T) => (options.readOnly ? denyWrite() : fn(...args));

  const helpers: Record<string, unknown> = {
    get: (key: string) => getHeaderCaseInsensitive(target, key),
    has: (key: string) => findKeysCaseInsensitive(target, key).length > 0,
    toObject: () => ({ ...target }),
    set: write((keyOrPair: unknown, value?: unknown) => {
      const kv = readKeyValue(keyOrPair, value);
      if (kv.key) upsertHeader(target, kv.key, kv.value);
    }),
    upsert: write((keyOrPair: unknown, value?: unknown) => {
      const kv = readKeyValue(keyOrPair, value);
      if (kv.key) upsertHeader(target, kv.key, kv.value);
    }),
    // A map holds one value per name, so `add` replaces like `upsert`.
    add: write((keyOrPair: unknown, value?: unknown) => {
      const kv = readKeyValue(keyOrPair, value);
      if (kv.key) upsertHeader(target, kv.key, kv.value);
    }),
    remove: write((keyOrPair: unknown) => {
      const { key } = readKeyValue(keyOrPair);
      if (key) removeHeader(target, key);
    }),
  };

  return new Proxy(target, {
    get(obj, prop) {
      if (typeof prop === 'string' && HEADER_HELPERS.has(prop)) return helpers[prop];
      return (obj as any)[prop as any];
    },
    set(obj, prop, value) {
      if (options.readOnly) denyWrite();
      // String keys behave like set(): one entry per name, ignoring case.
      if (typeof prop === 'string') upsertHeader(obj, prop, value);
      else (obj as any)[prop as any] = value === undefined || value === null ? '' : String(value);
      return true;
    },
    deleteProperty(obj, prop) {
      if (options.readOnly) denyWrite();
      delete (obj as any)[prop as any];
      return true;
    },
  });
}

// ---------------------------------------------------------------------------
// HTTP request body
// ---------------------------------------------------------------------------

export function isHttpBodyType(value: unknown): value is ScriptHttpBodyType {
  return typeof value === 'string' && (HTTP_BODY_TYPES as readonly string[]).includes(value);
}

/** Maps an API Lab body type onto the Postman body mode. */
export function bodyTypeToPostmanMode(bodyType: string | undefined): PostmanBodyMode {
  switch (bodyType) {
    case 'json':
    case 'text':
      return 'raw';
    case 'form':
      return 'urlencoded';
    case 'multipart':
      return 'formdata';
    case 'binary':
      return 'file';
    default:
      return 'none';
  }
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !/^[[{"]/.test(trimmed)) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/** Resolves `{{variables}}` in a body field before it is encoded (identity when no variables). */
export type ScriptTemplateResolver = (text: string) => string;

const identityResolver: ScriptTemplateResolver = (text) => text;

/**
 * URL-encodes `[{ key, value, disabled }]` (or a plain object) the way a form body is sent.
 * `resolve` substitutes `{{variables}}` in keys and values first: once encoded, the braces
 * become `%7B%7B…%7D%7D` and the sender could no longer find them.
 */
export function encodeUrlencodedBody(items: unknown, resolve: ScriptTemplateResolver = identityResolver): string {
  const params = new URLSearchParams();
  if (Array.isArray(items)) {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const { key, value, disabled, enabled } = item as Record<string, unknown>;
      if (disabled === true || enabled === false || key === undefined || key === null || key === '') continue;
      params.append(resolve(String(key)), resolve(value === undefined || value === null ? '' : String(value)));
    }
  } else if (items && typeof items === 'object') {
    for (const [key, value] of Object.entries(items as Record<string, unknown>)) {
      params.append(resolve(key), resolve(value === undefined || value === null ? '' : String(value)));
    }
  }
  return params.toString();
}

/**
 * Converts Postman `formdata` items into the multipart JSON the HTTP runner expects
 * (`[{ name, value, enabled, filename?, data?, content_type? }]`).
 */
export function formdataToMultipartJson(items: unknown): string {
  const fields: Record<string, unknown>[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const name = String(raw.key ?? raw.name ?? '');
    if (!name) continue;
    const field: Record<string, unknown> = {
      name,
      value: raw.value === undefined || raw.value === null ? '' : String(raw.value),
      enabled: !(raw.disabled === true || raw.enabled === false),
    };
    if (typeof raw.data === 'string') field.data = raw.data;
    if (typeof raw.filename === 'string') field.filename = raw.filename;
    const contentType = raw.contentType ?? raw.content_type;
    if (typeof contentType === 'string') field.content_type = contentType;
    fields.push(field);
  }
  return JSON.stringify(fields);
}

/**
 * Applies `pm.request.body = value` (plain assignment):
 * - a string replaces the body text; with body type `none` the type becomes `json`
 *   when the text is JSON and `text` otherwise;
 * - `null`/`undefined` clears the body and sets type `none`;
 * - an object becomes the urlencoded string for a `form` body, the multipart field
 *   JSON for a `multipart` body (array input), and JSON text otherwise (type `json`
 *   when it was `none`).
 */
export function assignHttpRequestBody(
  req: ScriptHttpRequestShape,
  value: unknown,
  resolve: ScriptTemplateResolver = identityResolver
): void {
  const current = req.body_type || 'none';
  if (value === undefined || value === null) {
    req.body = undefined;
    req.body_type = 'none';
    return;
  }
  if (typeof value === 'string') {
    req.body = value;
    if (current === 'none') req.body_type = looksLikeJson(value) ? 'json' : 'text';
    return;
  }
  if (typeof value === 'object') {
    if (current === 'form') {
      req.body = encodeUrlencodedBody(value, resolve);
      return;
    }
    if (current === 'multipart' && Array.isArray(value)) {
      req.body = formdataToMultipartJson(value);
      return;
    }
    req.body = JSON.stringify(value);
    if (current === 'none') req.body_type = 'json';
    return;
  }
  req.body = String(value);
  if (current === 'none') req.body_type = 'text';
}

const RAW_LANGUAGE_TO_BODY_TYPE: Record<string, ScriptHttpBodyType> = {
  json: 'json',
  text: 'text',
  xml: 'text',
  html: 'text',
  javascript: 'text',
  graphql: 'json',
};

/**
 * Applies Postman's `pm.request.body.update(spec)`:
 * - `update('text')` / `update({ some: 'json' })` behave like plain assignment;
 * - `{ mode: 'raw', raw, options: { raw: { language } } }` sets raw text (`json`
 *   language -> type `json`, other languages -> `text`);
 * - `{ mode: 'urlencoded', urlencoded: [{ key, value, disabled? }] }` -> type `form`;
 * - `{ mode: 'formdata', formdata: [{ key, value, disabled?, data?, filename?, contentType? }] }`
 *   -> type `multipart`;
 * - `{ mode: 'none' }` clears the body.
 */
export function updateHttpRequestBody(
  req: ScriptHttpRequestShape,
  spec: unknown,
  resolve: ScriptTemplateResolver = identityResolver
): void {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || typeof (spec as any).mode !== 'string') {
    assignHttpRequestBody(req, spec, resolve);
    return;
  }
  const s = spec as Record<string, any>;
  switch (s.mode) {
    case 'raw': {
      const raw = typeof s.raw === 'string' ? s.raw : s.raw === undefined || s.raw === null ? '' : JSON.stringify(s.raw);
      const language = String(s.options?.raw?.language || '').toLowerCase();
      req.body = raw;
      if (language && RAW_LANGUAGE_TO_BODY_TYPE[language]) {
        req.body_type = RAW_LANGUAGE_TO_BODY_TYPE[language];
      } else if (req.body_type !== 'json' && req.body_type !== 'text') {
        req.body_type = looksLikeJson(raw) ? 'json' : 'text';
      }
      return;
    }
    case 'urlencoded':
      req.body = encodeUrlencodedBody(s.urlencoded, resolve);
      req.body_type = 'form';
      return;
    case 'formdata':
      req.body = formdataToMultipartJson(s.formdata);
      req.body_type = 'multipart';
      return;
    case 'none':
      req.body = undefined;
      req.body_type = 'none';
      return;
    default:
      throw new Error(`pm.request.body.update: unsupported mode '${s.mode}' (use raw, urlencoded, formdata or none)`);
  }
}

/** Parses a form body back into Postman `[{ key, value }]` items. */
function parseUrlencoded(body: string | undefined): { key: string; value: string }[] {
  if (!body) return [];
  return Array.from(new URLSearchParams(body).entries()).map(([key, value]) => ({ key, value }));
}

export interface ScriptFormdataItem {
  key: string;
  value: string;
  disabled?: boolean;
  /** File part: base64 content, file name and content type, as stored by the editor. */
  data?: string;
  filename?: string;
  content_type?: string;
}

export function parseFormdata(body: string | undefined): ScriptFormdataItem[] {
  if (!body) return [];
  try {
    const fields = JSON.parse(body);
    if (!Array.isArray(fields)) return [];
    // File fields keep data / filename / content_type so the array can go back into body.update.
    return fields.map((f: any) => ({
      key: String(f?.name ?? ''),
      value: String(f?.value ?? ''),
      ...(f?.enabled === false ? { disabled: true } : {}),
      ...(typeof f?.data === 'string' ? { data: f.data } : {}),
      ...(typeof f?.filename === 'string' ? { filename: f.filename } : {}),
      ...(typeof f?.content_type === 'string' ? { content_type: f.content_type } : {}),
    }));
  } catch {
    return [];
  }
}

/** The object returned by `pm.request.body` for HTTP requests. */
function createHttpBodyApi(req: ScriptHttpRequestShape, resolve: ScriptTemplateResolver): any {
  const api = {
    get raw() {
      return req.body ?? '';
    },
    get mode() {
      return bodyTypeToPostmanMode(req.body_type);
    },
    get urlencoded() {
      return req.body_type === 'form' ? parseUrlencoded(req.body) : [];
    },
    get formdata() {
      return req.body_type === 'multipart' ? parseFormdata(req.body) : [];
    },
    update(spec: unknown) {
      updateHttpRequestBody(req, spec, resolve);
    },
    isEmpty() {
      return !req.body;
    },
    toString() {
      return req.body ?? '';
    },
    toJSON() {
      return req.body ?? '';
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// URL and query
// ---------------------------------------------------------------------------

export interface ScriptQueryParam {
  key: string;
  value: string;
}

/**
 * Splits `url` at the first `?` into the part before it and the raw query (no `?`, `#fragment`
 * dropped). A `?` inside the fragment (`/items#section?x=1`) is fragment text, not a query.
 */
export function splitUrlQuery(url: string): { base: string; query: string } {
  const idx = url.indexOf('?');
  const fragment = url.indexOf('#');
  if (idx === -1 || (fragment !== -1 && fragment < idx)) return { base: url, query: '' };
  const rest = url.slice(idx + 1);
  const hash = rest.indexOf('#');
  return { base: url.slice(0, idx), query: hash === -1 ? rest : rest.slice(0, hash) };
}

/** Decodes an inline query (`a=1&b=x%20y`) into ordered pairs; `{{var}}` placeholders stay intact. */
export function parseQueryString(query: string): ScriptQueryParam[] {
  if (!query) return [];
  return Array.from(new URLSearchParams(query).entries()).map(([key, value]) => ({ key, value }));
}

/**
 * The query params the native sender will send, in send order: the `query_params` rows when
 * there are any (the sender then ignores an inline `?...` in the URL, which the editor keeps
 * in sync with the rows), otherwise the inline query of the URL.
 */
export function effectiveQueryParams(req: { url?: string; query_params?: [string, string][] }): ScriptQueryParam[] {
  if (Array.isArray(req.query_params) && req.query_params.length > 0) {
    return req.query_params.map(([key, value]) => ({ key: String(key), value: String(value ?? '') }));
  }
  return parseQueryString(splitUrlQuery(String(req.url ?? '')).query);
}

/** Readable query string that keeps `{{var}}` braces (for `String(pm.request.url)` and `replaceIn`). */
function formatReadableQuery(params: ScriptQueryParam[]): string {
  const enc = (v: string) => encodeURIComponent(v).replace(/%7B/gi, '{').replace(/%7D/gi, '}');
  return params.map((p) => `${enc(p.key)}=${enc(p.value)}`).join('&');
}

/** `application/x-www-form-urlencoded` query string, identical to `URLSearchParams.toString()`. */
export function formatQueryString(params: ScriptQueryParam[]): string {
  return new URLSearchParams(params.map((p) => [p.key, p.value])).toString();
}

/** Writes `params` as the request's query: rows in `query_params`, inline `?...` removed from the URL. */
function writeQueryParams(req: { url: string; query_params?: [string, string][] }, params: ScriptQueryParam[]): void {
  req.url = splitUrlQuery(String(req.url ?? '')).base;
  req.query_params = params.map((p) => [p.key, p.value] as [string, string]);
}

function readParam(keyOrPair: unknown, value?: unknown): ScriptQueryParam {
  if (keyOrPair && typeof keyOrPair === 'object') {
    const pair = keyOrPair as { key?: unknown; value?: unknown };
    return { key: String(pair.key ?? ''), value: pair.value === undefined || pair.value === null ? '' : String(pair.value) };
  }
  return { key: String(keyOrPair ?? ''), value: value === undefined || value === null ? '' : String(value) };
}

/**
 * `pm.request.url.query` (Postman-compatible subset). Reads see every enabled param in send
 * order; any write replaces the request's query with exactly the resulting list.
 */
export function createQueryApi(req: { url: string; query_params?: [string, string][] }): any {
  const read = () => effectiveQueryParams(req);
  const write = (params: ScriptQueryParam[]) => writeQueryParams(req, params);
  return {
    all: () => read().map((p) => ({ ...p })),
    get: (key: string) => read().find((p) => p.key === String(key))?.value,
    has: (key: string) => read().some((p) => p.key === String(key)),
    count: () => read().length,
    toObject: () => Object.fromEntries(read().map((p) => [p.key, p.value])),
    each: (fn: (p: ScriptQueryParam, i: number) => void) => read().forEach((p, i) => fn({ ...p }, i)),
    add: (keyOrPair: unknown, value?: unknown) => {
      const param = readParam(keyOrPair, value);
      if (param.key) write([...read(), param]);
    },
    upsert: (keyOrPair: unknown, value?: unknown) => {
      const param = readParam(keyOrPair, value);
      if (!param.key) return;
      const params = read();
      const first = params.findIndex((p) => p.key === param.key);
      if (first === -1) {
        write([...params, param]);
        return;
      }
      write(params.flatMap((p, i) => (p.key !== param.key ? [p] : i === first ? [param] : [])));
    },
    remove: (keyOrPair: unknown) => {
      const { key } = readParam(keyOrPair);
      write(read().filter((p) => p.key !== key));
    },
    clear: () => write([]),
    toString: () => formatQueryString(read()),
  };
}

/** Full URL as a string: base plus the effective query (readable form, `{{var}}` kept). */
export function formatScriptUrl(req: { url: string; query_params?: [string, string][] }): string {
  const { base } = splitUrlQuery(String(req.url ?? ''));
  const query = formatReadableQuery(effectiveQueryParams(req));
  return query ? `${base}?${query}` : base;
}

/**
 * `pm.request.url`: a `String` object holding {@link formatScriptUrl}, so string use keeps
 * working (`String(url)`, template literals, `.includes()`, `.replace()`, `==`), plus
 * `query` (see {@link createQueryApi}), `getQueryString()` and `getPath()`. It is a snapshot:
 * read `pm.request.url` again after changing the query to see the new string.
 */
export function createScriptUrl(req: { url: string; query_params?: [string, string][] }): any {
  const url: any = new String(formatScriptUrl(req));
  const query = createQueryApi(req);
  Object.defineProperties(url, {
    query: { value: query, enumerable: false },
    getQueryString: { value: () => formatQueryString(effectiveQueryParams(req)), enumerable: false },
    getPath: {
      value: () => {
        const { base } = splitUrlQuery(String(req.url ?? ''));
        const m = base.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]*(\/.*)?$/i);
        return m?.[1] || '/';
      },
      enumerable: false,
    },
    toJSON: { value: () => formatScriptUrl(req), enumerable: false },
  });
  return url;
}

/**
 * Applies `pm.request.url = '...'`: the string's inline query (if any) becomes the request's
 * query, replacing the previous params; without `?` the URL has no query params.
 */
export function assignScriptUrl(req: { url: string; query_params?: [string, string][] }, value: unknown): void {
  const text = String(value ?? '');
  const { base, query } = splitUrlQuery(text);
  req.url = base;
  req.query_params = parseQueryString(query).map((p) => [p.key, p.value] as [string, string]);
}

// ---------------------------------------------------------------------------
// pm.request
// ---------------------------------------------------------------------------

/** gRPC payloads must be JSON-compatible; strings are parsed as JSON. */
export function normalizeGrpcPayload(value: unknown): unknown {
  if (typeof value !== 'string') return value === undefined ? {} : value;
  const trimmed = value.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch (err: any) {
    throw new Error(`pm.request.payload must be an object or JSON text: ${err.message}`);
  }
}

/**
 * Builds `pm.request`. Every write lands on `req`.
 *
 * HTTP: `method` (upper-cased), `url`, `bodyType`, `body` (string | object, plus
 * `body.update(...)`, `body.raw`, `body.mode`), `headers` helpers.
 * gRPC: `payload` (alias `body`), `metadata` helpers.
 */
export function createScriptRequestApi(
  req: Record<string, any>,
  options: { variables?: Record<string, string>; resolve?: ScriptTemplateResolver } = {}
): any {
  // Form fields are URL-encoded on write, so their {{variables}} are resolved then (live map).
  // `resolve` overrides the sender rules (workflow runs also expand nested references).
  const resolve: ScriptTemplateResolver =
    options.resolve ??
    (options.variables ? (text) => replaceVariablesLikeSender(text, options.variables!) : identityResolver);
  const isHttp = 'headers' in req || 'url' in req;
  const isGrpc = 'metadata' in req || 'payload' in req;

  if (isHttp && (!req.headers || typeof req.headers !== 'object')) req.headers = {};
  if (isGrpc && (!req.metadata || typeof req.metadata !== 'object')) req.metadata = {};

  const headersApi = isHttp ? createHeaderMapApi(req.headers) : undefined;
  const metadataApi = isGrpc ? createHeaderMapApi(req.metadata) : undefined;
  const httpBody = isHttp ? createHttpBodyApi(req as ScriptHttpRequestShape, resolve) : undefined;

  return new Proxy(req, {
    get(target, prop) {
      if (typeof prop !== 'string') return (target as any)[prop];
      if (isHttp) {
        if (prop === 'headers') return headersApi;
        if (prop === 'body') return httpBody;
        if (prop === 'url' && typeof target.url === 'string') return createScriptUrl(target as any);
        if (prop === 'bodyType') return target.body_type || 'none';
      }
      if (isGrpc) {
        if (prop === 'metadata') return metadataApi;
        if (prop === 'body') return target.payload;
      }
      return target[prop];
    },
    set(target, prop, value) {
      if (typeof prop !== 'string') {
        (target as any)[prop] = value;
        return true;
      }
      if (isHttp) {
        switch (prop) {
          case 'method':
            target.method = String(value ?? '').trim().toUpperCase();
            return true;
          case 'url':
            assignScriptUrl(target as any, value);
            return true;
          case 'bodyType':
          case 'body_type':
            if (!isHttpBodyType(value)) {
              throw new Error(
                `pm.request.bodyType must be one of ${HTTP_BODY_TYPES.join(', ')} (got ${JSON.stringify(value)})`
              );
            }
            target.body_type = value;
            return true;
          case 'body':
            assignHttpRequestBody(target as ScriptHttpRequestShape, value, resolve);
            return true;
          case 'headers':
            replaceMapContents(target.headers, value);
            return true;
        }
      }
      if (isGrpc) {
        switch (prop) {
          case 'payload':
          case 'body':
            target.payload = normalizeGrpcPayload(value);
            return true;
          case 'metadata':
            replaceMapContents(target.metadata, value);
            return true;
        }
      }
      target[prop] = value;
      return true;
    },
  });
}

function replaceMapContents(map: Record<string, string>, value: unknown): void {
  for (const key of Object.keys(map)) delete map[key];
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      map[k] = v === undefined || v === null ? '' : String(v);
    }
  }
}

// ---------------------------------------------------------------------------
// pm.response
// ---------------------------------------------------------------------------

export interface ScriptResponseShape {
  status_code: number;
  status_text?: string;
  status_message?: string;
  headers?: Record<string, string>;
  metadata?: Record<string, string>;
  body: any;
  response_time_ms?: number;
  response_size_bytes?: number;
}

export function isGrpcResponseShape(res: any): boolean {
  return 'status_message' in res || ('metadata' in res && !('headers' in res));
}

/** UTF-8 byte length of a response body (objects are measured as JSON text). */
export function measureBodyBytes(body: unknown): number {
  if (body === undefined || body === null) return 0;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new TextEncoder().encode(text ?? '').length;
}

/** Normalizes a value written to a response body for the given protocol. */
export function normalizeResponseBody(value: unknown, grpc: boolean): unknown {
  if (grpc) {
    if (typeof value !== 'string') return value === undefined ? null : value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export const READ_ONLY_RESPONSE_MESSAGE =
  'pm.response is read-only in After Response scripts; change it in a Before Response script';

/**
 * Builds `pm.response` over `res`.
 *
 * Always readable: `code`, `status`, `responseTime`, `responseSize`, `headers`
 * (with `get`/`has`/`toObject`), `body`, `text()`, `json()`, `to.have.status()`.
 * With `writable` (Before Response): `body = x`, `setBody(x)`, `headers['X'] = v`,
 * `headers.upsert/set/add/remove`. Writes land on `res`.
 */
export function createScriptResponseApi(
  res: ScriptResponseShape,
  options: { writable: boolean; assertions: any }
): any {
  const grpc = isGrpcResponseShape(res);
  const mapKey = grpc ? 'metadata' : 'headers';
  if (!res[mapKey] || typeof res[mapKey] !== 'object') res[mapKey] = {};
  const headersApi = createHeaderMapApi(res[mapKey] as Record<string, string>, {
    readOnly: !options.writable,
    readOnlyMessage: READ_ONLY_RESPONSE_MESSAGE,
  });

  const setBody = (value: unknown) => {
    if (!options.writable) throw new Error(READ_ONLY_RESPONSE_MESSAGE);
    res.body = normalizeResponseBody(value, grpc);
  };

  const api: any = {
    get code() {
      return res.status_code;
    },
    get status() {
      return (grpc ? res.status_message : res.status_text) || '';
    },
    get responseTime() {
      return res.response_time_ms || 0;
    },
    get responseSize() {
      return res.response_size_bytes || 0;
    },
    get headers() {
      return headersApi;
    },
    get metadata() {
      return headersApi;
    },
    get body() {
      return res.body;
    },
    set body(value: unknown) {
      setBody(value);
    },
    setBody,
    text: () => {
      if (typeof res.body === 'string') return res.body;
      return JSON.stringify(res.body);
    },
    json: () => {
      if (typeof res.body === 'object' && res.body !== null) return res.body;
      if (typeof res.body === 'string') return JSON.parse(res.body || '{}');
      return res.body;
    },
    to: options.assertions,
  };
  return api;
}
