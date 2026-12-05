import React, { useState, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Endpoint, Workflow } from '@api-lab/api-types';
import { apiRequest, notifyApiError } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { Avatar } from '../common/Avatar';
import { FloatingPortal } from '../common/FloatingPortal';
import {
  sortPresenceUsers,
  filterOtherPresenceUsers,
  getAvatarStackPreview,
  formatUserLocation,
  resolvePresenceTabTarget,
  type PresenceTabTarget,
} from '../../utils/presence';

export const OnlineUsersPopover: React.FC = () => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const onlineUsers = useAppStore((s) => s.onlineUsers);
  const currentUser = useAppStore((s) => s.user);
  const queryClient = useQueryClient();

  const openPeerTab = async (target: PresenceTabTarget) => {
    setOpen(false);
    const state = useAppStore.getState();
    try {
      if (target.kind === 'endpoint') {
        // Reuse an already-open tab so local drafts stay intact
        const existing = state.openEndpoints.find((e) => e.id === target.id);
        const endpoint =
          existing ??
          (await queryClient.fetchQuery<Endpoint>({
            queryKey: ['endpoint', target.id],
            queryFn: () => apiRequest<Endpoint>(`/endpoints/${target.id}`),
            staleTime: 10_000,
          }));
        useAppStore.getState().openEndpoint(endpoint);
      } else {
        const existing = state.openWorkflows.find((w) => w.id === target.id);
        const workflow =
          existing ??
          (await queryClient.fetchQuery<Workflow>({
            queryKey: ['workflow', target.id],
            queryFn: () => apiRequest<Workflow>(`/workflows/${target.id}`),
            staleTime: 10_000,
          }));
        useAppStore.getState().openWorkflow(workflow);
      }
    } catch (err) {
      console.error('Failed to open peer tab:', err);
      notifyApiError(err);
    }
  };

  const otherUsers = filterOtherPresenceUsers(onlineUsers, currentUser?.id);
  const sortedUsers = sortPresenceUsers(onlineUsers, currentUser?.id);
  const { visible, overflowCount } = getAvatarStackPreview(otherUsers, 3);

  if (otherUsers.length === 0) {
    return null;
  }

  return (
    <div ref={containerRef} className="relative flex items-center">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex items-center -space-x-1.5 p-1 rounded hover:bg-zinc-800/60 transition group focus:outline-none"
        title="View people in workspace"
        aria-label="View people in workspace"
      >
        {visible.map((user) => (
          <Avatar
            key={user.user_id}
            avatar={user.avatar}
            name={user.name}
            size={20}
            className="ring-1 ring-zinc-950 group-hover:border-zinc-500"
          />
        ))}

        {overflowCount > 0 && (
          <span className="flex items-center justify-center w-5 h-5 rounded-full bg-zinc-800 text-[10px] font-mono font-medium text-zinc-300 ring-1 ring-zinc-950 border border-zinc-700/60">
            +{overflowCount}
          </span>
        )}
      </button>

      <FloatingPortal
        isOpen={open}
        anchorRef={triggerRef}
        ignoreRefs={[containerRef]}
        onClose={() => setOpen(false)}
        align="right"
        width={304}
        offset={6}
        maxHeight={360}
        className="flex flex-col rounded-md border border-zinc-800 bg-zinc-900 shadow-xl py-1.5 select-none overflow-hidden"
      >
        <div className="px-3 py-1.5 border-b border-zinc-800/80 flex items-center justify-between flex-shrink-0">
          <span className="text-[11px] font-medium text-zinc-400 uppercase tracking-wider">
            People in the workspace
          </span>
          <span className="text-[10px] font-mono text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 px-1.5 py-0.2 rounded">
            {onlineUsers.length} online
          </span>
        </div>

        <div className="flex-1 min-h-0 max-h-72 overflow-y-auto divide-y divide-zinc-800/40">
          {sortedUsers.map((user) => {
            const isSelf = user.user_id === currentUser?.id;
            const loc = formatUserLocation(user.current_location);
            const target = isSelf ? null : resolvePresenceTabTarget(user.current_location);

            return (
              <div
                key={user.user_id}
                role={target ? 'button' : undefined}
                tabIndex={target ? 0 : undefined}
                title={target ? `Open ${loc.label}` : undefined}
                onClick={target ? () => void openPeerTab(target) : undefined}
                onKeyDown={
                  target
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void openPeerTab(target);
                        }
                      }
                    : undefined
                }
                className={`px-3 py-2 flex items-start gap-2.5 hover:bg-zinc-800/50 transition focus:outline-none focus-visible:bg-zinc-800/50 ${
                  target ? 'cursor-pointer' : ''
                }`}
              >
                <div className="pt-0.5">
                  <Avatar
                    avatar={user.avatar}
                    name={user.name}
                    size={24}
                    showPresenceIndicator
                    isOnline
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5 truncate">
                      <span className="text-xs font-medium text-zinc-200 truncate">
                        {user.name}
                      </span>
                      {isSelf && (
                        <span className="text-[10px] text-zinc-400 font-normal">
                          (You)
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-[10px] text-zinc-500 truncate">
                    {user.email}
                  </div>

                  <div className="mt-1 flex items-center gap-1.5 overflow-hidden">
                    {loc.badge && (
                      <span
                        className={`px-1 py-0.2 rounded text-[9px] font-mono font-medium border flex-shrink-0 ${loc.badgeClass}`}
                      >
                        {loc.badge}
                      </span>
                    )}
                    <span
                      className="text-[10px] font-mono text-zinc-400 truncate"
                      title={loc.label}
                    >
                      {loc.label}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </FloatingPortal>
    </div>
  );
};
