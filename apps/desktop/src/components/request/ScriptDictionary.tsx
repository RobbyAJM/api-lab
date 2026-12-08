import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, Check, Copy, Search, X } from 'lucide-react';
import {
  SCRIPT_DICTIONARY_SHORTCUT_LABEL,
  SCRIPT_PHASES,
  SCRIPT_PHASE_LABELS,
  SCRIPT_PROTOCOLS,
  SCRIPT_PROTOCOL_LABELS,
  filterScriptDictionary,
  formatScriptPhases,
  formatScriptProtocols,
  isScriptDictionaryShortcut,
  scriptDictionaryShortcutAction,
  scriptDictionaryEntryToMarkdown,
  scriptDictionarySectionToMarkdown,
  scriptDictionaryToMarkdown,
  type ScriptDictionaryEntry,
  type ScriptDictionarySection,
  type ScriptPhase,
  type ScriptProtocol,
} from '../../utils/scriptDictionary';
import { tokenizeJsLine, type JsSyntaxToken } from '../../utils/jsHighlight';

/** Fired when a dictionary opens so other instances (split editors) close theirs. */
const OPEN_EVENT = 'api-lab:script-dictionary-open';

const TOKEN_CLASS: Partial<Record<JsSyntaxToken['type'], string>> = {
  keyword: 'text-secondary',
  global: 'text-cyan-400',
  string: 'text-emerald-300',
  comment: 'text-zinc-500 italic',
  number: 'text-amber-400',
  boolean: 'text-orange-400',
  operator: 'text-pink-400',
  delimiter: 'text-zinc-400',
};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API unavailable (permissions / insecure context): fall back to a hidden textarea.
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

const CodeBlock: React.FC<{ code: string }> = ({ code }) => (
  // Scrolls as one block; lines never get their own scroller.
  <pre className="mt-1.5 overflow-x-auto bg-zinc-950 border border-zinc-800/80 rounded-[3px] px-2 py-1.5 font-mono text-[11px] leading-[1.55] text-zinc-200 select-text cursor-text">
    <code>
      {code.split('\n').map((line, i) => (
        <React.Fragment key={i}>
          {i > 0 && '\n'}
          {tokenizeJsLine(line).map((t, j) => (
            <span key={j} className={TOKEN_CLASS[t.type]}>
              {t.text}
            </span>
          ))}
        </React.Fragment>
      ))}
    </code>
  </pre>
);

interface CopyButtonProps {
  label: string;
  copied: boolean;
  onCopy: () => void;
  showLabel?: boolean;
}

const CopyButton: React.FC<CopyButtonProps> = ({ label, copied, onCopy, showLabel }) => (
  <button
    type="button"
    onClick={onCopy}
    title={label}
    aria-label={label}
    className="flex items-center gap-1 px-1.5 py-0.5 rounded-[3px] text-[10px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors select-none flex-shrink-0"
  >
    {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
    {showLabel && <span>{copied ? 'Copied' : label}</span>}
  </button>
);

interface SegmentedProps<T extends string> {
  value: T | 'all';
  options: readonly T[];
  labels: Record<T, string>;
  onChange: (next: T | 'all') => void;
  ariaLabel: string;
}

function Segmented<T extends string>({ value, options, labels, onChange, ariaLabel }: SegmentedProps<T>) {
  const all: Array<T | 'all'> = ['all', ...options];
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex items-center border border-zinc-800 rounded-[3px] overflow-hidden select-none">
      {all.map((opt) => (
        <button
          key={opt}
          type="button"
          role="radio"
          aria-checked={value === opt}
          onClick={() => onChange(opt)}
          className={`px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap border-r border-zinc-800 last:border-r-0 transition-colors ${
            value === opt ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
          }`}
        >
          {opt === 'all' ? 'All' : labels[opt as T]}
        </button>
      ))}
    </div>
  );
}

interface EntryRowProps {
  entry: ScriptDictionaryEntry;
  copied: boolean;
  onCopy: () => void;
}

