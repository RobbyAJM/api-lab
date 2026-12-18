import type { WorkflowEdge, WorkflowNode } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { getNodeSizeBounds } from './workflowSchema.ts';
import { LOOP_LAYOUT_PADDING } from './workflowLoop.ts';

export interface AutoLayoutOptions {
  startX?: number;
  startY?: number;
  horizontalGap?: number;
  verticalGap?: number;
  /** Legacy compatibility aliases */
  columnGap?: number;
  rowGap?: number;
  measuredSizes?: ReadonlyMap<string, { width?: number; height?: number }>;
}

function getEffectiveNodeSize(
  node: WorkflowNode,
  measuredSizes?: ReadonlyMap<string, { width?: number; height?: number }>
): { width: number; height: number } {
  const bounds = getNodeSizeBounds(node.type);
  const measured = measuredSizes?.get(node.id);
  const width = node.width ?? measured?.width ?? bounds.defaultWidth;
  const height = node.height ?? measured?.height ?? bounds.defaultHeight ?? bounds.minHeight;
  return {
    width: Math.max(bounds.minWidth, width),
    height: Math.max(bounds.minHeight, height),
  };
}

interface LayoutUpdate {
  position?: { x: number; y: number };
  width?: number;
  height?: number;
}

/**
 * Computes a deterministic, size-aware left-to-right layered layout (Kahn topological
 * layering with barycenter vertical ordering) so manually resized nodes never overlap.
 *
 * Layout is hierarchical: children of each Loop container are arranged inside the loop
 * body (positions stay loop-relative) and the loop is resized to fit them; then the
 * top-level graph is arranged using those loop sizes. Children never leave their loop.
 * The layout itself runs in Rust (packages/app-logic); node sizes are worked out here.
 */
export function autoLayoutWorkflowNodes(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  options: AutoLayoutOptions = {}
): WorkflowNode[] {
  if (nodes.length === 0) return [];
  const loopBounds = getNodeSizeBounds('loop');
  const input = {
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type,
      parentId: node.parentId,
      y: node.position?.y,
      ...getEffectiveNodeSize(node, options.measuredSizes),
    })),
    edges: edges.map((edge) => ({ source: edge.source, target: edge.target })),
    options: {
      startX: options.startX,
      startY: options.startY,
      horizontalGap: options.horizontalGap,
      verticalGap: options.verticalGap,
      columnGap: options.columnGap,
    },
    frame: { ...LOOP_LAYOUT_PADDING, minWidth: loopBounds.minWidth, minHeight: loopBounds.minHeight },
  };
  const updates = unwrapAppLogic<Array<LayoutUpdate | null>>(appLogic.workflowAutoLayout(JSON.stringify(input)));
  return nodes.map((node, index) => {
    const update = updates[index];
    if (!update) return node;
    return {
      ...node,
      ...(update.width !== undefined ? { width: update.width } : {}),
      ...(update.height !== undefined ? { height: update.height } : {}),
      position: update.position ?? node.position,
    };
  });
}
