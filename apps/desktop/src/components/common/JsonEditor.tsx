import React, { useRef, useState, useEffect, useLayoutEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import { tokenizeJsonLine, getVariableTokenClassName, type VariableSource } from '../../utils/variableHighlight';
import { handleEditorKeyDown } from '../../utils/editorKeyboard';
import {
  analyzeJsonCompletionContext,
  applyJsonCompletion,
  buildJsonCompletions,
  computeCaretAnchorRect,
  shouldAutoOpenJsonCompletion,
  type CompletionItem,
  type JsonCompletionContext,
  type SpecModel,
} from '../../utils/specCompletion';
import { EditorHistory } from '../../utils/editorHistory';
import { parseJsonWithComments } from '../../utils/jsonComments';
import { findHoveredVariableToken, createHoverTimerController, type BoundingBox } from '../../utils/variableHover';
import {
  findFoldableRanges,
  collapseDocument,
  reconstructFullText,
  getChildFoldLines,
} from '../../utils/codeFolding';
import {
  computeDraggedEditorHeight,
  loadEditorHeight,
  saveEditorHeight,
  stepEditorHeight,
} from '../../utils/editorResize';
import { VariableHoverCard } from './VariableHoverCard';
import { useWorkflowVariableContext } from './WorkflowVariableContext';
import { withExtraVariableKeys } from '../../utils/variableResolution';
import { CompletionMenu } from './CompletionMenu';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Environment, VariableResponse } from '@api-lab/api-types';

interface JsonEditorProps {
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  className?: string;
  variables?: VariableSource;
  /** Specification-derived schema used for field-name and enum-value autocompletion. */
  specModel?: SpecModel | null;
  /**
   * Opt-in vertical resizing: renders a bottom drag handle and persists the
   * chosen height under this key. Without it the editor fills its parent.
   */
  resizeStorageKey?: string;
  /** Initial height (px) when resizable and nothing is persisted yet. */
  defaultHeight?: number;
  minHeight?: number;
  maxHeight?: number;
}

