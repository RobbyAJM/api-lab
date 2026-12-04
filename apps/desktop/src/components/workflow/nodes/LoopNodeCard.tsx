import React from 'react';
import { Handle, Position } from '@xyflow/react';
import { Repeat } from 'lucide-react';
import {
  formatLoopProgress,
  getLoopProgressRatio,
  normalizeLoopCount,
} from '../../../utils/workflowLoop';
import { getNodePortLayout } from '../../../utils/workflowSchema';
import { useLoopDropHint, useWorkflowCanvasActions } from '../WorkflowCanvasContext';
import type { WorkflowCanvasNodeData } from '../WorkflowNodeCard';
import { WorkflowNodeFrame } from '../WorkflowNodeFrame';

interface LoopNodeCardProps {
  id: string;
  data: WorkflowCanvasNodeData;
  selected: boolean;
  width?: number;
  height?: number;
}

const PORTS = getNodePortLayout('loop');

const DROP_HINT_LABEL = {
  enter: 'Release to add',
  keep: 'Alt+drag to move out',
  leave: 'Release to move out',
} as const;

const DROP_HINT_OUTLINE = {
  enter: 'border-primary bg-primary/[0.06]',
  keep: 'border-primary/45',
  leave: 'border-amber-500/80 bg-amber-500/[0.04]',
} as const;

const DROP_HINT_TEXT = {
  enter: 'text-primary',
  keep: 'text-zinc-400',
  leave: 'text-amber-400',
} as const;

/**
 * Loop / For container. Child nodes are rendered by React Flow on top of this card
 * (via `parentId`); the card supplies the header, ports and live iteration progress.
 */
export const LoopNodeCard: React.FC<LoopNodeCardProps> = ({ id, data, selected, width, height }) => {
  const { onOpenNodeSettings } = useWorkflowCanvasActions();
  const live = data.liveState;
  const count = normalizeLoopCount(data.loop_count);
  const progress = live?.loopProgress;
  const ratio = getLoopProgressRatio(progress);
  const isRunning = live?.status === 'running';
  const isFailed = live?.status === 'failed';
  const isStopped = live?.status === 'stopped';
  const dropHint = useLoopDropHint(id);

  return (
    <WorkflowNodeFrame
      nodeId={id}
      nodeType="loop"
      selected={selected}
      width={width}
      height={height}
      liveState={live}
      surfaceClassName="bg-zinc-950/50"
    >
      <div className="h-9 px-3 border-b border-zinc-800/80 bg-zinc-900 rounded-t-[6px] flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Repeat size={13} className="text-sky-400 flex-shrink-0" />
          <span className="text-xs font-semibold text-zinc-100 truncate">{data.label || 'Loop'}</span>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {dropHint && (
            <span
              className={`text-[10px] font-sans font-medium ${DROP_HINT_TEXT[dropHint]}`}
              aria-live="polite"
            >
              {DROP_HINT_LABEL[dropHint]}
            </span>
          )}
          {progress && (
            <span
              className={`text-[10px] font-mono tabular-nums ${
                isFailed ? 'text-red-400' : isStopped ? 'text-amber-400' : 'text-zinc-300'
              }`}
              aria-live="polite"
            >
              {formatLoopProgress(progress)}
              {progress.failed > 0 ? ` · ${progress.failed} failed` : ''}
            </span>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenNodeSettings(id, 'config');
            }}
            className="nodrag text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-[3px] bg-zinc-850 border border-zinc-750 text-zinc-300 hover:border-zinc-600 transition-colors"
            title="Set number of iterations"
          >
            ×{count}
          </button>
        </div>
      </div>

      {/* Real iteration progress (driven by loop_progress runtime events) */}
      <div className="h-px bg-zinc-800 flex-shrink-0 relative overflow-hidden">
        {progress && (
          <div
            className={`absolute inset-y-0 left-0 ${
              isFailed ? 'bg-red-500' : isStopped ? 'bg-amber-500' : isRunning ? 'bg-primary' : 'bg-emerald-500'
            }`}
            style={{ width: `${Math.round(ratio * 100)}%`, height: 2, transition: 'width 160ms ease-out' }}
          />
        )}
      </div>

      {/* Ports pinned to the header band; the body is the drop area for child nodes */}
      <Handle
        id={PORTS.inputs[0].id}
        type="target"
        position={Position.Left}
        className="workflow-port-handle"
        style={{ top: 18 }}
        title="Input: Run loop"
      />
      <Handle
        id={PORTS.outputs[0].id}
        type="source"
        position={Position.Right}
        className="workflow-port-handle workflow-port-handle-success"
        style={{ top: 12 }}
        title="Output: Done (array of iteration results)"
      />
      <Handle
        id={PORTS.outputs[1].id}
        type="source"
        position={Position.Right}
        className="workflow-port-handle workflow-port-handle-danger"
        style={{ top: 28 }}
        title="Output: Fail"
      />

      <div className="flex-1 min-h-0 px-3 py-2 text-[10px] font-sans text-zinc-500 pointer-events-none">
        Drag nodes here · they run once per iteration with {'{{loop.index}}'} · Alt+drag to move a
        node out
      </div>

      {/* Drop feedback while a node is dragged: join / stays glued / leaves this loop */}
      {dropHint && (
        <div
          aria-hidden="true"
          className={`absolute inset-0 rounded-[6px] border border-dashed pointer-events-none transition-colors duration-100 ${DROP_HINT_OUTLINE[dropHint]}`}
        />
      )}
    </WorkflowNodeFrame>
  );
};
