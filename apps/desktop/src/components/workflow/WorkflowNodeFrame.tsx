import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  NodeResizeControl,
  NodeToolbar,
  Position,
  ResizeControlVariant,
} from '@xyflow/react';
import type { WorkflowNodeType } from '@api-lab/api-types';
import { Copy, Plus, Settings, Trash2 } from 'lucide-react';
import type { WorkflowNodeLiveState } from '../../store/useWorkflowRunStore';
import {
  getDefaultSettingsTabForNodeType,
  getNodeSizeBounds,
  isConfigurableWorkflowNodeType,
} from '../../utils/workflowSchema';
import { canQuickAddFromNode } from '../../utils/workflowQuickAdd';
import { useWorkflowCanvasActions } from './WorkflowCanvasContext';

interface WorkflowNodeFrameProps {
  nodeId: string;
  nodeType: WorkflowNodeType;
  selected: boolean;
  width?: number;
  height?: number;
  liveState?: WorkflowNodeLiveState;
  isMissingEndpoint?: boolean;
  settingsCount?: number;
  className?: string;
  /** Background surface class (Loop containers use a translucent surface so children read on top) */
  surfaceClassName?: string;
  children: React.ReactNode;
}

const RESIZE_CONTROL_STYLE: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  width: 18,
  height: 18,
  right: 2,
  bottom: 2,
  display: 'flex',
  alignItems: 'flex-end',
  justifyContent: 'flex-end',
  padding: 2,
};

