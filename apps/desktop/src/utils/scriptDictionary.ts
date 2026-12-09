/**
 * Script Dictionary: in-app reference of everything a request / workflow script can do.
 *
 * Pure data + helpers (no DOM, no React) so the content, filtering and Markdown export are
 * unit-testable and shared by `components/request/ScriptDictionary.tsx`.
 *
 * Grounding:
 * - `hookRunner.ts`: `pm.variables`, `pm.environment`, `pm.request`, `pm.response`, `pm.test`,
 *   the Chai-style `pm.expect` chain (`createExpectation`), `console.*`.
 * - `workflowScriptApi.ts`: `pm.workflow.variables` (workflow runs only).
 * - `workflowEvaluate.ts` / display scripts: evaluate sandbox bindings and `pm.workflow.input/display`.
 * - Scripts v2 (landing together): writable request overrides, the Before Response phase,
 *   response rewriting and collection / folder global scripts.
 *
 * `paths` lists the `scriptCompletions.ts` catalog paths an entry documents (call results as
 * `name()` segments, e.g. `pm.expect().to`). `scriptDictionary.test.ts` keeps the two in sync.
 */

export type ScriptPhase = 'pre' | 'before-response' | 'after-response' | 'workflow';
export type ScriptProtocol = 'http' | 'grpc';

export const SCRIPT_PHASES: readonly ScriptPhase[] = ['pre', 'before-response', 'after-response', 'workflow'];
export const SCRIPT_PROTOCOLS: readonly ScriptProtocol[] = ['http', 'grpc'];

export const SCRIPT_PHASE_LABELS: Record<ScriptPhase, string> = {
  pre: 'Pre Request',
  'before-response': 'Before Response',
  'after-response': 'After Response',
  workflow: 'Workflow',
};

export const SCRIPT_PROTOCOL_LABELS: Record<ScriptProtocol, string> = {
  http: 'HTTP',
  grpc: 'gRPC',
};

export interface ScriptDictionaryEntry {
  /** Stable id, unique across the dictionary. */
  id: string;
  /** API signature, or the recipe title when `kind` is `'recipe'`. */
  signature: string;
  description: string;
  phases: readonly ScriptPhase[];
  protocols: readonly ScriptProtocol[];
  example: string;
  /** `scriptCompletions.ts` catalog paths this entry documents. */
  paths: readonly string[];
  /** `'recipe'` = complete worked example rather than a single API member. */
  kind?: 'api' | 'recipe';
}

export interface ScriptDictionarySection {
  id: string;
  title: string;
  description: string;
  /** Extra prose shown before the entries (ordered steps, rules). */
  notes?: readonly string[];
  entries: readonly ScriptDictionaryEntry[];
}

const ALL_PHASES = SCRIPT_PHASES;
const BOTH: readonly ScriptProtocol[] = ['http', 'grpc'];
const HTTP: readonly ScriptProtocol[] = ['http'];
const GRPC: readonly ScriptProtocol[] = ['grpc'];
const PRE: readonly ScriptPhase[] = ['pre', 'workflow'];
const RESPONSE: readonly ScriptPhase[] = ['before-response', 'after-response', 'workflow'];
const BEFORE_RESPONSE: readonly ScriptPhase[] = ['before-response'];
const WORKFLOW: readonly ScriptPhase[] = ['workflow'];

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

const BASICS: ScriptDictionarySection = {
  id: 'basics',
  title: 'Basics',
  description: 'Scripts are JavaScript with top-level await. Every phase is optional.',
  notes: [
    '1. Pre Request: change the request and set variables before it is sent.',
    '2. The request is sent.',
    '3. Before Response: rewrite the response before anything else sees it.',
    '4. The response viewer shows the result; its Raw toggle shows the original.',
    '5. After Response: run tests and save values for later requests.',
    'Chain: collection, folder and request scripts all run in each phase.',
    'Priority: higher runs first (default 0). Ties run collection, folders, then request.',
    'Errors: a throw stops the rest of that phase. A Pre Request error cancels the send.',
    'gRPC streams: no Before Response. Workflow stream nodes run Pre Request only.',
    'Trust: collection and folder scripts can send your inherited auth anywhere. Only use scripts you trust.',
  ],
  entries: [],
};

const VARIABLES: ScriptDictionarySection = {
  id: 'variables',
  title: 'Variables',
  description: 'Read and write variables. {{name}} in a request resolves from the same values.',
  entries: [
    {
      id: 'pm',
      signature: 'pm',
      description: 'The script API: variables, environment, request, response, test, expect and workflow.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(Object.keys(pm));",
      paths: ['pm'],
    },
    {
      id: 'console',
      signature: 'console.log(...args) / console.warn(...args) / console.error(...args)',
      description: 'Writes to the script log. Objects print as JSON.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log('token', pm.variables.get('TOKEN'));\nconsole.warn('slow response', pm.response.responseTime);\nconsole.error('missing id');",
      paths: ['console', 'console.log', 'console.warn', 'console.error'],
    },
    {
      id: 'pm.variables.get',
      signature: 'pm.variables.get(key: string): string | undefined',
      description: 'Reads a variable from local, environment, collection and global values.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const token = pm.variables.get('TOKEN');",
      paths: ['pm.variables', 'pm.variables.get'],
    },
    {
      id: 'pm.variables.set',
      signature: 'pm.variables.set(key: string, value: any): void',
      description: 'Sets a variable for the rest of this send, stored as a string.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.variables.set('REQUEST_ID', crypto.randomUUID());",
      paths: ['pm.variables.set'],
    },
    {
      id: 'pm.variables.has',
      signature: 'pm.variables.has(key: string): boolean',
      description: 'True when the variable is defined.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "if (!pm.variables.has('TOKEN')) console.warn('TOKEN is not set');",
      paths: ['pm.variables.has'],
    },
    {
      id: 'pm.variables.toObject',
      signature: 'pm.variables.toObject(): Record<string, string>',
      description: 'Every variable as a plain object.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(pm.variables.toObject());",
      paths: ['pm.variables.toObject'],
    },
    {
      id: 'pm.variables.replaceIn',
      signature: 'pm.variables.replaceIn(template: string): string',
      description: 'Resolves {{name}} placeholders in a string. Use it before hashing, signing or encrypting a body.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const plain = pm.variables.replaceIn(pm.request.body.raw || '');\nconst url = pm.variables.replaceIn('{{BASE_URL}}/users/{{USER_ID}}');",
      paths: ['pm.variables.replaceIn'],
    },
    {
      id: 'pm.context',
      signature: 'pm.context: Record<string, any>',
      description: 'In-memory object shared by every script of one send. Holds any value and is never saved.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "// Pre Request\npm.context.startedAt = Date.now();\npm.context.aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);\n\n// After Response\nconsole.log('round trip', Date.now() - pm.context.startedAt, 'ms');",
      paths: ['pm.context'],
    },
    {
      id: 'pm.environment.get',
      signature: 'pm.environment.get(key: string): string | undefined',
      description: 'Reads a variable, same as pm.variables.get.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const baseUrl = pm.environment.get('BASE_URL');",
      paths: ['pm.environment', 'pm.environment.get'],
    },
    {
      id: 'pm.environment.set',
      signature: 'pm.environment.set(key: string, value: any): void',
      description: 'Sets a variable and saves it to the active environment.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.environment.set('AUTH_TOKEN', pm.response.json().token);",
      paths: ['pm.environment.set'],
    },
    {
      id: 'pm.environment.has',
      signature: 'pm.environment.has(key: string): boolean',
      description: 'True when the variable is defined.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.environment.has('AUTH_TOKEN');",
      paths: ['pm.environment.has'],
    },
    {
      id: 'pm.environment.toObject',
      signature: 'pm.environment.toObject(): Record<string, string>',
      description: 'Every variable as a plain object.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const env = pm.environment.toObject();",
      paths: ['pm.environment.toObject'],
    },
    {
      id: 'pm.environment.replaceIn',
      signature: 'pm.environment.replaceIn(text: string): string',
      description: 'Same as pm.variables.replaceIn.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const url = pm.environment.replaceIn('{{BASE_URL}}/users/{{USER_ID}}');",
      paths: ['pm.environment.replaceIn'],
    },
    {
      id: 'variables-global',
      signature: 'variables: Record<string, string>',
      description: 'Every variable as a plain object. Assigning a key works like pm.variables.set.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "variables.REQUEST_ID = String(Date.now());",
      paths: ['variables'],
    },
    {
      id: 'request-global',
      signature: 'request',
      description: 'Raw request object, same as pm.request. In Evaluate and Display scripts it is the previous node output.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(request.method, request.url);",
      paths: ['request'],
    },
    {
      id: 'response-global',
      signature: 'response: { status_code, status_text, headers, body, response_time_ms }',
      description: 'Raw response object. Prefer pm.response, which adds text(), json() and assertions.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "if (response.status_code >= 500) console.error(response.body);",
      paths: ['response', 'response.status_code', 'response.headers', 'response.body', 'response.response_time_ms'],
    },
  ],
};

