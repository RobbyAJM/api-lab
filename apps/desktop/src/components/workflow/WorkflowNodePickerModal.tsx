import React, { useState, useEffect, useMemo, useRef } from 'react';
import type { WorkspaceEndpointSummary } from '@api-lab/api-types';
import {
  Activity,
  Code2,
  GitBranch,
  Globe,
  Layers,
  Monitor,
  Paperclip,
  Play,
  Radio,
  Search,
  Repeat,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  StickyNote,
  X,
} from 'lucide-react';
import { getHttpMethodBadgeClass } from '../../utils/httpMethodUtils';
import {
  formatEndpointLocationBreadcrumb,
  formatFolderSubpath,
  getCollectionTypeLabel,
  getCollectionTypeTextClass,
  resolveCollectionTypeForEndpoint,
} from '../../utils/endpointHierarchy';
import {
  formatEndpointSummaryTarget,
  type UtilityWorkflowNodeType,
} from '../../utils/workflowSchema';
import {
  searchWorkflowNodes,
  searchWorkspaceEndpoints,
  splitTextByTokens,
  tokenizeSearchQuery,
} from '../../utils/workflowNodeSearch';
import { TruncatedTextTooltip } from '../common/TruncatedTextTooltip';

interface WorkflowNodePickerModalProps {
  isOpen: boolean;
  workspaceEndpoints: WorkspaceEndpointSummary[];
  subtitle?: string;
  onClose: () => void;
  onPickEndpoint: (endpoint: WorkspaceEndpointSummary) => void;
  onPickUtility: (type: UtilityWorkflowNodeType) => void;
}

const NODE_ITEMS: Array<{
  type: UtilityWorkflowNodeType;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    type: 'http_request',
    label: 'HTTP Request',
    desc: 'Standalone or bound HTTP',
    icon: <Globe size={12} className="text-orange-400" />,
  },
  {
    type: 'evaluate',
    label: 'Evaluate',
    desc: 'JS/TS tests & expressions',
    icon: <Code2 size={12} className="text-sky-400" />,
  },
  {
    type: 'display',
    label: 'Display',
    desc: 'Live tests, JSON & table',
    icon: <Monitor size={12} className="text-emerald-400" />,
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
    type: 'loop',
    label: 'Loop / For',
    desc: 'Repeat inner nodes N times',
    icon: <Repeat size={12} className="text-sky-400" />,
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
  {
    type: 'note',
    label: 'Text Note',
    desc: 'Canvas annotation',
    icon: <StickyNote size={12} className="text-amber-400" />,
  },
  {
    type: 'start',
    label: 'Start',
    desc: 'Entry point & inputs',
    icon: <Play size={12} className="text-primary" />,
  },
];

function renderHighlighted(text: string, tokens: readonly string[]): React.ReactNode {
  if (!text || tokens.length === 0) return text;
  const segments = splitTextByTokens(text, tokens);
  return segments.map((seg, idx) =>
    seg.matched ? (
      <mark
        key={idx}
        className="bg-primary/25 text-zinc-100 rounded-[2px] px-0.5 font-semibold"
      >
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={idx}>{seg.text}</React.Fragment>
    )
  );
}

