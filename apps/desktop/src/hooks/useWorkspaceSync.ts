import { useEffect, useRef, useMemo, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAppStore } from '../store/useAppStore';
import { getWsBaseUrl } from '../api/client';
import { computeCurrentLocation } from '../utils/presence';
import { mergeNotificationEvent } from '../utils/notifications';
import { needsTwoFactorForWorkspace } from '../utils/twoFactor';
import type {
  WsSyncEvent,
  PresenceUser,
  NotificationItem,
  UserSummary,
  WorkspaceSummary,
  ServerTwoFactorConfig,
} from '@api-lab/api-types';
import { logger } from '../utils/logger.ts';
import { notifyMcpResourcesChanged } from '../utils/mcpRuntime';
import { syncEventChangesResources } from '../utils/mcpResources';

export function useWorkspaceSync() {
  const queryClient = useQueryClient();
  const token = useAppStore((s) => s.token);
  const workspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const currentUser = useAppStore((s) => s.user);
  const serverTwoFactor = useAppStore((s) => s.serverTwoFactor);
  const activeWorkspace = workspaces.find((w) => w.id === workspaceId);
  const blockedByTwoFactor = needsTwoFactorForWorkspace(
    currentUser,
    activeWorkspace,
    serverTwoFactor
  );
  const setOnlineUsers = useAppStore((s) => s.setOnlineUsers);
  const addOnlineUser = useAppStore((s) => s.addOnlineUser);
  const removeOnlineUser = useAppStore((s) => s.removeOnlineUser);

  const activeEndpoint = useAppStore((s) => s.activeEndpoint);
  const activeWorkflow = useAppStore((s) => s.activeWorkflow);
  const activeWorkbenchTabKind = useAppStore((s) => s.activeWorkbenchTabKind);
  const activeSystemTabId = useAppStore((s) => s.activeSystemTabId);
  const membersModalOpen = useAppStore((s) => s.membersModalOpen);
  const collectionSettingsModal = useAppStore((s) => s.collectionSettingsModal);
  const folderSettingsModal = useAppStore((s) => s.folderSettingsModal);

  const wsRef = useRef<WebSocket | null>(null);
  const debounceTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const debouncedInvalidate = useCallback(
    (queryKey: any[], delayMs = 300) => {
      const key = JSON.stringify(queryKey);
      const existing = debounceTimersRef.current.get(key);
      if (existing) {
        clearTimeout(existing);
      }
      const timer = setTimeout(() => {
        debounceTimersRef.current.delete(key);
        queryClient.invalidateQueries({ queryKey });
      }, delayMs);
      debounceTimersRef.current.set(key, timer);
    },
    [queryClient]
  );

  useEffect(() => {
    return () => {
      debounceTimersRef.current.forEach((t) => clearTimeout(t));
      debounceTimersRef.current.clear();
    };
  }, []);

  const currentLocation = useMemo(() => {
    return computeCurrentLocation({
      activeEndpoint,
      activeWorkflow,
      activeWorkbenchTabKind,
      activeSystemTabId,
      membersModalOpen,
      collectionSettingsModal,
      folderSettingsModal,
    });
  }, [
    activeEndpoint,
    activeWorkflow,
    activeWorkbenchTabKind,
    activeSystemTabId,
    membersModalOpen,
    collectionSettingsModal,
    folderSettingsModal,
  ]);

  const currentLocationRef = useRef(currentLocation);
  currentLocationRef.current = currentLocation;

  // Sync current location whenever view/endpoint changes
  useEffect(() => {
    if (currentUser?.id) {
      const existing = useAppStore.getState().onlineUsers.find((u) => u.user_id === currentUser.id);
      if (existing && JSON.stringify(existing.current_location) !== JSON.stringify(currentLocation)) {
        addOnlineUser({
          ...existing,
          current_location: currentLocation,
        });
      }
    }

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(
          JSON.stringify({
            type: 'presence_location',
            location: currentLocation,
          })
        );
      } catch {
        // ignore send errors
      }
    }
  }, [
    currentLocation,
    currentUser?.id,
    addOnlineUser,
  ]);

  // While gated by 2FA, the workspace socket is closed so remote policy changes
  // (e.g. an admin turning off `require_2fa`) would otherwise go unnoticed.
  // Periodically refresh auth/workspace metadata and also refresh on window focus.
  useEffect(() => {
    if (!token || !blockedByTwoFactor) return;
    const refreshPolicy = () => {
      queryClient.invalidateQueries({ queryKey: ['auth_me'] });
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      queryClient.invalidateQueries({ queryKey: ['workspace_overviews'] });
    };
    const interval = setInterval(refreshPolicy, 15_000);
    window.addEventListener('focus', refreshPolicy);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', refreshPolicy);
    };
  }, [token, blockedByTwoFactor, queryClient]);

  useEffect(() => {
    if (!token || !workspaceId || blockedByTwoFactor) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setOnlineUsers([]);
      return;
    }

    const MAX_RECONNECT_ATTEMPTS = 10;
    const SLOW_RECONNECT_PROBE_MS = 60_000;
    let isMounted = true;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let terminalClose = false;

    const scheduleReconnect = (delayMs: number) => {
      if (!isMounted || terminalClose) return;
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
      }
      reconnectTimeout = setTimeout(() => {
        reconnectTimeout = null;
        connect();
      }, delayMs);
    };

    function connect() {
      if (!isMounted || terminalClose) return;
      const wsBase = getWsBaseUrl();
      const url = `${wsBase}/workspaces/${workspaceId}/ws?token=${token}`;
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        logger.debug('sync', 'workspace sync socket connected', { workspaceId });
        try {
          ws.send(
            JSON.stringify({
              type: 'presence_location',
              location: currentLocationRef.current,
            })
          );
        } catch {
          // ignore send error
        }
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);

          // Presence messages
          if (data.type === 'presence_state' && Array.isArray(data.users)) {
            reconnectAttempts = 0;
            const users = (data.users as PresenceUser[]).map((u) => {
              if (currentUser?.id && u.user_id === currentUser.id && !u.current_location) {
                return { ...u, current_location: currentLocationRef.current };
              }
              return u;
            });
            setOnlineUsers(users);
            return;
          }
          if (data.type === 'presence_join' && data.user) {
            addOnlineUser(data.user);
            return;
          }
          if (data.type === 'presence_update' && data.user) {
            addOnlineUser(data.user);
            return;
          }
          if (data.type === 'presence_leave' && data.user_id) {
            removeOnlineUser(data.user_id);
            return;
          }

          if (data.type === 'notification') {
            if (data.notification && data.notification.id) {
              queryClient.setQueryData<NotificationItem[]>(['notifications'], (prev = []) =>
                mergeNotificationEvent(prev, data.notification as NotificationItem)
              );
            }
            debouncedInvalidate(['notifications'], 150);
            return;
          }

          const syncEvent: WsSyncEvent = data;
          if (syncEvent.workspace_id === workspaceId) {
            if (syncEventChangesResources(syncEvent.entity)) notifyMcpResourcesChanged();
            // Invalidate relevant TanStack queries (debounced to prevent render storms during batch imports)
            if (syncEvent.entity === 'workspace') {
              debouncedInvalidate(['workspaces'], 150);
              debouncedInvalidate(['auth_me'], 150);
            } else if (syncEvent.entity === 'collection' || syncEvent.entity === 'folder') {
              debouncedInvalidate(['collections', workspaceId], 300);
              debouncedInvalidate(['workspace_endpoints', workspaceId], 300);
            } else if (syncEvent.entity === 'endpoint') {
              debouncedInvalidate(['collections', workspaceId], 300);
              debouncedInvalidate(['endpoints'], 300);
              debouncedInvalidate(['workspace_endpoints', workspaceId], 300);
            } else if (syncEvent.entity === 'environment' || syncEvent.entity === 'variable') {
              debouncedInvalidate(['environments', workspaceId], 200);
              debouncedInvalidate(['variables'], 200);
            } else if (syncEvent.entity === 'member') {
              debouncedInvalidate(['members', workspaceId], 200);
            } else if (syncEvent.entity === 'saved_response') {
              queryClient.invalidateQueries({ queryKey: ['saved_response', syncEvent.entity_id] });
            } else if (syncEvent.entity === 'workflow') {
              debouncedInvalidate(['workflows', workspaceId], 200);
              debouncedInvalidate(['workflow', syncEvent.entity_id], 200);
            } else if (syncEvent.entity === 'workflow_file') {
              debouncedInvalidate(['workflows', workspaceId], 200);
              debouncedInvalidate(['workflow', syncEvent.entity_id], 200);
              debouncedInvalidate(['workflow_files', syncEvent.entity_id], 200);
            } else if (syncEvent.entity === 'workflow_run') {
              debouncedInvalidate(['workflows', workspaceId], 300);
              debouncedInvalidate(['workflow_runs', syncEvent.entity_id], 200);
            }
          }
        } catch {
          // ignore non-json
        }
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (isMounted) {
          // Definitive session/access revocation (4401): terminal, never retry.
          if (event.code === 4401) {
            terminalClose = true;
            queryClient.invalidateQueries({ queryKey: ['auth_me'] });
            queryClient.invalidateQueries({ queryKey: ['workspaces'] });
            queryClient.invalidateQueries({ queryKey: ['workspace_overviews'] });
            return;
          }
          // 2FA policy block (4403): refresh metadata; if access is already allowed again
          // (e.g. policy relaxed before the refresh observed blocked state), reconnect instead
          // of leaving the socket permanently closed.
          if (event.code === 4403) {
            void (async () => {
              try {
                await Promise.all([
                  queryClient.refetchQueries({ queryKey: ['auth_me'] }),
                  queryClient.refetchQueries({ queryKey: ['workspaces'] }),
                  queryClient.invalidateQueries({ queryKey: ['workspace_overviews'] }),
                ]);
              } catch {
                // Ignore refresh error; focus/online or slow retry can still recover.
              }
              if (!isMounted || terminalClose || wsRef.current) return;
              const latestMe = queryClient.getQueryData<{
                user: UserSummary;
                workspaces: WorkspaceSummary[];
                two_factor_config?: ServerTwoFactorConfig;
              }>(['auth_me', token]);
              const storeState = useAppStore.getState();
              const latestUser = latestMe?.user ?? storeState.user;
              const latestWorkspaces = latestMe?.workspaces ?? storeState.workspaces;
              const latestServer2fa = latestMe?.two_factor_config ?? storeState.serverTwoFactor;
              const latestWorkspace = latestWorkspaces.find((w) => w.id === workspaceId);
              const stillBlocked = needsTwoFactorForWorkspace(
                latestUser,
                latestWorkspace,
                latestServer2fa
              );
              if (!stillBlocked && latestWorkspace) {
                reconnectAttempts += 1;
                const delayMs =
                  reconnectAttempts > MAX_RECONNECT_ATTEMPTS
                    ? SLOW_RECONNECT_PROBE_MS
                    : Math.min(3000 * 2 ** (reconnectAttempts - 1), 30_000);
                logger.warn(
                  'sync',
                  `workspace sync 4403 cleared after metadata refresh; reconnecting in ${delayMs}ms`,
                  { workspaceId, attempt: reconnectAttempts }
                );
                scheduleReconnect(delayMs);
              }
            })();
            return;
          }
          // Transient closes (e.g. 1011 temporary server/DB error or network drop):
          // use bounded exponential backoff, then fall back to a slower periodic probe
          // so recovery does not depend solely on focus/online events.
          reconnectAttempts += 1;
          const delayMs =
            reconnectAttempts > MAX_RECONNECT_ATTEMPTS
              ? SLOW_RECONNECT_PROBE_MS
              : Math.min(3000 * 2 ** (reconnectAttempts - 1), 30_000);
          logger.warn('sync', `workspace sync socket closed, reconnecting in ${delayMs}ms`, {
            code: event.code,
            reason: event.reason || undefined,
            wasClean: event.wasClean,
            attempt: reconnectAttempts,
            slowProbe: reconnectAttempts > MAX_RECONNECT_ATTEMPTS,
            workspaceId,
          });
          scheduleReconnect(delayMs);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    const handleResume = () => {
      if (!isMounted || terminalClose || wsRef.current) return;
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
      reconnectAttempts = 0;
      connect();
    };

    window.addEventListener('focus', handleResume);
    window.addEventListener('online', handleResume);
    connect();

    return () => {
      isMounted = false;
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('online', handleResume);
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [token, workspaceId, blockedByTwoFactor, queryClient, currentUser?.id, setOnlineUsers, addOnlineUser, removeOnlineUser]);
}
