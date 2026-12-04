import type { WorkflowEdge, WorkflowNode } from '@api-lab/api-types';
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

/**
 * Computes a deterministic, size-aware left-to-right layered layout (Kahn topological
 * layering with barycenter vertical ordering) so manually resized nodes never overlap.
 *
 * Layout is hierarchical: children of each Loop container are arranged inside the loop
 * body (positions stay loop-relative) and the loop is resized to fit them; then the
 * top-level graph is arranged using those loop sizes. Children never leave their loop.
 */
export function autoLayoutWorkflowNodes(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  options: AutoLayoutOptions = {}
): WorkflowNode[] {
  if (nodes.length === 0) return [];

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const isChild = (n: WorkflowNode) => Boolean(n.parentId && byId.has(n.parentId));
  const updated = new Map<string, WorkflowNode>();

  // 1. Arrange each loop's children inside its body and size the loop to fit them.
  for (const loop of nodes) {
    if (loop.type !== 'loop') continue;
    const children = nodes.filter((n) => n.parentId === loop.id);
    if (children.length === 0) continue;
    const childPositions = layoutLayer(children, edges, {
      ...options,
      startX: LOOP_LAYOUT_PADDING.left,
      startY: LOOP_LAYOUT_PADDING.top,
    });
    let maxX = 0;
    let maxY = 0;
    for (const child of children) {
      const pos = childPositions.get(child.id) ?? child.position;
      const size = getEffectiveNodeSize(child, options.measuredSizes);
      maxX = Math.max(maxX, pos.x + size.width);
      maxY = Math.max(maxY, pos.y + size.height);
      updated.set(child.id, { ...child, position: pos });
    }
    const bounds = getNodeSizeBounds('loop');
    updated.set(loop.id, {
      ...loop,
      width: Math.max(bounds.minWidth, Math.ceil(maxX + LOOP_LAYOUT_PADDING.right)),
      height: Math.max(bounds.minHeight, Math.ceil(maxY + LOOP_LAYOUT_PADDING.bottom)),
    });
  }

  // 2. Arrange the top-level graph with the (possibly resized) loops.
  const topLevel = nodes.filter((n) => !isChild(n)).map((n) => updated.get(n.id) ?? n);
  const topPositions = layoutLayer(topLevel, edges, options);
  for (const node of topLevel) {
    updated.set(node.id, { ...node, position: topPositions.get(node.id) ?? node.position });
  }

  return nodes.map((node) => updated.get(node.id) ?? node);
}

/** Flat layered layout of one level (top-level nodes, or the children of one loop). */
function layoutLayer(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  options: AutoLayoutOptions
): Map<string, { x: number; y: number }> {
  if (nodes.length === 0) return new Map();

  const startX = options.startX ?? 80;
  const startY = options.startY ?? 100;
  const horizontalGap = options.horizontalGap ?? 84;
  const verticalGap = options.verticalGap ?? 52;

  const nodeIds = new Set(nodes.map((n) => n.id));
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    if (edge.source === edge.target) continue;
    outgoing.get(edge.source)!.push(edge.target);
    incoming.get(edge.target)!.push(edge.source);
    inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
  }

  // Assign topological column (longest path from roots)
  const layer = new Map<string, number>();
  const queue: string[] = [];

  for (const node of nodes) {
    if ((inDegree.get(node.id) || 0) === 0) {
      layer.set(node.id, 0);
      queue.push(node.id);
    }
  }

  const remainingInDegree = new Map(inDegree);
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const currLayer = layer.get(curr) ?? 0;
    for (const next of outgoing.get(curr) || []) {
      const nextLayer = Math.max(layer.get(next) ?? 0, currLayer + 1);
      layer.set(next, nextLayer);
      const deg = (remainingInDegree.get(next) || 1) - 1;
      remainingInDegree.set(next, deg);
      if (deg <= 0) {
        queue.push(next);
      }
    }
  }

  // Any remaining nodes (if disconnected or cyclic fallback) get placed at layer 0
  for (const node of nodes) {
    if (!layer.has(node.id)) {
      layer.set(node.id, 0);
    }
  }

  // Group nodes by column
  const columns = new Map<number, WorkflowNode[]>();
  for (const node of nodes) {
    const col = layer.get(node.id) ?? 0;
    const list = columns.get(col) || [];
    list.push(node);
    columns.set(col, list);
  }

  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  const yIndex = new Map<string, number>();
  const sizeById = new Map<string, { width: number; height: number }>(
    nodes.map((n) => [n.id, getEffectiveNodeSize(n, options.measuredSizes)])
  );

  // Order within each column using barycenter of parents to minimize edge crossings
  for (const col of sortedCols) {
    const colNodes = columns.get(col)!;
    colNodes.sort((a, b) => {
      const parentsA = incoming.get(a.id) || [];
      const parentsB = incoming.get(b.id) || [];
      const avgA =
        parentsA.length > 0
          ? parentsA.reduce((acc, pid) => acc + (yIndex.get(pid) ?? 0), 0) / parentsA.length
          : a.position.y;
      const avgB =
        parentsB.length > 0
          ? parentsB.reduce((acc, pid) => acc + (yIndex.get(pid) ?? 0), 0) / parentsB.length
          : b.position.y;
      if (avgA !== avgB) return avgA - avgB;
      return a.id.localeCompare(b.id);
    });
    colNodes.forEach((node, idx) => {
      yIndex.set(node.id, idx);
    });
  }

  // Compute total height per column and dynamic X per column using actual max width
  const colTotalHeights = new Map<number, number>();
  let maxColumnHeight = 0;
  for (const col of sortedCols) {
    const colNodes = columns.get(col)!;
    const totalH =
      colNodes.reduce((acc, n) => acc + sizeById.get(n.id)!.height, 0) +
      Math.max(0, colNodes.length - 1) * verticalGap;
    colTotalHeights.set(col, totalH);
    if (totalH > maxColumnHeight) maxColumnHeight = totalH;
  }

  const positions = new Map<string, { x: number; y: number }>();
  let cursorX = startX;

  for (const col of sortedCols) {
    const colNodes = columns.get(col)!;
    const colMaxW = Math.max(...colNodes.map((n) => sizeById.get(n.id)!.width), 240);
    const totalH = colTotalHeights.get(col) ?? 0;
    let cursorY = startY + (maxColumnHeight - totalH) / 2;

    for (const node of colNodes) {
      positions.set(node.id, {
        x: Math.round(cursorX),
        y: Math.round(cursorY),
      });
      cursorY += sizeById.get(node.id)!.height + verticalGap;
    }

    const stepX = options.columnGap !== undefined
      ? Math.max(options.columnGap, colMaxW + horizontalGap)
      : colMaxW + horizontalGap;
    cursorX += stepX;
  }

  return positions;
}
