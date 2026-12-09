import type { FixMessageEvent, WorkflowExtractorRule } from '@api-lab/api-types';

export interface WorkflowNodeOutput {
  nodeId: string;
  protocol?: 'http' | 'grpc' | 'fix' | 'utility';
  status_code?: number;
  status_text?: string;
  status_message?: string;
  response_time_ms?: number;
  response_size_bytes?: number;
  headers?: Record<string, string>;
  metadata?: Record<string, string>;
  body?: any;
  body_text?: string;
  fix_message?: FixMessageEvent;
  error?: string;
  /** Structured test results emitted by Evaluate / Post-script / Assert steps */
  tests?: Array<{
    id: string;
    name: string;
    passed: boolean;
    error?: string;
    actual?: any;
  }>;
  /** Arbitrary computed return value from Evaluate node */
  result?: any;
  /** Semantic source port that produced this output payload (e.g. 'tests', 'result', 'evals', 'success') */
  source_port?: string;
  /** Rows produced by a Custom Display node script (`pm.workflow.display.show`). */
  display_rows?: WorkflowDisplayRow[];
}

/** One `label : value` row of a Custom Display node. `value` is already formatted for display. */
export interface WorkflowDisplayRow {
  label: string;
  value: string;
  /** Type of the original value, used for muted rendering of `null` / `undefined`. */
  kind: 'string' | 'number' | 'boolean' | 'null' | 'undefined' | 'object';
}

export interface WorkflowExpressionContext {
  env: Record<string, string>;
  variables: Record<string, string>;
  nodes: Record<string, WorkflowNodeOutput>;
  prev?: WorkflowNodeOutput;
  trigger?: WorkflowNodeOutput;
}

/**
 * Splits a dot/bracket path such as `data.users[0].name` into segments `['data', 'users', '0', 'name']`.
 */
export function parsePathSegments(path: string): string[] {
  const segments: string[] = [];
  let current = '';
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (ch === '.') {
      if (current) {
        segments.push(current);
        current = '';
      }
    } else if (ch === '[') {
      if (current) {
        segments.push(current);
        current = '';
      }
      const closeIdx = path.indexOf(']', i);
      if (closeIdx === -1) {
        current += path.slice(i);
        break;
      }
      const inner = path.slice(i + 1, closeIdx).trim().replace(/^['"]|['"]$/g, '');
      if (inner !== '') segments.push(inner);
      i = closeIdx;
    } else {
      current += ch;
    }
  }
  if (current) segments.push(current);
  return segments;
}

/**
 * Resolves a dot/bracket path on a JSON value.
 */
export function getPathValue(obj: any, path: string): any {
  if (obj === undefined || obj === null) return undefined;
  const trimmed = path.trim();
  if (!trimmed) return obj;
  const segments = parsePathSegments(trimmed);
  let cursor = obj;
  for (const seg of segments) {
    if (cursor === undefined || cursor === null) return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (Number.isInteger(idx) && idx >= 0 && idx < cursor.length) {
        cursor = cursor[idx];
      } else {
        return undefined;
      }
    } else if (typeof cursor === 'object') {
      cursor = cursor[seg];
    } else {
      return undefined;
    }
  }
  return cursor;
}

