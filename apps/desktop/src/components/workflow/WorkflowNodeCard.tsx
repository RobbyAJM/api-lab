import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { WorkflowNodeData, WorkflowNodeType } from '@api-lab/api-types';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileCode2,
  GitBranch,
  Globe,
  Paperclip,
  Play,
  Radio,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import type { WorkflowNodeLiveState } from '../../store/useWorkflowRunStore';
import { formatFileSize, getNodePortLayout, type WorkflowPortSpec } from '../../utils/workflowSchema';
import { getHttpMethodColor } from '../../utils/httpMethodUtils';

export interface WorkflowCanvasNodeData extends WorkflowNodeData {
  nodeType: WorkflowNodeType;
  liveState?: WorkflowNodeLiveState;
  isMissingEndpoint?: boolean;
  [key: string]: unknown;
}

function getHeaderBadge(type: WorkflowNodeType, data: WorkflowCanvasNodeData): {
  label: string;
  badgeClass: string;
  headerTint: string;
  icon: React.ReactNode;
} {
  switch (type) {
    case 'start':
      return {
        label: 'START',
        badgeClass: 'text-amber-300 bg-amber-950/60 border-amber-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <Play size={12} className="text-primary flex-shrink-0" />,
      };
    case 'http_request': {
      const method = (data.endpoint_method || 'HTTP').toUpperCase();
      return {
        label: method,
        badgeClass: `${getHttpMethodColor(method)} bg-zinc-950/80 border-zinc-750`,
        headerTint: 'bg-zinc-850/90',
        icon: <Globe size={12} className="text-emerald-400 flex-shrink-0" />,
      };
    }
    case 'grpc_unary':
      return {
        label: 'gRPC',
        badgeClass: 'text-amber-300 bg-amber-950/60 border-amber-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <Radio size={12} className="text-amber-400 flex-shrink-0" />,
      };
    case 'grpc_stream':
      return {
        label: 'STREAM',
        badgeClass: 'text-sky-300 bg-sky-950/60 border-sky-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <Activity size={12} className="text-sky-400 flex-shrink-0" />,
      };
    case 'fix_session':
      return {
        label: 'FIX',
        badgeClass: 'text-blue-300 bg-blue-950/60 border-blue-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <Activity size={12} className="text-blue-400 flex-shrink-0" />,
      };
    case 'fix_send':
      return {
        label: 'FIX TX',
        badgeClass: 'text-blue-300 bg-blue-950/60 border-blue-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <Send size={12} className="text-blue-400 flex-shrink-0" />,
      };
    case 'assert':
      return {
        label: 'ASSERT',
        badgeClass: 'text-emerald-300 bg-emerald-950/60 border-emerald-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <ShieldCheck size={12} className="text-emerald-400 flex-shrink-0" />,
      };
    case 'condition':
      return {
        label: 'IF',
        badgeClass: 'text-purple-300 bg-purple-950/60 border-purple-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <GitBranch size={12} className="text-purple-400 flex-shrink-0" />,
      };
    case 'transform':
      return {
        label: data.transform_mode === 'delay' ? 'DELAY' : data.transform_mode === 'script' ? 'SCRIPT' : 'MAP',
        badgeClass: 'text-zinc-300 bg-zinc-900 border-zinc-700',
        headerTint: 'bg-zinc-850/90',
        icon:
          data.transform_mode === 'delay' ? (
            <Clock size={12} className="text-zinc-400 flex-shrink-0" />
          ) : data.transform_mode === 'script' ? (
            <FileCode2 size={12} className="text-zinc-400 flex-shrink-0" />
          ) : (
            <SlidersHorizontal size={12} className="text-zinc-400 flex-shrink-0" />
          ),
      };
    case 'file_asset':
      return {
        label: 'FILE',
        badgeClass: 'text-orange-300 bg-orange-950/60 border-orange-800/60',
        headerTint: 'bg-zinc-850/90',
        icon: <Paperclip size={12} className="text-secondary flex-shrink-0" />,
      };
  }
}

function getHandleColor(tone?: WorkflowPortSpec['tone']): string {
  switch (tone) {
    case 'success':
      return '#22c55e';
    case 'danger':
      return '#ef4444';
    case 'info':
      return '#38bdf8';
    case 'asset':
      return 'rgb(var(--color-secondary))';
    default:
      return 'rgb(var(--color-zinc-400))';
  }
}

