import React, { useRef, useState, useEffect, useMemo } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useAppStore } from '../../store/useAppStore';
import { apiRequest } from '../../api/client';
import { tokenizeVariables, getVariableTokenClassName, type VariableSource } from '../../utils/variableHighlight';
import { findHoveredVariableToken, createHoverTimerController, type BoundingBox } from '../../utils/variableHover';
import { VariableHoverCard } from './VariableHoverCard';
import { useWorkflowVariableContext } from './WorkflowVariableContext';
import { builtinVariables, OPEN_TEMPLATE_RE } from '../../utils/template';
import { withExtraVariableKeys } from '../../utils/variableResolution';
import { CompletionMenu } from './CompletionMenu';
import { filterCompletionItems, type CompletionItem } from '../../utils/specCompletion';
import type { Environment, VariableResponse } from '@api-lab/api-types';

interface VariableInputProps {
  value: string;
  onChange: (val: string) => void;
  variables?: VariableSource;
  /** Plain strings render as enum values; CompletionItems carry their own kind and type badge. */
  suggestions?: Array<string | CompletionItem>;
  placeholder?: string;
  className?: string;
  inputClassName?: string;
  disabled?: boolean;
  maskValue?: boolean;
  onPaste?: (event: React.ClipboardEvent<HTMLInputElement>) => void;
  /** Dense 11px variant for small rows such as workflow Start node inputs. */
  compact?: boolean;
  ariaLabel?: string;
}