const REQUEST_SECTION: ScriptDictionarySection = {
  id: 'request',
  title: 'Request',
  description: 'pm.request is the outgoing request. Changes in Pre Request apply to this send only.',
  entries: [
    {
      id: 'pm.request',
      signature: 'pm.request',
      description: 'The outgoing request.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(pm.request.method, pm.request.url);",
      paths: ['pm.request'],
    },
    {
      id: 'pm.request.method',
      signature: 'pm.request.method: string',
      description: 'HTTP method. Writable in Pre Request.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "pm.request.method = 'POST';",
      paths: ['pm.request.method'],
    },
    {
      id: 'pm.request.url',
      signature: 'pm.request.url',
      description: 'Request URL. Assign a string in Pre Request to change it.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "pm.request.url = String(pm.request.url).replace('/v1/', '/v2/');\nconsole.log(`sending to ${pm.request.url}`);",
      paths: ['pm.request.url'],
    },
    {
      id: 'pm.request.url.query.read',
      signature: 'pm.request.url.query.all() / .get(key) / .has(key) / .toObject() / .count() / .each(fn)',
      description: 'Reads the enabled query parameters, in order.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (pm.request.url.query.has('page')) console.log(pm.request.url.query.get('page'));\npm.request.url.query.each(({ key, value }) => console.log(key, '=', value));",
      paths: ['pm.request.url.query', 'pm.request.url.query.all', 'pm.request.url.query.get', 'pm.request.url.query.has', 'pm.request.url.query.toObject', 'pm.request.url.query.count', 'pm.request.url.query.each'],
    },
    {
      id: 'pm.request.url.query.write',
      signature: 'pm.request.url.query.add({ key, value }) / .upsert({ key, value }) / .remove(key) / .clear()',
      description: 'Edits the query: add appends, upsert replaces or appends, remove deletes, clear empties it.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.url.query.upsert({ key: 'limit', value: '50' });\npm.request.url.query.remove('debug');\npm.request.url.query.add({ key: 'ts', value: String(Date.now()) });",
      paths: ['pm.request.url.query.add', 'pm.request.url.query.upsert', 'pm.request.url.query.remove', 'pm.request.url.query.clear'],
    },
    {
      id: 'pm.request.url.getQueryString',
      signature: 'pm.request.url.getQueryString(): string',
      description: "Encoded query string without the leading '?'.",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "console.log(pm.request.url.getQueryString());",
      paths: ['pm.request.url.getQueryString'],
    },
    {
      id: 'pm.request.url.getPath',
      signature: 'pm.request.url.getPath(): string',
      description: "URL path without host and query, e.g. '/v1/orders'.",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (pm.request.url.getPath().startsWith('/admin')) pm.request.headers.upsert({ key: 'X-Admin', value: '1' });",
      paths: ['pm.request.url.getPath'],
    },
    {
      id: 'pm.request.query_params',
      signature: 'pm.request.query_params: [string, string][]',
      description: 'Raw query pairs. Prefer pm.request.url.query.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const page = pm.request.query_params.find(([k]) => k === 'page')?.[1];",
      paths: ['pm.request.query_params'],
    },
    {
      id: 'pm.request.auth',
      signature: 'pm.request.auth: object',
      description: 'Resolved auth settings of the request.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "console.log(pm.request.auth?.type);",
      paths: ['pm.request.auth'],
    },
    {
      id: 'pm.request.bodyType',
      signature: 'pm.request.bodyType: string',
      description: "Body mode such as 'json', 'form' or 'none'. Also available as pm.request.body_type.",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (pm.request.bodyType === 'json') console.log('JSON body');",
      paths: ['pm.request.bodyType', 'pm.request.body_type'],
    },
    {
      id: 'pm.request.body',
      signature: 'pm.request.body = string | object',
      description: 'The raw body. Assign a string to replace it, or an object to send JSON.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "pm.request.body = { ...JSON.parse(pm.request.body.raw || '{}'), requestId: crypto.randomUUID() };",
      paths: ['pm.request.body'],
    },
    {
      id: 'pm.request.body.raw',
      signature: 'pm.request.body.raw: string / pm.request.body.mode: string',
      description: 'Raw body text and body mode.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const payload = JSON.parse(pm.request.body.raw || '{}');\nconsole.log(pm.request.body.mode);",
      paths: ['pm.request.body.raw', 'pm.request.body.mode'],
    },
    {
      id: 'pm.request.body.urlencoded',
      signature: 'pm.request.body.urlencoded / pm.request.body.formdata',
      description: 'Read-only form fields of a urlencoded or multipart body; [] otherwise.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const grant = pm.request.body.urlencoded.find((p) => p.key === 'grant_type');\nconsole.log(pm.request.body.formdata.map((f) => f.key));",
      paths: ['pm.request.body.urlencoded', 'pm.request.body.formdata'],
    },
    {
      id: 'pm.request.body.update',
      signature: 'pm.request.body.update(body)',
      description: 'Replaces the body and its mode in one call. A plain string is a raw body.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.body.update({\n  mode: 'raw',\n  raw: JSON.stringify({ user: pm.variables.get('USER') }),\n  options: { raw: { language: 'json' } },\n});\n\npm.request.body.update({\n  mode: 'urlencoded',\n  urlencoded: [{ key: 'grant_type', value: 'client_credentials' }],\n});",
      paths: ['pm.request.body.update'],
    },
    {
      id: 'pm.request.headers',
      signature: 'pm.request.headers: Record<string, string>',
      description: 'Headers as a plain object. Assign a key to set a header.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "pm.request.headers['X-Request-ID'] = crypto.randomUUID();",
      paths: ['pm.request.headers'],
    },
    {
      id: 'pm.request.headers.get',
      signature: 'pm.request.headers.get(name: string): string | undefined',
      description: 'Case-insensitive header lookup.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const ct = pm.request.headers.get('content-type');",
      paths: ['pm.request.headers.get'],
    },
    {
      id: 'pm.request.headers.has',
      signature: 'pm.request.headers.has(name: string): boolean / toObject()',
      description: 'Checks a header exists. toObject() copies every header.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (!pm.request.headers.has('Accept')) pm.request.headers.set('Accept', 'application/json');\nconsole.log(pm.request.headers.toObject());",
      paths: ['pm.request.headers.has', 'pm.request.headers.toObject'],
    },
    {
      id: 'pm.request.headers.set',
      signature: 'pm.request.headers.set(name: string, value: any): void',
      description: 'Sets a header, replacing any existing value.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.set('Authorization', 'Bearer ' + pm.variables.get('TOKEN'));",
      paths: ['pm.request.headers.set'],
    },
    {
      id: 'pm.request.headers.upsert',
      signature: 'pm.request.headers.upsert({ key: string, value: any }): void',
      description: 'Updates the header if present, otherwise adds it.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.upsert({ key: 'X-Trace-Id', value: crypto.randomUUID() });",
      paths: ['pm.request.headers.upsert'],
    },
    {
      id: 'pm.request.headers.add',
      signature: 'pm.request.headers.add({ key: string, value: any })',
      description: 'Adds a header.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.add({ key: 'Accept', value: 'application/json' });",
      paths: ['pm.request.headers.add'],
    },
    {
      id: 'pm.request.headers.remove',
      signature: 'pm.request.headers.remove(name: string): void',
      description: 'Removes a header.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.remove('Cookie');",
      paths: ['pm.request.headers.remove'],
    },
    {
      id: 'pm.request.server_address',
      signature: 'pm.request.server_address / pm.request.service / pm.request.method',
      description: 'Target address, service and method of the call.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "console.log('Invoking', pm.request.service + '/' + pm.request.method);",
      paths: ['pm.request.server_address', 'pm.request.service', 'pm.request.method'],
    },
    {
      id: 'pm.request.use_tls',
      signature: 'pm.request.use_tls: boolean',
      description: 'Whether the call uses TLS.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "if (!pm.request.use_tls) console.warn('plaintext call');",
      paths: ['pm.request.use_tls'],
    },
    {
      id: 'pm.request.payload',
      signature: 'pm.request.payload: object',
      description: 'The request message. Change fields or assign a new object in Pre Request.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "pm.request.payload.client_id = 'client_' + Date.now();\npm.request.payload = { ...pm.request.payload, page_size: 50 };",
      paths: ['pm.request.payload'],
    },
    {
      id: 'pm.request.metadata',
      signature: 'pm.request.metadata: Record<string, string>',
      description: 'Metadata as a plain object. Assign a key to set an entry.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "pm.request.metadata['authorization'] = 'Bearer ' + pm.variables.get('TOKEN');",
      paths: ['pm.request.metadata'],
    },
    {
      id: 'pm.request.metadata.get',
      signature: 'pm.request.metadata.get(key) / set(key, value)',
      description: 'Case-insensitive lookup and set.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "if (!pm.request.metadata.get('x-tenant')) pm.request.metadata.set('x-tenant', 'acme');",
      paths: ['pm.request.metadata.get', 'pm.request.metadata.set'],
    },
    {
      id: 'pm.request.metadata.has',
      signature: 'pm.request.metadata.has(key): boolean / toObject()',
      description: 'Checks an entry exists. toObject() copies all metadata.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "if (!pm.request.metadata.has('x-request-id')) pm.request.metadata.set('x-request-id', crypto.randomUUID());\nconsole.log(pm.request.metadata.toObject());",
      paths: ['pm.request.metadata.has', 'pm.request.metadata.toObject'],
    },
    {
      id: 'pm.request.metadata.upsert',
      signature: 'pm.request.metadata.upsert({ key, value }) / add({ key, value }) / remove(key)',
      description: 'Same helpers as HTTP headers.',
      phases: PRE,
      protocols: GRPC,
      example: "pm.request.metadata.upsert({ key: 'x-request-id', value: crypto.randomUUID() });\npm.request.metadata.remove('x-debug');",
      paths: ['pm.request.metadata.upsert', 'pm.request.metadata.add', 'pm.request.metadata.remove'],
    },
  ],
};

