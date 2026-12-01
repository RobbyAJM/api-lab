import React from 'react';
import { Handle, Position } from '@xyflow/react';
import type { WorkflowNode, WorkflowNodeType } from '@api-lab/api-types';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Globe,
  Paperclip,
  Plus,
  Radio,
  Send,
  Sliders,
  XCircle,
} from 'lucide-react';
import { getHttpMethodColor } from '../../../utils/httpMethodUtils';
import { countNodeOverrides } from '../../../utils/workflowRequestBuilders';
import { getNodePortLayout } from '../../../utils/workflowSchema';
import { useWorkflowCanvasActions } from '../WorkflowCanvasContext';
import type { WorkflowCanvasNodeData } from '../WorkflowNodeCard';
import { WorkflowNodeFrame } from '../WorkflowNodeFrame';

interface RequestNodeCardProps {
  id: string;
  nodeType: Extract<
    WorkflowNodeType,
    'http_request' | 'grpc_unary' | 'grpc_stream' | 'fix_session' | 'fix_send'
  >;
  data: WorkflowCanvasNodeData;
  selected: boolean;
  width?: number;
  height?: number;
}

export const RequestNodeCard: React.FC<RequestNodeCardProps> = ({
  id,
  nodeType,
  data,
  selected,
  width,
  height,
}) => {
  const {
    activeEnvironmentName,
    workspaceEndpoints,
    onOpenNodeSettings,
    onOpenEndpointTab,
  } = useWorkflowCanvasActions();

  const ports = getNodePortLayout(nodeType);
  const live = data.liveState;

  const boundEndpoint = data.endpoint_id
    ? workspaceEndpoints.find((ep) => ep.id === data.endpoint_id)
    : undefined;

  const collectionName =
    boundEndpoint?.collection_name ||
    data.endpoint_collection_name ||
    (nodeType === 'http_request'
      ? 'HTTP Request'
      : nodeType === 'fix_session' || nodeType === 'fix_send'
      ? 'FIX Protocol'
      : 'gRPC Service');

  const displayMethod =
    nodeType === 'http_request'
      ? (data.override_method || data.endpoint_method || boundEndpoint?.config?.method || 'GET').toUpperCase()
      : nodeType === 'fix_session'
      ? 'FIX'
      : nodeType === 'fix_send'
      ? 'FIX TX'
      : nodeType === 'grpc_stream'
      ? 'STREAM'
      : 'gRPC';

  const endpointDisplayName =
    boundEndpoint?.name || data.endpoint_name || data.label || 'Select request...';

  const methodColorClass =
    nodeType === 'http_request'
      ? getHttpMethodColor(displayMethod)
      : nodeType === 'fix_session' || nodeType === 'fix_send'
      ? 'text-blue-400'
      : nodeType === 'grpc_stream'
      ? 'text-sky-400'
      : 'text-amber-400';

  const overrideCount = countNodeOverrides({
    id,
    type: nodeType,
    position: { x: 0, y: 0 },
    data,
  } as WorkflowNode);

  const extractorCount = (data.extractors || []).filter((e) => e.enabled !== false).length;
  const hasScriptOverride =
    (data.pre_script_mode && data.pre_script_mode !== 'inherit') ||
    (data.post_script_mode && data.post_script_mode !== 'inherit');

  const headerIcon =
    nodeType === 'http_request' ? (
      <span className="px-1 py-0.5 rounded-[3px] bg-zinc-850 border border-zinc-750 text-[8px] font-mono font-bold text-zinc-300 leading-none">
        HTTP
      </span>
    ) : nodeType === 'grpc_stream' || nodeType === 'fix_session' ? (
      <Activity size={13} className={nodeType === 'fix_session' ? 'text-blue-400' : 'text-sky-400'} />
    ) : nodeType === 'fix_send' ? (
      <Send size={13} className="text-blue-400" />
    ) : (
      <Radio size={13} className="text-amber-400" />
    );

  const maxPortRows = Math.max(ports.inputs.length, ports.outputs.length);

  return (
    <WorkflowNodeFrame
      nodeId={id}
      nodeType={nodeType}
      selected={selected}
      width={width}
      height={height}
      liveState={live}
      isMissingEndpoint={data.isMissingEndpoint}
    >
      {/* Header Row */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="flex-shrink-0 flex items-center">{headerIcon}</span>
          <span className="text-xs font-semibold text-zinc-100 truncate">
            {data.label || endpointDisplayName}
          </span>
        </div>

        {live && live.status !== 'idle' && (
          <span
            className={`inline-flex items-center gap-1 text-[10px] font-mono tabular-nums flex-shrink-0 ${
              live.status === 'passed'
                ? 'text-emerald-400'
                : live.status === 'failed'
                ? 'text-red-400'
                : live.status === 'listening'
                ? 'text-sky-400'
                : 'text-primary'
            }`}
            title={live.detail}
          >
            {live.status === 'passed' && <CheckCircle2 size={11} />}
            {live.status === 'failed' && <XCircle size={11} />}
            {(live.status === 'running' || live.status === 'listening') && (
              <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
            )}
            <span className="max-w-[92px] truncate">
              {live.output?.status_code !== undefined
                ? `${live.output.status_code}`
                : live.detail || live.status}
            </span>
          </span>
        )}
      </div>

      {/* Linked Request Summary Inset */}
      <div className="px-3 pt-2.5 pb-1.5 flex-shrink-0">
        {data.isMissingEndpoint ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenNodeSettings(id, 'config');
            }}
            className="nodrag w-full text-left px-2.5 py-2 rounded-[4px] bg-amber-950/30 border border-amber-800/60 flex items-center gap-2 text-[11px] text-amber-300 hover:bg-amber-950/50 transition-colors"
          >
            <AlertTriangle size={12} className="flex-shrink-0" />
            <span className="truncate">Endpoint missing — click to rebind</span>
          </button>
        ) : (
          <div
            onClick={(e) => {
              e.stopPropagation();
              onOpenNodeSettings(id, 'config');
            }}
            className="nodrag group/ep px-2.5 py-1.5 rounded-[4px] bg-zinc-950/75 border border-zinc-800/90 hover:border-zinc-700 cursor-pointer transition-colors"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-zinc-500 truncate">{collectionName}</span>
              {boundEndpoint && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenEndpointTab(boundEndpoint.id);
                  }}
                  className="opacity-0 group-hover/ep:opacity-100 text-zinc-500 hover:text-primary transition-opacity"
                  title="Open source endpoint in tab"
                >
                  <ExternalLink size={10} />
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 mt-0.5 min-w-0">
              <span className={`text-[10px] font-mono font-bold flex-shrink-0 ${methodColorClass}`}>
                {displayMethod}
              </span>
              <span className="text-[11px] font-medium text-zinc-200 truncate">
                {nodeType === 'fix_send'
                  ? data.fix_message_template || '35=D|...'
                  : endpointDisplayName}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Row-Aligned Named Port Section */}
      <div className="py-1.5 flex-1 flex flex-col justify-center gap-1 min-h-[52px]">
        {Array.from({ length: maxPortRows }).map((_, idx) => {
          const inPort = ports.inputs[idx];
          const outPort = ports.outputs[idx];
          const isPassOutput =
            outPort?.id === 'success' || outPort?.id === 'on_logon';
          const isFailOutput =
            outPort?.id === 'failure' || outPort?.id === 'on_error';

          return (
            <div
              key={idx}
              className="relative h-6 px-3 flex items-center justify-between text-[11px]"
            >
              {/* Left Input Port */}
              {inPort ? (
                <div className="flex items-center gap-1.5 min-w-0">
                  <Handle
                    id={inPort.id}
                    type="target"
                    position={Position.Left}
                    className={`workflow-port-handle ${
                      inPort.tone === 'asset' ? 'workflow-port-handle-asset' : ''
                    }`}
                    style={{ top: '50%' }}
                    title={`Input: ${inPort.label}`}
                  />
                  {inPort.id === 'file' ? (
                    <Paperclip size={11} className="text-secondary flex-shrink-0" />
                  ) : (
                    <Globe size={11} className="text-zinc-500 flex-shrink-0" />
                  )}
                  <span className="text-zinc-300 font-medium truncate">{inPort.label}</span>
                </div>
              ) : (
                <span />
              )}

              {/* Right Output Port */}
              {outPort ? (
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-zinc-300 font-medium truncate">{outPort.label}</span>
                  <span className="text-[10px] font-mono text-zinc-500">()</span>
                  <span
                    className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                      isPassOutput && live?.status === 'passed'
                        ? 'bg-emerald-400'
                        : isFailOutput && live?.status === 'failed'
                        ? 'bg-red-400'
                        : isPassOutput
                        ? 'bg-secondary/85'
                        : 'bg-zinc-600'
                    }`}
                  />
                  <Handle
                    id={outPort.id}
                    type="source"
                    position={Position.Right}
                    className={`workflow-port-handle ${
                      isPassOutput
                        ? 'workflow-port-handle-success'
                        : isFailOutput
                        ? 'workflow-port-handle-danger'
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

      {/* Variables & Environment Metadata Row */}
      <div className="px-3 h-7 border-t border-zinc-800/80 flex items-center justify-between gap-2 text-[10px] flex-shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenNodeSettings(id, 'assert');
          }}
          className="nodrag text-zinc-400 hover:text-zinc-100 font-medium tabular-nums transition-colors truncate"
          title="Configure variable extractors and assertions"
        >
          Variables ({extractorCount})
        </button>

        <div className="flex items-center gap-1.5 min-w-0 text-zinc-400">
          {hasScriptOverride && (
            <span
              className="px-1 py-0.2 rounded-[3px] bg-primary/15 text-primary font-mono text-[9px] flex-shrink-0"
              title="Pre or Post script override active"
            >
              JS
            </span>
          )}
          <span className="truncate max-w-[120px]" title={activeEnvironmentName || 'No environment selected'}>
            {activeEnvironmentName ? activeEnvironmentName : 'Global (None)'}
          </span>
        </div>
      </div>

      {/* Additional Settings / Overrides Footer */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpenNodeSettings(id, 'inputs');
        }}
        className={`nodrag w-full h-8 px-3 border-t border-zinc-800/80 rounded-b-[5px] flex items-center justify-between text-[11px] transition-colors flex-shrink-0 ${
          overrideCount > 0
            ? 'text-primary bg-primary/5 hover:bg-primary/10'
            : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-850/60'
        }`}
        title="Override request body, headers, params, auth, or pre/post scripts"
      >
        <span className="inline-flex items-center gap-1.5">
          {overrideCount > 0 ? <Sliders size={11} /> : <Plus size={12} />}
          <span>Additional settings ({overrideCount})</span>
        </span>
      </button>
    </WorkflowNodeFrame>
  );
};
