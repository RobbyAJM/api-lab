import React, { useState, useRef, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import { FloatingPortal } from '../common/FloatingPortal';
import {
  attachWorkspaceOverviews,
  filterWorkspaces,
  getMemberAvatarStack,
  getWorkspaceInitials,
  sortWorkspaces,
} from '../../utils/workspacePicker';
import { formatRelativeRunTime } from '../../utils/workflowRunHistory';
import { AvatarImage } from '../common/Avatar';
import { validateInvitationToken, formatJoinErrorMessage } from '../../utils/workspaceJoin';
import type { WorkspaceMemberPreview, WorkspaceOverview, WorkspaceSummary } from '@api-lab/api-types';
import { X, Plus, UserPlus, Search, Star, MoreHorizontal, Settings, Trash2, Users, Shield } from 'lucide-react';

const FAVORITES_KEY = 'api_lab_favorite_workspaces';

const inputCls =
  'bg-zinc-950 border border-zinc-800 rounded-[3px] px-2 py-1 text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-600';
const barBtnCls =
  'flex items-center gap-1.5 h-6 px-2 rounded-[3px] text-xs text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 transition disabled:opacity-40';

/** One member picture as a small rounded card; falls back to the initial. */
const MemberTile: React.FC<{ member: WorkspaceMemberPreview; z: number }> = ({ member, z }) => (
  <span
    className="relative w-6 h-6 rounded-[5px] ring-2 ring-zinc-950 bg-zinc-800 overflow-hidden flex items-center justify-center flex-shrink-0"
    style={{ zIndex: z }}
    title={member.name}
  >
    <AvatarImage
      avatar={member.avatar}
      className="w-full h-full object-cover"
      fallback={
        <span className="text-[10px] font-mono font-bold text-zinc-300">
          {(member.name.trim()[0] || 'U').toUpperCase()}
        </span>
      }
    />
  </span>
);

/** Overlapping stack of member cards with a "+N" card for the rest. */
const MemberStack: React.FC<{ members: WorkspaceMemberPreview[]; count: number }> = ({ members, count }) => {
  const { shown, overflow } = getMemberAvatarStack(members, count, 5);
  const label = `${count} member${count === 1 ? '' : 's'}: ${members.map((m) => m.name).join(', ')}${
    overflow > 0 ? ` and ${overflow} more` : ''
  }`;
  return (
    <div className="flex items-center gap-2" title={label}>
      <div className="flex items-center -space-x-1.5">
        {shown.map((m, i) => (
          <MemberTile key={m.user_id} member={m} z={shown.length - i + 1} />
        ))}
        {overflow > 0 && (
          <span className="relative w-6 h-6 rounded-[5px] ring-2 ring-zinc-950 bg-zinc-800 flex items-center justify-center text-[10px] font-mono font-semibold text-zinc-300 flex-shrink-0">
            +{overflow}
          </span>
        )}
      </div>
      <span className="text-zinc-500 tabular-nums">{count}</span>
    </div>
  );
};

const formatCreated = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t)
    ? '—'
    : new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

