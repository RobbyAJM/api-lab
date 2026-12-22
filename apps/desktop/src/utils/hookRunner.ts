import { createPmWorkflowApi, readExpandedVariable, replaceWorkflowVariablesIn } from './workflowScriptApi.ts';
import {
  createScriptRequestApi,
  createScriptResponseApi,
  isGrpcResponseShape,
  measureBodyBytes,
  normalizeResponseBody,
  replaceVariablesLikeSender,
} from './scriptMessageApi.ts';
import { readVariable } from './template.ts';

export interface HookTestResult {
  name: string;
  passed: boolean;
  status?: 'pass' | 'fail' | 'warn';
  warning?: string;
  error?: string;
}

export interface HttpRequestContext {
  url: string;
  method: string;
  headers: Record<string, string>;
  query_params?: [string, string][];
  body?: string;
  body_type?: string;
  auth?: any;
}

export interface HttpResponseContext {
  status_code: number;
  status_text?: string;
  headers: Record<string, string>;
  body: string;
  /** Exact bytes when the body is binary. */
  body_base64?: string;
  response_time_ms?: number;
  response_size_bytes?: number;
}

export interface GrpcRequestContext {
  server_address: string;
  service: string;
  method: string;
  metadata: Record<string, string>;
  payload: any;
  use_tls?: boolean;
}

export interface GrpcResponseContext {
  status_code: number;
  status_message?: string;
  metadata: Record<string, string>;
  body: any;
  response_time_ms?: number;
  response_size_bytes?: number;
}

export type HookRequestContext = HttpRequestContext | GrpcRequestContext;
export type HookResponseContext = HttpResponseContext | GrpcResponseContext;

export interface HookExecutionResult<TReq> {
  request: TReq;
  variables: Record<string, string>;
  environmentUpdates?: Record<string, string>;
  localUpdates?: Record<string, string>;
  /** `pm.workflow.variables.set` writes (only when run with `{ workflow: true }`). */
  workflowUpdates?: Record<string, string>;
  /** The `pm.context` object after the script (same object as `options.context` when given). */
  context: ScriptSendContext;
  tests: HookTestResult[];
  logs: string[];
  error?: string;
}

/** Result of {@link runBeforeResponseHook}: the hook result plus the (possibly) modified response. */
export interface BeforeResponseHookResult<TReq, TRes> extends HookExecutionResult<TReq> {
  /** The response after the script ran (a copy; the input response is never mutated). */
  response: TRes;
  /** True when the script changed the body or the headers/metadata. */
  responseModified: boolean;
}

function collectLocalDirectUpdates(
  initialVars: Record<string, string>,
  finalVars: Record<string, string>,
  environmentUpdates: Record<string, string>,
  localUpdates: Record<string, string>
): void {
  for (const [k, v] of Object.entries(finalVars)) {
    const strVal = String(v);
    if (initialVars[k] !== strVal && !(k in environmentUpdates)) {
      localUpdates[k] = strVal;
    }
  }
}

/**
 * `pm.context`: per-send, in-memory values shared by every script of one send
 * (Pre-request -> Before Response -> Post-response, and across a script chain).
 * Holds any value (e.g. a `CryptoKey`); never persisted or synced. Create a fresh `{}`
 * per send (per node execution in workflows) and pass the same object to every phase.
 */
export type ScriptSendContext = Record<string, any>;

/** Fresh `pm.context` for one send. */
export function createScriptSendContext(): ScriptSendContext {
  return {};
}

export interface HookRunOptions {
  /** Expose `pm.workflow` (workflow runner scripts only). */
  workflow?: boolean;
  /** Shared `pm.context` for this send; used by reference. A new `{}` is used when omitted. */
  context?: ScriptSendContext;
}

/** Script phases, in the order they run around one send. */
export type HookPhase = 'pre-request' | 'before-response' | 'post-response';

const PHASE_ERROR_PREFIX: Record<HookPhase, string> = {
  'pre-request': 'Pre-request Script Error',
  'before-response': 'Before-response Script Error',
  'post-response': 'Post-response Script Error',
};

