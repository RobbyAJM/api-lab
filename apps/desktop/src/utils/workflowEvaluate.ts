import type { WorkflowEvaluateInputBinding } from '@api-lab/api-types';
import {
  buildMergedVariableMap,
  getPathValue,
  type WorkflowExpressionContext,
  type WorkflowNodeOutput,
} from './workflowExpressions.ts';
import { createPmWorkflowApi } from './workflowScriptApi.ts';
import type { WorkflowAssertionResult } from './workflowAssertions.ts';

export interface EvaluateNodeExecutionResult {
  passed: boolean;
  returnValue: any;
  tests: WorkflowAssertionResult[];
  logs: string[];
  updatedVariables: Record<string, string>;
  environmentUpdates?: Record<string, string>;
  localUpdates?: Record<string, string>;
  /** `pm.workflow.variables.set` writes (persistent write-back candidates). */
  workflowUpdates?: Record<string, string>;
  error?: string;
}

/**
 * Shapes an upstream WorkflowNodeOutput into a Postman Flows + API Lab friendly
 * `request` object so scripts can access `request.http.status`, `request.http.body`,
 * `request.grpc.status`, `request.fix`, `request.status_code`, etc.
 */
export function buildEvaluateRequestBinding(output: WorkflowNodeOutput | undefined): Record<string, any> {
  if (!output) {
    return {
      http: { status: 0, statusText: '', headers: {}, body: null, bodyText: '', responseTime: 0 },
      grpc: { status: 0, statusMessage: '', metadata: {}, body: null, responseTime: 0 },
      fix: null,
      status: 0,
      status_code: 0,
      headers: {},
      body: null,
      body_text: '',
      tests: [],
    };
  }

  return {
    http: {
      status: output.status_code ?? 0,
      statusText: output.status_text ?? '',
      headers: output.headers ?? {},
      body: output.body ?? null,
      bodyText:
        output.body_text ??
        (typeof output.body === 'string' ? output.body : JSON.stringify(output.body ?? null)),
      responseTime: output.response_time_ms ?? 0,
    },
    grpc: {
      status: output.status_code ?? 0,
      statusMessage: output.status_message ?? '',
      metadata: output.metadata ?? {},
      body: output.body ?? null,
      responseTime: output.response_time_ms ?? 0,
    },
    fix: output.fix_message ?? null,
    status: output.status_code ?? 0,
    status_code: output.status_code ?? 0,
    status_text: output.status_text ?? output.status_message ?? '',
    headers: output.headers ?? output.metadata ?? {},
    metadata: output.metadata ?? {},
    body: output.body ?? null,
    body_text: output.body_text ?? '',
    result: output.result,
    tests: output.tests ?? [],
    error: output.error,
  };
}

/**
 * Performs lightweight TypeScript type-annotation stripping so simple TS code inside
 * Evaluate nodes (variable/param/return type annotations and `as Type` casts) runs cleanly
 * in the browser JS engine without external runtime dependencies.
 */
export function stripLightTypeScriptTypes(source: string): string {
  let code = source;
  // Remove simple `const|let|var name: Type =` annotations (avoiding object literals / ternary)
  code = code.replace(
    /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$.<>\[\]\s|&?]*?(?=\s*=)/g,
    '$1 $2'
  );
  // Remove simple `as Type` casts
  code = code.replace(
    /\s+as\s+(?:const|[A-Za-z_$][\w$.<>\[\]|&]*)(?=[\s;,)\]}]|$)/g,
    ''
  );
  return code;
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

function isValidJsIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

/**
 * Executes an `evaluate` node script with `pm.test`, `pm.expect`, `pm.variables`,
 * `pm.response`, and all configured input variable bindings (default `request`).
 */
