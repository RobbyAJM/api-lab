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

const EXECUTION_ORDER: ScriptDictionarySection = {
  id: 'execution-order',
  title: 'Execution order',
  description: 'How scripts run around one send. Every phase is optional.',
  notes: [
    '1. Pre Request: runs before the request is sent. It can rewrite the method, URL, headers, body (gRPC: payload and metadata) and set variables. Overrides apply to this send only; the saved request never changes.',
    '2. The request is sent.',
    '3. Before Response: runs as soon as the response arrives, before the response viewer and After Response. It can rewrite the response body and headers (gRPC: body and metadata). pm.test / pm.expect work here.',
    '4. The response viewer shows the rewritten response. Its Raw toggle shows the response as received.',
    '5. After Response: runs last. pm.response is the rewritten response from Before Response. Use it for tests and to extract variables.',
    'Global scripts: a collection and any folder can define Pre Request, Before Response and After Response scripts. In each phase every script chains: the collection, every ancestor folder and the request itself all run, each one receiving the request / response and variables left by the previous one. Nothing runs twice.',
    'Priority: each script has a priority (default 0, negative values allowed); higher runs first. Ties run collection, then outer folder, then inner folder, then the request itself. Set the request\'s own priority next to its Scripts sub-tabs; the Execution order list there shows the resolved chain.',
    'Logs and tests are tagged with their source, e.g. [Collection: Payments] or [Folder: Orders]; the request\'s own lines read [Request] when other scripts share the chain.',
    'pm.context: one in-memory object shared by every script of a send (Pre Request, Before Response, After Response, across the whole global-script chain; per node execution in workflows). Never persisted.',
    'Workflows: HTTP and gRPC request nodes run the same chain. In a node\'s Scripts tab every script of the chain has a checkbox (checked by default); unchecked ones are skipped on that node only. The node\'s Inherit / Override / Append / Disable mode only decides what runs in the request slot (the endpoint script, the node script, both, or nothing); collection and folder scripts keep running unless unchecked.',
    'Errors: a script that throws stops the rest of its phase\'s chain; changes and variables set before the throw are kept and the error names its source. A Pre Request error stops the send: the request editors show the error instead of a response and nothing is sent, and a workflow node fails. A Before Response error drops that script\'s partial response rewrite.',
    'gRPC streams: the request editor runs the Pre Request and After Response chains (no Before Response); a workflow gRPC stream node runs the Pre Request chain only.',
    'Trust: collection and folder scripts run with your credentials. They can change the URL, headers and body of every request below them, including requests that carry inherited auth, so they decide where those credentials go. Only use scripts you trust.',
  ],
  entries: [],
};

const GLOBALS: ScriptDictionarySection = {
  id: 'globals',
  title: 'Globals and console',
  description: 'Names available at the top level of every script.',
  entries: [
    {
      id: 'pm',
      signature: 'pm',
      description: 'The script API: variables, environment, request, response, test, expect and (in workflows) workflow.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(Object.keys(pm));",
      paths: ['pm'],
    },
    {
      id: 'console',
      signature: 'console.log(...args) / console.warn(...args) / console.error(...args)',
      description: 'Writes a line to the script log. Objects are printed as JSON. warn and error prefix the line with [WARN] / [ERROR].',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log('token', pm.variables.get('TOKEN'));\nconsole.warn('slow response', pm.response.responseTime);\nconsole.error('missing id');",
      paths: ['console', 'console.log', 'console.warn', 'console.error'],
    },
    {
      id: 'variables-global',
      signature: 'variables: Record<string, string>',
      description: 'The merged variable map as a plain object. Direct writes (variables.X = "1") are saved as local variables, like pm.variables.set.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "variables.REQUEST_ID = String(Date.now());",
      paths: ['variables'],
    },
    {
      id: 'request-global',
      signature: 'request',
      description: 'The raw request context, the same object as pm.request (snake_case fields such as body_type, query_params). In Evaluate and Display scripts, `request` is the previous node output instead (see Workflow).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(request.method, request.url);",
      paths: ['request'],
    },
    {
      id: 'response-global',
      signature: 'response: { status_code, status_text, headers, body, response_time_ms }',
      description: 'The raw response context (gRPC: status_code, status_message, metadata, body). Prefer pm.response, which adds text(), json() and assertions.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "if (response.status_code >= 500) console.error(response.body);",
      paths: ['response', 'response.status_code', 'response.headers', 'response.body', 'response.response_time_ms'],
    },
  ],
};

