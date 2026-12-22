import React, { useMemo, useState } from 'react';
import type { ImportedWarning, ImportSeverity } from '../../utils/importFiles';

const SEVERITIES: { id: ImportSeverity; label: string; tag: string; color: string }[] = [
  { id: 'lost', label: 'lost', tag: 'LOST', color: 'text-red-400' },
  { id: 'manual', label: 'need attention', tag: 'CHECK', color: 'text-amber-400' },
  { id: 'info', label: 'info', tag: 'INFO', color: 'text-zinc-400' },
];

/** Rows added at a time: a large file can have thousands of warnings. */
const PAGE = 200;

interface WarningListProps {
  warnings: ImportedWarning[];
  /** Shown when there is nothing to report. */
  emptyText: string;
  onOpenEndpoint?: (endpointId: string) => void;
  action?: React.ReactNode;
}

/** What an import or export changes or leaves out, most important first. */
export const WarningList: React.FC<WarningListProps> = ({ warnings, emptyText, onOpenEndpoint, action }) => {
  const [hidden, setHidden] = useState<ReadonlySet<ImportSeverity>>(new Set());
  const [limit, setLimit] = useState(PAGE);
  const groups = useMemo(
    () => SEVERITIES.map((severity) => ({ ...severity, items: warnings.filter((w) => w.severity === severity.id) })),
    [warnings]
  );
  const shown = groups.filter((g) => !hidden.has(g.id)).flatMap((g) => g.items.map((warning) => ({ warning, group: g })));

  const toggle = (id: ImportSeverity) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <div className="flex flex-col min-h-0 min-w-0 flex-1">
      <div className="h-8 flex items-center gap-1 px-2 border-b border-zinc-800 flex-shrink-0">
        {groups.map((group) => (
          <button
            key={group.id}
            type="button"
            aria-pressed={!hidden.has(group.id)}
            disabled={group.items.length === 0}
            onClick={() => toggle(group.id)}
            title={hidden.has(group.id) ? `Show: ${group.label}` : `Hide: ${group.label}`}
            className={`h-6 px-1.5 rounded-[3px] text-[11px] transition hover:bg-zinc-800 disabled:hover:bg-transparent ${
              group.items.length === 0 || hidden.has(group.id) ? 'text-zinc-500' : group.color
            } ${hidden.has(group.id) ? 'line-through' : ''}`}
          >
            <span className="font-mono">{group.items.length}</span> {group.label}
          </button>
        ))}
        <span className="flex-1" />
        {action}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto" tabIndex={0} aria-label="Notes">
        {warnings.length === 0 && <p className="px-3 py-3 text-xs text-zinc-400">{emptyText}</p>}
        <ul className="divide-y divide-zinc-800/80">
          {shown.slice(0, limit).map(({ warning, group }, i) => {
            const name = warning.path.join(' / ');
            const { endpointId } = warning;
            return (
              <li key={i} className="px-3 py-1.5 text-[11px] leading-relaxed flex gap-2">
                <span className={`w-9 flex-shrink-0 font-mono text-[10px] leading-[18px] ${group.color}`}>{group.tag}</span>
                <div className="min-w-0 flex-1 select-text">
                  {endpointId && onOpenEndpoint ? (
                    <button
                      type="button"
                      onClick={() => onOpenEndpoint(endpointId)}
                      className="block max-w-full truncate text-left text-zinc-100 underline decoration-zinc-600 underline-offset-2 hover:decoration-zinc-300"
                      title={`Open ${name}`}
                    >
                      {name}
                    </button>
                  ) : (
                    <div className="truncate text-zinc-200" title={name}>
                      {name}
                    </div>
                  )}
                  <div className="text-zinc-400 break-words">{warning.detail}</div>
                </div>
              </li>
            );
          })}
        </ul>
        {shown.length > limit && (
          <button
            type="button"
            onClick={() => setLimit((n) => n + PAGE)}
            className="w-full px-3 py-2 text-[11px] text-zinc-300 hover:bg-zinc-800 border-t border-zinc-800"
          >
            Show more ({shown.length - limit} left)
          </button>
        )}
      </div>
    </div>
  );
};
