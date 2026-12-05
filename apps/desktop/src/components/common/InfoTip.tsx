import React, { useId, useState } from 'react';
import { Info } from 'lucide-react';

interface InfoTipProps {
  /** Accessible name of the trigger, e.g. "About local values". */
  label: string;
  children: React.ReactNode;
  /** Horizontal anchor of the popover relative to the icon. */
  align?: 'start' | 'end';
  size?: number;
}

/**
 * Small ⓘ trigger that explains a control or column. Opens on hover and on
 * keyboard focus, closes on Esc, blur and mouse leave.
 */
export const InfoTip: React.FC<InfoTipProps> = ({ label, children, align = 'start', size = 11 }) => {
  const [open, setOpen] = useState(false);
  const id = useId();

  return (
    <span
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false);
        }}
        className="inline-flex items-center justify-center rounded-[3px] p-0.5 text-zinc-500 hover:text-zinc-300 focus:outline-none focus-visible:text-zinc-200 focus-visible:ring-1 focus-visible:ring-zinc-600"
      >
        <Info size={size} />
      </button>
      {open && (
        <span
          id={id}
          role="tooltip"
          className={`absolute top-full mt-1.5 z-30 w-72 rounded-[3px] border border-zinc-800 bg-zinc-900 px-3 py-2 text-[11px] font-normal normal-case tracking-normal leading-relaxed text-zinc-300 ${
            align === 'end' ? 'right-0' : 'left-0'
          }`}
        >
          {children}
        </span>
      )}
    </span>
  );
};
