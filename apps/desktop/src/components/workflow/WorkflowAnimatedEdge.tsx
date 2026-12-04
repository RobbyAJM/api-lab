import React, { useState } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
} from '@xyflow/react';
import { Trash2 } from 'lucide-react';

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
  const [hovered, setHovered] = useState(false);
  const edgeData = (data || {}) as WorkflowAnimatedEdgeData;
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.36,
  });

  const animateEnabled = edgeData.animateEdges !== false;
  const isRecentlyPulsed =
    Boolean(edgeData.lastPulseAt) && Date.now() - (edgeData.lastPulseAt || 0) < 2500;
  const isListening = Boolean(edgeData.isSourceListening);

  // Sleek neutral wire at rest (matching reference canvas), illuminating semantically on pulse/selection/hover
  let strokeColor = 'rgb(var(--color-zinc-500))';
  if (sourceHandleId === 'file') {
    strokeColor = 'rgb(var(--color-secondary) / 0.85)';
  } else if (sourceHandleId === 'failure' || sourceHandleId === 'fail' || sourceHandleId === 'on_error') {
    strokeColor = 'rgba(248, 113, 113, 0.78)';
  } else if (sourceHandleId === 'on_message') {
    strokeColor = 'rgba(56, 189, 248, 0.82)';
  }

  if (edgeData.pulseTone === 'fail') {
    strokeColor = '#ef4444';
  } else if (edgeData.pulseTone === 'pass') {
    strokeColor = '#22c55e';
  } else if (edgeData.pulseTone === 'trigger') {
    strokeColor = '#38bdf8';
  } else if (edgeData.pulseTone === 'active' || selected) {
    strokeColor = 'rgb(var(--color-primary))';
  } else if (hovered) {
    strokeColor = 'rgb(var(--color-zinc-300))';
  }

  const animClass =
    animateEnabled && isRecentlyPulsed
      ? 'workflow-edge-active'
      : animateEnabled && (isListening || edgeData.isWorkflowRunning)
      ? 'workflow-edge-listening'
      : 'workflow-edge-solid';

  const countSuffix =
    edgeData.pulseCount && edgeData.pulseCount > 1 ? `${edgeData.pulseCount}×` : '';
  const chipText = edgeData.edgeLabel || '';

  return (
    <g
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Subtle under-path halo on selection */}
      {selected && (
        <path
          d={edgePath}
          fill="none"
          stroke={strokeColor}
          strokeOpacity={0.28}
          strokeWidth={7}
          strokeLinecap="round"
        />
      )}

      <BaseEdge
        id={id}
        path={edgePath}
        className={animClass}
        interactionWidth={20}
        style={{
          stroke: strokeColor,
          strokeWidth: selected || isRecentlyPulsed || hovered ? 2.2 : 1.65,
          transition: 'stroke 140ms ease, stroke-width 140ms ease',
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
            dur={isRecentlyPulsed ? '0.6s' : '1.6s'}
            repeatCount={isListening ? 'indefinite' : '1'}
            path={edgePath}
          />
        </circle>
      )}

      {(chipText || countSuffix) && (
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
                {chipText && countSuffix ? ' · ' : ''}
                {countSuffix}
              </span>
            )}
          </div>
        </EdgeLabelRenderer>
      )}

      {/* Delete affordance floats just above the selected connection's midpoint */}
      {selected && edgeData.onDeleteEdge && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: 'absolute',
              transform: `translate(-50%, calc(-100% - ${chipText || countSuffix ? 14 : 8}px)) translate(${labelX}px,${labelY}px)`,
              pointerEvents: 'all',
            }}
            className="nodrag nopan"
          >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  edgeData.onDeleteEdge?.(id);
                }}
                className="flex items-center gap-1 h-5 px-1.5 rounded-[4px] bg-zinc-900 border border-zinc-700 text-[10px] font-medium text-zinc-300 shadow-lg hover:text-red-300 hover:border-red-700/70 transition-colors"
                title="Delete connection (Del)"
                aria-label="Delete connection"
              >
                <Trash2 size={10} />
                <span>Delete</span>
              </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  );
};

export const WorkflowAnimatedEdge = React.memo(WorkflowAnimatedEdgeInner);
WorkflowAnimatedEdge.displayName = 'WorkflowAnimatedEdge';
