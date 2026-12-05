import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PresenceUser, WorkflowDefinition } from '@api-lab/api-types';
import { getWsBaseUrl } from '../api/client';
import { useAppStore } from '../store/useAppStore';
import {
  activityFromOps,
  buildCollabUrl,
  collabParticipantsToPresenceUsers,
  collabReconnectDelay,
  commitLocalChange,
  COLLAB_ACTIVITY_TTL_MS,
  COLLAB_CURSOR_INTERVAL_MS,
  COLLAB_FLUSH_INTERVAL_MS,
  COLLAB_PING_INTERVAL_MS,
  createCollabSyncState,
  decodeCollabMessage,
  EMPTY_COLLAB_PRESENCE,
  encodeCollabMessage,
  nextCollabBatchId,
  pruneStaleCursors,
  receiveRemoteOps,
  receiveSaved,
  receiveSnapshot,
  reducePresence,
  rejectBatch,
  resolveLocalActivity,
  sameActivity,
  type CollabActivity,
  type CollabClientMessage,
  type CollabParticipant,
  type CollabPresenceState,
  type CollabServerMessage,
  type CollabSyncState,
  type CursorPosition,
  type PendingBatch,
  type RemoteCursor,
} from '../utils/workflowCollab';
import { logger } from '../utils/logger.ts';

export type WorkflowCollabStatus = 'disabled' | 'connecting' | 'live' | 'offline';

export interface UseWorkflowCollabOptions {
  workflowId: string;
  /** Current editor definition; every change is diffed into ops and sent (throttled). */
  definition: WorkflowDefinition;
  getDefinition: () => WorkflowDefinition;
  /** Replaces the editor definition with the merged (remote + pending local) view. */
  applyRemoteDefinition: (definition: WorkflowDefinition) => void;
  /** Same normalisation the editor applies to loaded definitions. */
  normalizeDefinition: (definition: WorkflowDefinition) => WorkflowDefinition;
  /** Whether the editor holds unsaved local edits (adopted when we are alone in the room). */
  hasLocalDraft: () => boolean;
  /** Someone saved through the REST save path; `savedDefinition` is now persisted as `version`. */
  onRemoteSaved: (version: number, savedDefinition: WorkflowDefinition) => void;
  selectedNodeId: string | null;
  inspectorOpen: boolean;
  enabled?: boolean;
}

export interface WorkflowCollabHandle {
  status: WorkflowCollabStatus;
  mySessionId: string | null;
  participants: CollabParticipant[];
  cursors: RemoteCursor[];
  /** Other users with the workflow open, as presence users. */
  others: PresenceUser[];
  /** Report the local pointer in flow coordinates (null when it leaves the canvas). */
  reportPointer: (position: CursorPosition | null) => void;
}

/**
 * Connects the open workflow to its real-time collaboration room. All protocol and merge logic
 * lives in `utils/workflowCollab.ts`; this hook only wires sockets, timers and React state.
 */
