import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Protocol, WorkflowRun, WorkflowRunStatus } from '@api-lab/api-types';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Crosshair,
  Globe,
  Layers,
  Play,
  Trash2,
  XCircle,
} from 'lucide-react';
import { Avatar } from '../common/Avatar';
import { formatVersionLabel } from '../../utils/appVersion';
import {
  buildHistoryRunCopyText,
  computeRunDelta,
  filterWorkflowRuns,
  formatRelativeRunTime,
  formatRunDuration,
  groupRecordedStepsByStartNode,
  isRunFailureStatus,
  parseWorkflowRunSummary,
  type RecordedStepItem,
} from '../../utils/workflowRunHistory';
import {
  shouldShowTimelineGroups,
  toggleTimelineGroupCollapsed,
} from '../../utils/workflowConsole';

interface WorkflowHistoryTabProps {
  runHistory: WorkflowRun[];
  currentWorkflowVersion?: number;
  currentUserId?: string | null;
  currentNodeIds?: ReadonlySet<string>;
  onSelectNode: (nodeId: string) => void;
  onDeleteRun?: (runId: string) => Promise<void> | void;
  onClearHistory?: () => Promise<void> | void;
}

function getStatusPillClass(status: WorkflowRunStatus): string {
  switch (status) {
    case 'passed':
      return 'text-semantic-success bg-semantic-success/10 border-semantic-success/35';
    case 'stopped':
      return 'text-zinc-300 bg-zinc-900 border-zinc-700';
    case 'failed':
    case 'error':
    default:
      return 'text-semantic-error bg-semantic-error/10 border-semantic-error/35';
  }
}

function getProtocolBadgeClass(proto: Protocol): string {
  switch (proto) {
    case 'http':
      return 'text-semantic-success border-semantic-success/35 bg-semantic-success/10';
    case 'grpc':
      return 'text-secondary border-secondary/35 bg-secondary/10';
    case 'fix':
      return 'text-semantic-info border-semantic-info/35 bg-semantic-info/10';
  }
}

