import React, { useEffect, useReducer, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import {
  approvalHeading,
  approvalQueueReducer,
  formatApprovalArguments,
  secondsLeft,
} from '../../utils/mcpApproval';
import { resolveMcpApproval, subscribeMcpApprovals } from '../../utils/mcpRuntime';
import { logger } from '../../utils/logger';

/**
 * Asks the user to allow or deny a destructive MCP call. Mounted once at the app root;
 * calls that arrive together queue and are answered one at a time, oldest first.
 */
export const McpApprovalPrompt: React.FC = () => {
  const [queue, dispatch] = useReducer(approvalQueueReducer, []);
  const [now, setNow] = useState(() => Date.now());
  const [answering, setAnswering] = useState(false);

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let cancelled = false;
    void subscribeMcpApprovals(dispatch).then((stop) => {
      if (cancelled) stop();
      else unsubscribe = stop;
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const current = queue[0] ?? null;

  useEffect(() => {
    if (!current) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [current]);

  const answer = async (approved: boolean) => {
    if (!current || answering) return;
    const id = current.request.approval_id;
    setAnswering(true);
    try {
      await resolveMcpApproval(id, approved);
    } catch (error) {
      logger.error('mcp', 'could not answer an MCP approval', { error });
    } finally {
      dispatch({ type: 'removed', approvalId: id });
      setAnswering(false);
    }
  };

  useEffect(() => {
    if (!current) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        void answer(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!current) return null;

  const { request, description } = current;
  const rows = formatApprovalArguments(request.arguments);
  const remaining = secondsLeft(current, now);
  const waiting = queue.length - 1;

  return (
    <div className="fixed inset-0 z-[60] bg-black/75 flex items-center justify-center p-4 font-sans overlay-backdrop-enter">
      <div
        role="alertdialog"
        aria-labelledby="mcp-approval-title"
        aria-describedby="mcp-approval-summary"
        className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overlay-modal-enter"
      >
        <div className="flex items-center gap-2 px-4 h-10 border-b border-zinc-800/80">
          <ShieldAlert size={14} className="text-red-400" />
          <h3 id="mcp-approval-title" className="text-sm font-semibold text-zinc-100 truncate">
            {approvalHeading(request)}
          </h3>
          <span className="ml-auto text-[11px] text-zinc-500 tabular-nums flex-shrink-0">{remaining}s</span>
        </div>

        <div className="p-4 space-y-3 text-xs">
          <p id="mcp-approval-summary" className="text-zinc-200 leading-relaxed break-words">
            {description ? description.summary : 'Looking up what this removes…'}
          </p>
          {description?.details && description.details.length > 0 && (
            <ul className="space-y-0.5 text-[11px] text-zinc-400 list-disc pl-4">
              {description.details.map((d, i) => (
                <li key={i} className="break-words">
                  {d}
                </li>
              ))}
            </ul>
          )}
          <div className="border border-zinc-800 rounded divide-y divide-zinc-800/80 font-mono text-[11px]">
            <div className="flex items-center gap-2 px-2.5 h-7 text-zinc-400">
              <span className="text-zinc-500">tool</span>
              <span className="text-zinc-200 truncate">{request.tool}</span>
            </div>
            {rows.map(([key, value]) => (
              <div key={key} className="flex items-center gap-2 px-2.5 h-7 min-w-0">
                <span className="text-zinc-500 flex-shrink-0">{key}</span>
                <span className="text-zinc-300 truncate" title={value}>
                  {value}
                </span>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-zinc-500 leading-relaxed">
            Deleted items cannot be restored. No answer in time counts as Deny.
          </p>
        </div>

        <div className="flex items-center gap-2 px-4 py-3 border-t border-zinc-800/80">
          {waiting > 0 && <span className="text-[11px] text-zinc-500">{waiting} more waiting</span>}
          <button
            type="button"
            autoFocus
            disabled={answering}
            onClick={() => void answer(false)}
            className="ml-auto px-3 py-1.5 rounded text-xs text-zinc-300 hover:text-zinc-100 hover:bg-zinc-900 transition disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={answering}
            onClick={() => void answer(true)}
            className="px-3 py-1.5 rounded text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition disabled:opacity-50"
          >
            Allow delete
          </button>
        </div>
      </div>
    </div>
  );
};
