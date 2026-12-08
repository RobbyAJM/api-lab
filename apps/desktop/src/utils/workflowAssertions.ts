import type {
  WorkflowAssertionOperator,
  WorkflowAssertionRule,
} from '@api-lab/api-types';
import {
  buildMergedVariableMap,
  interpolateWorkflowTemplate,
  resolveWorkflowValue,
  type WorkflowExpressionContext,
  type WorkflowNodeOutput,
} from './workflowExpressions.ts';
import { runAfterHook, type HookTestResult } from './hookRunner.ts';

export interface WorkflowAssertionResult {
  id: string;
  name: string;
  target: string;
  operator: WorkflowAssertionOperator | 'script';
  expected?: string;
  actual?: any;
  passed: boolean;
  error?: string;
}

export interface WorkflowAssertionEvaluation {
  passed: boolean;
  results: WorkflowAssertionResult[];
  logs: string[];
  updatedVariables: Record<string, string>;
  environmentUpdates?: Record<string, string>;
  localUpdates?: Record<string, string>;
  /** `pm.workflow.variables.set` writes (persistent write-back candidates). */
  workflowUpdates?: Record<string, string>;
}

function valueTypeName(val: any): string {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

function isEmptyValue(val: any): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') return val.trim().length === 0;
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'object') return Object.keys(val).length === 0;
  return false;
}

function looseEquals(actual: any, expectedRaw: string): boolean {
  if (actual === undefined || actual === null) {
    return expectedRaw === '' || expectedRaw === 'null' || expectedRaw === 'undefined';
  }
  if (typeof actual === 'boolean') {
    return String(actual) === expectedRaw.toLowerCase();
  }
  if (typeof actual === 'number') {
    const num = Number(expectedRaw);
    if (!Number.isNaN(num) && expectedRaw.trim() !== '') {
      return actual === num;
    }
  }
  if (typeof actual === 'object') {
    try {
      return JSON.stringify(actual) === JSON.stringify(JSON.parse(expectedRaw));
    } catch {
      return JSON.stringify(actual) === expectedRaw;
    }
  }
  return String(actual) === expectedRaw;
}