function getHeaderCaseInsensitive(
  map: Record<string, string> | undefined,
  key: string
): string | undefined {
  if (!map) return undefined;
  if (map[key] !== undefined) return map[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Resolves FIX tag values from a FixMessageEvent.
 * Supports `55` (first match) and `270[1]` (nth repeating group occurrence).
 */
export function resolveFixTagValue(
  msg: FixMessageEvent | undefined,
  tagSpec: string
): string | undefined {
  if (!msg) return undefined;
  const match = /^(\d+)(?:\[(\d+)\])?$/.exec(tagSpec.trim());
  if (!match) return undefined;
  const tag = match[1];
  const index = match[2] !== undefined ? Number(match[2]) : 0;
  let seen = 0;
  for (const [fieldTag, fieldVal] of msg.fields || []) {
    if (fieldTag === tag) {
      if (seen === index) return fieldVal;
      seen++;
    }
  }
  return undefined;
}

function parseJsonSafe(raw: any): any {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return raw;
}

function resolveFromNodeOutput(output: WorkflowNodeOutput | undefined, fieldPath: string): any {
  if (!output) return undefined;
  const p = fieldPath.trim();
  if (!p) return output;

  if (p === 'status_code' || p === 'status') return output.status_code;
  if (p === 'status_text') return output.status_text;
  if (p === 'status_message') return output.status_message;
  if (p === 'response_time_ms') return output.response_time_ms;
  if (p === 'response_size_bytes' || p === 'body.size_bytes') return output.response_size_bytes;
  if (p === 'error') return output.error;

  if (p.startsWith('header.') || p.startsWith('headers.')) {
    const headerKey = p.slice(p.indexOf('.') + 1);
    return getHeaderCaseInsensitive(output.headers || output.metadata, headerKey);
  }
  if (p.startsWith('metadata.')) {
    const metaKey = p.slice('metadata.'.length);
    return getHeaderCaseInsensitive(output.metadata || output.headers, metaKey);
  }

  // FIX-specific targets
  if (output.fix_message) {
    if (p === 'msg_type') return output.fix_message.message_type;
    if (p === 'seq_num') return output.fix_message.sequence_number;
    if (p === 'is_admin') return output.fix_message.is_admin;
    if (p === 'raw') return output.fix_message.raw;
    if (p === 'direction') return output.fix_message.direction;
    if (p.startsWith('tag.') || p.startsWith('fields.')) {
      return resolveFixTagValue(output.fix_message, p.slice(p.indexOf('.') + 1));
    }
  }

  if (p === 'body.text') {
    if (typeof output.body_text === 'string') return output.body_text;
    if (typeof output.body === 'string') return output.body;
    return output.body !== undefined ? JSON.stringify(output.body) : '';
  }

  if (p === 'body.json') {
    return parseJsonSafe(output.body ?? output.body_text);
  }
  if (p.startsWith('body.json.') || p.startsWith('body.json[')) {
    const parsed = parseJsonSafe(output.body ?? output.body_text);
    const rest = p.startsWith('body.json.')
      ? p.slice('body.json.'.length)
      : p.slice('body.json'.length);
    return getPathValue(parsed, rest);
  }

  if (p === 'body') {
    return output.body ?? output.body_text;
  }
  if (p.startsWith('body.') || p.startsWith('body[')) {
    const parsed = parseJsonSafe(output.body ?? output.body_text);
    const rest = p.startsWith('body.')
      ? p.slice('body.'.length)
      : p.slice('body'.length);
    return getPathValue(parsed, rest);
  }

  // Fallback: direct path lookup against JSON body
  const parsedBody = parseJsonSafe(output.body ?? output.body_text);
  return getPathValue(parsedBody, p);
}

/**
 * Resolves any workflow expression path against runtime context.
 * Examples:
 * - `var.token` / `token`
 * - `nodes.step_login.body.json.token`
 * - `trigger.tag.55` / `trigger.body.price`
 * - `prev.status_code` / `status_code` / `body.json.id` / `tag.270[0]`
 */
export function resolveWorkflowValue(
  expr: string,
  ctx: WorkflowExpressionContext
): any {
  const trimmed = expr.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('var.')) {
    const key = trimmed.slice('var.'.length);
    return lookupVariable(key, ctx);
  }
  if (trimmed.startsWith('vars.')) {
    const key = trimmed.slice('vars.'.length);
    return lookupVariable(key, ctx);
  }
  if (trimmed.startsWith('env.')) {
    const key = trimmed.slice('env.'.length);
    return lookupMapCaseFallback(ctx.env, key);
  }

  // Loop iteration context (`{{loop.index}}`, `{{loop.iteration}}`, `{{loop.count}}`)
  if (trimmed.startsWith('loop.')) {
    const loopVal = lookupMapCaseFallback(ctx.variables, trimmed);
    if (loopVal !== undefined) return loopVal;
  }

  if (trimmed.startsWith('nodes.')) {
    const rest = trimmed.slice('nodes.'.length);
    const dotIdx = rest.indexOf('.');
    if (dotIdx === -1) return ctx.nodes[rest];
    const nodeId = rest.slice(0, dotIdx);
    const subPath = rest.slice(dotIdx + 1);
    return resolveFromNodeOutput(ctx.nodes[nodeId], subPath);
  }

  if (trimmed.startsWith('trigger.')) {
    return resolveFromNodeOutput(ctx.trigger, trimmed.slice('trigger.'.length));
  }
  if (trimmed === 'trigger') {
    return ctx.trigger;
  }

  if (trimmed.startsWith('prev.')) {
    return resolveFromNodeOutput(ctx.prev, trimmed.slice('prev.'.length));
  }
  if (trimmed === 'prev') {
    return ctx.prev;
  }

  // Check primary current output (`prev` or `trigger`) for protocol-aware fields
  const activeOutput = ctx.prev ?? ctx.trigger;
  if (activeOutput) {
    const resolved = resolveFromNodeOutput(activeOutput, trimmed);
    if (resolved !== undefined) return resolved;
  }

  // Finally check runtime variables and active workspace environment
  return lookupVariable(trimmed, ctx);
}

function lookupMapCaseFallback(
  map: Record<string, string> | undefined,
  key: string
): string | undefined {
  if (!map) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(map, lower)) return map[lower];
  const upper = key.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(map, upper)) return map[upper];
  return undefined;
}

export function lookupVariable(
  key: string,
  ctx: WorkflowExpressionContext
): string | undefined {
  const fromVars = lookupMapCaseFallback(ctx.variables, key);
  if (fromVars !== undefined) return fromVars;
  return lookupMapCaseFallback(ctx.env, key);
}

/**
 * Returns flattened environment + workflow variables suitable for native Tauri runners
 * (which resolve simple `{{KEY}}` variables).
 */
export function buildMergedVariableMap(ctx: WorkflowExpressionContext): Record<string, string> {
  return {
    ...ctx.env,
    ...ctx.variables,
  };
}