function loadFavorites(): string[] {
  try {
    const saved = localStorage.getItem(FAVORITES_KEY);
    const parsed = saved ? JSON.parse(saved) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Workspaces as a full-height workbench tab: one-row command bar (search,
 * Join, Create), inline create/join strips instead of stacked dialogs, and an
 * edge-to-edge table. "Configure" opens the Configure Workspace modal.
 */
export const WorkspacesView: React.FC = () => {
  const queryClient = useQueryClient();
  const {
    workspaces,
    activeWorkspaceId,
    serverTwoFactor,
    setActiveWorkspaceId,
    removeWorkspaceTabState,
    setMembersModalOpen,
    workspacesIntent,
    clearWorkspacesIntent,
  } = useAppStore(
    useShallow((s) => ({
      workspaces: s.workspaces,
      activeWorkspaceId: s.activeWorkspaceId,
      serverTwoFactor: s.serverTwoFactor,
      setActiveWorkspaceId: s.setActiveWorkspaceId,
      removeWorkspaceTabState: s.removeWorkspaceTabState,
      setMembersModalOpen: s.setMembersModalOpen,
      workspacesIntent: s.workspacesIntent,
      clearWorkspacesIntent: s.clearWorkspacesIntent,
    }))
  );

  const [search, setSearch] = useState('');
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  const [menuWsId, setMenuWsId] = useState<string | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [strip, setStrip] = useState<'create' | 'join' | null>(null);
  const [newWsName, setNewWsName] = useState('');
  const [joinToken, setJoinToken] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [deletingWs, setDeletingWs] = useState<WorkspaceSummary | null>(null);

  // One-shot "open with Create/Join row" request from elsewhere (workspace dropdown).
  useEffect(() => {
    if (workspacesIntent) {
      openStrip(workspacesIntent);
      clearWorkspacesIntent();
    }
  }, [workspacesIntent, clearWorkspacesIntent]);

  function openStrip(kind: 'create' | 'join') {
    setStrip(kind);
    setNewWsName('');
    setJoinToken('');
    setJoinError(null);
  }

  const invalidateWorkspaces = () => {
    queryClient.invalidateQueries({ queryKey: ['workspaces'] });
    queryClient.invalidateQueries({ queryKey: ['auth_me'] });
  };

  const createWsMutation = useMutation({
    mutationFn: (name: string) =>
      apiRequest<WorkspaceSummary>('/workspaces', { method: 'POST', body: JSON.stringify({ name }) }),
    onSuccess: (created) => {
      invalidateWorkspaces();
      setActiveWorkspaceId(created.id);
      setStrip(null);
    },
    meta: { errorToast: false },
  });

  const joinWsMutation = useMutation({
    mutationFn: (token: string) =>
      apiRequest<WorkspaceSummary>('/workspaces/join', { method: 'POST', body: JSON.stringify({ token }) }),
    onSuccess: (joined) => {
      invalidateWorkspaces();
      setActiveWorkspaceId(joined.id);
      setStrip(null);
    },
    onError: (err: unknown) => setJoinError(formatJoinErrorMessage(err)),
  });

  const deleteWsMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/workspaces/${id}`, { method: 'DELETE' }),
    meta: { errorToast: false },
    onSuccess: (_, deletedId) => {
      const remaining = workspaces.filter((w) => w.id !== deletedId);
      invalidateWorkspaces();
      if (activeWorkspaceId === deletedId && remaining.length > 0) {
        setActiveWorkspaceId(remaining[0].id);
      }
      removeWorkspaceTabState(deletedId);
      setDeletingWs(null);
    },
  });

  function submitJoin(e?: React.FormEvent) {
    e?.preventDefault();
    const validation = validateInvitationToken(joinToken);
    if (!validation.valid) {
      setJoinError(validation.error);
      return;
    }
    setJoinError(null);
    joinWsMutation.mutate(validation.token);
  }

  function toggleFavorite(id: string) {
    const updated = favorites.includes(id) ? favorites.filter((f) => f !== id) : [...favorites, id];
    setFavorites(updated);
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(updated));
    } catch {
      // ignore
    }
  }

  function closeMenu() {
    setMenuWsId(null);
    menuTriggerRef.current = null;
  }

  function configure(ws: WorkspaceSummary, tab: 'general' | 'members') {
    if (ws.id !== activeWorkspaceId) setActiveWorkspaceId(ws.id);
    setMembersModalOpen(true, tab);
  }

  // Stats come from one extra call; rows still render from the session list if it fails.
  const { data: overviews, isLoading: overviewsLoading } = useQuery<WorkspaceOverview[]>({
    queryKey: ['workspaces', 'overview'],
    queryFn: () => apiRequest<WorkspaceOverview[]>('/workspaces/overview'),
    staleTime: 30_000,
  });

  const rows = attachWorkspaceOverviews(
    sortWorkspaces(filterWorkspaces(workspaces, search), activeWorkspaceId, favorites),
    overviews
  );
  const activeMenuWs = menuWsId ? workspaces.find((w) => w.id === menuWsId) ?? null : null;

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-zinc-950 text-zinc-100 select-none">
      {/* Command bar */}
      <div className="h-10 flex items-center gap-2 px-3 border-b border-zinc-800/80 flex-shrink-0">
        <span className="text-sm font-semibold text-zinc-100">Workspaces</span>
        <span className="text-[11px] font-mono text-zinc-500">{workspaces.length}</span>
        <div className="relative flex items-center ml-3">
          <Search size={12} className="absolute left-2 text-zinc-500 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search workspaces"
            className={`${inputCls} w-64 pl-6`}
          />
        </div>
        <div className="flex-1" />
        <button type="button" onClick={() => openStrip('join')} className={barBtnCls}>
          <UserPlus size={13} />
          Join workspace
        </button>
        <button
          type="button"
          onClick={() => openStrip('create')}
          className="flex items-center gap-1.5 h-6 px-2.5 rounded-[3px] bg-primary hover:bg-primary-hover text-xs font-semibold text-white transition"
        >
          <Plus size={13} />
          Create workspace
        </button>
      </div>

      {/* Inline create / join strip */}
      {strip === 'create' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (newWsName.trim()) createWsMutation.mutate(newWsName.trim());
          }}
          className="flex items-center gap-2 px-3 py-2 border-b border-zinc-800/80 bg-zinc-900/50 flex-shrink-0"
        >
          <span className="text-xs text-zinc-400 w-28">New workspace</span>
          <input
            type="text"
            value={newWsName}
            onChange={(e) => setNewWsName(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setStrip(null)}
            placeholder="e.g. Acme API Services"
            autoFocus
            className={`${inputCls} w-80`}
          />
          <button
            type="submit"
            disabled={!newWsName.trim() || createWsMutation.isPending}
            className="h-6 px-3 rounded-[3px] bg-primary hover:bg-primary-hover disabled:opacity-50 text-xs font-semibold text-white transition"
          >
            {createWsMutation.isPending ? 'Creating…' : 'Create'}
          </button>
          <button type="button" onClick={() => setStrip(null)} className={barBtnCls}>
            Cancel
          </button>
          {createWsMutation.isError && (
            <span className="text-xs text-red-400">
              {(createWsMutation.error as Error)?.message || 'Failed to create workspace'}
            </span>
          )}
        </form>
      )}
      {strip === 'join' && (
        <form
          onSubmit={submitJoin}
          className="flex items-center gap-2 px-3 py-2 border-b border-zinc-800/80 bg-zinc-900/50 flex-shrink-0"
        >
          <span className="text-xs text-zinc-400 w-28">Invitation code</span>
          <input
            type="text"
            value={joinToken}
            onChange={(e) => {
              setJoinToken(e.target.value);
              if (joinError) setJoinError(null);
            }}
            onKeyDown={(e) => e.key === 'Escape' && setStrip(null)}
            placeholder="Paste the invitation code from a workspace admin"
            autoFocus
            className={`${inputCls} flex-1 max-w-xl font-mono`}
          />
          <button
            type="submit"
            disabled={!joinToken.trim() || joinWsMutation.isPending}
            className="h-6 px-3 rounded-[3px] bg-primary hover:bg-primary-hover disabled:opacity-50 text-xs font-semibold text-white transition"
          >
            {joinWsMutation.isPending ? 'Joining…' : 'Join'}
          </button>
          <button type="button" onClick={() => setStrip(null)} className={barBtnCls}>
            Cancel
          </button>
          {joinError && <span className="text-xs text-red-400 truncate">{joinError}</span>}
        </form>
      )}

      {/* Table */}
      <div className="flex-1 overflow-auto min-h-0">
        <table className="w-full text-xs border-collapse">
          <thead className="sticky top-0 z-20 bg-zinc-950">
            <tr className="text-[10px] uppercase tracking-wider text-zinc-500">
              <th className="w-10 h-7 border-b border-zinc-800/80" />
              <th className="text-left font-semibold px-2 h-7 border-b border-zinc-800/80">Name</th>
              <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80 w-48">Members</th>
              <th className="text-right font-semibold px-3 h-7 border-b border-zinc-800/80 w-24">Collections</th>
              <th className="text-right font-semibold px-3 h-7 border-b border-zinc-800/80 w-24">Endpoints</th>
              <th className="text-right font-semibold px-3 h-7 border-b border-zinc-800/80 w-24 hidden lg:table-cell">Workflows</th>
              <th className="text-right font-semibold px-3 h-7 border-b border-zinc-800/80 w-28 hidden lg:table-cell">Environments</th>
              <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80 w-28">Last activity</th>
              <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80 w-32 hidden xl:table-cell">Created</th>
              <th className="text-left font-semibold px-3 h-7 border-b border-zinc-800/80 w-24">Your role</th>
              <th className="h-7 border-b border-zinc-800/80 w-56" />
            </tr>
          </thead>
          <tbody>
            {rows.map(({ workspace: ws, overview: ov }) => {
              const isActive = ws.id === activeWorkspaceId;
              const isFav = favorites.includes(ws.id);
              const stat = (n: number | undefined) =>
                n === undefined ? (
                  <span className="text-zinc-700">{overviewsLoading ? '·' : '—'}</span>
                ) : (
                  <span className={n === 0 ? 'text-zinc-600' : 'text-zinc-300'}>{n.toLocaleString()}</span>
                );
              return (
                <tr
                  key={ws.id}
                  onClick={() => !isActive && setActiveWorkspaceId(ws.id)}
                  className={`group border-b border-zinc-800/50 transition ${
                    isActive ? 'bg-zinc-900/70' : 'hover:bg-zinc-900/40 cursor-pointer'
                  }`}
                  title={isActive ? undefined : `Switch to ${ws.name}`}
                >
                  <td className="text-center">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFavorite(ws.id);
                      }}
                      className={`p-1 rounded-[3px] transition hover:text-amber-400 ${
                        isFav ? 'text-amber-400' : 'text-zinc-700 opacity-0 group-hover:opacity-100'
                      }`}
                      title={isFav ? 'Unstar' : 'Star workspace'}
                    >
                      <Star size={13} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                  </td>
                  <td className="px-2 h-12">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-7 h-7 rounded-[3px] bg-zinc-800 border border-zinc-700/80 flex items-center justify-center text-[11px] font-semibold text-zinc-200 flex-shrink-0 font-mono tracking-wider">
                        {getWorkspaceInitials(ws.name)}
                      </div>
                      <span className="font-medium text-zinc-200 truncate">{ws.name}</span>
                      {serverTwoFactor.enabled && (ws.require_2fa || serverTwoFactor.required) && (
                        <span
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700/80 text-[10px] font-mono text-zinc-300 flex-shrink-0"
                          title={
                            serverTwoFactor.required
                              ? 'Two-factor authentication required by server'
                              : 'Two-factor authentication required for this workspace'
                          }
                        >
                          <Shield size={10} className="text-amber-400" />
                          2FA
                        </span>
                      )}
                      {isActive && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400 flex-shrink-0">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                          Active
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3">
                    {ov ? <MemberStack members={ov.members} count={ov.member_count} /> : stat(undefined)}
                  </td>
                  <td className="px-3 text-right font-mono tabular-nums">{stat(ov?.collection_count)}</td>
                  <td className="px-3 text-right font-mono tabular-nums">{stat(ov?.endpoint_count)}</td>
                  <td className="px-3 text-right font-mono tabular-nums hidden lg:table-cell">
                    {stat(ov?.workflow_count)}
                  </td>
                  <td className="px-3 text-right font-mono tabular-nums hidden lg:table-cell">
                    {stat(ov?.environment_count)}
                  </td>
                  <td
                    className="px-3 text-zinc-400 whitespace-nowrap"
                    title={ov ? new Date(ov.last_activity_at).toLocaleString() : undefined}
                  >
                    {ov ? formatRelativeRunTime(ov.last_activity_at) : stat(undefined)}
                  </td>
                  <td
                    className="px-3 text-zinc-500 whitespace-nowrap hidden xl:table-cell"
                    title={ov ? `You joined ${formatCreated(ov.joined_at)}` : undefined}
                  >
                    {ov ? formatCreated(ov.created_at) : stat(undefined)}
                  </td>
                  <td className="px-3 text-zinc-400 capitalize">{ws.role}</td>
                  <td className="px-3 text-right" onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => configure(ws, 'members')}
                        className={`${barBtnCls} opacity-0 group-hover:opacity-100`}
                        title="Members & invitations"
                      >
                        <Users size={12} />
                        Members
                      </button>
                      <button
                        type="button"
                        onClick={() => configure(ws, 'general')}
                        className={`${barBtnCls} opacity-0 group-hover:opacity-100`}
                        title="Configure workspace"
                      >
                        <Settings size={12} />
                        Configure
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          if (menuWsId === ws.id) {
                            closeMenu();
                          } else {
                            menuTriggerRef.current = e.currentTarget;
                            setMenuWsId(ws.id);
                          }
                        }}
                        className="p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition"
                        title="More options"
                      >
                        <MoreHorizontal size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {rows.length === 0 && (
          <div className="py-12 text-center text-xs text-zinc-500">
            {workspaces.length === 0 ? 'You are not in any workspace yet.' : `No workspaces match "${search}"`}
          </div>
        )}
      </div>

      <FloatingPortal
        isOpen={Boolean(activeMenuWs)}
        anchorRef={menuTriggerRef}
        anchorKey={menuWsId ?? undefined}
        onClose={closeMenu}
        align="right"
        width={176}
        offset={4}
        role="menu"
        className="rounded-md border border-zinc-800 bg-zinc-900 shadow-xl py-1 text-left text-xs"
      >
        {activeMenuWs && (
          <>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMenu();
                configure(activeMenuWs, 'general');
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-zinc-800 text-zinc-300 hover:text-white transition"
            >
              <Settings size={12} />
              <span>Configure workspace</span>
            </button>
            {workspaces.length > 1 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  setDeletingWs(activeMenuWs);
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-zinc-800 text-red-400 hover:text-red-300 transition"
              >
                <Trash2 size={12} />
                <span>Delete workspace</span>
              </button>
            )}
          </>
        )}
      </FloatingPortal>

      {deletingWs && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 overlay-backdrop-enter"
          onClick={(e) => e.target === e.currentTarget && setDeletingWs(null)}
        >
          <div className="w-96 rounded-md border border-zinc-800 bg-zinc-950 p-5 shadow-2xl space-y-4 overlay-modal-enter">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-red-400">Delete workspace</h3>
              <button type="button" onClick={() => setDeletingWs(null)} className="text-zinc-500 hover:text-zinc-300">
                <X size={15} />
              </button>
            </div>
            <p className="text-xs text-zinc-300 leading-relaxed">
              Delete <strong className="text-white">&quot;{deletingWs.name}&quot;</strong>? All collections,
              endpoints and environment variables inside will be permanently removed.
            </p>
            {deleteWsMutation.isError && (
              <p className="text-xs text-red-400">
                {(deleteWsMutation.error as Error)?.message || 'Failed to delete workspace'}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeletingWs(null)}
                className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-300 rounded-[3px] text-xs transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => deleteWsMutation.mutate(deletingWs.id)}
                disabled={deleteWsMutation.isPending}
                className="px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-[3px] text-xs font-medium transition disabled:opacity-50"
              >
                {deleteWsMutation.isPending ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