export async function executeEvaluateScript(params: {
  script: string;
  language?: 'js' | 'ts';
  inputs?: WorkflowEvaluateInputBinding[];
  prevOutput?: WorkflowNodeOutput;
  ctx: WorkflowExpressionContext;
}): Promise<EvaluateNodeExecutionResult> {
  const { script, language = 'ts', inputs, prevOutput, ctx } = params;
  const trimmed = (script || '').trim();
  if (!trimmed) {
    return {
      passed: true,
      returnValue: prevOutput?.body ?? prevOutput?.result ?? null,
      tests: [],
      logs: [],
      updatedVariables: {},
    };
  }

  const baseVars = buildMergedVariableMap(ctx);
  const varMap: Record<string, string> = { ...baseVars };
  const environmentUpdates: Record<string, string> = {};
  const localUpdates: Record<string, string> = {};
  const workflowUpdates: Record<string, string> = {};
  const tests: WorkflowAssertionResult[] = [];
  const logs: string[] = [];
  const pendingPromises: Promise<void>[] = [];

  let currentAssertionCount = 0;

  const pmVariables = {
    get: (key: string) => varMap[key],
    set: (key: string, val: any) => {
      const strVal = String(val);
      varMap[key] = strVal;
      localUpdates[key] = strVal;
    },
    has: (key: string) => Object.prototype.hasOwnProperty.call(varMap, key),
    toObject: () => ({ ...varMap }),
  };

  const pmEnvironment = {
    get: (key: string) => varMap[key],
    set: (key: string, val: any) => {
      const strVal = String(val);
      varMap[key] = strVal;
      environmentUpdates[key] = strVal;
    },
    has: (key: string) => Object.prototype.hasOwnProperty.call(varMap, key),
    toObject: () => ({ ...varMap }),
  };

  const pmResponse = {
    code: prevOutput?.status_code ?? 0,
    status: prevOutput?.status_text || prevOutput?.status_message || '',
    responseTime: prevOutput?.response_time_ms ?? 0,
    headers: prevOutput?.headers || prevOutput?.metadata || {},
    text: () => {
      if (typeof prevOutput?.body_text === 'string') return prevOutput.body_text;
      if (typeof prevOutput?.body === 'string') return prevOutput.body;
      return JSON.stringify(prevOutput?.body ?? null);
    },
    json: () => {
      if (prevOutput?.body && typeof prevOutput.body === 'object') return prevOutput.body;
      if (typeof prevOutput?.body_text === 'string') {
        return JSON.parse(prevOutput.body_text || '{}');
      }
      return prevOutput?.body ?? null;
    },
  };

  const buildExpect = (val: any) => {
    currentAssertionCount++;
    const makeChain = (negate: boolean) => {
      const check = (cond: boolean, msg: string) => {
        const ok = negate ? !cond : cond;
        if (!ok) throw new Error(negate ? `Negated assertion failed: ${msg}` : msg);
      };
      const api = {
        equal: (expected: any) => check(val === expected, `Expected ${val} to equal ${expected}`),
        eql: (expected: any) =>
          check(
            JSON.stringify(val) === JSON.stringify(expected),
            `Expected ${JSON.stringify(val)} to deep-equal ${JSON.stringify(expected)}`
          ),
        include: (needle: any) => {
          if (typeof val === 'string') {
            check(val.includes(String(needle)), `Expected "${val}" to include "${needle}"`);
          } else if (Array.isArray(val)) {
            check(val.includes(needle), `Expected array to include ${needle}`);
          } else {
            check(false, `Cannot check include on ${typeof val}`);
          }
        },
        be: {
          equal: (expected: any) => check(val === expected, `Expected ${val} to equal ${expected}`),
          true: () => check(val === true, `Expected true but got ${val}`),
          false: () => check(val === false, `Expected false but got ${val}`),
          ok: () => check(Boolean(val), `Expected truthy value but got ${val}`),
          null: () => check(val === null, `Expected null but got ${val}`),
          undefined: () => check(val === undefined, `Expected undefined but got ${val}`),
          below: (expected: number) =>
            check(typeof val === 'number' && val < expected, `Expected ${val} to be below ${expected}`),
          above: (expected: number) =>
            check(typeof val === 'number' && val > expected, `Expected ${val} to be above ${expected}`),
          an: (expectedType: string) => {
            const actualType = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
            check(actualType === expectedType, `Expected type ${expectedType} but got ${actualType}`);
          },
          a: (expectedType: string) => {
            const actualType = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
            check(actualType === expectedType, `Expected type ${expectedType} but got ${actualType}`);
          },
        },
        have: {
          property: (prop: string) =>
            check(
              val !== null && typeof val === 'object' && prop in val,
              `Expected object to have property "${prop}"`
            ),
          lengthOf: (len: number) =>
            check(
              (typeof val === 'string' || Array.isArray(val)) && val.length === len,
              `Expected length ${len} but got ${val?.length}`
            ),
        },
      };
      return api;
    };

    const positive = makeChain(false);
    const negative = makeChain(true);
    return {
      to: {
        ...positive,
        not: negative,
      },
    };
  };

  const pm = {
    variables: pmVariables,
    environment: pmEnvironment,
    response: pmResponse,
    workflow: createPmWorkflowApi(varMap, { localUpdates, workflowUpdates }),
    test: (name: string, fn: () => void | Promise<void>) => {
      currentAssertionCount = 0;
      const testId = `eval_test_${tests.length}`;
      try {
        const ret = fn();
        if (ret && typeof (ret as any).then === 'function') {
          const p = (ret as Promise<void>)
            .then(() => {
              if (currentAssertionCount === 0) {
                logs.push(`[WARN] "${name}" had no assertions (skipped)`);
                return;
              }
              tests.push({
                id: testId,
                name,
                target: 'pm.test',
                operator: 'script',
                passed: true,
              });
            })
            .catch((err) => {
              tests.push({
                id: testId,
                name,
                target: 'pm.test',
                operator: 'script',
                passed: false,
                error: err?.message || String(err),
              });
            });
          pendingPromises.push(p);
        } else {
          if (currentAssertionCount === 0) {
            logs.push(`[WARN] "${name}" had no assertions (skipped)`);
          } else {
            tests.push({
              id: testId,
              name,
              target: 'pm.test',
              operator: 'script',
              passed: true,
            });
          }
        }
      } catch (err: any) {
        tests.push({
          id: testId,
          name,
          target: 'pm.test',
          operator: 'script',
          passed: false,
          error: err?.message || String(err),
        });
      }
    },
    expect: buildExpect,
  };

  const safeConsole = {
    log: (...args: any[]) => logs.push(args.map(formatLogArg).join(' ')),
    warn: (...args: any[]) => logs.push('[WARN] ' + args.map(formatLogArg).join(' ')),
    error: (...args: any[]) => logs.push('[ERROR] ' + args.map(formatLogArg).join(' ')),
  };

  // Build input variable bindings (always ensuring `request` is bound)
  const requestBinding = buildEvaluateRequestBinding(prevOutput);
  const bindingNames: string[] = [];
  const bindingValues: any[] = [];
  const seenNames = new Set<string>(['pm', 'variables', 'console', 'prev', 'nodes']);

  const effectiveInputs: WorkflowEvaluateInputBinding[] =
    inputs && inputs.length > 0
      ? inputs
      : [{ id: 'default_req', name: 'request', path: '' }];

  for (const input of effectiveInputs) {
    const cleanName = (input.name || '').trim();
    if (!cleanName || !isValidJsIdentifier(cleanName) || seenNames.has(cleanName)) continue;
    seenNames.add(cleanName);
    const trimmedPath = (input.path || '').trim();
    let val: any;
    if (trimmedPath) {
      val = getPathValue(requestBinding, trimmedPath);
      if (val === undefined) {
        val = getPathValue(prevOutput, trimmedPath);
      }
    } else if (cleanName === 'request' || effectiveInputs.indexOf(input) === 0) {
      val = requestBinding;
    } else {
      val = varMap[cleanName] ?? requestBinding;
    }
    bindingNames.push(cleanName);
    bindingValues.push(val);
  }

  if (!seenNames.has('request')) {
    bindingNames.push('request');
    bindingValues.push(requestBinding);
  }

  const executableCode = language === 'ts' ? stripLightTypeScriptTypes(trimmed) : trimmed;

  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction(
      'pm',
      'variables',
      'console',
      'prev',
      'nodes',
      ...bindingNames,
      executableCode
    );
    const returnValue = await fn(
      pm,
      varMap,
      safeConsole,
      prevOutput,
      ctx.nodes,
      ...bindingValues
    );
    if (pendingPromises.length > 0) {
      await Promise.all(pendingPromises);
    }

    const updatedVariables: Record<string, string> = {};
    for (const [k, v] of Object.entries(varMap)) {
      const strVal = String(v);
      if (baseVars[k] !== strVal) {
        updatedVariables[k] = strVal;
        if (!(k in environmentUpdates)) {
          localUpdates[k] = strVal;
        }
      }
    }

    const passed = tests.length === 0 ? true : tests.every((t) => t.passed);
    return {
      passed,
      returnValue,
      tests,
      logs,
      updatedVariables,
      environmentUpdates,
      localUpdates,
      workflowUpdates,
    };
  } catch (err: any) {
    const message = err?.message || String(err);
    const updatedVariables: Record<string, string> = {};
    for (const [k, v] of Object.entries(varMap)) {
      const strVal = String(v);
      if (baseVars[k] !== strVal) {
        updatedVariables[k] = strVal;
        if (!(k in environmentUpdates)) {
          localUpdates[k] = strVal;
        }
      }
    }
    tests.push({
      id: `eval_err_${Date.now()}`,
      name: 'Evaluate Script Error',
      target: 'evaluate',
      operator: 'script',
      passed: false,
      error: message,
    });
    return {
      passed: false,
      returnValue: undefined,
      tests,
      logs,
      updatedVariables,
      environmentUpdates,
      localUpdates,
      workflowUpdates,
      error: message,
    };
  }
}
