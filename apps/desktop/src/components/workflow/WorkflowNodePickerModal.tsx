import React, { useState, useEffect, useRef } from 'react';
import type { WorkflowNodeType, WorkspaceEndpointSummary } from '@api-lab/api-types';
import {
  Activity,
  GitBranch,
  Layers,
  Paperclip,
  Play,
  Radio,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { getHttpMethodBadgeClass } from '../../utils/httpMethodUtils';
import { formatEndpointSummaryTarget } from '../../utils/workflowSchema';

interface WorkflowNodePickerModalProps {
  isOpen: boolean;
  workspaceEndpoints: WorkspaceEndpointSummary[];
  onClose: () => void;
  onPickEndpoint: (endpoint: WorkspaceEndpointSummary) => void;
  onPickUtility: (
    type: Extract<
      WorkflowNodeType,
      'start' | 'assert' | 'condition' | 'transform' | 'fix_send' | 'file_asset'
    >
  ) => void;
}

const UTILITY_NODES: Array<{
  type: Extract<
    WorkflowNodeType,
    'start' | 'assert' | 'condition' | 'transform' | 'fix_send' | 'file_asset'
  >;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    type: 'start',
    label: 'Start',
    desc: 'Entry point & variables',
    icon: <Play size={12} className="text-primary" />,
  },
  {
    type: 'assert',
    label: 'Assert',
    desc: 'Pass / Fail test gate',
    icon: <ShieldCheck size={12} className="text-emerald-400" />,
  },
  {
    type: 'condition',
    label: 'Condition',
    desc: 'True / False router',
    icon: <GitBranch size={12} className="text-purple-400" />,
  },
  {
    type: 'transform',
    label: 'Transform / Delay',
    desc: 'Map vars, script, wait',
    icon: <SlidersHorizontal size={12} className="text-zinc-300" />,
  },
  {
    type: 'fix_send',
    label: 'FIX Send',
    desc: 'Send on active FIX node',
    icon: <Send size={12} className="text-blue-400" />,
  },
  {
    type: 'file_asset',
    label: 'File Asset',
    desc: 'Stored blob (<= 512 KB)',
    icon: <Paperclip size={12} className="text-secondary" />,
  },
];

export const WorkflowNodePickerModal: React.FC<WorkflowNodePickerModalProps> = ({
  isOpen,
  workspaceEndpoints,
  onClose,
  onPickEndpoint,
  onPickUtility,
}) => {
  const [query, setQuery] = useState('');
  const [protocolFilter, setProtocolFilter] = useState<'all' | 'http' | 'grpc' | 'fix'>('all');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setProtocolFilter('all');
      setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const q = query.trim().toLowerCase();
  const filteredEndpoints = workspaceEndpoints.filter((ep) => {
    if (protocolFilter !== 'all' && ep.protocol !== protocolFilter) return false;
    if (!q) return true;
    const target = formatEndpointSummaryTarget(ep).toLowerCase();
    return (
      ep.name.toLowerCase().includes(q) ||
      ep.collection_name.toLowerCase().includes(q) ||
      target.includes(q) ||
      ep.protocol.toLowerCase().includes(q)
    );
  });

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-start justify-center pt-20 p-4 overlay-backdrop-enter"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overflow-hidden flex flex-col overlay-palette-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header & Search */}
        <div className="flex items-center px-3.5 py-2.5 border-b border-zinc-800 gap-2.5 bg-zinc-900/60">
          <Search size={15} className="text-zinc-400 flex-shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Add request from this workspace (HTTP, gRPC Unary/Stream, FIX)..."
            className="flex-1 bg-transparent text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300 p-0.5"
            title="Close"
          >
            <X size={14} />
          </button>
        </div>

        {/* Utility / Control Nodes Bar */}
        <div className="px-3 py-2 border-b border-zinc-800/80 bg-zinc-900/30">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1.5">
            Logic, Assertion &amp; Asset Nodes
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {UTILITY_NODES.map((util) => (
              <button
                key={util.type}
                type="button"
                onClick={() => {
                  onPickUtility(util.type);
                  onClose();
                }}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded border border-zinc-800 bg-zinc-900/70 hover:bg-zinc-800 hover:border-zinc-700 text-left transition"
              >
                {util.icon}
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-zinc-200 truncate">{util.label}</div>
                  <div className="text-[10px] text-zinc-500 truncate">{util.desc}</div>
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* Protocol Filter Strip */}
        <div className="px-3 py-1.5 border-b border-zinc-800/80 flex items-center justify-between text-[11px] bg-zinc-950">
          <div className="flex items-center gap-1">
            {(['all', 'http', 'grpc', 'fix'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setProtocolFilter(tab)}
                className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase transition ${
                  protocolFilter === tab
                    ? 'bg-zinc-800 text-zinc-100 border border-zinc-700'
                    : 'text-zinc-500 hover:text-zinc-300 border border-transparent'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
          <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
            {filteredEndpoints.length} workspace endpoint{filteredEndpoints.length === 1 ? '' : 's'}
          </span>
        </div>

        {/* Workspace Endpoints List */}
        <div className="max-h-72 overflow-y-auto p-1.5 space-y-0.5">
          {filteredEndpoints.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500 flex flex-col items-center gap-1.5">
              <Layers size={20} className="text-zinc-700" />
              <span>No matching endpoints in this workspace</span>
            </div>
          ) : (
            filteredEndpoints.map((ep) => {
              const isHttp = ep.protocol === 'http';
              const isFix = ep.protocol === 'fix';
              const streamType = ep.config?.stream_type || 'unary';
              const isStream = ep.protocol === 'grpc' && streamType !== 'unary';

              return (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => {
                    onPickEndpoint(ep);
                    onClose();
                  }}
                  className="w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded text-xs hover:bg-zinc-900 border border-transparent hover:border-zinc-800 text-left transition"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {isFix ? (
                      <span className="text-[10px] font-bold font-mono px-1.5 py-0.5 rounded border bg-blue-950/40 text-blue-300 border-blue-900/50">
                        FIX
                      </span>
                    ) : isHttp ? (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded border ${getHttpMethodBadgeClass(
                          (ep.config?.method || 'GET').toUpperCase(),
                          false
                        )}`}
                      >
                        {(ep.config?.method || 'GET').toUpperCase()}
                      </span>
                    ) : (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded border flex items-center gap-1 ${
                          isStream
                            ? 'bg-sky-950/40 text-sky-300 border-sky-900/60'
                            : 'bg-amber-950/40 text-amber-300 border-amber-900/60'
                        }`}
                      >
                        {isStream ? <Activity size={10} /> : <Radio size={10} />}
                        {isStream ? 'STREAM' : 'gRPC'}
                      </span>
                    )}
                    <div className="min-w-0">
                      <span className="font-medium text-zinc-200 truncate">{ep.name}</span>
                      <span className="text-[10px] text-zinc-500 ml-2">{ep.collection_name}</span>
                    </div>
                  </div>
                  <span className="font-mono text-[10px] text-zinc-400 truncate max-w-[210px] flex-shrink-0">
                    {formatEndpointSummaryTarget(ep)}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
