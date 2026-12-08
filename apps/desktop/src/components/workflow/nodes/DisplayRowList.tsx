import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { WorkflowDisplayRow } from '../../../utils/workflowExpressions';

interface DisplayRowListProps {
  rows: WorkflowDisplayRow[];
  error?: string;
  /** Wrap long values (node `display_wrap`); otherwise values are cut with an ellipsis. */
  wrap: boolean;
}

/** Compact `label : value` list of a Custom Display node, one copy button per row. */
export const DisplayRowList: React.FC<DisplayRowListProps> = ({ rows, error, wrap }) => {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copyRow = (e: React.MouseEvent, index: number, value: string) => {
    e.stopPropagation();
    navigator.clipboard
      ?.writeText(value)
      .then(() => {
        setCopiedIndex(index);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopiedIndex(null), 1200);
      })
      .catch(() => {});
  };

  return (
    <div className="text-[11px]">
      {rows.length === 0 && !error && (
        <div className="py-1 text-zinc-500">
          No rows. Call <span className="font-mono text-zinc-400">pm.workflow.display.show(label, value)</span>.
        </div>
      )}

      {rows.length > 0 && (
        <div className="divide-y divide-zinc-800/70">
          {rows.map((row, index) => {
            const muted = row.kind === 'null' || row.kind === 'undefined';
            return (
              <div
                key={index}
                className="group grid grid-cols-[minmax(56px,38%)_minmax(0,1fr)_16px] items-start gap-x-2 py-1"
              >
                <span className="text-zinc-400 truncate" title={row.label}>
                  {row.label || ' '}
                </span>
                <span
                  className={`font-mono ${muted ? 'text-zinc-500 italic' : 'text-zinc-100'} ${
                    wrap ? 'whitespace-pre-wrap break-all' : 'truncate'
                  }`}
                  title={wrap ? undefined : row.value}
                >
                  {row.value === '' ? ' ' : row.value}
                </span>
                <button
                  type="button"
                  onClick={(e) => copyRow(e, index, row.value)}
                  className="nodrag h-4 w-4 flex items-center justify-center text-zinc-500 hover:text-zinc-100 opacity-60 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                  title={`Copy ${row.label || 'value'}`}
                  aria-label={`Copy ${row.label || 'value'}`}
                >
                  {copiedIndex === index ? (
                    <Check size={11} className="text-emerald-400" />
                  ) : (
                    <Copy size={11} />
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className={`font-mono text-[10px] text-red-400 break-words ${
            rows.length > 0 ? 'mt-1 pt-1 border-t border-zinc-800/70' : 'py-1'
          }`}
        >
          {error}
        </div>
      )}
    </div>
  );
};
