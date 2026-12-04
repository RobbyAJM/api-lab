import React, { useMemo } from 'react';
import { useViewport } from '@xyflow/react';
import type { WorkflowNode } from '@api-lab/api-types';
import {
  collabColorForUser,
  flowToContainerPoint,
  formatCollabActivity,
  type CollabParticipant,
  type RemoteCursor,
} from '../../utils/workflowCollab';

interface WorkflowCollabCursorsProps {
  cursors: RemoteCursor[];
  participants: CollabParticipant[];
  nodes: WorkflowNode[];
}

/**
 * Remote collaborators' pointers. Positions arrive in flow coordinates and are projected through
 * the local viewport, so they stay pinned to the same canvas spot while this user pans/zooms.
 * Must render inside the ReactFlowProvider, positioned over the canvas container.
 */
export const WorkflowCollabCursors: React.FC<WorkflowCollabCursorsProps> = React.memo(
  ({ cursors, participants, nodes }) => {
    const viewport = useViewport();
    const bySession = useMemo(() => {
      const map = new Map<string, CollabParticipant>();
      for (const p of participants) map.set(p.session_id, p);
      return map;
    }, [participants]);

    if (cursors.length === 0) return null;

    return (
      <div className="absolute inset-0 pointer-events-none overflow-hidden z-[5]" aria-hidden="true">
        {cursors.map((cursor) => {
          const participant = bySession.get(cursor.sessionId);
          if (!participant) return null;
          const point = flowToContainerPoint(cursor.position, viewport);
          const color = collabColorForUser(participant.user_id);
          const activity = formatCollabActivity(participant.activity, nodes);
          return (
            <div
              key={cursor.sessionId}
              className="absolute left-0 top-0 transition-transform duration-75 ease-linear will-change-transform"
              style={{ transform: `translate(${point.x}px, ${point.y}px)` }}
            >
              <svg width="14" height="16" viewBox="0 0 14 16" className="block">
                <path
                  d="M1 1 L1 13.5 L4.6 10.4 L7.2 15 L9.2 14 L6.7 9.5 L11.5 9.5 Z"
                  fill={color}
                  stroke="rgb(var(--color-zinc-950))"
                  strokeWidth="1"
                  strokeLinejoin="round"
                />
              </svg>
              <div
                className="absolute left-3 top-3.5 flex items-center gap-1 px-1.5 py-px rounded-[3px] text-[10px] font-medium leading-4 whitespace-nowrap text-zinc-950"
                style={{ backgroundColor: color }}
              >
                <span>{participant.name}</span>
                {activity && <span className="font-mono opacity-80">· {activity}</span>}
              </div>
            </div>
          );
        })}
      </div>
    );
  }
);
WorkflowCollabCursors.displayName = 'WorkflowCollabCursors';
