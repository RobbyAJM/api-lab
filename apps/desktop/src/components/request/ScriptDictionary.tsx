import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, Check, Copy, Search, X } from 'lucide-react';
import {
  getScriptDictionary,
  SCRIPT_DICTIONARY_SHORTCUT_LABEL,
  SCRIPT_PROTOCOLS,
  SCRIPT_PROTOCOL_LABELS,
  filterScriptDictionary,
  formatScriptScope,
  isScriptDictionaryShortcut,
  scriptDictionaryEntryLabel,
  scriptDictionaryShortcutAction,
  scriptDictionaryEntryToMarkdown,
  scriptDictionarySectionToMarkdown,
  scriptDictionaryToMarkdown,
  type ScriptDictionaryEntry,
  type ScriptDictionarySection,
  type ScriptProtocol,
} from '../../utils/scriptDictionary';
import { tokenizeJsLine, type JsSyntaxToken } from '../../utils/jsHighlight';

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

const STEP_NOTE = /^\d+\.\s/;
const entryAnchor = (id: string) => `script-dictionary-${id}`;

type CopyStatus = 'copied' | 'failed' | undefined;

async function copyText(text: string, host: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API unavailable: hidden textarea fallback. It goes inside the open modal dialog,
    // because everything outside it is inert and cannot take focus or a selection.
    const previous = document.activeElement as HTMLElement | null;
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    host.appendChild(area);
    area.focus();
    area.select();
    const ok = document.activeElement === area && document.execCommand('copy');
    area.remove();
    previous?.focus();
    return ok;
  }
}

const CodeBlock: React.FC<{ code: string }> = ({ code }) => (
  // Scrolls as one block; lines never get their own scroller.
  <pre className="mt-2 overflow-x-auto bg-zinc-900 border border-zinc-800/80 rounded-[3px] px-3 py-2 font-mono text-[12px] leading-[1.6] text-zinc-200 select-text cursor-text">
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
  status: CopyStatus;
  onCopy: () => void;
}

const CopyButton: React.FC<CopyButtonProps> = ({ label, status, onCopy }) => {
  const text = status === 'failed' ? `${label} failed` : status === 'copied' ? 'Copied' : label;
  return (
    <button
      type="button"
      onClick={onCopy}
      title={text}
      aria-label={text}
      className="flex items-center p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors select-none flex-shrink-0"
    >
      {status === 'copied' ? (
        <Check size={12} className="text-emerald-400" />
      ) : status === 'failed' ? (
        <X size={12} className="text-red-400" />
      ) : (
        <Copy size={12} />
      )}
    </button>
  );
};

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
          className={`px-2 h-6 text-[11px] font-medium whitespace-nowrap border-r border-zinc-800 last:border-r-0 transition-colors ${
            value === opt ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
          }`}
        >
          {opt === 'all' ? 'All' : labels[opt as T]}
        </button>
      ))}
    </div>
  );
}

/** "Priority: higher runs first" renders the label before the first colon in bold for skimming. */
const Note: React.FC<{ text: string }> = ({ text }) => {
  const m = /^([^:]{1,24}):\s(.*)$/s.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      <span className="font-medium text-zinc-100">{m[1]}:</span> {m[2]}
    </>
  );
};