function isGrpcResponse(res: any): res is GrpcResponseContext {
  return isGrpcResponseShape(res);
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function emptyResult<TReq>(
  request: TReq,
  variables: Record<string, string>,
  options?: HookRunOptions
): HookExecutionResult<TReq> {
  return {
    request,
    variables: { ...variables },
    context: options?.context ?? createScriptSendContext(),
    environmentUpdates: {},
    localUpdates: {},
    tests: [],
    logs: [],
  };
}

/** Values the plain `request.x = ...` form can leave behind are normalized like `pm.request` writes. */
function normalizeRequestAfterScript(req: Record<string, any>): void {
  if (typeof req.method === 'string' && 'url' in req) req.method = req.method.trim().toUpperCase();
  if ('url' in req && req.body !== undefined && req.body !== null && typeof req.body !== 'string') {
    req.body = JSON.stringify(req.body);
  }
}

/**
 * Shared executor: runs `script` with `pm`, the plain-object aliases and a captured console.
 * `res` (when given) is the response the script sees; it is mutated only when `writableResponse`.
 */
async function executeHookScript<TReq extends HookRequestContext>(
  phase: HookPhase,
  script: string,
  reqClone: TReq,
  res: HookResponseContext | undefined,
  variables: Record<string, string>,
  options: HookRunOptions | undefined,
  writableResponse: boolean
): Promise<HookExecutionResult<TReq>> {
  const varMap = { ...variables };
  const environmentUpdates: Record<string, string> = {};
  const localUpdates: Record<string, string> = {};
  const workflowUpdates: Record<string, string> | undefined = options?.workflow ? {} : undefined;
  const tests: HookTestResult[] = [];
  const logs: string[] = [];
  const pendingPromises: Promise<void>[] = [];
  const context = options?.context ?? createScriptSendContext();

  const pm = buildPmContext(
    reqClone,
    res,
    varMap,
    tests,
    pendingPromises,
    environmentUpdates,
    localUpdates,
    workflowUpdates,
    writableResponse,
    context
  );

  const safeConsole = {
    log: (...args: any[]) => logs.push(args.map(formatLogArg).join(' ')),
    warn: (...args: any[]) => logs.push('[WARN] ' + args.map(formatLogArg).join(' ')),
    error: (...args: any[]) => logs.push('[ERROR] ' + args.map(formatLogArg).join(' ')),
  };

  let error: string | undefined;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    if (res) {
      const runner = new AsyncFunction('pm', 'request', 'response', 'variables', 'console', script);
      await runner(pm, reqClone, writableResponse ? createWritableResponseAlias(res) : res, varMap, safeConsole);
    } else {
      const runner = new AsyncFunction('pm', 'request', 'variables', 'console', script);
      await runner(pm, reqClone, varMap, safeConsole);
    }
  } catch (err: any) {
    error = `${PHASE_ERROR_PREFIX[phase]}: ${formatScriptError(err)}`;
  }
  // Async pm.test callbacks settle before the result is built, also when the script threw,
  // so none of them can write into a response that was already returned.
  if (pendingPromises.length > 0) {
    await Promise.allSettled(pendingPromises);
  }

  if (phase === 'pre-request') normalizeRequestAfterScript(reqClone as Record<string, any>);
  collectLocalDirectUpdates(variables, varMap, environmentUpdates, localUpdates);

  return {
    request: reqClone,
    variables: varMap,
    context,
    environmentUpdates,
    localUpdates,
    workflowUpdates,
    tests,
    logs,
    ...(error ? { error } : {}),
  };
}

/** Message of a thrown value; never throws itself (e.g. `throw Object.create(null)`). */
export function formatScriptError(err: unknown): string {
  try {
    const message = (err as any)?.message;
    if (message !== undefined && message !== null) return String(message);
    return String(err);
  } catch {
    return 'Script threw a value that cannot be converted to text';
  }
}