export const WorkflowHistoryTab: React.FC<WorkflowHistoryTabProps> = ({
  runHistory,
  currentWorkflowVersion,
  currentUserId,
  currentNodeIds,
  onSelectNode,
  onDeleteRun,
  onClearHistory,
}) => {
  const [statusFilter, setStatusFilter] = useState<'all' | 'failed' | 'passed'>('all');
  const [onlyMine, setOnlyMine] = useState(false);
  const [onlyCurrentVersion, setOnlyCurrentVersion] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    () => runHistory[0]?.id ?? null
  );
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [confirmDeleteRunId, setConfirmDeleteRunId] = useState<string | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);

  const failedRunCount = useMemo(
    () => runHistory.filter((r) => isRunFailureStatus(r.status)).length,
    [runHistory]
  );

  const passedRunCount = useMemo(
    () => runHistory.filter((r) => r.status === 'passed').length,
    [runHistory]
  );

  const visibleRuns = useMemo(
    () =>
      filterWorkflowRuns(runHistory, {
        status: statusFilter,
        onlyMine,
        onlyCurrentVersion,
        currentUserId,
        currentVersion: currentWorkflowVersion,
      }),
    [runHistory, statusFilter, onlyMine, onlyCurrentVersion, currentUserId, currentWorkflowVersion]
  );

  // Build index lookup into unfiltered runHistory so deltas compare against the true chronologically prior run
  const priorRunById = useMemo(() => {
    const map = new Map<string, WorkflowRun | undefined>();
    for (let i = 0; i < runHistory.length; i++) {
      map.set(runHistory[i].id, runHistory[i + 1]);
    }
    return map;
  }, [runHistory]);

  // Keep selection aligned with visible runs
  useEffect(() => {
    if (visibleRuns.length === 0) {
      setSelectedRunId(null);
      return;
    }
    if (!selectedRunId || !visibleRuns.some((r) => r.id === selectedRunId)) {
      setSelectedRunId(visibleRuns[0].id);
    }
  }, [visibleRuns, selectedRunId]);

  useEffect(() => {
    setConfirmDeleteRunId(null);
  }, [selectedRunId]);

  const selectedRun = useMemo(
    () => (selectedRunId ? visibleRuns.find((r) => r.id === selectedRunId) ?? null : null),
    [visibleRuns, selectedRunId]
  );

  const selectedParsed = useMemo(
    () => (selectedRun ? parseWorkflowRunSummary(selectedRun) : null),
    [selectedRun]
  );

  const recordedStepGroups = useMemo(
    () => (selectedParsed ? groupRecordedStepsByStartNode(selectedParsed.steps) : []),
    [selectedParsed]
  );
  const showRecordedStepGroups = shouldShowTimelineGroups(recordedStepGroups);
  const [collapsedStepGroups, setCollapsedStepGroups] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  useEffect(() => {
    setCollapsedStepGroups(new Set());
  }, [selectedRunId]);

  const selectedDelta = useMemo(
    () => (selectedRun ? computeRunDelta(selectedRun, priorRunById.get(selectedRun.id)) : null),
    [selectedRun, priorRunById]
  );

  const renderRecordedStep = ({ step, stepNumber }: RecordedStepItem) => {
    const stepFailed = step.status === 'failed' || Boolean(step.error);
    const stepTotalTests = step.assertionsPassed + step.assertionsFailed;
    const canLocate = Boolean(step.nodeId && currentNodeIds?.has(step.nodeId));

    return (
      <div
        key={`${step.nodeId}-${stepNumber}`}
        className={`px-2.5 py-1.5 flex items-center justify-between gap-3 ${
          stepFailed ? 'bg-semantic-error/[0.04]' : 'hover:bg-zinc-900/40'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="text-[10px] text-zinc-500 tabular-nums w-5 flex-shrink-0">
            #{stepNumber}
          </span>
          {stepFailed ? (
            <XCircle
              size={12}
              className="text-semantic-error flex-shrink-0"
            />
          ) : (
            <CheckCircle2
              size={12}
              className="text-semantic-success flex-shrink-0"
            />
          )}
          <span className="font-sans font-medium text-zinc-200 truncate">
            {step.nodeLabel}
          </span>
          {step.protocol && (
            <span
              className={`px-1 rounded-[3px] border text-[9px] font-mono uppercase flex-shrink-0 ${getProtocolBadgeClass(
                step.protocol
              )}`}
            >
              {step.protocol}
            </span>
          )}
          {step.triggerIndex !== undefined && (
            <span className="text-[10px] text-semantic-info flex-shrink-0">
              #{step.triggerIndex}
            </span>
          )}
          {(step.targetLabel || step.error) && (
            <span
              className={`text-[10px] truncate min-w-0 ${
                step.error ? 'text-semantic-error' : 'text-zinc-500'
              }`}
              title={step.error || step.targetLabel}
            >
              {step.error || step.targetLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-[10px] tabular-nums flex-shrink-0">
          {step.statusCodeLabel && (
            <span
              className={`px-1 rounded-[3px] border ${
                stepFailed
                  ? 'text-semantic-error bg-semantic-error/10 border-semantic-error/30'
                  : 'text-zinc-300 bg-zinc-900 border-zinc-800'
              }`}
            >
              {step.statusCodeLabel}
            </span>
          )}
          {stepTotalTests > 0 && (
            <span
              className={
                step.assertionsFailed > 0
                  ? 'text-semantic-error'
                  : 'text-semantic-success'
              }
            >
              {step.assertionsPassed}/{stepTotalTests}
            </span>
          )}
          <span className="text-zinc-500 w-12 text-right">
            {formatRunDuration(step.durationMs)}
          </span>
          {canLocate && (
            <button
              type="button"
              onClick={() => onSelectNode(step.nodeId)}
              className="p-0.5 rounded-[3px] text-zinc-500 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
              title="Locate node on canvas"
              aria-label={`Locate ${step.nodeLabel} on canvas`}
            >
              <Crosshair size={11} />
            </button>
          )}
        </div>
      </div>
    );
  };

  const handleCopyReport = useCallback(async (run: WorkflowRun) => {
    try {
      await navigator.clipboard.writeText(buildHistoryRunCopyText(run));
      setCopiedRunId(run.id);
      setTimeout(() => {
        setCopiedRunId((curr) => (curr === run.id ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  }, []);

  const handleConfirmDeleteRun = useCallback(
    async (runId: string) => {
      if (!onDeleteRun) return;
      setMutatingId(runId);
      try {
        await onDeleteRun(runId);
        setConfirmDeleteRunId(null);
      } finally {
        setMutatingId(null);
      }
    },
    [onDeleteRun]
  );

  const handleConfirmClearAll = useCallback(async () => {
    if (!onClearHistory) return;
    setMutatingId('__clear_all__');
    try {
      await onClearHistory();
      setConfirmClearAll(false);
    } finally {
      setMutatingId(null);
    }
  }, [onClearHistory]);

  if (runHistory.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-zinc-500 font-sans text-xs">
        No saved run history yet. Run this workflow to record execution details here.
      </div>
    );
  }

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden">
      {/* Left Master List: Saved Run History */}
      <div className="w-[43%] min-w-[300px] max-w-[500px] border-r border-zinc-800/80 flex flex-col min-h-0 bg-zinc-950">
        {/* Compact Filter & Clear Bar */}
        <div className="h-7 px-2.5 border-b border-zinc-800/70 flex items-center justify-between gap-2 bg-zinc-900/40 flex-shrink-0 select-none">
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              onClick={() => setStatusFilter('all')}
              className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                statusFilter === 'all'
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              All ({runHistory.length})
            </button>
            {failedRunCount > 0 && (
              <button
                type="button"
                onClick={() => setStatusFilter('failed')}
                className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                  statusFilter === 'failed'
                    ? 'bg-semantic-error/15 text-semantic-error border border-semantic-error/35'
                    : 'text-semantic-error/80 hover:text-semantic-error'
                }`}
              >
                Failed ({failedRunCount})
              </button>
            )}
            {passedRunCount > 0 && (
              <button
                type="button"
                onClick={() => setStatusFilter('passed')}
                className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                  statusFilter === 'passed'
                    ? 'bg-semantic-success/15 text-semantic-success border border-semantic-success/35'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Passed ({passedRunCount})
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            {currentUserId && (
              <button
                type="button"
                onClick={() => setOnlyMine((prev) => !prev)}
                className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium transition-colors ${
                  onlyMine
                    ? 'bg-primary/15 text-primary border border-primary/35'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
                title="Show only runs you executed"
              >
                Mine
              </button>
            )}
            {typeof currentWorkflowVersion === 'number' && (
              <button
                type="button"
                onClick={() => setOnlyCurrentVersion((prev) => !prev)}
                className={`px-1.5 py-0.5 rounded-[3px] text-[10px] font-mono tabular-nums font-medium transition-colors ${
                  onlyCurrentVersion
                    ? 'bg-primary/15 text-primary border border-primary/35'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
                title={`Filter to current workflow version v${currentWorkflowVersion}`}
              >
                v{currentWorkflowVersion}
              </button>
            )}
            {onClearHistory &&
              (confirmClearAll ? (
                <div className="flex items-center gap-1 pl-1 border-l border-zinc-800">
                  <button
                    type="button"
                    disabled={mutatingId === '__clear_all__'}
                    onClick={() => void handleConfirmClearAll()}
                    className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium text-semantic-error bg-semantic-error/15 border border-semantic-error/35 hover:bg-semantic-error/25 disabled:opacity-50"
                  >
                    Clear?
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="px-1 py-0.5 rounded-[3px] text-[10px] font-sans text-zinc-400 hover:text-zinc-200"
                  >
                    No
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  className="p-0.5 rounded-[3px] text-zinc-500 hover:text-semantic-error hover:bg-zinc-800 transition-colors"
                  title="Clear all saved run history"
                  aria-label="Clear all saved run history"
                >
                  <Trash2 size={11} />
                </button>
              ))}
          </div>
        </div>

        {/* Run Rows */}
        <div className="flex-1 overflow-y-auto divide-y divide-zinc-800/50">
          {visibleRuns.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center gap-1.5 px-4 text-center text-zinc-500 font-sans text-xs">
              <span>No runs match the active filters.</span>
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('all');
                  setOnlyMine(false);
                  setOnlyCurrentVersion(false);
                }}
                className="text-[11px] text-primary hover:underline"
              >
                Reset filters
              </button>
            </div>
          ) : (
            visibleRuns.map((run) => {
              const isSelected = selectedRun?.id === run.id;
              const isFailed = isRunFailureStatus(run.status);
              const parsed = parseWorkflowRunSummary(run);
              const delta = computeRunDelta(run, priorRunById.get(run.id));
              const totalAssertions = run.passed_assertions + run.failed_assertions;
              const isSelf = Boolean(currentUserId && run.triggered_by === currentUserId);
              const executorName = run.triggered_by_user?.name || 'Unknown user';
              const isOlderVersion =
                typeof currentWorkflowVersion === 'number' &&
                typeof run.workflow_version === 'number' &&
                run.workflow_version !== currentWorkflowVersion;

              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setSelectedRunId(run.id)}
                  className={`relative w-full text-left px-3 py-2 flex flex-col gap-1 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-zinc-900/95'
                      : isFailed
                      ? 'bg-semantic-error/[0.04] hover:bg-semantic-error/[0.08]'
                      : 'hover:bg-zinc-900/60'
                  }`}
                >
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className={`absolute left-0 top-0 bottom-0 w-[2px] ${
                        isFailed ? 'bg-semantic-error' : 'bg-primary'
                      }`}
                    />
                  )}

                  {/* Line 1: Status, Version, Mode, Environment, Duration + Relative Time */}
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`text-[9px] font-bold uppercase px-1.5 py-0.2 rounded-[3px] border flex-shrink-0 ${getStatusPillClass(
                          run.status
                        )}`}
                      >
                        {run.status}
                      </span>

                      <span
                        className={`text-[10px] font-mono tabular-nums px-1 py-0.2 rounded-[3px] border flex-shrink-0 ${
                          run.workflow_is_draft
                            ? 'text-primary bg-primary/10 border-primary/35'
                            : isOlderVersion
                            ? 'text-zinc-500 bg-zinc-900/60 border-zinc-800'
                            : 'text-zinc-200 bg-zinc-900 border-zinc-700/80'
                        }`}
                        title={
                          run.workflow_version
                            ? `Workflow v${run.workflow_version}${
                                run.workflow_is_draft ? ' (executed with unsaved draft changes)' : ''
                              }${
                                isOlderVersion && currentWorkflowVersion
                                  ? ` · Current editor is v${currentWorkflowVersion}`
                                  : ''
                              }`
                            : 'Workflow version not recorded (legacy run)'
                        }
                      >
                        {run.workflow_version ? `v${run.workflow_version}` : 'v—'}
                        {run.workflow_is_draft ? '*' : ''}
                      </span>

                      <span
                        className={`text-[9px] font-mono uppercase flex-shrink-0 ${
                          run.mode === 'live' ? 'text-semantic-info' : 'text-zinc-500'
                        }`}
                      >
                        {run.mode}
                      </span>

                      <span
                        className={`text-[10px] font-sans truncate max-w-[110px] ${
                          run.environment_name ? 'text-zinc-300' : 'text-zinc-500'
                        }`}
                        title={
                          run.environment_name
                            ? `Environment: ${run.environment_name}`
                            : 'No active environment'
                        }
                      >
                        {run.environment_name || 'No env'}
                      </span>
                    </div>

                    <div
                      className="flex items-center gap-1.5 text-[10px] tabular-nums flex-shrink-0 text-zinc-400"
                      title={new Date(run.started_at).toLocaleString()}
                    >
                      <span>{formatRunDuration(run.duration_ms)}</span>
                      {delta && delta.durationDeltaMs !== 0 && (
                        <span
                          className={`text-[9px] ${
                            delta.isSlower ? 'text-semantic-warning' : 'text-semantic-success'
                          }`}
                          title={`Compared to previous ${run.mode} run (${delta.durationDeltaLabel})`}
                        >
                          {delta.durationDeltaLabel}
                        </span>
                      )}
                      <span className="text-zinc-500">{formatRelativeRunTime(run.started_at)}</span>
                    </div>
                  </div>

                  {/* Line 2: Executor Avatar + Name, Steps, Assertions */}
                  <div className="flex items-center justify-between gap-2 min-w-0 text-[10px]">
                    <div
                      className="flex items-center gap-1.5 min-w-0"
                      title={
                        run.triggered_by_user
                          ? `${run.triggered_by_user.name} (${run.triggered_by_user.email})`
                          : 'Executor account no longer available'
                      }
                    >
                      <Avatar
                        avatar={run.triggered_by_user?.avatar}
                        name={executorName}
                        size={14}
                      />
                      <span className="font-sans text-zinc-300 truncate">{executorName}</span>
                      {isSelf && (
                        <span className="font-sans text-zinc-500 flex-shrink-0">(You)</span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 tabular-nums flex-shrink-0 text-zinc-400">
                      <span
                        className={parsed.failedSteps > 0 ? 'text-semantic-error font-medium' : ''}
                      >
                        {parsed.failedSteps > 0
                          ? `${parsed.passedSteps}/${run.total_steps} steps`
                          : `${run.total_steps} step${run.total_steps === 1 ? '' : 's'}`}
                      </span>
                      {totalAssertions > 0 && (
                        <span
                          className={
                            run.failed_assertions > 0
                              ? 'text-semantic-error'
                              : 'text-semantic-success'
                          }
                        >
                          {run.passed_assertions}/{totalAssertions} tests
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Line 3 (Conditional): Root-Cause Failure Preview */}
                  {isFailed && parsed.firstFailure && (
                    <div className="text-[10px] text-semantic-error truncate pl-5">
                      [{parsed.firstFailure.nodeLabel}] {parsed.firstFailure.message}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Detail Pane: Selected Run Inspection */}
      <div className="flex-1 min-w-0 flex flex-col bg-zinc-950 overflow-hidden">
        {!selectedRun || !selectedParsed ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-1 text-zinc-500 font-sans text-xs px-6 text-center">
            <span>Select a saved run to inspect version, executor, environment, and steps.</span>
          </div>
        ) : (
          <>
            {/* Run Detail Header Bar */}
            <div className="h-8 px-3 border-b border-zinc-800/70 bg-zinc-900/35 flex items-center justify-between gap-2 flex-shrink-0 select-none">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`px-1.5 py-0.2 rounded-[3px] border text-[10px] font-bold uppercase flex-shrink-0 ${getStatusPillClass(
                    selectedRun.status
                  )}`}
                >
                  {selectedRun.status}
                </span>
                <span
                  className={`px-1.5 py-0.2 rounded-[3px] border text-[10px] font-mono tabular-nums flex-shrink-0 ${
                    selectedRun.workflow_is_draft
                      ? 'text-primary bg-primary/10 border-primary/35'
                      : 'text-zinc-200 bg-zinc-900 border-zinc-700/80'
                  }`}
                >
                  {selectedRun.workflow_version ? `v${selectedRun.workflow_version}` : 'v—'}
                  {selectedRun.workflow_is_draft ? ' · draft' : ''}
                </span>
                <span className="text-[10px] font-mono uppercase text-zinc-400 flex-shrink-0">
                  {selectedRun.mode}
                </span>
                {selectedRun.environment_name && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-sans text-zinc-300 truncate">
                    <Globe size={10} className="text-zinc-500 flex-shrink-0" />
                    <span className="truncate">{selectedRun.environment_name}</span>
                  </span>
                )}
                <span className="inline-flex items-center gap-1 text-[10px] text-zinc-400 tabular-nums flex-shrink-0">
                  <Clock size={10} className="text-zinc-500" />
                  <span>{formatRunDuration(selectedRun.duration_ms)}</span>
                </span>
                {selectedDelta?.statusTransition && (
                  <span
                    className={`px-1.5 py-0.2 rounded-[3px] border text-[9px] font-sans uppercase font-semibold flex-shrink-0 ${
                      selectedDelta.statusTransition === 'recovered'
                        ? 'text-semantic-success bg-semantic-success/10 border-semantic-success/35'
                        : 'text-semantic-error bg-semantic-error/10 border-semantic-error/35'
                    }`}
                  >
                    {selectedDelta.statusTransition}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => void handleCopyReport(selectedRun)}
                  className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 flex items-center gap-1 transition-colors"
                  title="Copy Markdown diagnostic summary"
                >
                  {copiedRunId === selectedRun.id ? (
                    <>
                      <Check size={11} className="text-semantic-success" />
                      <span className="text-semantic-success">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy size={11} />
                      <span>Copy</span>
                    </>
                  )}
                </button>

                {onDeleteRun &&
                  (confirmDeleteRunId === selectedRun.id ? (
                    <div className="flex items-center gap-1 pl-1 border-l border-zinc-800">
                      <button
                        type="button"
                        disabled={mutatingId === selectedRun.id}
                        onClick={() => void handleConfirmDeleteRun(selectedRun.id)}
                        className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans font-medium text-semantic-error bg-semantic-error/15 border border-semantic-error/35 hover:bg-semantic-error/25 disabled:opacity-50"
                      >
                        Delete?
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteRunId(null)}
                        className="px-1 py-0.5 rounded-[3px] text-[10px] font-sans text-zinc-400 hover:text-zinc-200"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteRunId(selectedRun.id)}
                      className="p-1 rounded-[3px] text-zinc-500 hover:text-semantic-error hover:bg-zinc-800 transition-colors"
                      title="Delete this run from history"
                      aria-label="Delete this run from history"
                    >
                      <Trash2 size={12} />
                    </button>
                  ))}
              </div>
            </div>

            {/* Run Detail Scrollable Body (Viewer-level scroll only) */}
            <div className="flex-1 overflow-auto p-3 text-[11px] leading-relaxed space-y-3">
              {/* Root Cause Failure Banner */}
              {isRunFailureStatus(selectedRun.status) && selectedParsed.firstFailure && (
                <div className="px-2.5 py-2 border border-semantic-error/40 bg-semantic-error/10 text-semantic-error flex items-start justify-between gap-3 rounded-[3px]">
                  <div className="flex items-start gap-2 min-w-0">
                    <AlertCircle size={13} className="flex-shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-sans font-semibold text-zinc-100">
                        Failed at {selectedParsed.firstFailure.nodeLabel}
                      </div>
                      <div className="whitespace-pre-wrap break-words text-[11px] mt-0.5">
                        {selectedParsed.firstFailure.message}
                      </div>
                    </div>
                  </div>
                  {selectedParsed.firstFailure.nodeId &&
                    currentNodeIds?.has(selectedParsed.firstFailure.nodeId) && (
                      <button
                        type="button"
                        onClick={() => onSelectNode(selectedParsed.firstFailure!.nodeId!)}
                        className="px-1.5 py-0.5 rounded-[3px] text-[10px] font-sans text-zinc-200 bg-zinc-900/80 border border-zinc-700 hover:bg-zinc-800 flex items-center gap-1 flex-shrink-0 transition-colors"
                      >
                        <Crosshair size={10} />
                        <span>Locate</span>
                      </button>
                    )}
                </div>
              )}

              {/* Execution Metadata Table (Flat 1px Hairline) */}
              <div className="border border-zinc-800/80 divide-y divide-zinc-800/60">
                <div className="grid grid-cols-[124px_1fr] gap-3 px-2.5 py-1.5 items-center">
                  <span className="text-[10px] font-sans uppercase text-zinc-500">
                    Executed By
                  </span>
                  <div className="flex items-center gap-2 min-w-0 font-sans">
                    <Avatar
                      avatar={selectedRun.triggered_by_user?.avatar}
                      name={selectedRun.triggered_by_user?.name || 'Unknown user'}
                      size={16}
                    />
                    <span className="text-zinc-100 font-medium truncate">
                      {selectedRun.triggered_by_user?.name || 'Unknown user'}
                    </span>
                    {currentUserId && selectedRun.triggered_by === currentUserId && (
                      <span className="text-[10px] text-zinc-500">(You)</span>
                    )}
                    {selectedRun.triggered_by_user?.email && (
                      <span className="text-[10px] font-mono text-zinc-500 truncate">
                        · {selectedRun.triggered_by_user.email}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-[124px_1fr] gap-3 px-2.5 py-1.5 items-center">
                  <span className="text-[10px] font-sans uppercase text-zinc-500">
                    Workflow Version
                  </span>
                  <div className="flex items-center flex-wrap gap-2">
                    <span className="text-zinc-100 font-mono tabular-nums font-semibold">
                      {selectedRun.workflow_version
                        ? `v${selectedRun.workflow_version}`
                        : 'Not recorded (legacy run)'}
                    </span>
                    {selectedRun.workflow_is_draft && (
                      <span className="px-1.5 py-0.2 rounded-[3px] border text-[9px] font-sans uppercase font-semibold text-primary bg-primary/10 border-primary/35">
                        Unsaved draft
                      </span>
                    )}
                    {typeof currentWorkflowVersion === 'number' &&
                      typeof selectedRun.workflow_version === 'number' &&
                      selectedRun.workflow_version !== currentWorkflowVersion && (
                        <span className="text-[10px] font-sans text-zinc-500">
                          Current editor is v{currentWorkflowVersion}
                        </span>
                      )}
                  </div>
                </div>

                <div className="grid grid-cols-[124px_1fr] gap-3 px-2.5 py-1.5 items-center">
                  <span className="text-[10px] font-sans uppercase text-zinc-500">
                    Environment
                  </span>
                  <div className="flex items-center flex-wrap gap-2 min-w-0 font-sans">
                    <span
                      className={
                        selectedRun.environment_name ? 'text-zinc-200 font-medium' : 'text-zinc-500'
                      }
                    >
                      {selectedRun.environment_name || 'No active environment'}
                    </span>
                    {selectedParsed.meta.envSyncedKeys &&
                      selectedParsed.meta.envSyncedKeys.length > 0 && (
                        <span
                          className="text-[10px] font-mono text-semantic-info truncate"
                          title={`Updated variables: ${selectedParsed.meta.envSyncedKeys.join(', ')}`}
                        >
                          · Updated {selectedParsed.meta.envSyncedKeys.length} env var
                          {selectedParsed.meta.envSyncedKeys.length === 1 ? '' : 's'}:{' '}
                          {selectedParsed.meta.envSyncedKeys.join(', ')}
                        </span>
                      )}
                  </div>
                </div>

                <div className="grid grid-cols-[124px_1fr] gap-3 px-2.5 py-1.5 items-center">
                  <span className="text-[10px] font-sans uppercase text-zinc-500">Timing</span>
                  <div className="flex items-center flex-wrap gap-2 tabular-nums text-zinc-300">
                    <span>{new Date(selectedRun.started_at).toLocaleString()}</span>
                    {selectedRun.finished_at && (
                      <>
                        <span className="text-zinc-500">→</span>
                        <span>{new Date(selectedRun.finished_at).toLocaleTimeString()}</span>
                      </>
                    )}
                    <span className="text-zinc-500">·</span>
                    <span className="text-zinc-100 font-medium">
                      {formatRunDuration(selectedRun.duration_ms)}
                    </span>
                    {selectedDelta && selectedDelta.durationDeltaMs !== 0 && (
                      <span
                        className={`text-[10px] ${
                          selectedDelta.isSlower
                            ? 'text-semantic-warning'
                            : 'text-semantic-success'
                        }`}
                      >
                        ({selectedDelta.durationDeltaLabel} vs prev)
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-[124px_1fr] gap-3 px-2.5 py-1.5 items-center">
                  <span className="text-[10px] font-sans uppercase text-zinc-500">Profile</span>
                  <div className="flex items-center flex-wrap gap-2 text-[10px] text-zinc-300">
                    <span className="font-sans">
                      {selectedRun.mode === 'live' ? 'Live Listen' : 'Test DAG'}
                    </span>
                    {typeof selectedParsed.meta.stopOnFailure === 'boolean' && (
                      <span className="text-zinc-500 font-sans">
                        · Stop on fail: {selectedParsed.meta.stopOnFailure ? 'On' : 'Off'}
                      </span>
                    )}
                    {typeof selectedParsed.meta.nodeCount === 'number' && (
                      <span className="text-zinc-400 tabular-nums">
                        · {selectedParsed.meta.nodeCount}n/{selectedParsed.meta.edgeCount ?? 0}e
                      </span>
                    )}
                    {typeof selectedParsed.meta.triggerCount === 'number' && (
                      <span className="text-semantic-info tabular-nums">
                        · {selectedParsed.meta.triggerCount} trigger
                        {selectedParsed.meta.triggerCount === 1 ? '' : 's'}
                      </span>
                    )}
                    {selectedParsed.protocols.length > 0 && (
                      <span className="inline-flex items-center gap-1">
                        {selectedParsed.protocols.map((proto) => (
                          <span
                            key={proto}
                            className={`px-1 py-0.2 rounded-[3px] border text-[9px] font-mono uppercase ${getProtocolBadgeClass(
                              proto
                            )}`}
                          >
                            {proto}
                          </span>
                        ))}
                      </span>
                    )}
                    {selectedRun.client_version && (
                      <span className="text-zinc-500 tabular-nums">
                        · App {formatVersionLabel(selectedRun.client_version)}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Recorded Step Breakdown */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[10px] font-sans uppercase text-zinc-500 font-semibold">
                    Recorded Steps ({selectedParsed.steps.length}
                    {selectedRun.total_steps > selectedParsed.steps.length
                      ? ` of ${selectedRun.total_steps}`
                      : ''}
                    )
                  </span>
                  <span className="text-[10px] tabular-nums text-zinc-500">
                    {selectedRun.passed_assertions}/
                    {selectedRun.passed_assertions + selectedRun.failed_assertions} assertions passed
                  </span>
                </div>

                {selectedParsed.steps.length === 0 ? (
                  <div className="border border-zinc-800/80 px-3 py-4 text-center text-zinc-500 font-sans text-xs flex items-center justify-center gap-1.5">
                    <Layers size={13} className="text-zinc-600" />
                    <span>No per-step summary recorded for this run.</span>
                  </div>
                ) : (
                  <div className="border border-zinc-800/80 divide-y divide-zinc-800/60">
                    {showRecordedStepGroups
                      ? recordedStepGroups.map((group) => {
                          const collapsed = collapsedStepGroups.has(group.key);
                          return (
                            <div key={group.key} className="flex flex-col divide-y divide-zinc-800/60">
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedStepGroups((prev) =>
                                    toggleTimelineGroupCollapsed(prev, group.key)
                                  )
                                }
                                aria-expanded={!collapsed}
                                className="h-6 px-2.5 flex items-center gap-1.5 bg-zinc-900 text-left font-sans text-[10px] text-zinc-300 hover:text-zinc-100 transition-colors"
                                title={collapsed ? 'Expand start node group' : 'Collapse start node group'}
                              >
                                {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                                <Play size={9} className="text-zinc-500 flex-shrink-0" />
                                <span className="font-semibold truncate">{group.label}</span>
                                <span className="text-zinc-500 tabular-nums flex-shrink-0">
                                  {group.items.length}
                                </span>
                                {group.failedCount > 0 && (
                                  <span className="text-semantic-error tabular-nums flex-shrink-0">
                                    {group.failedCount} failed
                                  </span>
                                )}
                              </button>
                              {!collapsed && group.items.map(renderRecordedStep)}
                            </div>
                          );
                        })
                      : selectedParsed.steps.map((step, idx) =>
                          renderRecordedStep({ step, stepNumber: idx + 1 })
                        )}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
