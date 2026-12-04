import React, { useEffect, useRef, useState } from 'react';
import { validateItemRename } from '../../utils/sidebarTree';

interface InlineRenameInputProps {
  initialValue: string;
  /** Called with the validated, trimmed name when it actually changed. */
  onCommit: (name: string) => void;
  /** Called on Esc, or when the committed name is unchanged. */
  onCancel: () => void;
  isPending?: boolean;
  className?: string;
}

/**
 * Inline rename field for sidebar rows. Enter or blur commits, Esc cancels.
 * Empty names are rejected inline (the field stays open with an error).
 */
export const InlineRenameInput: React.FC<InlineRenameInputProps> = ({
  initialValue,
  onCommit,
  onCancel,
  isPending = false,
  className = '',
}) => {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const commit = () => {
    if (settledRef.current || isPending) return;
    const result = validateItemRename(value, initialValue);
    if (!result.ok) {
      setError(result.error);
      inputRef.current?.focus();
      return;
    }
    settledRef.current = true;
    if (result.changed) onCommit(result.name);
    else onCancel();
  };

  const cancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel();
  };

  return (
    <div className="flex flex-col flex-1 min-w-0" onClick={(e) => e.stopPropagation()}>
      <input
        ref={inputRef}
        type="text"
        value={value}
        aria-label="Rename"
        aria-invalid={Boolean(error)}
        disabled={isPending}
        onChange={(e) => {
          setValue(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
          }
        }}
        onBlur={() => {
          // Blur commits; an invalid (empty) name on blur just cancels.
          if (settledRef.current) return;
          const result = validateItemRename(value, initialValue);
          if (result.ok) commit();
          else cancel();
        }}
        className={`w-full min-w-0 bg-zinc-950 border rounded px-1.5 py-0.5 text-xs text-zinc-100 focus:outline-none ${
          error ? 'border-red-500/70' : 'border-zinc-700 focus:border-primary/60'
        } ${className}`}
      />
      {error && <span className="text-[10px] text-red-400 font-mono pt-0.5">{error}</span>}
    </div>
  );
};