const RESPONSE_SECTION: ScriptDictionarySection = {
  id: 'response',
  title: 'Response',
  description: 'pm.response is the response. Rewrite it in Before Response, test it in After Response.',
  entries: [
    {
      id: 'pm.response.code',
      signature: 'pm.response.code: number',
      description: 'Status code. For gRPC, 0 means OK.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "if (pm.response.code === 401) pm.environment.set('AUTH_TOKEN', '');",
      paths: ['pm.response', 'pm.response.code'],
    },
    {
      id: 'pm.response.status',
      signature: 'pm.response.status: string',
      description: 'Status text, e.g. "OK".',
      phases: RESPONSE,
      protocols: BOTH,
      example: "console.log(pm.response.code, pm.response.status);",
      paths: ['pm.response.status'],
    },
    {
      id: 'pm.response.responseTime',
      signature: 'pm.response.responseTime: number',
      description: 'Latency in milliseconds.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('fast', () => pm.expect(pm.response.responseTime).to.be.below(500));",
      paths: ['pm.response.responseTime'],
    },
    {
      id: 'pm.response.responseSize',
      signature: 'pm.response.responseSize: number',
      description: 'Body size in bytes.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('small payload', () => pm.expect(pm.response.responseSize).to.be.below(1024 * 1024));",
      paths: ['pm.response.responseSize'],
    },
    {
      id: 'pm.response.headers',
      signature: 'pm.response.headers: Record<string, string>',
      description: 'Headers as a plain object. For gRPC this is the metadata, also at pm.response.metadata.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "const type = pm.response.headers['content-type'];",
      paths: ['pm.response.headers', 'pm.response.metadata'],
    },
    {
      id: 'pm.response.headers.get',
      signature: 'pm.response.headers.get(name: string): string | undefined',
      description: 'Case-insensitive header lookup.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "if (pm.response.headers.get('Content-Type')?.includes('json')) console.log(pm.response.json());",
      paths: ['pm.response.headers.get'],
    },
    {
      id: 'pm.response.headers.has',
      signature: 'pm.response.headers.has(name: string): boolean / toObject()',
      description: 'Checks a header exists. toObject() copies every header.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('has request id', () => pm.expect(pm.response.headers.has('x-request-id')).to.be.true);\nconsole.log(pm.response.headers.toObject());",
      paths: ['pm.response.headers.has', 'pm.response.headers.toObject'],
    },
    {
      id: 'pm.response.headers.upsert',
      signature: 'pm.response.headers.upsert({ key, value }) / set(name, value) / add({ key, value }) / remove(name)',
      description: 'Rewrites response headers before the viewer and After Response see them.',
      phases: BEFORE_RESPONSE,
      protocols: BOTH,
      example: "pm.response.headers.upsert({ key: 'x-rewritten', value: 'true' });\npm.response.headers.remove('set-cookie');",
      paths: ['pm.response.headers.upsert', 'pm.response.headers.set', 'pm.response.headers.add', 'pm.response.headers.remove'],
    },
    {
      id: 'pm.response.text',
      signature: 'pm.response.text(): string',
      description: 'Body as text.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('mentions id', () => pm.expect(pm.response.text()).to.include('\"id\"'));",
      paths: ['pm.response.text'],
    },
    {
      id: 'pm.response.json',
      signature: 'pm.response.json(): any',
      description: 'Body parsed as JSON. Throws when the body is not JSON.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "const data = pm.response.json();\npm.environment.set('USER_ID', data.id);",
      paths: ['pm.response.json'],
    },
    {
      id: 'pm.response.body',
      signature: 'pm.response.body = string | object',
      description: 'The body. Assign it in Before Response to change what the viewer and After Response see.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "const data = pm.response.json();\ndata.items = data.items.filter((i) => i.active);\npm.response.body = data;",
      paths: ['pm.response.body'],
    },
    {
      id: 'pm.response.setBody',
      signature: 'pm.response.setBody(body: string | object): void',
      description: 'Same as assigning pm.response.body.',
      phases: BEFORE_RESPONSE,
      protocols: BOTH,
      example: "pm.response.setBody({ unwrapped: pm.response.json().data });",
      paths: ['pm.response.setBody'],
    },
    {
      id: 'pm.response.to.have.status',
      signature: 'pm.response.to.have.status(expected: number | string)',
      description: 'Asserts the status code or status text. Use it inside pm.test.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('created', () => {\n  pm.response.to.have.status(201);\n  pm.response.to.not.have.status('Internal Server Error');\n});",
      paths: ['pm.response.to', 'pm.response.to.have', 'pm.response.to.be', 'pm.response.to.not', 'pm.response.to.status'],
    },
  ],
};

