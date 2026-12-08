import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  clampWorkflowRightPanelWidth,
  computeWorkflowRightPanelDragWidth,
  parseStoredWorkflowRightPanelWidth,
  WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH,
  WORKFLOW_RIGHT_PANEL_KEY_STEP,
  WORKFLOW_RIGHT_PANEL_MAX_WIDTH,
  WORKFLOW_RIGHT_PANEL_MIN_WIDTH,
  WORKFLOW_RIGHT_PANEL_WIDTH_STORAGE_KEY,
} from '../../utils/workflowPanelWidth';

function readStoredWidth(): number {
  try {
    return parseStoredWorkflowRightPanelWidth(
      window.localStorage.getItem(WORKFLOW_RIGHT_PANEL_WIDTH_STORAGE_KEY)
    );
  } catch {
    return WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH;
  }
}

function writeStoredWidth(width: number): void {
  try {
    window.localStorage.setItem(WORKFLOW_RIGHT_PANEL_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Storage unavailable: width just won't persist.
  }
}

/**
 * Layout container for the workflow editor's right panel: sets the panel width (the child
 * `<aside>` is stretched to fill it) and adds a 1px-hairline drag handle on the left edge. Width persists locally.
 */
export const WorkflowResizablePanel: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [width, setWidth] = useState(readStoredWidth);
  const [dragging, setDragging] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startWidth: number; containerWidth?: number } | null>(
    null
  );
  const widthRef = useRef(width);
  widthRef.current = width;

  const containerWidth = () => rootRef.current?.parentElement?.clientWidth;

  const commit = useCallback((next: number) => {
    setWidth(next);
    writeStoredWidth(next);
  }, []);

  // Re-clamp when the window shrinks so the canvas never disappears behind the panel.
  useEffect(() => {
    const onResize = () => {
      const next = clampWorkflowRightPanelWidth(widthRef.current, containerWidth());
      if (next !== widthRef.current) setWidth(next);
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startWidth: widthRef.current, containerWidth: containerWidth() };
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setWidth(
      computeWorkflowRightPanelDragWidth(drag.startWidth, drag.startX, e.clientX, drag.containerWidth)
    );
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    writeStoredWidth(widthRef.current);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? WORKFLOW_RIGHT_PANEL_KEY_STEP * 4 : WORKFLOW_RIGHT_PANEL_KEY_STEP;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = widthRef.current + step;
    else if (e.key === 'ArrowRight') next = widthRef.current - step;
    else if (e.key === 'Home') next = WORKFLOW_RIGHT_PANEL_MIN_WIDTH;
    else if (e.key === 'End') next = WORKFLOW_RIGHT_PANEL_MAX_WIDTH;
    if (next === null) return;
    e.preventDefault();
    commit(clampWorkflowRightPanelWidth(next, containerWidth()));
  };

  return (
    <div
      ref={rootRef}
      style={{ width }}
      className={`relative flex h-full flex-shrink-0 [&>aside]:!w-full ${
        dragging ? 'select-none cursor-col-resize' : ''
      }`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        aria-valuemin={WORKFLOW_RIGHT_PANEL_MIN_WIDTH}
        aria-valuemax={WORKFLOW_RIGHT_PANEL_MAX_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag to resize · Double-click to reset"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() =>
          commit(clampWorkflowRightPanelWidth(WORKFLOW_RIGHT_PANEL_DEFAULT_WIDTH, containerWidth()))
        }
        onKeyDown={onKeyDown}
        className="group absolute inset-y-0 -left-[3px] z-20 w-[7px] cursor-col-resize outline-none"
      >
        <div
          className={`absolute inset-y-0 left-[3px] w-px transition-colors duration-150 ${
            dragging ? 'bg-primary' : 'bg-transparent group-hover:bg-primary/70 group-focus-visible:bg-primary'
          }`}
        />
      </div>
      {children}
    </div>
  );
};
