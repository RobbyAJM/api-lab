import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { FloatingPortal } from '../common/FloatingPortal';
import type { WorkflowNodeOutput } from '../../utils/workflowExpressions';
import {
  filterResponsePathSuggestions,
  resolveExtractorPreview,
  type ResponsePathCategory,
  type ResponsePathSuggestion,
  type ResponseValueType,
} from '../../utils/workflowExtractorAssist';
import { splitTextByTokens, tokenizeSearchQuery } from '../../utils/workflowNodeSearch';

interface ResponsePathComboboxProps {
  value: string;
  onChange: (nextPath: string) => void;
  onSelectSuggestion?: (suggestion: ResponsePathSuggestion) => void;
  suggestions: readonly ResponsePathSuggestion[];
  sampleOutput: WorkflowNodeOutput | null;
  placeholder?: string;
  ariaLabel?: string;
  showValuePreview?: boolean;
}

function getValueColorClass(type: ResponseValueType): string {
  switch (type) {
    case 'string':
      return 'text-emerald-300';
    case 'number':
      return 'text-cyan-400';
    case 'boolean':
      return 'text-orange-400';
    case 'null':
      return 'text-rose-400 italic';
    default:
      return 'text-zinc-300';
  }
}

function getCategoryBadgeMeta(category: ResponsePathCategory): {
  label: string;
  className: string;
} {
  switch (category) {
    case 'body':
      return {
        label: 'BODY',
        className: 'text-indigo-300 bg-indigo-950/60 border-indigo-800/60',
      };
    case 'header':
      return {
        label: 'HDR',
        className: 'text-sky-300 bg-sky-950/60 border-sky-800/60',
      };
    case 'metadata':
      return {
        label: 'META',
        className: 'text-sky-300 bg-sky-950/60 border-sky-800/60',
      };
    case 'fix':
      return {
        label: 'FIX',
        className: 'text-blue-300 bg-blue-950/60 border-blue-800/60',
      };
    case 'status':
    default:
      return {
        label: 'STAT',
        className: 'text-zinc-300 bg-zinc-900 border-zinc-700',
      };
  }
}

function renderPathHighlight(path: string, tokens: readonly string[]): React.ReactNode {
  if (!path || tokens.length === 0) return path;
  return splitTextByTokens(path, tokens).map((seg, idx) =>
    seg.matched ? (
      <span key={idx} className="text-primary font-semibold">
        {seg.text}
      </span>
    ) : (
      <React.Fragment key={idx}>{seg.text}</React.Fragment>
    )
  );
}

