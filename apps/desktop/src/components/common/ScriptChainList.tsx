import React from 'react';
import type { ScriptChainEntry } from '../../utils/scriptChain';

const SOURCE_LABEL = { collection: 'Collection', folder: 'Folder', request: 'Request' } as const;

interface ScriptChainListProps {
  /** Resolved chain, in run order. */
  chain: readonly ScriptChainEntry[];
  /** Rows to emphasise (e.g. "this level" in a settings dialog, the request in its editor). */
  isHighlighted?: (entry: ScriptChainEntry) => boolean;
  /** Marker text shown after a highlighted row's name. */
  highlightLabel?: string;
  /**
   * Checkbox per row (workflow nodes). Unchecked rows stay listed, dimmed, and keep their
   * place so the order is still readable.
   */
  checkable?: {
    disabledIds: readonly string[];
    onToggle: (entryId: string, enabled: boolean) => void;
  };
  className?: string;
}

/**
 * Read-only run order of a global-script chain: position, source type, name and priority.
 * Shared by the collection / folder settings dialogs, the request Scripts tab and the
 * workflow node Scripts tab.
 */
export const ScriptChainList: React.FC<ScriptChainListProps> = ({
  chain,
  isHighlighted,
  highlightLabel,
  checkable,
  className = '',
}) => {
  const disabled = new Set(checkable?.disabledIds ?? []);
  let position = 0;
  return (
    <ol className={`border border-zinc-800 rounded divide-y divide-zinc-800/80 font-mono text-[11px] ${className}`}>
      {chain.map((item) => {
        const own = isHighlighted?.(item) ?? false;
        const off = disabled.has(item.id);
        if (!off) position += 1;
        return (
          <li key={item.id} className={`flex items-center gap-2 px-2 py-1 ${own ? 'bg-zinc-900' : ''}`}>
            {checkable ? (
              <input
                type="checkbox"
                checked={!off}
                onChange={(e) => checkable.onToggle(item.id, e.target.checked)}
                aria-label={`Run ${SOURCE_LABEL[item.sourceType]} ${item.sourceName} script`}
                className="accent-primary flex-shrink-0"
              />
            ) : null}
            <span className="w-4 text-right text-zinc-500 tabular-nums">{off ? '–' : position}</span>
            <span className="w-16 text-zinc-500 font-sans">{SOURCE_LABEL[item.sourceType]}</span>
            <span className={`flex-1 truncate ${off ? 'text-zinc-600 line-through' : own ? 'text-zinc-100' : 'text-zinc-300'}`}>
              {item.sourceName}
              {own && highlightLabel && <span className="ml-1.5 font-sans text-[10px] text-primary">{highlightLabel}</span>}
            </span>
            <span className="text-zinc-400 tabular-nums">p {item.priority}</span>
          </li>
        );
      })}
    </ol>
  );
};