export const WorkflowNodePickerModal: React.FC<WorkflowNodePickerModalProps> = ({
  isOpen,
  workspaceEndpoints,
  subtitle,
  onClose,
  onPickEndpoint,
  onPickUtility,
}) => {
  const [query, setQuery] = useState('');
  const [protocolFilter, setProtocolFilter] = useState<'all' | 'http' | 'grpc' | 'fix'>('all');
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setProtocolFilter('all');
      setHighlightedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [isOpen]);

  const tokens = useMemo(() => tokenizeSearchQuery(query), [query]);

  const filteredNodes = useMemo(
    () => searchWorkflowNodes(NODE_ITEMS, query),
    [query]
  );

  const filteredEndpoints = useMemo(
    () => searchWorkspaceEndpoints(workspaceEndpoints, query, protocolFilter),
    [workspaceEndpoints, query, protocolFilter]
  );

  // Clamp active highlight index whenever filter changes
  useEffect(() => {
    setHighlightedIdx(0);
  }, [query, protocolFilter]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (filteredEndpoints.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightedIdx((prev) => (prev + 1) % filteredEndpoints.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightedIdx(
          (prev) => (prev - 1 + filteredEndpoints.length) % filteredEndpoints.length
        );
      } else if (e.key === 'Enter' && document.activeElement === inputRef.current) {
        const chosen = filteredEndpoints[highlightedIdx];
        if (chosen) {
          e.preventDefault();
          onPickEndpoint(chosen);
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose, filteredEndpoints, highlightedIdx, onPickEndpoint]);

  // Keep keyboard-selected endpoint scrolled into view
  useEffect(() => {
    if (!isOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-endpoint-idx="${highlightedIdx}"]`
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIdx, isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-start justify-center pt-16 p-4 overlay-backdrop-enter"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl bg-zinc-950 border border-zinc-800 rounded-[6px] shadow-2xl overflow-hidden flex flex-col overlay-palette-enter"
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
            placeholder="Add node or request from workspace (e.g. manager revoke, HTTP, gRPC, Evaluate)..."
            className="flex-1 bg-transparent text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none"
          />
          {subtitle && (
            <span className="text-[10px] font-mono text-primary bg-primary/10 px-1.5 py-0.5 rounded-[3px] flex-shrink-0">
              {subtitle}
            </span>
          )}
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="text-zinc-500 hover:text-zinc-300 p-0.5 text-[10px] font-mono"
              title="Clear search"
            >
              Clear
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300 p-0.5"
            title="Close"
          >
            <X size={14} />
          </button>
        </div>

        {/* Built-in Workflow Nodes Grid */}
        {filteredNodes.length > 0 && (
          <div className="px-3 py-2.5 border-b border-zinc-800/80 bg-zinc-900/30">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1.5">
              Workflow Nodes
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
              {filteredNodes.map((util) => (
                <button
                  key={util.type}
                  type="button"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/api-lab-workflow-node', util.type);
                    e.dataTransfer.effectAllowed = 'copy';
                    onClose();
                  }}
                  onClick={() => {
                    onPickUtility(util.type);
                    onClose();
                  }}
                  className="flex items-start gap-1.5 px-2 py-1.5 rounded-[4px] border border-zinc-800 bg-zinc-900/70 hover:bg-zinc-800 hover:border-zinc-700 text-left transition-colors"
                >
                  <span className="mt-0.5 flex-shrink-0">{util.icon}</span>
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-zinc-200 truncate">
                      {renderHighlighted(util.label, tokens)}
                    </div>
                    <div className="text-[9px] text-zinc-500 truncate">
                      {renderHighlighted(util.desc, tokens)}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Protocol Filter Strip */}
        <div className="px-3 py-1.5 border-b border-zinc-800/80 flex items-center justify-between text-[11px] bg-zinc-950">
          <div className="flex items-center gap-1">
            {(['all', 'http', 'grpc', 'fix'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setProtocolFilter(tab)}
                className={`px-2 py-0.5 rounded-[3px] text-[10px] font-mono uppercase transition-colors ${
                  protocolFilter === tab
                    ? 'bg-zinc-800 text-zinc-100 border border-zinc-700'
                    : 'text-zinc-500 hover:text-zinc-300 border border-transparent'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 text-[10px] font-mono text-zinc-500 tabular-nums">
            {tokens.length > 1 && (
              <span className="text-zinc-400">
                matching {tokens.join(' OR ')}
              </span>
            )}
            <span>
              {filteredEndpoints.length} workspace endpoint{filteredEndpoints.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        {/* Workspace Endpoints List */}
        <div ref={listRef} className="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
          {filteredEndpoints.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500 flex flex-col items-center gap-1.5">
              <Layers size={20} className="text-zinc-700" />
              <span>No matching endpoints in this workspace</span>
            </div>
          ) : (
            filteredEndpoints.map((ep, idx) => {
              const isHttp = ep.protocol === 'http';
              const isFix = ep.protocol === 'fix';
              const streamType = ep.config?.stream_type || 'unary';
              const isStream = ep.protocol === 'grpc' && streamType !== 'unary';
              const targetSummary = formatEndpointSummaryTarget(ep);
              const isActiveRow = idx === highlightedIdx;
              const collectionType = resolveCollectionTypeForEndpoint(ep);
              const collectionColorClass = getCollectionTypeTextClass(collectionType);
              const folderSubpath = formatFolderSubpath(ep.folder_path);
              const breadcrumb = formatEndpointLocationBreadcrumb(ep.collection_name, ep.folder_path);

              return (
                <button
                  key={ep.id}
                  data-endpoint-idx={idx}
                  type="button"
                  draggable
                  onMouseEnter={() => setHighlightedIdx(idx)}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(
                      'application/api-lab-endpoint',
                      JSON.stringify({ id: ep.id, name: ep.name, protocol: ep.protocol })
                    );
                    e.dataTransfer.effectAllowed = 'copy';
                    onClose();
                  }}
                  onClick={() => {
                    onPickEndpoint(ep);
                    onClose();
                  }}
                  className={`w-full flex items-center justify-between gap-4 px-2.5 py-1.5 rounded-[4px] text-xs border text-left transition-colors ${
                    isActiveRow
                      ? 'bg-zinc-900 border-zinc-800'
                      : 'border-transparent hover:bg-zinc-900 hover:border-zinc-800'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    {isFix ? (
                      <span className="text-[10px] font-bold font-mono px-1.5 py-0.5 rounded-[3px] border bg-semantic-info/10 text-semantic-info border-semantic-info/35 flex-shrink-0">
                        FIX
                      </span>
                    ) : isHttp ? (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded-[3px] border flex-shrink-0 ${getHttpMethodBadgeClass(
                          (ep.config?.method || 'GET').toUpperCase(),
                          false
                        )}`}
                      >
                        {(ep.config?.method || 'GET').toUpperCase()}
                      </span>
                    ) : (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded-[3px] border flex items-center gap-1 flex-shrink-0 ${
                          isStream
                            ? 'bg-semantic-info/10 text-semantic-info border-semantic-info/35'
                            : 'bg-secondary/10 text-secondary border-secondary/35'
                        }`}
                      >
                        {isStream ? <Activity size={10} /> : <Radio size={10} />}
                        {isStream ? 'STREAM' : 'gRPC'}
                      </span>
                    )}
                    <div className="min-w-0 flex-1 flex flex-col gap-0.5 leading-tight">
                      <span className="font-medium text-xs text-zinc-100 truncate">
                        {renderHighlighted(ep.name, tokens)}
                      </span>
                      <TruncatedTextTooltip
                        fullText={breadcrumb}
                        tooltipFont="sans"
                        label={getCollectionTypeLabel(collectionType)}
                        className="text-[10px]"
                      >
                        <span className={`font-medium ${collectionColorClass}`}>
                          {renderHighlighted(ep.collection_name, tokens)}
                        </span>
                        {folderSubpath && (
                          <span className={isActiveRow ? 'text-zinc-400' : 'text-zinc-500'}>
                            {' / '}
                            {renderHighlighted(folderSubpath, tokens)}
                          </span>
                        )}
                      </TruncatedTextTooltip>
                    </div>
                  </div>
                  <TruncatedTextTooltip
                    fullText={targetSummary}
                    align="right"
                    tooltipFont="mono"
                    className="font-mono text-[10px] text-zinc-400 hover:text-zinc-200 max-w-[340px] flex-shrink-0 transition-colors"
                  >
                    {renderHighlighted(targetSummary, tokens)}
                  </TruncatedTextTooltip>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