function handleTopPercent(index: number, total: number): string {
  if (total <= 1) return '50%';
  const step = 100 / (total + 1);
  return `${Math.round(step * (index + 1))}%`;
}

const WorkflowNodeCardInner: React.FC<NodeProps> = ({ data, selected }) => {
  const nodeData = data as WorkflowCanvasNodeData;
  const nodeType = nodeData.nodeType || 'http_request';
  const ports = getNodePortLayout(nodeType);
  const meta = getHeaderBadge(nodeType, nodeData);
  const live = nodeData.liveState;

  const statusBorderClass = selected
    ? 'border-primary ring-1 ring-primary/35'
    : live?.status === 'running'
    ? 'border-primary'
    : live?.status === 'listening'
    ? 'border-sky-400/80'
    : live?.status === 'passed'
    ? 'border-emerald-500/70'
    : live?.status === 'failed'
    ? 'border-red-500/80'
    : nodeData.isMissingEndpoint
    ? 'border-amber-500/80'
    : 'border-zinc-750 hover:border-zinc-600';

  const ruleCount = (nodeData.rules || []).filter((r) => r.enabled !== false).length;
  const extractorCount = (nodeData.extractors || []).filter((e) => e.enabled !== false).length;
  const fileBindingCount =
    (nodeData.multipart_bindings || []).filter((b) => b.enabled !== false && b.workflow_file_id)
      .length + (nodeData.binary_file_id ? 1 : 0);

  const passedAssertions = live?.assertions?.filter((a) => a.passed).length ?? 0;
  const totalAssertions = live?.assertions?.length ?? 0;

  return (
    <div
      className={`w-[248px] bg-zinc-900 border rounded-[5px] text-zinc-200 transition-colors select-none ${statusBorderClass}`}
    >
      {/* Input Handles */}
      {ports.inputs.map((port, idx) => (
        <Handle
          key={`in-${port.id}`}
          id={port.id}
          type="target"
          position={Position.Left}
          style={{
            top: handleTopPercent(idx, ports.inputs.length),
            borderColor: getHandleColor(port.tone),
          }}
          title={`Input: ${port.label}`}
        />
      ))}

      {/* Output Handles */}
      {ports.outputs.map((port, idx) => (
        <Handle
          key={`out-${port.id}`}
          id={port.id}
          type="source"
          position={Position.Right}
          style={{
            top: handleTopPercent(idx, ports.outputs.length),
            borderColor: getHandleColor(port.tone),
          }}
          title={`Output: ${port.label}`}
        />
      ))}

      {/* Compact Protocol Header */}
      <div
        className={`h-7 px-2.5 border-b border-zinc-800 rounded-t-[4px] flex items-center justify-between gap-2 ${meta.headerTint}`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {meta.icon}
          <span className="text-[11px] font-semibold text-zinc-100 truncate">
            {nodeData.label || 'Untitled Step'}
          </span>
        </div>
        <span
          className={`text-[9px] font-mono font-bold px-1.5 py-0.2 rounded-[3px] border flex-shrink-0 ${meta.badgeClass}`}
        >
          {meta.label}
        </span>
      </div>

      {/* Node Body */}
      <div className="px-2.5 py-2 space-y-1.5 text-[11px]">
        {/* Target / Description Line */}
        {nodeData.isMissingEndpoint ? (
          <div className="flex items-center gap-1.5 text-amber-400 text-[10px]">
            <AlertTriangle size={11} className="flex-shrink-0" />
            <span className="truncate">Endpoint missing in workspace — rebind</span>
          </div>
        ) : nodeType === 'file_asset' ? (
          <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-zinc-300">
            <span className="truncate" title={nodeData.file_name || 'No file selected'}>
              {nodeData.file_name || 'Select stored file...'}
            </span>
            {nodeData.file_size_bytes !== undefined && (
              <span className="text-zinc-500 tabular-nums flex-shrink-0">
                {formatFileSize(nodeData.file_size_bytes)}
              </span>
            )}
          </div>
        ) : nodeType === 'start' ? (
          <div className="text-[10px] text-zinc-400 font-mono truncate">
            {(nodeData.variables || []).length > 0
              ? `${(nodeData.variables || []).length} workflow var(s)`
              : 'Manual / Automation Test Entry'}
          </div>
        ) : nodeType === 'assert' || nodeType === 'condition' ? (
          <div className="text-[10px] text-zinc-400 font-mono truncate">
            {ruleCount} rule{ruleCount === 1 ? '' : 's'} ·{' '}
            {nodeData.condition_mode === 'any' ? 'match ANY' : 'match ALL'}
          </div>
        ) : nodeType === 'transform' ? (
          <div className="text-[10px] text-zinc-400 font-mono truncate">
            {nodeData.transform_mode === 'delay'
              ? `Wait ${nodeData.delay_ms || 0} ms`
              : nodeData.transform_mode === 'script'
              ? 'JavaScript transform'
              : `${extractorCount} variable mapping(s)`}
          </div>
        ) : nodeType === 'fix_send' ? (
          <div className="text-[10px] text-zinc-400 font-mono truncate" title={nodeData.fix_message_template}>
            {nodeData.fix_message_template || '35=D|...'}
          </div>
        ) : (
          <div
            className="text-[10px] text-zinc-400 font-mono truncate"
            title={nodeData.endpoint_target || nodeData.endpoint_name}
          >
            {nodeData.endpoint_target || nodeData.endpoint_name || 'Unbound endpoint'}
          </div>
        )}

        {/* Metadata Chips (Extractors, Assertions, Files, Ports) */}
        {(ruleCount > 0 || extractorCount > 0 || fileBindingCount > 0 || ports.outputs.length > 1) && (
          <div className="flex items-center justify-between gap-1 text-[9px] font-mono text-zinc-500">
            <div className="flex items-center gap-1.5 flex-wrap">
              {extractorCount > 0 && <span>{extractorCount} ext</span>}
              {ruleCount > 0 && <span>{ruleCount} assert</span>}
              {fileBindingCount > 0 && (
                <span className="text-secondary flex items-center gap-0.5">
                  <Paperclip size={9} />
                  {fileBindingCount}
                </span>
              )}
            </div>
            {ports.outputs.length > 1 && (
              <span className="text-zinc-500">
                {ports.outputs.map((p) => p.label).join(' / ')}
              </span>
            )}
          </div>
        )}

        {/* Live Telemetry / Execution Status Strip */}
        {live && live.status !== 'idle' && (
          <div className="pt-1.5 border-t border-zinc-800/90 space-y-1">
            <div className="flex items-center justify-between gap-1.5 text-[10px]">
              <div className="flex items-center gap-1 min-w-0">
                {live.status === 'listening' && (
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse flex-shrink-0" />
                )}
                {live.status === 'running' && (
                  <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse flex-shrink-0" />
                )}
                {live.status === 'passed' && (
                  <CheckCircle2 size={11} className="text-emerald-400 flex-shrink-0" />
                )}
                {live.status === 'failed' && (
                  <XCircle size={11} className="text-red-400 flex-shrink-0" />
                )}
                <span
                  className={`font-mono truncate tabular-nums ${
                    live.status === 'failed'
                      ? 'text-red-400'
                      : live.status === 'passed'
                      ? 'text-emerald-400'
                      : live.status === 'listening'
                      ? 'text-sky-300'
                      : 'text-zinc-300'
                  }`}
                  title={live.detail}
                >
                  {live.detail || live.status.toUpperCase()}
                </span>
              </div>

              {totalAssertions > 0 && (
                <span
                  className={`font-mono text-[9px] tabular-nums flex-shrink-0 ${
                    passedAssertions === totalAssertions ? 'text-emerald-400' : 'text-red-400'
                  }`}
                >
                  {passedAssertions}/{totalAssertions}
                </span>
              )}
            </div>

            {live.lastPreview && (
              <div
                className="px-1.5 py-1 rounded-[3px] bg-zinc-950 border border-zinc-800 font-mono text-[10px] text-zinc-300 truncate tabular-nums"
                title={live.lastPreview}
              >
                {live.lastPreview}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export const WorkflowNodeCard = React.memo(WorkflowNodeCardInner);
WorkflowNodeCard.displayName = 'WorkflowNodeCard';
