import { useMemo } from 'react';
import type { WorkflowDefinition } from '@api-lab/api-types';
import { EMPTY_WORKFLOW_RUNTIME, useWorkflowRunStore } from '../../store/useWorkflowRunStore';
import {
  buildWorkflowVariableCatalog,
  createWorkflowVariableLookup,
  listWorkflowVariableKeys,
} from '../../utils/workflowVariableCatalog';
import type { WorkflowVariableContextValue } from '../common/WorkflowVariableContext';

/**
 * Workflow variable catalog (workflow, Start and extracted variables with last-run values) and
 * the context value `VariableInput` / `VariableHoverCard` use to treat them as defined.
 */
export function useWorkflowVariableContextValue(
  definition: WorkflowDefinition,
  workflowId: string | undefined
) {
  const runtime = useWorkflowRunStore(
    (s) => (workflowId ? s.runs[workflowId] : undefined) ?? EMPTY_WORKFLOW_RUNTIME
  );
  const variableCatalog = useMemo(
    () => buildWorkflowVariableCatalog(definition, runtime),
    [definition, runtime]
  );
  const variableContext = useMemo<WorkflowVariableContextValue>(
    () => ({
      lookup: createWorkflowVariableLookup(variableCatalog),
      keys: listWorkflowVariableKeys(variableCatalog),
    }),
    [variableCatalog]
  );
  return { variableCatalog, variableContext };
}