export const VariableInput: React.FC<VariableInputProps> = ({
  value,
  onChange,
  variables,
  suggestions,
  placeholder,
  className = '',
  inputClassName = '',
  disabled = false,
  maskValue = false,
  onPaste,
  compact = false,
  ariaLabel,
}) => {
  const sizeClass = compact ? 'text-[11px] px-1.5 py-0.5' : 'text-xs px-3 py-1.5';
  const containerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hoverTimer = useRef(createHoverTimerController()).current;

  const { activeWorkspaceId, activeEnvironmentId } = useAppStore();
  const [isRevealed, setIsRevealed] = useState(false);

  const [hoverState, setHoverState] = useState<{
    varName: string;
    rect: BoundingBox;
  } | null>(null);
  const [completionState, setCompletionState] = useState<{
    isVariable: boolean;
    items: CompletionItem[];
    start: number;
    selected: number;
  } | null>(null);

  // Fetch active environment variables for rich metadata (is_sensitive, id, etc.)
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

  // Prefer provided variables if explicitly given; otherwise use envVars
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

  function getVariableNames(): string[] {
    if (Array.isArray(effectiveVars)) return effectiveVars.map((v) => v.key);
    if (effectiveVars instanceof Set) return Array.from(effectiveVars);
    if (effectiveVars instanceof Map) return Array.from(effectiveVars.keys());
    return effectiveVars ? Object.keys(effectiveVars) : [];
  }

  function updateCompletion(nextValue: string, cursor: number) {
    const varMatch = nextValue.slice(0, cursor).match(OPEN_TEMPLATE_RE);
    if (varMatch) {
      const query = varMatch[1];
      const items = filterCompletionItems(
        [
          ...getVariableNames().map((name) => ({ label: name, kind: 'variable' as const, detail: 'variable' })),
          ...[...builtinVariables()].map(([name, detail]) => ({ label: name, kind: 'variable' as const, detail })),
        ],
        query
      );
      setCompletionState(
        items.length > 0
          ? {
              isVariable: true,
              items,
              start: cursor - varMatch[1].length,
              selected: 0,
            }
          : null
      );
      return;
    }

    if (suggestions && suggestions.length > 0) {
      const normalized: CompletionItem[] = suggestions.map((s) =>
        typeof s === 'string' ? { label: s, kind: 'enum', detail: 'enum' } : s
      );
      const filtered = filterCompletionItems(normalized, nextValue.trim());
      setCompletionState(
        filtered.length > 0
          ? {
              isVariable: false,
              items: filtered,
              start: 0,
              selected: 0,
            }
          : null
      );
      return;
    }

    setCompletionState(null);
  }

  function handleSelectCompletion(item: CompletionItem | undefined) {
    if (!completionState || !item) return;
    if (completionState.isVariable) {
      insertVariable(item.label);
    } else {
      insertSuggestion(item.label);
    }
  }

  function insertVariable(name: string) {
    const input = inputRef.current;
    if (!input || !completionState) return;
    const before = value.slice(0, completionState.start);
    const after = value.slice(input.selectionStart ?? value.length);
    const inserted = `${name}}}`;
    const nextValue = `${before}${inserted}${after}`;
    const nextCursor = completionState.start + inserted.length;
    setCompletionState(null);
    onChange(nextValue);
    requestAnimationFrame(() => {
      input.setSelectionRange(nextCursor, nextCursor);
      input.focus();
    });
  }

  function insertSuggestion(val: string) {
    setCompletionState(null);
    onChange(val);
    const input = inputRef.current;
    if (input) {
      requestAnimationFrame(() => {
        input.setSelectionRange(val.length, val.length);
        input.focus();
      });
    }
  }

  function handleScroll(e: React.UIEvent<HTMLInputElement>) {
    if (backdropRef.current) {
      backdropRef.current.scrollLeft = e.currentTarget.scrollLeft;
    }
  }

  function scheduleClear() {
    hoverTimer.schedule(() => {
      setHoverState(null);
    }, 300);
  }

  function cancelClear() {
    hoverTimer.cancel();
  }

  function handleMouseMove(e: React.MouseEvent<HTMLInputElement>) {
    const hit = findHoveredVariableToken(backdropRef.current, e.clientX, e.clientY);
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

  const tokens = tokenizeVariables(value, effectiveVars);
  const masked = maskValue && !isRevealed;

  return (
    <div
      ref={containerRef}
      onClick={() => inputRef.current?.focus()}
      className={`relative flex items-center overflow-visible font-mono cursor-text ${
        compact ? 'text-[11px] min-h-[22px]' : 'text-xs min-h-[2rem]'
      } ${className}`}
    >
      {/* Syntax Highlight Backdrop */}
      <div
        ref={backdropRef}
        aria-hidden="true"
        className={`absolute inset-0 flex items-center ${sizeClass} whitespace-pre pointer-events-none overflow-hidden select-none ${
          maskValue ? 'pr-9' : ''
        }`}
      >
        {tokens.length === 0 ? (
          <span className="text-zinc-500">{placeholder || ''}</span>
        ) : (
          tokens.map((token, idx) => {
            if (!token.isVariable) {
              return (
                <span key={idx} className="text-zinc-200">
                  {masked ? '•'.repeat(Math.min(token.text.length, 48)) : token.text}
                </span>
              );
            }

            return (
              <span
                key={idx}
                data-var-name={token.name}
                className={getVariableTokenClassName(token.isDefined ?? false, false)}
              >
                {token.text}
              </span>
            );
          })
        )}
      </div>

      {/* Actual Input */}
      <input
        ref={inputRef}
        type={masked ? 'password' : 'text'}
        value={value}
        disabled={disabled}
        autoComplete={maskValue ? 'off' : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          updateCompletion(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onFocus={() => {
          if (suggestions && suggestions.length > 0) {
            updateCompletion(value, value.length);
          }
        }}
        onBlur={() => {
          setTimeout(() => setCompletionState(null), 150);
        }}
        onPaste={onPaste}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onKeyDown={(e) => {
          if (hoverState && (e.key === 'Escape' || e.key === 'Enter')) {
            setHoverState(null);
          }
          if (completionState && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            setCompletionState((prev) => prev && {
              ...prev,
              selected: (prev.selected + delta + prev.items.length) % prev.items.length,
            });
          } else if (completionState && (e.key === 'Enter' || e.key === 'Tab')) {
            e.preventDefault();
            handleSelectCompletion(completionState.items[completionState.selected]);
          } else if (completionState && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setCompletionState(null);
          }
        }}
        onScroll={handleScroll}
        placeholder={placeholder}
        aria-label={ariaLabel}
        spellCheck={false}
        className={`absolute inset-0 w-full h-full ${sizeClass} font-mono bg-transparent text-transparent caret-zinc-100 focus:outline-none placeholder-transparent selection:bg-primary/40 ${
          maskValue ? 'pr-9' : ''
        } ${inputClassName}`}
      />

      {maskValue && (
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            setIsRevealed((current) => !current);
          }}
          disabled={disabled}
          aria-label={isRevealed ? 'Hide password' : 'Show password'}
          aria-pressed={isRevealed}
          title={isRevealed ? 'Hide password' : 'Show password'}
          className="absolute right-1.5 top-1/2 z-10 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-sm text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isRevealed ? <EyeOff size={12} /> : <Eye size={12} />}
        </button>
      )}

      <CompletionMenu
        items={completionState?.items ?? null}
        selected={completionState?.selected ?? 0}
        anchorRef={containerRef}
        onSelect={(item) => handleSelectCompletion(item)}
        onHover={(index) => setCompletionState((prev) => prev && { ...prev, selected: index })}
        onClose={() => setCompletionState(null)}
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
  );
};
