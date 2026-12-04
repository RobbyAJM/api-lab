import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkflowRun } from '@api-lab/api-types';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Crosshair,
  Maximize2,
  Minimize2,
  Play,
  Search,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { FormattedBodyViewer } from '../response/FormattedBodyViewer';
import { WorkflowHistoryTab } from './WorkflowHistoryTab';
import type { WorkflowRuntimeSnapshot } from '../../store/useWorkflowRunStore';
import { getHttpMethodBadgeClass } from '../../utils/httpMethodUtils';
import {
  buildConsoleVariableRows,
  buildStepCopyPayload,
  clampConsoleHeight,
  CONSOLE_DEFAULT_HEIGHT,
  filterTimelineSteps,
  formatStepRequestBody,
  formatStepResponseBody,
  getDefaultStepDetailTab,
  getStepAssertionItems,
  getStepHeaderEntries,
  getStepRequestHeaderEntries,
  getStepStatusSummary,
  groupTimelineByStartNode,
  orderTimelineSteps,
  shouldShowTimelineGroups,
  toggleTimelineGroupCollapsed,
  type OrderedTimelineItem,
  type ConsoleVarsFilter,
  type StepDetailTab,
  type TimelineFilter,
  type WorkflowConsoleTab,
} from '../../utils/workflowConsole';

interface WorkflowExecutionConsoleProps {
  runtime: WorkflowRuntimeSnapshot;
  runHistory: WorkflowRun[];
  activeEnvironmentName?: string | null;
  currentWorkflowVersion?: number;
  currentUserId?: string | null;
  currentNodeIds?: ReadonlySet<string>;
  isExpanded: boolean;
  requestedTab?: WorkflowConsoleTab;
  requestedStepId?: string | null;
  requestNonce?: number;
  onToggleExpand: () => void;
  /** Tooltip for the hide button, including the keyboard shortcut */
  hideConsoleTitle?: string;
  onClear: () => void;
  onSelectNode: (nodeId: string) => void;
  onDeleteRun?: (runId: string) => Promise<void> | void;
  onClearHistory?: () => Promise<void> | void;
}

