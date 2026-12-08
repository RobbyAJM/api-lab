import React, { createContext, useContext } from 'react';
import type {
  WorkflowNodeData,
  WorkflowNodeType,
  WorkflowRunMode,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';

export type WorkflowInspectorTab = 'config' | 'inputs' | 'scripts' | 'assert' | 'output';

export interface ActiveConnectionDrag {
  nodeId: string;
  handleId: string | null;
  handleType: 'source' | 'target';
}

export interface WorkflowCanvasContextValue {
  activeEnvironmentName: string | null;
  workspaceEndpoints: WorkspaceEndpointSummary[];
  fileConnectedNodeIds: ReadonlySet<string>;
  canvasLocked: boolean;
  connectingFrom: ActiveConnectionDrag | null;
  canDeleteNode: (nodeId: string, nodeType: WorkflowNodeType) => boolean;
  onDuplicateNode: (nodeId: string) => void;
  /** Opens the node picker; the picked node is placed right of `nodeId` and wired from it. */
  onQuickAddNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onUpdateNodeData: (nodeId: string, patch: Partial<WorkflowNodeData>) => void;
  onOpenNodeSettings: (nodeId: string, tab?: WorkflowInspectorTab) => void;
  onOpenEndpointTab: (endpointId: string) => void;
  onNodeResizeStart: () => void;
  onNodeResize: (nodeId: string, width: number, height: number) => void;
  onNodeResizeEnd: (nodeId: string, width: number, height: number) => void;
  onNodeResetSize: (nodeId: string) => void;
  onChangeRunMode: (mode: WorkflowRunMode) => void;
}

const noop = () => {};

const EMPTY_FILE_NODE_IDS: ReadonlySet<string> = new Set();

const defaultContext: WorkflowCanvasContextValue = {
  activeEnvironmentName: null,
  workspaceEndpoints: [],
  fileConnectedNodeIds: EMPTY_FILE_NODE_IDS,
  canvasLocked: false,
  connectingFrom: null,
  canDeleteNode: () => true,
  onDuplicateNode: noop,
  onQuickAddNode: noop,
  onDeleteNode: noop,
  onUpdateNodeData: noop,
  onOpenNodeSettings: noop,
  onOpenEndpointTab: noop,
  onNodeResizeStart: noop,
  onNodeResize: noop,
  onNodeResizeEnd: noop,
  onNodeResetSize: noop,
  onChangeRunMode: noop,
};

export const WorkflowCanvasContext = createContext<WorkflowCanvasContextValue>(defaultContext);

export const WorkflowCanvasProvider: React.FC<{
  value: WorkflowCanvasContextValue;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <WorkflowCanvasContext.Provider value={value}>{children}</WorkflowCanvasContext.Provider>
);

export function useWorkflowCanvasActions(): WorkflowCanvasContextValue {
  return useContext(WorkflowCanvasContext);
}

/**
 * Live Loop drop feedback while a node is dragged, keyed by loop id. Kept in its own
 * context so drag updates only re-render Loop cards, not every node on the canvas.
 */
export type LoopDropHints = Readonly<Record<string, 'enter' | 'keep' | 'leave'>> | null;

export const LoopDropHintContext = createContext<LoopDropHints>(null);

export function useLoopDropHint(loopId: string): 'enter' | 'keep' | 'leave' | null {
  return useContext(LoopDropHintContext)?.[loopId] ?? null;
}