const VARIABLES: ScriptDictionarySection = {
  id: 'variables',
  title: 'Variables and send context',
  description: 'Read and write variables. Both stores read the same merged map ({{name}} resolution); they differ in where writes are saved.',
  entries: [
    {
      id: 'pm.variables.get',
      signature: 'pm.variables.get(key: string): string | undefined',
      description: 'Reads a variable from the merged map (local, environment, collection, globals).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const token = pm.variables.get('TOKEN');",
      paths: ['pm.variables', 'pm.variables.get'],
    },
    {
      id: 'pm.variables.set',
      signature: 'pm.variables.set(key: string, value: any): void',
      description: 'Writes a local variable (stored as a string). Later scripts in the chain and {{key}} in this send see the new value.',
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
      description: 'Copy of every variable as a plain object.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "console.log(pm.variables.toObject());",
      paths: ['pm.variables.toObject'],
    },
    {
      id: 'pm.variables.replaceIn',
      signature: 'pm.variables.replaceIn(template: string): string',
      description: 'Returns the string with every {{name}} resolved from the merged variables (unknown names are left as is). Body variables are otherwise substituted only at send time, so call this before hashing, signing or encrypting a body.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const plain = pm.variables.replaceIn(pm.request.body.raw || '');\nconst url = pm.variables.replaceIn('{{BASE_URL}}/users/{{USER_ID}}');",
      paths: ['pm.variables.replaceIn'],
    },
    {
      id: 'pm.context',
      signature: 'pm.context: Record<string, any>',
      description: 'Per-send, in-memory object shared by every script of one send: Pre Request, Before Response and After Response, across the whole global-script chain (per node execution in workflows). Holds any value, including non-serializable ones such as a CryptoKey. Never persisted and never sent; use variables for strings that must outlive the send.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "// Pre Request\npm.context.startedAt = Date.now();\npm.context.aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);\n\n// After Response\nconsole.log('round trip', Date.now() - pm.context.startedAt, 'ms');",
      paths: ['pm.context'],
    },
    {
      id: 'pm.environment.get',
      signature: 'pm.environment.get(key: string): string | undefined',
      description: 'Reads a variable (same merged map as pm.variables.get).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const baseUrl = pm.environment.get('BASE_URL');",
      paths: ['pm.environment', 'pm.environment.get'],
    },
    {
      id: 'pm.environment.set',
      signature: 'pm.environment.set(key: string, value: any): void',
      description: 'Writes a variable and saves it to the active environment after the script runs.',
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
      description: 'Copy of every variable as a plain object.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const env = pm.environment.toObject();",
      paths: ['pm.environment.toObject'],
    },
    {
      id: 'pm.environment.replaceIn',
      signature: 'pm.environment.replaceIn(text: string): string',
      description: 'Same as pm.variables.replaceIn: resolves {{NAME}} placeholders with the current variables (unknown names are left as-is).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const url = pm.environment.replaceIn('{{BASE_URL}}/users/{{USER_ID}}');",
      paths: ['pm.environment.replaceIn'],
    },
  ],
};

const HTTP_REQUEST: ScriptDictionarySection = {
  id: 'request-http',
  title: 'Request (HTTP)',
  description: 'pm.request is the outgoing request. In Pre Request every field is writable; changes apply to this send only and never to the saved request. Later phases see the request that was sent.',
  entries: [
    {
      id: 'pm.request',
      signature: 'pm.request',
      description: 'The outgoing request (HTTP: method, url, headers, query_params, body, bodyType, auth).',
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
      signature: 'pm.request.url   // string-like: assign a string, String(pm.request.url), `${pm.request.url}`',
      description: 'Resolved request URL. Writable in Pre Request.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "pm.request.url = String(pm.request.url).replace('/v1/', '/v2/');\nconsole.log(`sending to ${pm.request.url}`);",
      paths: ['pm.request.url'],
    },
    {
      id: 'pm.request.url.query.read',
      signature: 'pm.request.url.query.all(): { key, value }[] / .get(key): string | undefined / .has(key): boolean / .toObject(): Record<string, string> / .count(): number / .each(fn)',
      description: 'Reads the enabled query parameters of the outgoing URL, in order. get returns the first value of a key; each calls fn({ key, value }, index) for every parameter.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (pm.request.url.query.has('page')) console.log(pm.request.url.query.get('page'));\npm.request.url.query.each(({ key, value }) => console.log(key, '=', value));",
      paths: ['pm.request.url.query', 'pm.request.url.query.all', 'pm.request.url.query.get', 'pm.request.url.query.has', 'pm.request.url.query.toObject', 'pm.request.url.query.count', 'pm.request.url.query.each'],
    },
    {
      id: 'pm.request.url.query.write',
      signature: 'pm.request.url.query.add({ key, value }) / .upsert({ key, value }) / .remove(key) / .clear()',
      description: 'Edits the query of this send: add appends (duplicates allowed), upsert replaces the first match or appends, remove deletes every match, clear removes all parameters. The URL string updates to match.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.url.query.upsert({ key: 'limit', value: '50' });\npm.request.url.query.remove('debug');\npm.request.url.query.add({ key: 'ts', value: String(Date.now()) });",
      paths: ['pm.request.url.query.add', 'pm.request.url.query.upsert', 'pm.request.url.query.remove', 'pm.request.url.query.clear'],
    },
    {
      id: 'pm.request.url.getQueryString',
      signature: 'pm.request.url.getQueryString(): string',
      description: "The encoded query string without the leading '?', e.g. 'page=1&limit=20' ('' when there is none).",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "console.log(pm.request.url.getQueryString());",
      paths: ['pm.request.url.getQueryString'],
    },
    {
      id: 'pm.request.url.getPath',
      signature: 'pm.request.url.getPath(): string',
      description: "The URL path without host and query, e.g. '/v1/orders'.",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (pm.request.url.getPath().startsWith('/admin')) pm.request.headers.upsert({ key: 'X-Admin', value: '1' });",
      paths: ['pm.request.url.getPath'],
    },
    {
      id: 'pm.request.query_params',
      signature: 'pm.request.query_params: [string, string][]',
      description: 'Query parameter pairs (raw context field). Prefer pm.request.url.query to read or change the query.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const page = pm.request.query_params.find(([k]) => k === 'page')?.[1];",
      paths: ['pm.request.query_params'],
    },
    {
      id: 'pm.request.auth',
      signature: 'pm.request.auth: object',
      description: 'Resolved auth configuration of the request (read it to branch on the auth type).',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "console.log(pm.request.auth?.type);",
      paths: ['pm.request.auth'],
    },
    {
      id: 'pm.request.bodyType',
      signature: "pm.request.bodyType: string   // also pm.request.body_type",
      description: "Body mode: 'json', 'raw', 'form', 'urlencoded', 'formdata', 'none', ... Writable in Pre Request. body.update(...) sets it for you.",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "if (pm.request.bodyType === 'json') console.log('JSON body');",
      paths: ['pm.request.bodyType', 'pm.request.body_type'],
    },
    {
      id: 'pm.request.body',
      signature: 'pm.request.body = string | object',
      description: 'Reads as the raw body string. Assigning a string replaces the raw body; assigning an object sends it as JSON.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "pm.request.body = { ...JSON.parse(pm.request.body.raw || '{}'), requestId: crypto.randomUUID() };",
      paths: ['pm.request.body'],
    },
    {
      id: 'pm.request.body.raw',
      signature: 'pm.request.body.raw: string / pm.request.body.mode: string',
      description: "Raw body text and body mode ('raw', 'urlencoded', 'formdata', 'none').",
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const payload = JSON.parse(pm.request.body.raw || '{}');\nconsole.log(pm.request.body.mode);",
      paths: ['pm.request.body.raw', 'pm.request.body.mode'],
    },
    {
      id: 'pm.request.body.urlencoded',
      signature: 'pm.request.body.urlencoded: { key, value }[] / pm.request.body.formdata: { key, value, type? }[]',
      description: 'Read-only views of a form body: urlencoded is filled when the body type is form, formdata when it is multipart; otherwise each is []. Use body.update() to change them.',
      phases: ALL_PHASES,
      protocols: HTTP,
      example: "const grant = pm.request.body.urlencoded.find((p) => p.key === 'grant_type');\nconsole.log(pm.request.body.formdata.map((f) => f.key));",
      paths: ['pm.request.body.urlencoded', 'pm.request.body.formdata'],
    },
    {
      id: 'pm.request.body.update',
      signature: "pm.request.body.update(string | { mode: 'raw', raw, options: { raw: { language } } } | { mode: 'urlencoded', urlencoded: [{ key, value }] } | { mode: 'formdata', formdata: [{ key, value, type? }] })",
      description: "Replaces the body and its mode in one call. A plain string is a raw body. language is 'json', 'text', 'xml', ...",
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.body.update({\n  mode: 'raw',\n  raw: JSON.stringify({ user: pm.variables.get('USER') }),\n  options: { raw: { language: 'json' } },\n});\n\npm.request.body.update({\n  mode: 'urlencoded',\n  urlencoded: [{ key: 'grant_type', value: 'client_credentials' }],\n});",
      paths: ['pm.request.body.update'],
    },
    {
      id: 'pm.request.headers',
      signature: "pm.request.headers: Record<string, string>   // pm.request.headers['X-Name'] = 'v'",
      description: 'Request headers as a plain object. Assigning a key sets the header (values are stringified).',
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
      signature: 'pm.request.headers.has(name: string): boolean / toObject(): Record<string, string>',
      description: 'Case-insensitive presence check, and a plain copy of every header.',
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
      description: 'Updates the header when present (case-insensitive), otherwise adds it.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.upsert({ key: 'X-Trace-Id', value: crypto.randomUUID() });",
      paths: ['pm.request.headers.upsert'],
    },
    {
      id: 'pm.request.headers.add',
      signature: 'pm.request.headers.add({ key: string, value: any }) / add(name, value)',
      description: 'Adds a header. The (name, value) form is kept for older scripts.',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.add({ key: 'Accept', value: 'application/json' });",
      paths: ['pm.request.headers.add'],
    },
    {
      id: 'pm.request.headers.remove',
      signature: 'pm.request.headers.remove(name: string): void',
      description: 'Removes a header (case-insensitive).',
      phases: PRE,
      protocols: HTTP,
      example: "pm.request.headers.remove('Cookie');",
      paths: ['pm.request.headers.remove'],
    },
  ],
};

