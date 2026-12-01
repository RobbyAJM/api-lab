import React from 'react';
import { Handle, Position } from '@xyflow/react';
import type { WorkflowNodeType } from '@api-lab/api-types';
import {
  CheckCircle2,
  Clock,
  FileCode2,
  GitBranch,
  Paperclip,
  ShieldCheck,
  SlidersHorizontal,
  StickyNote,
  XCircle,
} from 'lucide-react';
import { formatFileSize, getNodePortLayout } from '../../../utils/workflowSchema';
import { useWorkflowCanvasActions } from '../WorkflowCanvasContext';
import type { WorkflowCanvasNodeData } from '../WorkflowNodeCard';
import { WorkflowNodeFrame } from '../WorkflowNodeFrame';

interface UtilityNodeCardProps {
  id: string;
  nodeType: Extract<
    WorkflowNodeType,
    'assert' | 'condition' | 'transform' | 'file_asset' | 'note'
  >;
  data: WorkflowCanvasNodeData;
  selected: boolean;
  width?: number;
  height?: number;
}

export const UtilityNodeCard: React.FC<UtilityNodeCardProps> = ({
  id,
  nodeType,
  data,
  selected,
  width,
  height,
}) => {
  const { onUpdateNodeData, onOpenNodeSettings } = useWorkflowCanvasActions();

  if (nodeType === 'note') {
    return (
      <WorkflowNodeFrame
        nodeId={id}
        nodeType="note"
        selected={selected}
        width={width}
        height={height}
        className="bg-zinc-900/90"
      >
        <div className="h-7 px-2.5 border-b border-zinc-800/70 flex items-center gap-1.5 flex-shrink-0">
          <StickyNote size={12} className="text-amber-400 flex-shrink-0" />
          <input
            type="text"
            value={data.label || 'Note'}
            onChange={(e) => onUpdateNodeData(id, { label: e.target.value })}
            aria-label="Note title"
            className="nodrag flex-1 min-w-0 bg-transparent text-[11px] font-semibold text-zinc-200 focus:outline-none"
          />
        </div>
        <textarea
          value={data.note_text || ''}
          onChange={(e) => onUpdateNodeData(id, { note_text: e.target.value })}
          placeholder="Write a workflow note..."
          className="nodrag nowheel flex-1 w-full min-h-[60px] p-2.5 bg-transparent text-xs text-zinc-300 placeholder-zinc-600 resize-none focus:outline-none leading-relaxed"
        />
      </WorkflowNodeFrame>
    );
  }

  const ports = getNodePortLayout(nodeType);
  const live = data.liveState;
  const ruleCount = (data.rules || []).filter((r) => r.enabled !== false).length;
  const extractorCount = (data.extractors || []).filter((e) => e.enabled !== false).length;

  const headerMeta = (() => {
    switch (nodeType) {
      case 'assert':
        return {
          icon: <ShieldCheck size={13} className="text-emerald-400 flex-shrink-0" />,
          badge: 'ASSERT',
        };
      case 'condition':
        return {
          icon: <GitBranch size={13} className="text-purple-400 flex-shrink-0" />,
          badge: 'IF',
        };
      case 'file_asset':
        return {
          icon: <Paperclip size={13} className="text-secondary flex-shrink-0" />,
          badge: 'FILE',
        };
      case 'transform':
      default:
        return {
          icon:
            data.transform_mode === 'delay' ? (
              <Clock size={13} className="text-zinc-300 flex-shrink-0" />
            ) : data.transform_mode === 'script' ? (
              <FileCode2 size={13} className="text-zinc-300 flex-shrink-0" />
            ) : (
              <SlidersHorizontal size={13} className="text-zinc-300 flex-shrink-0" />
            ),
          badge:
            data.transform_mode === 'delay'
              ? 'DELAY'
              : data.transform_mode === 'script'
              ? 'SCRIPT'
              : 'MAP',
        };
    }
  })();

  const maxPortRows = Math.max(ports.inputs.length, ports.outputs.length);

  return (
    <WorkflowNodeFrame
      nodeId={id}
      nodeType={nodeType}
      selected={selected}
      width={width}
      height={height}
      liveState={live}
    >
      {/* Header */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {headerMeta.icon}
          <span className="text-xs font-semibold text-zinc-100 truncate">
            {data.label || 'Step'}
          </span>
        </div>
        <span className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-[3px] bg-zinc-850 border border-zinc-750 text-zinc-300 flex-shrink-0">
          {headerMeta.badge}
        </span>
      </div>

      {/* Summary Inset */}
      <div className="px-3 pt-2 pb-1.5 flex-shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenNodeSettings(id, nodeType === 'assert' || nodeType === 'condition' ? 'assert' : 'config');
          }}
          className="nodrag w-full text-left px-2.5 py-1.5 rounded-[4px] bg-zinc-950/75 border border-zinc-800/90 hover:border-zinc-700 text-[11px] font-mono text-zinc-300 transition-colors truncate"
        >
          {nodeType === 'file_asset' ? (
            <span className="flex items-center justify-between gap-2">
              <span className="truncate">{data.file_name || 'Select stored file...'}</span>
              {data.file_size_bytes !== undefined && (
                <span className="text-zinc-500 tabular-nums flex-shrink-0">
                  {formatFileSize(data.file_size_bytes)}
                </span>
              )}
            </span>
          ) : nodeType === 'assert' || nodeType === 'condition' ? (
            `${ruleCount} rule${ruleCount === 1 ? '' : 's'} · ${
              data.condition_mode === 'any' ? 'match ANY' : 'match ALL'
            }`
          ) : data.transform_mode === 'delay' ? (
            `Wait ${data.delay_ms ?? 0} ms`
          ) : data.transform_mode === 'script' ? (
            'JavaScript transform'
          ) : (
            `${extractorCount} variable mapping(s)`
          )}
        </button>
      </div>

      {/* Row-Aligned Ports */}
      <div className="py-1.5 flex-1 flex flex-col justify-center gap-1 min-h-[40px]">
        {Array.from({ length: maxPortRows }).map((_, idx) => {
          const inPort = ports.inputs[idx];
          const outPort = ports.outputs[idx];
          return (
            <div
              key={idx}
              className="relative h-6 px-3 flex items-center justify-between text-[11px]"
            >
              {inPort ? (
                <div className="flex items-center gap-1.5">
                  <Handle
                    id={inPort.id}
                    type="target"
                    position={Position.Left}
                    className="workflow-port-handle"
                    style={{ top: '50%' }}
                    title={`Input: ${inPort.label}`}
                  />
                  <span className="text-zinc-300 font-medium">{inPort.label}</span>
                </div>
              ) : (
                <span />
              )}

              {outPort ? (
                <div className="flex items-center gap-1.5">
                  <span className="text-zinc-300 font-medium">{outPort.label}</span>
                  <Handle
                    id={outPort.id}
                    type="source"
                    position={Position.Right}
                    className={`workflow-port-handle ${
                      outPort.tone === 'success'
                        ? 'workflow-port-handle-success'
                        : outPort.tone === 'danger'
                        ? 'workflow-port-handle-danger'
                        : outPort.tone === 'asset'
                        ? 'workflow-port-handle-asset'
                        : ''
                    }`}
                    style={{ top: '50%' }}
                    title={`Output: ${outPort.label}`}
                  />
                </div>
              ) : (
                <span />
              )}
            </div>
          );
        })}
      </div>

      {/* Live Status Strip */}
      {live && live.status !== 'idle' && (
        <div className="px-3 py-1.5 border-t border-zinc-800/80 flex items-center justify-between text-[10px] font-mono flex-shrink-0">
          <span className="inline-flex items-center gap-1 truncate">
            {live.status === 'passed' && <CheckCircle2 size={11} className="text-emerald-400" />}
            {live.status === 'failed' && <XCircle size={11} className="text-red-400" />}
            <span
              className={
                live.status === 'failed'
                  ? 'text-red-400'
                  : live.status === 'passed'
                  ? 'text-emerald-400'
                  : 'text-zinc-300'
              }
            >
              {live.detail || live.status}
            </span>
          </span>
        </div>
      )}
    </WorkflowNodeFrame>
  );
};