const EntryRow: React.FC<EntryRowProps> = ({ entry, copied, onCopy }) => (
  <article className="px-3 py-2 border-t border-zinc-800/70">
    <div className="flex items-start gap-2">
      <h4
        className={`flex-1 min-w-0 break-words ${
          entry.kind === 'recipe' ? 'text-xs font-semibold text-zinc-100' : 'font-mono text-[11.5px] text-zinc-100'
        }`}
      >
        {entry.signature}
      </h4>
      <CopyButton label="Copy entry" copied={copied} onCopy={onCopy} />
    </div>
    <p className="mt-0.5 text-[10px] text-zinc-500">
      {formatScriptPhases(entry.phases)}
      <span className="mx-1 text-zinc-700">|</span>
      {formatScriptProtocols(entry.protocols)}
    </p>
    <p className="mt-1 text-[11.5px] leading-snug text-zinc-300">{entry.description}</p>
    <CodeBlock code={entry.example} />
  </article>
);

interface SectionBlockProps {
  section: ScriptDictionarySection;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}

const SectionBlock: React.FC<SectionBlockProps> = ({ section, copiedKey, onCopy }) => (
  <section className="border-b border-zinc-800">
    <header className="sticky top-0 z-[1] flex items-center gap-2 px-3 h-7 bg-zinc-900 border-b border-zinc-800/70">
      <h3 className="flex-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">{section.title}</h3>
      <CopyButton
        label="Copy section"
        showLabel
        copied={copiedKey === `section:${section.id}`}
        onCopy={() => onCopy(`section:${section.id}`, scriptDictionarySectionToMarkdown(section))}
      />
    </header>
    <div className="px-3 py-1.5">
      <p className="text-[11.5px] leading-snug text-zinc-400">{section.description}</p>
      {section.notes && section.notes.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {section.notes.map((note) => (
            <li key={note} className="text-[11.5px] leading-snug text-zinc-300">
              {note}
            </li>
          ))}
        </ul>
      )}
    </div>
    {section.entries.map((entry) => (
      <EntryRow
        key={entry.id}
        entry={entry}
        copied={copiedKey === `entry:${entry.id}`}
        onCopy={() => onCopy(`entry:${entry.id}`, scriptDictionaryEntryToMarkdown(entry))}
      />
    ))}
  </section>
);

export interface ScriptDictionaryPanelProps {
  onClose: () => void;
  phase: ScriptPhase | 'all';
  onPhaseChange: (phase: ScriptPhase | 'all') => void;
  protocol: ScriptProtocol | 'all';
  onProtocolChange: (protocol: ScriptProtocol | 'all') => void;
  query: string;
  onQueryChange: (query: string) => void;
}

/** Non-modal side panel docked to the right edge: the editor stays usable while it is open. */
export const ScriptDictionaryPanel = React.forwardRef<HTMLElement, ScriptDictionaryPanelProps>(
  ({ onClose, phase, onPhaseChange, protocol, onProtocolChange, query, onQueryChange }, ref) => {
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const timer = useRef<number | undefined>(undefined);
    const searchRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
      searchRef.current?.focus();
      return () => window.clearTimeout(timer.current);
    }, []);

    const sections = useMemo(
      () => filterScriptDictionary({ query, phase, protocol }),
      [query, phase, protocol]
    );
    const entryCount = sections.reduce((n, s) => n + s.entries.length, 0);

    const handleCopy = useCallback((key: string, text: string) => {
      void copyText(text).then((ok) => {
        if (!ok) return;
        setCopiedKey(key);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopiedKey(null), 1400);
      });
    }, []);

    return (
      <aside
        ref={ref}
        role="complementary"
        aria-label="Script Dictionary"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
        className="fixed top-0 right-0 bottom-0 z-50 w-[460px] max-w-[92vw] flex flex-col bg-zinc-900 border-l border-zinc-800 text-zinc-200 select-text"
      >
        <div className="flex items-center gap-2 px-3 h-9 border-b border-zinc-800 select-none flex-shrink-0">
          <BookOpen size={13} className="text-zinc-400" />
          <h2 className="text-xs font-semibold text-zinc-100">Script Dictionary</h2>
          <span className="text-[10px] text-zinc-500">{entryCount} entries</span>
          <div className="ml-auto flex items-center gap-1">
            <CopyButton
              label="Copy all as Markdown"
              showLabel
              copied={copiedKey === 'all'}
              onCopy={() => handleCopy('all', scriptDictionaryToMarkdown())}
            />
            <button
              type="button"
              onClick={onClose}
              title="Close (Esc)"
              aria-label="Close Script Dictionary"
              className="p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
            >
              <X size={13} />
            </button>
          </div>
        </div>

        <div className="px-3 py-2 space-y-1.5 border-b border-zinc-800 flex-shrink-0">
          <label className="flex items-center gap-1.5 h-7 px-2 bg-zinc-950 border border-zinc-800 rounded-[3px] focus-within:border-zinc-600">
            <Search size={12} className="text-zinc-500 flex-shrink-0" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Filter: upsert, json, priority..."
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent text-xs text-zinc-100 placeholder:text-zinc-600 outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => onQueryChange('')}
                aria-label="Clear filter"
                className="text-zinc-500 hover:text-zinc-200"
              >
                <X size={11} />
              </button>
            )}
          </label>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Segmented
              ariaLabel="Filter by phase"
              value={phase}
              options={SCRIPT_PHASES}
              labels={SCRIPT_PHASE_LABELS}
              onChange={onPhaseChange}
            />
            <Segmented
              ariaLabel="Filter by protocol"
              value={protocol}
              options={SCRIPT_PROTOCOLS}
              labels={SCRIPT_PROTOCOL_LABELS}
              onChange={onProtocolChange}
            />
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
          {sections.length === 0 ? (
            <p className="px-3 py-4 text-xs text-zinc-500">No entries match these filters.</p>
          ) : (
            sections.map((section) => (
              <SectionBlock key={section.id} section={section} copiedKey={copiedKey} onCopy={handleCopy} />
            ))
          )}
        </div>
      </aside>
    );
  }
);
ScriptDictionaryPanel.displayName = 'ScriptDictionaryPanel';