export const JsonEditor: React.FC<JsonEditorProps> = ({
  value,
  onChange,
  placeholder,
  className = '',
  variables,
  specModel = null,
  resizeStorageKey,
  defaultHeight = 176,
  minHeight = 96,
  maxHeight = 900,
}) => {
  const resizable = Boolean(resizeStorageKey);
  const heightBounds = useMemo(() => ({ min: minHeight, max: maxHeight }), [minHeight, maxHeight]);
  const [height, setHeight] = useState<number>(() =>
    resizeStorageKey ? loadEditorHeight(resizeStorageKey, defaultHeight, heightBounds) : defaultHeight
  );
  const heightRef = useRef(height);
  heightRef.current = height;
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const commitHeight = (next: number) => {
    setHeight(next);
    if (resizeStorageKey) saveEditorHeight(resizeStorageKey, next);
  };

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = heightRef.current;
    const onMove = (ev: PointerEvent) => {
      setHeight(computeDraggedEditorHeight(startHeight, startY, ev.clientY, heightBounds));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      document.body.style.cursor = '';
      dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      if (resizeStorageKey) saveEditorHeight(resizeStorageKey, heightRef.current);
    };
    document.body.style.cursor = 'row-resize';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    dragCleanupRef.current = cleanup;
  };

  const editorBodyRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const lineNumbersRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<EditorHistory | null>(null);
  const [formatError, setFormatError] = useState<string | null>(null);
  const [completion, setCompletion] = useState<{
    ctx: JsonCompletionContext;
    items: CompletionItem[];
    selected: number;
  } | null>(null);
  const charWidthRef = useRef<{ font: string; width: number } | null>(null);
  // Caret target applied synchronously once an accepted completion has been committed.
  const pendingCaretRef = useRef<number | null>(null);
  const hoverTimer = useRef(createHoverTimerController()).current;

  // Set of folded original startLine indices
  const [foldedStartLines, setFoldedStartLines] = useState<Set<number>>(new Set());

  const { activeWorkspaceId, activeEnvironmentId } = useAppStore();

  const [hoverState, setHoverState] = useState<{
    varName: string;
    rect: BoundingBox;
  } | null>(null);

  // Fetch active environment variables for rich metadata
  const { data: envVars = [] } = useQuery<VariableResponse[]>({
    queryKey: ['variables', activeEnvironmentId],
    queryFn: () =>
      activeEnvironmentId
        ? apiRequest<VariableResponse[]>(`/environments/${activeEnvironmentId}/variables`)
        : Promise.resolve([]),
    enabled: !!activeEnvironmentId,
  });

  const { data: environments = [] } = useQuery<Environment[]>({
    queryKey: ['environments', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<Environment[]>(`/workspaces/${activeWorkspaceId}/environments`)
        : Promise.resolve([]),
    enabled: !!activeWorkspaceId,
  });

  const activeEnv = environments.find((e) => e.id === activeEnvironmentId);
  const workflowVars = useWorkflowVariableContext();
  // Workflow variables (incl. values extracted by nodes that have not run yet) count as defined.
  const effectiveVars = useMemo(
    () =>
      withExtraVariableKeys(
        variables !== undefined ? variables : envVars,
        workflowVars?.keys
      ) as VariableSource,
    [variables, envVars, workflowVars?.keys]
  );

  function scheduleClear() {
    hoverTimer.schedule(() => {
      setHoverState(null);
    }, 300);
  }

  function cancelClear() {
    hoverTimer.cancel();
  }

  function handleMouseMove(e: React.MouseEvent<HTMLTextAreaElement>) {
    const hit = findHoveredVariableToken(preRef.current, e.clientX, e.clientY);
    if (hit) {
      cancelClear();
      setHoverState({ varName: hit.name, rect: hit.rect });
    } else {
      if (hoverState) {
        scheduleClear();
      }
    }
  }

  function handleMouseLeave() {
    scheduleClear();
  }

  useEffect(() => {
    return () => {
      hoverTimer.cancel();
    };
  }, [hoverTimer]);

  if (!historyRef.current) {
    historyRef.current = new EditorHistory(value, 0, 0);
  }

  // Sync external value updates (e.g. Generate Example, Beautify) into history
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

  function handleBeautify() {
    setFormatError(null);
    try {
      const parsed = parseJsonWithComments(value);
      const formatted = JSON.stringify(parsed, null, 2);
      setFoldedStartLines(new Set());
      historyRef.current?.recordChange(formatted, 0, 0, true);
      onChange(formatted);
    } catch (err: any) {
      setFormatError(`Invalid JSON: ${err.message}`);
      setTimeout(() => setFormatError(null), 3500);
    }
  }

  function handleMinify() {
    setFormatError(null);
    try {
      const parsed = parseJsonWithComments(value);
      const minified = JSON.stringify(parsed);
      setFoldedStartLines(new Set());
      historyRef.current?.recordChange(minified, 0, 0, true);
      onChange(minified);
    } catch (err: any) {
      setFormatError(`Invalid JSON: ${err.message}`);
      setTimeout(() => setFormatError(null), 3500);
    }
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

    const isManualTrigger =
      (e.ctrlKey && (e.key === ' ' || e.code === 'Space')) || (e.altKey && e.key === 'Enter');
    if (isManualTrigger && specModel) {
      e.preventDefault();
      setCompletion(computeCompletion(displayText, textarea.selectionStart));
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
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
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

      // Typed pair/quote characters (e.g. `"`, `{`) go through this path instead of onChange.
      const typedChar = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (typedChar && !isUndoRedo && result.selectionStart === result.selectionEnd) {
        setCompletion(computeCompletion(result.text, result.selectionStart, true));
      } else {
        setCompletion(null);
      }
    }
  }

  function computeCompletion(text: string, cursor: number, auto = false) {
    if (!specModel) return null;
    const ctx = analyzeJsonCompletionContext(text, cursor);
    if (auto && !shouldAutoOpenJsonCompletion(ctx)) return null;
    const items = buildJsonCompletions(specModel, ctx);
    return ctx && items.length > 0 ? { ctx, items, selected: 0 } : null;
  }

  function acceptCompletion(item: CompletionItem | undefined) {
    if (!completion || !item) return;
    const edit = applyJsonCompletion(displayText, completion.ctx, item);
    const { fullText, activeFoldedLines } = reconstructFullText(
      edit.text,
      value,
      foldedStartLines,
      ranges
    );
    setFoldedStartLines(activeFoldedLines);
    historyRef.current?.recordChange(fullText, edit.cursor, edit.cursor, true);
    onChange(fullText);
    // Accepting a key whose field is an enum chains straight into its value list.
    setCompletion(completion.ctx.kind === 'key' ? computeCompletion(edit.text, edit.cursor) : null);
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
    return computeCaretAnchorRect(displayText, completion.ctx.replaceStart, {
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

  // Highlight syntax tokens: keys, strings, numbers, booleans, variables {{VAR}}
  function highlightJson(raw: string): React.ReactNode[] {
    const rawLines = raw.split('\n');
    return rawLines.map((line, lIdx) => {
      const tokens = tokenizeJsonLine(line, effectiveVars);
      const lineInfo = displayLines[lIdx];

      return (
        <React.Fragment key={lIdx}>
          {tokens.map((token, tIdx) => {
            let colorClass = 'text-zinc-200';
            if (token.type === 'variable') {
              colorClass = getVariableTokenClassName(token.isDefined ?? false, true);
            } else if (token.type === 'comment') {
              colorClass = 'text-zinc-500 italic';
            } else if (token.type === 'key') {
              colorClass = 'text-secondary font-medium';
            } else if (token.type === 'string') {
              colorClass = 'text-emerald-300';
            } else if (token.type === 'boolean') {
              colorClass = 'text-orange-400 font-medium';
            } else if (token.type === 'null') {
              colorClass = 'text-rose-400 font-medium italic';
            } else if (token.type === 'number') {
              colorClass = 'text-cyan-400';
            } else if (token.type === 'delimiter') {
              colorClass = 'text-zinc-500 font-bold';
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
              <span
                key={`${lIdx}-${tIdx}`}
                data-var-name={token.type === 'variable' ? token.varName : undefined}
                className={colorClass}
                title={
                  token.type === 'variable'
                    ? token.isDefined
                      ? `Defined variable: ${token.varName}`
                      : `Undefined variable: ${token.varName}`
                    : undefined
                }
              >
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
      className={`relative flex flex-col ${resizable ? '' : 'h-full'} bg-zinc-950 border border-zinc-800 rounded-md overflow-hidden ${className}`}
      style={resizable ? { height } : undefined}
    >
      {/* Editor Toolbar */}
      <div className="flex items-center justify-between px-3 py-1.5 bg-zinc-900 border-b border-zinc-800 select-none text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-zinc-400 uppercase tracking-wider">JSON</span>
          {formatError && (
            <span className="text-red-400 font-mono truncate max-w-xs">{formatError}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {hasChildRanges && (
            <button
              type="button"
              onClick={handleCollapseChildren}
              className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white rounded font-medium transition"
              title="Collapse child JSON objects and arrays"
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
          <button
            type="button"
            onClick={handleBeautify}
            className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white rounded font-medium transition"
            title="Prettify and indent JSON"
          >
            Beautify
          </button>
          <button
            type="button"
            onClick={handleMinify}
            className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white rounded font-medium transition"
            title="Minify JSON payload"
          >
            Minify
          </button>
        </div>
      </div>

      {/* Editor View */}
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
        <div ref={editorBodyRef} className="relative flex-1 h-full overflow-hidden">
          {/* Syntax Highlight Overlay */}
          <pre
            ref={preRef}
            aria-hidden="true"
            className="absolute inset-0 m-0 py-3 px-3 pointer-events-none whitespace-pre overflow-hidden text-zinc-200 font-mono text-xs leading-5 select-none"
          >
            {highlightJson(displayText)}
          </pre>

          {/* Text Input */}
          <textarea
            ref={textareaRef}
            value={displayText}
            onChange={handleTextareaChange}
            onKeyDown={(e) => {
              if (hoverState && (e.key === 'Escape' || e.key === 'Enter')) {
                setHoverState(null);
              }
              handleKeyDown(e);
            }}
            onMouseMove={handleMouseMove}
            onMouseLeave={handleMouseLeave}
            onBlur={() => setCompletion(null)}
            onScroll={handleScroll}
            placeholder={placeholder}
            spellCheck={false}
            className="absolute inset-0 w-full h-full m-0 py-3 px-3 font-mono text-xs leading-5 bg-transparent text-transparent caret-white resize-none focus:outline-none selection:bg-primary/40 whitespace-pre"
          />

          <CompletionMenu
            items={completion?.items ?? null}
            selected={completion?.selected ?? 0}
            anchorRef={textareaRef}
            getAnchorRect={getCompletionAnchorRect}
            anchorKey={completion ? `${completion.ctx.replaceStart}:${displayText.length}` : undefined}
            onSelect={(item) => acceptCompletion(item)}
            onHover={(index) => setCompletion((prev) => prev && { ...prev, selected: index })}
            onClose={() => setCompletion(null)}
          />

          {/* Variable Hover Card */}
          {hoverState && (
            <VariableHoverCard
              varName={hoverState.varName}
              rect={hoverState.rect}
              variables={envVars.length > 0 ? envVars : effectiveVars}
              activeEnv={activeEnv}
              onClose={() => setHoverState(null)}
              onMouseEnter={cancelClear}
              onMouseLeave={scheduleClear}
            />
          )}
        </div>
      </div>

      {resizable && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize JSON editor"
          aria-valuenow={height}
          aria-valuemin={heightBounds.min}
          aria-valuemax={heightBounds.max}
          tabIndex={0}
          title="Drag to resize"
          onPointerDown={handleResizePointerDown}
          onDoubleClick={() => commitHeight(defaultHeight)}
          onKeyDown={(e) => {
            const next = stepEditorHeight(heightRef.current, e.key, heightBounds);
            if (next !== null) {
              e.preventDefault();
              commitHeight(next);
            }
          }}
          className="group h-2 flex-shrink-0 cursor-row-resize flex items-center justify-center border-t border-zinc-800 bg-zinc-900 hover:bg-zinc-800 focus:outline-none focus-visible:bg-zinc-800 select-none"
        >
          <span className="w-8 h-px bg-zinc-600 group-hover:bg-zinc-400" />
        </div>
      )}
    </div>
  );
};