export const WorkflowNodeFrame: React.FC<WorkflowNodeFrameProps> = ({
  nodeId,
  nodeType,
  selected,
  width,
  height,
  liveState,
  isMissingEndpoint,
  settingsCount,
  className = '',
  surfaceClassName = 'bg-zinc-900',
  children,
}) => {
  const {
    canvasLocked,
    canDeleteNode,
    onDuplicateNode,
    onQuickAddNode,
    onDeleteNode,
    onOpenNodeSettings,
    onNodeResizeStart,
    onNodeResize,
    onNodeResizeEnd,
    onNodeResetSize,
  } = useWorkflowCanvasActions();

  const [hovered, setHovered] = useState(false);
  const [resizing, setResizing] = useState(false);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearLeaveTimer = useCallback(() => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const handleEnter = useCallback(() => {
    clearLeaveTimer();
    setHovered(true);
  }, [clearLeaveTimer]);

  const handleLeave = useCallback(() => {
    clearLeaveTimer();
    leaveTimerRef.current = setTimeout(() => {
      setHovered(false);
    }, 150);
  }, [clearLeaveTimer]);

  useEffect(() => {
    return () => clearLeaveTimer();
  }, [clearLeaveTimer]);

  const bounds = getNodeSizeBounds(nodeType);
  const deletable = canDeleteNode(nodeId, nodeType);
  const configurable = isConfigurableWorkflowNodeType(nodeType);
  const defaultSettingsTab = getDefaultSettingsTabForNodeType(nodeType);
  const hasActiveSettings = typeof settingsCount === 'number' && settingsCount > 0;
  const toolbarVisible = (selected || hovered) && !resizing;
  const quickAddVisible = toolbarVisible && !canvasLocked && canQuickAddFromNode({ type: nodeType });

  const statusBorderClass = selected
    ? 'border-primary ring-1 ring-primary/35'
    : liveState?.status === 'running'
    ? 'border-primary'
    : liveState?.status === 'listening'
    ? 'border-sky-400/80'
    : liveState?.status === 'passed'
    ? 'border-emerald-500/75'
    : liveState?.status === 'failed'
    ? 'border-red-500/80'
    : isMissingEndpoint
    ? 'border-amber-500/80'
    : 'border-zinc-750 hover:border-zinc-600';

  const frameStyle: React.CSSProperties = {
    width: width ?? bounds.defaultWidth,
    ...(height !== undefined
      ? { height }
      : bounds.defaultHeight !== undefined
      ? { height: bounds.defaultHeight }
      : {}),
    minWidth: bounds.minWidth,
    minHeight: bounds.minHeight,
  };

  return (
    <div
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      style={frameStyle}
      className={`workflow-node-card workflow-node-enter relative flex flex-col ${surfaceClassName} border rounded-[6px] text-zinc-200 select-none transition-colors duration-150 ${statusBorderClass} ${
        resizing ? 'ring-1 ring-primary/50' : ''
      } ${className}`}
    >
      {/* Floating Hover / Selection Action Toolbar */}
      <NodeToolbar
        isVisible={toolbarVisible}
        position={Position.Top}
        align="center"
        offset={6}
        className="z-30"
      >
        <div
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
          className="workflow-toolbar-enter nodrag nopan flex items-center gap-0.5 px-1 py-0.5 rounded-[5px] bg-zinc-900 border border-zinc-750 shadow-lg"
        >
          {configurable && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenNodeSettings(nodeId, defaultSettingsTab);
                }}
                className={`flex items-center gap-1 px-1.5 py-1 rounded-[4px] text-[11px] font-medium transition-colors ${
                  hasActiveSettings
                    ? 'text-primary hover:bg-primary/10'
                    : 'text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800'
                }`}
                title={
                  hasActiveSettings
                    ? `Configure node settings (${settingsCount} active override${settingsCount === 1 ? '' : 's'})`
                    : 'Configure node settings'
                }
                aria-label="Node settings"
              >
                <Settings size={12} />
                <span>Setting</span>
                {hasActiveSettings && (
                  <span className="text-[10px] font-mono tabular-nums">({settingsCount})</span>
                )}
              </button>
              <div className="w-px h-3.5 bg-zinc-800" />
            </>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDuplicateNode(nodeId);
            }}
            className="flex items-center gap-1 px-1.5 py-1 rounded-[4px] text-[11px] font-medium text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
            title="Duplicate node (Ctrl+D)"
            aria-label="Duplicate node"
          >
            <Copy size={12} />
            <span>Duplicate</span>
          </button>
          <div className="w-px h-3.5 bg-zinc-800" />
          <button
            type="button"
            disabled={!deletable}
            onClick={(e) => {
              e.stopPropagation();
              if (deletable) onDeleteNode(nodeId);
            }}
            className={`flex items-center gap-1 px-1.5 py-1 rounded-[4px] text-[11px] font-medium transition-colors ${
              deletable
                ? 'text-zinc-300 hover:text-semantic-error hover:bg-semantic-error/10'
                : 'text-zinc-600 cursor-not-allowed'
            }`}
            title={
              deletable
                ? 'Delete node (Del)'
                : 'Start node cannot be deleted when it is the only entry point'
            }
            aria-label="Delete node"
          >
            <Trash2 size={12} />
            <span>Delete</span>
          </button>
        </div>
      </NodeToolbar>

      {/* Quick-add: "+" just outside the right edge opens the picker and wires source -> new node */}
      <NodeToolbar
        isVisible={quickAddVisible}
        position={Position.Right}
        align="center"
        offset={22}
        className="z-30"
      >
        <button
          type="button"
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
          onClick={(e) => {
            e.stopPropagation();
            onQuickAddNode(nodeId);
          }}
          className="workflow-toolbar-enter nodrag nopan flex items-center justify-center w-5 h-5 rounded-[4px] bg-zinc-900 border border-zinc-750 text-zinc-400 shadow-lg hover:text-primary hover:border-primary transition-colors"
          title="Add connected node"
          aria-label="Add connected node"
        >
          <Plus size={12} />
        </button>
      </NodeToolbar>

      {/* Node Inner Content */}
      {children}

      {/* Manual Bottom-Right Corner Resize Grip */}
      {!canvasLocked && (
        <NodeResizeControl
          position="bottom-right"
          variant={ResizeControlVariant.Handle}
          minWidth={bounds.minWidth}
          minHeight={bounds.minHeight}
          maxWidth={bounds.maxWidth}
          maxHeight={bounds.maxHeight}
          style={RESIZE_CONTROL_STYLE}
          className="workflow-resize-grip nodrag"
          onResizeStart={() => {
            setResizing(true);
            onNodeResizeStart();
          }}
          onResize={(_e, params) => {
            onNodeResize(nodeId, params.width, params.height);
          }}
          onResizeEnd={(_e, params) => {
            setResizing(false);
            onNodeResizeEnd(nodeId, params.width, params.height);
          }}
        >
          <div
            onDoubleClick={(e) => {
              e.stopPropagation();
              onNodeResetSize(nodeId);
            }}
            title="Drag corner to resize · Double-click to reset size"
            className={`w-3.5 h-3.5 flex items-end justify-end cursor-nwse-resize transition-opacity duration-150 ${
              selected || hovered || resizing ? 'opacity-95 text-zinc-400' : 'opacity-40 text-zinc-500'
            }`}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true">
              <circle cx="8.5" cy="2" r="1" />
              <circle cx="5.2" cy="5.2" r="1" />
              <circle cx="8.5" cy="5.2" r="1" />
              <circle cx="2" cy="8.5" r="1" />
              <circle cx="5.2" cy="8.5" r="1" />
              <circle cx="8.5" cy="8.5" r="1" />
            </svg>
          </div>
        </NodeResizeControl>
      )}
    </div>
  );
};