export const WorkflowExecutionConsole: React.FC<WorkflowExecutionConsoleProps> = ({
  runtime,
  runHistory,
  activeEnvironmentName,
  currentWorkflowVersion,
  currentUserId,
  currentNodeIds,
  isExpanded,
  requestedTab,
  requestedStepId,
  requestNonce = 0,
  onToggleExpand,
  hideConsoleTitle = 'Hide Console',
  onClear,
  onSelectNode,
  onDeleteRun,
  onClearHistory,
}) => {
  const [activeTab, setActiveTab] = useState<WorkflowConsoleTab>(requestedTab ?? 'timeline');
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [varsFilter, setVarsFilter] = useState<ConsoleVarsFilter>('all');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(requestedStepId ?? null);
  const [detailTab, setDetailTab] = useState<StepDetailTab>(() => {
    if (!requestedStepId) return 'response';
    const initial = runtime.steps.find((s) => s.id === requestedStepId);
    return initial ? getDefaultStepDetailTab(initial) : 'response';
  });
  const [copiedStepKey, setCopiedStepKey] = useState<string | null>(null);
  const [copiedVarKey, setCopiedVarKey] = useState<string | null>(null);
  const [detailSearchOpen, setDetailSearchOpen] = useState(false);
  const [detailSearchQuery, setDetailSearchQuery] = useState('');
  const [consoleHeight, setConsoleHeight] = useState<number>(CONSOLE_DEFAULT_HEIGHT);
  const isResizingRef = useRef(false);

  // Sync external focus requests (e.g. auto-open on failing node)
  useEffect(() => {
    if (requestNonce === 0) return;
    if (requestedTab) {
      setActiveTab(requestedTab);
    }
    if (requestedStepId) {
      setTimelineFilter('all');
      setSelectedStepId(requestedStepId);
      const target = runtime.steps.find((s) => s.id === requestedStepId);
      if (target) {
        setDetailTab(getDefaultStepDetailTab(target));
      }
    }
  }, [requestNonce, requestedTab, requestedStepId, runtime.steps]);

  // Clear stale selection when run is cleared or step list resets
  useEffect(() => {
    if (runtime.steps.length === 0) {
      setSelectedStepId(null);
      setTimelineFilter('all');
      return;
    }
    if (selectedStepId && !runtime.steps.some((s) => s.id === selectedStepId)) {
      setSelectedStepId(null);
    }
  }, [runtime.steps, selectedStepId]);

  const orderedTimeline = useMemo(
    () => orderTimelineSteps(runtime.steps, runtime.mode),
    [runtime.steps, runtime.mode]
  );

  const failedStepCount = useMemo(
    () => runtime.steps.filter((s) => s.status === 'failed').length,
    [runtime.steps]
  );

  const errorLogCount = useMemo(
    () => runtime.logs.filter((l) => l.level === 'error').length,
    [runtime.logs]
  );

  const visibleTimeline = useMemo(
    () => filterTimelineSteps(orderedTimeline, timelineFilter),
    [orderedTimeline, timelineFilter]
  );

  const [collapsedTimelineGroups, setCollapsedTimelineGroups] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const timelineGroups = useMemo(
    () => groupTimelineByStartNode(visibleTimeline),
    [visibleTimeline]
  );
  const showTimelineGroups = shouldShowTimelineGroups(timelineGroups);

  const selectedStep = useMemo(
    () => (selectedStepId ? runtime.steps.find((s) => s.id === selectedStepId) ?? null : null),
    [runtime.steps, selectedStepId]
  );

  const selectedSummary = useMemo(
    () => (selectedStep ? getStepStatusSummary(selectedStep) : null),
    [selectedStep]
  );

  const selectedBody = useMemo(
    () => (selectedStep ? formatStepResponseBody(selectedStep) : null),
    [selectedStep]
  );

  const selectedRequestBody = useMemo(
    () => (selectedStep?.request ? formatStepRequestBody(selectedStep.request) : null),
    [selectedStep]
  );

  const selectedRequestHeaders = useMemo(
    () => (selectedStep?.request ? getStepRequestHeaderEntries(selectedStep.request) : []),
    [selectedStep]
  );

  const selectedHeaders = useMemo(
    () => (selectedStep ? getStepHeaderEntries(selectedStep.output) : []),
    [selectedStep]
  );

  const selectedAssertions = useMemo(
    () => (selectedStep ? getStepAssertionItems(selectedStep) : []),
    [selectedStep]
  );

  const allVariableRows = useMemo(
    () => buildConsoleVariableRows(runtime.variables, runtime.variableEntries, 'all'),
    [runtime.variables, runtime.variableEntries]
  );

  const visibleVariableRows = useMemo(
    () => buildConsoleVariableRows(runtime.variables, runtime.variableEntries, varsFilter),
    [runtime.variables, runtime.variableEntries, varsFilter]
  );

  const envVarCount = useMemo(
    () => allVariableRows.filter((r) => r.scope === 'environment').length,
    [allVariableRows]
  );

  const localVarCount = allVariableRows.length - envVarCount;

  const handleCopyVarValue = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedVarKey(key);
      setTimeout(() => {
        setCopiedVarKey((curr) => (curr === key ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  }, []);

  const allAssertions = useMemo(
    () =>
      runtime.steps.flatMap((step) =>
        step.assertions.map((a) => ({
          ...a,
          stepId: step.id,
          nodeId: step.nodeId,
          nodeLabel: step.nodeLabel,
          triggerIndex: step.triggerIndex,
        }))
      ),
    [runtime.steps]
  );

  const totalAssertions = runtime.passedAssertions + runtime.failedAssertions;

  const handleSelectTimelineStep = useCallback((stepId: string) => {
    setSelectedStepId(stepId);
    setDetailSearchQuery('');
    setDetailSearchOpen(false);
    const step = runtime.steps.find((s) => s.id === stepId);
    if (step) {
      setDetailTab(getDefaultStepDetailTab(step));
    }
  }, [runtime.steps]);

  const handleCopyDetail = useCallback(async () => {
    if (!selectedStep) return;
    const payload = buildStepCopyPayload(selectedStep, detailTab);
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      const key = `${selectedStep.id}:${detailTab}`;
      setCopiedStepKey(key);
      setTimeout(() => {
        setCopiedStepKey((curr) => (curr === key ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  }, [selectedStep, detailTab]);

  const handleStartResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      isResizingRef.current = true;
      const startY = e.clientY;
      const startHeight = consoleHeight;
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';

      const onMouseMove = (moveEvent: MouseEvent) => {
        if (!isResizingRef.current) return;
        const delta = startY - moveEvent.clientY;
        setConsoleHeight(clampConsoleHeight(startHeight + delta));
      };

      const onMouseUp = () => {
        isResizingRef.current = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [consoleHeight]
  );

  const isTall = consoleHeight >= 380;
  const headerLabel = selectedStep?.output?.protocol === 'grpc' ? 'Metadata' : 'Headers';
  const requestHeaderLabel = selectedStep?.request?.protocol === 'grpc' ? 'Metadata' : 'Headers';
  const copyKey = selectedStep ? `${selectedStep.id}:${detailTab}` : '';
  const selectedStepError = selectedStep?.error || selectedStep?.output?.error;
  const canSearchDetailBody =
    (detailTab === 'response' && Boolean(selectedBody && !selectedBody.isEmpty && !selectedStep?.output?.fix_message)) ||
    (detailTab === 'request' &&
      Boolean(
        selectedRequestBody &&
          !selectedRequestBody.isEmpty &&
          selectedStep?.request?.protocol !== 'fix'
      ));

  const renderTimelineItem = ({ step, stepNumber }: OrderedTimelineItem) => {
    const isSelected = selectedStep?.id === step.id;
    const summary = getStepStatusSummary(step);
    const isFailed = step.status === 'failed';

    return (
      <button
        key={step.id}
        type="button"
        onClick={() => handleSelectTimelineStep(step.id)}
        onDoubleClick={() => onSelectNode(step.nodeId)}
        className={`relative w-full text-left px-3 py-2 flex flex-col gap-0.5 transition-colors cursor-pointer ${
          isSelected
            ? 'bg-zinc-900/95'
            : isFailed
            ? 'bg-red-950/15 hover:bg-red-950/25'
            : 'hover:bg-zinc-900/60'
        }`}
      >
        {isSelected && (
          <span
            aria-hidden="true"
            className={`absolute left-0 top-0 bottom-0 w-[2px] ${
              isFailed ? 'bg-red-400' : 'bg-primary'
            }`}
          />
        )}

        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[10px] text-zinc-500 tabular-nums w-5 flex-shrink-0">
              #{stepNumber}
            </span>
            {step.status === 'passed' ? (
              <CheckCircle2 size={12} className="text-emerald-400 flex-shrink-0" />
            ) : (
              <XCircle size={12} className="text-red-400 flex-shrink-0" />
            )}
            <span className="text-[11px] text-zinc-100 font-sans font-medium truncate">
              {step.nodeLabel}
            </span>
            <span className="text-[9px] text-zinc-500 uppercase flex-shrink-0">
              {step.nodeType}
            </span>
            {step.triggerIndex !== undefined && (
              <span className="text-[10px] text-sky-400 flex-shrink-0">
                #{step.triggerIndex}
              </span>
            )}
            {step.loopIndex !== undefined && (
              <span
                className="text-[10px] text-zinc-400 tabular-nums flex-shrink-0"
                title={`Loop iteration ${step.loopIndex + 1} (loop.index = ${step.loopIndex})`}
              >
                iter {step.loopIndex + 1}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 text-[10px] tabular-nums flex-shrink-0">
            {summary.statusCodeLabel && (
              <span
                className={`px-1 rounded-[3px] ${
                  isFailed
                    ? 'text-red-300 bg-red-950/60'
                    : 'text-zinc-300 bg-zinc-800/80'
                }`}
              >
                {summary.statusCodeLabel.length > 16
                  ? summary.statusCodeLabel.slice(0, 16)
                  : summary.statusCodeLabel}
              </span>
            )}
            <span className="text-zinc-500">{summary.durationLabel}</span>
          </div>
        </div>

        {(step.error || step.output?.error) && (
          <div className="pl-6 text-[10px] text-red-400 truncate">
            {step.error || step.output?.error}
          </div>
        )}
      </button>
    );
  };

  return (
    <div className="relative flex flex-col bg-zinc-950 border-t border-zinc-800/80 flex-shrink-0 select-none">
      {/* Top Vertical Resize Handle */}
      {isExpanded && (
        <div
          onMouseDown={handleStartResize}
          className="absolute -top-0.5 left-0 right-0 h-1.5 cursor-row-resize hover:bg-primary/40 active:bg-primary/60 transition-colors z-20"
          title="Drag to resize console height"
        />
      )}

      {/* Console Top Header Bar */}
      <div className="h-8 px-3 flex items-center justify-between border-b border-zinc-800/70 bg-zinc-900/50">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onToggleExpand}
            className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200 hover:text-zinc-100 transition-colors"
          >
            {isExpanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            <Terminal size={12} className="text-zinc-400" />
            <span>Test &amp; Execution Console</span>
          </button>

          {/* Status Summary Pill */}
          {runtime.status !== 'idle' && (
            <div className="flex items-center gap-2 text-[10px] font-mono tabular-nums truncate">
              <span
                className={`px-1.5 py-0.2 rounded-[3px] border uppercase font-bold ${
                  runtime.isRunning
                    ? 'text-sky-300 bg-sky-950/60 border-sky-800/60'
                    : runtime.status === 'passed'
                    ? 'text-emerald-400 bg-emerald-950/60 border-emerald-800/60'
                    : runtime.status === 'stopped'
                    ? 'text-zinc-300 bg-zinc-900 border-zinc-700'
                    : 'text-red-400 bg-red-950/60 border-red-800/60'
                }`}
              >
                {runtime.isRunning
                  ? runtime.mode === 'live'
                    ? 'LISTENING'
                    : 'RUNNING'
                  : runtime.status}
              </span>
              {failedStepCount > 0 && (
                <span className="text-red-400 font-semibold">
                  {failedStepCount} failed
                </span>
              )}
              {totalAssertions > 0 && (
                <span
                  className={
                    runtime.failedAssertions > 0 ? 'text-red-400' : 'text-emerald-400'
                  }
                >
                  {runtime.passedAssertions}/{totalAssertions} assertions
                </span>
              )}
              <span className="text-zinc-500">{runtime.totalSteps} step(s)</span>
              {runtime.durationMs > 0 && (
                <span className="text-zinc-500">{runtime.durationMs}ms</span>
              )}
            </div>
          )}
        </div>

        {/* Tabs & Controls */}
        <div className="flex items-center gap-1 flex-shrink-0">
          {isExpanded && (
            <div className="flex items-center gap-0.5 mr-2">
              {(
                [
                  {
                    id: 'timeline',
                    label: `Timeline (${runtime.steps.length})`,
                    hasAlert: failedStepCount > 0,
                  },
                  {
                    id: 'assertions',
                    label: `Assertions (${allAssertions.length})`,
                    hasAlert: runtime.failedAssertions > 0,
                  },
                  {
                    id: 'variables',
                    label: `Vars (${allVariableRows.length})`,
                    hasAlert: false,
                  },
                  {
                    id: 'logs',
                    label: `Logs (${runtime.logs.length})`,
                    hasAlert: errorLogCount > 0,
                  },
                  {
                    id: 'history',
                    label: `History (${runHistory.length})`,
                    hasAlert: false,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`px-2 py-0.5 rounded-[3px] text-[10px] font-medium flex items-center gap-1.5 transition-colors ${
                    activeTab === tab.id
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.hasAlert && (
                    <span className="w-1.5 h-1.5 rounded-full bg-red-400 flex-shrink-0" />
                  )}
                </button>
              ))}
            </div>
          )}

          {isExpanded && (
            <button
              type="button"
              onClick={() => setConsoleHeight(isTall ? CONSOLE_DEFAULT_HEIGHT : 420)}
              className="p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
              title={isTall ? 'Restore console height' : 'Expand console height'}
              aria-label={isTall ? 'Restore console height' : 'Expand console height'}
            >
              {isTall ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </button>
          )}

          {runtime.status !== 'idle' && (
            <button
              type="button"
              onClick={onClear}
              className="p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
              title="Clear console"
              aria-label="Clear console"
            >
              <Trash2 size={12} />
            </button>
          )}

          <button
            type="button"
            onClick={onToggleExpand}
            className="p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
            title={hideConsoleTitle}
            aria-label="Hide Console"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {/* Expandable Body */}
      {isExpanded && (
        <div
          style={{ height: `${consoleHeight}px` }}
          className="flex flex-col min-h-0 overflow-hidden text-xs font-mono select-text"
        >
          {activeTab === 'timeline' &&
            (runtime.steps.length === 0 ? (
              <div className="flex-1 flex items-center justify-center text-zinc-500 font-sans text-xs">
                Run this workflow to inspect step-by-step execution timeline and responses.
              </div>
            ) : (
              <div className="flex-1 flex min-h-0 overflow-hidden">
                {/* Left Master List: Timeline Steps */}
                <div className="w-[38%] min-w-[260px] max-w-[430px] border-r border-zinc-800/80 flex flex-col min-h-0 bg-zinc-950">
                  {failedStepCount > 0 && (
                    <div className="h-7 px-2.5 border-b border-zinc-800/70 flex items-center justify-between bg-zinc-900/40 flex-shrink-0 select-none">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setTimelineFilter('all')}
                          className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                            timelineFilter === 'all'
                              ? 'bg-zinc-800 text-zinc-100'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          All ({runtime.steps.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setTimelineFilter('failed')}
                          className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                            timelineFilter === 'failed'
                              ? 'bg-red-950/70 text-red-300 border border-red-900/60'
                              : 'text-red-400/80 hover:text-red-300'
                          }`}
                        >
                          Failed ({failedStepCount})
                        </button>
                      </div>
                      <span className="text-[10px] font-sans text-zinc-500">
                        Click step for details
                      </span>
                    </div>
                  )}

                  <div className="flex-1 overflow-y-auto divide-y divide-zinc-800/50">
                    {showTimelineGroups
                      ? timelineGroups.map((group) => {
                          const collapsed = collapsedTimelineGroups.has(group.key);
                          return (
                            <div key={group.key} className="flex flex-col divide-y divide-zinc-800/50">
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedTimelineGroups((prev) =>
                                    toggleTimelineGroupCollapsed(prev, group.key)
                                  )
                                }
                                aria-expanded={!collapsed}
                                className="sticky top-0 z-[1] h-6 px-2.5 flex items-center gap-1.5 bg-zinc-900 text-left font-sans text-[10px] text-zinc-300 hover:text-zinc-100 transition-colors"
                                title={collapsed ? 'Expand start node group' : 'Collapse start node group'}
                              >
                                {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                                <Play size={9} className="text-zinc-500 flex-shrink-0" />
                                <span className="font-semibold truncate">{group.label}</span>
                                <span className="text-zinc-500 tabular-nums flex-shrink-0">
                                  {group.items.length}
                                </span>
                                {group.failedCount > 0 && (
                                  <span className="text-red-400 tabular-nums flex-shrink-0">
                                    {group.failedCount} failed
                                  </span>
                                )}
                              </button>
                              {!collapsed && group.items.map((item) => renderTimelineItem(item))}
                            </div>
                          );
                        })
                      : visibleTimeline.map((item) => renderTimelineItem(item))}
                  </div>
                </div>

                {/* Right Detail Pane: Selected Step Response / Result */}
                <div className="flex-1 min-w-0 flex flex-col bg-zinc-950 overflow-hidden">
                  {!selectedStep || !selectedSummary || !selectedBody ? (
                    <div className="flex-1 flex flex-col items-center justify-center gap-1.5 text-zinc-500 font-sans text-xs px-6 text-center">
                      <span>Select a timeline step to inspect its response, headers, tests, and logs.</span>
                      <span className="text-[11px] text-zinc-600">
                        Double-click any timeline step or use Locate to focus the node on canvas.
                      </span>
                    </div>
                  ) : (
                    <>
                      {/* Step Detail Header Bar */}
                      <div className="h-8 px-3 border-b border-zinc-800/70 bg-zinc-900/35 flex items-center justify-between gap-2 flex-shrink-0 select-none">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`px-1.5 py-0.2 rounded-[3px] border text-[10px] font-bold uppercase flex-shrink-0 ${
                              selectedSummary.tone === 'pass'
                                ? 'text-emerald-400 bg-emerald-950/60 border-emerald-800/60'
                                : selectedSummary.tone === 'fail'
                                ? 'text-red-400 bg-red-950/60 border-red-800/60'
                                : 'text-zinc-300 bg-zinc-900 border-zinc-700'
                            }`}
                          >
                            {selectedSummary.statusLabel}
                          </span>
                          <span className="text-[11px] font-sans font-semibold text-zinc-100 truncate">
                            {selectedStep.nodeLabel}
                          </span>
                          {selectedSummary.statusCodeLabel && (
                            <span className="text-[10px] text-zinc-300 bg-zinc-800/80 px-1.5 py-0.2 rounded-[3px] flex-shrink-0">
                              {selectedSummary.statusCodeLabel}
                            </span>
                          )}
                          <span className="text-[10px] text-zinc-500 tabular-nums flex-shrink-0">
                            {selectedSummary.durationLabel}
                          </span>
                          {selectedSummary.sizeLabel && (
                            <span className="text-[10px] text-zinc-500 tabular-nums flex-shrink-0">
                              {selectedSummary.sizeLabel}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1 flex-shrink-0">
                          {/* Sub-tabs */}
                          <div className="flex items-center gap-0.5 mr-1">
                            <button
                              type="button"
                              onClick={() => setDetailTab('response')}
                              className={`px-2 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                                detailTab === 'response'
                                  ? 'bg-zinc-800 text-zinc-100'
                                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                              }`}
                            >
                              {selectedBody.label}
                            </button>

                            {selectedStep.request && (
                              <button
                                type="button"
                                onClick={() => setDetailTab('request')}
                                className={`px-2 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                                  detailTab === 'request'
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                                }`}
                              >
                                Request
                              </button>
                            )}

                            {(selectedHeaders.length > 0 ||
                              selectedStep.output?.protocol === 'http' ||
                              selectedStep.output?.protocol === 'grpc') && (
                              <button
                                type="button"
                                onClick={() => setDetailTab('headers')}
                                className={`px-2 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                                  detailTab === 'headers'
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                                }`}
                              >
                                {headerLabel} ({selectedHeaders.length})
                              </button>
                            )}

                            {selectedAssertions.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setDetailTab('tests')}
                                className={`px-2 py-0.5 rounded-[3px] text-[10px] font-sans font-medium flex items-center gap-1 transition-colors ${
                                  detailTab === 'tests'
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                                }`}
                              >
                                <span>
                                  Tests ({selectedAssertions.filter((a) => a.passed).length}/
                                  {selectedAssertions.length})
                                </span>
                                {selectedAssertions.some((a) => !a.passed) && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-red-400" />
                                )}
                              </button>
                            )}

                            {selectedStep.logs.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setDetailTab('logs')}
                                className={`px-2 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                                  detailTab === 'logs'
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                                }`}
                              >
                                Logs ({selectedStep.logs.length})
                              </button>
                            )}
                          </div>

                          {canSearchDetailBody && (
                            detailSearchOpen || detailSearchQuery ? (
                              <div className="relative flex items-center mr-0.5">
                                <Search
                                  size={10}
                                  className="text-zinc-500 absolute left-1.5 pointer-events-none"
                                />
                                <input
                                  type="text"
                                  value={detailSearchQuery}
                                  autoFocus
                                  onChange={(e) => setDetailSearchQuery(e.target.value)}
                                  placeholder="Filter..."
                                  className="w-28 bg-zinc-900 border border-zinc-800 focus:border-zinc-700 rounded-[3px] py-0.5 pl-5 pr-5 text-[10px] font-mono text-zinc-200 placeholder-zinc-500 focus:outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDetailSearchQuery('');
                                    setDetailSearchOpen(false);
                                  }}
                                  className="absolute right-1 text-zinc-500 hover:text-zinc-200"
                                  title="Close filter"
                                  aria-label="Close filter"
                                >
                                  <X size={10} />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setDetailSearchOpen(true)}
                                className="p-1 rounded-[3px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                                title={detailTab === 'request' ? 'Filter request payload' : 'Filter response'}
                                aria-label={detailTab === 'request' ? 'Filter request payload' : 'Filter response'}
                              >
                                <Search size={12} />
                              </button>
                            )
                          )}

                          <button
                            type="button"
                            onClick={() => void handleCopyDetail()}
                            className="p-1 rounded-[3px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                            title="Copy current detail view"
                            aria-label="Copy current detail view"
                          >
                            {copiedStepKey === copyKey ? (
                              <Check size={12} className="text-emerald-400" />
                            ) : (
                              <Copy size={12} />
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => onSelectNode(selectedStep.nodeId)}
                            className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 flex items-center gap-1 transition-colors"
                            title="Locate node on canvas"
                          >
                            <Crosshair size={11} />
                            <span>Locate</span>
                          </button>
                        </div>
                      </div>

                      {/* Step Detail Body (Viewer-level scroll only) */}
                      <div className="flex-1 overflow-auto p-3 text-[11px] leading-relaxed">
                        {/* Always surface full untruncated error at top when step failed */}
                        {selectedStepError && (
                          <div className="mb-2.5 px-2.5 py-2 border border-red-900/70 bg-red-950/35 text-red-300 flex items-start gap-2 rounded-[3px]">
                            <AlertCircle size={13} className="text-red-400 flex-shrink-0 mt-0.5" />
                            <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                              {selectedStepError}
                            </div>
                          </div>
                        )}

                        {detailTab === 'response' && (
                          <>
                            {selectedStep.output?.fix_message ? (
                              <div className="space-y-2.5">
                                <div className="border border-zinc-800/80 divide-y divide-zinc-800/60">
                                  <div className="grid grid-cols-[90px_1fr] gap-3 px-2.5 py-1 bg-zinc-900/60 text-[10px] text-zinc-400 font-sans uppercase">
                                    <span>Tag</span>
                                    <span>Value</span>
                                  </div>
                                  {selectedStep.output.fix_message.fields.map(([tag, val], idx) => (
                                    <div
                                      key={`${tag}-${idx}`}
                                      className="grid grid-cols-[90px_1fr] gap-3 px-2.5 py-1 text-[11px]"
                                    >
                                      <span className="text-primary">{tag}</span>
                                      <span className="text-zinc-200 break-all">{val}</span>
                                    </div>
                                  ))}
                                </div>
                                {selectedBody.text && (
                                  <div>
                                    <div className="text-[10px] font-sans text-zinc-500 uppercase mb-1">
                                      Raw FIX Frame
                                    </div>
                                    <pre className="whitespace-pre text-zinc-300 bg-zinc-900/50 border border-zinc-800/80 p-2 rounded-[3px]">
                                      {selectedBody.text}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            ) : !selectedBody.isEmpty ? (
                              <FormattedBodyViewer
                                key={selectedStep.id}
                                content={selectedBody.text}
                                format={selectedBody.format}
                                searchQuery={detailSearchQuery}
                              />
                            ) : selectedAssertions.some((a) => !a.passed) ? (
                              <div className="space-y-1.5">
                                {selectedAssertions
                                  .filter((a) => !a.passed)
                                  .map((item, idx) => (
                                    <div
                                      key={`${item.id}-${idx}`}
                                      className="flex items-start justify-between gap-3 px-2.5 py-1.5 border border-red-900/60 bg-red-950/20 rounded-[3px]"
                                    >
                                      <div className="flex items-center gap-2 min-w-0">
                                        <XCircle size={12} className="text-red-400 flex-shrink-0" />
                                        <span className="text-zinc-200">{item.name}</span>
                                      </div>
                                      <span className="text-red-300 break-words text-right">
                                        {item.error || 'Failed'}
                                      </span>
                                    </div>
                                  ))}
                              </div>
                            ) : !selectedStepError ? (
                              <div className="text-zinc-500 font-sans text-xs">
                                No response body returned for this step.
                              </div>
                            ) : null}
                          </>
                        )}

                        {detailTab === 'request' && selectedStep.request && (
                          <div className="space-y-3">
                            {/* Target Bar */}
                            <div className="flex items-center gap-2 px-2.5 py-1.5 border border-zinc-800/80 bg-zinc-900/40 rounded-[3px] min-w-0">
                              {selectedStep.request.protocol === 'http' && (
                                <>
                                  <span
                                    className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-bold uppercase flex-shrink-0 ${getHttpMethodBadgeClass(
                                      selectedStep.request.method || 'GET'
                                    )}`}
                                  >
                                    {selectedStep.request.method || 'GET'}
                                  </span>
                                  <span className="text-zinc-200 break-all flex-1 min-w-0">
                                    {selectedStep.request.url || '—'}
                                  </span>
                                  {selectedStep.request.body_type &&
                                    selectedStep.request.body_type !== 'none' && (
                                      <span className="px-1.5 py-0.5 rounded-[3px] text-[9px] uppercase font-sans bg-zinc-800 text-zinc-300 flex-shrink-0">
                                        {selectedStep.request.body_type}
                                      </span>
                                    )}
                                </>
                              )}

                              {selectedStep.request.protocol === 'grpc' && (
                                <>
                                  <span className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-bold uppercase text-cyan-300 bg-cyan-950/60 border border-cyan-800/60 flex-shrink-0">
                                    gRPC
                                  </span>
                                  <span className="text-zinc-200 break-all flex-1 min-w-0">
                                    {[
                                      selectedStep.request.server_address,
                                      [
                                        selectedStep.request.service,
                                        selectedStep.request.grpc_method,
                                      ]
                                        .filter(Boolean)
                                        .join('/'),
                                    ]
                                      .filter(Boolean)
                                      .join(' · ') || '—'}
                                  </span>
                                  {selectedStep.request.use_tls && (
                                    <span className="px-1.5 py-0.5 rounded-[3px] text-[9px] font-bold uppercase text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 flex-shrink-0">
                                      TLS
                                    </span>
                                  )}
                                </>
                              )}

                              {selectedStep.request.protocol === 'fix' && (
                                <>
                                  <span className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-bold uppercase text-amber-300 bg-amber-950/60 border border-amber-800/60 flex-shrink-0">
                                    FIX
                                  </span>
                                  <span className="text-zinc-200 break-all flex-1 min-w-0">
                                    {selectedStep.request.fix_host
                                      ? `${selectedStep.request.fix_host}${
                                          selectedStep.request.fix_port
                                            ? `:${selectedStep.request.fix_port}`
                                            : ''
                                        }${
                                          selectedStep.request.sender_comp_id ||
                                          selectedStep.request.target_comp_id
                                            ? ` · ${selectedStep.request.sender_comp_id || '?'} → ${
                                                selectedStep.request.target_comp_id || '?'
                                              }`
                                            : ''
                                        }`
                                      : 'FIX Session Message'}
                                  </span>
                                </>
                              )}
                            </div>

                            {/* HTTP Query Params */}
                            {selectedStep.request.protocol === 'http' &&
                              selectedStep.request.query_params &&
                              selectedStep.request.query_params.length > 0 && (
                                <div>
                                  <div className="text-[10px] font-sans uppercase text-zinc-500 mb-1">
                                    Query Params ({selectedStep.request.query_params.length})
                                  </div>
                                  <div className="border border-zinc-800/80 divide-y divide-zinc-800/60">
                                    {selectedStep.request.query_params.map(([k, v], idx) => (
                                      <div
                                        key={`${k}-${idx}`}
                                        className="grid grid-cols-[200px_1fr] gap-3 px-2.5 py-1.5 text-[11px]"
                                      >
                                        <span className="text-zinc-400 truncate" title={k}>
                                          {k}
                                        </span>
                                        <span className="text-zinc-200 break-all">{v}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                            {/* Request Headers / Metadata */}
                            {(selectedStep.request.protocol === 'http' ||
                              selectedStep.request.protocol === 'grpc') && (
                              <div>
                                <div className="text-[10px] font-sans uppercase text-zinc-500 mb-1">
                                  Request {requestHeaderLabel} ({selectedRequestHeaders.length})
                                </div>
                                {selectedRequestHeaders.length === 0 ? (
                                  <div className="text-zinc-500 font-sans text-[11px]">
                                    No request {requestHeaderLabel.toLowerCase()} sent.
                                  </div>
                                ) : (
                                  <div className="border border-zinc-800/80 divide-y divide-zinc-800/60">
                                    {selectedRequestHeaders.map(([key, val]) => (
                                      <div
                                        key={key}
                                        className="grid grid-cols-[200px_1fr] gap-3 px-2.5 py-1.5 text-[11px]"
                                      >
                                        <span className="text-zinc-400 truncate" title={key}>
                                          {key}
                                        </span>
                                        <span className="text-zinc-200 break-all">{val}</span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {/* Request Payload / Body */}
                            <div>
                              <div className="text-[10px] font-sans uppercase text-zinc-500 mb-1">
                                {selectedRequestBody?.label || 'Payload'}
                              </div>
                              {selectedRequestBody && !selectedRequestBody.isEmpty ? (
                                selectedStep.request.protocol === 'fix' ? (
                                  <pre className="whitespace-pre-wrap break-all text-zinc-300 bg-zinc-900/50 border border-zinc-800/80 p-2 rounded-[3px]">
                                    {selectedRequestBody.text}
                                  </pre>
                                ) : (
                                  <FormattedBodyViewer
                                    key={`${selectedStep.id}:req`}
                                    content={selectedRequestBody.text}
                                    format={selectedRequestBody.format}
                                    searchQuery={detailSearchQuery}
                                  />
                                )
                              ) : (
                                <div className="text-zinc-500 font-sans text-[11px]">
                                  No request payload sent.
                                </div>
                              )}
                            </div>
                          </div>
                        )}

                        {detailTab === 'headers' &&
                          (selectedHeaders.length === 0 ? (
                            <div className="text-zinc-500 font-sans text-xs">
                              No {headerLabel.toLowerCase()} returned.
                            </div>
                          ) : (
                            <div className="border border-zinc-800/80 divide-y divide-zinc-800/60">
                              {selectedHeaders.map(([key, val]) => (
                                <div
                                  key={key}
                                  className="grid grid-cols-[200px_1fr] gap-3 px-2.5 py-1.5 text-[11px]"
                                >
                                  <span className="text-zinc-400 truncate" title={key}>
                                    {key}
                                  </span>
                                  <span className="text-zinc-200 break-all">{val}</span>
                                </div>
                              ))}
                            </div>
                          ))}

                        {detailTab === 'tests' &&
                          (selectedAssertions.length === 0 ? (
                            <div className="text-zinc-500 font-sans text-xs">
                              No assertions or test scripts ran on this step.
                            </div>
                          ) : (
                            <div className="divide-y divide-zinc-800/60 border border-zinc-800/80">
                              {selectedAssertions.map((item, idx) => (
                                <div
                                  key={`${item.id}-${idx}`}
                                  className="px-2.5 py-2 flex items-start justify-between gap-3 bg-zinc-900/25"
                                >
                                  <div className="flex items-start gap-2 min-w-0">
                                    {item.passed ? (
                                      <CheckCircle2
                                        size={13}
                                        className="text-emerald-400 flex-shrink-0 mt-0.5"
                                      />
                                    ) : (
                                      <XCircle
                                        size={13}
                                        className="text-red-400 flex-shrink-0 mt-0.5"
                                      />
                                    )}
                                    <div className="min-w-0">
                                      <div className="text-zinc-100 font-sans font-medium">
                                        {item.name}
                                      </div>
                                      {item.target && (
                                        <div className="text-[10px] text-zinc-500">
                                          {item.target}
                                          {item.operator ? ` ${item.operator}` : ''}
                                          {item.expected !== undefined ? ` ${item.expected}` : ''}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                  <div
                                    className={`text-[11px] break-words text-right max-w-[50%] ${
                                      item.passed ? 'text-emerald-400/90' : 'text-red-400'
                                    }`}
                                  >
                                    {item.passed
                                      ? item.actual !== undefined
                                        ? `actual: ${
                                            typeof item.actual === 'object'
                                              ? JSON.stringify(item.actual)
                                              : String(item.actual)
                                          }`
                                        : 'PASSED'
                                      : item.error || 'Failed'}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ))}

                        {detailTab === 'logs' &&
                          (selectedStep.logs.length === 0 ? (
                            <div className="text-zinc-500 font-sans text-xs">
                              No script logs emitted by this step.
                            </div>
                          ) : (
                            <div className="space-y-1">
                              {selectedStep.logs.map((line, idx) => (
                                <div key={idx} className="flex items-start gap-2.5">
                                  <span className="text-zinc-600 tabular-nums w-5 text-right flex-shrink-0">
                                    {idx + 1}
                                  </span>
                                  <span className="text-zinc-200 whitespace-pre-wrap break-words">
                                    {line}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            ))}

          {activeTab === 'assertions' && (
            <div className="flex-1 overflow-y-auto p-2.5">
              {allAssertions.length === 0 ? (
                <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                  No assertion results yet. Add rules to any node or an Assert/Evaluate node and run the workflow.
                </div>
              ) : (
                <div className="divide-y divide-zinc-800/60 border border-zinc-800/80">
                  {allAssertions.map((item, idx) => (
                    <button
                      key={`${item.stepId}-${item.id}-${idx}`}
                      type="button"
                      onClick={() => {
                        setActiveTab('timeline');
                        setTimelineFilter('all');
                        setSelectedStepId(item.stepId);
                        setDetailTab('tests');
                        onSelectNode(item.nodeId);
                      }}
                      className="w-full text-left flex items-center justify-between gap-3 px-2.5 py-1.5 bg-zinc-900/30 hover:bg-zinc-900 cursor-pointer transition-colors"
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
                        className={`text-[11px] truncate max-w-[380px] ${
                          item.passed ? 'text-emerald-400/90' : 'text-red-400'
                        }`}
                      >
                        {item.passed
                          ? `actual: ${
                              typeof item.actual === 'object'
                                ? JSON.stringify(item.actual)
                                : String(item.actual ?? '')
                            }`
                          : item.error || 'Failed'}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'variables' && (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              <div className="h-7 px-3 border-b border-zinc-800/70 bg-zinc-900/40 flex items-center justify-between gap-2 flex-shrink-0 select-none">
                <div className="flex items-center gap-1">
                  {(
                    [
                      { id: 'all', label: `All (${allVariableRows.length})` },
                      { id: 'environment', label: `Env (${envVarCount})` },
                      { id: 'local', label: `Local (${localVarCount})` },
                    ] as const
                  ).map((pill) => (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setVarsFilter(pill.id)}
                      className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                        varsFilter === pill.id
                          ? 'bg-zinc-800 text-zinc-100'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>
                <div className="text-[10px] font-sans text-zinc-500 truncate">
                  {activeEnvironmentName
                    ? `ENV syncs to "${activeEnvironmentName}" · LOCAL stays in run`
                    : 'No active Environment selected · ENV changes stay local until an Environment is active'}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-2.5">
                {allVariableRows.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                    No runtime workflow variables set or extracted yet.
                  </div>
                ) : visibleVariableRows.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                    No {varsFilter === 'environment' ? 'environment' : 'local'} variables recorded in this run.
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-800/60 border border-zinc-800/80">
                    <div className="grid grid-cols-[142px_180px_1fr_170px] gap-3 px-2.5 py-1 bg-zinc-900/60 text-[10px] font-sans uppercase text-zinc-400">
                      <span>Scope</span>
                      <span>Variable</span>
                      <span>Value</span>
                      <span>Source</span>
                    </div>
                    {visibleVariableRows.map((row) => (
                      <div
                        key={row.rowId}
                        className="group grid grid-cols-[142px_180px_1fr_170px] gap-3 px-2.5 py-1.5 text-[11px] items-center hover:bg-zinc-900/40"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {row.scope === 'environment' ? (
                            <>
                              <span className="px-1.5 py-0.2 rounded-[3px] border text-[9px] font-bold uppercase text-sky-300 bg-sky-950/60 border-sky-800/60 flex-shrink-0">
                                ENV
                              </span>
                              {row.syncedToEnvironment ? (
                                <span
                                  className="inline-flex items-center gap-0.5 text-[10px] font-sans text-emerald-400 truncate"
                                  title={
                                    activeEnvironmentName
                                      ? `Persisted to environment "${activeEnvironmentName}"`
                                      : 'Persisted to active environment'
                                  }
                                >
                                  <Check size={10} className="flex-shrink-0" />
                                  <span>Synced</span>
                                </span>
                              ) : runtime.isRunning ? (
                                <span className="text-[10px] font-sans text-zinc-500 truncate">
                                  Pending
                                </span>
                              ) : (
                                <span
                                  className="text-[10px] font-sans text-amber-400 truncate"
                                  title="Not persisted to a workspace environment"
                                >
                                  Local only
                                </span>
                              )}
                            </>
                          ) : (
                            <>
                              <span className="px-1.5 py-0.2 rounded-[3px] border text-[9px] font-bold uppercase text-zinc-300 bg-zinc-900 border-zinc-700/80 flex-shrink-0">
                                LOCAL
                              </span>
                              {row.startNodeLabel && (
                                <span
                                  className="text-[10px] font-sans text-zinc-400 truncate"
                                  title={`Scoped to start node "${row.startNodeLabel}"`}
                                >
                                  {row.startNodeLabel}
                                </span>
                              )}
                            </>
                          )}
                        </div>
                        <span className="text-primary truncate" title={`{{${row.key}}}`}>
                          {`{{${row.key}}}`}
                        </span>
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <span className="text-zinc-200 break-all min-w-0">{row.value}</span>
                          <button
                            type="button"
                            onClick={() => void handleCopyVarValue(row.rowId, row.value)}
                            className="p-0.5 rounded-[3px] text-zinc-500 hover:text-zinc-100 hover:bg-zinc-800 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0"
                            title="Copy value"
                            aria-label={`Copy value of ${row.key}`}
                          >
                            {copiedVarKey === row.rowId ? (
                              <Check size={11} className="text-emerald-400" />
                            ) : (
                              <Copy size={11} />
                            )}
                          </button>
                        </div>
                        <span
                          className="text-zinc-500 font-sans text-[10px] truncate"
                          title={row.source}
                        >
                          {row.source}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === 'logs' && (
            <div className="flex-1 overflow-y-auto p-2.5">
              {runtime.logs.length === 0 ? (
                <div className="h-full flex items-center justify-center text-zinc-500 font-sans text-xs">
                  No console logs emitted.
                </div>
              ) : (
                <div className="space-y-1 text-[11px]">
                  {runtime.logs.map((entry) => {
                    const matchedStep = entry.nodeId
                      ? runtime.steps.find((s) => s.nodeId === entry.nodeId)
                      : undefined;
                    return (
                      <div
                        key={entry.id}
                        onClick={() => {
                          if (matchedStep) {
                            setActiveTab('timeline');
                            setTimelineFilter('all');
                            setSelectedStepId(matchedStep.id);
                            setDetailTab(getDefaultStepDetailTab(matchedStep));
                          }
                          if (entry.nodeId) {
                            onSelectNode(entry.nodeId);
                          }
                        }}
                        className={`flex items-start gap-2 px-1.5 py-0.5 rounded-[3px] ${
                          entry.nodeId ? 'hover:bg-zinc-900 cursor-pointer' : ''
                        }`}
                      >
                        <span className="text-zinc-500 tabular-nums flex-shrink-0">
                          {new Date(entry.timestamp).toLocaleTimeString()}
                        </span>
                        <span
                          className={`uppercase text-[10px] font-bold flex-shrink-0 ${
                            entry.level === 'error'
                              ? 'text-red-400'
                              : entry.level === 'warn'
                              ? 'text-amber-400'
                              : 'text-zinc-500'
                          }`}
                        >
                          {entry.level}
                        </span>
                        <span
                          className={`whitespace-pre-wrap break-words ${
                            entry.level === 'error'
                              ? 'text-red-300'
                              : entry.level === 'warn'
                              ? 'text-amber-300'
                              : 'text-zinc-300'
                          }`}
                        >
                          {entry.message}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeTab === 'history' && (
            <WorkflowHistoryTab
              runHistory={runHistory}
              currentWorkflowVersion={currentWorkflowVersion}
              currentUserId={currentUserId}
              currentNodeIds={currentNodeIds}
              onSelectNode={onSelectNode}
              onDeleteRun={onDeleteRun}
              onClearHistory={onClearHistory}
            />
          )}
        </div>
      )}
    </div>
  );
};
