import { createPmWorkflowApi } from './workflowScriptApi.ts';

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
  tests: HookTestResult[];
  logs: string[];
  error?: string;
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

export interface HookRunOptions {
  /** Expose `pm.workflow` (workflow runner scripts only). */
  workflow?: boolean;
}

function isGrpcResponse(res: any): res is GrpcResponseContext {
  return 'status_message' in res || ('metadata' in res && !('headers' in res));
}

/**
 * Runs a Before (Pre-request) hook script written in JavaScript.
 * Allows modifying request parameters and reading/writing environment variables.
 */
export async function runBeforeHook<TReq extends HookRequestContext>(
  script: string,
  request: TReq,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<HookExecutionResult<TReq>> {
  if (!script || !script.trim()) {
    return {
      request,
      variables: { ...variables },
      environmentUpdates: {},
      localUpdates: {},
      tests: [],
      logs: [],
    };
  }

  // Deep clone request and variables so mutations are controlled
  const reqClone = JSON.parse(JSON.stringify(request)) as TReq;
  const varMap = { ...variables };
  const environmentUpdates: Record<string, string> = {};
  const localUpdates: Record<string, string> = {};
  const workflowUpdates: Record<string, string> | undefined = options?.workflow ? {} : undefined;
  const tests: HookTestResult[] = [];
  const logs: string[] = [];
  const pendingPromises: Promise<void>[] = [];

  const pm = buildPmContext(
    reqClone,
    undefined,
    varMap,
    tests,
    pendingPromises,
    environmentUpdates,
    localUpdates,
    workflowUpdates
  );

  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runner = new AsyncFunction(
      'pm',
      'request',
      'variables',
      'console',
      script
    );

    const safeConsole = {
      log: (...args: any[]) => logs.push(args.map(formatLogArg).join(' ')),
      warn: (...args: any[]) => logs.push('[WARN] ' + args.map(formatLogArg).join(' ')),
      error: (...args: any[]) => logs.push('[ERROR] ' + args.map(formatLogArg).join(' ')),
    };

    await runner(pm, reqClone, varMap, safeConsole);
    if (pendingPromises.length > 0) {
      await Promise.all(pendingPromises);
    }

    collectLocalDirectUpdates(variables, varMap, environmentUpdates, localUpdates);

    return {
      request: reqClone,
      variables: varMap,
      environmentUpdates,
      localUpdates,
      workflowUpdates,
      tests,
      logs,
    };
  } catch (err: any) {
    collectLocalDirectUpdates(variables, varMap, environmentUpdates, localUpdates);
    return {
      request: reqClone,
      variables: varMap,
      environmentUpdates,
      localUpdates,
      workflowUpdates,
      tests,
      logs,
      error: `Pre-request Script Error: ${err.message}`,
    };
  }
}