const TESTS: ScriptDictionarySection = {
  id: 'tests',
  title: 'Tests',
  description: 'pm.test names a check. pm.expect asserts inside it, Chai style.',
  entries: [
    {
      id: 'pm.test',
      signature: 'pm.test(name: string, fn: () => void | Promise<void>): void',
      description: 'Runs fn as a named test. It fails on the first failed assertion.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.test('status is 200', () => {\n  pm.expect(pm.response.code).to.equal(200);\n});",
      paths: ['pm.test'],
    },
    {
      id: 'pm.expect',
      signature: 'pm.expect(value: any)',
      description: 'Starts an assertion chain.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.json().items).to.be.an('array');",
      paths: ['pm.expect'],
    },
    {
      id: 'expect.chains',
      signature: '.to .be .been .is .that .which .and .has .have .with .at .of .same .does .still',
      description: 'Words for readability. They do nothing.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.name).to.be.a('string').and.include('Ada');",
      paths: ['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'does', 'still'].map(
        (w) => `pm.expect().${w}`
      ),
    },
    {
      id: 'expect.not',
      signature: '.not',
      description: 'Negates the next assertion.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.error).to.not.equal('forbidden');",
      paths: ['pm.expect().not'],
    },
    {
      id: 'expect.deep',
      signature: '.deep',
      description: 'Makes equal, include and property compare deeply.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.tags).to.deep.include({ id: 1 });",
      paths: ['pm.expect().deep'],
    },
    {
      id: 'expect.true',
      signature: '.true / .false',
      description: 'Value is exactly true or false.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.success).to.be.true;",
      paths: ['pm.expect().true', 'pm.expect().false'],
    },
    {
      id: 'expect.equal',
      signature: '.equal(expected) / .equals / .eq',
      description: 'Strict equality (===).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.code).to.equal(200);",
      paths: ['pm.expect().equal'],
    },
    {
      id: 'expect.eql',
      signature: '.eql(expected) / .eqls',
      description: 'Deep equality.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.roles).to.eql(['admin', 'user']);",
      paths: ['pm.expect().eql'],
    },
    {
      id: 'expect.include',
      signature: '.include(needle) / .includes / .contain / .contains',
      description: 'String, array or object contains the value.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.text()).to.include('success');\npm.expect(body).to.include({ status: 'active' });",
      paths: ['pm.expect().include', 'pm.expect().contain'],
    },
    {
      id: 'expect.property',
      signature: '.property(name: string, value?: any)',
      description: 'Has the property, optionally with that value.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body).to.have.property('id');\npm.expect(body).to.have.property('status', 'active');",
      paths: ['pm.expect().property'],
    },
    {
      id: 'expect.above',
      signature: '.above(n: number) / .below(n: number)',
      description: 'Number is greater or less than n.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.items.length).to.be.above(0);",
      paths: ['pm.expect().above', 'pm.expect().below'],
    },
    {
      id: 'expect.a',
      signature: ".a(type: string) / .an(type: string)",
      description: "Type check: 'string', 'number', 'boolean', 'object', 'array', 'null' or 'undefined'.",
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body).to.be.an('object');\npm.expect(body.items).to.be.an('array');",
      paths: ['pm.expect().a', 'pm.expect().an'],
    },
    {
      id: 'expect.oneOf',
      signature: '.oneOf(list: any[])',
      description: 'Value is one of the list items.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.code).to.be.oneOf([200, 201, 204]);",
      paths: ['pm.expect().oneOf'],
    },
  ],
};

