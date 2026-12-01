import type { WorkflowDefinition } from '@api-lab/api-types';
import { normalizeWorkflowDefinitionForDirtyCheck } from './workflowSchema.ts';

export interface WorkflowHistoryState {
  past: WorkflowDefinition[];
  present: WorkflowDefinition;
  future: WorkflowDefinition[];
  maxEntries: number;
}

function cloneDefinition(def: WorkflowDefinition): WorkflowDefinition {
  return JSON.parse(JSON.stringify(def)) as WorkflowDefinition;
}

export function createWorkflowHistory(
  initial: WorkflowDefinition,
  maxEntries = 60
): WorkflowHistoryState {
  return {
    past: [],
    present: cloneDefinition(initial),
    future: [],
    maxEntries: Math.max(1, maxEntries),
  };
}

/**
 * Records a new discrete workflow snapshot if structurally distinct from `present`.
 * Clears any redo branch (`future`) and caps `past` at `maxEntries`.
 */
export function pushWorkflowHistory(
  state: WorkflowHistoryState,
  next: WorkflowDefinition
): WorkflowHistoryState {
  const currDigest = normalizeWorkflowDefinitionForDirtyCheck(state.present);
  const nextDigest = normalizeWorkflowDefinitionForDirtyCheck(next);
  if (currDigest === nextDigest) {
    return state;
  }

  const nextPast = [...state.past, state.present];
  if (nextPast.length > state.maxEntries) {
    nextPast.splice(0, nextPast.length - state.maxEntries);
  }

  return {
    ...state,
    past: nextPast,
    present: cloneDefinition(next),
    future: [],
  };
}

export function undoWorkflowHistory(
  state: WorkflowHistoryState
): WorkflowHistoryState {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1];
  return {
    ...state,
    past: state.past.slice(0, -1),
    present: cloneDefinition(previous),
    future: [state.present, ...state.future].slice(0, state.maxEntries),
  };
}

export function redoWorkflowHistory(
  state: WorkflowHistoryState
): WorkflowHistoryState {
  if (state.future.length === 0) return state;
  const next = state.future[0];
  return {
    ...state,
    past: [...state.past, state.present].slice(-state.maxEntries),
    present: cloneDefinition(next),
    future: state.future.slice(1),
  };
}

export function resetWorkflowHistory(
  next: WorkflowDefinition,
  maxEntries = 60
): WorkflowHistoryState {
  return createWorkflowHistory(next, maxEntries);
}

export function canUndoWorkflowHistory(state: WorkflowHistoryState): boolean {
  return state.past.length > 0;
}

export function canRedoWorkflowHistory(state: WorkflowHistoryState): boolean {
  return state.future.length > 0;
}
