import React, { useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import { getAllShortcuts, groupShortcuts } from '../../utils/shortcuts';

interface ShortcutsListProps {
  /** Show the filter input above the list. */
  filterable?: boolean;
  /** Focus the filter input on mount (e.g. when opened from the keyboard). */
  autoFocusFilter?: boolean;
}

/**
 * Single source of truth for rendering keyboard shortcuts. Used by both the
 * Keyboard Shortcuts modal (Ctrl+/) and Settings → Shortcuts so they never drift.
 */
export const ShortcutsList: React.FC<ShortcutsListProps> = ({ filterable = true, autoFocusFilter = false }) => {
  const [query, setQuery] = useState('');
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
  const groups = useMemo(() => groupShortcuts(getAllShortcuts(), query), [query]);

  return (
    <div className="space-y-4">
      {filterable && (
        <div className="relative flex items-center">
          <Search size={12} className="absolute left-2.5 text-zinc-500 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by action or keys (e.g. ctrl+k)"
            autoFocus={autoFocusFilter}
            className="w-full bg-zinc-900 border border-zinc-800 rounded-[3px] pl-7 pr-7 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2 text-zinc-500 hover:text-zinc-300"
              title="Clear filter"
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {groups.length === 0 ? (
        <div className="py-8 text-center text-xs text-zinc-500 select-none">
          No shortcuts match &quot;{query}&quot;
        </div>
      ) : (
        groups.map((group) => (
          <div key={group.category} className="space-y-1.5">
            <span className="text-[11px] font-semibold text-zinc-400 uppercase tracking-wider block select-none">
              {group.category}
            </span>
            <div className="bg-zinc-900/70 border border-zinc-800/80 rounded-md divide-y divide-zinc-800/60">
              {group.items.map((sc) => (
                <div key={sc.id} className="flex items-center justify-between gap-4 px-3 py-2 text-xs">
                  <span className="text-zinc-300">{sc.description}</span>
                  <kbd className="font-mono text-[11px] font-semibold px-2 py-0.5 bg-zinc-800 border border-zinc-700/80 rounded text-zinc-200 shadow-sm flex-shrink-0 select-none">
                    {isMac ? sc.macKeyLabel : sc.keyLabel}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
};
