import React, { useRef, useState, useEffect, useLayoutEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import { tokenizeJsLine } from '../../utils/jsHighlight';
import { handleEditorKeyDown } from '../../utils/editorKeyboard';
import { EditorHistory } from '../../utils/editorHistory';
import { computeCaretAnchorRect, type CompletionItem } from '../../utils/specCompletion';
import {
  applyScriptCompletion,
  getScriptCompletions,
  shouldAutoOpenScriptCompletion,
  type ScriptCompletionContext,
  type ScriptCompletionResult,
} from '../../utils/scriptCompletions';
import {
  findFoldableRanges,
  collapseDocument,
  reconstructFullText,
  getChildFoldLines,
} from '../../utils/codeFolding';
import { CompletionMenu } from './CompletionMenu';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { VariableResponse } from '@api-lab/api-types';

interface JavaScriptEditorProps {
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  className?: string;
  /**
   * Runtime the script runs in; decides which `pm` members are suggested.
   * Defaults to `'any'` (union of every runtime).
   */
  completionContext?: ScriptCompletionContext;
  /**
   * Variable names suggested inside `pm.environment.get('|')`. Defaults to the
   * active environment's variables.
   */
  variableNames?: readonly string[];
}

type CompletionState = ScriptCompletionResult & { selected: number };

export const JavaScriptEditor: React.FC<JavaScriptEditorProps> = ({
  value,
  onChange,
  placeholder,
  className = '',
  completionContext = 'any',
  variableNames,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const lineNumbersRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<EditorHistory | null>(null);
  const charWidthRef = useRef<{ font: string; width: number } | null>(null);
  // Caret target applied synchronously once an accepted completion has been committed.
  const pendingCaretRef = useRef<number | null>(null);
  const [completion, setCompletion] = useState<CompletionState | null>(null);

  const { activeEnvironmentId } = useAppStore();
  const { data: envVars = [] } = useQuery<VariableResponse[]>({
    queryKey: ['variables', activeEnvironmentId],
    queryFn: () =>
      activeEnvironmentId
        ? apiRequest<VariableResponse[]>(`/environments/${activeEnvironmentId}/variables`)
        : Promise.resolve([]),
    enabled: !!activeEnvironmentId && variableNames === undefined,
  });
  const completionVariableNames = useMemo(
    () => variableNames ?? envVars.map((v) => v.key),
    [variableNames, envVars]
  );

  // Set of folded original startLine indices
  const [foldedStartLines, setFoldedStartLines] = useState<Set<number>>(new Set());

  if (!historyRef.current) {
    historyRef.current = new EditorHistory(value, 0, 0);
  }

  // Sync external value updates (e.g. Snippet insertion) into history
  useEffect(() => {
    if (historyRef.current) {
      historyRef.current.recordExternalChange(value);
    }
  }, [value]);

  useLayoutEffect(() => {
    const caret = pendingCaretRef.current;
    const textarea = textareaRef.current;
    if (caret === null || !textarea) return;
    pendingCaretRef.current = null;
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
  }, [value]);

  const ranges = useMemo(() => findFoldableRanges(value), [value]);
  const hasChildRanges = useMemo(() => ranges.some((r) => r.isChild), [ranges]);
  const isAnyFolded = foldedStartLines.size > 0;

  // Project visible lines and gutter numbers without mutating full document
  const { displayText, lines: displayLines } = useMemo(
    () => collapseDocument(value, foldedStartLines, ranges),
    [value, foldedStartLines, ranges]
  );

  function toggleFold(startLine: number) {
    setFoldedStartLines((prev) => {
      const next = new Set(prev);
      if (next.has(startLine)) {
        next.delete(startLine);
      } else {
        next.add(startLine);
      }
      return next;
    });
  }

  function handleCollapseChildren() {
    setFoldedStartLines(getChildFoldLines(ranges));
  }

  function handleExpandAll() {
    setFoldedStartLines(new Set());
  }

  function computeCompletion(text: string, cursor: number, auto = false): CompletionState | null {
    const result = getScriptCompletions(text, cursor, {
      context: completionContext,
      variableNames: completionVariableNames,
    });
    if (!result || result.items.length === 0) return null;
    if (auto && !shouldAutoOpenScriptCompletion(result)) return null;
    return { ...result, selected: 0 };
  }

  function acceptCompletion(item: CompletionItem | undefined) {
    if (!completion || !item) return;
    const edit = applyScriptCompletion(displayText, completion, item);
    const { fullText, activeFoldedLines } = reconstructFullText(edit.text, value, foldedStartLines, ranges);
    setFoldedStartLines(activeFoldedLines);
    historyRef.current?.recordChange(fullText, edit.cursor, edit.cursor, true);
    onChange(fullText);
    // Typing the next `.` reopens the list for the accepted namespace's members.
    setCompletion(null);
    pendingCaretRef.current = edit.cursor;
  }

  function getCompletionAnchorRect() {
    const textarea = textareaRef.current;
    if (!textarea || !completion) return null;
    const style = window.getComputedStyle(textarea);
    const font = style.font || `${style.fontSize} ${style.fontFamily}`;
    if (!charWidthRef.current || charWidthRef.current.font !== font) {
      const ctx2d = document.createElement('canvas').getContext('2d');
      let width = 7.2;
      if (ctx2d) {
        ctx2d.font = font;
        width = ctx2d.measureText('0000000000').width / 10 || width;
      }
      charWidthRef.current = { font, width };
    }
    const rect = textarea.getBoundingClientRect();
    return computeCaretAnchorRect(displayText, completion.replaceStart, {
      rectLeft: rect.left,
      rectTop: rect.top,
      paddingLeft: parseFloat(style.paddingLeft) || 0,
      paddingTop: parseFloat(style.paddingTop) || 0,
      scrollLeft: textarea.scrollLeft,
      scrollTop: textarea.scrollTop,
      charWidth: charWidthRef.current.width,
      lineHeight: parseFloat(style.lineHeight) || 20,
      tabSize: parseInt(style.tabSize, 10) || 8,
    });
  }

  function handleScroll(e: React.UIEvent<HTMLTextAreaElement>) {
    if (preRef.current) {
      preRef.current.scrollTop = e.currentTarget.scrollTop;
      preRef.current.scrollLeft = e.currentTarget.scrollLeft;
    }
    if (lineNumbersRef.current) {
      lineNumbersRef.current.scrollTop = e.currentTarget.scrollTop;
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    const textarea = textareaRef.current;
    if (!textarea) return;

    if (e.ctrlKey && (e.key === ' ' || e.code === 'Space')) {
      e.preventDefault();
      const cursor = textarea.selectionStart;
      setCompletion(textarea.selectionEnd === cursor ? computeCompletion(displayText, cursor) : null);
      return;
    }

    // Ignore Ctrl+Enter / Cmd+Enter: parent shortcut runner executes request
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      return;
    }

    if (completion) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setCompletion(null);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        setCompletion((prev) => prev && {
          ...prev,
          selected: (prev.selected + delta + prev.items.length) % prev.items.length,
        });
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        acceptCompletion(completion.items[completion.selected]);
        return;
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'Tab'].includes(e.key)) {
        setCompletion(null);
      }
    }

    const result = handleEditorKeyDown(
      displayText,
      textarea.selectionStart,
      textarea.selectionEnd,
      {
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
      },
      historyRef.current || undefined
    );

    if (result) {
      e.preventDefault();
      const isUndoRedo =
        (e.ctrlKey || e.metaKey) &&
        (e.key === 'z' || e.key === 'Z' || e.key === 'y' || e.key === 'Y');

      if (isUndoRedo) {
        setFoldedStartLines(new Set());
        onChange(result.text);
      } else {
        const { fullText, activeFoldedLines } = reconstructFullText(
          result.text,
          value,
          foldedStartLines,
          ranges
        );
        setFoldedStartLines(activeFoldedLines);
        historyRef.current?.recordChange(fullText, result.selectionStart, result.selectionEnd, true);
        onChange(fullText);
      }

      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.setSelectionRange(result.selectionStart, result.selectionEnd);
        }
      });

      // Typed pair/quote characters (e.g. `'`, `(`) go through this path instead of onChange.
      const typedChar = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (typedChar && !isUndoRedo && result.selectionStart === result.selectionEnd) {
        setCompletion(computeCompletion(result.text, result.selectionStart, true));
      } else {
        setCompletion(null);
      }
    }
  }

  function handleTextareaChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const nextVal = e.target.value;
    const { fullText, activeFoldedLines } = reconstructFullText(
      nextVal,
      value,
      foldedStartLines,
      ranges
    );
    setFoldedStartLines(activeFoldedLines);
    historyRef.current?.recordChange(
      fullText,
      e.target.selectionStart,
      e.target.selectionEnd,
      false
    );
    onChange(fullText);

    const inputType = (e.nativeEvent as InputEvent).inputType || '';
    const isDeletion = inputType.startsWith('delete');
    if (isDeletion && !completion) return;
    setCompletion(
      e.target.selectionStart === e.target.selectionEnd
        ? computeCompletion(nextVal, e.target.selectionStart, true)
        : null
    );
  }

  function highlightJs(raw: string): React.ReactNode[] {
    const rawLines = raw.split('\n');
    return rawLines.map((line, lIdx) => {
      const tokens = tokenizeJsLine(line);
      const lineInfo = displayLines[lIdx];

      return (
        <React.Fragment key={lIdx}>
          {tokens.map((token, tIdx) => {
            let colorClass = 'text-zinc-200';
            if (token.type === 'keyword') {
              colorClass = 'text-secondary font-semibold';
            } else if (token.type === 'global') {
              colorClass = 'text-cyan-400 font-semibold';
            } else if (token.type === 'string') {
              colorClass = 'text-emerald-300';
            } else if (token.type === 'comment') {
              colorClass = 'text-zinc-500 italic';
            } else if (token.type === 'number') {
              colorClass = 'text-amber-400';
            } else if (token.type === 'boolean') {
              colorClass = 'text-orange-400 font-medium';
            } else if (token.type === 'operator') {
              colorClass = 'text-pink-400';
            } else if (token.type === 'delimiter') {
              colorClass = 'text-zinc-400 font-bold';
            }

            // Render clean fold badge pill when line contains the folded indicator
            if (token.text.trim() === '...' && lineInfo?.isFolded) {
              return (
                <span
                  key={`${lIdx}-${tIdx}`}
                  onClick={() => lineInfo.range && toggleFold(lineInfo.range.startLine)}
                  className="inline-flex items-center px-1.5 py-0.2 mx-0.5 text-[10px] font-mono text-zinc-400 hover:text-zinc-100 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700/80 rounded cursor-pointer select-none transition pointer-events-auto"
                  title="Click to expand block"
                >
                  ...
                </span>
              );
            }

            return (
              <span key={`${lIdx}-${tIdx}`} className={colorClass}>
                {token.text}
              </span>
            );
          })}
          {lIdx < rawLines.length - 1 && '\n'}
        </React.Fragment>
      );
    });
  }

  return (
    <div
      className={`relative flex flex-col h-full bg-zinc-950 border border-zinc-800 rounded-md overflow-hidden ${className}`}
    >
      {/* Editor Toolbar */}
      <div className="flex items-center justify-between px-3 py-1.5 bg-zinc-900 border-b border-zinc-800 select-none text-[11px]">
        <span className="font-semibold text-zinc-400 uppercase tracking-wider">JS SCRIPT</span>
        <div className="flex items-center gap-1.5">
          {hasChildRanges && (
            <button
              type="button"
              onClick={handleCollapseChildren}
              className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white rounded font-medium transition"
              title="Collapse child blocks and objects"
            >
              Collapse Children
            </button>
          )}
          {isAnyFolded && (
            <button
              type="button"
              onClick={handleExpandAll}
              className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white rounded font-medium transition"
              title="Expand all collapsed blocks"
            >
              Expand All
            </button>
          )}
        </div>
      </div>

      <div className="relative flex-1 flex font-mono text-xs overflow-hidden bg-zinc-950">
        {/* Line Numbers Gutter: preserves true original line numbers */}
        <div
          ref={lineNumbersRef}
          aria-hidden="true"
          className="py-3 pl-2 pr-1.5 select-none text-zinc-600 font-mono text-xs text-right border-r border-zinc-850 bg-zinc-950/80 overflow-hidden flex-shrink-0"
          style={{ minWidth: '3.2rem' }}
        >
          {displayLines.map((lineInfo) => {
            const num = lineInfo.originalLineIndex + 1;

            return (
              <div key={lineInfo.displayLineIndex} className="leading-5 h-5 flex items-center justify-end gap-1">
                <span className="text-[11px] text-zinc-600">{num}</span>
                {lineInfo.canFold ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => lineInfo.range && toggleFold(lineInfo.range.startLine)}
                    className="p-0.5 text-zinc-500 hover:text-zinc-200 pointer-events-auto transition rounded hover:bg-zinc-800"
                    title={lineInfo.isFolded ? 'Expand block' : 'Collapse block'}
                  >
                    {lineInfo.isFolded ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  </button>
                ) : (
                  <span className="w-3" />
                )}
              </div>
            );
          })}
        </div>

        {/* Text Area & Overlay */}
        <div className="relative flex-1 h-full overflow-hidden">
          {/* Syntax Highlight Overlay */}
          <pre
            ref={preRef}
            aria-hidden="true"
            className="absolute inset-0 m-0 py-3 px-3 pointer-events-none whitespace-pre overflow-hidden text-zinc-200 font-mono text-xs leading-5 select-none"
          >
            {highlightJs(displayText)}
          </pre>

          {/* Text Input */}
          <textarea
            ref={textareaRef}
            value={displayText}
            onChange={handleTextareaChange}
            onKeyDown={handleKeyDown}
            onScroll={handleScroll}
            onBlur={() => setCompletion(null)}
            onClick={() => setCompletion(null)}
            placeholder={placeholder}
            spellCheck={false}
            aria-autocomplete="list"
            className="absolute inset-0 w-full h-full m-0 py-3 px-3 font-mono text-xs leading-5 bg-transparent text-transparent caret-white resize-none focus:outline-none selection:bg-primary/40 whitespace-pre"
          />

          <CompletionMenu
            items={completion?.items ?? null}
            selected={completion?.selected ?? 0}
            anchorRef={textareaRef}
            getAnchorRect={getCompletionAnchorRect}
            anchorKey={completion ? `${completion.replaceStart}:${displayText.length}` : undefined}
            onSelect={(item) => acceptCompletion(item)}
            onHover={(index) => setCompletion((prev) => prev && { ...prev, selected: index })}
            onClose={() => setCompletion(null)}
          />
        </div>
      </div>
    </div>
  );
};
