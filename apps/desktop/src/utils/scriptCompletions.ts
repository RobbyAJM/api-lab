/**
 * Autocompletion for the JavaScript script editors (request pre/post scripts, workflow
 * assert/condition/transform scripts and workflow evaluate nodes).
 *
 * Pure helpers, no DOM or React:
 * - a declarative catalog describing the `pm` API the runtimes actually expose
 *   (`hookRunner.ts` for request + workflow assert/transform scripts, `workflowEvaluate.ts`
 *   for evaluate nodes), tagged with the script contexts each entry is available in;
 * - `getScriptCompletions(text, cursor, options)` returning ranked suggestions at the caret;
 * - `applyScriptCompletion(...)` producing the edited text and caret.
 *
 * Adding entries: append to `BUILTIN_SCRIPT_COMPLETIONS` (or call `registerScriptCompletions`
 * from the module that implements the API). Every entry's parent path must exist too, e.g.
 * `pm.workflow.input.get` needs `pm.workflow` and `pm.workflow.input`. Call results are written
 * as `name()` segments (`pm.expect().to`). New runtimes get a new `ScriptContext` value.
 */
import { filterCompletionItems, type CompletionItem } from './specCompletion.ts';

/** Where a script runs; decides which globals and `pm` members exist. */
export type ScriptContext =
  /** HTTP request pre-request script (`runBeforeHook`). */
  | 'http-pre'
  /** HTTP request post-response script (`runAfterHook`). */
  | 'http-post'
  /** gRPC request pre-request script. */
  | 'grpc-pre'
  /** gRPC request post-response script. */
  | 'grpc-post'
  /** HTTP request Before Response script (`runBeforeResponseHook`): writable `pm.response`. */
  | 'http-before-response'
  /** gRPC request Before Response script: writable `pm.response` body and metadata. */
  | 'grpc-before-response'
  /** Workflow assert / condition / transform scripts (`evaluateAssertions` -> `runAfterHook`). */
  | 'workflow-script'
  /** Workflow evaluate node script (`executeEvaluateScript`). */
  | 'workflow-evaluate'
  /** Custom Display node script (`executeDisplayScript`: evaluate sandbox + `pm.workflow.input` / `.display`). */
  | 'workflow-display';

/** `'any'` offers the union of every context (used when the editor does not know its runtime). */
export type ScriptCompletionContext = ScriptContext | 'any';

export type ScriptEntryKind = 'global' | 'namespace' | 'property' | 'method';

export interface ScriptCompletionEntry {
  /** Dot path from the global scope; call results are `name()` segments, e.g. `pm.expect().to`. */
  path: string;
  kind: ScriptEntryKind;
  /** Shown in the detail footer, e.g. `get(key: string): string | undefined`. */
  signature: string;
  doc: string;
  /** Contexts the entry exists in; omitted = every context. */
  contexts?: readonly ScriptContext[];
}

export interface ScriptCompletionResult {
  kind: 'member' | 'root' | 'variable';
  /** Text range replaced when an item is accepted. */
  replaceStart: number;
  replaceEnd: number;
  query: string;
  items: CompletionItem[];
}