export const ResponsePathCombobox: React.FC<ResponsePathComboboxProps> = ({
  value,
  onChange,
  onSelectSuggestion,
  suggestions,
  sampleOutput,
  placeholder,
  ariaLabel,
  showValuePreview = true,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [browseAll, setBrowseAll] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [copiedValue, setCopiedValue] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const hasSuggestions = suggestions.length > 0;
  const effectiveQuery = browseAll ? '' : value;
  const queryTokens = useMemo(() => tokenizeSearchQuery(effectiveQuery), [effectiveQuery]);

  const filteredSuggestions = useMemo(
    () =>
      hasSuggestions
        ? filterResponsePathSuggestions(suggestions, effectiveQuery)
        : [],
    [hasSuggestions, suggestions, effectiveQuery]
  );

  const preview = useMemo(
    () => (showValuePreview ? resolveExtractorPreview(value, sampleOutput) : null),
    [showValuePreview, value, sampleOutput]
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [effectiveQuery, isOpen]);

  useEffect(() => {
    if (!isOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-suggestion-idx="${activeIndex}"]`
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, isOpen]);

  const handleChoose = (item: ResponsePathSuggestion) => {
    if (onSelectSuggestion) {
      onSelectSuggestion(item);
    } else {
      onChange(item.path);
    }
    setIsOpen(false);
    setBrowseAll(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!hasSuggestions) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setBrowseAll(false);
      } else if (filteredSuggestions.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredSuggestions.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (isOpen && filteredSuggestions.length > 0) {
        setActiveIndex(
          (prev) => (prev - 1 + filteredSuggestions.length) % filteredSuggestions.length
        );
      }
    } else if (e.key === 'Enter' && isOpen && filteredSuggestions.length > 0) {
      const chosen = filteredSuggestions[activeIndex];
      if (chosen) {
        e.preventDefault();
        handleChoose(chosen);
      }
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      setIsOpen(false);
      setBrowseAll(false);
    }
  };

  const handleCopyPreview = async () => {
    if (!preview?.found || !preview.fullValue) return;
    try {
      await navigator.clipboard.writeText(preview.fullValue);
      setCopiedValue(true);
      setTimeout(() => setCopiedValue(false), 1200);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="space-y-1">
      <div
        ref={containerRef}
        className="relative flex items-center bg-zinc-950 border border-zinc-800 focus-within:border-zinc-600 rounded-[4px] transition-colors"
      >
        <input
          ref={inputRef}
          type="text"
          value={value}
          aria-label={ariaLabel}
          onFocus={() => {
            if (hasSuggestions) {
              setBrowseAll(false);
              setIsOpen(true);
            }
          }}
          onChange={(e) => {
            onChange(e.target.value);
            if (hasSuggestions) {
              setBrowseAll(false);
              setIsOpen(true);
            }
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className="flex-1 min-w-0 bg-transparent px-2 py-1 text-[11px] font-mono text-zinc-200 placeholder-zinc-600 focus:outline-none"
        />

        {hasSuggestions && (
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (isOpen && browseAll) {
                setIsOpen(false);
                setBrowseAll(false);
              } else {
                setBrowseAll(true);
                setIsOpen(true);
                inputRef.current?.focus();
              }
            }}
            className="px-1.5 py-1 text-zinc-500 hover:text-zinc-200 transition-colors flex-shrink-0"
            title={`Browse ${suggestions.length} response key${suggestions.length === 1 ? '' : 's'}`}
            aria-label="Browse response keys"
          >
            <ChevronDown
              size={12}
              className={`transition-transform ${isOpen ? 'rotate-180 text-primary' : ''}`}
            />
          </button>
        )}
      </div>

      {/* Live Value Preview */}
      {showValuePreview && sampleOutput && value.trim() && preview && (
        preview.found ? (
          <div className="flex items-center justify-between gap-2 px-2 py-1 rounded-[3px] bg-zinc-950/90 border border-zinc-800/80 text-[10px] font-mono">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-zinc-500 font-sans uppercase text-[9px] flex-shrink-0">
                Value
              </span>
              <span
                title={preview.fullValue}
                className={`truncate ${getValueColorClass(preview.valueType)}`}
              >
                {preview.preview}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleCopyPreview()}
              className="p-0.5 text-zinc-500 hover:text-zinc-200 flex-shrink-0 transition-colors"
              title="Copy resolved value"
              aria-label="Copy resolved value"
            >
              {copiedValue ? (
                <Check size={10} className="text-emerald-400" />
              ) : (
                <Copy size={10} />
              )}
            </button>
          </div>
        ) : (
          <div className="px-0.5 text-[10px] text-zinc-500 font-sans">
            Path not found in sample response
          </div>
        )
      )}

      {/* Autofill Dropdown */}
      <FloatingPortal
        isOpen={isOpen && hasSuggestions}
        anchorRef={containerRef}
        ignoreRefs={[containerRef]}
        onClose={() => {
          setIsOpen(false);
          setBrowseAll(false);
        }}
        matchTriggerWidth="min"
        minWidth={330}
        maxWidth={440}
        maxHeight={240}
        offset={4}
        align="right"
        role="listbox"
        restoreFocusOnEscape={false}
        className="bg-zinc-950 border border-zinc-700/90 rounded-[5px] shadow-2xl overflow-hidden flex flex-col select-none"
      >
        <div className="px-2.5 py-1 border-b border-zinc-800/80 bg-zinc-900/70 flex items-center justify-between text-[10px] text-zinc-500 font-mono">
          <span>Response Keys</span>
          <span className="tabular-nums">
            {filteredSuggestions.length} / {suggestions.length}
          </span>
        </div>

        <div ref={listRef} className="overflow-y-auto divide-y divide-zinc-800/40 max-h-[208px]">
          {filteredSuggestions.length === 0 ? (
            <div className="px-3 py-4 text-center text-[11px] text-zinc-500 font-sans">
              No response keys match &ldquo;{value}&rdquo;
            </div>
          ) : (
            filteredSuggestions.map((item, idx) => {
              const badge = getCategoryBadgeMeta(item.category);
              const isSelected = idx === activeIndex;
              return (
                <button
                  key={item.path}
                  data-suggestion-idx={idx}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => handleChoose(item)}
                  className={`w-full text-left px-2.5 py-1.5 flex items-center justify-between gap-2.5 text-[11px] font-mono transition-colors ${
                    isSelected ? 'bg-zinc-900' : 'hover:bg-zinc-900/70'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`px-1 py-0.2 rounded-[2px] border text-[8px] font-bold flex-shrink-0 ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                    <span className="text-zinc-200 truncate" title={item.path}>
                      {renderPathHighlight(item.path, queryTokens)}
                    </span>
                  </div>
                  <span
                    className={`text-[10px] truncate max-w-[135px] flex-shrink-0 ${getValueColorClass(
                      item.valueType
                    )}`}
                    title={item.previewValue}
                  >
                    {item.previewValue}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </FloatingPortal>
    </div>
  );
};
