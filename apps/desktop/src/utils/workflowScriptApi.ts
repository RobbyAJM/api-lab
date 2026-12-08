/**
 * `pm.workflow` — script API only available inside workflow scripts (request pre/post scripts
 * run by the workflow runner, assert / condition / transform scripts and Evaluate nodes).
 *
 * `pm.workflow.variables.set(key, value)` updates the in-run value (like `pm.variables.set`) and
 * also records the write in `workflowUpdates`. After the run the runner writes recorded values of
 * persistent variables back into the workflow definition; writes to temporary or unknown keys
 * only live for the rest of the run. See `workflowPersistentVariables.ts` for precedence.
 */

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

export function createPmWorkflowApi(varMap: Record<string, string>, sinks: PmWorkflowSinks): PmWorkflowApi {
  return {
    variables: {
      get: (key) => varMap[key],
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
