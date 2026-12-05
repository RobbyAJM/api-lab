import React, { useState, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import type { Workflow, WorkflowSummary } from '@api-lab/api-types';
import {
  Check,
  Copy,
  Edit2,
  GitBranch,
  Paperclip,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, notifyApiError } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { useWorkflowRunStore } from '../../store/useWorkflowRunStore';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';
import { FloatingPortal } from '../common/FloatingPortal';
import { Skeleton } from '../common/Skeleton';
import { closeAllContextMenus, CONTEXT_MENU_CLOSE_EVENT } from '../../utils/contextMenu';
import { formatRelativeRunTime } from '../../utils/workflowRunHistory';
import { isRenameShortcut, isTextEntryTarget } from '../../utils/sidebarTree';
import { InlineRenameInput } from './InlineRenameInput';

export const WorkflowSidebarPanel: React.FC<{
  isScrolling: boolean;
  onScroll: () => void;
}> = ({ isScrolling, onScroll }) => {
  const queryClient = useQueryClient();
  const {
    activeWorkspaceId,
    activeWorkflowId,
    activeWorkbenchTabKind,
    openWorkflow,
    updateOpenWorkflow,
    closeWorkflow,
  } = useAppStore(
    useShallow((s) => ({
      activeWorkspaceId: s.activeWorkspaceId,
      activeWorkflowId: s.activeWorkflowId,
      activeWorkbenchTabKind: s.activeWorkbenchTabKind,
      openWorkflow: s.openWorkflow,
      updateOpenWorkflow: s.updateOpenWorkflow,
      closeWorkflow: s.closeWorkflow,
    }))
  );
  const workflowRuns = useWorkflowRunStore((s) => s.runs);

  const [searchQuery, setSearchQuery] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [workflowToDelete, setWorkflowToDelete] = useState<{ id: string; name: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    workflow: WorkflowSummary;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    const closeMenu = () => setContextMenu(null);
    window.addEventListener('click', closeMenu);
    window.addEventListener('contextmenu', closeMenu);
    window.addEventListener(CONTEXT_MENU_CLOSE_EVENT, closeMenu);
    return () => {
      window.removeEventListener('click', closeMenu);
      window.removeEventListener('contextmenu', closeMenu);
      window.removeEventListener(CONTEXT_MENU_CLOSE_EVENT, closeMenu);
    };
  }, []);

  const { data: workflows = [], isLoading } = useQuery<WorkflowSummary[]>({
    queryKey: ['workflows', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<WorkflowSummary[]>(`/workspaces/${activeWorkspaceId}/workflows`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId,
  });

  const handleOpenWorkflow = async (summary: WorkflowSummary) => {
    try {
      const full = await queryClient.fetchQuery<Workflow>({
        queryKey: ['workflow', summary.id],
        queryFn: () => apiRequest<Workflow>(`/workflows/${summary.id}`),
        staleTime: 10_000,
      });
      openWorkflow(full);
    } catch (err) {
      console.error('Failed to open workflow:', err);
      notifyApiError(err);
    }
  };

  const createMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest<Workflow>(`/workspaces/${activeWorkspaceId}/workflows`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
      queryClient.setQueryData(['workflow', created.id], created);
      setIsCreating(false);
      setNewName('');
      setCreateError(null);
      openWorkflow(created);
    },
    onError: (err: any) => {
      setCreateError(err.message || 'Failed to create workflow');
    },
  });

  const duplicateMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest<Workflow>(`/workflows/${id}/duplicate`, { method: 'POST' }),
    onSuccess: (dup) => {
      queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
      queryClient.setQueryData(['workflow', dup.id], dup);
      openWorkflow(dup);
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      apiRequest<Workflow>(`/workflows/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
      queryClient.setQueryData(['workflow', updated.id], updated);
      updateOpenWorkflow(updated);
    },
    onSettled: () => setRenamingId(null),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/workflows/${id}`, { method: 'DELETE' }),
    onSuccess: (_res, deletedId) => {
      closeWorkflow(deletedId, { skipRunningConfirmation: true });
      queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
      setWorkflowToDelete(null);
    },
  });

  const handleCreate = () => {
    const trimmed = newName.trim();
    if (!trimmed || !activeWorkspaceId) {
      setCreateError('Workflow name cannot be empty');
      return;
    }
    setCreateError(null);
    createMutation.mutate(trimmed);
  };

  // F2 renames the active (selected) workflow, unless focus is in a text field.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isRenameShortcut(e) || isTextEntryTarget(e.target as HTMLElement | null)) return;
      if (renamingId || !activeWorkflowId) return;
      const target = workflows.find((wf) => wf.id === activeWorkflowId);
      if (!target) return;
      e.preventDefault();
      setRenamingId(target.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workflows, activeWorkflowId, renamingId]);

  const filtered = workflows.filter((wf) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      wf.name.toLowerCase().includes(q) ||
      wf.description.toLowerCase().includes(q) ||
      wf.protocols.some((p) => p.toLowerCase().includes(q))
    );
  });

  return (
    <>
      {/* Workflows Header with Search & New Button */}
      <div className="flex items-center justify-between px-2.5 pt-2 pb-1.5 gap-1.5 select-none">
        <div className="relative flex-1 flex items-center">
          <Search size={11} className="absolute left-2 text-zinc-500 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search workflows..."
            className="w-full bg-zinc-900/70 hover:bg-zinc-900 border border-zinc-800/80 rounded pl-6 pr-5 py-1 text-[11px] text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-zinc-700"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-1.5 text-zinc-500 hover:text-zinc-300 p-0.5"
              title="Clear search"
            >
              <X size={10} />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            setIsCreating((prev) => !prev);
            setNewName('');
            setCreateError(null);
          }}
          className="hover:text-zinc-200 text-zinc-400 p-1 rounded hover:bg-zinc-900 transition flex-shrink-0"
          title="New Workflow"
        >
          <Plus size={14} />
        </button>
      </div>

      {/* Workflows List */}
      <div
        onScroll={onScroll}
        className={`sidebar-scroll-area flex-1 overflow-y-auto pl-2 pr-2 mr-1 space-y-1 min-h-0 ${
          isScrolling ? 'is-scrolling' : ''
        }`}
      >
        {isCreating && (
          <div className="p-1.5 pl-2 flex flex-col gap-1 bg-zinc-900/60 border border-zinc-800 rounded mb-1">
            <div className="flex items-center gap-1">
              <GitBranch size={12} className="text-primary flex-shrink-0" />
              <input
                type="text"
                value={newName}
                onChange={(e) => {
                  setNewName(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreate();
                  if (e.key === 'Escape') {
                    setIsCreating(false);
                    setNewName('');
                    setCreateError(null);
                  }
                }}
                placeholder="Workflow name..."
                autoFocus
                className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-700"
              />
              <button
                type="button"
                onClick={handleCreate}
                disabled={!newName.trim() || createMutation.isPending}
                className="p-1 hover:text-emerald-400 text-zinc-400 disabled:opacity-40 transition"
                title="Create workflow"
              >
                <Check size={12} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsCreating(false);
                  setNewName('');
                  setCreateError(null);
                }}
                className="p-1 hover:text-zinc-200 text-zinc-400 transition"
                title="Cancel"
              >
                <X size={12} />
              </button>
            </div>
            {createError && (
              <span className="text-[10px] text-red-400 font-mono pl-4">{createError}</span>
            )}
          </div>
        )}

        {isLoading && workflows.length === 0 ? (
          <div className="px-2 py-2 space-y-2.5" aria-busy="true" aria-label="Loading workflows">
            <Skeleton className="w-full h-9 rounded-sm" />
            <Skeleton className="w-full h-9 rounded-sm" />
            <Skeleton className="w-full h-9 rounded-sm" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-2.5 py-6 text-center space-y-2 select-none">
            <GitBranch size={18} className="mx-auto text-zinc-600" />
            <p className="text-xs text-zinc-400">
              {searchQuery ? 'No matching workflows' : 'No workflows in this workspace'}
            </p>
            {!searchQuery && (
              <button
                type="button"
                onClick={() => setIsCreating(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-800 transition"
              >
                <Plus size={11} />
                <span>Create Workflow</span>
              </button>
            )}
          </div>
        ) : (
          filtered.map((wf) => {
            const isActive =
              activeWorkbenchTabKind === 'workflow' && activeWorkflowId === wf.id;
            const liveRun = workflowRuns[wf.id];
            const isRunning = Boolean(liveRun?.isRunning);
            const effectiveStatus = liveRun?.status !== 'idle' && liveRun?.status
              ? liveRun.status
              : wf.last_run_status;

            const statusDotClass = isRunning
              ? 'bg-semantic-success animate-pulse'
              : effectiveStatus === 'passed'
              ? 'bg-semantic-success'
              : effectiveStatus === 'failed' || effectiveStatus === 'error'
              ? 'bg-semantic-error'
              : 'bg-zinc-600';

            const lastRunTooltipParts: string[] = [];
            if (isRunning) {
              lastRunTooltipParts.push('Running / Listening');
            } else if (effectiveStatus) {
              lastRunTooltipParts.push(`Last run: ${effectiveStatus.toUpperCase()}`);
              if (wf.last_run_version) {
                lastRunTooltipParts.push(
                  `v${wf.last_run_version}${wf.last_run_is_draft ? ' (draft)' : ''}`
                );
              }
              if (wf.last_run_by_name) {
                lastRunTooltipParts.push(`by ${wf.last_run_by_name}`);
              }
              if (wf.last_run_at) {
                lastRunTooltipParts.push(new Date(wf.last_run_at).toLocaleString());
              }
            } else {
              lastRunTooltipParts.push('Idle');
            }
            const lastRunTooltip = lastRunTooltipParts.join(' · ');

            const compactLastRunLabel =
              !isRunning && (wf.last_run_version || wf.last_run_by_name)
                ? [
                    wf.last_run_version
                      ? `v${wf.last_run_version}${wf.last_run_is_draft ? '*' : ''}`
                      : null,
                    wf.last_run_by_name ? wf.last_run_by_name.split(/\s+/)[0] : null,
                    wf.last_run_at ? formatRelativeRunTime(wf.last_run_at) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : null;

            return (
              <div
                key={wf.id}
                onClick={() => {
                  if (renamingId !== wf.id) {
                    void handleOpenWorkflow(wf);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAllContextMenus();
                  setContextMenu({
                    workflow: wf,
                    x: Math.min(e.clientX, window.innerWidth - 170),
                    y: e.clientY,
                  });
                }}
                className={`group rounded px-2 py-1.5 cursor-pointer border transition-colors ${
                  isActive
                    ? 'bg-zinc-900 border-zinc-750 text-zinc-100'
                    : 'bg-transparent border-transparent hover:bg-zinc-900/60 hover:border-zinc-800/80 text-zinc-300'
                }`}
              >
                {renamingId === wf.id ? (
                  <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                    <InlineRenameInput
                      initialValue={wf.name}
                      isPending={renameMutation.isPending}
                      onCommit={(name) => renameMutation.mutate({ id: wf.id, name })}
                      onCancel={() => setRenamingId(null)}
                    />
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${statusDotClass}`}
                          title={lastRunTooltip}
                        />
                        <span className="text-xs font-medium truncate">{wf.name}</span>
                      </div>
                      <span className="text-[10px] font-mono text-zinc-500 tabular-nums flex-shrink-0">
                        {wf.node_count}n
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-1.5 mt-1 pl-3">
                      <div className="flex items-center gap-1 flex-wrap min-w-0">
                        {wf.protocols.length === 0 ? (
                          <span className="text-[9px] font-mono text-zinc-500">EMPTY</span>
                        ) : (
                          wf.protocols.map((proto) => (
                            <span
                              key={proto}
                              className={`text-[9px] font-mono uppercase px-1 rounded border ${
                                proto === 'http'
                                  ? 'text-semantic-success border-semantic-success/35 bg-semantic-success/10'
                                  : proto === 'grpc'
                                  ? 'text-secondary border-secondary/35 bg-secondary/10'
                                  : 'text-semantic-info border-semantic-info/35 bg-semantic-info/10'
                              }`}
                            >
                              {proto}
                            </span>
                          ))
                        )}
                        {compactLastRunLabel && (
                          <span
                            className="text-[9px] font-mono text-zinc-500 truncate max-w-[120px] ml-0.5"
                            title={lastRunTooltip}
                          >
                            {compactLastRunLabel}
                          </span>
                        )}
                      </div>
                      {wf.file_count > 0 && (
                        <span
                          className="flex items-center gap-0.5 text-[10px] font-mono text-zinc-500 tabular-nums flex-shrink-0"
                          title={`${wf.file_count} stored file${wf.file_count === 1 ? '' : 's'}`}
                        >
                          <Paperclip size={10} />
                          {wf.file_count}
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Right-Click Context Menu */}
      <FloatingPortal
        isOpen={Boolean(contextMenu)}
        getAnchorRect={() =>
          contextMenu
            ? {
                left: contextMenu.x,
                right: contextMenu.x,
                top: contextMenu.y,
                bottom: contextMenu.y,
                width: 0,
                height: 0,
              }
            : null
        }
        anchorKey={contextMenu ? `${contextMenu.workflow.id}:${contextMenu.x},${contextMenu.y}` : undefined}
        onClose={() => setContextMenu(null)}
        width={164}
        offset={0}
        role="menu"
        restoreFocusOnEscape={false}
        className="bg-zinc-900 border border-zinc-800 rounded shadow-xl py-1 text-xs select-none font-sans"
      >
        {contextMenu && (
          <>
            <button
              type="button"
              onClick={() => {
                const target = contextMenu.workflow;
                setContextMenu(null);
                void handleOpenWorkflow(target);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              <GitBranch size={12} className="text-primary" />
              <span>Open Workflow</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const target = contextMenu.workflow;
                setContextMenu(null);
                setRenamingId(target.id);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              <Edit2 size={12} className="text-zinc-400" />
              <span className="flex-1">Rename</span>
              <span className="text-[10px] font-mono text-zinc-500">F2</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.workflow.id;
                setContextMenu(null);
                duplicateMutation.mutate(id);
              }}
              className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
            >
              <Copy size={12} className="text-zinc-400" />
              <span>Duplicate</span>
            </button>
            <div className="h-px bg-zinc-800 my-1" />
            <button
              type="button"
              onClick={() => {
                const target = contextMenu.workflow;
                setContextMenu(null);
                setWorkflowToDelete({ id: target.id, name: target.name });
              }}
              className="w-full px-3 py-1.5 text-left text-red-400 hover:bg-red-950/40 flex items-center gap-2"
            >
              <Trash2 size={12} />
              <span>Delete</span>
            </button>
          </>
        )}
      </FloatingPortal>

      <ConfirmDeleteModal
        isOpen={Boolean(workflowToDelete)}
        type="workflow"
        name={workflowToDelete?.name}
        isPending={deleteMutation.isPending}
        onConfirm={async () => {
          if (workflowToDelete) {
            await deleteMutation.mutateAsync(workflowToDelete.id);
          }
        }}
        onClose={() => setWorkflowToDelete(null)}
      />
    </>
  );
};
