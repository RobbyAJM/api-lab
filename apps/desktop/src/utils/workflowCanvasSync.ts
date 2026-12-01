import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeData,
  WorkflowNodeType,
} from '@api-lab/api-types';
import { normalizeWorkflowDefinitionForDirtyCheck } from './workflowSchema.ts';

export interface NodeMeasuredSize {
  width?: number;
  height?: number;
}

export interface NodeChangeLike {
  type: string;
  id?: string;
  position?: { x: number; y: number };
  dimensions?: { width: number; height: number };
  selected?: boolean;
  dragging?: boolean;
}

export interface EdgeChangeLike {
  type: string;
  id?: string;
  selected?: boolean;
}

export interface WorkflowNodeChangeResult {
  changed: boolean;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  removedIds: string[];
  selectedNodeId?: string | null;
  hasSelectionChange: boolean;
}

export interface WorkflowEdgeChangeResult {
  changed: boolean;
  edges: WorkflowEdge[];
}

export interface ProjectedCanvasNodeData extends WorkflowNodeData {
  nodeType: WorkflowNodeType;
  liveState?: unknown;
  isMissingEndpoint?: boolean;
  [key: string]: unknown;
}

export interface ProjectedCanvasNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  selected: boolean;
  measured?: NodeMeasuredSize;
  data: ProjectedCanvasNodeData;
}

export interface ProjectedNodeCacheEntry {
  sourceNode: WorkflowNode;
  selected: boolean;
  measuredWidth?: number;
  measuredHeight?: number;
  liveState: unknown;
  isMissingEndpoint: boolean;
  projected: ProjectedCanvasNode;
}

export interface EdgePulseLike {
  tone?: 'active' | 'pass' | 'fail' | 'trigger';
  count?: number;
  lastPulseAt?: number;
}

export interface ProjectedCanvasEdgeData {
  animateEdges: boolean;
  isWorkflowRunning: boolean;
  isSourceListening: boolean;
  pulseTone?: 'active' | 'pass' | 'fail' | 'trigger';
  pulseCount?: number;
  lastPulseAt?: number;
  edgeLabel?: string;
  onDeleteEdge?: (id: string) => void;
  [key: string]: unknown;
}

export interface ProjectedCanvasEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  selected: boolean;
  type: string;
  data: ProjectedCanvasEdgeData;
}

export interface ProjectedEdgeCacheEntry {
  sourceEdge: WorkflowEdge;
  selected: boolean;
  animateEdges: boolean;
  isWorkflowRunning: boolean;
  isSourceListening: boolean;
  pulse: EdgePulseLike | undefined;
  onDeleteEdge: ((id: string) => void) | undefined;
  projected: ProjectedCanvasEdge;
}

/**
 * Ensures a workflow definition loaded from server/draft always has valid `nodes` and `edges`
 * arrays so React Flow never crashes or loops on malformed/empty definitions.
 */
export function normalizeWorkflowDefinition(
  def: WorkflowDefinition | null | undefined,
  fallback: () => WorkflowDefinition
): WorkflowDefinition {
  if (!def || typeof def !== 'object') {
    return fallback();
  }
  const base = fallback();
  return {
    schema_version:
      typeof def.schema_version === 'number' ? def.schema_version : base.schema_version,
    nodes: Array.isArray(def.nodes) ? def.nodes : [],
    edges: Array.isArray(def.edges) ? def.edges : [],
    variables: Array.isArray(def.variables) ? def.variables : [],
    settings: def.settings ? { ...base.settings, ...def.settings } : base.settings,
  };
}

/**
 * Synchronously records React Flow `dimensions` measurements and clears deleted IDs
 * outside of React state updaters so `measured` metadata stays pure and always available.
 */
