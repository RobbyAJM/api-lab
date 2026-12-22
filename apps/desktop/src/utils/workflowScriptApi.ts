/**
 * `pm.workflow` — script API only available inside workflow scripts (request pre/post scripts
 * run by the workflow runner, assert / condition / transform scripts and Evaluate nodes).
 *
 * `pm.workflow.variables.set(key, value)` updates the in-run value (like `pm.variables.set`) and
 * also records the write in `workflowUpdates`. After the run the runner writes recorded values of
 * persistent variables back into the workflow definition; writes to temporary or unknown keys
 * only live for the rest of the run. See `workflowPersistentVariables.ts` for precedence.
 */

import { replaceInTemplate } from './template.ts';
import { expandWorkflowVariables } from './workflowExpressions.ts';

export interface PmWorkflowVariablesApi {
  get: (key: string) => string | undefined;
  set: (key: string, value: unknown) => void;
  has: (key: string) => boolean;
  toObject: () => Record<string, string>;
}

export interface PmWorkflowApi {
  variables: PmWorkflowVariablesApi;
}

export interface PmWorkflowSinks {
  /** Receives every `pm.workflow.variables.set` (in-run value). */
  localUpdates?: Record<string, string>;
  /** Receives every `pm.workflow.variables.set` (candidate for persistent write-back). */
  workflowUpdates: Record<string, string>;
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * Script read of a variable inside a workflow run. A value built from other variables (Start
 * variable `EMAIL = qa_{{ITERATION}}@mail.test`) is returned expanded against the current map,
 * so a later `set('ITERATION', ...)` shows up in the next read. The map keeps the raw template.
 */
export function readExpandedVariable(varMap: Record<string, string>, key: string): string | undefined {
  const raw = varMap[key];
  if (typeof raw !== 'string' || !raw.includes('{{')) return raw;
  return expandWorkflowVariables(raw, varMap, key);
}

/**
 * `pm.variables.replaceIn(text)` inside a workflow run: same placeholders the workflow request
 * builder resolves (`{{NAME}}`, `{{ NAME }}`, `{{var.NAME}}`, `{{env.NAME}}`), including
 * references nested inside variable values, and built-ins (`{{$guid}}`). Unknown names and
 * cycles stay as-is.
 */
export function replaceWorkflowVariablesIn(text: unknown, varMap: Record<string, string>): string {
  return replaceInTemplate(expandWorkflowVariables(stringifyValue(text), varMap), varMap);
}

export function createPmWorkflowApi(varMap: Record<string, string>, sinks: PmWorkflowSinks): PmWorkflowApi {
  return {
    variables: {
      get: (key) => readExpandedVariable(varMap, key),
      set: (key, value) => {
        const k = String(key ?? '').trim();
        if (!k) return;
        const strVal = stringifyValue(value);
        varMap[k] = strVal;
        if (sinks.localUpdates) sinks.localUpdates[k] = strVal;
        sinks.workflowUpdates[k] = strVal;
      },
      has: (key) => Object.prototype.hasOwnProperty.call(varMap, key),
      toObject: () => ({ ...varMap }),
    },
  };
}
