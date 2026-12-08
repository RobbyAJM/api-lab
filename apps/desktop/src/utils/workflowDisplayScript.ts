/**
 * Custom Display node scripts (`display_format: 'custom'`).
 *
 * The script runs in the Evaluate node sandbox (`executeEvaluateScript`) with two extra
 * `pm.workflow` members:
 *
 * ```js
 * const input = pm.workflow.input.json();             // upstream output body, parsed
 * pm.workflow.input.get('details.code');              // dot / bracket path into it
 * pm.workflow.input.text();                           // raw upstream body text
 * pm.workflow.display.show('Email', pm.environment.get('EMAIL'));
 * pm.workflow.display.clear();                        // drop the rows shown so far
 * ```
 *
 * Every `show(label, value)` appends one `label : value` row; objects are shown as compact JSON.
 */
import {
  getPathValue,
  type WorkflowDisplayRow,
  type WorkflowExpressionContext,
  type WorkflowNodeOutput,
} from './workflowExpressions.ts';
import { executeEvaluateScript } from './workflowEvaluate.ts';
import type { WorkflowAssertionResult } from './workflowAssertions.ts';
import type { WorkflowDisplayFormat, WorkflowNodeData } from '@api-lab/api-types';

/** Upper bound on rows kept per run, so a runaway loop cannot flood the canvas. */
export const MAX_DISPLAY_ROWS = 200;

export const DEFAULT_DISPLAY_SCRIPT = [
  '// Each show(label, value) adds a "label : value" row to this node.',
  'const input = pm.workflow.input.json();',
  "pm.workflow.display.show('Input', input);",
  '',
].join('\n');

export interface PmWorkflowInputApi {
  /** Upstream output body, parsed as JSON. Throws when the body is text that is not JSON. */
  json: () => any;
  /** Upstream output body as text. */
  text: () => string;
  /** Value at a dot / bracket path (`details.code`, `items[0].id`) in the parsed body. */
  get: (path: string, defaultValue?: unknown) => any;
}

export interface PmWorkflowDisplayApi {
  /** Appends a `label : value` row. With a single argument the value is shown without a label. */
  show: (label: unknown, value?: unknown) => void;
  /** Removes every row shown so far in this run. */
  clear: () => void;
}

export function classifyDisplayValue(value: unknown): WorkflowDisplayRow['kind'] {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number' || typeof value === 'bigint') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'object') return 'object';
  return 'string';
}

/** Formats a shown value: strings verbatim, objects as compact JSON, `undefined` / `null` by name. */
export function formatDisplayValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  if (typeof value === 'function') return '[function]';
  return String(value);
}

export function buildDisplayRow(label: unknown, value: unknown): WorkflowDisplayRow {
  return {
    label: label === undefined || label === null ? '' : String(label),
    value: formatDisplayValue(value),
    kind: classifyDisplayValue(value),
  };
}

/** Text of the upstream output body (what `pm.workflow.input.text()` returns). */
export function getDisplayInputText(output: WorkflowNodeOutput | undefined): string {
  if (!output) return '';
  if (typeof output.body_text === 'string' && output.body_text !== '') return output.body_text;
  if (typeof output.body === 'string') return output.body;
  if (output.body === undefined || output.body === null) return output.body_text ?? '';
  try {
    return JSON.stringify(output.body);
  } catch {
    return String(output.body);
  }
}

/** Parsed upstream output body (what `pm.workflow.input.json()` returns). */
export function parseDisplayInputJson(output: WorkflowNodeOutput | undefined): any {
  if (!output) return null;
  const { body } = output;
  if (body !== undefined && body !== null && typeof body !== 'string') return body;
  const text = typeof body === 'string' ? body : output.body_text ?? '';
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('pm.workflow.input.json(): upstream output is not valid JSON');
  }
}

