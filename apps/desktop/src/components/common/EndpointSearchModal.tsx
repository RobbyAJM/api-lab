import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import type { Collection, WorkspaceEndpointSummary } from '@api-lab/api-types';
import { Search, X, CornerDownLeft, Layers, Radio, ArrowDownUp } from 'lucide-react';
import {
  searchEndpointsForCommandPalette,
  navigateListIndex,
  recordPaletteAction,
  loadPaletteRecency,
  savePaletteRecency,
  type CommandPaletteItem,
  type PaletteActionRecord,
} from '../../utils/shortcuts';
import {
  formatFolderSubpath,
  getCollectionTypeLabel,
  getCollectionTypeTextClass,
} from '../../utils/endpointHierarchy';
import { getHttpMethodBadgeClass } from '../../utils/httpMethodUtils';
import { TruncatedTextTooltip } from './TruncatedTextTooltip';

const EMPTY_COLLECTIONS: Collection[] = [];
const EMPTY_WORKSPACE_ENDPOINTS: WorkspaceEndpointSummary[] = [];

export const EndpointSearchModal: React.FC = () => {
  const {
    activeWorkspaceId,
    endpointSearchOpen,
    setEndpointSearchOpen,
    setActiveEndpoint,
  } = useAppStore();

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [paletteHistory, setPaletteHistory] = useState<PaletteActionRecord[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Fetch workspace endpoints in a single cached query (includes resolved folder_path & collection_type)
  const { data: workspaceEndpoints = EMPTY_WORKSPACE_ENDPOINTS } = useQuery<
    WorkspaceEndpointSummary[]
  >({
    queryKey: ['workspace_endpoints', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<WorkspaceEndpointSummary[]>(`/workspaces/${activeWorkspaceId}/endpoints`)
        : Promise.resolve(EMPTY_WORKSPACE_ENDPOINTS),
    enabled: !!activeWorkspaceId && endpointSearchOpen,
  });

  // Fallback collection metadata if cached endpoints lack collection_name
  const { data: collections = EMPTY_COLLECTIONS } = useQuery<Collection[]>({
    queryKey: ['collections', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<Collection[]>(`/workspaces/${activeWorkspaceId}/collections`)
        : Promise.resolve(EMPTY_COLLECTIONS),
    enabled: !!activeWorkspaceId && endpointSearchOpen,
  });

  // Auto-focus input and load latest recency when opened
  useEffect(() => {
    if (endpointSearchOpen) {
      setPaletteHistory(loadPaletteRecency());
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [endpointSearchOpen]);

  const items = useMemo(
    () =>
      searchEndpointsForCommandPalette(
        workspaceEndpoints,
        collections,
        query,
        paletteHistory
      ),
    [workspaceEndpoints, collections, query, paletteHistory]
  );

  // Reset selected index when query changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Ensure selected item is visible in list
  useEffect(() => {
    if (listRef.current) {
      const selectedEl = listRef.current.children[selectedIndex] as HTMLElement;
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  if (!endpointSearchOpen) return null;

  function handleSelect(item: CommandPaletteItem) {
    const recency = loadPaletteRecency();
    const updated = recordPaletteAction(recency, { id: item.endpoint.id, type: 'endpoint' });
    savePaletteRecency(updated);
    setPaletteHistory(updated);

    setActiveEndpoint(item.endpoint);
    localStorage.setItem('api_lab_active_endpoint_id', item.endpoint.id);
    setEndpointSearchOpen(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => navigateListIndex(prev, items.length, 'down'));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => navigateListIndex(prev, items.length, 'up'));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (items[selectedIndex]) {
        handleSelect(items[selectedIndex]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setEndpointSearchOpen(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-start justify-center pt-16 p-4 overlay-backdrop-enter"
      onClick={() => setEndpointSearchOpen(false)}
    >
      <div
        className="w-full max-w-3xl bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overflow-hidden flex flex-col overlay-palette-enter"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Search Input Bar */}
        <div className="flex items-center px-3.5 py-3 border-b border-zinc-800 gap-2.5 bg-zinc-900/60">
          <Search size={16} className="text-zinc-400 flex-shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search endpoints, folders, methods, services... (Ctrl+K)"
            className="flex-1 bg-transparent text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none font-sans"
          />
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 border border-zinc-700/60">
              Esc
            </kbd>
            <button
              type="button"
              onClick={() => setEndpointSearchOpen(false)}
              className="text-zinc-500 hover:text-zinc-300 p-0.5"
              title="Close search"
              aria-label="Close search"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Endpoints List */}
        <div ref={listRef} className="max-h-[420px] overflow-y-auto p-1.5 space-y-0.5">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500 flex flex-col items-center gap-1.5 select-none">
              <Layers size={24} className="text-zinc-700" />
              <span>
                {query
                  ? `No endpoints matching "${query}"`
                  : 'No endpoints in this workspace yet'}
              </span>
            </div>
          ) : (
            items.map((item, idx) => {
              const isSelected = idx === selectedIndex;
              const isHttp = item.protocol === 'http';
              const isFix = item.protocol === 'fix';
              const folderSubpath = formatFolderSubpath(item.folderPath);
              const collectionColorClass = getCollectionTypeTextClass(item.collectionType);

              return (
                <div
                  key={item.endpoint.id}
                  onClick={() => handleSelect(item)}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`flex items-center justify-between gap-4 px-3 py-1.5 rounded text-xs cursor-pointer transition ${
                    isSelected
                      ? 'bg-zinc-800 text-zinc-100 border border-zinc-700/80'
                      : 'hover:bg-zinc-900/80 text-zinc-300 border border-transparent'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    {/* Method / Protocol Badge */}
                    {isFix ? (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded border select-none flex-shrink-0 ${
                          isSelected
                            ? 'bg-semantic-info/20 text-semantic-info border-semantic-info/50'
                            : 'bg-semantic-info/10 text-semantic-info border-semantic-info/35'
                        }`}
                      >
                        FIX
                      </span>
                    ) : isHttp ? (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded border select-none flex-shrink-0 ${getHttpMethodBadgeClass(
                          item.methodLabel,
                          isSelected
                        )}`}
                      >
                        {item.methodLabel}
                      </span>
                    ) : (
                      <span
                        className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded border flex items-center gap-1 select-none flex-shrink-0 ${
                          isSelected
                            ? 'bg-secondary/20 text-secondary border-secondary/50'
                            : 'bg-secondary/10 text-secondary border-secondary/35'
                        }`}
                      >
                        {item.methodLabel === 'STREAM' ? (
                          <>
                            <Radio size={10} />
                            STREAM
                          </>
                        ) : (
                          'gRPC'
                        )}
                      </span>
                    )}

                    {/* Endpoint Name (Line 1) & Collection + Parent Folder Hierarchy (Compact Line 2) */}
                    <div className="min-w-0 flex-1 flex flex-col gap-0.5 leading-tight">
                      <span className="font-semibold text-xs text-zinc-100 truncate">
                        {item.endpoint.name}
                      </span>
                      <TruncatedTextTooltip
                        fullText={item.breadcrumb}
                        tooltipFont="sans"
                        label={getCollectionTypeLabel(item.collectionType)}
                        className="text-[10px]"
                      >
                        <span className={`font-medium ${collectionColorClass}`}>
                          {item.collectionName}
                        </span>
                        {folderSubpath && (
                          <span className={isSelected ? 'text-zinc-400' : 'text-zinc-500'}>
                            {' / '}
                            {folderSubpath}
                          </span>
                        )}
                      </TruncatedTextTooltip>
                    </div>
                  </div>

                  {/* Hoverable Truncated Endpoint Target & Enter Action */}
                  <div className="flex items-center gap-3 flex-shrink-0 text-zinc-500 text-[11px]">
                    {item.urlOrService && (
                      <TruncatedTextTooltip
                        fullText={item.urlOrService}
                        align="right"
                        tooltipFont="mono"
                        className={`font-mono text-[11px] max-w-[340px] transition-colors ${
                          isSelected
                            ? 'text-zinc-300 hover:text-zinc-100'
                            : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      />
                    )}
                    {isSelected && (
                      <div className="flex items-center gap-1 text-[11px] text-primary font-medium flex-shrink-0">
                        <span>Open</span>
                        <CornerDownLeft size={12} />
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer Hint Bar */}
        <div className="px-3 py-2 border-t border-zinc-800/80 bg-zinc-950/80 flex items-center justify-between text-[11px] text-zinc-500 select-none">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <ArrowDownUp size={12} />
              <span>Navigate</span>
            </span>
            <span className="flex items-center gap-1">
              <kbd className="font-mono px-1 py-0.2 rounded bg-zinc-900 border border-zinc-800 text-[10px]">
                ↵
              </kbd>
              <span>Select</span>
            </span>
          </div>
          <span className="font-mono text-[10px] tabular-nums">
            {items.length} {items.length === 1 ? 'endpoint' : 'endpoints'}
          </span>
        </div>
      </div>
    </div>
  );
};
