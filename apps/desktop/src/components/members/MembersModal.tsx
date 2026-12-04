import React, { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import type {
  InvitationResponse,
  MemberResponse,
  Role,
  WorkspaceSummary,
} from '@api-lab/api-types';
import { X, UserPlus, Trash2, Copy, Check, Settings, Users, Save, KeyRound } from 'lucide-react';
import { Select } from '../common/Select';
import {
  getDefaultExpirationDate,
  getMinExpirationDate,
  buildCreateInvitationPayload,
  formatInvitationDateTime,
  getInvitationCodeState,
} from '../../utils/invitation';
import { validateInvitationToken, INVITATION_CODE_MAX_LENGTH } from '../../utils/workspaceJoin';
import { Avatar } from '../common/Avatar';

export const MembersModal: React.FC = () => {
  const queryClient = useQueryClient();
  const {
    membersModalOpen,
    setMembersModalOpen,
    membersModalTab,
    setMembersModalTab,
    activeWorkspaceId,
    activeWorkspaceRole,
    workspaces,
  } = useAppStore();

  const isAdmin = activeWorkspaceRole === 'admin';
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);

  // Workspace Name state
  const [workspaceName, setWorkspaceName] = useState(activeWorkspace?.name || '');
  const [nameSuccess, setNameSuccess] = useState(false);

  useEffect(() => {
    if (activeWorkspace) {
      setWorkspaceName(activeWorkspace.name);
    }
  }, [activeWorkspace?.name, membersModalOpen]);

  // Rename Workspace Mutation
  const renameMutation = useMutation({
    mutationFn: (newName: string) =>
      apiRequest<WorkspaceSummary>(`/workspaces/${activeWorkspaceId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: newName }),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<WorkspaceSummary[]>(['workspaces'], (prev) =>
        prev ? prev.map((w) => (w.id === updated.id ? { ...w, name: updated.name } : w)) : [updated]
      );
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      queryClient.invalidateQueries({ queryKey: ['auth_me'] });
      setNameSuccess(true);
      setTimeout(() => setNameSuccess(false), 2500);
    },
    onError: (err: any) => setErrorMsg(err.message),
  });

  // State for invitation creation
  const [inviteRole, setInviteRole] = useState<Role>('developer');
  const [neverExpires, setNeverExpires] = useState(false);
  const [expirationDate, setExpirationDate] = useState(() => getDefaultExpirationDate(7));
  const [customCode, setCustomCode] = useState('');
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);
  const [highlightInviteId, setHighlightInviteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Fetch members
  const { data: members = [] } = useQuery<MemberResponse[]>({
    queryKey: ['members', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest(`/workspaces/${activeWorkspaceId}/members`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId && membersModalOpen,
  });

  // Fetch pending invitations (Admin only)
  const { data: invitations = [] } = useQuery<InvitationResponse[]>({
    queryKey: ['invitations', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId && isAdmin
        ? apiRequest(`/workspaces/${activeWorkspaceId}/invitations`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId && membersModalOpen && isAdmin,
  });

  // Update member role
  const updateRoleMutation = useMutation({
    mutationFn: (payload: { memberId: string; role: Role }) =>
      apiRequest(`/workspaces/${activeWorkspaceId}/members/${payload.memberId}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: payload.role }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['members', activeWorkspaceId] });
    },
    onError: (err: any) => setErrorMsg(err.message),
  });

  // Remove member
  const removeMemberMutation = useMutation({
    mutationFn: (memberId: string) =>
      apiRequest(`/workspaces/${activeWorkspaceId}/members/${memberId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['members', activeWorkspaceId] });
    },
    onError: (err: any) => setErrorMsg(err.message),
  });

  // Generate invitation
  const inviteMutation = useMutation({
    mutationFn: () => {
      const payload = buildCreateInvitationPayload({
        role: inviteRole,
        neverExpires,
        expirationDate,
        code: customCode,
      });
      return apiRequest<InvitationResponse>(`/workspaces/${activeWorkspaceId}/invitations`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['invitations', activeWorkspaceId] });
      setErrorMsg(null);
      setCustomCode('');
      setHighlightInviteId(data.id);
      setTimeout(() => setHighlightInviteId(null), 2500);
    },
    onError: (err: any) => setErrorMsg(err.message),
  });

  // Revoke invitation
  const revokeInviteMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/workspaces/${activeWorkspaceId}/invitations/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invitations', activeWorkspaceId] });
    },
    onError: (err: any) => setErrorMsg(err.message),
  });

  if (!membersModalOpen) return null;

  const customCodeCheck = customCode.trim() ? validateInvitationToken(customCode) : null;
  const customCodeError = customCodeCheck && !customCodeCheck.valid ? customCodeCheck.error : null;
  const nowMs = Date.now();

  function copyInviteCode(id: string, code: string) {
    void navigator.clipboard.writeText(code);
    setCopiedInviteId(id);
    setTimeout(() => setCopiedInviteId((cur) => (cur === id ? null : cur)), 2000);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 overlay-backdrop-enter"
      onClick={() => setMembersModalOpen(false)}
    >
      <div
        className="w-[920px] max-w-[95vw] h-[640px] max-h-[92vh] bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl flex text-zinc-100 overflow-hidden overlay-modal-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Section nav */}
        <nav className="w-52 flex-shrink-0 border-r border-zinc-800/80 flex flex-col select-none">
          <div className="px-3 py-3 border-b border-zinc-800/80">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              Configure Workspace
            </div>
            <div className="text-xs font-medium text-zinc-200 truncate mt-0.5" title={activeWorkspace?.name}>
              {activeWorkspace?.name || 'Workspace'}
            </div>
          </div>
          <div className="py-1">
            <button
              type="button"
              onClick={() => setMembersModalTab('general')}
              className={`w-full h-8 flex items-center gap-2.5 px-3 text-xs text-left transition ${
                membersModalTab === 'general'
                  ? 'bg-zinc-900 text-zinc-100 font-medium'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50'
              }`}
            >
              <Settings size={13} />
              <span>General</span>
            </button>
            <button
              type="button"
              onClick={() => setMembersModalTab('members')}
              className={`w-full h-8 flex items-center gap-2.5 px-3 text-xs text-left transition ${
                membersModalTab === 'members'
                  ? 'bg-zinc-900 text-zinc-100 font-medium'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50'
              }`}
            >
              <Users size={13} />
              <span className="flex-1">Members & RBAC</span>
              {members.length > 0 && (
                <span className="text-[10px] font-mono text-zinc-500">{members.length}</span>
              )}
            </button>
          </div>
        </nav>

        <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Header */}
        <div className="h-11 flex items-center justify-between px-5 border-b border-zinc-800/80 flex-shrink-0">
          <div className="flex items-baseline gap-3 min-w-0">
            <h2 className="text-sm font-semibold text-zinc-100">
              {membersModalTab === 'general' ? 'General' : 'Members & RBAC'}
            </h2>
            <p className="text-xs text-zinc-500 truncate">
              {membersModalTab === 'general'
                ? 'Name and workspace-wide settings.'
                : 'Who can access this workspace, their roles, and invitation codes.'}
            </p>
          </div>
          <button
            onClick={() => setMembersModalOpen(false)}
            className="p-1 hover:bg-zinc-800 rounded text-zinc-400 hover:text-zinc-200"
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        {errorMsg && (
          <div className="mx-5 mt-3 p-2.5 bg-red-950/60 border border-red-800 rounded text-red-300 text-xs">
            {errorMsg}
          </div>
        )}

        {/* Tab Content */}
        {membersModalTab === 'general' && (
          <div className="px-5 py-4 space-y-4 overflow-y-auto flex-1 max-w-2xl">
            <div className="p-4 bg-zinc-950/70 border border-zinc-800 rounded-md space-y-3">
              <div>
                <label className="block text-xs font-semibold text-zinc-200 mb-1">
                  Workspace Name
                </label>
                <p className="text-[11px] text-zinc-400 mb-2 leading-relaxed">
                  {isAdmin
                    ? 'Rename this workspace across all synced collections and environments.'
                    : 'Only workspace admins can rename this workspace.'}
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={workspaceName}
                    disabled={!isAdmin || renameMutation.isPending}
                    onChange={(e) => setWorkspaceName(e.target.value)}
                    placeholder="e.g. Acme API Services"
                    className="flex-1 bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-primary disabled:opacity-50"
                  />
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => {
                        const trimmed = workspaceName.trim();
                        if (trimmed && trimmed !== activeWorkspace?.name) {
                          renameMutation.mutate(trimmed);
                        }
                      }}
                      disabled={
                        !workspaceName.trim() ||
                        workspaceName.trim() === activeWorkspace?.name ||
                        renameMutation.isPending
                      }
                      className="px-3.5 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white rounded text-xs font-medium flex items-center gap-1.5 transition flex-shrink-0"
                    >
                      {nameSuccess ? <Check size={13} className="text-emerald-400" /> : <Save size={13} />}
                      <span>{renameMutation.isPending ? 'Saving...' : nameSuccess ? 'Saved' : 'Save'}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="pt-2 border-t border-zinc-800/80 flex items-center justify-between text-[11px] text-zinc-400">
                <div className="flex items-center gap-2">
                  <span>Your Role:</span>
                  <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-mono capitalize border border-zinc-700/60 text-[10px]">
                    {activeWorkspaceRole}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                  <span>ID:</span>
                  <span>{activeWorkspaceId}</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {membersModalTab === 'members' && (
          <div className="py-4 space-y-6 overflow-y-auto flex-1">
            {/* Invitation codes (admin only) */}
            {isAdmin && (
              <section className="space-y-2">
                <div className="px-5 flex items-baseline gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                    <KeyRound size={12} /> Invitation codes
                  </span>
                  <span className="font-mono text-[11px] text-zinc-600">{invitations.length}</span>
                  <span className="text-[11px] text-zinc-500 truncate">
                    Each code works once. Share it with the person joining.
                  </span>
                </div>

                {/* Generate bar */}
                <form
                  className="mx-5 flex flex-wrap items-center gap-2 py-2 border-y border-zinc-800/80"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (customCodeError || inviteMutation.isPending) return;
                    inviteMutation.mutate();
                  }}
                >
                  <Select
                    value={inviteRole}
                    onChange={(val) => setInviteRole(val as Role)}
                    options={[
                      { value: 'developer', label: 'Role: Developer' },
                      { value: 'admin', label: 'Role: Admin' },
                    ]}
                    size="sm"
                    className="w-36"
                  />
                  <input
                    type="text"
                    value={customCode}
                    onChange={(e) => setCustomCode(e.target.value)}
                    maxLength={INVITATION_CODE_MAX_LENGTH}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="Custom code (optional, auto-generated if empty)"
                    aria-invalid={!!customCodeError}
                    title="8–64 letters, numbers, '-' or '_'. Case-sensitive."
                    className={`flex-1 min-w-[220px] px-2 py-1 bg-zinc-900 border rounded font-mono text-xs text-zinc-100 placeholder:font-sans placeholder-zinc-500 focus:outline-none ${
                      customCodeError ? 'border-red-700 focus:border-red-600' : 'border-zinc-800 focus:border-primary'
                    }`}
                  />
                  <label htmlFor="invite-expiration-date" className="text-xs text-zinc-400">
                    Active until
                  </label>
                  <input
                    id="invite-expiration-date"
                    type="date"
                    value={expirationDate}
                    onChange={(e) => setExpirationDate(e.target.value)}
                    disabled={neverExpires}
                    min={getMinExpirationDate()}
                    className="px-2 py-1 bg-zinc-900 border border-zinc-800 rounded text-xs text-zinc-200 focus:outline-none focus:border-zinc-600 disabled:opacity-40 disabled:cursor-not-allowed"
                  />
                  <label className="flex items-center gap-1.5 text-xs text-zinc-300 select-none cursor-pointer">
                    <input
                      type="checkbox"
                      checked={neverExpires}
                      onChange={(e) => setNeverExpires(e.target.checked)}
                      className="rounded border-zinc-700 bg-zinc-900 text-primary focus:ring-0 cursor-pointer"
                    />
                    <span>Never expires</span>
                  </label>
                  <button
                    type="submit"
                    disabled={inviteMutation.isPending || !!customCodeError}
                    className="ml-auto px-3 py-1 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white font-medium rounded text-xs flex items-center gap-1.5 transition"
                  >
                    <UserPlus size={13} />
                    <span>{inviteMutation.isPending ? 'Generating...' : 'Generate invitation code'}</span>
                  </button>
                </form>
                {customCodeError && (
                  <p className="px-5 text-[11px] text-red-400">{customCodeError}</p>
                )}

                {invitations.length === 0 ? (
                  <p className="px-5 py-3 text-xs text-zinc-500">
                    No invitation codes yet. Generate one above to invite someone.
                  </p>
                ) : (
                  <table className="w-full text-xs border-collapse table-fixed">
                    <thead>
                      <tr className="text-[10px] uppercase tracking-wider text-zinc-500">
                        <th className="text-left font-semibold py-1.5 pl-5 pr-3 border-b border-zinc-800/80">Code</th>
                        <th className="text-left font-semibold py-1.5 px-3 border-b border-zinc-800/80 w-24">Role</th>
                        <th className="text-left font-semibold py-1.5 px-3 border-b border-zinc-800/80 w-44">Generated</th>
                        <th className="text-left font-semibold py-1.5 px-3 border-b border-zinc-800/80 w-40">Active until</th>
                        <th className="text-left font-semibold py-1.5 px-3 border-b border-zinc-800/80 w-20">Status</th>
                        <th className="border-b border-zinc-800/80 w-20 pr-5" />
                      </tr>
                    </thead>
                    <tbody>
                      {invitations.map((inv) => {
                        const state = getInvitationCodeState(inv.expires_at, nowMs);
                        const expired = state === 'expired';
                        const copied = copiedInviteId === inv.id;
                        return (
                          <tr
                            key={inv.id}
                            className={`border-b border-zinc-800/50 transition-colors ${
                              highlightInviteId === inv.id ? 'bg-primary/10' : 'hover:bg-zinc-900/40'
                            }`}
                          >
                            <td className="py-1.5 pl-5 pr-3">
                              {inv.token ? (
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className={`font-mono text-[11px] truncate select-all ${
                                      expired ? 'text-zinc-500 line-through decoration-zinc-600' : 'text-zinc-100'
                                    }`}
                                    title={inv.token}
                                  >
                                    {inv.token}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => copyInviteCode(inv.id, inv.token as string)}
                                    title="Copy invitation code"
                                    className="flex-shrink-0 p-1 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800"
                                  >
                                    {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                                  </button>
                                </div>
                              ) : (
                                <span
                                  className="text-[11px] text-zinc-500 italic"
                                  title="This code was generated before codes were stored. Revoke it and generate a new one if you need to share it."
                                >
                                  Code not available
                                </span>
                              )}
                            </td>
                            <td className="py-1.5 px-3 text-zinc-300 capitalize">{inv.role}</td>
                            <td className="py-1.5 px-3 text-zinc-400">
                              <div className="truncate tabular-nums">{formatInvitationDateTime(inv.created_at)}</div>
                              {inv.inviter_name && (
                                <div className="text-[10px] text-zinc-500 truncate">by {inv.inviter_name}</div>
                              )}
                            </td>
                            <td className="py-1.5 px-3 text-zinc-400 tabular-nums">
                              {inv.expires_at ? formatInvitationDateTime(inv.expires_at) : 'Never'}
                            </td>
                            <td className="py-1.5 px-3">
                              <span
                                className={`inline-flex items-center gap-1.5 text-[11px] ${
                                  expired ? 'text-zinc-500' : 'text-emerald-400'
                                }`}
                              >
                                <span
                                  className={`w-1.5 h-1.5 rounded-full ${expired ? 'bg-zinc-600' : 'bg-emerald-400'}`}
                                />
                                {expired ? 'Expired' : 'Active'}
                              </span>
                            </td>
                            <td className="py-1.5 pr-5 text-right">
                              <button
                                type="button"
                                onClick={() => revokeInviteMutation.mutate(inv.id)}
                                disabled={revokeInviteMutation.isPending}
                                className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50"
                              >
                                {expired ? 'Delete' : 'Revoke'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </section>
            )}

            {/* Members table */}
            <section className="space-y-2">
              <div className="px-5 flex items-baseline gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                  <Users size={12} /> Active members
                </span>
                <span className="font-mono text-[11px] text-zinc-600">{members.length}</span>
              </div>
              <table className="w-full text-xs border-collapse table-fixed">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wider text-zinc-500">
                    <th className="text-left font-semibold py-1.5 pl-5 pr-3 border-b border-zinc-800/80">Name</th>
                    <th className="text-left font-semibold py-1.5 px-3 border-b border-zinc-800/80">Email</th>
                    <th className="text-left font-semibold py-1.5 px-3 border-b border-zinc-800/80 w-36">Role</th>
                    <th className="border-b border-zinc-800/80 w-12 pr-5" />
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.id} className="border-b border-zinc-800/50 hover:bg-zinc-900/40">
                      <td className="py-1.5 pl-5 pr-3">
                        <div className="flex items-center gap-2 min-w-0">
                          <Avatar avatar={m.avatar} name={m.name} size={22} />
                          <span className="font-medium text-zinc-200 truncate">{m.name}</span>
                        </div>
                      </td>
                      <td className="py-1.5 px-3 text-zinc-400 font-mono text-[11px] truncate">{m.email}</td>
                      <td className="py-1.5 px-3">
                        {isAdmin ? (
                          <Select
                            value={m.role}
                            onChange={(val) =>
                              updateRoleMutation.mutate({
                                memberId: m.id,
                                role: val as Role,
                              })
                            }
                            options={[
                              { value: 'developer', label: 'Developer' },
                              { value: 'admin', label: 'Admin' },
                            ]}
                            size="xs"
                            className="w-28"
                          />
                        ) : (
                          <span className="text-zinc-300 capitalize">{m.role}</span>
                        )}
                      </td>
                      <td className="py-1.5 pr-5 text-right">
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => removeMemberMutation.mutate(m.id)}
                            title="Remove member from workspace"
                            className="text-zinc-500 hover:text-red-400 p-1"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>
        )}
        </div>
      </div>
    </div>
  );
};
