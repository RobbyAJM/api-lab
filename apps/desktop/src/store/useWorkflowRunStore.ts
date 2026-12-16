import { create } from 'zustand';
import type {
  WorkflowDefinition,
  WorkflowRunMode,
  WorkflowRunStatus,
} from '@api-lab/api-types';
import {
  executeWorkflow,
  type WorkflowExecutorAdapter,
  type WorkflowNodeRuntimeStatus,
  type WorkflowRunResult,
  type WorkflowRuntimeEvent,
  type WorkflowRuntimeVariableEntry,
  type WorkflowStepTrace,
} from '../utils/workflowRunner';
import type { WorkflowNodeOutput } from '../utils/workflowExpressions';
import type { WorkflowAssertionResult } from '../utils/workflowAssertions';
import type { LoopProgress } from '../utils/workflowLoop';

export interface WorkflowNodeLiveState {
  status: WorkflowNodeRuntimeStatus;
  detail?: string;
  output?: WorkflowNodeOutput;
  assertions?: WorkflowAssertionResult[];
  messageCount?: number;
  lastPreview?: string;
  /** Live iteration progress for Loop container nodes (driven by `loop_progress` events) */
  loopProgress?: LoopProgress;
}

/**
 * Applies a `loop_progress` runtime event to a node's live state, preserving other fields.
 */
export function applyLoopProgressToNodeState(
  prev: WorkflowNodeLiveState | undefined,
  progress: LoopProgress
): WorkflowNodeLiveState {
  return {
    ...(prev ?? { status: 'running' }),
    loopProgress: { ...progress },
  };
}

export interface WorkflowEdgePulseState {
  tone: 'active' | 'pass' | 'fail' | 'trigger';
  count: number;
  lastPulseAt: number;
}

export interface WorkflowLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  nodeId?: string;
  message: string;
}

export interface WorkflowRuntimeSnapshot {
  runId: string | null;
  mode: WorkflowRunMode;
  status: 'idle' | 'running' | WorkflowRunStatus;
  isRunning: boolean;
  startedAt?: string;
  durationMs: number;
  totalSteps: number;
  passedAssertions: number;
  failedAssertions: number;
  nodeStates: Record<string, WorkflowNodeLiveState>;
  edgePulses: Record<string, WorkflowEdgePulseState>;
  steps: WorkflowStepTrace[];
  logs: WorkflowLogEntry[];
  variables: Record<string, string>;
  variableEntries: Record<string, WorkflowRuntimeVariableEntry>;
  environmentUpdates: Record<string, string>;
}

const MAX_STEPS_IN_MEMORY = 250;
const MAX_LOGS_IN_MEMORY = 400;

const controllers = new Map<string, AbortController>();

export function createEmptyWorkflowRuntime(): WorkflowRuntimeSnapshot {
  return {
    runId: null,
    mode: 'test',
    status: 'idle',
    isRunning: false,
    durationMs: 0,
    totalSteps: 0,
    passedAssertions: 0,
    failedAssertions: 0,
    nodeStates: {},
    edgePulses: {},
    steps: [],
    logs: [],
    variables: {},
    variableEntries: {},
    environmentUpdates: {},
  };
}

/**
 * Referentially stable fallback snapshot for Zustand selectors (`useSyncExternalStore`).
 * Never call `createEmptyWorkflowRuntime()` directly inside a selector.
 */
export const EMPTY_WORKFLOW_RUNTIME: WorkflowRuntimeSnapshot = Object.freeze(
  createEmptyWorkflowRuntime()
);

interface WorkflowRunStore {
  runs: Record<string, WorkflowRuntimeSnapshot>;
  startRun: (params: {
    workflowId: string;
    definition: WorkflowDefinition;
    mode: WorkflowRunMode;
    envVariables: Record<string, string>;
    adapter: WorkflowExecutorAdapter;
    /** Run id to use (MCP tracks its runs by it); generated when omitted. */
    runId?: string;
    onFinished?: (result: WorkflowRunResult) => void;
  }) => Promise<WorkflowRunResult>;
  stopRun: (workflowId: string) => void;
  stopAllRuns: () => void;
  clearRun: (workflowId: string) => void;
  /** With `runId`, only applies while that run is still the workflow's current run. */
  appendLog: (
    workflowId: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    nodeId?: string,
    runId?: string
  ) => void;
  /** With `runId`, only applies while that run is still the workflow's current run. */
  markEnvironmentVarsSynced: (
    workflowId: string,
    keys: string[],
    syncedKeys: string[],
    envName?: string | null,
    runId?: string
  ) => void;
  isWorkflowRunning: (workflowId: string) => boolean;
}

