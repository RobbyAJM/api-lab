import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeType,
} from '@api-lab/api-types';

/** Hard ceiling on iterations so a typo (e.g. 1e9) cannot freeze the runner. */
export const LOOP_MAX_ITERATIONS = 1000;
export const LOOP_DEFAULT_COUNT = 3;

/** Variable keys exposed to nodes running inside a Loop iteration. */
export const LOOP_INDEX_VAR = 'loop.index';
export const LOOP_ITERATION_VAR = 'loop.iteration';
export const LOOP_COUNT_VAR = 'loop.count';

/** Node types that may never be placed inside a Loop container. */
const NON_NESTABLE_TYPES: ReadonlySet<WorkflowNodeType> = new Set<WorkflowNodeType>([
  'start',
  'loop',
]);

export interface LoopProgress {
  completed: number;
  total: number;
  failed: number;
}

export interface LoopIterationStepLike {
  nodeId: string;
  nodeLabel: string;
  status: string;
  error?: string;
  durationMs?: number;
  output?: { body?: unknown; result?: unknown; body_text?: string; error?: string };
}

export interface LoopIterationResult {
  index: number;
  status: 'passed' | 'failed' | 'stopped';
  error?: string;
  /** Output of the last step that completed in this iteration */
  output: unknown;
  /** Output of every inner step in this iteration keyed by node label */
  nodes: Record<string, unknown>;
}

export interface LoopAggregate {
  status: 'passed' | 'failed' | 'stopped';
  total: number;
  completed: number;
  failed: number;
  iterations: LoopIterationResult[];
}

/**
 * Coerces a user-entered loop count into a safe integer in `[0, LOOP_MAX_ITERATIONS]`.
 * Missing / invalid values fall back to `LOOP_DEFAULT_COUNT`.
 */
export function normalizeLoopCount(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return LOOP_DEFAULT_COUNT;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) return LOOP_DEFAULT_COUNT;
  return Math.max(0, Math.min(LOOP_MAX_ITERATIONS, Math.floor(num)));
}

export function canNodeBeInsideLoop(type: WorkflowNodeType): boolean {
  return !NON_NESTABLE_TYPES.has(type);
}

/** Direct children of a loop container. */
export function getLoopChildNodes(nodes: readonly WorkflowNode[], loopId: string): WorkflowNode[] {
  return nodes.filter((n) => n.parentId === loopId);
}

/**
 * Inner nodes that start each iteration: executable children with no incoming edge from another
 * child of the same loop (file-asset wires do not count as control flow).
 */
export function getLoopEntryNodes(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  loopId: string
): WorkflowNode[] {
  const children = getLoopChildNodes(nodes, loopId);
  const childById = new Map(children.map((c) => [c.id, c]));
  const hasInnerIncoming = new Set<string>();
  for (const e of edges) {
    const src = childById.get(e.source);
    if (!src || src.type === 'file_asset') continue;
    if (childById.has(e.target)) hasInnerIncoming.add(e.target);
  }
  return children.filter(
    (c) => c.type !== 'file_asset' && c.type !== 'note' && !hasInnerIncoming.has(c.id)
  );
}

/**
 * Returns a copy of `base` variables with `loop.index` (0-based), `loop.iteration` (1-based)
 * and `loop.count` set for the given iteration.
 */
export function buildLoopIterationVariables(
  base: Record<string, string>,
  index: number,
  count: number
): Record<string, string> {
  return {
    ...base,
    [LOOP_INDEX_VAR]: String(index),
    [LOOP_ITERATION_VAR]: String(index + 1),
    [LOOP_COUNT_VAR]: String(count),
  };
}

export function isLoopVariableKey(key: string): boolean {
  return key === LOOP_INDEX_VAR || key === LOOP_ITERATION_VAR || key === LOOP_COUNT_VAR;
}

function pickStepValue(step: LoopIterationStepLike): unknown {
  const out = step.output;
  if (!out) return step.error ?? null;
  if (out.result !== undefined) return out.result;
  if (out.body !== undefined) return out.body;
  if (out.body_text !== undefined) return out.body_text;
  return out.error ?? step.error ?? null;
}

/**
 * Builds a single iteration result from the inner steps it produced (in completion order).
 */
export function summarizeLoopIteration(
  index: number,
  steps: readonly LoopIterationStepLike[],
  aborted = false
): LoopIterationResult {
  const nodes: Record<string, unknown> = {};
  for (const step of steps) {
    nodes[step.nodeLabel || step.nodeId] = pickStepValue(step);
  }
  const failedStep = steps.find((s) => s.status === 'failed');
  const last = steps.length > 0 ? steps[steps.length - 1] : undefined;
  const status: LoopIterationResult['status'] = failedStep
    ? 'failed'
    : aborted
    ? 'stopped'
    : 'passed';
  return {
    index,
    status,
    ...(failedStep ? { error: failedStep.error || failedStep.output?.error || 'Step failed' } : {}),
    output: last ? pickStepValue(last) : null,
    nodes,
  };
}

