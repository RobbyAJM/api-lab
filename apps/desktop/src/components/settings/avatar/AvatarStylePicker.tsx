import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Clock, Search, X } from 'lucide-react';
import { FloatingPortal } from '../../common/FloatingPortal';
import { AvatarImage } from '../../common/Avatar';
import {
  AVATAR_STYLE_CATALOG,
  type AvatarStyleCategory,
  type AvatarStyleInfo,
} from '../../../utils/avatarStyleCatalog';
import { CHECKERBOARD_STYLE, WhenVisible } from './AvatarControls';

const CATEGORIES: AvatarStyleCategory[] = ['Minimalist', 'Characters', 'Scenes'];
const RECENT_KEY = 'api_lab_recent_avatar_styles';
const RECENT_LIMIT = 4;

export function loadRecentStyles(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberRecentStyle(id: string): void {
  try {
    const next = [id, ...loadRecentStyles().filter((s) => s !== id)].slice(0, RECENT_LIMIT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // storage unavailable: recents are a nicety
  }
}

const StyleThumb: React.FC<{ id: string; size: number }> = ({ id, size }) => (
  <WhenVisible
    className="flex-shrink-0 rounded-full overflow-hidden"
    placeholder={<span className="block rounded-full bg-zinc-800" style={{ width: size, height: size }} />}
  >
    <span className="block rounded-full overflow-hidden" style={{ ...CHECKERBOARD_STYLE, width: size, height: size }}>
      <AvatarImage config={{ style: id, options: { seed: 'Felix' } }} className="w-full h-full" />
    </span>
  </WhenVisible>
);

export const AvatarStylePicker: React.FC<{
  value: string;
  onChange: (id: string) => void;
}> = ({ value, onChange }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<AvatarStyleCategory | 'All'>('All');
  const [highlight, setHighlight] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [recent, setRecent] = useState<string[]>(loadRecentStyles);

  const current = AVATAR_STYLE_CATALOG.find((s) => s.id === value) ?? AVATAR_STYLE_CATALOG[0];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return AVATAR_STYLE_CATALOG.filter(
      (s) =>
        (category === 'All' || s.category === category) &&
        (!q ||
          s.label.toLowerCase().includes(q) ||
          s.id.includes(q) ||
          (s.creator ?? '').toLowerCase().includes(q) ||
          (s.license ?? '').toLowerCase().includes(q))
    );
  }, [query, category]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of AVATAR_STYLE_CATALOG) c[s.category] = (c[s.category] ?? 0) + 1;
    return c;
  }, []);

  // Flat, ordered rows (recent first, then by category) for keyboard navigation.
  const groups = useMemo(() => {
    const out: { title: string; recent?: boolean; items: AvatarStyleInfo[] }[] = [];
    if (!query && category === 'All') {
      const rec = recent
        .map((id) => AVATAR_STYLE_CATALOG.find((s) => s.id === id))
        .filter((s): s is AvatarStyleInfo => !!s);
      if (rec.length > 0) out.push({ title: 'Recent', recent: true, items: rec });
    }
    for (const cat of CATEGORIES) {
      const items = filtered.filter((s) => s.category === cat);
      if (items.length > 0) out.push({ title: cat, items });
    }
    return out;
  }, [filtered, recent, query, category]);

  const flat = useMemo(() => groups.flatMap((g) => g.items.map((s) => ({ s, key: `${g.title}:${s.id}` }))), [groups]);

  useEffect(() => {
    if (!open) return;
    setRecent(loadRecentStyles());
    const idx = flat.findIndex((r) => r.s.id === value);
    setHighlight(Math.max(0, idx));
    const t = setTimeout(() => {
      searchRef.current?.focus();
      listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'center' });
    }, 30);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => setHighlight(0), [query, category]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${highlight}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  const pick = (id: string) => {
    rememberRecentStyle(id);
    onChange(id);
    setOpen(false);
    setQuery('');
  };

  let index = -1;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="h-full flex items-center gap-2 pl-3 pr-2 min-w-[220px] border-r border-zinc-800/80 hover:bg-zinc-900 transition text-left"
      >
        <StyleThumb id={current.id} size={24} />
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-semibold text-zinc-100 truncate leading-tight">{current.label}</span>
          <span className="block text-[10px] text-zinc-500 truncate leading-tight">
            {[current.creator, current.license].filter(Boolean).join(' · ')}
          </span>
        </span>
        <ChevronDown size={13} className={`text-zinc-500 transition ${open ? 'rotate-180' : ''}`} />
      </button>

      <FloatingPortal
        isOpen={open}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        width={380}
        maxHeight={520}
        offset={2}
        role="dialog"
        ariaLabel="Avatar styles"
        className="flex flex-col bg-zinc-900 border border-zinc-700 rounded-[4px] shadow-xl overflow-hidden"
      >
        <div className="p-2 space-y-2 border-b border-zinc-800 flex-shrink-0">
          <div className="flex items-center gap-2 h-7 px-2 bg-zinc-950 border border-zinc-800 rounded-[3px] focus-within:border-zinc-600">
            <Search size={13} className="text-zinc-500" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlight((h) => Math.min(flat.length - 1, h + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlight((h) => Math.max(0, h - 1));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  const row = flat[highlight];
                  if (row) pick(row.s.id);
                }
              }}
              placeholder={`Search ${AVATAR_STYLE_CATALOG.length} styles`}
              className="flex-1 bg-transparent text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} className="text-zinc-500 hover:text-zinc-200" aria-label="Clear search">
                <X size={12} />
              </button>
            )}
          </div>
          <div className="flex gap-1">
            {(['All', ...CATEGORIES] as const).map((c) => {
              const active = c === category;
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCategory(c)}
                  aria-pressed={active}
                  className={`h-6 px-2 rounded-[3px] border text-[11px] transition flex items-center gap-1.5 ${
                    active
                      ? 'border-zinc-600 bg-zinc-800 text-zinc-100'
                      : 'border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60'
                  }`}
                >
                  {c}
                  {c !== 'All' && <span className="font-mono tabular-nums text-zinc-500">{counts[c]}</span>}
                </button>
              );
            })}
          </div>
        </div>

        <div ref={listRef} role="listbox" aria-label="Avatar styles" className="flex-1 min-h-0 overflow-y-auto py-1">
          {flat.length === 0 && <div className="p-4 text-center text-xs text-zinc-500">No styles match “{query}”.</div>}
          {groups.map((g) => (
            <div key={g.title}>
              <div className="h-6 px-3 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                {g.recent && <Clock size={10} />}
                {g.title}
              </div>
              {g.items.map((s) => {
                index += 1;
                const i = index;
                const isCurrent = s.id === value;
                const isHi = i === highlight;
                return (
                  <button
                    key={`${g.title}:${s.id}`}
                    type="button"
                    role="option"
                    aria-selected={isCurrent}
                    data-index={i}
                    onMouseMove={() => setHighlight(i)}
                    onClick={() => pick(s.id)}
                    className={`w-full h-9 flex items-center gap-2.5 px-3 text-left transition ${
                      isHi ? 'bg-zinc-800' : ''
                    }`}
                  >
                    <StyleThumb id={s.id} size={24} />
                    <span className={`flex-1 truncate text-xs ${isCurrent ? 'text-zinc-100 font-medium' : 'text-zinc-300'}`}>
                      {s.label}
                    </span>
                    <span className="text-[10px] font-mono text-zinc-500 truncate max-w-[120px]">{s.license}</span>
                    <span className="w-3 flex-shrink-0">{isCurrent && <Check size={12} className="text-primary" />}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </FloatingPortal>
    </>
  );
};