const Notes: React.FC<{ notes: readonly string[] }> = ({ notes }) => {
  const steps = notes.filter((n) => STEP_NOTE.test(n));
  const rest = notes.filter((n) => !STEP_NOTE.test(n));
  return (
    <div className="mt-4 space-y-4 text-[13px] leading-relaxed text-zinc-300">
      {steps.length > 0 && (
        <ol className="list-decimal pl-5 space-y-1 marker:text-zinc-500">
          {steps.map((n) => (
            <li key={n}>
              <Note text={n.replace(STEP_NOTE, '')} />
            </li>
          ))}
        </ol>
      )}
      {rest.length > 0 && (
        <div>
          {steps.length > 0 && <h3 className="mb-1.5 text-[13px] font-semibold text-zinc-100">Good to know</h3>}
          <ul className="list-disc pl-5 space-y-1 marker:text-zinc-600">
            {rest.map((n) => (
              <li key={n}>
                <Note text={n} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};

interface EntryRowProps {
  entry: ScriptDictionaryEntry;
  copyStatus: CopyStatus;
  onCopy: () => void;
}

const EntryRow: React.FC<EntryRowProps> = ({ entry, copyStatus, onCopy }) => {
  const scope = formatScriptScope(entry);
  return (
    // tabIndex -1: index links move focus here so the next Tab continues inside this entry.
    <article
      id={entryAnchor(entry.id)}
      tabIndex={-1}
      className="py-4 border-t border-zinc-800/70 scroll-mt-2 outline-none focus-visible:ring-1 focus-visible:ring-primary/60 rounded-[3px]"
    >
      <div className="flex items-baseline gap-2">
        <h3
          className={`flex-1 min-w-0 break-words ${
            entry.kind === 'recipe' ? 'text-[13px] font-semibold text-zinc-100' : 'font-mono text-[12.5px] text-zinc-100'
          }`}
        >
          {entry.signature}
        </h3>
        {scope && <span className="text-[11px] text-zinc-500 whitespace-nowrap">{scope}</span>}
        <CopyButton label="Copy entry" status={copyStatus} onCopy={onCopy} />
      </div>
      <p className="mt-1 text-[13px] leading-relaxed text-zinc-400">{entry.description}</p>
      <CodeBlock code={entry.example} />
    </article>
  );
};

const MethodIndex: React.FC<{ entries: readonly ScriptDictionaryEntry[] }> = ({ entries }) => (
  <nav aria-label="Methods" className="mt-5 mb-2">
    <ul className="columns-2 lg:columns-3 gap-x-6 text-[12px] leading-6">
      {entries.map((e) => (
        <li key={e.id} className="break-inside-avoid">
          <a
            href={`#${entryAnchor(e.id)}`}
            onClick={(ev) => {
              ev.preventDefault();
              const target = document.getElementById(entryAnchor(e.id));
              target?.scrollIntoView({ block: 'start' });
              target?.focus({ preventScroll: true });
            }}
            className={`break-words text-primary hover:underline ${e.kind === 'recipe' ? '' : 'font-mono'}`}
          >
            {scriptDictionaryEntryLabel(e)}
          </a>
        </li>
      ))}
    </ul>
  </nav>
);

interface SectionViewProps {
  section: ScriptDictionarySection;
  copyStatus: (key: string) => CopyStatus;
  onCopy: (key: string, text: string) => void;
  /** Topic page (intro, notes, method index) rather than a search result group. */
  full: boolean;
}

const SectionView: React.FC<SectionViewProps> = ({ section, copyStatus, onCopy, full }) => (
  <section className={full ? '' : 'mb-6'}>
    <header className="flex items-center gap-2">
      <h2 className={`flex-1 font-semibold text-zinc-100 ${full ? 'text-lg' : 'text-sm'}`}>{section.title}</h2>
      <CopyButton
        label="Copy section"
        status={copyStatus(`section:${section.id}`)}
        onCopy={() => onCopy(`section:${section.id}`, scriptDictionarySectionToMarkdown(section))}
      />
    </header>
    {full && <p className="mt-1 text-[13px] leading-relaxed text-zinc-400">{section.description}</p>}
    {section.notes && section.notes.length > 0 && (full || section.entries.length === 0) && <Notes notes={section.notes} />}
    {full && section.entries.length > 1 && <MethodIndex entries={section.entries} />}
    {section.entries.map((entry) => (
      <EntryRow
        key={entry.id}
        entry={entry}
        copyStatus={copyStatus(`entry:${entry.id}`)}
        onCopy={() => onCopy(`entry:${entry.id}`, scriptDictionaryEntryToMarkdown(entry))}
      />
    ))}
  </section>
);

export interface ScriptDictionaryDialogProps {
  dialogRef: React.RefObject<HTMLDialogElement>;
  onClose: () => void;
  topic: string;
  onTopicChange: (topic: string) => void;
  protocol: ScriptProtocol | 'all';
  onProtocolChange: (protocol: ScriptProtocol | 'all') => void;
  query: string;
  onQueryChange: (query: string) => void;
}

/** Modal reference: a topic sidebar plus one topic page, or search results across every topic. */
export const ScriptDictionaryDialog: React.FC<ScriptDictionaryDialogProps> = ({
  dialogRef,
  onClose,
  topic,
  onTopicChange,
  protocol,
  onProtocolChange,
  query,
  onQueryChange,
}) => {
  const [copy, setCopy] = useState<{ key: string; status: 'copied' | 'failed' } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    searchRef.current?.focus();
    return () => {
      window.clearTimeout(timer.current);
      if (dialog?.open) dialog.close();
    };
  }, [dialogRef]);

  const topics = useMemo(() => filterScriptDictionary({ protocol }), [protocol]);
  const results = useMemo(() => (query.trim() ? filterScriptDictionary({ query, protocol }) : null), [query, protocol]);
  const current = topics.find((s) => s.id === topic) ?? topics[0];
  const resultCount = results?.reduce((n, s) => n + s.entries.length, 0) ?? 0;

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [current?.id, results === null]);

  const handleCopy = useCallback(
    (key: string, text: string) => {
      const host = dialogRef.current ?? document.body;
      void copyText(text, host).then((ok) => {
        setCopy({ key, status: ok ? 'copied' : 'failed' });
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopy(null), 1400);
      });
    },
    [dialogRef]
  );
  const copyStatus = useCallback((key: string): CopyStatus => (copy?.key === key ? copy.status : undefined), [copy]);

  return (
    <dialog
      ref={dialogRef}
      aria-label="Script Dictionary"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          // Handle Escape here (not the native cancel) so React state stays the source of truth.
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        // Press, not click: a selection drag released over the backdrop would fire click on the dialog.
        if (e.target === e.currentTarget) onClose();
      }}
      className="p-0 m-auto w-[min(960px,92vw)] h-[min(720px,85vh)] bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl text-zinc-200 select-text backdrop:bg-black/75 overlay-modal-enter"
    >
      <div className="flex flex-col h-full">
        <div className="flex items-center gap-3 px-4 h-12 border-b border-zinc-800 select-none flex-shrink-0">
          <BookOpen size={14} className="text-zinc-400 flex-shrink-0" />
          <h1 className="text-sm font-semibold text-zinc-100 whitespace-nowrap">Script Dictionary</h1>
          <label className="flex items-center gap-1.5 flex-1 max-w-sm h-7 px-2 bg-zinc-900 border border-zinc-800 rounded-[3px] focus-within:border-zinc-600">
            <Search size={12} className="text-zinc-500 flex-shrink-0" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Search: upsert, json, priority..."
              aria-label="Search the dictionary"
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent text-xs text-zinc-100 placeholder:text-zinc-600 outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => onQueryChange('')}
                aria-label="Clear search"
                className="text-zinc-500 hover:text-zinc-200"
              >
                <X size={11} />
              </button>
            )}
          </label>
          <Segmented
            ariaLabel="Filter by protocol"
            value={protocol}
            options={SCRIPT_PROTOCOLS}
            labels={SCRIPT_PROTOCOL_LABELS}
            onChange={onProtocolChange}
          />
          <div className="ml-auto flex items-center gap-1">
            <CopyButton
              label="Copy all as Markdown"
              status={copyStatus('all')}
              onCopy={() => handleCopy('all', scriptDictionaryToMarkdown())}
            />
            <button
              type="button"
              onClick={onClose}
              title="Close (Esc)"
              aria-label="Close Script Dictionary"
              className="p-1 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="flex flex-1 min-h-0">
          <nav aria-label="Topics" className="w-44 flex-shrink-0 border-r border-zinc-800 py-3 overflow-y-auto select-none">
            {topics.map((s) => {
              const active = !results && s.id === current?.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    onQueryChange('');
                    onTopicChange(s.id);
                  }}
                  className={`block w-full text-left px-4 py-1 text-[13px] transition-colors ${
                    active ? 'text-zinc-100 font-medium bg-zinc-900' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {s.title}
                </button>
              );
            })}
          </nav>

          <div ref={mainRef} className="flex-1 min-w-0 overflow-y-auto px-8 py-6">
            {results ? (
              results.length === 0 ? (
                <p className="text-[13px] text-zinc-500">No results for “{query.trim()}”.</p>
              ) : (
                <>
                  <p className="mb-4 text-[12px] text-zinc-500">
                    {resultCount} {resultCount === 1 ? 'result' : 'results'}
                  </p>
                  {results.map((s) => (
                    <SectionView key={s.id} section={s} copyStatus={copyStatus} onCopy={handleCopy} full={false} />
                  ))}
                </>
              )
            ) : (
              current && <SectionView section={current} copyStatus={copyStatus} onCopy={handleCopy} full />
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
};

export interface ScriptDictionaryButtonProps {
  /** Pre-selects the protocol filter. */
  protocol?: ScriptProtocol;
  className?: string;
}

/**
 * "Dictionary" button plus its modal. F1 toggles the modal while focus is inside the script
 * editor that hosts the button (or inside the modal itself).
 */
export const ScriptDictionaryButton: React.FC<ScriptDictionaryButtonProps> = ({ protocol, className }) => {
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState(() => getScriptDictionary()[0].id);
  const [protocolFilter, setProtocolFilter] = useState<ScriptProtocol | 'all'>(protocol ?? 'all');
  const [query, setQuery] = useState('');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (protocol) setProtocolFilter(protocol);
  }, [protocol]);

  // Refocus after the modal unmounts: while it is open the rest of the page is inert.
  useEffect(() => {
    if (wasOpen.current && !open) buttonRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isScriptDictionaryShortcut(e)) return;
      const button = buttonRef.current;
      if (!button || button.offsetParent === null) return;
      const scope = button.closest('[data-script-dictionary-scope]') ?? button.parentElement?.parentElement;
      const active = document.activeElement;
      const inScope = !!active && !!scope?.contains(active);
      const inPanel = !!active && !!dialogRef.current?.contains(active);
      const action = scriptDictionaryShortcutAction({ inScope, inPanel });
      if (!action) return;
      e.preventDefault();
      if (action === 'close-and-refocus') setOpen(false);
      else setOpen((v) => !v);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const close = useCallback(() => setOpen(false), []);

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
          <ScriptDictionaryDialog
            dialogRef={dialogRef}
            onClose={close}
            topic={topic}
            onTopicChange={setTopic}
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