function parseListExpected(expectedRaw: string): string[] {
  const trimmed = expectedRaw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
    } catch {
      // fall back to comma split
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function evaluateAssertionRule(
  rule: WorkflowAssertionRule,
  ctx: WorkflowExpressionContext
): WorkflowAssertionResult {
  const actual = resolveWorkflowValue(rule.target, ctx);
  const expected =
    rule.expected !== undefined
      ? interpolateWorkflowTemplate(rule.expected, ctx)
      : '';
  const name =
    rule.name?.trim() ||
    `${rule.target} ${rule.operator}${expected !== '' ? ` ${expected}` : ''}`;

  let passed = false;
  let error: string | undefined;

  try {
    switch (rule.operator) {
      case 'equals':
        passed = looseEquals(actual, expected);
        if (!passed) error = `Expected ${rule.target} to equal "${expected}", got ${formatActual(actual)}`;
        break;
      case 'not_equals':
        passed = !looseEquals(actual, expected);
        if (!passed) error = `Expected ${rule.target} not to equal "${expected}"`;
        break;
      case 'contains': {
        if (Array.isArray(actual)) {
          passed = actual.some((item) => looseEquals(item, expected));
        } else if (actual !== undefined && actual !== null) {
          const text = typeof actual === 'string' ? actual : JSON.stringify(actual);
          passed = text.includes(expected);
        }
        if (!passed) error = `Expected ${rule.target} (${formatActual(actual)}) to contain "${expected}"`;
        break;
      }
      case 'not_contains': {
        if (Array.isArray(actual)) {
          passed = !actual.some((item) => looseEquals(item, expected));
        } else if (actual !== undefined && actual !== null) {
          const text = typeof actual === 'string' ? actual : JSON.stringify(actual);
          passed = !text.includes(expected);
        } else {
          passed = true;
        }
        if (!passed) error = `Expected ${rule.target} not to contain "${expected}"`;
        break;
      }
      case 'matches_regex': {
        const re = new RegExp(expected);
        const text =
          actual === undefined || actual === null
            ? ''
            : typeof actual === 'string'
            ? actual
            : JSON.stringify(actual);
        passed = re.test(text);
        if (!passed) error = `Expected ${rule.target} (${formatActual(actual)}) to match /${expected}/`;
        break;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const actualNum = Number(actual);
        const expNum = Number(expected);
        if (actual === undefined || actual === null || Number.isNaN(actualNum) || Number.isNaN(expNum)) {
          passed = false;
          error = `Cannot compare ${formatActual(actual)} ${rule.operator} "${expected}" numerically`;
        } else {
          if (rule.operator === 'gt') passed = actualNum > expNum;
          if (rule.operator === 'gte') passed = actualNum >= expNum;
          if (rule.operator === 'lt') passed = actualNum < expNum;
          if (rule.operator === 'lte') passed = actualNum <= expNum;
          if (!passed) error = `Expected ${actualNum} ${rule.operator} ${expNum}`;
        }
        break;
      }
      case 'exists':
        passed = actual !== undefined && actual !== null;
        if (!passed) error = `Expected ${rule.target} to exist`;
        break;
      case 'not_exists':
        passed = actual === undefined || actual === null;
        if (!passed) error = `Expected ${rule.target} not to exist, got ${formatActual(actual)}`;
        break;
      case 'is_empty':
        passed = isEmptyValue(actual);
        if (!passed) error = `Expected ${rule.target} to be empty, got ${formatActual(actual)}`;
        break;
      case 'not_empty':
        passed = !isEmptyValue(actual);
        if (!passed) error = `Expected ${rule.target} not to be empty`;
        break;
      case 'type_is': {
        const actualType = valueTypeName(actual);
        passed = actualType === expected.toLowerCase();
        if (!passed) error = `Expected type "${expected}", got "${actualType}"`;
        break;
      }
      case 'in_list': {
        const candidates = parseListExpected(expected);
        passed = candidates.some((candidate) => looseEquals(actual, candidate));
        if (!passed) error = `Expected ${formatActual(actual)} to be in [${candidates.join(', ')}]`;
        break;
      }
      case 'length_eq':
      case 'length_gt': {
        const len =
          typeof actual === 'string' || Array.isArray(actual)
            ? actual.length
            : actual && typeof actual === 'object'
            ? Object.keys(actual).length
            : -1;
        const expLen = Number(expected);
        if (len < 0 || Number.isNaN(expLen)) {
          passed = false;
          error = `Cannot check length of ${formatActual(actual)}`;
        } else {
          passed = rule.operator === 'length_eq' ? len === expLen : len > expLen;
          if (!passed) error = `Expected length ${rule.operator === 'length_eq' ? '==' : '>'} ${expLen}, got ${len}`;
        }
        break;
      }
      default:
        passed = false;
        error = `Unknown assertion operator: ${String(rule.operator)}`;
    }
  } catch (err: any) {
    passed = false;
    error = err?.message || String(err);
  }

  return {
    id: rule.id,
    name,
    target: rule.target,
    operator: rule.operator,
    expected: rule.expected !== undefined ? expected : undefined,
    actual,
    passed,
    error,
  };
}

function formatActual(val: any): string {
  if (val === undefined) return 'undefined';
  if (val === null) return 'null';
  if (typeof val === 'string') return `"${val.length > 80 ? `${val.slice(0, 80)}...` : val}"`;
  try {
    const s = JSON.stringify(val);
    return s.length > 80 ? `${s.slice(0, 80)}...` : s;
  } catch {
    return String(val);
  }
}

export async function evaluateAssertions(
  rules: WorkflowAssertionRule[] | undefined,
  output: WorkflowNodeOutput | undefined,
  ctx: WorkflowExpressionContext,
  options?: {
    mode?: 'all' | 'any';
    script?: string;
  }
): Promise<WorkflowAssertionEvaluation> {
  const evalCtx: WorkflowExpressionContext = {
    ...ctx,
    prev: output ?? ctx.prev,
  };

  const activeRules = (rules || []).filter((r) => r.enabled !== false && r.target?.trim());
  const results: WorkflowAssertionResult[] = activeRules.map((rule) =>
    evaluateAssertionRule(rule, evalCtx)
  );
  const logs: string[] = [];
  let updatedVariables: Record<string, string> = { ...ctx.variables };
  const environmentUpdates: Record<string, string> = {};
  const localUpdates: Record<string, string> = {};
  const workflowUpdates: Record<string, string> = {};

  const script = options?.script?.trim();
  if (script) {
    const mergedVars = buildMergedVariableMap(evalCtx);
    const fakeReq = {
      url: '',
      method: output?.protocol?.toUpperCase() || 'WORKFLOW',
      headers: output?.headers || output?.metadata || {},
    };
    const fakeRes = {
      status_code: output?.status_code ?? 0,
      status_text: output?.status_text || output?.status_message || '',
      headers: output?.headers || output?.metadata || {},
      body:
        output?.fix_message !== undefined
          ? JSON.stringify(output.fix_message)
          : output?.body_text ??
            (typeof output?.body === 'string'
              ? output.body
              : JSON.stringify(output?.body ?? {})),
      response_time_ms: output?.response_time_ms ?? 0,
      response_size_bytes: output?.response_size_bytes ?? 0,
    };

    const hookRes = await runAfterHook(script, fakeReq, fakeRes, mergedVars, { workflow: true });
    logs.push(...hookRes.logs);

    // Preserve any variables written by pm.variables.set / pm.environment.set
    for (const [k, v] of Object.entries(hookRes.variables)) {
      if (mergedVars[k] !== v) {
        updatedVariables[k] = v;
      }
    }
    if (hookRes.environmentUpdates) {
      Object.assign(environmentUpdates, hookRes.environmentUpdates);
    }
    if (hookRes.localUpdates) {
      Object.assign(localUpdates, hookRes.localUpdates);
    }
    if (hookRes.workflowUpdates) {
      Object.assign(workflowUpdates, hookRes.workflowUpdates);
    }

    if (hookRes.error) {
      results.push({
        id: `script_err_${Date.now()}`,
        name: 'Assertion Script',
        target: 'script',
        operator: 'script',
        passed: false,
        error: hookRes.error,
      });
    }

    hookRes.tests.forEach((t: HookTestResult, idx: number) => {
      if (t.status === 'warn') {
        logs.push(`[WARN] "${t.name}" had no assertions (${t.warning || 'skipped'})`);
        return;
      }
      results.push({
        id: `script_test_${idx}`,
        name: t.name,
        target: 'pm.test',
        operator: 'script',
        passed: t.passed,
        error: t.error,
      });
    });
  }

  const mode = options?.mode || 'all';
  const passed =
    results.length === 0
      ? true
      : mode === 'any'
      ? results.some((r) => r.passed)
      : results.every((r) => r.passed);

  return {
    passed,
    results,
    logs,
    updatedVariables,
    environmentUpdates,
    localUpdates,
    workflowUpdates,
  };
}