export function createWorkflowInputApi(output: WorkflowNodeOutput | undefined): PmWorkflowInputApi {
  return {
    json: () => parseDisplayInputJson(output),
    text: () => getDisplayInputText(output),
    get: (path, defaultValue) => {
      let parsed: any;
      try {
        parsed = parseDisplayInputJson(output);
      } catch {
        return defaultValue;
      }
      const value = getPathValue(parsed, String(path ?? ''));
      return value === undefined ? defaultValue : value;
    },
  };
}

export function createWorkflowDisplayApi(rows: WorkflowDisplayRow[]): PmWorkflowDisplayApi {
  return {
    show(label: unknown, value?: unknown) {
      if (rows.length >= MAX_DISPLAY_ROWS) return;
      // `show(value)` → unlabeled row
      const row = arguments.length < 2 ? buildDisplayRow('', label) : buildDisplayRow(label, value);
      rows.push(row);
    },
    clear() {
      rows.length = 0;
    },
  };
}

/** Plain-text form of the rows (`label: value` per line), used for copy-all and previews. */
export function formatDisplayRowsText(rows: readonly WorkflowDisplayRow[]): string {
  return rows.map((r) => (r.label ? `${r.label}: ${r.value}` : r.value)).join('\n');
}

export interface DisplayScriptExecutionResult {
  rows: WorkflowDisplayRow[];
  logs: string[];
  /** `pm.test` results written by the script (script errors are reported in `error`). */
  tests: WorkflowAssertionResult[];
  environmentUpdates?: Record<string, string>;
  localUpdates?: Record<string, string>;
  workflowUpdates?: Record<string, string>;
  error?: string;
}

/**
 * Runs a Custom Display script against the upstream output. Rows shown before a thrown error
 * are kept so partial output is still visible next to the error.
 */
export async function executeDisplayScript(params: {
  script: string;
  prevOutput?: WorkflowNodeOutput;
  ctx: WorkflowExpressionContext;
}): Promise<DisplayScriptExecutionResult> {
  const rows: WorkflowDisplayRow[] = [];
  if (!(params.script || '').trim()) return { rows, logs: [], tests: [] };

  const result = await executeEvaluateScript({
    script: params.script,
    language: 'js',
    prevOutput: params.prevOutput,
    ctx: params.ctx,
    workflowExtensions: {
      input: createWorkflowInputApi(params.prevOutput),
      display: createWorkflowDisplayApi(rows),
    },
  });

  return {
    rows,
    logs: result.logs,
    // The sandbox adds a synthetic failed test for thrown errors; the display node shows `error`.
    tests: result.tests.filter((t) => t.target !== 'evaluate'),
    environmentUpdates: result.environmentUpdates,
    localUpdates: result.localUpdates,
    workflowUpdates: result.workflowUpdates,
    error: result.error,
  };
}

/** Node output stored for a Custom Display node run (rendered by `DisplayNodeCard`). */
export function buildDisplayScriptOutput(
  nodeId: string,
  result: Pick<DisplayScriptExecutionResult, 'rows' | 'tests' | 'error'>
): WorkflowNodeOutput {
  return {
    nodeId,
    protocol: 'utility',
    source_port: 'display',
    status_text: result.error
      ? 'Script error'
      : `${result.rows.length} row${result.rows.length === 1 ? '' : 's'}`,
    display_rows: result.rows,
    body: result.rows.map(({ label, value }) => ({ label, value })),
    body_text: formatDisplayRowsText(result.rows),
    ...(result.tests.length > 0
      ? {
          tests: result.tests.map((t) => ({
            id: t.id,
            name: t.name,
            passed: t.passed,
            error: t.error,
            actual: t.actual,
          })),
        }
      : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

/**
 * Node-data patch for a format change. Switching to `custom` seeds the starter script when the
 * node has none yet, so the editor never opens empty; an existing script is kept as is.
 */
export function buildDisplayFormatPatch(
  format: WorkflowDisplayFormat,
  data: Pick<WorkflowNodeData, 'display_script'>
): Partial<WorkflowNodeData> {
  if (format === 'custom' && !(data.display_script || '').trim()) {
    return { display_format: format, display_script: DEFAULT_DISPLAY_SCRIPT };
  }
  return { display_format: format };
}