const WORKFLOW_SECTION: ScriptDictionarySection = {
  id: 'workflow',
  title: 'Workflow',
  description: 'Available only in workflow runs.',
  notes: [
    "Scripts tab: uncheck a script to skip it on that node.",
    'Workflow runs: get() resolves {{name}} references inside variable values; so does replaceIn() in request scripts.',
  ],
  entries: [
    {
      id: 'pm.workflow.variables.get',
      signature: 'pm.workflow.variables.get(key: string): string | undefined',
      description: 'Reads a workflow variable for this run. {{name}} references inside the value are resolved.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "const cursor = pm.workflow.variables.get('cursor');",
      paths: ['pm.workflow', 'pm.workflow.variables', 'pm.workflow.variables.get'],
    },
    {
      id: 'pm.workflow.variables.set',
      signature: 'pm.workflow.variables.set(key: string, value: any): void',
      description: 'Sets a workflow variable for the rest of the run.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "pm.workflow.variables.set('cursor', pm.response.json().next_cursor);",
      paths: ['pm.workflow.variables.set'],
    },
    {
      id: 'pm.workflow.variables.has',
      signature: 'pm.workflow.variables.has(key: string): boolean / toObject()',
      description: 'Checks a variable exists. toObject() copies all of them.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "if (!pm.workflow.variables.has('cursor')) console.log(pm.workflow.variables.toObject());",
      paths: ['pm.workflow.variables.has', 'pm.workflow.variables.toObject'],
    },
    {
      id: 'pm.workflow.input',
      signature: 'pm.workflow.input.json() / .get(path, default?) / .text()',
      description: "Custom Display: output of the connected node. get reads a path such as 'items[0].id'.",
      phases: WORKFLOW,
      protocols: BOTH,
      example: "const user = pm.workflow.input.get('data.user', {});\nconsole.log(pm.workflow.input.text().length);",
      paths: ['pm.workflow.input', 'pm.workflow.input.json', 'pm.workflow.input.get', 'pm.workflow.input.text'],
    },
    {
      id: 'pm.workflow.display',
      signature: 'pm.workflow.display.show(label: string, value: any) / .clear()',
      description: 'Custom Display: adds a "label : value" row. clear() removes the rows.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "pm.workflow.display.show('User', pm.workflow.input.get('data.user.name'));\npm.workflow.display.show('Total', pm.workflow.input.get('data.total', 0));",
      paths: ['pm.workflow.display', 'pm.workflow.display.show', 'pm.workflow.display.clear'],
    },
    {
      id: 'evaluate.bindings',
      signature: 'request / prev / nodes',
      description: 'Evaluate and Display: request is the previous output, nodes holds every node output by id.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "pm.test('previous call ok', () => {\n  pm.expect(request.http.status).to.equal(200);\n});\nconsole.log(Object.keys(nodes));",
      paths: [
        'prev',
        'nodes',
        'request.status',
        'request.status_text',
        'request.headers',
        'request.body',
        'request.body_text',
        'request.fix',
      ],
    },
    {
      id: 'evaluate.http',
      signature: 'request.http: { status, statusText, headers, body, bodyText, responseTime }',
      description: 'Evaluate and Display: HTTP view of the previous output.',
      phases: WORKFLOW,
      protocols: HTTP,
      example: "const { status, body } = request.http;\npm.expect(body.items).to.be.an('array');",
      paths: [
        'request.http',
        'request.http.status',
        'request.http.statusText',
        'request.http.headers',
        'request.http.body',
        'request.http.bodyText',
        'request.http.responseTime',
      ],
    },
    {
      id: 'evaluate.grpc',
      signature: 'request.grpc: { status, statusMessage, metadata, body, responseTime }',
      description: 'Evaluate and Display: gRPC view of the previous output.',
      phases: WORKFLOW,
      protocols: GRPC,
      example: "pm.expect(request.grpc.status).to.equal(0);",
      paths: [
        'request.grpc',
        'request.grpc.status',
        'request.grpc.statusMessage',
        'request.grpc.metadata',
        'request.grpc.body',
        'request.grpc.responseTime',
      ],
    },
    {
      id: 'evaluate.expect',
      signature: 'pm.expect(v).to.[not.] equal / eql / include / be.* / have.{ property, lengthOf }',
      description: 'Evaluate nodes: a fixed assertion set where true(), false(), ok(), null() and undefined() are calls.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "pm.test('has items', () => {\n  pm.expect(request.body.items).to.have.lengthOf(3);\n  pm.expect(request.body.ok).to.be.true();\n});",
      paths: [
        'pm.expect().to',
        'pm.expect().to.not',
        'pm.expect().to.equal',
        'pm.expect().to.eql',
        'pm.expect().to.include',
        'pm.expect().to.be',
        'pm.expect().to.be.equal',
        'pm.expect().to.be.true',
        'pm.expect().to.be.false',
        'pm.expect().to.be.ok',
        'pm.expect().to.be.null',
        'pm.expect().to.be.undefined',
        'pm.expect().to.be.above',
        'pm.expect().to.be.below',
        'pm.expect().to.be.a',
        'pm.expect().to.be.an',
        'pm.expect().to.have',
        'pm.expect().to.have.property',
        'pm.expect().to.have.lengthOf',
      ],
    },
  ],
};