/**
 * The plain `response` alias in Before Response: a body written through it is normalized
 * once, at write time, exactly like `pm.response.body = ...` / `setBody(...)`.
 */
function createWritableResponseAlias(res: HookResponseContext): HookResponseContext {
  const grpc = isGrpcResponse(res);
  return new Proxy(res, {
    set(target, prop, value) {
      (target as any)[prop] = prop === 'body' ? normalizeResponseBody(value, grpc) : value;
      return true;
    },
  });
}

/**
 * Pre Request phase. Runs before the request is sent; the returned `request` is the one
 * to send (method, url, body, body type, headers / gRPC payload and metadata may all have
 * been overridden). The input request is never mutated.
 */
export async function runBeforeHook<TReq extends HookRequestContext>(
  script: string,
  request: TReq,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<HookExecutionResult<TReq>> {
  if (!script || !script.trim()) return emptyResult(request, variables, options);
  return executeHookScript('pre-request', script, cloneJson(request), undefined, variables, options, false);
}

/**
 * Before Response phase. Runs after the response arrives and before the viewer and the
 * After Response phase. `pm.response` is writable (`body`, `setBody`, headers/metadata);
 * the returned `response` carries the changes with `response_size_bytes` recomputed when
 * the body changed. The input response is never mutated.
 */
export async function runBeforeResponseHook<
  TReq extends HookRequestContext,
  TRes extends HookResponseContext,
>(
  script: string,
  request: TReq,
  response: TRes,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<BeforeResponseHookResult<TReq, TRes>> {
  if (!script || !script.trim()) {
    return { ...emptyResult(request, variables, options), response, responseModified: false };
  }
  const resClone = cloneJson(response);
  const result = await executeHookScript(
    'before-response',
    script,
    cloneJson(request),
    resClone,
    variables,
    options,
    true
  );
  const grpc = isGrpcResponse(resClone);
  // Every body write was normalized when it happened (pm.response and the plain alias), so an
  // untouched body (e.g. a gRPC string) stays exactly as received.
  const bodyChanged = !deepEqual(resClone.body, response.body);
  const mapKey = grpc ? 'metadata' : 'headers';
  const headersChanged = !deepEqual(
    (resClone as any)[mapKey] || {},
    (response as any)[mapKey] || {}
  );
  // Only the body and headers / metadata can be rewritten. Status, error and timing stay as
  // received (a write to them through the plain `response` alias is ignored), so a script
  // can never turn a failed call into a successful one for the workflow runner.
  const finalResponse = cloneJson(response);
  finalResponse.body = resClone.body;
  (finalResponse as any)[mapKey] = (resClone as any)[mapKey];
  if (bodyChanged) {
    finalResponse.response_size_bytes = measureBodyBytes(resClone.body);
    // The script's body replaces the received bytes.
    if (!grpc) delete (finalResponse as HttpResponseContext).body_base64;
  }
  return { ...result, response: finalResponse, responseModified: bodyChanged || headersChanged };
}

/**
 * Post Response phase. Runs after Before Response; `pm.response` is read-only and should be
 * the response returned by {@link runBeforeResponseHook}.
 */
export async function runAfterHook<
  TReq extends HookRequestContext,
  TRes extends HookResponseContext,
>(
  script: string,
  request: TReq,
  response: TRes,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<HookExecutionResult<TReq>> {
  if (!script || !script.trim()) return emptyResult(request, variables, options);
  // A copy: nested writes (e.g. `response.body.items.length = 0`) never reach the stored
  // response or the next script of the chain.
  return executeHookScript('post-response', script, cloneJson(request), cloneJson(response), variables, options, false);
}

/**
 * Original (wire) response kept next to the script-modified one so the viewer can offer a
 * Raw toggle. Present on a stored response only when a Before Response script changed it.
 */
export interface ScriptOriginalResponse {
  headers?: Record<string, string>;
  metadata?: Record<string, string>;
  body: any;
  body_base64?: string;
  response_size_bytes: number;
}

/**
 * Builds the response to store/show: the modified response, plus `original_response` when
 * the Before Response script changed it (absent otherwise).
 */
export function withOriginalResponse<TRes extends HookResponseContext>(
  original: TRes,
  result: Pick<BeforeResponseHookResult<unknown, TRes>, 'response' | 'responseModified'>
): TRes & { original_response?: ScriptOriginalResponse } {
  if (!result.responseModified) return original;
  const grpc = isGrpcResponse(original);
  const kept: ScriptOriginalResponse = grpc
    ? {
        metadata: (original as GrpcResponseContext).metadata || {},
        body: original.body,
        response_size_bytes: original.response_size_bytes ?? measureBodyBytes(original.body),
      }
    : {
        headers: (original as HttpResponseContext).headers || {},
        body: original.body,
        ...((original as HttpResponseContext).body_base64 !== undefined
          ? { body_base64: (original as HttpResponseContext).body_base64 }
          : {}),
        response_size_bytes: original.response_size_bytes ?? measureBodyBytes(original.body),
      };
  return { ...result.response, original_response: kept };
}

function formatLogArg(arg: any): string {
  // String objects (e.g. pm.request.url) log as their text, not as JSON.
  if (arg instanceof String) return String(arg);
  if (typeof arg === 'object' && arg !== null) {
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }
  return String(arg);
}

/** Deep equality in the spirit of Chai's `eql`: same type, same keys, recursively equal values. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  );
}

function describeType(val: unknown): string {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

/** Language chains that Chai treats as no-ops (`to`, `be`, `have`, ...). */
const CHAI_LANGUAGE_CHAINS = [
  'to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'does', 'still',
];

/**
 * Builds a Chai-compatible expectation for `pm.expect(val)`.
 *
 * `onAssert` is called once per evaluated assertion, so an expectation that is
 * never evaluated (e.g. an unsupported property) does not count towards a test
 * passing. Property-style assertions (`.to.be.true`) assert on access and return
 * a no-op function so the call form (`.to.be.true()`) keeps working.
 */
export function createExpectation(val: unknown, onAssert: () => void = () => {}): any {
  const flags = { negate: false, deep: false };
  const chain: any = {};

  const check = (pass: boolean, message: string, negatedMessage: string) => {
    onAssert();
    if (flags.negate ? pass : !pass) {
      throw new Error(flags.negate ? negatedMessage : message);
    }
  };
  const show = (v: unknown) => formatLogArg(v);
  const isEqual = (a: unknown, b: unknown) => (flags.deep ? deepEqual(a, b) : a === b);
  const defineGetter = (name: string, get: () => unknown) =>
    Object.defineProperty(chain, name, { get, enumerable: false, configurable: true });
  const noop = () => {};

  for (const word of CHAI_LANGUAGE_CHAINS) defineGetter(word, () => chain);
  defineGetter('not', () => {
    flags.negate = !flags.negate;
    return chain;
  });
  defineGetter('deep', () => {
    flags.deep = true;
    return chain;
  });

  defineGetter('true', () => {
    check(val === true, `Expected ${show(val)} to be true`, `Expected ${show(val)} not to be true`);
    return noop;
  });
  defineGetter('false', () => {
    check(val === false, `Expected ${show(val)} to be false`, `Expected ${show(val)} not to be false`);
    return noop;
  });

  const equal = (expected: unknown) => {
    check(
      isEqual(val, expected),
      `Expected ${show(val)} to ${flags.deep ? 'deeply ' : ''}equal ${show(expected)}`,
      `Expected ${show(val)} not to ${flags.deep ? 'deeply ' : ''}equal ${show(expected)}`
    );
    return chain;
  };
  chain.equal = equal;
  chain.equals = equal;
  chain.eq = equal;

  const eql = (expected: unknown) => {
    check(
      deepEqual(val, expected),
      `Expected ${show(val)} to deeply equal ${show(expected)}`,
      `Expected ${show(val)} not to deeply equal ${show(expected)}`
    );
    return chain;
  };
  chain.eql = eql;
  chain.eqls = eql;

  chain.above = (n: number) => {
    check(
      typeof val === 'number' && val > n,
      `Expected ${show(val)} to be above ${n}`,
      `Expected ${show(val)} not to be above ${n}`
    );
    return chain;
  };
  chain.below = (n: number) => {
    check(
      typeof val === 'number' && val < n,
      `Expected ${show(val)} to be below ${n}`,
      `Expected ${show(val)} not to be below ${n}`
    );
    return chain;
  };

  const typeCheck = (expectedType: string) => {
    const actualType = describeType(val);
    const wanted = String(expectedType).toLowerCase();
    check(
      actualType === wanted,
      `Expected type ${wanted} but got ${actualType}`,
      `Expected ${show(val)} not to be of type ${wanted}`
    );
    return chain;
  };
  chain.a = typeCheck;
  chain.an = typeCheck;

  const include = (needle: unknown) => {
    let pass: boolean;
    if (typeof val === 'string') {
      pass = val.includes(String(needle));
    } else if (Array.isArray(val)) {
      pass = flags.deep ? val.some((item) => deepEqual(item, needle)) : val.includes(needle);
    } else if (val !== null && typeof val === 'object' && needle !== null && typeof needle === 'object') {
      const subset = needle as Record<string, unknown>;
      pass = Object.keys(subset).every(
        (key) => key in (val as object) && isEqual((val as Record<string, unknown>)[key], subset[key])
      );
    } else {
      pass = false;
    }
    check(
      pass,
      `Expected ${show(val)} to include ${show(needle)}`,
      `Expected ${show(val)} not to include ${show(needle)}`
    );
    return chain;
  };
  chain.include = include;
  chain.includes = include;
  chain.contain = include;
  chain.contains = include;

  chain.property = function property(name: string, ...rest: unknown[]) {
    const hasProp = val !== null && val !== undefined && name in Object(val);
    if (rest.length === 0) {
      check(
        hasProp,
        `Expected ${show(val)} to have property '${name}'`,
        `Expected ${show(val)} not to have property '${name}'`
      );
    } else {
      const actual = hasProp ? (val as Record<string, unknown>)[name] : undefined;
      check(
        hasProp && isEqual(actual, rest[0]),
        `Expected ${show(val)} to have property '${name}' of ${show(rest[0])}, but got ${show(actual)}`,
        `Expected ${show(val)} not to have property '${name}' of ${show(rest[0])}`
      );
    }
    return chain;
  };

  chain.oneOf = (list: unknown[]) => {
    const items = Array.isArray(list) ? list : [];
    check(
      items.some((item) => isEqual(val, item)),
      `Expected ${show(val)} to be one of ${show(items)}`,
      `Expected ${show(val)} not to be one of ${show(items)}`
    );
    return chain;
  };

  return chain;
}

/**
 * Builds `pm.response.to` with `have.status(code | reason)` and its `not` form.
 */
export function createResponseAssertions(
  code: number,
  statusText: string,
  onAssert: () => void = () => {}
): any {
  const build = (negate: boolean): any => {
    const status = (expected: number | string) => {
      onAssert();
      const pass = typeof expected === 'string' ? statusText === expected : code === expected;
      if (negate ? pass : !pass) {
        const actual = typeof expected === 'string' ? `'${statusText}'` : String(code);
        const shown = typeof expected === 'string' ? `'${expected}'` : String(expected);
        throw new Error(
          negate
            ? `Expected response not to have status ${shown}`
            : `Expected response to have status ${shown} but got ${actual}`
        );
      }
    };
    const node: any = { status };
    for (const word of ['to', 'be', 'have', 'and']) {
      Object.defineProperty(node, word, { get: () => node, enumerable: false });
    }
    Object.defineProperty(node, 'not', { get: () => build(!negate), enumerable: false });
    return node;
  };
  return build(false);
}

function buildPmContext(
  req: HookRequestContext,
  res: HookResponseContext | undefined,
  varMap: Record<string, string>,
  tests: HookTestResult[],
  pendingPromises?: Promise<void>[],
  environmentUpdates?: Record<string, string>,
  localUpdates?: Record<string, string>,
  workflowUpdates?: Record<string, string>,
  writableResponse = false,
  context: ScriptSendContext = createScriptSendContext()
) {
  let currentAssertionCount = 0;
  const countAssertion = () => {
    currentAssertionCount++;
  };

  // Reads and replaceIn give what the request will be sent with. Workflow runs also know
  // `{{var.NAME}}` and `{{env.NAME}}`.
  const isWorkflow = workflowUpdates !== undefined;
  const getVariable = isWorkflow
    ? (key: string) => readExpandedVariable(varMap, key)
    : (key: string) => readVariable(key, varMap);
  const replaceIn = isWorkflow
    ? (text: unknown) => replaceWorkflowVariablesIn(text, varMap)
    : (text: unknown) => replaceVariablesLikeSender(text, varMap);

  const pmVariables = {
    get: getVariable,
    set: (key: string, val: any) => {
      const strVal = String(val);
      varMap[key] = strVal;
      if (localUpdates) localUpdates[key] = strVal;
    },
    has: (key: string) => Object.prototype.hasOwnProperty.call(varMap, key),
    toObject: () => ({ ...varMap }),
    replaceIn,
  };

  const pmEnvironment = {
    get: getVariable,
    set: (key: string, val: any) => {
      const strVal = String(val);
      varMap[key] = strVal;
      if (environmentUpdates) environmentUpdates[key] = strVal;
    },
    has: (key: string) => Object.prototype.hasOwnProperty.call(varMap, key),
    toObject: () => ({ ...varMap }),
    replaceIn,
  };

  const pmRequest = createScriptRequestApi(req as Record<string, any>, {
    variables: varMap,
    ...(isWorkflow ? { resolve: (text: string) => replaceWorkflowVariablesIn(text, varMap) } : {}),
  });

  let pmResponse: any = undefined;
  if (res) {
    const isGrpc = isGrpcResponse(res);
    const statusText = isGrpc
      ? (res as GrpcResponseContext).status_message || ''
      : (res as HttpResponseContext).status_text || '';
    pmResponse = createScriptResponseApi(res, {
      writable: writableResponse,
      assertions: createResponseAssertions(res.status_code, statusText, countAssertion),
    });
  }

  const pm = {
    variables: pmVariables,
    environment: pmEnvironment,
    // Collections imported from Postman keep their variables in the environment.
    collectionVariables: pmEnvironment,
    request: pmRequest,
    response: pmResponse,
    context,
    test: (name: string, fn: () => void | Promise<void>) => {
      currentAssertionCount = 0;
      try {
        const ret = fn();
        if (ret && typeof (ret as any).then === 'function') {
          const promise = (ret as Promise<void>)
            .then(() => {
              if (currentAssertionCount === 0) {
                tests.push({
                  name,
                  passed: false,
                  status: 'warn',
                  warning: 'zero assertions',
                });
              } else {
                tests.push({ name, passed: true, status: 'pass' });
              }
            })
            .catch((err) => {
              tests.push({
                name,
                passed: false,
                status: 'fail',
                error: err.message,
              });
            });
          if (pendingPromises) {
            pendingPromises.push(promise);
          }
        } else {
          if (currentAssertionCount === 0) {
            tests.push({
              name,
              passed: false,
              status: 'warn',
              warning: 'zero assertions',
            });
          } else {
            tests.push({ name, passed: true, status: 'pass' });
          }
        }
      } catch (err: any) {
        tests.push({
          name,
          passed: false,
          status: 'fail',
          error: err.message,
        });
      }
    },
    expect: (val: any) => createExpectation(val, countAssertion),
    ...(workflowUpdates ? { workflow: createPmWorkflowApi(varMap, { localUpdates, workflowUpdates }) } : {}),
  };

  return pm;
}
