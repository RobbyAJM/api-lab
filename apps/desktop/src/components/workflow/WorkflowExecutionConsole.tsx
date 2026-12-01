import React, { useState } from 'react';
import type { WorkflowRun } from '@api-lab/api-types';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { WorkflowRuntimeSnapshot } from '../../store/useWorkflowRunStore';

interface WorkflowExecutionConsoleProps {
  runtime: WorkflowRuntimeSnapshot;
  runHistory: WorkflowRun[];
  isExpanded: boolean;
  onToggleExpand: () => void;
  onClear: () => void;
  onSelectNode: (nodeId: string) => void;
}

export const WorkflowExecutionConsole: React.FC<WorkflowExecutionConsoleProps> = ({
  runtime,
  runHistory,
  isExpanded,
  onToggleExpand,
  onClear,
  onSelectNode,
}) => {
  const [activeTab, setActiveTab] = useState<
    'assertions' | 'timeline' | 'variables' | 'logs' | 'history'
  >('assertions');

  const allAssertions = runtime.steps.flatMap((step) =>
    step.assertions.map((a) => ({
      ...a,
      stepId: step.id,
      nodeId: step.nodeId,
      nodeLabel: step.nodeLabel,
      triggerIndex: step.triggerIndex,
    }))
  );

  const totalAssertions = runtime.passedAssertions + runtime.failedAssertions;

  return (
    <div className="flex flex-col bg-zinc-950 border-t border-zinc-800/80 flex-shrink-0 select-none">
      {/* Console Top Header Bar */}
      <div className="h-8 px-3 flex items-center justify-between border-b border-zinc-800/60 bg-zinc-900/50">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onToggleExpand}
            className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200 hover:text-white transition"
          >
            {isExpanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            <Terminal size={12} className="text-zinc-400" />
            <span>Test &amp; Execution Console</span>
          </button>

          {/* Status Summary Pill */}
          {runtime.status !== 'idle' && (
            <div className="flex items-center gap-2 text-[10px] font-mono tabular-nums">
              <span
                className={`px-1.5 py-0.2 rounded border uppercase font-bold ${
                  runtime.isRunning
                    ? 'text-sky-300 bg-sky-950/60 border-sky-800/60'
                    : runtime.status === 'passed'
                    ? 'text-emerald-400 bg-emerald-950/60 border-emerald-800/60'
                    : runtime.status === 'stopped'
                    ? 'text-zinc-300 bg-zinc-900 border-zinc-700'
                    : 'text-red-400 bg-red-950/60 border-red-800/60'
                }`}
              >
                {runtime.isRunning ? (runtime.mode === 'live' ? 'LISTENING' : 'RUNNING') : runtime.status}
              </span>
              {totalAssertions > 0 && (
                <span className={runtime.failedAssertions > 0 ? 'text-red-400' : 'text-emerald-400'}>
                  {runtime.passedAssertions}/{totalAssertions} assertions passed
                </span>
              )}
              <span className="text-zinc-500">{runtime.totalSteps} step(s)</span>
              {runtime.durationMs > 0 && (
                <span className="text-zinc-500">{runtime.durationMs}ms</span>
              )}
            </div>
          )}
        </div>

        {/* Tabs & Clear */}
        <div className="flex items-center gap-1">
          {isExpanded && (
            <div className="flex items-center gap-0.5 mr-2">
              {(
                [
                  { id: 'assertions', label: `Assertions (${allAssertions.length})` },
                  { id: 'timeline', label: `Timeline (${runtime.steps.length})` },
                  { id: 'variables', label: `Vars (${Object.keys(runtime.variables).length})` },
                  { id: 'logs', label: `Logs (${runtime.logs.length})` },
                  { id: 'history', label: `History (${runHistory.length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`px-2 py-0.5 rounded text-[10px] font-medium transition ${
                    activeTab === tab.id
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          {runtime.status !== 'idle' && (
            <button
              type="button"
              onClick={onClear}
              className="p-1 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition"
              title="Clear console"
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Expandable Body */}
      {isExpanded && (
        <div className="h-44 overflow-y-auto p-2.5 text-xs font-mono select-text">
          {activeTab === 'assertions' && (
            allAssertions.length === 0 ? (
              <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                No assertion results yet. Add rules to any node or an Assert gate and run the workflow.
              </div>
            ) : (
              <div className="space-y-1">
                {allAssertions.map((item, idx) => (
                  <div
                    key={`${item.stepId}-${item.id}-${idx}`}
                    onClick={() => onSelectNode(item.nodeId)}
                    className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded border border-zinc-800/80 bg-zinc-900/40 hover:bg-zinc-900 cursor-pointer"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {item.passed ? (
                        <CheckCircle2 size={13} className="text-emerald-400 flex-shrink-0" />
                      ) : (
                        <XCircle size={13} className="text-red-400 flex-shrink-0" />
                      )}
                      <span className="text-zinc-400 flex-shrink-0">[{item.nodeLabel}]</span>
                      <span className="text-zinc-200 truncate">{item.name}</span>
                      {item.triggerIndex !== undefined && (
                        <span className="text-[10px] text-sky-400">#{item.triggerIndex}</span>
                      )}
                    </div>
                    <span
                      className={`text-[11px] truncate max-w-[340px] ${
                        item.passed ? 'text-emerald-400/90' : 'text-red-400'
                      }`}
                    >
                      {item.passed
                        ? `actual: ${typeof item.actual === 'object' ? JSON.stringify(item.actual) : String(item.actual ?? '')}`
                        : item.error || 'Failed'}
                    </span>
                  </div>
                ))}
              </div>
            )
          )}

          {activeTab === 'timeline' && (
            runtime.steps.length === 0 ? (
              <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                Run this workflow to inspect step-by-step execution timeline.
              </div>
            ) : (
              <div className="space-y-1">
                {runtime.steps.map((step) => (
                  <div
                    key={step.id}
                    onClick={() => onSelectNode(step.nodeId)}
                    className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded border border-zinc-800/80 bg-zinc-900/40 hover:bg-zinc-900 cursor-pointer"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {step.status === 'passed' ? (
                        <CheckCircle2 size={12} className="text-emerald-400 flex-shrink-0" />
                      ) : (
                        <XCircle size={12} className="text-red-400 flex-shrink-0" />
                      )}
                      <span className="text-zinc-100 font-sans font-medium">{step.nodeLabel}</span>
                      <span className="text-[10px] text-zinc-500 uppercase">{step.nodeType}</span>
                      {step.triggerIndex !== undefined && (
                        <span className="text-[10px] text-sky-400">trigger #{step.triggerIndex}</span>
                      )}
                      {step.error && (
                        <span className="text-red-400 truncate max-w-[260px]">{step.error}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-[10px] text-zinc-400 tabular-nums flex-shrink-0">
                      {step.output?.status_code !== undefined && (
                        <span>status {step.output.status_code}</span>
                      )}
                      <span>{step.durationMs}ms</span>
                    </div>
                  </div>
                ))}
              </div>
            )
          )}

          {activeTab === 'variables' && (
            Object.keys(runtime.variables).length === 0 ? (
              <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                No runtime workflow variables extracted yet.
              </div>
            ) : (
              <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded">
                {Object.entries(runtime.variables).map(([k, v]) => (
                  <div key={k} className="grid grid-cols-[180px_1fr] gap-3 px-2.5 py-1.5 text-[11px]">
                    <span className="text-primary truncate">{`{{${k}}}`}</span>
                    <span className="text-zinc-200 break-all">{v}</span>
                  </div>
                ))}
              </div>
            )
          )}

          {activeTab === 'logs' && (
            runtime.logs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                No console logs emitted.
              </div>
            ) : (
              <div className="space-y-1 text-[11px]">
                {runtime.logs.map((entry) => (
                  <div key={entry.id} className="flex items-start gap-2">
                    <span className="text-zinc-500 tabular-nums flex-shrink-0">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                    <span
                      className={
                        entry.level === 'error'
                          ? 'text-red-400'
                          : entry.level === 'warn'
                          ? 'text-amber-400'
                          : 'text-zinc-300'
                      }
                    >
                      {entry.message}
                    </span>
                  </div>
                ))}
              </div>
            )
          )}

          {activeTab === 'history' && (
            runHistory.length === 0 ? (
              <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                No saved run history yet.
              </div>
            ) : (
              <div className="space-y-1">
                {runHistory.map((run) => (
                  <div
                    key={run.id}
                    className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded border border-zinc-800/80 bg-zinc-900/40 text-[11px]"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-[10px] font-bold uppercase px-1.5 py-0.2 rounded border ${
                          run.status === 'passed'
                            ? 'text-emerald-400 bg-emerald-950/50 border-emerald-800/60'
                            : run.status === 'stopped'
                            ? 'text-zinc-300 bg-zinc-900 border-zinc-700'
                            : 'text-red-400 bg-red-950/50 border-red-800/60'
                        }`}
                      >
                        {run.status}
                      </span>
                      <span className="text-zinc-400 uppercase text-[10px]">{run.mode}</span>
                      <span className="text-zinc-300 tabular-nums">
                        {run.passed_assertions}/{run.passed_assertions + run.failed_assertions} assertions
                      </span>
                      <span className="text-zinc-500 tabular-nums">{run.total_steps} steps</span>
                    </div>
                    <div className="flex items-center gap-2 text-zinc-500 tabular-nums text-[10px]">
                      <Clock size={11} />
                      <span>{run.duration_ms}ms</span>
                      <span>{new Date(run.started_at).toLocaleString()}</span>
                    </div>
                  </div>
                ))}
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
};