export interface ScriptCompletionOptions {
  context?: ScriptCompletionContext;
  /** Known variable names offered inside `pm.environment.get('|')` and friends. */
  variableNames?: readonly string[];
  catalog?: readonly ScriptCompletionEntry[];
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/** Contexts running through `hookRunner.ts` (full `pm` with `pm.request` and Chai-style expect). */
const HOOK: readonly ScriptContext[] = [
  'http-pre',
  'http-before-response',
  'http-post',
  'grpc-pre',
  'grpc-before-response',
  'grpc-post',
  'workflow-script',
];
const HTTP_REQUEST: readonly ScriptContext[] = ['http-pre', 'http-before-response', 'http-post', 'workflow-script'];
/** HTTP request members of real request scripts (not the workflow assert stand-in request). */
const HTTP_ONLY: readonly ScriptContext[] = ['http-pre', 'http-before-response', 'http-post'];
const GRPC_REQUEST: readonly ScriptContext[] = ['grpc-pre', 'grpc-before-response', 'grpc-post'];
const HOOK_RESPONSE: readonly ScriptContext[] = [
  'http-before-response',
  'http-post',
  'grpc-before-response',
  'grpc-post',
  'workflow-script',
];
/** Before Response scripts: `pm.response` is writable. */
const BEFORE_RESPONSE: readonly ScriptContext[] = ['http-before-response', 'grpc-before-response'];
/** Scripts run in the evaluate sandbox (Evaluate nodes and Custom Display scripts). */
const EVALUATE: readonly ScriptContext[] = ['workflow-evaluate', 'workflow-display'];
const ANY_RESPONSE: readonly ScriptContext[] = [...HOOK_RESPONSE, ...EVALUATE];
/** Scripts run by the workflow runner (`pm.workflow` exists, see `workflowScriptApi.ts`). */
const WORKFLOW: readonly ScriptContext[] = ['workflow-script', ...EVALUATE];
/** Custom Display node scripts only (`pm.workflow.input` / `pm.workflow.display`). */
const DISPLAY: readonly ScriptContext[] = ['workflow-display'];

function variableStore(root: 'pm.variables' | 'pm.environment', scope: string): ScriptCompletionEntry[] {
  return [
    { path: `${root}.get`, kind: 'method', signature: 'get(key: string): string | undefined', doc: `Reads a variable (${scope} view of the merged variable map).` },
    { path: `${root}.set`, kind: 'method', signature: 'set(key: string, value: any): void', doc: `Writes a variable as a string; persisted to the ${scope}.` },
    { path: `${root}.has`, kind: 'method', signature: 'has(key: string): boolean', doc: 'True when the variable is defined.' },
    { path: `${root}.toObject`, kind: 'method', signature: 'toObject(): Record<string, string>', doc: 'Copy of every variable as a plain object.' },
    { path: `${root}.replaceIn`, kind: 'method', signature: 'replaceIn(text: string): string', doc: 'Resolves {{NAME}} like the sender does (workflow runs also resolve references nested in values); unknown names stay as-is. Use before encrypting a body.', contexts: HOOK },
  ];
}

/** Chai-style chain members of `pm.expect(value)` in hook scripts (see `createExpectation`). */
function chaiExpectEntries(): ScriptCompletionEntry[] {
  const base = 'pm.expect()';
  const chains = ['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'does', 'still'];
  const asserts: Array<[string, string, string]> = [
    ['equal', 'equal(expected: any)', 'Strict equality (deep with `.deep`).'],
    ['eql', 'eql(expected: any)', 'Deep equality.'],
    ['include', 'include(needle: any)', 'String contains, array includes, or object has the given subset.'],
    ['contain', 'contain(needle: any)', 'Alias of include.'],
    ['property', 'property(name: string, value?: any)', 'Has the property (optionally with the given value).'],
    ['above', 'above(n: number)', 'Number greater than n.'],
    ['below', 'below(n: number)', 'Number less than n.'],
    ['a', "a(type: string)", "Type check: 'string', 'number', 'object', 'array', 'null', ..."],
    ['an', "an(type: string)", 'Alias of a.'],
    ['oneOf', 'oneOf(list: any[])', 'Value equals one of the list items.'],
  ];
  return [
    { path: `${base}.not`, kind: 'property', signature: 'not', doc: 'Negates the following assertion.', contexts: HOOK },
    { path: `${base}.deep`, kind: 'property', signature: 'deep', doc: 'Makes equal / include / property compare deeply.', contexts: HOOK },
    { path: `${base}.true`, kind: 'property', signature: 'true', doc: 'Asserts the value is exactly true.', contexts: HOOK },
    { path: `${base}.false`, kind: 'property', signature: 'false', doc: 'Asserts the value is exactly false.', contexts: HOOK },
    ...asserts.map(([name, signature, doc]): ScriptCompletionEntry => ({
      path: `${base}.${name}`,
      kind: 'method',
      signature,
      doc,
      contexts: HOOK,
    })),
    ...chains.map((name): ScriptCompletionEntry => ({
      path: `${base}.${name}`,
      kind: 'property',
      signature: name,
      doc: 'Readability chain, no effect.',
      contexts: HOOK,
    })),
  ];
}

/** Fixed `pm.expect(value).to...` tree of evaluate nodes (see `buildExpect` in workflowEvaluate.ts). */
function evaluateExpectEntries(): ScriptCompletionEntry[] {
  const e = (path: string, kind: ScriptEntryKind, signature: string, doc: string): ScriptCompletionEntry => ({
    path: `pm.expect()${path}`,
    kind,
    signature,
    doc,
    contexts: EVALUATE,
  });
  return [
    e('.to', 'namespace', 'to', 'Assertion chain.'),
    e('.to.not', 'namespace', 'not', 'Negates the following assertion.'),
    e('.to.equal', 'method', 'equal(expected: any)', 'Strict equality.'),
    e('.to.eql', 'method', 'eql(expected: any)', 'Deep equality (JSON comparison).'),
    e('.to.include', 'method', 'include(needle: any)', 'String contains or array includes.'),
    e('.to.be', 'namespace', 'be', 'Value assertions.'),
    e('.to.be.equal', 'method', 'equal(expected: any)', 'Strict equality.'),
    e('.to.be.true', 'method', 'true()', 'Value is exactly true (call form).'),
    e('.to.be.false', 'method', 'false()', 'Value is exactly false (call form).'),
    e('.to.be.ok', 'method', 'ok()', 'Value is truthy.'),
    e('.to.be.null', 'method', 'null()', 'Value is null.'),
    e('.to.be.undefined', 'method', 'undefined()', 'Value is undefined.'),
    e('.to.be.above', 'method', 'above(n: number)', 'Number greater than n.'),
    e('.to.be.below', 'method', 'below(n: number)', 'Number less than n.'),
    e('.to.be.a', 'method', 'a(type: string)', "Type check: 'string', 'number', 'object', 'array', 'null', ..."),
    e('.to.be.an', 'method', 'an(type: string)', 'Alias of a.'),
    e('.to.have', 'namespace', 'have', 'Shape assertions.'),
    e('.to.have.property', 'method', 'property(name: string)', 'Object has the property.'),
    e('.to.have.lengthOf', 'method', 'lengthOf(n: number)', 'String or array has length n.'),
  ];
}

export const BUILTIN_SCRIPT_COMPLETIONS: readonly ScriptCompletionEntry[] = [
  // Globals ------------------------------------------------------------------
  { path: 'pm', kind: 'global', signature: 'pm', doc: 'Script API: variables, environment, request, response, test, expect.' },
  { path: 'console', kind: 'global', signature: 'console', doc: 'Writes to the script log panel.' },
  { path: 'variables', kind: 'global', signature: 'variables: Record<string, string>', doc: 'Mutable merged variable map; direct writes are saved as local variables.' },
  { path: 'request', kind: 'global', signature: 'request', doc: 'Raw request context (same object as pm.request).', contexts: HOOK },
  { path: 'response', kind: 'global', signature: 'response', doc: 'Raw response context (status_code, headers, body, response_time_ms).', contexts: HOOK_RESPONSE },
  { path: 'request', kind: 'global', signature: 'request', doc: 'Previous node output binding (http, grpc, status, headers, body, ...).', contexts: EVALUATE },
  { path: 'prev', kind: 'global', signature: 'prev: WorkflowNodeOutput', doc: 'Raw output of the previous node.', contexts: EVALUATE },
  { path: 'nodes', kind: 'global', signature: 'nodes: Record<string, WorkflowNodeOutput>', doc: 'Outputs of every executed node, keyed by node id.', contexts: EVALUATE },

  // console ------------------------------------------------------------------
  { path: 'console.log', kind: 'method', signature: 'log(...args: any[]): void', doc: 'Logs a line.' },
  { path: 'console.warn', kind: 'method', signature: 'warn(...args: any[]): void', doc: 'Logs a [WARN] line.' },
  { path: 'console.error', kind: 'method', signature: 'error(...args: any[]): void', doc: 'Logs an [ERROR] line.' },

  // pm -----------------------------------------------------------------------
  { path: 'pm.variables', kind: 'namespace', signature: 'pm.variables', doc: 'Local (request / run scoped) variables.' },
  ...variableStore('pm.variables', 'local variables'),
  { path: 'pm.environment', kind: 'namespace', signature: 'pm.environment', doc: 'Active environment variables.' },
  ...variableStore('pm.environment', 'active environment'),
  { path: 'pm.workflow', kind: 'namespace', signature: 'pm.workflow', doc: 'Workflow runtime API (workflow scripts only).', contexts: WORKFLOW },
  { path: 'pm.workflow.variables', kind: 'namespace', signature: 'pm.workflow.variables', doc: 'Workflow variables. Persistent ones set here are saved into the workflow after the run.', contexts: WORKFLOW },
  { path: 'pm.workflow.variables.get', kind: 'method', signature: 'get(key: string): string | undefined', doc: 'Current in-run value of a workflow variable, with {{NAME}} references inside it resolved.', contexts: WORKFLOW },
  { path: 'pm.workflow.variables.set', kind: 'method', signature: 'set(key: string, value: any): void', doc: 'Sets a workflow variable for the rest of the run. Persistent variables keep the value for the next run; a script write wins over the per-run rule.', contexts: WORKFLOW },
  { path: 'pm.workflow.variables.has', kind: 'method', signature: 'has(key: string): boolean', doc: 'True when the variable is defined in this run.', contexts: WORKFLOW },
  { path: 'pm.workflow.variables.toObject', kind: 'method', signature: 'toObject(): Record<string, string>', doc: 'Copy of every in-run variable as a plain object.', contexts: WORKFLOW },
  { path: 'pm.workflow.input', kind: 'namespace', signature: 'pm.workflow.input', doc: 'Output of the node connected to this Display node.', contexts: DISPLAY },
  { path: 'pm.workflow.input.json', kind: 'method', signature: 'json(): any', doc: 'Upstream output body parsed as JSON (throws when the body is text that is not JSON).', contexts: DISPLAY },
  { path: 'pm.workflow.input.get', kind: 'method', signature: 'get(path: string, defaultValue?: any): any', doc: "Value at a dot / bracket path in the parsed body, e.g. get('details.code') or get('items[0].id').", contexts: DISPLAY },
  { path: 'pm.workflow.input.text', kind: 'method', signature: 'text(): string', doc: 'Upstream output body as text.', contexts: DISPLAY },
  { path: 'pm.workflow.display', kind: 'namespace', signature: 'pm.workflow.display', doc: 'Rows shown by this Display node.', contexts: DISPLAY },
  { path: 'pm.workflow.display.show', kind: 'method', signature: 'show(label: string, value: any): void', doc: 'Adds a "label : value" row. Objects are shown as compact JSON.', contexts: DISPLAY },
  { path: 'pm.workflow.display.clear', kind: 'method', signature: 'clear(): void', doc: 'Removes the rows shown so far in this run.', contexts: DISPLAY },
  { path: 'pm.test', kind: 'method', signature: 'test(name: string, fn: () => void | Promise<void>): void', doc: 'Registers a named test; it passes when every pm.expect inside succeeds.' },
  { path: 'pm.expect', kind: 'method', signature: 'expect(value: any)', doc: 'Starts an assertion chain, e.g. pm.expect(x).to.equal(1).' },
  ...chaiExpectEntries(),
  ...evaluateExpectEntries(),

  // pm.request (HTTP) --------------------------------------------------------
  { path: 'pm.context', kind: 'property', signature: 'context: Record<string, any>', doc: 'Per-send, in-memory object shared by the Pre-request, Before Response and Post-response scripts of one send (any value, e.g. a CryptoKey). Never saved.', contexts: HOOK },
  { path: 'pm.request', kind: 'namespace', signature: 'pm.request', doc: 'Outgoing request; writes in pre-request scripts change what is sent (this send only).', contexts: HOOK },
  { path: 'pm.request.url', kind: 'namespace', signature: 'url: String (+ query, getQueryString(), getPath())', doc: 'Request URL with its query. Behaves like a string (String(url), templates, .includes); assigning a string sets the URL and its query.', contexts: HTTP_REQUEST },
  { path: 'pm.request.url.query', kind: 'namespace', signature: 'query', doc: 'Query params in send order (inline URL and table rows); writes replace the sent query exactly.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.all', kind: 'method', signature: 'all(): { key, value }[]', doc: 'Every enabled param, in send order.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.get', kind: 'method', signature: 'get(key: string): string | undefined', doc: 'First value for the key.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.has', kind: 'method', signature: 'has(key: string): boolean', doc: 'True when the key is present.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.toObject', kind: 'method', signature: 'toObject(): Record<string, string>', doc: 'Params as an object (last value wins for repeated keys).', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.count', kind: 'method', signature: 'count(): number', doc: 'Number of params.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.each', kind: 'method', signature: 'each(fn: ({ key, value }, index) => void): void', doc: 'Calls fn for every param.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.add', kind: 'method', signature: 'add({ key, value }): void', doc: 'Appends a param.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.upsert', kind: 'method', signature: 'upsert({ key, value }): void', doc: 'Sets the first param with that key (drops repeats) or appends it.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.remove', kind: 'method', signature: 'remove(key: string): void', doc: 'Removes every param with that key.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.query.clear', kind: 'method', signature: 'clear(): void', doc: 'Removes all params.', contexts: HTTP_ONLY },
  { path: 'pm.request.url.getQueryString', kind: 'method', signature: 'getQueryString(): string', doc: 'Query as URLSearchParams.toString() (e.g. page=1&limit=20), without "?".', contexts: HTTP_ONLY },
  { path: 'pm.request.url.getPath', kind: 'method', signature: 'getPath(): string', doc: 'Path of the URL (e.g. /v1/items).', contexts: HTTP_ONLY },
  { path: 'pm.request.method', kind: 'property', signature: 'method: string', doc: 'HTTP method (writable in pre-request; upper-cased).', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers', kind: 'namespace', signature: 'headers: Record<string, string>', doc: 'Request headers; assign keys or use get / upsert / add / remove.', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.get', kind: 'method', signature: 'get(name: string): string | undefined', doc: 'Case-insensitive header lookup.', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.has', kind: 'method', signature: 'has(name: string): boolean', doc: 'Case-insensitive header check.', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.set', kind: 'method', signature: 'set(name: string, value: any): void', doc: 'Sets a header, replacing any case-insensitive match.', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.upsert', kind: 'method', signature: 'upsert({ key, value }): void', doc: 'Adds or replaces a header (case-insensitive).', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.add', kind: 'method', signature: 'add({ key, value }): void', doc: 'Adds a header (replaces an existing one with the same name).', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.remove', kind: 'method', signature: 'remove(name: string): void', doc: 'Removes a header (case-insensitive).', contexts: HTTP_REQUEST },
  { path: 'pm.request.headers.toObject', kind: 'method', signature: 'toObject(): Record<string, string>', doc: 'Copy of the headers.', contexts: HTTP_REQUEST },
  { path: 'pm.request.query_params', kind: 'property', signature: 'query_params: [string, string][]', doc: 'Query parameter pairs.', contexts: HTTP_ONLY },
  { path: 'pm.request.bodyType', kind: 'property', signature: "bodyType: 'none' | 'json' | 'text' | 'form' | 'multipart' | 'binary'", doc: 'Body type (writable in pre-request).', contexts: HTTP_ONLY },
  { path: 'pm.request.body', kind: 'namespace', signature: 'body: string | object (assign) / RequestBody', doc: 'Request body. Assign a string or an object (objects become JSON); read .raw / .mode; .update(...).', contexts: HTTP_ONLY },
  { path: 'pm.request.body.raw', kind: 'property', signature: 'raw: string', doc: 'Body text as it will be sent.', contexts: HTTP_ONLY },
  { path: 'pm.request.body.mode', kind: 'property', signature: "mode: 'none' | 'raw' | 'urlencoded' | 'formdata' | 'file'", doc: 'Postman body mode of the current body type.', contexts: HTTP_ONLY },
  { path: 'pm.request.body.urlencoded', kind: 'property', signature: 'urlencoded: { key, value }[]', doc: 'Form fields of a form body.', contexts: HTTP_ONLY },
  { path: 'pm.request.body.formdata', kind: 'property', signature: 'formdata: { key, value, disabled? }[]', doc: 'Fields of a multipart body.', contexts: HTTP_ONLY },
  { path: 'pm.request.body.update', kind: 'method', signature: "update(body: string | object | { mode: 'raw' | 'urlencoded' | 'formdata' | 'none', ... }): void", doc: 'Postman-compatible body update; sets the matching body type.', contexts: HTTP_ONLY },
  { path: 'pm.request.body_type', kind: 'property', signature: 'body_type: string', doc: 'Body type (same as bodyType).', contexts: HTTP_ONLY },
  { path: 'pm.request.auth', kind: 'property', signature: 'auth: object', doc: 'Request auth configuration.', contexts: HTTP_ONLY },

  // pm.request (gRPC) --------------------------------------------------------
  { path: 'pm.request.server_address', kind: 'property', signature: 'server_address: string', doc: 'gRPC server address.', contexts: GRPC_REQUEST },
  { path: 'pm.request.service', kind: 'property', signature: 'service: string', doc: 'Fully qualified service name.', contexts: GRPC_REQUEST },
  { path: 'pm.request.method', kind: 'property', signature: 'method: string', doc: 'gRPC method name.', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata', kind: 'namespace', signature: 'metadata: Record<string, string>', doc: 'Request metadata; assign keys or use get / upsert / add / remove.', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.get', kind: 'method', signature: 'get(key: string): string | undefined', doc: 'Case-insensitive metadata lookup.', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.has', kind: 'method', signature: 'has(key: string): boolean', doc: 'Case-insensitive metadata check.', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.set', kind: 'method', signature: 'set(key: string, value: any): void', doc: 'Sets a metadata entry, replacing any case-insensitive match.', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.upsert', kind: 'method', signature: 'upsert({ key, value }): void', doc: 'Adds or replaces a metadata entry (case-insensitive).', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.add', kind: 'method', signature: 'add({ key, value }): void', doc: 'Adds a metadata entry (replaces an existing one).', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.remove', kind: 'method', signature: 'remove(key: string): void', doc: 'Removes a metadata entry (case-insensitive).', contexts: GRPC_REQUEST },
  { path: 'pm.request.metadata.toObject', kind: 'method', signature: 'toObject(): Record<string, string>', doc: 'Copy of the metadata.', contexts: GRPC_REQUEST },
  { path: 'pm.request.payload', kind: 'property', signature: 'payload: object', doc: 'Request message; mutate or assign an object / JSON text in pre-request.', contexts: GRPC_REQUEST },
  { path: 'pm.request.body', kind: 'property', signature: 'body: object', doc: 'Alias of pm.request.payload.', contexts: GRPC_REQUEST },
  { path: 'pm.request.use_tls', kind: 'property', signature: 'use_tls: boolean', doc: 'Whether the call uses TLS.', contexts: GRPC_REQUEST },

  // pm.response --------------------------------------------------------------
  { path: 'pm.response', kind: 'namespace', signature: 'pm.response', doc: 'Response of the request (or of the previous workflow node). Writable in Before Response scripts.', contexts: ANY_RESPONSE },
  { path: 'pm.response.code', kind: 'property', signature: 'code: number', doc: 'HTTP status code (gRPC status code for gRPC).', contexts: ANY_RESPONSE },
  { path: 'pm.response.status', kind: 'property', signature: 'status: string', doc: 'Status text (gRPC status message).', contexts: ANY_RESPONSE },
  { path: 'pm.response.responseTime', kind: 'property', signature: 'responseTime: number', doc: 'Latency in milliseconds.', contexts: ANY_RESPONSE },
  { path: 'pm.response.responseSize', kind: 'property', signature: 'responseSize: number', doc: 'Body size in bytes.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.headers', kind: 'property', signature: 'headers: Record<string, string>', doc: 'Response headers (gRPC metadata); helpers get / has / toObject, plus upsert / set / add / remove in Before Response.', contexts: ANY_RESPONSE },
  { path: 'pm.response.headers.get', kind: 'method', signature: 'get(name: string): string | undefined', doc: 'Case-insensitive header lookup.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.headers.has', kind: 'method', signature: 'has(name: string): boolean', doc: 'Case-insensitive header check.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.headers.toObject', kind: 'method', signature: 'toObject(): Record<string, string>', doc: 'Copy of the headers.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.headers.upsert', kind: 'method', signature: 'upsert({ key, value }): void', doc: 'Adds or replaces a response header (case-insensitive).', contexts: BEFORE_RESPONSE },
  { path: 'pm.response.headers.set', kind: 'method', signature: 'set(name: string, value: any): void', doc: 'Sets a response header.', contexts: BEFORE_RESPONSE },
  { path: 'pm.response.headers.add', kind: 'method', signature: 'add({ key, value }): void', doc: 'Adds a response header (replaces an existing one).', contexts: BEFORE_RESPONSE },
  { path: 'pm.response.headers.remove', kind: 'method', signature: 'remove(name: string): void', doc: 'Removes a response header (case-insensitive).', contexts: BEFORE_RESPONSE },
  { path: 'pm.response.metadata', kind: 'property', signature: 'metadata: Record<string, string>', doc: 'gRPC response metadata (same helpers as headers).', contexts: ['grpc-before-response', 'grpc-post'] },
  { path: 'pm.response.body', kind: 'property', signature: 'body: string | object', doc: 'Response body (text for HTTP, message for gRPC). Assignable in Before Response.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.setBody', kind: 'method', signature: 'setBody(body: string | object): void', doc: 'Replaces the response body (objects become JSON for HTTP); size is recomputed.', contexts: BEFORE_RESPONSE },
  { path: 'pm.response.text', kind: 'method', signature: 'text(): string', doc: 'Body as text.', contexts: ANY_RESPONSE },
  { path: 'pm.response.json', kind: 'method', signature: 'json(): any', doc: 'Body parsed as JSON.', contexts: ANY_RESPONSE },
  { path: 'pm.response.to', kind: 'namespace', signature: 'to', doc: 'Response assertions, e.g. pm.response.to.have.status(200).', contexts: HOOK_RESPONSE },
  { path: 'pm.response.to.have', kind: 'namespace', signature: 'have', doc: 'Readability chain.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.to.be', kind: 'namespace', signature: 'be', doc: 'Readability chain.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.to.not', kind: 'namespace', signature: 'not', doc: 'Negates the following assertion.', contexts: HOOK_RESPONSE },
  { path: 'pm.response.to.status', kind: 'method', signature: 'status(expected: number | string): void', doc: 'Asserts the status code (number) or status text (string).', contexts: HOOK_RESPONSE },

  // Raw hook `response` global ----------------------------------------------
  { path: 'response.status_code', kind: 'property', signature: 'status_code: number', doc: 'Status code.', contexts: HOOK_RESPONSE },
  { path: 'response.headers', kind: 'property', signature: 'headers: Record<string, string>', doc: 'Response headers.', contexts: ['http-before-response', 'http-post', 'workflow-script'] },
  { path: 'response.body', kind: 'property', signature: 'body: string | object', doc: 'Raw body (assignable in Before Response).', contexts: HOOK_RESPONSE },
  { path: 'response.response_time_ms', kind: 'property', signature: 'response_time_ms: number', doc: 'Latency in milliseconds.', contexts: HOOK_RESPONSE },

  // Evaluate `request` binding ----------------------------------------------
  { path: 'request.status', kind: 'property', signature: 'status: number', doc: 'Previous node status code.', contexts: EVALUATE },
  { path: 'request.status_text', kind: 'property', signature: 'status_text: string', doc: 'Status text or gRPC status message.', contexts: EVALUATE },
  { path: 'request.headers', kind: 'property', signature: 'headers: Record<string, string>', doc: 'Headers (gRPC metadata).', contexts: EVALUATE },
  { path: 'request.body', kind: 'property', signature: 'body: any', doc: 'Parsed body.', contexts: EVALUATE },
  { path: 'request.body_text', kind: 'property', signature: 'body_text: string', doc: 'Body as text.', contexts: EVALUATE },
  { path: 'request.http', kind: 'namespace', signature: 'http', doc: 'HTTP view: status, statusText, headers, body, bodyText, responseTime.', contexts: EVALUATE },
  { path: 'request.http.status', kind: 'property', signature: 'status: number', doc: 'HTTP status code.', contexts: EVALUATE },
  { path: 'request.http.statusText', kind: 'property', signature: 'statusText: string', doc: 'HTTP status text.', contexts: EVALUATE },
  { path: 'request.http.headers', kind: 'property', signature: 'headers: Record<string, string>', doc: 'HTTP headers.', contexts: EVALUATE },
  { path: 'request.http.body', kind: 'property', signature: 'body: any', doc: 'Parsed body.', contexts: EVALUATE },
  { path: 'request.http.bodyText', kind: 'property', signature: 'bodyText: string', doc: 'Body as text.', contexts: EVALUATE },
  { path: 'request.http.responseTime', kind: 'property', signature: 'responseTime: number', doc: 'Latency in milliseconds.', contexts: EVALUATE },
  { path: 'request.grpc', kind: 'namespace', signature: 'grpc', doc: 'gRPC view: status, statusMessage, metadata, body, responseTime.', contexts: EVALUATE },
  { path: 'request.grpc.status', kind: 'property', signature: 'status: number', doc: 'gRPC status code.', contexts: EVALUATE },
  { path: 'request.grpc.statusMessage', kind: 'property', signature: 'statusMessage: string', doc: 'gRPC status message.', contexts: EVALUATE },
  { path: 'request.grpc.metadata', kind: 'property', signature: 'metadata: Record<string, string>', doc: 'Response metadata.', contexts: EVALUATE },
  { path: 'request.grpc.body', kind: 'property', signature: 'body: any', doc: 'Response message.', contexts: EVALUATE },
  { path: 'request.grpc.responseTime', kind: 'property', signature: 'responseTime: number', doc: 'Latency in milliseconds.', contexts: EVALUATE },
  { path: 'request.fix', kind: 'property', signature: 'fix: object | null', doc: 'Parsed FIX message, when the previous node was FIX.', contexts: EVALUATE },
];

const extraEntries: ScriptCompletionEntry[] = [];

/**
 * Adds entries to the default catalog (e.g. from the module implementing a new `pm.*` API).
 * Returns a function that removes them again.
 */
export function registerScriptCompletions(entries: readonly ScriptCompletionEntry[]): () => void {
  extraEntries.push(...entries);
  return () => {
    for (const entry of entries) {
      const idx = extraEntries.indexOf(entry);
      if (idx >= 0) extraEntries.splice(idx, 1);
    }
  };
}

export function getScriptCompletionCatalog(): readonly ScriptCompletionEntry[] {
  return extraEntries.length > 0 ? [...BUILTIN_SCRIPT_COMPLETIONS, ...extraEntries] : BUILTIN_SCRIPT_COMPLETIONS;
}

/**
 * Chains whose language words are transparent: everything after `prefix` that is in `skip`
 * is dropped before lookup, so `pm.response.to.not.have.` resolves to `pm.response.to`.
 */
interface ChainAlias {
  contexts: readonly ScriptContext[];
  prefix: string;
  skip: ReadonlySet<string>;
}

const CHAIN_ALIASES: readonly ChainAlias[] = [
  {
    contexts: HOOK,
    prefix: 'pm.expect()',
    skip: new Set(['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'does', 'still', 'not', 'deep']),
  },
  { contexts: EVALUATE, prefix: 'pm.expect().to', skip: new Set(['not']) },
  { contexts: HOOK_RESPONSE, prefix: 'pm.response.to', skip: new Set(['to', 'be', 'have', 'and', 'not']) },
];

function matchesContext(contexts: readonly ScriptContext[] | undefined, context: ScriptCompletionContext): boolean {
  return !contexts || context === 'any' || contexts.includes(context);
}

function parentPath(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx < 0 ? '' : path.slice(0, idx);
}

function lastSegment(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx < 0 ? path : path.slice(idx + 1);
}

/** Applies chain aliases (`pm.expect().to.be` -> `pm.expect()` in hook contexts). */
export function normalizeScriptPath(path: string, context: ScriptCompletionContext = 'any'): string {
  for (const alias of CHAIN_ALIASES) {
    if (!matchesContext(alias.contexts, context)) continue;
    if (path !== alias.prefix && !path.startsWith(`${alias.prefix}.`)) continue;
    const rest = path.slice(alias.prefix.length).split('.').filter(Boolean);
    const kept = rest.filter((seg) => !alias.skip.has(seg));
    return [alias.prefix, ...kept].join('.');
  }
  return path;
}

/** Catalog entries directly under `parent` (`''` for globals) that exist in `context`. */
export function getScriptMembers(
  parent: string,
  context: ScriptCompletionContext = 'any',
  catalog: readonly ScriptCompletionEntry[] = getScriptCompletionCatalog()
): ScriptCompletionEntry[] {
  const target = normalizeScriptPath(parent, context);
  const seen = new Set<string>();
  const out: ScriptCompletionEntry[] = [];
  for (const entry of catalog) {
    if (parentPath(entry.path) !== target || !matchesContext(entry.contexts, context)) continue;
    const name = lastSegment(entry.path);
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(entry);
  }
  return out;
}

/** Looks up one catalog entry by exact path. */
export function findScriptEntry(
  path: string,
  context: ScriptCompletionContext = 'any',
  catalog: readonly ScriptCompletionEntry[] = getScriptCompletionCatalog()
): ScriptCompletionEntry | undefined {
  const target = normalizeScriptPath(path, context);
  return catalog.find((e) => e.path === target && matchesContext(e.contexts, context));
}

/** Right-aligned type badge derived from a signature: `get(k): string` -> `string`, `code: number` -> `number`. */
export function signatureType(signature: string, kind: ScriptEntryKind): string {
  if (kind === 'method') {
    const close = signature.lastIndexOf(')');
    const tail = close >= 0 ? signature.slice(close + 1).trim() : '';
    return tail.startsWith(':') ? tail.slice(1).trim() : 'fn';
  }
  const colon = signature.indexOf(':');
  if (colon >= 0) return signature.slice(colon + 1).trim();
  return kind === 'property' ? '' : kind;
}

function toCompletionItem(entry: ScriptCompletionEntry): CompletionItem {
  return {
    label: lastSegment(entry.path),
    kind: entry.kind === 'method' ? 'method' : entry.kind === 'property' ? 'property' : 'namespace',
    detail: signatureType(entry.signature, entry.kind) || undefined,
    signature: entry.signature,
    description: entry.doc,
  };
}

// ---------------------------------------------------------------------------
// Caret analysis
// ---------------------------------------------------------------------------

export interface ScriptScanState {
  /** 'code', or the quote char of the string the offset is in, or a comment marker. */
  mode: 'code' | "'" | '"' | '`' | 'line-comment' | 'block-comment';
  /** Offset of the opening quote when inside a string. */
  stringStart: number;
}

/**
 * Lexical state at `offset`: inside code, a string (with its opening quote offset) or a comment.
 * Handles escapes and `${...}` inside template literals; regex literals are treated as code.
 */
export function scanScriptState(text: string, offset: number): ScriptScanState {
  let mode: ScriptScanState['mode'] = 'code';
  let stringStart = -1;
  // Brace depth stack for `${ }` inside template literals.
  const templateStack: number[] = [];
  let braceDepth = 0;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (mode === 'line-comment') {
      if (ch === '\n') mode = 'code';
      continue;
    }
    if (mode === 'block-comment') {
      if (ch === '*' && next === '/') {
        mode = 'code';
        i++;
      }
      continue;
    }
    if (mode === "'" || mode === '"') {
      if (ch === '\\') i++;
      else if (ch === mode || ch === '\n') mode = 'code';
      continue;
    }
    if (mode === '`') {
      if (ch === '\\') i++;
      else if (ch === '`') mode = 'code';
      else if (ch === '$' && next === '{') {
        templateStack.push(braceDepth);
        mode = 'code';
        i++;
      }
      continue;
    }
    // code
    if (ch === '/' && next === '/') {
      mode = 'line-comment';
      i++;
    } else if (ch === '/' && next === '*') {
      mode = 'block-comment';
      i++;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      mode = ch;
      stringStart = i;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      if (templateStack.length > 0 && templateStack[templateStack.length - 1] === braceDepth) {
        templateStack.pop();
        mode = '`';
      } else {
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
  }
  return { mode, stringStart: mode === "'" || mode === '"' || mode === '`' ? stringStart : -1 };
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const IDENT_START = /[A-Za-z_$]/;

function skipSpaceBack(text: string, i: number): number {
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i--;
  return i;
}

/** Offset of the `(` matching the `)` at `close`, skipping nested parens and simple strings. */
function matchOpenParen(text: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const start = text.lastIndexOf(ch, i - 1);
      if (start < 0) return -1;
      i = start;
      continue;
    }
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Reads the member chain ending right before `end` (exclusive), where `text[end]` is the `.`.
 * Returns e.g. `pm.expect().to` or null when the receiver is not a plain identifier chain.
 */
export function readMemberChain(text: string, dotOffset: number): string | null {
  const segments: string[] = [];
  let i = dotOffset - 1;
  // Optional chaining `?.`
  if (text[i] === '?') i--;
  for (;;) {
    i = skipSpaceBack(text, i);
    let call = false;
    if (text[i] === ')') {
      const open = matchOpenParen(text, i);
      if (open < 0) return null;
      call = true;
      i = skipSpaceBack(text, open - 1);
    }
    const identEnd = i + 1;
    while (i >= 0 && IDENT_CHAR.test(text[i])) i--;
    const ident = text.slice(i + 1, identEnd);
    if (!ident || !IDENT_START.test(ident[0])) return null;
    segments.unshift(call ? `${ident}()` : ident);
    const before = skipSpaceBack(text, i);
    if (text[before] === '.') {
      i = before - 1;
      if (text[i] === '?') i--;
      continue;
    }
    break;
  }
  return segments.join('.');
}

const DECLARATION_BEFORE = /(?:^|[^A-Za-z0-9_$.])(?:const|let|var|function|class)\s+$/;
const VARIABLE_ARG_CALL = /\b(?:pm\s*\.\s*(?:environment|variables|workflow\s*\.\s*variables)\s*\.\s*(?:get|set|has))\s*\(\s*$/;

/**
 * Suggestions at `cursor`, or null when nothing applies. `items` is already ranked
 * (prefix matches first, then substring, catalog order within a group).
 */
export function getScriptCompletions(
  text: string,
  cursor: number,
  options: ScriptCompletionOptions = {}
): ScriptCompletionResult | null {
  const context = options.context ?? 'any';
  const catalog = options.catalog ?? getScriptCompletionCatalog();
  const state = scanScriptState(text, cursor);

  if (state.mode === "'" || state.mode === '"' || state.mode === '`') {
    const typed = text.slice(state.stringStart + 1, cursor);
    if (typed.includes('\n') || (state.mode === '`' && typed.includes('${'))) return null;
    if (!VARIABLE_ARG_CALL.test(text.slice(0, state.stringStart))) return null;
    const names = Array.from(new Set(options.variableNames ?? [])).sort((a, b) => a.localeCompare(b));
    const items = filterCompletionItems(
      names.map((name) => ({ label: name, kind: 'variable' as const, detail: 'variable' })),
      typed
    );
    let replaceEnd = cursor;
    while (replaceEnd < text.length && /[A-Za-z0-9_\-.$]/.test(text[replaceEnd])) replaceEnd++;
    return { kind: 'variable', replaceStart: state.stringStart + 1, replaceEnd, query: typed, items };
  }
  if (state.mode !== 'code') return null;

  let start = cursor;
  while (start > 0 && IDENT_CHAR.test(text[start - 1])) start--;
  let replaceEnd = cursor;
  while (replaceEnd < text.length && IDENT_CHAR.test(text[replaceEnd])) replaceEnd++;
  const query = text.slice(start, cursor);
  if (query && !IDENT_START.test(query[0])) return null;

  const beforeWord = skipSpaceBack(text, start - 1);
  if (text[beforeWord] === '.') {
    // `1.5` or `..` are not member accesses.
    if (/[0-9]/.test(text[beforeWord - 1] ?? '') && !IDENT_CHAR.test(text[beforeWord - 2] ?? '')) return null;
    const chain = readMemberChain(text, beforeWord);
    if (!chain) return null;
    const members = getScriptMembers(chain, context, catalog);
    if (members.length === 0) return null;
    const items = filterCompletionItems(members.map(toCompletionItem), query);
    return { kind: 'member', replaceStart: start, replaceEnd, query, items };
  }

  if (DECLARATION_BEFORE.test(text.slice(0, start))) return null;
  const items = filterCompletionItems(getScriptMembers('', context, catalog).map(toCompletionItem), query);
  return { kind: 'root', replaceStart: start, replaceEnd, query, items };
}

/** Whether suggestions should pop up while typing (Ctrl+Space always opens them). */
export function shouldAutoOpenScriptCompletion(result: ScriptCompletionResult | null): boolean {
  if (!result || result.items.length === 0) return false;
  if (result.kind === 'root') return result.query.length >= 2;
  return true;
}

/** Text after accepting `item`; methods get `()` with the caret inside when they take arguments. */
export function applyScriptCompletion(
  text: string,
  result: Pick<ScriptCompletionResult, 'replaceStart' | 'replaceEnd'>,
  item: CompletionItem
): { text: string; cursor: number } {
  const before = text.slice(0, result.replaceStart);
  const after = text.slice(result.replaceEnd);
  if (item.kind === 'method') {
    const takesArgs = !/^[^(]*\(\s*\)/.test(item.signature ?? '()');
    if (after.startsWith('(')) {
      return { text: before + item.label + after, cursor: before.length + item.label.length + 1 };
    }
    const inserted = `${item.label}()`;
    const cursor = before.length + item.label.length + (takesArgs ? 1 : 2);
    return { text: before + inserted + after, cursor };
  }
  return { text: before + item.label + after, cursor: before.length + item.label.length };
}