const RECIPES: ScriptDictionarySection = {
  id: 'recipes',
  title: 'Examples',
  description: 'Complete scripts to copy and adapt.',
  entries: [
    {
      id: 'recipe.pre.auth',
      kind: 'recipe',
      signature: 'Pre Request: bearer token, trace id and versioned URL',
      description: 'Adds auth and tracing headers and switches the API version.',
      phases: ['pre'],
      protocols: HTTP,
      example: "const token = pm.variables.get('AUTH_TOKEN');\nif (token) {\n  pm.request.headers.upsert({ key: 'Authorization', value: `Bearer ${token}` });\n}\npm.request.headers.upsert({ key: 'X-Trace-Id', value: crypto.randomUUID() });\npm.request.url = String(pm.request.url).replace('/v1/', '/v2/');",
      paths: [],
    },
    {
      id: 'recipe.pre.body',
      kind: 'recipe',
      signature: 'Pre Request: stamp the JSON body',
      description: 'Adds fields to the JSON body.',
      phases: ['pre'],
      protocols: HTTP,
      example: "const body = JSON.parse(pm.request.body.raw || '{}');\nbody.requestId = crypto.randomUUID();\nbody.sentAt = new Date().toISOString();\npm.request.body.update({\n  mode: 'raw',\n  raw: JSON.stringify(body),\n  options: { raw: { language: 'json' } },\n});",
      paths: [],
    },
    {
      id: 'recipe.pre.grpc',
      kind: 'recipe',
      signature: 'Pre Request (gRPC): metadata and payload',
      description: 'Adds auth metadata and fills payload fields from variables.',
      phases: ['pre'],
      protocols: GRPC,
      example: "pm.request.metadata.upsert({ key: 'authorization', value: 'Bearer ' + pm.variables.get('TOKEN') });\npm.request.payload = {\n  ...pm.request.payload,\n  tenant_id: pm.variables.get('TENANT_ID'),\n  page_size: 100,\n};",
      paths: [],
    },
    {
      id: 'recipe.before.unwrap',
      kind: 'recipe',
      signature: 'Before Response: unwrap an envelope and redact secrets',
      description: 'Keeps only the data field and hides the token.',
      phases: ['before-response'],
      protocols: BOTH,
      example: "const envelope = pm.response.json();\npm.test('envelope ok', () => pm.expect(envelope.ok).to.be.true);\nconst data = envelope.data ?? {};\nif (data.accessToken) {\n  pm.environment.set('AUTH_TOKEN', data.accessToken);\n  data.accessToken = '***';\n}\npm.response.setBody(data);\npm.response.headers.upsert({ key: 'x-unwrapped', value: 'true' });",
      paths: [],
    },
    {
      id: 'recipe.after.tests',
      kind: 'recipe',
      signature: 'After Response: status, latency and shape tests',
      description: 'Tests a JSON list endpoint and saves the first id.',
      phases: ['after-response'],
      protocols: HTTP,
      example: "pm.test('status is 200', () => pm.response.to.have.status(200));\npm.test('under 500 ms', () => pm.expect(pm.response.responseTime).to.be.below(500));\nconst body = pm.response.json();\npm.test('items is a non-empty array', () => {\n  pm.expect(body.items).to.be.an('array');\n  pm.expect(body.items.length).to.be.above(0);\n  pm.expect(body.items[0]).to.have.property('id');\n});\npm.environment.set('FIRST_ID', body.items[0]?.id);",
      paths: [],
    },
    {
      id: 'recipe.after.grpc',
      kind: 'recipe',
      signature: 'After Response (gRPC): status and message checks',
      description: 'Checks the status and saves the session token.',
      phases: ['after-response'],
      protocols: GRPC,
      example: "pm.test('status OK', () => pm.expect(pm.response.code).to.equal(0));\nconst msg = pm.response.json();\npm.test('has session', () => pm.expect(msg).to.have.property('session'));\npm.environment.set('SESSION', msg.session?.token);",
      paths: [],
    },
    {
      id: 'recipe.global.chain',
      kind: 'recipe',
      signature: 'Global scripts: collection signs, request adds detail',
      description: 'The collection script (priority 10) runs first; the request script sees its header.',
      phases: ['pre'],
      protocols: HTTP,
      example: "// Collection Pre Request script, priority 10\npm.request.headers.upsert({ key: 'X-Client', value: 'api-lab' });\npm.variables.set('SENT_AT', Date.now());\n\n// Request Pre Request script, runs next\nconsole.log(pm.request.headers.get('X-Client'), pm.variables.get('SENT_AT'));",
      paths: [],
    },
    {
      id: 'recipe.workflow.paginate',
      kind: 'recipe',
      signature: 'Workflow: carry a cursor between nodes',
      description: 'Node A saves the next cursor; node B adds it to its query.',
      phases: ['workflow'],
      protocols: HTTP,
      example: "// Node A, After Response\nconst page = pm.response.json();\npm.workflow.variables.set('cursor', page.next_cursor ?? '');\n\n// Node B, Pre Request\nconst cursor = pm.workflow.variables.get('cursor');\nif (cursor) pm.request.url.query.upsert({ key: 'cursor', value: cursor });",
      paths: [],
    },
  ],
};

const WEB_APIS: ScriptDictionarySection = {
  id: 'web-apis',
  title: 'Web APIs',
  description: 'Standard browser APIs you can call from any script.',
  entries: [
    {
      id: 'web.crypto.subtle',
      signature: 'crypto.subtle',
      description: 'Web Crypto for AES, RSA, ECDSA, HMAC and SHA hashing. Every method returns a Promise.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: [
        "const key = await crypto.subtle.importKey(",
        "  'raw', new TextEncoder().encode(pm.environment.get('HMAC_SECRET')),",
        "  { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']",
        ");",
        "const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(pm.request.body.raw || ''));",
        "const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');",
        "pm.request.headers.upsert({ key: 'x-signature', value: hex });",
      ].join('\n'),
      paths: ['crypto.subtle'],
    },
    {
      id: 'web.crypto.random',
      signature: 'crypto.getRandomValues(typedArray) / crypto.randomUUID(): string',
      description: 'Secure random bytes, or a random v4 UUID.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const iv = crypto.getRandomValues(new Uint8Array(12));\npm.request.headers.upsert({ key: 'x-request-id', value: crypto.randomUUID() });",
      paths: ['crypto.getRandomValues', 'crypto.randomUUID'],
    },
    {
      id: 'web.text-encoding',
      signature: 'new TextEncoder().encode(text): Uint8Array / new TextDecoder().decode(bytes): string',
      description: 'Converts between strings and UTF-8 bytes.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const bytes = new TextEncoder().encode('héllo');\nconst text = new TextDecoder().decode(bytes);",
      paths: ['TextEncoder', 'TextDecoder'],
    },
    {
      id: 'web.base64',
      signature: 'btoa(binaryString): string / atob(base64): string',
      description: 'Base64 encode and decode.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: [
        "const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));",
        "const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));",
        "pm.request.headers.upsert({ key: 'authorization', value: 'Basic ' + btoa('user:' + pm.variables.get('PASSWORD')) });",
      ].join('\n'),
      paths: ['btoa', 'atob'],
    },
    {
      id: 'web.json-date',
      signature: 'JSON.parse / JSON.stringify, Date, Math, Promise, encodeURIComponent, setTimeout',
      description: 'Standard JavaScript built-ins.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const body = JSON.parse(pm.request.body.raw || '{}');\nbody.sentAt = new Date().toISOString();\npm.request.body = JSON.stringify(body);",
      paths: ['JSON', 'Date'],
    },
  ],
};

