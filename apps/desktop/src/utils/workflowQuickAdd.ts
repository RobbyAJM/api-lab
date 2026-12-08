import type { WorkflowDefinition, WorkflowNode } from '@api-lab/api-types';
import { getNodePortLayout, getNodeSizeBounds, validateWorkflowConnection, createWorkflowId } from './workflowSchema.ts';
import { getDefaultTargetHandleForNode } from './workflowTemplates.ts';
import { canNodeBeInsideLoop, fitLoopToChildren, type NodeSize, type NodeSizeResolver } from './workflowLoop.ts';

/** Horizontal gap between a source node and a quick-added node on its right. */
export const QUICK_ADD_HORIZONTAL_GAP = 84;
/** Vertical gap used when stepping a quick-added node below an occupied slot. */
export const QUICK_ADD_VERTICAL_GAP = 40;
const MAX_PLACEMENT_ATTEMPTS = 64;

export const defaultQuickAddSizeOf: NodeSizeResolver = (n) => {
  const bounds = getNodeSizeBounds(n.type);
  return {
    width: n.width ?? bounds.defaultWidth,
    height: n.height ?? bounds.defaultHeight ?? bounds.minHeight,
  };
};

/**
 * Whether a node can spawn a connected follow-up node via the "+" quick-add button.
 * Terminal nodes (Display), Notes and File Assets (which only feed HTTP file inputs) cannot.
 */
export function canQuickAddFromNode(node: Pick<WorkflowNode, 'type'>): boolean {
  if (node.type === 'note' || node.type === 'file_asset' || node.type === 'display') return false;
  return getNodePortLayout(node.type).outputs.length > 0;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function overlaps(a: Rect, b: Rect, margin: number): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width + margin > b.x &&
    a.y < b.y + b.height + margin &&
    a.y + a.height + margin > b.y
  );
}

/**
 * Finds a free slot to the right of `source` (in the source's own coordinate space, so
 * loop children stay loop-relative). Starts level with the source and steps downward past
 * any sibling that would overlap the new node.
 */
export function computeQuickAddPosition(
  source: WorkflowNode,
  nodes: readonly WorkflowNode[],
  newSize: NodeSize,
  sizeOf: NodeSizeResolver = defaultQuickAddSizeOf
): { x: number; y: number } {
  const srcSize = sizeOf(source);
  const parentId = source.parentId ?? null;
  const siblings: Rect[] = nodes
    .filter((n) => (n.parentId ?? null) === parentId)
    .map((n) => ({ x: n.position.x, y: n.position.y, ...sizeOf(n) }));

  const x = Math.round(source.position.x + srcSize.width + QUICK_ADD_HORIZONTAL_GAP);
  let y = Math.round(source.position.y);
  for (let i = 0; i < MAX_PLACEMENT_ATTEMPTS; i++) {
    const candidate: Rect = { x, y, width: newSize.width, height: newSize.height };
    const blockers = siblings.filter((s) => overlaps(candidate, s, QUICK_ADD_VERTICAL_GAP / 2));
    if (blockers.length === 0) break;
    y = Math.round(Math.max(...blockers.map((b) => b.y + b.height)) + QUICK_ADD_VERTICAL_GAP);
  }
  return { x, y };
}

export interface QuickAddResult {
  definition: WorkflowDefinition;
  /** True when an edge from the source to the new node was created. */
  connected: boolean;
  /** Validation reason when the edge was rejected (node is still inserted). */
  reason?: string;
}

/**
 * Inserts `node` to the right of `sourceId` and wires source → node. The node joins the
 * source's Loop (when allowed) so the edge stays inside one loop scope; the loop grows to fit.
 * The edge is only added when `validateWorkflowConnection` accepts it.
 */
export function applyQuickAddNode(
  definition: WorkflowDefinition,
  sourceId: string,
  sourceHandle: string | null,
  node: WorkflowNode,
  sizeOf: NodeSizeResolver = defaultQuickAddSizeOf,
  edgeId: string = createWorkflowId('edge')
): QuickAddResult {
  const source = definition.nodes.find((n) => n.id === sourceId);
  if (!source) {
    return {
      definition: { ...definition, nodes: [...definition.nodes, node] },
      connected: false,
      reason: 'Source node no longer exists.',
    };
  }

  const parentId =
    source.parentId && canNodeBeInsideLoop(node.type) ? source.parentId : undefined;
  // A node that can't live in the source's loop is placed right of the loop instead
  // (the edge is then rejected by validation as a loop-boundary crossing).
  const anchor =
    !parentId && source.parentId
      ? definition.nodes.find((n) => n.id === source.parentId) ?? source
      : source;
  const { parentId: _drop, ...rest } = node;
  const placed: WorkflowNode = {
    ...rest,
    ...(parentId ? { parentId } : {}),
    position: computeQuickAddPosition(anchor, definition.nodes, sizeOf(node), sizeOf),
  };

  let nodes: readonly WorkflowNode[] = [...definition.nodes, placed];
  if (parentId) nodes = fitLoopToChildren(nodes, parentId, sizeOf);
  const nodeList = [...nodes];

  const handle = sourceHandle ?? getNodePortLayout(source.type).outputs[0]?.id ?? null;
  const targetHandle = getDefaultTargetHandleForNode(placed);
  const check = validateWorkflowConnection(nodeList, definition.edges, {
    source: sourceId,
    target: placed.id,
    sourceHandle: handle,
    targetHandle,
  });
  if (!check.valid) {
    return { definition: { ...definition, nodes: nodeList }, connected: false, reason: check.reason };
  }
  return {
    definition: {
      ...definition,
      nodes: nodeList,
      edges: [
        ...definition.edges,
        {
          id: edgeId,
          source: sourceId,
          target: placed.id,
          sourceHandle: handle,
          targetHandle,
          animated: true,
        },
      ],
    },
    connected: true,
  };
}