/** Whether run-scoped feedback for `runId` belongs to the snapshot (no id: always). */
export function isCurrentRun(snapshot: { runId: string | null }, runId: string | undefined): boolean {
  return runId === undefined || snapshot.runId === runId;
}

export const useWorkflowRunStore = create<WorkflowRunStore>((set, get) => ({
  runs: {},

  isWorkflowRunning: (workflowId) => Boolean(get().runs[workflowId]?.isRunning),

  stopRun: (workflowId) => {
    const controller = controllers.get(workflowId);
    if (controller) {
      controller.abort();
      controllers.delete(workflowId);
    }
    set((state) => {
      const curr = state.runs[workflowId];
      if (!curr) return state;
      return {
        runs: {
          ...state.runs,
          [workflowId]: {
            ...curr,
            isRunning: false,
            status: curr.isRunning ? 'stopped' : curr.status,
          },
        },
      };
    });
  },

  stopAllRuns: () => {
    for (const [wfId, ctrl] of controllers.entries()) {
      ctrl.abort();
      controllers.delete(wfId);
    }
    set((state) => {
      const next: Record<string, WorkflowRuntimeSnapshot> = {};
      for (const [id, run] of Object.entries(state.runs)) {
        next[id] = run.isRunning ? { ...run, isRunning: false, status: 'stopped' } : run;
      }
      return { runs: next };
    });
  },

  clearRun: (workflowId) => {
    if (controllers.has(workflowId)) {
      get().stopRun(workflowId);
    }
    set((state) => {
      const next = { ...state.runs };
      delete next[workflowId];
      return { runs: next };
    });
  },

  appendLog: (workflowId, level, message, nodeId, runId) => {
    set((state) => {
      const curr = state.runs[workflowId];
      if (!curr || !isCurrentRun(curr, runId)) return state;
      const entry: WorkflowLogEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        level,
        nodeId,
        message,
      };
      return {
        runs: {
          ...state.runs,
          [workflowId]: {
            ...curr,
            logs: [entry, ...curr.logs].slice(0, MAX_LOGS_IN_MEMORY),
          },
        },
      };
    });
  },

  markEnvironmentVarsSynced: (workflowId, keys, syncedKeys, envName, runId) => {
    set((state) => {
      const curr = state.runs[workflowId];
      // A late finish of an earlier run must not mark the next run's variables.
      if (!curr || !isCurrentRun(curr, runId)) return state;

      const nextEntries = { ...curr.variableEntries };
      for (const k of keys) {
        const existing = nextEntries[k];
        if (existing) {
          nextEntries[k] = {
            ...existing,
            scope: 'environment',
            syncedToEnvironment: true,
          };
        }
      }

      const envLabel = envName ? `"${envName}"` : 'active environment';
      const msg =
        syncedKeys.length > 0
          ? `[Env] Synced ${syncedKeys.length} variable(s) to ${envLabel}: ${syncedKeys.join(', ')}`
          : `[Env] Confirmed ${keys.length} variable(s) up to date in ${envLabel}: ${keys.join(', ')}`;

      const entry: WorkflowLogEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        level: 'info',
        message: msg,
      };

      return {
        runs: {
          ...state.runs,
          [workflowId]: {
            ...curr,
            variableEntries: nextEntries,
            logs: [entry, ...curr.logs].slice(0, MAX_LOGS_IN_MEMORY),
          },
        },
      };
    });
  },

  startRun: async ({
    workflowId,
    definition,
    mode,
    envVariables,
    adapter,
    runId,
    onFinished,
  }) => {
    // Stop any previous active run for this workflow
    const existing = controllers.get(workflowId);
    if (existing) {
      existing.abort();
      controllers.delete(workflowId);
    }

    const controller = new AbortController();
    controllers.set(workflowId, controller);

    set((state) => ({
      runs: {
        ...state.runs,
        [workflowId]: {
          ...createEmptyWorkflowRuntime(),
          mode,
          status: 'running',
          isRunning: true,
          startedAt: new Date().toISOString(),
        },
      },
    }));

    const handleEvent = (event: WorkflowRuntimeEvent) => {
      // Events of a stopped or replaced run (e.g. a script that resolved after Stop) must not
      // change the state of the run that owns this workflow now.
      if (controllers.get(workflowId) !== controller) return;
      set((state) => {
        const curr = state.runs[workflowId] || createEmptyWorkflowRuntime();
        switch (event.type) {
          case 'run_started':
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  runId: event.runId,
                  mode: event.mode,
                  status: 'running',
                  isRunning: true,
                  startedAt: event.startedAt,
                },
              },
            };
          case 'node_status':
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  nodeStates: {
                    ...curr.nodeStates,
                    [event.nodeId]: {
                      status: event.status,
                      detail: event.detail,
                      output: event.output ?? curr.nodeStates[event.nodeId]?.output,
                      assertions: event.assertions ?? curr.nodeStates[event.nodeId]?.assertions,
                      messageCount: event.messageCount ?? curr.nodeStates[event.nodeId]?.messageCount,
                      lastPreview: event.lastPreview ?? curr.nodeStates[event.nodeId]?.lastPreview,
                      loopProgress: curr.nodeStates[event.nodeId]?.loopProgress,
                    },
                  },
                },
              },
            };
          case 'loop_progress':
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  nodeStates: {
                    ...curr.nodeStates,
                    [event.nodeId]: applyLoopProgressToNodeState(
                      curr.nodeStates[event.nodeId],
                      event.progress
                    ),
                  },
                },
              },
            };
          case 'edge_pulse':
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  edgePulses: {
                    ...curr.edgePulses,
                    [event.edgeId]: {
                      tone: event.tone,
                      count: event.count ?? (curr.edgePulses[event.edgeId]?.count || 0) + 1,
                      lastPulseAt: Date.now(),
                    },
                  },
                },
              },
            };
          case 'step_completed': {
            const nextSteps = [event.step, ...curr.steps].slice(0, MAX_STEPS_IN_MEMORY);
            const passed = event.step.assertions.filter((a) => a.passed).length;
            const failed = event.step.assertions.length - passed;
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  steps: nextSteps,
                  totalSteps: curr.totalSteps + 1,
                  passedAssertions: curr.passedAssertions + passed,
                  failedAssertions: curr.failedAssertions + failed,
                },
              },
            };
          }
          case 'variables_updated':
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  variables: event.variables,
                  variableEntries: event.variableEntries ?? curr.variableEntries,
                  environmentUpdates: event.environmentUpdates ?? curr.environmentUpdates,
                },
              },
            };
          case 'log': {
            const entry: WorkflowLogEntry = {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              timestamp: event.timestamp,
              level: event.level,
              nodeId: event.nodeId,
              message: event.message,
            };
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  logs: [entry, ...curr.logs].slice(0, MAX_LOGS_IN_MEMORY),
                },
              },
            };
          }
          case 'run_finished':
            return {
              runs: {
                ...state.runs,
                [workflowId]: {
                  ...curr,
                  isRunning: false,
                  status: event.status,
                  durationMs: event.durationMs,
                  totalSteps: event.totalSteps,
                  passedAssertions: event.passedAssertions,
                  failedAssertions: event.failedAssertions,
                },
              },
            };
          default:
            return state;
        }
      });
    };

    try {
      const result = await executeWorkflow(definition, {
        runId,
        mode,
        envVariables,
        adapter,
        signal: controller.signal,
        onEvent: handleEvent,
      });
      if (controllers.get(workflowId) === controller) {
        controllers.delete(workflowId);
      }
      onFinished?.(result);
      return result;
    } catch (err) {
      const ownsRun = controllers.get(workflowId) === controller;
      if (ownsRun) {
        controllers.delete(workflowId);
      }
      if (ownsRun) set((state) => {
        const curr = state.runs[workflowId] || createEmptyWorkflowRuntime();
        return {
          runs: {
            ...state.runs,
            [workflowId]: {
              ...curr,
              isRunning: false,
              status: 'error',
            },
          },
        };
      });
      throw err;
    }
  },
}));