/**
 * Runs an After (Post-response / Test) hook script written in JavaScript.
 * Allows assertions, inspecting response data, and updating environment variables.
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
  if (!script || !script.trim()) {
    return {
      request,
      variables: { ...variables },
      environmentUpdates: {},
      localUpdates: {},
      tests: [],
      logs: [],
    };
  }

  const reqClone = JSON.parse(JSON.stringify(request)) as TReq;
  const varMap = { ...variables };
  const environmentUpdates: Record<string, string> = {};
  const localUpdates: Record<string, string> = {};
  const workflowUpdates: Record<string, string> | undefined = options?.workflow ? {} : undefined;
  const tests: HookTestResult[] = [];
  const logs: string[] = [];
  const pendingPromises: Promise<void>[] = [];

  const pm = buildPmContext(
    reqClone,
    response,
    varMap,
    tests,
    pendingPromises,
    environmentUpdates,
    localUpdates,
    workflowUpdates
  );

  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runner = new AsyncFunction(
      'pm',
      'request',
      'response',
      'variables',
      'console',
      script
    );

    const safeConsole = {
      log: (...args: any[]) => logs.push(args.map(formatLogArg).join(' ')),
      warn: (...args: any[]) => logs.push('[WARN] ' + args.map(formatLogArg).join(' ')),
      error: (...args: any[]) => logs.push('[ERROR] ' + args.map(formatLogArg).join(' ')),
    };

    await runner(pm, reqClone, response, varMap, safeConsole);
    if (pendingPromises.length > 0) {
      await Promise.all(pendingPromises);
    }

    collectLocalDirectUpdates(variables, varMap, environmentUpdates, localUpdates);

    return {
      request: reqClone,
      variables: varMap,
      environmentUpdates,
      localUpdates,
      workflowUpdates,
      tests,
      logs,
    };
  } catch (err: any) {
    collectLocalDirectUpdates(variables, varMap, environmentUpdates, localUpdates);
    return {
      request: reqClone,
      variables: varMap,
      environmentUpdates,
      localUpdates,
      workflowUpdates,
      tests,
      logs,
      error: `Post-response Script Error: ${err.message}`,
    };
  }
}

function formatLogArg(arg: any): string {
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
  workflowUpdates?: Record<string, string>
) {
  let currentAssertionCount = 0;
  const countAssertion = () => {
    currentAssertionCount++;
  };

  const pmVariables = {
    get: (key: string) => varMap[key],
    set: (key: string, val: any) => {
      const strVal = String(val);
      varMap[key] = strVal;
      if (localUpdates) localUpdates[key] = strVal;
    },
    has: (key: string) => Object.prototype.hasOwnProperty.call(varMap, key),
    toObject: () => ({ ...varMap }),
  };

  const pmEnvironment = {
    get: (key: string) => varMap[key],
    set: (key: string, val: any) => {
      const strVal = String(val);
      varMap[key] = strVal;
      if (environmentUpdates) environmentUpdates[key] = strVal;
    },
    has: (key: string) => Object.prototype.hasOwnProperty.call(varMap, key),
    toObject: () => ({ ...varMap }),
  };

  const pmRequest: any = { ...req };
  if ('headers' in req) {
    if (!req.headers) (req as any).headers = {};
    const rawHeaders = req.headers;
    pmRequest.headers = new Proxy(rawHeaders, {
      get(target: any, prop: string | symbol) {
        if (prop === 'get') {
          return (k: string) => {
            if (target[k] !== undefined) return target[k];
            const lower = String(k).toLowerCase();
            for (const key of Object.keys(target)) {
              if (key.toLowerCase() === lower) return target[key];
            }
            return undefined;
          };
        }
        if (prop === 'set') return (k: string, v: any) => { target[k] = String(v); };
        if (prop === 'add') return (k: string, v: any) => { target[k] = String(v); };
        return target[prop as string];
      },
      set(target: any, prop: string | symbol, value: any) {
        target[prop as string] = String(value);
        return true;
      },
    });
  }
  if ('metadata' in req) {
    if (!req.metadata) (req as any).metadata = {};
    const rawMetadata = req.metadata;
    pmRequest.metadata = new Proxy(rawMetadata, {
      get(target: any, prop: string | symbol) {
        if (prop === 'get') {
          return (k: string) => {
            if (target[k] !== undefined) return target[k];
            const lower = String(k).toLowerCase();
            for (const key of Object.keys(target)) {
              if (key.toLowerCase() === lower) return target[key];
            }
            return undefined;
          };
        }
        if (prop === 'set') return (k: string, v: any) => { target[k] = String(v); };
        return target[prop as string];
      },
      set(target: any, prop: string | symbol, value: any) {
        target[prop as string] = String(value);
        return true;
      },
    });
  }

  let pmResponse: any = undefined;
  if (res) {
    const isGrpc = isGrpcResponse(res);
    pmResponse = {
      code: res.status_code,
      status: isGrpc
        ? (res as GrpcResponseContext).status_message || ''
        : (res as HttpResponseContext).status_text || '',
      responseTime: res.response_time_ms || 0,
      headers: isGrpc
        ? (res as GrpcResponseContext).metadata || {}
        : (res as HttpResponseContext).headers || {},
      text: () => {
        if (typeof res.body === 'string') return res.body;
        return JSON.stringify(res.body);
      },
      json: () => {
        if (typeof res.body === 'object' && res.body !== null) {
          return res.body;
        }
        if (typeof res.body === 'string') {
          return JSON.parse(res.body || '{}');
        }
        return res.body;
      },
    };
    pmResponse.to = createResponseAssertions(pmResponse.code, pmResponse.status, countAssertion);
  }

  const pm = {
    variables: pmVariables,
    environment: pmEnvironment,
    request: pmRequest,
    response: pmResponse,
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
