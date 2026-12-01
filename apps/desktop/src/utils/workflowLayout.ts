import type { WorkflowEdge, WorkflowNode } from '@api-lab/api-types';

export interface AutoLayoutOptions {
  startX?: number;
  startY?: number;
  columnGap?: number;
  rowGap?: number;
}

/**
 * Computes a deterministic left-to-right layered layout (Kahn topological layering
 * with barycenter vertical ordering) for workflow graphs.
 */
export function autoLayoutWorkflowNodes(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  options: AutoLayoutOptions = {}
): WorkflowNode[] {
  if (nodes.length === 0) return [];

  const startX = options.startX ?? 80;
  const startY = options.startY ?? 100;
  const columnGap = options.columnGap ?? 310;
  const rowGap = options.rowGap ?? 168;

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

  // Center shorter columns vertically relative to the tallest column
  const maxRows = Math.max(...Array.from(columns.values()).map((c) => c.length), 1);
  const positions = new Map<string, { x: number; y: number }>();

  for (const col of sortedCols) {
    const colNodes = columns.get(col)!;
    const verticalOffset = ((maxRows - colNodes.length) * rowGap) / 2;
    colNodes.forEach((node, rowIdx) => {
      positions.set(node.id, {
        x: Math.round(startX + col * columnGap),
        y: Math.round(startY + verticalOffset + rowIdx * rowGap),
      });
    });
  }

  return nodes.map((node) => ({
    ...node,
    position: positions.get(node.id) || node.position,
  }));
}
