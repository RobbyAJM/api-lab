import React from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
} from '@xyflow/react';
import { X } from 'lucide-react';

export interface WorkflowAnimatedEdgeData {
  animateEdges?: boolean;
  isWorkflowRunning?: boolean;
  isSourceListening?: boolean;
  pulseTone?: 'active' | 'pass' | 'fail' | 'trigger';
  pulseCount?: number;
  lastPulseAt?: number;
  edgeLabel?: string;
  onDeleteEdge?: (id: string) => void;
  [key: string]: unknown;
}

const WorkflowAnimatedEdgeInner: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  sourceHandleId,
  selected,
  data,
}) => {
  const edgeData = (data || {}) as WorkflowAnimatedEdgeData;
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.32,
  });

  const animateEnabled = edgeData.animateEdges !== false;
  const isRecentlyPulsed =
    Boolean(edgeData.lastPulseAt) && Date.now() - (edgeData.lastPulseAt || 0) < 2500;
  const isListening = Boolean(edgeData.isSourceListening);

  // Semantic stroke color by port handle and live execution tone
  let strokeColor = 'rgb(var(--color-zinc-500))';
  if (sourceHandleId === 'file') {
    strokeColor = 'rgb(var(--color-secondary))';
  } else if (sourceHandleId === 'failure' || sourceHandleId === 'fail' || sourceHandleId === 'on_error') {
    strokeColor = '#f87171';
  } else if (sourceHandleId === 'pass' || sourceHandleId === 'true' || sourceHandleId === 'on_logon') {
    strokeColor = '#34d399';
  } else if (sourceHandleId === 'on_message') {
    strokeColor = '#38bdf8';
  } else if (animateEnabled) {
    strokeColor = 'rgb(var(--color-primary) / 0.72)';
  }

  if (edgeData.pulseTone === 'fail') {
    strokeColor = '#ef4444';
  } else if (edgeData.pulseTone === 'pass') {
    strokeColor = '#22c55e';
  } else if (edgeData.pulseTone === 'trigger') {
    strokeColor = '#38bdf8';
  } else if (edgeData.pulseTone === 'active' || selected) {
    strokeColor = 'rgb(var(--color-primary))';
  }

  const animClass = !animateEnabled
    ? 'workflow-edge-dotted-static'
    : isRecentlyPulsed
    ? 'workflow-edge-active'
    : isListening || edgeData.isWorkflowRunning
    ? 'workflow-edge-listening'
    : 'workflow-edge-dotted';

  const defaultHandleBadge =
    sourceHandleId === 'on_message'
      ? 'MSG'
      : sourceHandleId === 'on_logon'
      ? 'LOGON'
      : sourceHandleId === 'failure' || sourceHandleId === 'fail' || sourceHandleId === 'on_error'
      ? 'FAIL'
      : sourceHandleId === 'pass'
      ? 'PASS'
      : sourceHandleId === 'true'
      ? 'TRUE'
      : sourceHandleId === 'false'
      ? 'FALSE'
      : sourceHandleId === 'file'
      ? 'FILE'
      : '';

  const chipText = edgeData.edgeLabel || defaultHandleBadge;
  const countSuffix =
    edgeData.pulseCount && edgeData.pulseCount > 0 ? ` · ${edgeData.pulseCount}×` : '';

  return (
    <>
      {/* Subtle solid under-path on selection for crisp contrast */}
      {selected && (
        <path
          d={edgePath}
          fill="none"
          stroke={strokeColor}
          strokeOpacity={0.22}
          strokeWidth={5}
        />
      )}

      <BaseEdge
        id={id}
        path={edgePath}
        className={animClass}
        interactionWidth={18}
        style={{
          stroke: strokeColor,
          strokeWidth: selected || isRecentlyPulsed ? 2.2 : 1.75,
        }}
      />

      {/* Live traveling pulse bead along the Bezier path */}
      {animateEnabled && (isRecentlyPulsed || isListening) && (
        <circle
          key={edgeData.lastPulseAt || 'listening'}
          r={isRecentlyPulsed ? 3.2 : 2.4}
          fill={strokeColor}
        >
          <animateMotion
            dur={isRecentlyPulsed ? '0.65s' : '1.8s'}
            repeatCount={isListening ? 'indefinite' : '1'}
            path={edgePath}
          />
        </circle>
      )}

      {(chipText || countSuffix || selected) && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              pointerEvents: 'all',
            }}
            className="nodrag nopan flex items-center gap-1"
          >
            {(chipText || countSuffix) && (
              <span
                className={`px-1.5 py-0.5 rounded-[3px] border text-[9px] font-mono font-medium tabular-nums select-none ${
                  edgeData.pulseTone === 'fail'
                    ? 'bg-red-950/90 border-red-800/70 text-red-300'
                    : edgeData.pulseTone === 'pass'
                    ? 'bg-emerald-950/90 border-emerald-800/70 text-emerald-300'
                    : edgeData.pulseTone === 'trigger'
                    ? 'bg-sky-950/90 border-sky-800/70 text-sky-300'
                    : 'bg-zinc-900/95 border-zinc-750 text-zinc-300'
                }`}
              >
                {chipText}
                {countSuffix}
              </span>
            )}
            {selected && edgeData.onDeleteEdge && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  edgeData.onDeleteEdge?.(id);
                }}
                className="p-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-400 hover:text-red-400 hover:border-red-700/70 transition"
                title="Delete connection"
              >
                <X size={10} />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
};

export const WorkflowAnimatedEdge = React.memo(WorkflowAnimatedEdgeInner);
WorkflowAnimatedEdge.displayName = 'WorkflowAnimatedEdge';