const GRPC_REQUEST: ScriptDictionarySection = {
  id: 'request-grpc',
  title: 'Request (gRPC)',
  description: 'gRPC fields of pm.request. Payload and metadata are writable in Pre Request; overrides apply to this call only.',
  entries: [
    {
      id: 'pm.request.server_address',
      signature: 'pm.request.server_address: string / pm.request.service: string / pm.request.method: string',
      description: 'Target address, fully qualified service name and method name.',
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
      signature: 'pm.request.payload: object   // alias pm.request.body',
      description: 'Request message. Mutate fields or assign a new object in Pre Request.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "pm.request.payload.client_id = 'client_' + Date.now();\npm.request.payload = { ...pm.request.payload, page_size: 50 };",
      paths: ['pm.request.payload'],
    },
    {
      id: 'pm.request.metadata',
      signature: "pm.request.metadata: Record<string, string>   // pm.request.metadata['key'] = 'v'",
      description: 'Request metadata as a plain object. Assigning a key sets the entry.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "pm.request.metadata['authorization'] = 'Bearer ' + pm.variables.get('TOKEN');",
      paths: ['pm.request.metadata'],
    },
    {
      id: 'pm.request.metadata.get',
      signature: 'pm.request.metadata.get(key: string): string | undefined / set(key, value)',
      description: 'Case-insensitive lookup and set.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "if (!pm.request.metadata.get('x-tenant')) pm.request.metadata.set('x-tenant', 'acme');",
      paths: ['pm.request.metadata.get', 'pm.request.metadata.set'],
    },
    {
      id: 'pm.request.metadata.has',
      signature: 'pm.request.metadata.has(key: string): boolean / toObject(): Record<string, string>',
      description: 'Case-insensitive presence check, and a plain copy of every metadata entry.',
      phases: ALL_PHASES,
      protocols: GRPC,
      example: "if (!pm.request.metadata.has('x-request-id')) pm.request.metadata.set('x-request-id', crypto.randomUUID());\nconsole.log(pm.request.metadata.toObject());",
      paths: ['pm.request.metadata.has', 'pm.request.metadata.toObject'],
    },
    {
      id: 'pm.request.metadata.upsert',
      signature: 'pm.request.metadata.upsert({ key, value }) / add({ key, value }) / remove(key)',
      description: 'Same helpers as HTTP headers: upsert updates or adds, add adds, remove deletes (case-insensitive).',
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
  description: 'pm.response is the response being processed. Writable in Before Response; After Response sees the rewritten response. For gRPC, headers are the response metadata and code is the gRPC status code (0 = OK).',
  entries: [
    {
      id: 'pm.response.code',
      signature: 'pm.response.code: number',
      description: 'HTTP status code (gRPC status code).',
      phases: RESPONSE,
      protocols: BOTH,
      example: "if (pm.response.code === 401) pm.environment.set('AUTH_TOKEN', '');",
      paths: ['pm.response', 'pm.response.code'],
    },
    {
      id: 'pm.response.status',
      signature: 'pm.response.status: string',
      description: 'Status text, e.g. "OK" (gRPC status message).',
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
      description: 'Body size in bytes. After a Before Response script rewrites the body, this is the size of the rewritten body.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('small payload', () => pm.expect(pm.response.responseSize).to.be.below(1024 * 1024));",
      paths: ['pm.response.responseSize'],
    },
    {
      id: 'pm.response.headers',
      signature: "pm.response.headers: Record<string, string>   // alias pm.response.metadata",
      description: 'Response headers (gRPC: response metadata) as a plain object; pm.response.metadata is the same object. Assigning a key in Before Response rewrites the header.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "const type = pm.response.headers['content-type'];",
      paths: ['pm.response.headers', 'pm.response.metadata'],
    },
    {
      id: 'pm.response.headers.get',
      signature: 'pm.response.headers.get(name: string): string | undefined',
      description: 'Case-insensitive response header lookup (gRPC: metadata).',
      phases: RESPONSE,
      protocols: BOTH,
      example: "if (pm.response.headers.get('Content-Type')?.includes('json')) console.log(pm.response.json());",
      paths: ['pm.response.headers.get'],
    },
    {
      id: 'pm.response.headers.has',
      signature: 'pm.response.headers.has(name: string): boolean / toObject(): Record<string, string>',
      description: 'Case-insensitive presence check, and a plain copy of every response header (gRPC: metadata).',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('has request id', () => pm.expect(pm.response.headers.has('x-request-id')).to.be.true);\nconsole.log(pm.response.headers.toObject());",
      paths: ['pm.response.headers.has', 'pm.response.headers.toObject'],
    },
    {
      id: 'pm.response.headers.upsert',
      signature: 'pm.response.headers.upsert({ key, value }) / set(name, value) / add({ key, value }) / remove(name)',
      description: 'Rewrites response headers (gRPC: metadata) before the viewer and After Response see them. A header holds one value, so add replaces like upsert. In After Response these throw.',
      phases: BEFORE_RESPONSE,
      protocols: BOTH,
      example: "pm.response.headers.upsert({ key: 'x-rewritten', value: 'true' });\npm.response.headers.remove('set-cookie');",
      paths: ['pm.response.headers.upsert', 'pm.response.headers.set', 'pm.response.headers.add', 'pm.response.headers.remove'],
    },
    {
      id: 'pm.response.text',
      signature: 'pm.response.text(): string',
      description: 'Body as text (objects are JSON-stringified).',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('mentions id', () => pm.expect(pm.response.text()).to.include('\"id\"'));",
      paths: ['pm.response.text'],
    },
    {
      id: 'pm.response.json',
      signature: 'pm.response.json(): any',
      description: 'Body parsed as JSON (gRPC: the response message). Throws when the body is not JSON.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "const data = pm.response.json();\npm.environment.set('USER_ID', data.id);",
      paths: ['pm.response.json'],
    },
    {
      id: 'pm.response.body',
      signature: 'pm.response.body = string | object',
      description: 'The response body (gRPC: response message). Assign in Before Response to rewrite what the viewer and After Response see; objects are stored as JSON.',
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
      description: 'Asserts the status code (number) or status text (string). Chain words to / be / have / and are optional; .not negates. Use inside pm.test.',
      phases: RESPONSE,
      protocols: BOTH,
      example: "pm.test('created', () => {\n  pm.response.to.have.status(201);\n  pm.response.to.not.have.status('Internal Server Error');\n});",
      paths: ['pm.response.to', 'pm.response.to.have', 'pm.response.to.be', 'pm.response.to.not', 'pm.response.to.status'],
    },
  ],
};

const TESTS: ScriptDictionarySection = {
  id: 'tests',
  title: 'Tests and assertions',
  description: 'pm.test registers a named test; pm.expect builds Chai-style assertions. A test passes when every assertion inside it passes, fails on the first failing one and warns when it ran no assertion.',
  entries: [
    {
      id: 'pm.test',
      signature: 'pm.test(name: string, fn: () => void | Promise<void>): void',
      description: 'Runs fn and records a pass / fail / warn (zero assertions) result. Async functions are awaited.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.test('status is 200', () => {\n  pm.expect(pm.response.code).to.equal(200);\n});",
      paths: ['pm.test'],
    },
    {
      id: 'pm.expect',
      signature: 'pm.expect(value: any)',
      description: 'Starts an assertion chain. Throws on failure, which fails the surrounding pm.test.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.json().items).to.be.an('array');",
      paths: ['pm.expect'],
    },
    {
      id: 'expect.chains',
      signature: '.to .be .been .is .that .which .and .has .have .with .at .of .same .does .still',
      description: 'Readability words with no effect; use them freely.',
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
      description: 'Negates the following assertion.',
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
      description: 'Asserts the value is exactly true / false. Works as a property or a call (.true()).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.success).to.be.true;",
      paths: ['pm.expect().true', 'pm.expect().false'],
    },
    {
      id: 'expect.equal',
      signature: '.equal(expected) / .equals / .eq',
      description: 'Strict equality (===); deep with .deep.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.code).to.equal(200);",
      paths: ['pm.expect().equal'],
    },
    {
      id: 'expect.eql',
      signature: '.eql(expected) / .eqls',
      description: 'Deep equality: same type, same keys, recursively equal values.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.roles).to.eql(['admin', 'user']);",
      paths: ['pm.expect().eql'],
    },
    {
      id: 'expect.include',
      signature: '.include(needle) / .includes / .contain / .contains',
      description: 'String contains the text, array contains the item, or object has the given key / value subset.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(pm.response.text()).to.include('success');\npm.expect(body).to.include({ status: 'active' });",
      paths: ['pm.expect().include', 'pm.expect().contain'],
    },
    {
      id: 'expect.property',
      signature: '.property(name: string, value?: any)',
      description: 'Has the property; with a value, also checks it (deep with .deep).',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body).to.have.property('id');\npm.expect(body).to.have.property('status', 'active');",
      paths: ['pm.expect().property'],
    },
    {
      id: 'expect.above',
      signature: '.above(n: number) / .below(n: number)',
      description: 'Number strictly greater / less than n.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body.items.length).to.be.above(0);",
      paths: ['pm.expect().above', 'pm.expect().below'],
    },
    {
      id: 'expect.a',
      signature: ".a(type: string) / .an(type: string)",
      description: "Type check: 'string', 'number', 'boolean', 'object', 'array', 'null', 'undefined'.",
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "pm.expect(body).to.be.an('object');\npm.expect(body.items).to.be.an('array');",
      paths: ['pm.expect().a', 'pm.expect().an'],
    },
    {
      id: 'expect.oneOf',
      signature: '.oneOf(list: any[])',
      description: 'Value equals one of the list items.',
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
  description: 'Only in workflow runs: request node scripts, assert / condition / transform scripts, Evaluate nodes and Custom Display scripts.',
  entries: [
    {
      id: 'pm.workflow.variables.get',
      signature: 'pm.workflow.variables.get(key: string): string | undefined',
      description: 'Current in-run value of a workflow variable.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "const cursor = pm.workflow.variables.get('cursor');",
      paths: ['pm.workflow', 'pm.workflow.variables', 'pm.workflow.variables.get'],
    },
    {
      id: 'pm.workflow.variables.set',
      signature: 'pm.workflow.variables.set(key: string, value: any): void',
      description: 'Sets a workflow variable for the rest of the run. Persistent variables keep the value for the next run; a script write wins over the per-run rule. Objects are stored as JSON.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "pm.workflow.variables.set('cursor', pm.response.json().next_cursor);",
      paths: ['pm.workflow.variables.set'],
    },
    {
      id: 'pm.workflow.variables.has',
      signature: 'pm.workflow.variables.has(key: string): boolean / toObject(): Record<string, string>',
      description: 'True when the variable is defined in this run / copy of every in-run variable.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "if (!pm.workflow.variables.has('cursor')) console.log(pm.workflow.variables.toObject());",
      paths: ['pm.workflow.variables.has', 'pm.workflow.variables.toObject'],
    },
    {
      id: 'pm.workflow.input',
      signature: 'pm.workflow.input.json() / .get(path, default?) / .text()',
      description: "Custom Display scripts: output of the connected node. get reads a dot / bracket path such as 'items[0].id'.",
      phases: WORKFLOW,
      protocols: BOTH,
      example: "const user = pm.workflow.input.get('data.user', {});\nconsole.log(pm.workflow.input.text().length);",
      paths: ['pm.workflow.input', 'pm.workflow.input.json', 'pm.workflow.input.get', 'pm.workflow.input.text'],
    },
    {
      id: 'pm.workflow.display',
      signature: 'pm.workflow.display.show(label: string, value: any) / .clear()',
      description: 'Custom Display scripts: adds a "label : value" row (objects as compact JSON) / removes the rows shown so far.',
      phases: WORKFLOW,
      protocols: BOTH,
      example: "pm.workflow.display.show('User', pm.workflow.input.get('data.user.name'));\npm.workflow.display.show('Total', pm.workflow.input.get('data.total', 0));",
      paths: ['pm.workflow.display', 'pm.workflow.display.show', 'pm.workflow.display.clear'],
    },
    {
      id: 'evaluate.bindings',
      signature: 'request / prev / nodes   // Evaluate and Display scripts',
      description: 'request: previous node output (status, status_text, headers, body, body_text, http, grpc, fix). prev: the raw previous output. nodes: outputs of every executed node by node id.',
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
      description: 'Evaluate and Display scripts: HTTP view of the previous node output.',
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
      description: 'Evaluate and Display scripts: gRPC view of the previous node output.',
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
      signature: 'pm.expect(v).to.[not.] equal / eql / include / be.{ equal, true(), false(), ok(), null(), undefined(), above, below, a, an } / have.{ property, lengthOf }',
      description: 'Evaluate nodes use a fixed assertion tree: true / false / ok / null / undefined are called as functions, and lengthOf checks string or array length.',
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
  description: 'Complete scripts per phase. Copy one and adapt it.',
  entries: [
    {
      id: 'recipe.pre.auth',
      kind: 'recipe',
      signature: 'Pre Request: bearer token, trace id and versioned URL',
      description: 'Adds auth and tracing headers and switches the API version for this send only.',
      phases: ['pre'],
      protocols: HTTP,
      example: "const token = pm.variables.get('AUTH_TOKEN');\nif (token) {\n  pm.request.headers.upsert({ key: 'Authorization', value: `Bearer ${token}` });\n}\npm.request.headers.upsert({ key: 'X-Trace-Id', value: crypto.randomUUID() });\npm.request.url = String(pm.request.url).replace('/v1/', '/v2/');",
      paths: [],
    },
    {
      id: 'recipe.pre.body',
      kind: 'recipe',
      signature: 'Pre Request: stamp the JSON body',
      description: 'Parses the raw body, adds fields and sends it back as JSON.',
      phases: ['pre'],
      protocols: HTTP,
      example: "const body = JSON.parse(pm.request.body.raw || '{}');\nbody.requestId = crypto.randomUUID();\nbody.sentAt = new Date().toISOString();\npm.request.body.update({\n  mode: 'raw',\n  raw: JSON.stringify(body),\n  options: { raw: { language: 'json' } },\n});",
      paths: [],
    },
    {
      id: 'recipe.pre.grpc',
      kind: 'recipe',
      signature: 'Pre Request (gRPC): metadata and payload',
      description: 'Authenticates the call and fills payload fields from variables.',
      phases: ['pre'],
      protocols: GRPC,
      example: "pm.request.metadata.upsert({ key: 'authorization', value: 'Bearer ' + pm.variables.get('TOKEN') });\npm.request.payload = {\n  ...pm.request.payload,\n  tenant_id: pm.variables.get('TENANT_ID'),\n  page_size: 100,\n};",
      paths: [],
    },
    {
      id: 'recipe.before.unwrap',
      kind: 'recipe',
      signature: 'Before Response: unwrap an envelope and redact secrets',
      description: 'Shows only the data field in the viewer and hides tokens; After Response tests the unwrapped body.',
      phases: ['before-response'],
      protocols: BOTH,
      example: "const envelope = pm.response.json();\npm.test('envelope ok', () => pm.expect(envelope.ok).to.be.true);\nconst data = envelope.data ?? {};\nif (data.accessToken) {\n  pm.environment.set('AUTH_TOKEN', data.accessToken);\n  data.accessToken = '***';\n}\npm.response.setBody(data);\npm.response.headers.upsert({ key: 'x-unwrapped', value: 'true' });",
      paths: [],
    },
    {
      id: 'recipe.after.tests',
      kind: 'recipe',
      signature: 'After Response: status, latency and shape tests',
      description: 'Typical test suite for a JSON list endpoint, saving the first id for the next request.',
      phases: ['after-response'],
      protocols: HTTP,
      example: "pm.test('status is 200', () => pm.response.to.have.status(200));\npm.test('under 500 ms', () => pm.expect(pm.response.responseTime).to.be.below(500));\nconst body = pm.response.json();\npm.test('items is a non-empty array', () => {\n  pm.expect(body.items).to.be.an('array');\n  pm.expect(body.items.length).to.be.above(0);\n  pm.expect(body.items[0]).to.have.property('id');\n});\npm.environment.set('FIRST_ID', body.items[0]?.id);",
      paths: [],
    },
    {
      id: 'recipe.after.grpc',
      kind: 'recipe',
      signature: 'After Response (gRPC): status and message checks',
      description: 'Checks the gRPC status and stores a token from the response message.',
      phases: ['after-response'],
      protocols: GRPC,
      example: "pm.test('status OK', () => pm.expect(pm.response.code).to.equal(0));\nconst msg = pm.response.json();\npm.test('has session', () => pm.expect(msg).to.have.property('session'));\npm.environment.set('SESSION', msg.session?.token);",
      paths: [],
    },
    {
      id: 'recipe.global.chain',
      kind: 'recipe',
      signature: 'Global scripts: collection signs, request adds detail',
      description: 'A collection Pre Request script (priority 10) sets a shared header; the request script (default priority) runs after it and sees that header.',
      phases: ['pre'],
      protocols: HTTP,
      example: "// Collection Pre Request script, priority 10\npm.request.headers.upsert({ key: 'X-Client', value: 'api-lab' });\npm.variables.set('SENT_AT', Date.now());\n\n// Request Pre Request script, runs next\nconsole.log(pm.request.headers.get('X-Client'), pm.variables.get('SENT_AT'));",
      paths: [],
    },
    {
      id: 'recipe.workflow.paginate',
      kind: 'recipe',
      signature: 'Workflow: carry a cursor between nodes',
      description: 'A request node After Response script stores the next cursor; a later node reads it in Pre Request.',
      phases: ['workflow'],
      protocols: HTTP,
      example: "// Node A, After Response\nconst page = pm.response.json();\npm.workflow.variables.set('cursor', page.next_cursor ?? '');\n\n// Node B, Pre Request\nconst cursor = pm.workflow.variables.get('cursor');\nif (cursor) pm.request.url.query.upsert({ key: 'cursor', value: cursor });",
      paths: [],
    },
  ],
};

const WEB_APIS: ScriptDictionarySection = {
  id: 'web-apis',
  title: 'Web APIs available in scripts',
  description: 'Standard browser APIs scripts can call directly. Scripts run as async functions, so top-level await works.',
  entries: [
    {
      id: 'web.crypto.subtle',
      signature: 'crypto.subtle   // importKey, generateKey, encrypt, decrypt, sign, verify, digest, deriveKey, ...',
      description: 'Web Crypto: AES-GCM / AES-CBC, RSA, ECDSA, HMAC, SHA-256 / 384 / 512, PBKDF2, HKDF. Every method returns a Promise, so use await. Inputs and outputs are ArrayBuffer / Uint8Array; keys are CryptoKey objects (keep them in pm.context between phases).',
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
      description: 'Cryptographically secure random bytes (fills and returns the array, max 65536 bytes) / a random v4 UUID.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const iv = crypto.getRandomValues(new Uint8Array(12));\npm.request.headers.upsert({ key: 'x-request-id', value: crypto.randomUUID() });",
      paths: ['crypto.getRandomValues', 'crypto.randomUUID'],
    },
    {
      id: 'web.text-encoding',
      signature: 'new TextEncoder().encode(text): Uint8Array / new TextDecoder().decode(bytes): string',
      description: 'UTF-8 conversion between strings and bytes, needed around every crypto.subtle call.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const bytes = new TextEncoder().encode('héllo');\nconst text = new TextDecoder().decode(bytes);",
      paths: ['TextEncoder', 'TextDecoder'],
    },
    {
      id: 'web.base64',
      signature: 'btoa(binaryString): string / atob(base64): string',
      description: 'Base64 encode / decode of binary strings (one char per byte). For bytes, build the binary string with String.fromCharCode.',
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
      description: 'The usual JavaScript built-ins are available.',
      phases: ALL_PHASES,
      protocols: BOTH,
      example: "const body = JSON.parse(pm.request.body.raw || '{}');\nbody.sentAt = new Date().toISOString();\npm.request.body = JSON.stringify(body);",
      paths: ['JSON', 'Date'],
    },
  ],
};

const ENCRYPTED_PAYLOADS: ScriptDictionarySection = {
  id: 'recipe-encrypted-payloads',
  title: 'Recipe: encrypted payloads',
  description: 'Example scheme to adapt, not a standard: encrypt request bodies with AES-256-GCM under a shared key as a JSON envelope { "iv", "data" } (both standard base64), decrypt envelopes in responses, and sign the query string with HMAC-SHA256. Match the key handling, field names and canonical string to what your server expects.',
  notes: [
    'Setup: ENCRYPTION_KEY holds 32 random bytes in standard base64 (one way to make one: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))). SIGNING_SECRET holds the HMAC secret.',
    'Scripts cannot use export / import. Define helpers once and share them through pm.context (here pm.context.envelope = { key, encrypt, decrypt, ... }); pm.context lives in memory for one send only and can hold a CryptoKey.',
    'pm.variables.replaceIn resolves {{variables}} in the body and query before they are encrypted or signed; otherwise they would be substituted afterwards, at send time.',
    'Global scripts: put encryption and signing in a collection or folder Pre Request script with a LOW priority (e.g. -100) so it runs last, after other scripts have changed the body and query. Put decryption in a Before Response script with a HIGH priority (e.g. 100) so it runs first and later scripts see plain JSON. Negative priorities are allowed; the default is 0.',
    'The encrypt example only handles raw bodies (JSON or text); form bodies are left as they are.',
  ],
  entries: [
    {
      id: 'recipe.encrypt.pre',
      kind: 'recipe',
      signature: 'Pre Request: encrypt body (AES-GCM, shared key)',
      description: 'Imports the shared key once, caches it and the helpers in pm.context, and replaces the raw body with an { iv, data } JSON envelope plus X-Payload-Format: envelope-v1.',
      phases: ['pre'],
      protocols: HTTP,
      example: "// EXAMPLE scheme: adapt the key handling and wire format to your own API.\n// Collection Pre Request script, priority -100: runs LAST, after other scripts changed the body.\n// Scripts cannot use import / export, so the key and helpers are cached in pm.context\n// for every later script of this send (Before Response decrypts with them).\nif (!pm.context.envelope) {\n  const toBase64 = (bytes) => {\n    let bin = '';\n    for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);\n    return btoa(bin);\n  };\n  const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));\n\n  const keyText = pm.environment.get('ENCRYPTION_KEY');\n  if (!keyText) throw new Error('Set ENCRYPTION_KEY (32 random bytes, standard base64) in the environment');\n  const keyBytes = fromBase64(keyText);\n  if (keyBytes.length !== 32) throw new Error('ENCRYPTION_KEY must decode to 32 bytes (AES-256)');\n  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);\n\n  const encrypt = async (plaintext) => {\n    const iv = crypto.getRandomValues(new Uint8Array(12));\n    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));\n    return { iv: toBase64(iv), data: toBase64(data) };\n  };\n  const decrypt = async ({ iv, data }) => {\n    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, fromBase64(data));\n    return new TextDecoder().decode(plain);\n  };\n\n  pm.context.envelope = { key, toBase64, fromBase64, encrypt, decrypt };\n}\n\n// Only raw bodies (JSON, text, ...) are encrypted; form, file and empty bodies pass through.\nconst raw = pm.request.body.mode === 'raw' ? pm.request.body.raw || '' : '';\nif (raw) {\n  // Resolve {{variables}} first: they are otherwise substituted at send time, after encryption.\n  const envelope = await pm.context.envelope.encrypt(pm.variables.replaceIn(raw));\n  pm.request.body.update({\n    mode: 'raw',\n    raw: JSON.stringify(envelope), // { \"iv\": \"<base64>\", \"data\": \"<base64>\" }\n    options: { raw: { language: 'json' } },\n  });\n  pm.request.headers.upsert({ key: 'content-type', value: 'application/json' });\n  pm.request.headers.upsert({ key: 'X-Payload-Format', value: 'envelope-v1' });\n}",
      paths: [],
    },
    {
      id: 'recipe.encrypt.before',
      kind: 'recipe',
      signature: 'Before Response: decrypt response',
      description: 'When the JSON response has string iv and data fields, decrypts it with pm.context.envelope and replaces the body with the parsed plaintext. Other responses, including empty / 204 and non-JSON, pass through.',
      phases: ['before-response'],
      protocols: HTTP,
      example: "// EXAMPLE scheme (pairs with \"Encrypt body\"): decrypts { \"iv\", \"data\" } envelopes.\n// Collection Before Response script, priority 100: runs FIRST, so every later script,\n// the viewer and After Response see the decrypted JSON. Anything else passes through.\nlet body = null;\ntry {\n  body = pm.response.text() ? pm.response.json() : null; // empty / 204 -> null\n} catch {\n  body = null; // not JSON: leave it alone\n}\n\nif (body && typeof body.iv === 'string' && typeof body.data === 'string') {\n  const envelope = pm.context.envelope;\n  if (!envelope) throw new Error('No key in pm.context: did the \"Encrypt body\" Pre Request script run?');\n  const plain = await envelope.decrypt(body);\n  pm.response.setBody(JSON.parse(plain));\n}",
      paths: [],
    },
    {
      id: 'recipe.sign.query',
      kind: 'recipe',
      signature: 'Pre Request: sign query string (HMAC-SHA256)',
      description: 'Upserts a ts parameter, signs the sorted enabled parameters with SIGNING_SECRET and appends the hex signature as sig.',
      phases: ['pre'],
      protocols: HTTP,
      example: "// EXAMPLE scheme: adapt the canonical string and parameter names to your own API.\n// Pre Request (collection priority -100, or the request script): signs the final query string.\nconst secret = pm.environment.get('SIGNING_SECRET');\nif (!secret) throw new Error('Set SIGNING_SECRET in the environment');\n\npm.request.url.query.upsert({ key: 'ts', value: String(Date.now()) });\npm.request.url.query.remove('sig'); // never sign an old signature\n\n// Canonical form: enabled params with {{variables}} resolved, sorted by key, URL-encoded.\nconst canonical = pm.request.url.query\n  .all()\n  .map(({ key, value }) => [pm.variables.replaceIn(key), pm.variables.replaceIn(value ?? '')])\n  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))\n  .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)\n  .join('&');\n\nconst hmacKey = await crypto.subtle.importKey(\n  'raw',\n  new TextEncoder().encode(secret),\n  { name: 'HMAC', hash: 'SHA-256' },\n  false,\n  ['sign']\n);\nconst mac = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical));\nconst sig = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');\npm.request.url.query.add({ key: 'sig', value: sig });",
      paths: [],
    },
    {
      id: 'recipe.encrypt.after',
      kind: 'recipe',
      signature: 'After Response: test the decrypted response',
      description: 'Ordinary pm.response.json() tests; decryption already happened in Before Response.',
      phases: ['after-response'],
      protocols: HTTP,
      example: "// After Response: pm.response is already decrypted, so test it like any JSON response.\npm.test('status is 200', () => pm.response.to.have.status(200));\n\nconst data = pm.response.json();\npm.test('decrypted body is a JSON object with an id', () => {\n  pm.expect(data).to.be.an('object');\n  pm.expect(data).to.have.property('id');\n});\n\npm.environment.set('LAST_ID', data.id);",
      paths: [],
    },
    {
      id: 'recipe.encrypt.global',
      kind: 'recipe',
      signature: 'Global scripts: where the crypto scripts go',
      description: 'Priorities for collection / folder scripts when every request of that level is encrypted or signed.',
      phases: ['pre', 'before-response'],
      protocols: HTTP,
      example: "// Collection (or folder) settings -> Scripts\n//\n// Pre Request, priority -100 (runs LAST: other Pre Request scripts may still change the\n// body and query, and encryption / signing must see the final values):\n//   <Encrypt body>  and / or  <Sign query string>\n//\n// Before Response, priority 100 (runs FIRST: every later Before Response script and all\n// After Response scripts see the decrypted JSON):\n//   <Decrypt response>\n//\n// Request scripts keep the default priority 0 and work on plaintext in both directions.\n// Negative priorities are allowed. There is one script per phase and level, so the helpers\n// live in the -100 script and reach later scripts through pm.context.",
      paths: [],
    },
  ],
};

export const SCRIPT_DICTIONARY: readonly ScriptDictionarySection[] = [
  EXECUTION_ORDER,
  GLOBALS,
  WEB_APIS,
  VARIABLES,
  HTTP_REQUEST,
  GRPC_REQUEST,
  RESPONSE_SECTION,
  TESTS,
  WORKFLOW_SECTION,
  RECIPES,
  ENCRYPTED_PAYLOADS,
];

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export interface ScriptDictionaryFilter {
  query?: string;
  phase?: ScriptPhase | 'all';
  protocol?: ScriptProtocol | 'all';
}

function entryHaystack(entry: ScriptDictionaryEntry): string {
  return [entry.signature, entry.description, entry.example, ...entry.paths].join('\n').toLowerCase();
}

function queryTerms(query: string | undefined): string[] {
  return (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether `entry` passes the phase, protocol and (all-terms, case-insensitive) text filter. */
export function matchesScriptDictionaryEntry(entry: ScriptDictionaryEntry, filter: ScriptDictionaryFilter): boolean {
  if (filter.phase && filter.phase !== 'all' && !entry.phases.includes(filter.phase)) return false;
  if (filter.protocol && filter.protocol !== 'all' && !entry.protocols.includes(filter.protocol)) return false;
  const terms = queryTerms(filter.query);
  if (terms.length === 0) return true;
  const haystack = entryHaystack(entry);
  return terms.every((t) => haystack.includes(t));
}

/**
 * Sections with only the matching entries. Notes-only sections (Execution order) are kept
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