/**
 * Combines iteration results into the loop node's output.
 * `aborted` marks a cancelled run; a run that stopped at a failing iteration is `failed`.
 */
export function aggregateLoopResults(
  total: number,
  iterations: readonly LoopIterationResult[],
  aborted = false
): LoopAggregate {
  const failed = iterations.filter((it) => it.status === 'failed').length;
  const completed = iterations.filter((it) => it.status !== 'stopped').length;
  const status: LoopAggregate['status'] =
    failed > 0 ? 'failed' : aborted || completed < total ? 'stopped' : 'passed';
  return { status, total, completed, failed, iterations: [...iterations] };
}

/** Decides whether the loop continues after an iteration finished. */
export function shouldContinueLoop(
  result: LoopIterationResult,
  continueOnError: boolean,
  aborted: boolean
): boolean {
  if (aborted) return false;
  if (result.status === 'failed') return continueOnError;
  return result.status === 'passed';
}

export function formatLoopProgress(progress: LoopProgress | undefined): string {
  if (!progress) return '';
  return `${progress.completed} / ${progress.total}`;
}

/** Progress ratio in `[0, 1]`; an empty loop (N = 0) counts as complete. */
export function getLoopProgressRatio(progress: LoopProgress | undefined): number {
  if (!progress) return 0;
  if (progress.total <= 0) return 1;
  return Math.max(0, Math.min(1, progress.completed / progress.total));
}

// ---------------------------------------------------------------------------
// Canvas containment (drag a node into / out of a Loop container)
// ---------------------------------------------------------------------------

export interface NodeSize {
  width: number;
  height: number;
}

export type NodeSizeResolver = (node: WorkflowNode) => NodeSize;

export interface LoopBodyPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Minimum gap kept between a Loop's frame and its children. `top` clears the
 * 36px header band so children never cover the title, count, or ports.
 */
export const LOOP_FIT_PADDING: LoopBodyPadding = { top: 44, right: 12, bottom: 12, left: 12 };

/** Roomier padding used when Auto-Arrange lays children out inside a Loop body. */
export const LOOP_LAYOUT_PADDING: LoopBodyPadding = { top: 64, right: 32, bottom: 32, left: 32 };