const ENCRYPTED_PAYLOADS: ScriptDictionarySection = {
  id: 'recipe-encrypted-payloads',
  title: 'Encrypted payloads',
  description: 'Example AES-GCM body encryption and HMAC query signing. Adapt it to your server.',
  notes: [
    'Setup: ENCRYPTION_KEY is 32 random bytes in base64. SIGNING_SECRET is the HMAC secret.',
    'Helpers: scripts cannot import, so share helpers and keys through pm.context.',
    'Encrypt last: use a Pre Request priority (e.g. -100). Negative priorities are allowed.',
    'Decrypt first: use a Before Response priority (e.g. 100).',
  ],
  entries: [
    {
      id: 'recipe.encrypt.pre',
      kind: 'recipe',
      signature: 'Pre Request: encrypt body (AES-GCM, shared key)',
      description: 'Replaces a raw body with an { iv, data } envelope. Form bodies pass through.',
      phases: ['pre'],
      protocols: HTTP,
      example: "// EXAMPLE scheme: adapt the key handling and wire format to your own API.\n// Collection Pre Request script, priority -100: runs LAST, after other scripts changed the body.\n// Scripts cannot use import / export, so the key and helpers are cached in pm.context\n// for every later script of this send (Before Response decrypts with them).\nif (!pm.context.envelope) {\n  const toBase64 = (bytes) => {\n    let bin = '';\n    for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);\n    return btoa(bin);\n  };\n  const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));\n\n  const keyText = pm.environment.get('ENCRYPTION_KEY');\n  if (!keyText) throw new Error('Set ENCRYPTION_KEY (32 random bytes, standard base64) in the environment');\n  const keyBytes = fromBase64(keyText);\n  if (keyBytes.length !== 32) throw new Error('ENCRYPTION_KEY must decode to 32 bytes (AES-256)');\n  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);\n\n  const encrypt = async (plaintext) => {\n    const iv = crypto.getRandomValues(new Uint8Array(12));\n    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));\n    return { iv: toBase64(iv), data: toBase64(data) };\n  };\n  const decrypt = async ({ iv, data }) => {\n    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, fromBase64(data));\n    return new TextDecoder().decode(plain);\n  };\n\n  pm.context.envelope = { key, toBase64, fromBase64, encrypt, decrypt };\n}\n\n// Only raw bodies (JSON, text, ...) are encrypted; form, file and empty bodies pass through.\nconst raw = pm.request.body.mode === 'raw' ? pm.request.body.raw || '' : '';\nif (raw) {\n  // Resolve {{variables}} first: they are otherwise substituted at send time, after encryption.\n  const envelope = await pm.context.envelope.encrypt(pm.variables.replaceIn(raw));\n  pm.request.body.update({\n    mode: 'raw',\n    raw: JSON.stringify(envelope), // { \"iv\": \"<base64>\", \"data\": \"<base64>\" }\n    options: { raw: { language: 'json' } },\n  });\n  pm.request.headers.upsert({ key: 'content-type', value: 'application/json' });\n  pm.request.headers.upsert({ key: 'X-Payload-Format', value: 'envelope-v1' });\n}",
      paths: [],
    },
    {
      id: 'recipe.encrypt.before',
      kind: 'recipe',
      signature: 'Before Response: decrypt response',
      description: 'Decrypts { iv, data } JSON responses. Anything else passes through.',
      phases: ['before-response'],
      protocols: HTTP,
      example: "// EXAMPLE scheme (pairs with \"Encrypt body\"): decrypts { \"iv\", \"data\" } envelopes.\n// Collection Before Response script, priority 100: runs FIRST, so every later script,\n// the viewer and After Response see the decrypted JSON. Anything else passes through.\nlet body = null;\ntry {\n  body = pm.response.text() ? pm.response.json() : null; // empty / 204 -> null\n} catch {\n  body = null; // not JSON: leave it alone\n}\n\nif (body && typeof body.iv === 'string' && typeof body.data === 'string') {\n  const envelope = pm.context.envelope;\n  if (!envelope) throw new Error('No key in pm.context: did the \"Encrypt body\" Pre Request script run?');\n  const plain = await envelope.decrypt(body);\n  pm.response.setBody(JSON.parse(plain));\n}",
      paths: [],
    },
    {
      id: 'recipe.sign.query',
      kind: 'recipe',
      signature: 'Pre Request: sign query string (HMAC-SHA256)',
      description: 'Adds ts, then signs the sorted query with SIGNING_SECRET as sig.',
      phases: ['pre'],
      protocols: HTTP,
      example: "// EXAMPLE scheme: adapt the canonical string and parameter names to your own API.\n// Pre Request (collection priority -100, or the request script): signs the final query string.\nconst secret = pm.environment.get('SIGNING_SECRET');\nif (!secret) throw new Error('Set SIGNING_SECRET in the environment');\n\npm.request.url.query.upsert({ key: 'ts', value: String(Date.now()) });\npm.request.url.query.remove('sig'); // never sign an old signature\n\n// Canonical form: enabled params with {{variables}} resolved, sorted by key, URL-encoded.\nconst canonical = pm.request.url.query\n  .all()\n  .map(({ key, value }) => [pm.variables.replaceIn(key), pm.variables.replaceIn(value ?? '')])\n  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))\n  .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)\n  .join('&');\n\nconst hmacKey = await crypto.subtle.importKey(\n  'raw',\n  new TextEncoder().encode(secret),\n  { name: 'HMAC', hash: 'SHA-256' },\n  false,\n  ['sign']\n);\nconst mac = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical));\nconst sig = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');\npm.request.url.query.add({ key: 'sig', value: sig });",
      paths: [],
    },
    {
      id: 'recipe.encrypt.after',
      kind: 'recipe',
      signature: 'After Response: test the decrypted response',
      description: 'Tests the decrypted JSON like any other response.',
      phases: ['after-response'],
      protocols: HTTP,
      example: "// After Response: pm.response is already decrypted, so test it like any JSON response.\npm.test('status is 200', () => pm.response.to.have.status(200));\n\nconst data = pm.response.json();\npm.test('decrypted body is a JSON object with an id', () => {\n  pm.expect(data).to.be.an('object');\n  pm.expect(data).to.have.property('id');\n});\n\npm.environment.set('LAST_ID', data.id);",
      paths: [],
    },
    {
      id: 'recipe.encrypt.global',
      kind: 'recipe',
      signature: 'Global scripts: where the crypto scripts go',
      description: 'Which collection script holds each part, and its priority.',
      phases: ['pre', 'before-response'],
      protocols: HTTP,
      example: "// Collection (or folder) settings -> Scripts\n//\n// Pre Request, priority -100 (runs LAST: other Pre Request scripts may still change the\n// body and query, and encryption / signing must see the final values):\n//   <Encrypt body>  and / or  <Sign query string>\n//\n// Before Response, priority 100 (runs FIRST: every later Before Response script and all\n// After Response scripts see the decrypted JSON):\n//   <Decrypt response>\n//\n// Request scripts keep the default priority 0 and work on plaintext in both directions.\n// Negative priorities are allowed. There is one script per phase and level, so the helpers\n// live in the -100 script and reach later scripts through pm.context.",
      paths: [],
    },
  ],
};