export function recordNodeDimensionChanges(
  changes: Iterable<NodeChangeLike>,
  measuredMap: Map<string, NodeMeasuredSize>
): boolean {
  let changed = false;
  for (const change of changes) {
    if (change.type === 'dimensions' && change.id && change.dimensions) {
      const { width, height } = change.dimensions;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        continue;
      }
      const prev = measuredMap.get(change.id);
      if (!prev || prev.width !== width || prev.height !== height) {
        measuredMap.set(change.id, { width, height });
        changed = true;
      }
    } else if (change.type === 'remove' && change.id) {
      if (measuredMap.delete(change.id)) {
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Returns true if the React Flow node change batch can affect persisted node positions or membership.
 */
export function hasWorkflowNodeDataChanges(changes: Iterable<NodeChangeLike>): boolean {
  for (const change of changes) {
    if (change.type === 'position' || change.type === 'remove') {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if the React Flow edge change batch can affect persisted edges.
 */
export function hasWorkflowEdgeDataChanges(changes: Iterable<EdgeChangeLike>): boolean {
  for (const change of changes) {
    if (change.type === 'remove') {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if a change batch contains any selection or removal changes.
 */
export function hasSelectionChanges(
  changes: Iterable<{ type: string; id?: string }>
): boolean {
  for (const change of changes) {
    if (change.type === 'select' || change.type === 'remove') {
      return true;
    }
  }
  return false;
}

/**
 * Detects whether a node change batch indicates an active drag (`'dragging'`),
 * a completed drag (`'idle'`), or neither (`null`).
 */
export function detectNodeDragStateChange(
  changes: Iterable<NodeChangeLike>
): 'dragging' | 'idle' | null {
  let sawDragEnd = false;
  for (const change of changes) {
    if (change.type === 'position' && typeof change.dragging === 'boolean') {
      if (change.dragging) {
        return 'dragging';
      }
      sawDragEnd = true;
    }
  }
  return sawDragEnd ? 'idle' : null;
}

/**
 * Computes the next single-selected ID from a batch of React Flow select/remove changes
 * without reading mutable state inside a React setState updater.
 * Returns `currentId` unchanged when the batch does not affect the current selection.
 */
export function resolveSelectionFromChanges(
  currentId: string | null,
  changes: Iterable<{ type: string; id?: string; selected?: boolean }>
): string | null {
  let newlySelected: string | null = null;
  let clearedCurrent = false;

  for (const change of changes) {
    if (!change.id) continue;
    if (change.type === 'select') {
      if (change.selected) {
        newlySelected = change.id;
      } else if (change.id === currentId) {
        clearedCurrent = true;
      }
    } else if (change.type === 'remove' && change.id === currentId) {
      clearedCurrent = true;
    }
  }

  if (newlySelected !== null) {
    return newlySelected;
  }
  return clearedCurrent ? null : currentId;
}

/**
 * Computes the next selected ID set from a batch of React Flow select/remove changes,
 * supporting both single-selection and multi-selection (Shift+drag marquee / Ctrl+click).
 * Returns `currentIds` by exact reference when the resulting membership is unchanged.
 */
export function resolveSelectedIdsFromChanges(
  currentIds: ReadonlySet<string>,
  changes: Iterable<{ type: string; id?: string; selected?: boolean }>
): ReadonlySet<string> {
  let next: Set<string> | null = null;

  for (const change of changes) {
    if (!change.id) continue;
    if (change.type === 'select') {
      const targetSelected = Boolean(change.selected);
      const currentlySelected = next ? next.has(change.id) : currentIds.has(change.id);
      if (targetSelected !== currentlySelected) {
        if (!next) {
          next = new Set(currentIds);
        }
        if (targetSelected) {
          next.add(change.id);
        } else {
          next.delete(change.id);
        }
      }
    } else if (change.type === 'remove') {
      const currentlySelected = next ? next.has(change.id) : currentIds.has(change.id);
      if (currentlySelected) {
        if (!next) {
          next = new Set(currentIds);
        }
        next.delete(change.id);
      }
    }
  }

  return next ?? currentIds;
}

/**
 * Resolves the primary selected node ID for the single-node Inspector panel.
 * Returns the most recently selected existing node ID, or null when none are selected.
 */
export function getPrimarySelectedNodeId(
  selectedIds: ReadonlySet<string>,
  nodes: WorkflowNode[]
): string | null {
  if (selectedIds.size === 0) return null;
  const existingIds = new Set(nodes.map((n) => n.id));
  let primary: string | null = null;
  for (const id of selectedIds) {
    if (existingIds.has(id)) {
      primary = id;
    }
  }
  return primary;
}

/**
 * Compares two string sets by membership.
 */
export function areStringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Applies React Flow node changes to our persisted WorkflowDefinition nodes & edges.
 * Ignores non-structural `dimensions` changes (optionally recording them in `measuredMap`)
 * and no-op `position` updates, preserving exact object references for all untouched nodes.
 */
export function applyWorkflowNodeChanges(
  prevNodes: WorkflowNode[],
  prevEdges: WorkflowEdge[],
  changes: Iterable<NodeChangeLike>,
  measuredMap?: Map<string, NodeMeasuredSize>
): WorkflowNodeChangeResult {
  const positionUpdates = new Map<string, { x: number; y: number }>();
  const removedIds = new Set<string>();
  let hasSelectionChange = false;
  let lastSelectedId: string | null | undefined = undefined;

  for (const change of changes) {
    if (change.type === 'dimensions' && change.id && change.dimensions && measuredMap) {
      const { width, height } = change.dimensions;
      if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
        const prev = measuredMap.get(change.id);
        if (!prev || prev.width !== width || prev.height !== height) {
          measuredMap.set(change.id, { width, height });
        }
      }
    } else if (change.type === 'position' && change.id && change.position) {
      const { x, y } = change.position;
      if (Number.isFinite(x) && Number.isFinite(y)) {
        positionUpdates.set(change.id, { x, y });
      }
    } else if (change.type === 'remove' && change.id) {
      removedIds.add(change.id);
      measuredMap?.delete(change.id);
    } else if (change.type === 'select' && change.id) {
      hasSelectionChange = true;
      if (change.selected) {
        lastSelectedId = change.id;
      } else if (lastSelectedId === undefined) {
        lastSelectedId = null;
      }
    }
  }

  if (positionUpdates.size === 0 && removedIds.size === 0) {
    return {
      changed: false,
      nodes: prevNodes,
      edges: prevEdges,
      removedIds: [],
      selectedNodeId: lastSelectedId,
      hasSelectionChange,
    };
  }

  let didMutate = false;
  const nextNodes: WorkflowNode[] = [];
  for (const node of prevNodes) {
    if (removedIds.has(node.id)) {
      didMutate = true;
      continue;
    }
    const nextPos = positionUpdates.get(node.id);
    if (
      nextPos &&
      (nextPos.x !== node.position.x || nextPos.y !== node.position.y)
    ) {
      didMutate = true;
      nextNodes.push({
        ...node,
        position: { x: nextPos.x, y: nextPos.y },
      });
    } else {
      nextNodes.push(node);
    }
  }

  if (!didMutate) {
    return {
      changed: false,
      nodes: prevNodes,
      edges: prevEdges,
      removedIds: [],
      selectedNodeId: lastSelectedId,
      hasSelectionChange,
    };
  }

  const survivingIds = new Set(nextNodes.map((n) => n.id));
  const nextEdges =
    removedIds.size > 0
      ? prevEdges.filter((e) => survivingIds.has(e.source) && survivingIds.has(e.target))
      : prevEdges;

  return {
    changed: true,
    nodes: nextNodes,
    edges: nextEdges,
    removedIds: Array.from(removedIds),
    selectedNodeId: lastSelectedId,
    hasSelectionChange,
  };
}

/**
 * Applies React Flow edge changes to WorkflowDefinition edges.
 * Only triggers a state update when edges are actually removed, preventing selection loops.
 */
export function applyWorkflowEdgeChanges(
  prevEdges: WorkflowEdge[],
  changes: Iterable<EdgeChangeLike>
): WorkflowEdgeChangeResult {
  const removedIds = new Set<string>();
  for (const change of changes) {
    if (change.type === 'remove' && change.id) {
      removedIds.add(change.id);
    }
  }

  if (removedIds.size === 0) {
    return { changed: false, edges: prevEdges };
  }

  const nextEdges = prevEdges.filter((e) => !removedIds.has(e.id));
  if (nextEdges.length === prevEdges.length) {
    return { changed: false, edges: prevEdges };
  }

  return { changed: true, edges: nextEdges };
}

/**
 * Projects domain `WorkflowNode[]` into `@xyflow/react` nodes while preserving exact per-node
 * object references for every unchanged node.
 *
 * `@xyflow/react` v13's `adoptUserNodes` uses reference equality (`userNode === prevUserNode`)
 * to skip untouched nodes in `pubSub.publishNodes`. Preserving references ensures dragging
 * 1 node only notifies that single node instead of re-publishing the entire canvas.
 */
export function projectWorkflowNodesToReactFlow(params: {
  nodes: WorkflowNode[];
  selectedNodeIds: ReadonlySet<string>;
  measuredMap: ReadonlyMap<string, NodeMeasuredSize>;
  nodeStates: Record<string, unknown>;
  missingEndpointNodeIds: ReadonlySet<string>;
  cache: Map<string, ProjectedNodeCacheEntry>;
  prevArray?: ProjectedCanvasNode[];
}): ProjectedCanvasNode[] {
  const {
    nodes,
    selectedNodeIds,
    measuredMap,
    nodeStates,
    missingEndpointNodeIds,
    cache,
    prevArray,
  } = params;

  const activeIds = new Set<string>();
  const result: ProjectedCanvasNode[] = new Array(nodes.length);
  let arrayUnchanged = prevArray !== undefined && prevArray.length === nodes.length;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    activeIds.add(node.id);

    const selected = selectedNodeIds.has(node.id);
    const measured = measuredMap.get(node.id);
    const measuredWidth = measured?.width;
    const measuredHeight = measured?.height;
    const liveState = nodeStates[node.id];
    const isMissingEndpoint = missingEndpointNodeIds.has(node.id);

    const cached = cache.get(node.id);
    let projected: ProjectedCanvasNode;

    if (
      cached &&
      cached.sourceNode === node &&
      cached.selected === selected &&
      cached.measuredWidth === measuredWidth &&
      cached.measuredHeight === measuredHeight &&
      cached.liveState === liveState &&
      cached.isMissingEndpoint === isMissingEndpoint
    ) {
      projected = cached.projected;
    } else {
      projected = {
        id: node.id,
        type: 'workflowNode',
        position: node.position,
        selected,
        ...(measured ? { measured } : {}),
        data: {
          ...node.data,
          nodeType: node.type,
          liveState,
          isMissingEndpoint,
        },
      };
      cache.set(node.id, {
        sourceNode: node,
        selected,
        measuredWidth,
        measuredHeight,
        liveState,
        isMissingEndpoint,
        projected,
      });
    }

    result[i] = projected;
    if (arrayUnchanged && prevArray![i] !== projected) {
      arrayUnchanged = false;
    }
  }

  for (const cachedId of cache.keys()) {
    if (!activeIds.has(cachedId)) {
      cache.delete(cachedId);
    }
  }

  return arrayUnchanged ? prevArray! : result;
}

/**
 * Projects domain `WorkflowEdge[]` into `@xyflow/react` edges while preserving exact per-edge
 * object references for every unchanged edge.
 */
export function projectWorkflowEdgesToReactFlow(params: {
  edges: WorkflowEdge[];
  selectedEdgeIds: ReadonlySet<string>;
  animateEdges: boolean;
  isWorkflowRunning: boolean;
  nodeStates: Record<string, { status?: string } | undefined>;
  edgePulses: Record<string, EdgePulseLike | undefined>;
  onDeleteEdge: (id: string) => void;
  cache: Map<string, ProjectedEdgeCacheEntry>;
  prevArray?: ProjectedCanvasEdge[];
}): ProjectedCanvasEdge[] {
  const {
    edges,
    selectedEdgeIds,
    animateEdges,
    isWorkflowRunning,
    nodeStates,
    edgePulses,
    onDeleteEdge,
    cache,
    prevArray,
  } = params;

  const activeIds = new Set<string>();
  const result: ProjectedCanvasEdge[] = new Array(edges.length);
  let arrayUnchanged = prevArray !== undefined && prevArray.length === edges.length;

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    activeIds.add(edge.id);

    const selected = selectedEdgeIds.has(edge.id);
    const pulse = edgePulses[edge.id];
    const isSourceListening = nodeStates[edge.source]?.status === 'listening';

    const cached = cache.get(edge.id);
    let projected: ProjectedCanvasEdge;

    if (
      cached &&
      cached.sourceEdge === edge &&
      cached.selected === selected &&
      cached.animateEdges === animateEdges &&
      cached.isWorkflowRunning === isWorkflowRunning &&
      cached.isSourceListening === isSourceListening &&
      cached.pulse === pulse &&
      cached.onDeleteEdge === onDeleteEdge
    ) {
      projected = cached.projected;
    } else {
      projected = {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle ?? undefined,
        targetHandle: edge.targetHandle ?? undefined,
        selected,
        type: 'workflowEdge',
        data: {
          animateEdges,
          isWorkflowRunning,
          isSourceListening,
          pulseTone: pulse?.tone,
          pulseCount: pulse?.count,
          lastPulseAt: pulse?.lastPulseAt,
          edgeLabel: edge.label,
          onDeleteEdge,
        },
      };
      cache.set(edge.id, {
        sourceEdge: edge,
        selected,
        animateEdges,
        isWorkflowRunning,
        isSourceListening,
        pulse,
        onDeleteEdge,
        projected,
      });
    }

    result[i] = projected;
    if (arrayUnchanged && prevArray![i] !== projected) {
      arrayUnchanged = false;
    }
  }

  for (const cachedId of cache.keys()) {
    if (!activeIds.has(cachedId)) {
      cache.delete(cachedId);
    }
  }

  return arrayUnchanged ? prevArray! : result;
}

export interface WorkflowDraftSyncControllerOptions {
  savedDigest: string;
  onSyncDraft: (draft: WorkflowDefinition) => void;
  onClearDraft: () => void;
  dragFallbackMs?: number;
}

export interface WorkflowDraftSyncController {
  setSavedDigest: (savedDigest: string) => void;
  setDragging: (dragging: boolean) => void;
  notifyDefinition: (definition: WorkflowDefinition) => void;
  markSaved: (savedDefinition: WorkflowDefinition) => void;
  flush: () => void;
  dispose: () => void;
  isDragging: () => boolean;
}

/**
 * Coordinates syncing local workflow edits into the global `useAppStore.workflowDrafts` store:
 * - Defers store writes while a node drag is actively in progress (eliminating 60-1000Hz
 *   cross-tree Zustand `SyncLane` feedback loops during drag/release).
 * - Uses normalized structural digests so identical re-renders never re-fire store updates.
 * - Flushes immediately on drag stop, discrete edits, safety idle fallback, or unmount.
 */
export function createWorkflowDraftSyncController(
  options: WorkflowDraftSyncControllerOptions
): WorkflowDraftSyncController {
  let savedDigest = options.savedDigest;
  let dragging = false;
  let lastSyncedDigest: string | null = null;
  let hasStoredDraft = false;
  let pendingDefinition: WorkflowDefinition | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const dragFallbackMs = options.dragFallbackMs ?? 250;

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const commitSync = (definition: WorkflowDefinition) => {
    const digest = normalizeWorkflowDefinitionForDirtyCheck(definition);
    if (digest === savedDigest) {
      if (lastSyncedDigest === digest && !hasStoredDraft) {
        return;
      }
      lastSyncedDigest = digest;
      hasStoredDraft = false;
      options.onClearDraft();
      return;
    }

    if (hasStoredDraft && lastSyncedDigest === digest) {
      return;
    }

    lastSyncedDigest = digest;
    hasStoredDraft = true;
    options.onSyncDraft(definition);
  };

  const flush = () => {
    clearFallbackTimer();
    if (pendingDefinition !== null) {
      const def = pendingDefinition;
      pendingDefinition = null;
      commitSync(def);
    }
  };

  return {
    setSavedDigest(nextSavedDigest: string) {
      if (savedDigest === nextSavedDigest) return;
      savedDigest = nextSavedDigest;
      lastSyncedDigest = null;
    },

    setDragging(nextDragging: boolean) {
      if (dragging === nextDragging) return;
      dragging = nextDragging;
      if (!dragging) {
        flush();
      }
    },

    notifyDefinition(definition: WorkflowDefinition) {
      if (dragging) {
        pendingDefinition = definition;
        clearFallbackTimer();
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          flush();
        }, dragFallbackMs);
        return;
      }
      pendingDefinition = null;
      clearFallbackTimer();
      commitSync(definition);
    },

    markSaved(savedDefinition: WorkflowDefinition) {
      clearFallbackTimer();
      pendingDefinition = null;
      dragging = false;
      savedDigest = normalizeWorkflowDefinitionForDirtyCheck(savedDefinition);
      lastSyncedDigest = savedDigest;
      hasStoredDraft = false;
    },

    flush,

    dispose() {
      dragging = false;
      flush();
    },

    isDragging() {
      return dragging;
    },
  };
}