interface ChildBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function getLoopChildBounds(
  children: readonly WorkflowNode[],
  sizeOf: NodeSizeResolver
): ChildBounds | null {
  if (children.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of children) {
    const size = sizeOf(c);
    minX = Math.min(minX, c.position.x);
    minY = Math.min(minY, c.position.y);
    maxX = Math.max(maxX, c.position.x + size.width);
    maxY = Math.max(maxY, c.position.y + size.height);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Smallest size a Loop may be resized to so every child stays fully inside its body.
 * Returns null when the loop has no children.
 */
export function getLoopMinSizeForChildren(
  nodes: readonly WorkflowNode[],
  loopId: string,
  sizeOf: NodeSizeResolver,
  padding: LoopBodyPadding = LOOP_FIT_PADDING
): NodeSize | null {
  const bounds = getLoopChildBounds(getLoopChildNodes(nodes, loopId), sizeOf);
  if (!bounds) return null;
  return {
    width: Math.ceil(bounds.maxX + padding.right),
    height: Math.ceil(bounds.maxY + padding.bottom),
  };
}

/** Clamps a requested Loop size so it never shrinks past its children. */
export function clampLoopSizeToChildren(
  nodes: readonly WorkflowNode[],
  loopId: string,
  size: NodeSize,
  sizeOf: NodeSizeResolver
): NodeSize {
  const min = getLoopMinSizeForChildren(nodes, loopId, sizeOf);
  if (!min) return size;
  return { width: Math.max(size.width, min.width), height: Math.max(size.height, min.height) };
}

/**
 * Grows a Loop so all of its children sit fully inside its body (never shrinks).
 * Children poking past the left/top edge shift the loop left/up and its children
 * right/down by the same amount, so nothing moves on screen except the frame.
 * Returns the same array reference when the loop already fits.
 */
export function fitLoopToChildren(
  nodes: readonly WorkflowNode[],
  loopId: string,
  sizeOf: NodeSizeResolver,
  padding: LoopBodyPadding = LOOP_FIT_PADDING
): readonly WorkflowNode[] {
  const loop = nodes.find((n) => n.id === loopId);
  if (!loop || loop.type !== 'loop') return nodes;
  const bounds = getLoopChildBounds(getLoopChildNodes(nodes, loopId), sizeOf);
  if (!bounds) return nodes;

  const shiftX = Math.max(0, Math.ceil(padding.left - bounds.minX));
  const shiftY = Math.max(0, Math.ceil(padding.top - bounds.minY));
  const loopSize = sizeOf(loop);
  const width = Math.max(loopSize.width + shiftX, Math.ceil(bounds.maxX + shiftX + padding.right));
  const height = Math.max(loopSize.height + shiftY, Math.ceil(bounds.maxY + shiftY + padding.bottom));

  if (shiftX === 0 && shiftY === 0 && width === loopSize.width && height === loopSize.height) {
    return nodes;
  }

  return nodes.map((n) => {
    if (n.id === loopId) {
      return {
        ...n,
        position: { x: n.position.x - shiftX, y: n.position.y - shiftY },
        width,
        height,
      };
    }
    if (n.parentId === loopId && (shiftX !== 0 || shiftY !== 0)) {
      return { ...n, position: { x: n.position.x + shiftX, y: n.position.y + shiftY } };
    }
    return n;
  });
}

export function getNodeAbsolutePosition(
  node: WorkflowNode,
  nodesById: ReadonlyMap<string, WorkflowNode>
): { x: number; y: number } {
  let x = node.position.x;
  let y = node.position.y;
  let parentId = node.parentId;
  const guard = new Set<string>();
  while (parentId && !guard.has(parentId)) {
    guard.add(parentId);
    const parent = nodesById.get(parentId);
    if (!parent) break;
    x += parent.position.x;
    y += parent.position.y;
    parentId = parent.parentId;
  }
  return { x, y };
}

/**
 * Finds the loop container whose bounds contain the center of `node` (absolute coordinates).
 */
export function findLoopContainerForNode(
  node: WorkflowNode,
  nodes: readonly WorkflowNode[],
  sizeOf: NodeSizeResolver
): WorkflowNode | null {
  if (!canNodeBeInsideLoop(node.type)) return null;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const abs = getNodeAbsolutePosition(node, byId);
  const size = sizeOf(node);
  const cx = abs.x + size.width / 2;
  const cy = abs.y + size.height / 2;
  let best: WorkflowNode | null = null;
  let bestArea = Infinity;
  for (const candidate of nodes) {
    if (candidate.type !== 'loop' || candidate.id === node.id) continue;
    const cAbs = getNodeAbsolutePosition(candidate, byId);
    const cSize = sizeOf(candidate);
    const inside =
      cx >= cAbs.x && cx <= cAbs.x + cSize.width && cy >= cAbs.y && cy <= cAbs.y + cSize.height;
    if (inside && cSize.width * cSize.height < bestArea) {
      best = candidate;
      bestArea = cSize.width * cSize.height;
    }
  }
  return best;
}

/**
 * Orders nodes so every parent precedes its children (React Flow requirement), keeping the
 * relative order otherwise. Returns the same array reference when already ordered.
 */
export function orderNodesParentFirst<T extends { id: string; parentId?: string }>(
  nodes: readonly T[]
): readonly T[] {
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const ordered = nodes.every((n, i) => !n.parentId || (index.get(n.parentId) ?? -1) < i);
  if (ordered) return nodes;
  const out: T[] = [];
  const placed = new Set<string>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const place = (n: T, guard: Set<string>) => {
    if (placed.has(n.id) || guard.has(n.id)) return;
    guard.add(n.id);
    const parent = n.parentId ? byId.get(n.parentId) : undefined;
    if (parent) place(parent, guard);
    placed.add(n.id);
    out.push(n);
  };
  for (const n of nodes) place(n, new Set());
  return out;
}

export interface LoopContainmentOptions {
  /**
   * When false (default), nodes already inside a Loop stay glued to it and the Loop grows
   * to fit them. When true (Alt+drag), children may leave their Loop or move to another.
   */
  detachFromParent?: boolean;
}

export type LoopDropHintKind = 'enter' | 'keep' | 'leave';

/** True when a drag event was made with Alt held (the "pull out of Loop" modifier). */
export function isAltDragEvent(event: unknown): boolean {
  return Boolean(
    event && typeof event === 'object' && 'altKey' in event && (event as { altKey?: boolean }).altKey
  );
}

/**
 * Describes what releasing a dragged node right now would do to Loop containers:
 * `enter` = node joins this loop, `keep` = child stays glued to this loop,
 * `leave` = child is pulled out of this loop (Alt+drag).
 */
export function computeLoopDropHint(
  node: WorkflowNode,
  nodes: readonly WorkflowNode[],
  sizeOf: NodeSizeResolver,
  detachFromParent: boolean
): Readonly<Record<string, LoopDropHintKind>> | null {
  if (node.type === 'loop') return null;
  const parentId = node.parentId;
  const parentExists = parentId ? nodes.some((n) => n.id === parentId) : false;
  if (parentId && parentExists && !detachFromParent) {
    return { [parentId]: 'keep' };
  }
  const container = findLoopContainerForNode(node, nodes, sizeOf);
  const hint: Record<string, LoopDropHintKind> = {};
  if (parentId && parentExists) {
    hint[parentId] = container?.id === parentId ? 'keep' : 'leave';
  }
  if (container && container.id !== parentId) hint[container.id] = 'enter';
  return Object.keys(hint).length > 0 ? hint : null;
}

/**
 * Re-parents the given nodes after a drag: a node dropped inside a Loop becomes its child
 * (position converted to loop-relative). Children stay glued to their Loop unless
 * `detachFromParent` is set, in which case a child dragged out becomes top-level again.
 * Every Loop that ends up with moved children grows to fit them.
 * Edges that would cross the loop boundary after the move are removed.
 * Returns the same definition reference when nothing changed.
 */
export function applyLoopContainment(
  definition: WorkflowDefinition,
  movedNodeIds: readonly string[],
  sizeOf: NodeSizeResolver,
  options: LoopContainmentOptions = {}
): WorkflowDefinition {
  let nodes = definition.nodes;
  let changed = false;
  const loopsToFit = new Set<string>();
  for (const id of movedNodeIds) {
    const node = nodes.find((n) => n.id === id);
    if (!node || node.type === 'loop') continue;
    const parentExists = node.parentId ? nodes.some((n) => n.id === node.parentId) : false;
    if (node.parentId && parentExists && !options.detachFromParent) {
      loopsToFit.add(node.parentId);
      continue;
    }
    const container = findLoopContainerForNode(node, nodes, sizeOf);
    if (container) loopsToFit.add(container.id);
    const nextParentId = container?.id;
    if ((node.parentId ?? undefined) === nextParentId) continue;
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const abs = getNodeAbsolutePosition(node, byId);
    const nextPosition = container
      ? {
          x: Math.round(abs.x - getNodeAbsolutePosition(container, byId).x),
          y: Math.round(abs.y - getNodeAbsolutePosition(container, byId).y),
        }
      : { x: Math.round(abs.x), y: Math.round(abs.y) };
    const { parentId: _drop, ...rest } = node;
    const nextNode: WorkflowNode = container
      ? { ...rest, parentId: container.id, position: nextPosition }
      : { ...rest, position: nextPosition };
    nodes = nodes.map((n) => (n.id === id ? nextNode : n));
    changed = true;
  }
  for (const loopId of loopsToFit) {
    const fitted = fitLoopToChildren(nodes, loopId, sizeOf);
    if (fitted !== nodes) {
      nodes = fitted as WorkflowNode[];
      changed = true;
    }
  }
  if (!changed) return definition;
  const orderedNodes = orderNodesParentFirst(nodes) as WorkflowNode[];
  const edges = removeLoopBoundaryEdges(orderedNodes, definition.edges);
  return { ...definition, nodes: [...orderedNodes], edges };
}

/**
 * Returns the reason an edge would illegally cross a loop boundary, or null when allowed.
 * File-asset wires may cross freely because file assets are not executed.
 */
export function getLoopBoundaryViolation(
  sourceNode: WorkflowNode,
  targetNode: WorkflowNode
): string | null {
  if (sourceNode.type === 'file_asset') return null;
  const srcParent = sourceNode.parentId ?? null;
  const tgtParent = targetNode.parentId ?? null;
  if (srcParent === tgtParent) return null;
  if (tgtParent && tgtParent === sourceNode.id) {
    return 'Inner nodes start automatically on every iteration; no wire from the Loop is needed.';
  }
  if (srcParent) {
    return "Nodes inside a Loop can't connect outside it: use the Loop's Done output.";
  }
  return 'Nodes inside a Loop run per iteration: connect to the Loop node instead.';
}

export function removeLoopBoundaryEdges(
  nodes: readonly WorkflowNode[],
  edges: WorkflowEdge[]
): WorkflowEdge[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const next = edges.filter((e) => {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) return true;
    return getLoopBoundaryViolation(s, t) === null;
  });
  return next.length === edges.length ? edges : next;
}

/**
 * Collects the ids to delete when removing nodes: loop containers take their children with them.
 */
export function expandNodeRemovalWithChildren(
  nodes: readonly WorkflowNode[],
  ids: Iterable<string>
): Set<string> {
  const out = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of nodes) {
      if (n.parentId && out.has(n.parentId) && !out.has(n.id)) {
        out.add(n.id);
        grew = true;
      }
    }
  }
  return out;
}