export function useWorkflowCollab(options: UseWorkflowCollabOptions): WorkflowCollabHandle {
  const token = useAppStore((s) => s.token);
  const currentUserId = useAppStore((s) => s.user?.id ?? null);
  const enabled = (options.enabled ?? true) && Boolean(token);

  const optsRef = useRef(options);
  optsRef.current = options;

  const [status, setStatus] = useState<WorkflowCollabStatus>(enabled ? 'connecting' : 'disabled');
  const [presence, setPresence] = useState<CollabPresenceState>(EMPTY_COLLAB_PRESENCE);
  const [mySessionId, setMySessionId] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const sessionRef = useRef<string | null>(null);
  const syncRef = useRef<CollabSyncState | null>(null);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorLastSentRef = useRef(0);
  const cursorLatestRef = useRef<CursorPosition | null | undefined>(undefined);
  const opActivityRef = useRef<{ activity: CollabActivity | null; at: number }>({ activity: null, at: 0 });
  const activitySentRef = useRef<CollabActivity | null>(null);
  const activityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const send = useCallback((msg: CollabClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionRef.current) return false;
    try {
      ws.send(encodeCollabMessage(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const sendBatches = useCallback(
    (batches: PendingBatch[]) => {
      for (const b of batches) send({ type: 'ops', batch_id: b.batchId, ops: b.ops });
    },
    [send]
  );

  const publishActivity = useCallback(() => {
    const { selectedNodeId, inspectorOpen } = optsRef.current;
    const now = Date.now();
    const next = resolveLocalActivity({
      opActivity: opActivityRef.current.activity,
      opActivityAt: opActivityRef.current.at,
      now,
      selectedNodeId,
      inspectorOpen,
    });
    if (!sameActivity(next, activitySentRef.current) && send({ type: 'activity', activity: next })) {
      activitySentRef.current = next;
    }
  }, [send]);

  /** Diffs unsent local editor changes into a pending batch and sends it. */
  const flushLocal = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const sync = syncRef.current;
    if (!sync) return;
    const current = optsRef.current.getDefinition();
    if (current === sync.visible) return;
    const res = commitLocalChange(sync, current, nextCollabBatchId());
    syncRef.current = res.state;
    if (!res.batch) return;
    send({ type: 'ops', batch_id: res.batch.batchId, ops: res.batch.ops });
    const activity = activityFromOps(res.batch.ops);
    if (activity) {
      opActivityRef.current = { activity, at: Date.now() };
      publishActivity();
      if (activityTimerRef.current) clearTimeout(activityTimerRef.current);
      activityTimerRef.current = setTimeout(publishActivity, COLLAB_ACTIVITY_TTL_MS + 50);
    }
  }, [send, publishActivity]);

  /** Pushes the merged view into the editor when it differs from what the editor shows. */
  const publishVisible = useCallback(() => {
    const sync = syncRef.current;
    if (!sync) return;
    if (sync.visible !== optsRef.current.getDefinition()) {
      optsRef.current.applyRemoteDefinition(sync.visible);
    }
  }, []);

  const handleMessage = useCallback(
    (msg: CollabServerMessage) => {
      const now = Date.now();
      setPresence((prev) => reducePresence(prev, msg, sessionRef.current, now));
      switch (msg.type) {
        case 'welcome': {
          flushLocal();
          sessionRef.current = msg.session_id;
          setMySessionId(msg.session_id);
          const alone = msg.participants.every((p) => p.session_id === msg.session_id);
          const sync = syncRef.current ?? createCollabSyncState(optsRef.current.getDefinition());
          const res = receiveSnapshot(sync, optsRef.current.normalizeDefinition(msg.definition), msg.seq, {
            adoptLocal: alone && optsRef.current.hasLocalDraft(),
            batchId: nextCollabBatchId(),
          });
          syncRef.current = res.state;
          sendBatches(res.resend);
          publishVisible();
          activitySentRef.current = null;
          publishActivity();
          setStatus('live');
          return;
        }
        case 'snapshot': {
          flushLocal();
          if (!syncRef.current) return;
          const res = receiveSnapshot(
            syncRef.current,
            optsRef.current.normalizeDefinition(msg.definition),
            msg.seq,
            { adoptLocal: false, batchId: nextCollabBatchId() }
          );
          syncRef.current = res.state;
          sendBatches(res.resend);
          publishVisible();
          if (msg.reason === 'saved') {
            optsRef.current.onRemoteSaved(msg.version, res.state.confirmed);
          }
          return;
        }
        case 'ops': {
          flushLocal();
          if (!syncRef.current) return;
          const res = receiveRemoteOps(syncRef.current, msg, sessionRef.current);
          if (res.needsResync) {
            send({ type: 'resync' });
            return;
          }
          syncRef.current = res.state;
          publishVisible();
          return;
        }
        case 'rejected': {
          if (!syncRef.current) return;
          flushLocal();
          syncRef.current = rejectBatch(syncRef.current, msg.batch_id);
          publishVisible();
          return;
        }
        case 'saved': {
          flushLocal();
          if (!syncRef.current) return;
          const res = receiveSaved(syncRef.current, msg.seq);
          if (res.needsResync) {
            send({ type: 'resync' });
            return;
          }
          syncRef.current = res.state;
          optsRef.current.onRemoteSaved(msg.version, res.savedDefinition);
          return;
        }
        default:
          return;
      }
    },
    [flushLocal, publishVisible, publishActivity, sendBatches, send]
  );

  // Connection lifecycle with exponential backoff; every (re)connect resyncs from the welcome.
  useEffect(() => {
    if (!enabled || !token) {
      setStatus('disabled');
      return;
    }
    let disposed = false;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    syncRef.current = createCollabSyncState(optsRef.current.getDefinition());

    const connect = () => {
      if (disposed) return;
      setStatus('connecting');
      const ws = new WebSocket(buildCollabUrl(getWsBaseUrl(), options.workflowId, token));
      wsRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
      };
      ws.onmessage = (event) => {
        const msg = decodeCollabMessage(event.data);
        if (msg) handleMessage(msg);
      };
      ws.onclose = (event) => {
        if (!disposed) {
          logger.warn('collab', 'workflow collaboration socket closed, reconnecting', {
            code: event.code,
            reason: event.reason || undefined,
            wasClean: event.wasClean,
            attempt,
            workflowId: options.workflowId,
          });
        }
        if (wsRef.current === ws) {
          wsRef.current = null;
          sessionRef.current = null;
          setMySessionId(null);
          setPresence(EMPTY_COLLAB_PRESENCE);
        }
        if (disposed) return;
        setStatus('offline');
        reconnectTimer = setTimeout(connect, collabReconnectDelay(attempt++));
      };
      ws.onerror = () => ws.close();
    };

    connect();
    pingTimer = setInterval(() => {
      send({ type: 'ping' });
      setPresence((prev) => pruneStaleCursors(prev, Date.now()));
    }, COLLAB_PING_INTERVAL_MS);

    return () => {
      disposed = true;
      flushLocal();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      for (const t of [flushTimerRef, cursorTimerRef, activityTimerRef]) {
        if (t.current) clearTimeout(t.current);
        t.current = null;
      }
      const ws = wsRef.current;
      wsRef.current = null;
      sessionRef.current = null;
      ws?.close();
      syncRef.current = null;
      setPresence(EMPTY_COLLAB_PRESENCE);
      setMySessionId(null);
    };
  }, [enabled, token, options.workflowId, handleMessage, flushLocal, send]);

  // Throttled flush of local edits (drags emit at frame rate).
  useEffect(() => {
    const sync = syncRef.current;
    if (!sync || options.definition === sync.visible || flushTimerRef.current) return;
    flushTimerRef.current = setTimeout(flushLocal, COLLAB_FLUSH_INTERVAL_MS);
  }, [options.definition, flushLocal]);

  useEffect(() => {
    publishActivity();
  }, [options.selectedNodeId, options.inspectorOpen, publishActivity]);

  const reportPointer = useCallback(
    (position: CursorPosition | null) => {
      cursorLatestRef.current = position;
      const sendLatest = () => {
        cursorTimerRef.current = null;
        if (cursorLatestRef.current === undefined) return;
        cursorLastSentRef.current = Date.now();
        send({ type: 'cursor', position: cursorLatestRef.current });
        cursorLatestRef.current = undefined;
      };
      const wait = COLLAB_CURSOR_INTERVAL_MS - (Date.now() - cursorLastSentRef.current);
      if (position === null || wait <= 0) {
        if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
        sendLatest();
      } else if (!cursorTimerRef.current) {
        cursorTimerRef.current = setTimeout(sendLatest, wait);
      }
    },
    [send]
  );

  const cursors = useMemo(() => Object.values(presence.cursors), [presence.cursors]);
  const others = useMemo(
    () => collabParticipantsToPresenceUsers(presence.participants, currentUserId),
    [presence.participants, currentUserId]
  );

  return {
    status,
    mySessionId,
    participants: presence.participants,
    cursors,
    others,
    reportPointer,
  };
}
