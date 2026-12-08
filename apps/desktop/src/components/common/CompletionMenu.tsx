import React, { useEffect, useRef } from 'react';
import { FloatingPortal } from './FloatingPortal';
import type { FloatingAnchorRect } from '../../utils/floatingPosition';
import type { CompletionItem } from '../../utils/specCompletion';

interface CompletionMenuProps {
  items: CompletionItem[] | null;
  selected: number;
  onSelect: (item: CompletionItem) => void;
  onHover?: (index: number) => void;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  getAnchorRect?: () => FloatingAnchorRect | null;
  anchorKey?: string | number;
}

const ROW_HEIGHT = 22;
const VISIBLE_ROWS = 10;
// Room for the signature + wrapped doc footer of script suggestions.
const FOOTER_HEIGHT = 48;

function kindGlyph(kind: CompletionItem['kind']): string {
  if (kind === 'enum') return 'E';
  if (kind === 'variable') return 'V';
  if (kind === 'value') return '·';
  if (kind === 'method') return 'M';
  if (kind === 'property') return 'P';
  if (kind === 'namespace') return 'N';
  return 'F';
}

function kindColor(kind: CompletionItem['kind']): string {
  if (kind === 'enum' || kind === 'method') return 'text-emerald-400';
  if (kind === 'variable' || kind === 'property') return 'text-sky-400';
  return 'text-secondary';
}

/**
 * Compact caret-anchored suggestion list shared by the JSON, multipart and variable inputs.
 * Keyboard handling stays with the owning input; this only renders and handles pointer picks.
 */
export const CompletionMenu: React.FC<CompletionMenuProps> = ({
  items,
  selected,
  onSelect,
  onHover,
  onClose,
  anchorRef,
  getAnchorRect,
  anchorKey,
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const isOpen = Boolean(items && items.length > 0);
  const active = isOpen ? items![Math.min(selected, items!.length - 1)] : null;

  useEffect(() => {
    const row = listRef.current?.children[selected] as HTMLElement | undefined;
    row?.scrollIntoView({ block: 'nearest' });
  }, [selected, items]);

  return (
    <FloatingPortal
      isOpen={isOpen}
      anchorRef={anchorRef}
      getAnchorRect={getAnchorRect}
      anchorKey={anchorKey}
      onClose={onClose}
      minWidth={208}
      maxWidth={420}
      maxHeight={ROW_HEIGHT * VISIBLE_ROWS + FOOTER_HEIGHT}
      offset={2}
      animate={false}
      role="listbox"
      ariaLabel="Suggestions"
      restoreFocusOnEscape={false}
      onMouseDown={(e) => e.preventDefault()}
      className="flex flex-col overflow-hidden rounded-[3px] border border-zinc-700 bg-zinc-900 font-mono text-[11px] shadow-[0_8px_24px_rgb(0_0_0/0.45)]"
    >
      {isOpen && (
        <>
          <div
            ref={listRef}
            className="min-h-0 flex-1 overflow-y-auto py-px"
            style={{ maxHeight: ROW_HEIGHT * VISIBLE_ROWS + 2 }}
          >
            {items!.map((item, index) => {
              const isActive = index === selected;
              return (
                <div
                  key={`${item.kind}:${item.label}`}
                  role="option"
                  aria-selected={isActive}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelect(item);
                  }}
                  onMouseMove={() => {
                    if (!isActive) onHover?.(index);
                  }}
                  className={`flex cursor-pointer items-center gap-2 px-2 ${
                    isActive ? 'bg-primary/20 text-zinc-50' : 'text-zinc-300'
                  }`}
                  style={{ height: ROW_HEIGHT }}
                >
                  <span
                    aria-hidden="true"
                    className={`w-2.5 flex-shrink-0 text-center text-[9px] font-semibold ${kindColor(item.kind)}`}
                  >
                    {kindGlyph(item.kind)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {item.label}
                    {item.required && <span className="text-amber-500/90">*</span>}
                  </span>
                  {item.detail && (
                    <span
                      className={`flex-shrink-0 whitespace-nowrap pl-4 text-right text-[10px] ${
                        isActive ? 'text-zinc-300' : 'text-zinc-500'
                      }`}
                    >
                      {item.detail}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {active?.signature ? (
            <div className="border-t border-zinc-800 px-2 py-1">
              <div className="truncate text-[10px] text-zinc-200" title={active.signature}>
                {active.signature}
              </div>
              {active.description && (
                <div className="font-sans text-[10px] leading-4 text-zinc-400">{active.description}</div>
              )}
            </div>
          ) : (
            active?.description && (
              <div className="truncate border-t border-zinc-800 px-2 py-1 font-sans text-[10px] text-zinc-400" title={active.description}>
                {active.description}
              </div>
            )
          )}
        </>
      )}
    </FloatingPortal>
  );
};