export interface ScriptDictionaryButtonProps {
  /** Pre-selects the protocol filter. */
  protocol?: ScriptProtocol;
  className?: string;
}

/**
 * "Dictionary" button plus its side panel. F1 toggles the panel while focus is inside the
 * script editor that hosts the button (or inside the panel itself).
 */
export const ScriptDictionaryButton: React.FC<ScriptDictionaryButtonProps> = ({ protocol, className }) => {
  const instanceId = useId();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<ScriptPhase | 'all'>('all');
  const [protocolFilter, setProtocolFilter] = useState<ScriptProtocol | 'all'>(protocol ?? 'all');
  const [query, setQuery] = useState('');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (protocol) setProtocolFilter(protocol);
  }, [protocol]);

  useEffect(() => {
    const onOtherOpen = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== instanceId) setOpen(false);
    };
    window.addEventListener(OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOtherOpen);
  }, [instanceId]);

  useEffect(() => {
    if (open) window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: instanceId }));
  }, [open, instanceId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isScriptDictionaryShortcut(e)) return;
      const button = buttonRef.current;
      if (!button || button.offsetParent === null) return;
      const scope = button.closest('[data-script-dictionary-scope]') ?? button.parentElement?.parentElement;
      const active = document.activeElement;
      const inScope = !!active && !!scope?.contains(active);
      const inPanel = !!active && !!panelRef.current?.contains(active);
      const action = scriptDictionaryShortcutAction({ inScope, inPanel });
      if (!action) return;
      e.preventDefault();
      if (action === 'close-and-refocus') {
        // Same path as Escape: the search field unmounts, so focus goes back to the button.
        setOpen(false);
        button.focus();
      } else {
        setOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-pressed={open}
        title={`Script Dictionary (${SCRIPT_DICTIONARY_SHORTCUT_LABEL})`}
        className={`flex items-center gap-1.5 px-2 py-1 rounded-[3px] text-xs font-medium transition-colors select-none ${
          open ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60'
        } ${className ?? ''}`}
      >
        <BookOpen size={12} />
        <span>Dictionary</span>
        <kbd className="font-mono text-[10px] text-zinc-500">{SCRIPT_DICTIONARY_SHORTCUT_LABEL}</kbd>
      </button>
      {open &&
        createPortal(
          <ScriptDictionaryPanel
            ref={panelRef}
            onClose={close}
            phase={phase}
            onPhaseChange={setPhase}
            protocol={protocolFilter}
            onProtocolChange={setProtocolFilter}
            query={query}
            onQueryChange={setQuery}
          />,
          document.body
        )}
    </>
  );
};
