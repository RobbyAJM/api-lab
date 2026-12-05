import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { gridMove } from '../../../utils/avatarEngine';

/** Small "reset" affordance shown next to a changed field. */
export const FieldReset: React.FC<{ onClick: () => void; label?: string }> = ({ onClick, label = 'Reset' }) => (
  <button
    type="button"
    onClick={onClick}
    title={label}
    aria-label={label}
    className="h-5 px-1 inline-flex items-center gap-1 rounded-[3px] text-[10px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition"
  >
    <RotateCcw size={10} />
  </button>
);

export const FieldLabel: React.FC<{ label: string; value?: React.ReactNode; onReset?: () => void }> = ({
  label,
  value,
  onReset,
}) => (
  <div className="flex items-center justify-between h-5 text-[11px] text-zinc-400">
    <span>{label}</span>
    <span className="flex items-center gap-1">
      {value !== undefined && <span className="font-mono tabular-nums text-zinc-300">{value}</span>}
      {onReset && <FieldReset onClick={onReset} />}
    </span>
  </div>
);

/**
 * A range slider whose drag commits as one undo step: `onChange` gets a
 * coalesce key that is new per gesture.
 */
export const RangeField: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  format?: (v: number) => string;
  isSet: boolean;
  onChange: (value: number, coalesceKey: string) => void;
  onReset: () => void;
}> = ({ label, value, min, max, step = 1, format = String, isSet, onChange, onReset }) => {
  const gesture = useRef(0);
  const keyBase = useRef(`${label}-${Math.random().toString(36).slice(2)}`);
  return (
    <div className="space-y-1">
      <FieldLabel label={label} value={format(value)} onReset={isSet ? onReset : undefined} />
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onPointerDown={() => (gesture.current += 1)}
        onKeyDown={() => (gesture.current += 1)}
        onChange={(e) => onChange(Number(e.target.value), `${keyBase.current}:${gesture.current}`)}
        className="w-full h-1 bg-zinc-800 rounded appearance-none cursor-pointer accent-primary"
      />
    </div>
  );
};

/** Flush segmented control. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex h-6 border border-zinc-800 rounded-[3px] overflow-hidden">
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={`flex-1 px-2 text-[11px] transition border-r border-zinc-800 last:border-r-0 ${
              active ? 'bg-zinc-800 text-zinc-100 font-medium' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** Renders children only once scrolled into view: keeps style chunks and thumbnails lazy. */
export const WhenVisible: React.FC<{ className?: string; children: React.ReactNode; placeholder?: React.ReactNode }> = ({
  className,
  children,
  placeholder = null,
}) => {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '120px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);
  return (
    <span ref={ref} className={className}>
      {visible ? children : placeholder}
    </span>
  );
};

/** Neutral checkerboard behind transparent avatars. */
export const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundColor: 'rgb(var(--color-zinc-900))',
  backgroundImage:
    'conic-gradient(rgb(var(--color-zinc-800)) 25%, transparent 0 50%, rgb(var(--color-zinc-800)) 0 75%, transparent 0)',
  backgroundSize: '24px 24px',
};

/**
 * Roving focus for a grid of tiles: one tab stop, arrow keys / Home / End move
 * between tiles. `onMove` runs after focus moves (radio groups select there).
 */
export function useRovingGrid({
  count,
  columns,
  activeIndex,
  onMove,
}: {
  count: number;
  columns: number;
  /** The tile that should own the tab stop (selected, or drawn by the seed). */
  activeIndex: number;
  onMove?: (index: number) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const [focusIndex, setFocusIndex] = useState(Math.max(0, activeIndex));

  useEffect(() => {
    if (activeIndex >= 0) setFocusIndex(activeIndex);
  }, [activeIndex]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const next = gridMove(focusIndex, e.key, count, columns);
      if (next === null) return;
      e.preventDefault();
      setFocusIndex(next);
      const el = refs.current[next];
      el?.focus();
      el?.scrollIntoView({ block: 'nearest' });
      if (next !== focusIndex || e.key === 'Home' || e.key === 'End') onMove?.(next);
    },
    [focusIndex, count, columns, onMove]
  );

  const tileProps = (index: number) => ({
    ref: (el: HTMLButtonElement | null) => {
      refs.current[index] = el;
    },
    tabIndex: index === Math.min(focusIndex, count - 1) ? 0 : -1,
    onFocus: () => setFocusIndex(index),
  });

  return { onKeyDown, tileProps };
}
