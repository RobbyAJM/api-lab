import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Z_INDEX,
  calculateFloatingPosition,
  type FloatingPositionResult,
} from '../../utils/floatingPosition';
import { composeOverlayClassName, getPopoverMotionClass } from '../../utils/overlayMotion';

interface TruncatedTextTooltipProps {
  /** Full text shown inside the hover tooltip when the inline element overflows. */
  fullText: string;
  /** Optional custom inline content (e.g. token-highlighted JSX or colored segments). Defaults to `fullText`. */
  children?: React.ReactNode;
  className?: string;
  align?: 'left' | 'right';
  tooltipFont?: 'mono' | 'sans';
  maxTooltipWidth?: number;
  hoverDelayMs?: number;
  /** Optional subtitle/prefix rendered quietly above the full text (e.g. collection type label). */
  label?: string;
}

/**
 * Renders a truncated single-line span that reveals a theme-safe, portal-positioned
 * floating tooltip on hover whenever the text actually overflows (`scrollWidth > clientWidth`).
 */
export const TruncatedTextTooltip: React.FC<TruncatedTextTooltipProps> = ({
  fullText,
  children,
  className = '',
  align = 'left',
  tooltipFont = 'mono',
  maxTooltipWidth = 540,
  hoverDelayMs = 120,
  label,
}) => {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [position, setPosition] = useState<FloatingPositionResult | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hideTooltip = useCallback(() => {
    clearHoverTimer();
    setPosition(null);
  }, [clearHoverTimer]);

  const handleMouseEnter = useCallback(() => {
    const el = triggerRef.current;
    if (!el || !fullText) return;
    // Only show tooltip when inline text is genuinely clipped/ellipsized
    if (el.scrollWidth <= el.clientWidth + 1) return;

    clearHoverTimer();
    timerRef.current = setTimeout(() => {
      const node = triggerRef.current;
      if (!node || typeof window === 'undefined') return;
      if (node.scrollWidth <= node.clientWidth + 1) return;
      const rect = node.getBoundingClientRect();
      const pos = calculateFloatingPosition(
        {
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        },
        {
          width: window.innerWidth,
          height: window.innerHeight,
        },
        {
          align,
          preferredPlacement: 'top',
          offset: 6,
          viewportPadding: 10,
          maxWidth: maxTooltipWidth,
          estimatedHeight: 56,
        }
      );
      setPosition(pos);
    }, hoverDelayMs);
  }, [fullText, align, maxTooltipWidth, hoverDelayMs, clearHoverTimer]);

  // Dismiss tooltip immediately if any ancestor list scrolls or window resizes
  useEffect(() => {
    if (!position) return;
    const dismiss = () => hideTooltip();
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [position, hideTooltip]);

  useEffect(() => () => clearHoverTimer(), [clearHoverTimer]);

  return (
    <>
      <span
        ref={triggerRef}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={hideTooltip}
        className={`block truncate ${className}`}
      >
        {children ?? fullText}
      </span>

      {position &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="tooltip"
            style={{
              position: 'fixed',
              left: `${position.left}px`,
              ...(position.top !== undefined ? { top: `${position.top}px` } : {}),
              ...(position.bottom !== undefined ? { bottom: `${position.bottom}px` } : {}),
              maxWidth: `${position.maxWidth}px`,
              zIndex: Z_INDEX.HOVER_CARD,
            }}
            className={composeOverlayClassName(
              'pointer-events-none bg-zinc-950 border border-zinc-700/90 rounded-[4px] shadow-2xl px-2.5 py-1.5 text-zinc-100 select-none',
              getPopoverMotionClass(position.placement, 'tooltip')
            )}
          >
            {label && (
              <div className="text-[9px] font-sans uppercase tracking-wider text-zinc-400 mb-0.5">
                {label}
              </div>
            )}
            <div
              className={`text-[11px] leading-snug break-all ${
                tooltipFont === 'mono' ? 'font-mono' : 'font-sans'
              }`}
            >
              {fullText}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
