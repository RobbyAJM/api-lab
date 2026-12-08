import { createContext, useContext } from 'react';
import type { WorkflowVariableLookup } from '../../utils/variableHover';

/**
 * Workflow variables visible to `{{var}}` inputs inside the workflow editor (node settings).
 * When provided, `VariableInput` / `JsonEditor` treat these names as defined and
 * `VariableHoverCard` resolves them before falling back to environment variables.
 */
export interface WorkflowVariableContextValue {
  lookup: WorkflowVariableLookup;
  /** Every workflow variable name, including values whose node has not run yet. */
  keys: readonly string[];
}

export const WorkflowVariableContext = createContext<WorkflowVariableContextValue | null>(null);

export function useWorkflowVariableContext(): WorkflowVariableContextValue | null {
  return useContext(WorkflowVariableContext);
}