/**
 * Interpolates `{{...}}` placeholders supporting both simple variables (`{{TOKEN}}`)
 * and dotted/indexed workflow paths (`{{nodes.step1.body.json.id}}`, `{{trigger.tag.55}}`).
 *
 * A resolved string that itself contains placeholders (a variable built from other variables,
 * e.g. Start variable `PHONE = +62812{{ITERATION}}`) is expanded too, up to
 * WORKFLOW_TEMPLATE_MAX_DEPTH levels. A reference cycle is left as the literal placeholder.
 * Nested expansion larger than WORKFLOW_TEMPLATE_MAX_NESTED_CHARS throws.
 */
export function interpolateWorkflowTemplate(input: string, ctx: WorkflowExpressionContext): string {
  return interpolateTemplateAt(
    input,
    (expr) => resolveWorkflowValue(expr, ctx),
    0,
    new Set(),
    { remaining: WORKFLOW_TEMPLATE_MAX_NESTED_CHARS }
  );
}

/** How many levels of `{{var}}` references inside variable values are expanded. */
export const WORKFLOW_TEMPLATE_MAX_DEPTH = 8;

/**
 * Upper bound on the characters one template takes in from values resolved inside other values.
 * Distinct variables that each repeat the previous one several times grow exponentially within
 * the depth limit, and the cycle guard does not catch them. Values resolved directly from the
 * template (e.g. a large extracted response body) do not count.
 */
export const WORKFLOW_TEMPLATE_MAX_NESTED_CHARS = 16 * 1024 * 1024;

function interpolateTemplateAt(
  input: string,
  resolve: (expr: string) => any,
  depth: number,
  resolving: ReadonlySet<string>,
  budget: { remaining: number }
): string {
  if (!input || !input.includes('{{')) return input;
  return input.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (fullMatch, rawExpr: string) => {
    const exprKey = rawExpr.trim();
    if (resolving.has(exprKey)) return fullMatch;
    const val = resolve(rawExpr);
    if (val === undefined || val === null) {
      return fullMatch;
    }
    let text: string;
    if (typeof val === 'object') {
      try {
        text = JSON.stringify(val);
      } catch {
        text = String(val);
      }
    } else {
      text = String(val);
    }
    if (depth > 0) {
      budget.remaining -= text.length;
      if (budget.remaining < 0) {
        throw new Error(
          `Variable expansion is larger than ${WORKFLOW_TEMPLATE_MAX_NESTED_CHARS} characters; check for variables that repeat other variables`
        );
      }
    }
    if (typeof val !== 'string' || !text.includes('{{') || depth >= WORKFLOW_TEMPLATE_MAX_DEPTH) {
      return text;
    }
    const nested = new Set(resolving);
    nested.add(exprKey);
    return interpolateTemplateAt(text, resolve, depth + 1, nested, budget);
  });
}

/**
 * Expands `{{...}}` in `text` against a flat variable map only (no node outputs), including
 * references nested inside variable values. `selfKey` is the variable `text` was read from, so
 * a value that references itself stays literal at the first level, like `{{selfKey}}` would.
 */
export function expandWorkflowVariables(
  text: string,
  variables: Record<string, string>,
  selfKey?: string
): string {
  const ctx: WorkflowExpressionContext = { env: variables, variables, nodes: {} };
  // Plain names come from the map first, so `{{trigger}}` / `{{prev}}` read a variable of that
  // name (as the sender does) instead of a node-output selector that has no output here.
  const resolve = (expr: string) => lookupVariable(expr.trim(), ctx) ?? resolveWorkflowValue(expr, ctx);
  const resolving = selfKey === undefined ? new Set<string>() : new Set([selfKey]);
  return interpolateTemplateAt(text, resolve, 0, resolving, {
    remaining: WORKFLOW_TEMPLATE_MAX_NESTED_CHARS,
  });
}

export function interpolateWorkflowJson(
  val: any,
  ctx: WorkflowExpressionContext
): any {
  if (typeof val === 'string') {
    return interpolateWorkflowTemplate(val, ctx);
  }
  if (Array.isArray(val)) {
    return val.map((item) => interpolateWorkflowJson(item, ctx));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[interpolateWorkflowTemplate(k, ctx)] = interpolateWorkflowJson(v, ctx);
    }
    return out;
  }
  return val;
}

export function extractVariablesFromOutput(
  extractors: WorkflowExtractorRule[] | undefined,
  output: WorkflowNodeOutput,
  ctx: WorkflowExpressionContext
): Record<string, string> {
  const extracted: Record<string, string> = {};
  if (!extractors || extractors.length === 0) return extracted;

  const evalCtx: WorkflowExpressionContext = {
    ...ctx,
    prev: output,
  };

  for (const rule of extractors) {
    if (rule.enabled === false) continue;
    const varName = rule.variable?.trim();
    const source = rule.source?.trim();
    if (!varName || !source) continue;

    const val = resolveWorkflowValue(source, evalCtx);
    if (val !== undefined && val !== null) {
      extracted[varName] = typeof val === 'object' ? JSON.stringify(val) : String(val);
    }
  }
  return extracted;
}