export const SCRIPT_DICTIONARY: readonly ScriptDictionarySection[] = [
  BASICS,
  VARIABLES,
  REQUEST_SECTION,
  RESPONSE_SECTION,
  TESTS,
  WORKFLOW_SECTION,
  WEB_APIS,
  RECIPES,
  ENCRYPTED_PAYLOADS,
];

/** Readability caps enforced by `scriptDictionary.test.ts`. */
export const SCRIPT_DICTIONARY_LIMITS = { description: 120, note: 120 } as const;

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export interface ScriptDictionaryFilter {
  query?: string;
  protocol?: ScriptProtocol | 'all';
}

function entryHaystack(entry: ScriptDictionaryEntry): string {
  return [entry.signature, entry.description, entry.example, ...entry.paths].join('\n').toLowerCase();
}

function queryTerms(query: string | undefined): string[] {
  return (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether `entry` passes the protocol and (all-terms, case-insensitive) text filter. */
export function matchesScriptDictionaryEntry(entry: ScriptDictionaryEntry, filter: ScriptDictionaryFilter): boolean {
  if (filter.protocol && filter.protocol !== 'all' && !entry.protocols.includes(filter.protocol)) return false;
  const terms = queryTerms(filter.query);
  if (terms.length === 0) return true;
  const haystack = entryHaystack(entry);
  return terms.every((t) => haystack.includes(t));
}

/**
 * Sections with only the matching entries. Notes-only sections (Basics) are kept
 * when there is no text query or their prose matches it; other empty sections are dropped.
 */
export function filterScriptDictionary(
  filter: ScriptDictionaryFilter,
  sections: readonly ScriptDictionarySection[] = SCRIPT_DICTIONARY
): ScriptDictionarySection[] {
  const terms = queryTerms(filter.query);
  const out: ScriptDictionarySection[] = [];
  for (const section of sections) {
    const entries = section.entries.filter((e) => matchesScriptDictionaryEntry(e, filter));
    if (entries.length > 0) {
      out.push({ ...section, entries });
      continue;
    }
    if (section.entries.length === 0 && section.notes?.length) {
      const prose = [section.title, section.description, ...section.notes].join('\n').toLowerCase();
      if (terms.every((t) => prose.includes(t))) out.push(section);
    }
  }
  return out;
}

/** Every entry, flattened in display order. */
export function allScriptDictionaryEntries(
  sections: readonly ScriptDictionarySection[] = SCRIPT_DICTIONARY
): ScriptDictionaryEntry[] {
  return sections.flatMap((s) => s.entries);
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Longest backtick run in `text` + 1 (min 3), so fences never break on examples containing ```. */
function fenceFor(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, r) => Math.max(max, r.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Inline code span that survives backticks inside `text`. */
function inlineCode(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, r) => Math.max(max, r.length), 0);
  const ticks = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

export function formatScriptPhases(phases: readonly ScriptPhase[]): string {
  return SCRIPT_PHASES.filter((p) => phases.includes(p)).map((p) => SCRIPT_PHASE_LABELS[p]).join(', ');
}

export function formatScriptProtocols(protocols: readonly ScriptProtocol[]): string {
  return SCRIPT_PROTOCOLS.filter((p) => protocols.includes(p)).map((p) => SCRIPT_PROTOCOL_LABELS[p]).join(', ');
}

/** Short name for the method index: the signature up to its first space, paren, colon or `=`. */
export function scriptDictionaryEntryLabel(entry: Pick<ScriptDictionaryEntry, 'signature' | 'kind'>): string {
  if (entry.kind === 'recipe') return entry.signature;
  return /^[^\s(:=]+/.exec(entry.signature)?.[0] ?? entry.signature;
}

/** Phase / protocol line for the panel; parts covering everything are omitted ('' when universal). */
export function formatScriptScope(entry: Pick<ScriptDictionaryEntry, 'phases' | 'protocols'>): string {
  const parts: string[] = [];
  if (!SCRIPT_PHASES.every((p) => entry.phases.includes(p))) parts.push(formatScriptPhases(entry.phases));
  if (!SCRIPT_PROTOCOLS.every((p) => entry.protocols.includes(p))) parts.push(formatScriptProtocols(entry.protocols));
  return parts.join(' · ');
}

export function scriptDictionaryEntryToMarkdown(entry: ScriptDictionaryEntry, headingLevel = 3): string {
  const hashes = '#'.repeat(headingLevel);
  const title = entry.kind === 'recipe' ? entry.signature : inlineCode(entry.signature);
  const fence = fenceFor(entry.example);
  const lines = [
    `${hashes} ${title}`,
    '',
    `Phases: ${formatScriptPhases(entry.phases)}. Protocols: ${formatScriptProtocols(entry.protocols)}.`,
    '',
    entry.description,
  ];
  if (entry.example.trim()) {
    lines.push('', `${fence}js`, entry.example, fence);
  }
  return lines.join('\n');
}

export function scriptDictionarySectionToMarkdown(section: ScriptDictionarySection, headingLevel = 2): string {
  const parts = [`${'#'.repeat(headingLevel)} ${section.title}`, '', section.description];
  if (section.notes?.length) {
    parts.push('', ...section.notes.map((n) => (/^\d+\.\s/.test(n) ? n : `- ${n}`)));
  }
  for (const entry of section.entries) {
    parts.push('', scriptDictionaryEntryToMarkdown(entry, headingLevel + 1));
  }
  return parts.join('\n');
}

export function scriptDictionaryToMarkdown(
  sections: readonly ScriptDictionarySection[] = SCRIPT_DICTIONARY
): string {
  const header = [
    '# API Lab Script Dictionary',
    '',
    'Reference of the `pm` scripting API available in API Lab request, collection / folder and workflow scripts. Scripts are JavaScript; top-level `await` is allowed.',
  ].join('\n');
  return [header, ...sections.map((s) => scriptDictionarySectionToMarkdown(s))].join('\n\n') + '\n';
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

/** Shortcut that toggles the dictionary while a script editor has focus: F1. */
export const SCRIPT_DICTIONARY_SHORTCUT_LABEL = 'F1';

export function isScriptDictionaryShortcut(e: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  return e.key === 'F1' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

/**
 * What F1 does: inside the open panel it closes it and returns focus to the button (the same
 * path as Escape, so the next F1 is still in scope); inside the editor it toggles; elsewhere
 * nothing.
 */
export function scriptDictionaryShortcutAction(focus: {
  inScope: boolean;
  inPanel: boolean;
}): 'close-and-refocus' | 'toggle' | null {
  if (focus.inPanel) return 'close-and-refocus';
  if (focus.inScope) return 'toggle';
  return null;
}
