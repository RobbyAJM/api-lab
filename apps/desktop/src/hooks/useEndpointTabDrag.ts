import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { getTabDropGap, tabIndexAfterDrop } from '../utils/tabManager';

/** Marks an endpoint tab element with its endpoint id so drags can locate it. */
export const ENDPOINT_TAB_ATTR = 'data-endpoint-tab';

const DRAG_THRESHOLD_PX = 5;
const AUTO_SCROLL_EDGE_PX = 32;
const AUTO_SCROLL_STEP_PX = 8;

export interface EndpointTabDrag {
  id: string;
  /** Insertion gap (0 = before the first tab), or null when dropping changes nothing. */
  gap: number | null;
}

/**
 * Pointer-driven reordering of endpoint tabs inside a scrollable strip.
 *
 * Uses pointer events rather than HTML5 drag and drop: Tauri's native drag-drop
 * handler is on by default and swallows HTML5 drags on Windows.
 */
export function useEndpointTabDrag(
  stripRef: RefObject<HTMLElement>,
  onMove: (endpointId: string, toIndex: number) => void
) {
  const [drag, setDrag] = useState<EndpointTabDrag | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cancelRef.current?.(), []);

  function startDrag(e: PointerEvent, id: string) {
    const strip = stripRef.current;
    if (!strip || e.button !== 0 || e.pointerType === 'touch') return;
    if ((e.target as Element).closest('button')) return;
    cancelRef.current?.();

    const { pointerId, clientX: startX } = e;
    let pointerX = startX;
    let dragging = false;
    let frame = 0;

    const locate = () => {
      const tabs = Array.from(strip.querySelectorAll(`[${ENDPOINT_TAB_ATTR}]`));
      const from = tabs.findIndex((tab) => tab.getAttribute(ENDPOINT_TAB_ATTR) === id);
      const gap = getTabDropGap(tabs.map((tab) => tab.getBoundingClientRect()), pointerX);
      return { from, gap, to: tabIndexAfterDrop(from, gap) };
    };

    const update = () => {
      const { from, gap, to } = locate();
      const next = from === -1 || to === from ? null : gap;
      setDrag((prev) => (prev?.id === id && prev.gap === next ? prev : { id, gap: next }));
    };

    const autoScroll = () => {
      const { left, right } = strip.getBoundingClientRect();
      const before = strip.scrollLeft;
      if (pointerX < left + AUTO_SCROLL_EDGE_PX) strip.scrollLeft -= AUTO_SCROLL_STEP_PX;
      else if (pointerX > right - AUTO_SCROLL_EDGE_PX) strip.scrollLeft += AUTO_SCROLL_STEP_PX;
      if (strip.scrollLeft !== before) update();
      frame = requestAnimationFrame(autoScroll);
    };

    const handleMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      pointerX = ev.clientX;
      if (!dragging) {
        if (Math.abs(pointerX - startX) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        frame = requestAnimationFrame(autoScroll);
      }
      update();
    };

    const finish = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      window.removeEventListener('keydown', handleKeyDown, true);
      cancelRef.current = null;
      if (dragging) setDrag(null);
    };

    const handleUp = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      pointerX = ev.clientX;
      const wasDragging = dragging;
      finish();
      if (!wasDragging) return;
      suppressNextClick();
      const { from, to } = locate();
      if (from !== -1 && to !== from) onMove(id, to);
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (!dragging || ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      finish();
      // The button is still down; its release must not count as a click on the tab.
      window.addEventListener('pointerup', suppressNextClick, { once: true });
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    window.addEventListener('keydown', handleKeyDown, true);
    cancelRef.current = finish;
  }

  return { drag, startDrag };
}

/** Swallows the click the browser fires right after the pointer is released. */
function suppressNextClick() {
  const swallow = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', swallow, true), 0);
}
