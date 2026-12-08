import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Connection,
  type Edge,
  type Node,
  type OnConnectEnd,
  type OnConnectStart,
  type OnEdgesChange,
  type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Collection,
  CollectionFolder,
  Environment,
  VariableResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowFileMeta,
  WorkflowNode,
  WorkflowNodeData,
  WorkflowNodeType,
  WorkflowRun,
  WorkflowRunMode,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import {
  AlertTriangle,
  ChevronUp,
  Download,
  GitFork,
  History,
  LayoutGrid,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  MoreHorizontal,
  PanelRight,
  Paperclip,
  Play,
  Plus,
  Radio,
  Redo2,
  Save,
  Settings,
  Square,
  Type,
  Undo2,
  Unlock,
} from 'lucide-react';
import { apiRequest } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import {
  EMPTY_WORKFLOW_RUNTIME,
  useWorkflowRunStore,
} from '../../store/useWorkflowRunStore';
import { createNativeWorkflowAdapter } from '../../utils/workflowNativeAdapter';
import { syncEnvironmentVariables } from '../../utils/envSync';
import {
  applyWorkflowEdgeChanges,
  applyWorkflowNodeChanges,
  applyWorkflowNodeResize,
  areStringSetsEqual,
  createWorkflowDraftSyncController,
  detectNodeDragStateChange,
  filterProtectedNodeRemovals,
  getPrimarySelectedNodeId,
  hasSelectionChanges,
  hasWorkflowEdgeDataChanges,
  hasWorkflowNodeDataChanges,
  normalizeWorkflowDefinition,
  projectWorkflowEdgesToReactFlow,
  projectWorkflowNodesToReactFlow,
  recordNodeDimensionChanges,
  resolveSelectedIdsFromChanges,
  type NodeMeasuredSize,
  type ProjectedCanvasEdge,
  type ProjectedCanvasNode,
  type ProjectedEdgeCacheEntry,
  type ProjectedNodeCacheEntry,
  type WorkflowDraftSyncController,
} from '../../utils/workflowCanvasSync';
import {
  createDefaultWorkflowDefinition,
  createNodeForEndpoint,
  createUtilityNode,
  createWorkflowId,
  duplicateWorkflowNode,
  findMissingEndpointNodeIds,
  getNodeSizeBounds,
  hasWorkflowContentChanged,
  isWorkflowEmpty,
  normalizeWorkflowDefinitionForDirtyCheck,
  validateWorkflowConnection,
  type UtilityWorkflowNodeType,
} from '../../utils/workflowSchema';
import {
  canRedoWorkflowHistory,
  canUndoWorkflowHistory,
  createWorkflowHistory,
  pushWorkflowHistory,
  redoWorkflowHistory,
  resetWorkflowHistory,
  undoWorkflowHistory,
  type WorkflowHistoryState,
} from '../../utils/workflowHistory';
import {
  buildApiExampleWorkflow,
  buildCollectionWorkflow,
  getDefaultSourceHandleForNode,
  getDefaultTargetHandleForNode,
} from '../../utils/workflowTemplates';
import { autoLayoutWorkflowNodes } from '../../utils/workflowLayout';
import {
  applyLoopContainment,
  clampLoopSizeToChildren,
  computeLoopDropHint,
  expandNodeRemovalWithChildren,
  isAltDragEvent,
  orderNodesParentFirst,
} from '../../utils/workflowLoop';
import {
  getConsoleToggleTitle,
  isMacPlatform,
  isToggleConsoleShortcut,
  removeEdgesById,
  shouldDeleteSelectedEdges,
  shouldExitFullScreenOnKey,
  toggleFullScreenLayout,
  type WorkflowEditorLayout,
} from '../../utils/workflowEditorShortcuts';
import {
  resolveConsoleFailureAutoOpen,
  type WorkflowConsoleTab,
} from '../../utils/workflowConsole';
import { getBuildTimeAppVersion } from '../../utils/appVersion';
import { buildWorkflowRunPayload } from '../../utils/workflowRunHistory';
import { FloatingPortal } from '../common/FloatingPortal';
import {
  LoopDropHintContext,
  WorkflowCanvasProvider,
  type ActiveConnectionDrag,
  type LoopDropHints,
  type WorkflowCanvasContextValue,
  type WorkflowInspectorTab,
} from './WorkflowCanvasContext';
import { WorkflowNodeCard, type WorkflowCanvasNodeData } from './WorkflowNodeCard';
import { WorkflowAnimatedEdge } from './WorkflowAnimatedEdge';
import {
  buildEmptyQuickStartProjection,
  QuickStartPillNode,
  type QuickStartActionKind,
} from './WorkflowEmptyQuickStart';
import { WorkflowNodePickerModal } from './WorkflowNodePickerModal';
import { applyQuickAddNode, canQuickAddFromNode } from '../../utils/workflowQuickAdd';
import { WorkflowCollectionImportModal } from './WorkflowCollectionImportModal';
import { WorkflowFilesDrawer } from './WorkflowFilesDrawer';
import { WorkflowInspectorPanel } from './WorkflowInspectorPanel';
import { WorkflowResizablePanel } from './WorkflowResizablePanel';
import { WorkflowExecutionConsole } from './WorkflowExecutionConsole';
import { WorkflowCollabCursors } from './WorkflowCollabCursors';
import { EndpointConflictAlert } from '../request/EndpointConflictAlert';
import { useWorkflowCollab } from '../../hooks/useWorkflowCollab';
import { clientToFlowPoint } from '../../utils/workflowCollab';
import { effectiveValue } from '../../utils/variableResolution';
import { applyPersistentVariableUpdates } from '../../utils/workflowPersistentVariables';

const NODE_TYPES = {
  workflowNode: WorkflowNodeCard,
  quickStartAction: QuickStartPillNode,
};

const EDGE_TYPES = {
  workflowEdge: WorkflowAnimatedEdge,
};

const EMPTY_ENDPOINTS: WorkspaceEndpointSummary[] = [];
const EMPTY_COLLECTIONS: Collection[] = [];
const EMPTY_ENVIRONMENTS: Environment[] = [];
const EMPTY_ENV_VARS: VariableResponse[] = [];
const EMPTY_FILES: WorkflowFileMeta[] = [];
const EMPTY_RUNS: WorkflowRun[] = [];
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const FIT_VIEW_OPTIONS = { padding: 0.26, maxZoom: 1.05 };
const PRO_OPTIONS = { hideAttribution: true };
const DELETE_KEY_CODE = ['Backspace', 'Delete'];

const MINIMAP_STYLE: React.CSSProperties = {
  width: 152,
  height: 92,
  borderRadius: 5,
  border: '1px solid rgb(var(--color-zinc-800))',
  bottom: 12,
  right: 12,
};

function minimapNodeColor(node: Node): string {
  if (node.type === 'quickStartAction') return '#3f3f46';
  const data = node.data as WorkflowCanvasNodeData | undefined;
  switch (data?.nodeType) {
    case 'start':
      return '#f97316';
    case 'http_request':
      return '#f59e0b';
    case 'grpc_unary':
      return '#fbbf24';
    case 'grpc_stream':
      return '#38bdf8';
    case 'fix_session':
    case 'fix_send':
      return '#60a5fa';
    case 'evaluate':
      return '#a855f7';
    case 'display':
      return '#34d399';
    case 'assert':
      return '#22c55e';
    case 'condition':
      return '#c084fc';
    case 'file_asset':
      return '#fb923c';
    case 'note':
      return '#71717a';
    case 'loop':
      return '#27272a';
    default:
      return '#9ca3af';
  }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  );
}

const MinimapZoomOverlay: React.FC<{ locked: boolean; onToggleLock: () => void }> = ({
  locked,
  onToggleLock,
}) => {
  const { zoomIn, zoomOut } = useReactFlow();
  const { zoom } = useViewport();

  return (
    <div className="absolute bottom-[16px] right-[16px] z-20 flex items-center gap-0.5 px-1 py-0.5 rounded-[4px] bg-zinc-950/90 border border-zinc-800/90 text-[10px] font-mono text-zinc-400 select-none">
      <button
        type="button"
        onClick={() => void zoomOut({ duration: 150 })}
        className="w-4 h-4 flex items-center justify-center hover:text-zinc-100 rounded transition-colors"
        title="Zoom Out"
        aria-label="Zoom Out"
      >
        <Minus size={10} />
      </button>
      <span className="px-1 tabular-nums text-[9px] text-zinc-400">
        {Math.round(zoom * 100)}%
      </span>
      <button
        type="button"
        onClick={() => void zoomIn({ duration: 150 })}
        className="w-4 h-4 flex items-center justify-center hover:text-zinc-100 rounded transition-colors"
        title="Zoom In"
        aria-label="Zoom In"
      >
        <Plus size={10} />
      </button>
      <div className="w-px h-3 bg-zinc-800 mx-0.5" />
      <button
        type="button"
        onClick={onToggleLock}
        className={`w-4 h-4 flex items-center justify-center rounded transition-colors ${
          locked ? 'text-primary' : 'hover:text-zinc-100'
        }`}
        title={locked ? 'Unlock Canvas' : 'Lock Canvas'}
        aria-label={locked ? 'Unlock Canvas' : 'Lock Canvas'}
      >
        {locked ? <Lock size={9} /> : <Unlock size={9} />}
      </button>
    </div>
  );
};

interface PendingAutoConnect {
  sourceNodeId: string;
  sourceHandle: string | null;
  position: { x: number; y: number };
  /** Opened from a node's "+" button: place right of the source (overlap-free) and wire it. */
  quickAdd?: boolean;
}

const WorkflowEditorInner: React.FC<{ workflow: Workflow }> = ({ workflow }) => {
  const queryClient = useQueryClient();
  const { fitView, setCenter, getNodes, screenToFlowPosition } = useReactFlow();
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const activeEnvironmentId = useAppStore((s) => s.activeEnvironmentId);
  const currentUser = useAppStore((s) => s.user);
  const updateOpenWorkflow = useAppStore((s) => s.updateOpenWorkflow);
  const setWorkflowDraft = useAppStore((s) => s.setWorkflowDraft);
  const clearWorkflowDraft = useAppStore((s) => s.clearWorkflowDraft);
  const openEndpoint = useAppStore((s) => s.openEndpoint);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const isMac = useMemo(
    () => isMacPlatform(typeof navigator !== 'undefined' ? navigator.platform : undefined),
    []
  );

  const runtime = useWorkflowRunStore(
    (s) => s.runs[workflow.id] ?? EMPTY_WORKFLOW_RUNTIME
  );
  const startRun = useWorkflowRunStore((s) => s.startRun);
  const stopRun = useWorkflowRunStore((s) => s.stopRun);
  const clearRun = useWorkflowRunStore((s) => s.clearRun);
  const appendLog = useWorkflowRunStore((s) => s.appendLog);
  const markEnvironmentVarsSynced = useWorkflowRunStore((s) => s.markEnvironmentVarsSynced);

  const measuredRef = useRef<Map<string, NodeMeasuredSize>>(new Map());
  const nodeProjectionCacheRef = useRef<Map<string, ProjectedNodeCacheEntry>>(new Map());
  const edgeProjectionCacheRef = useRef<Map<string, ProjectedEdgeCacheEntry>>(new Map());
  const prevRfNodesRef = useRef<ProjectedCanvasNode[] | undefined>(undefined);
  const prevRfEdgesRef = useRef<ProjectedCanvasEdge[] | undefined>(undefined);
  const prevMissingEndpointIdsRef = useRef<ReadonlySet<string>>(EMPTY_ID_SET);
  const prevFileConnectedNodeIdsRef = useRef<ReadonlySet<string>>(EMPTY_ID_SET);
  const connectingFromRef = useRef<ActiveConnectionDrag | null>(null);
  const autoLayoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const initialDraft = useAppStore.getState().workflowDrafts[workflow.id];
  const [name, setName] = useState(workflow.name);
  const [isEditingName, setIsEditingName] = useState(false);
  const [description, setDescription] = useState(workflow.description || '');
  const [currentVersion, setCurrentVersion] = useState(workflow.version);
  const currentVersionRef = useRef(workflow.version);
  currentVersionRef.current = currentVersion;

  const [definition, setDefinition] = useState<WorkflowDefinition>(() =>
    normalizeWorkflowDefinition(initialDraft || workflow.definition, createDefaultWorkflowDefinition)
  );
  const definitionRef = useRef<WorkflowDefinition>(definition);

  // Undo / Redo history stack
  const [history, setHistory] = useState<WorkflowHistoryState>(() =>
    createWorkflowHistory(definition)
  );
  const historyRef = useRef<WorkflowHistoryState>(history);
  historyRef.current = history;

  const commitHistorySnapshot = useCallback((snapshot: WorkflowDefinition) => {
    const nextHist = pushWorkflowHistory(historyRef.current, snapshot);
    if (nextHist !== historyRef.current) {
      historyRef.current = nextHist;
      setHistory(nextHist);
    }
  }, []);

  const updateDefinition = useCallback(
    (
      updater: WorkflowDefinition | ((prev: WorkflowDefinition) => WorkflowDefinition),
      options?: { recordHistory?: boolean }
    ) => {
      const prev = definitionRef.current;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next === prev) return;
      definitionRef.current = next;
      setDefinition(next);
      if (options?.recordHistory) {
        commitHistorySnapshot(next);
      }
    },
    [commitHistorySnapshot]
  );

  const handleUndo = useCallback(() => {
    const nextHist = undoWorkflowHistory(historyRef.current);
    if (nextHist === historyRef.current) return;
    historyRef.current = nextHist;
    setHistory(nextHist);
    definitionRef.current = nextHist.present;
    setDefinition(nextHist.present);
  }, []);

  const handleRedo = useCallback(() => {
    const nextHist = redoWorkflowHistory(historyRef.current);
    if (nextHist === historyRef.current) return;
    historyRef.current = nextHist;
    setHistory(nextHist);
    definitionRef.current = nextHist.present;
    setDefinition(nextHist.present);
  }, []);

  const [runMode, setRunMode] = useState<WorkflowRunMode>('test');
  const [selectedNodeIds, setSelectedNodeIds] = useState<ReadonlySet<string>>(EMPTY_ID_SET);
  const selectedNodeIdsRef = useRef<ReadonlySet<string>>(EMPTY_ID_SET);
  const updateSelectedNodeIds = useCallback((next: ReadonlySet<string>) => {
    if (areStringSetsEqual(selectedNodeIdsRef.current, next)) return;
    selectedNodeIdsRef.current = next;
    setSelectedNodeIds(next);
  }, []);

  const [selectedEdgeIds, setSelectedEdgeIds] = useState<ReadonlySet<string>>(EMPTY_ID_SET);
  const selectedEdgeIdsRef = useRef<ReadonlySet<string>>(EMPTY_ID_SET);
  const updateSelectedEdgeIds = useCallback((next: ReadonlySet<string>) => {
    if (areStringSetsEqual(selectedEdgeIdsRef.current, next)) return;
    selectedEdgeIdsRef.current = next;
    setSelectedEdgeIds(next);
  }, []);

  const selectSingleNode = useCallback(
    (nodeId: string | null) => {
      if (nodeId === null) {
        updateSelectedNodeIds(EMPTY_ID_SET);
      } else {
        const curr = selectedNodeIdsRef.current;
        if (curr.size !== 1 || !curr.has(nodeId)) {
          updateSelectedNodeIds(new Set([nodeId]));
        }
      }
      if (selectedEdgeIdsRef.current.size > 0) {
        updateSelectedEdgeIds(EMPTY_ID_SET);
      }
    },
    [updateSelectedNodeIds, updateSelectedEdgeIds]
  );

  // Contextual drawers (collapsed by default for clean spacious canvas matching reference screenshots)
  const [rightDrawer, setRightDrawer] = useState<'none' | 'inspector' | 'settings' | 'files'>('none');
  const [inspectorRequestedTab, setInspectorRequestedTab] = useState<WorkflowInspectorTab>('config');
  const [inspectorTabNonce, setInspectorTabNonce] = useState(0);
  const [consoleExpanded, setConsoleExpanded] = useState(false);
  const [consoleRequestedTab, setConsoleRequestedTab] = useState<WorkflowConsoleTab>('timeline');
  const [consoleRequestedStepId, setConsoleRequestedStepId] = useState<string | null>(null);
  const [consoleRequestNonce, setConsoleRequestNonce] = useState(0);
  const lastAutoOpenedFailureKeyRef = useRef<string | null>(null);

  // Auto-open the Execution Console to Timeline & select the failing step when a node fails
  useEffect(() => {
    const decision = resolveConsoleFailureAutoOpen(runtime, lastAutoOpenedFailureKeyRef.current);
    if (decision.shouldOpen && decision.autoOpenKey) {
      lastAutoOpenedFailureKeyRef.current = decision.autoOpenKey;
      setConsoleRequestedTab('timeline');
      setConsoleRequestedStepId(decision.failedStepId);
      setConsoleRequestNonce((n) => n + 1);
      setConsoleExpanded(true);
    }
  }, [runtime.runId, runtime.startedAt, runtime.mode, runtime.status, runtime.steps]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingAutoConnect, setPendingAutoConnect] = useState<PendingAutoConnect | null>(null);
  const [collectionImportOpen, setCollectionImportOpen] = useState(false);
  const [canvasLocked, setCanvasLocked] = useState(false);
  const [isAutoLayouting, setIsAutoLayouting] = useState(false);
  const [isDragOverCanvas, setIsDragOverCanvas] = useState(false);
  const [connectingFrom, setConnectingFrom] = useState<ActiveConnectionDrag | null>(null);

  const [runMenuOpen, setRunMenuOpen] = useState(false);
  const runMenuBtnRef = useRef<HTMLButtonElement>(null);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);

  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [conflictRemote, setConflictRemote] = useState<Workflow | null>(null);

  const savedDefinitionDigest = useMemo(
    () => normalizeWorkflowDefinitionForDirtyCheck(workflow.definition),
    [workflow.definition]
  );

  const draftSyncRef = useRef<WorkflowDraftSyncController | null>(null);
  if (!draftSyncRef.current) {
    draftSyncRef.current = createWorkflowDraftSyncController({
      savedDigest: savedDefinitionDigest,
      onSyncDraft: (draft) => setWorkflowDraft(workflow.id, draft),
      onClearDraft: () => clearWorkflowDraft(workflow.id),
      dragFallbackMs: 300,
    });
  }

  useEffect(() => {
    const controller = draftSyncRef.current;
    if (!controller) return;
    controller.setSavedDigest(savedDefinitionDigest);
    controller.notifyDefinition(definition);
  }, [definition, savedDefinitionDigest]);

  useEffect(() => {
    const handleWindowBlur = () => {
      draftSyncRef.current?.setDragging(false);
      draftSyncRef.current?.flush();
    };
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      draftSyncRef.current?.dispose();
      if (autoLayoutTimerRef.current) clearTimeout(autoLayoutTimerRef.current);
    };
  }, []);

  // Workspace queries
  const { data: workspaceEndpoints = EMPTY_ENDPOINTS } = useQuery<WorkspaceEndpointSummary[]>({
    queryKey: ['workspace_endpoints', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<WorkspaceEndpointSummary[]>(`/workspaces/${activeWorkspaceId}/endpoints`)
        : Promise.resolve(EMPTY_ENDPOINTS),
    enabled: !!activeWorkspaceId,
  });

  const { data: collections = EMPTY_COLLECTIONS } = useQuery<Collection[]>({
    queryKey: ['collections', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<Collection[]>(`/workspaces/${activeWorkspaceId}/collections`)
        : Promise.resolve(EMPTY_COLLECTIONS),
    enabled: !!activeWorkspaceId,
  });

  const { data: environments = EMPTY_ENVIRONMENTS } = useQuery<Environment[]>({
    queryKey: ['environments', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<Environment[]>(`/workspaces/${activeWorkspaceId}/environments`)
        : Promise.resolve(EMPTY_ENVIRONMENTS),
    enabled: !!activeWorkspaceId,
  });

  const activeEnvironmentName = useMemo(() => {
    if (!activeEnvironmentId) return null;
    return environments.find((e) => e.id === activeEnvironmentId)?.name ?? null;
  }, [environments, activeEnvironmentId]);

  const { data: envVars = EMPTY_ENV_VARS } = useQuery<VariableResponse[]>({
    queryKey: ['variables', activeEnvironmentId],
    queryFn: () =>
      activeEnvironmentId
        ? apiRequest<VariableResponse[]>(`/environments/${activeEnvironmentId}/variables`)
        : Promise.resolve(EMPTY_ENV_VARS),
    enabled: !!activeEnvironmentId,
  });

  const { data: workflowFiles = EMPTY_FILES, refetch: refetchFiles } = useQuery<WorkflowFileMeta[]>({
    queryKey: ['workflow_files', workflow.id],
    queryFn: () => apiRequest<WorkflowFileMeta[]>(`/workflows/${workflow.id}/files`),
    initialData: workflow.files,
  });

  const { data: runHistory = EMPTY_RUNS, refetch: refetchRuns } = useQuery<WorkflowRun[]>({
    queryKey: ['workflow_runs', workflow.id],
    queryFn: () => apiRequest<WorkflowRun[]>(`/workflows/${workflow.id}/runs`),
  });

  const activeVariables = useMemo(() => {
    const map: Record<string, string> = {};
    for (const v of envVars) map[v.key] = effectiveValue(v);
    for (const v of definition.variables || []) {
      if (v.enabled !== false && v.key?.trim()) map[v.key.trim()] = v.value;
    }
    for (const n of definition.nodes || []) {
      if (n.type === 'start') {
        for (const v of n.data.variables || []) {
          if (v.enabled !== false && v.key?.trim()) map[v.key.trim()] = v.value;
        }
      }
    }
    Object.assign(map, runtime.variables);
    return map;
  }, [envVars, definition.variables, definition.nodes, runtime.variables]);

  const missingEndpointNodeIds = useMemo(() => {
    const next = findMissingEndpointNodeIds(definition, workspaceEndpoints);
    if (areStringSetsEqual(prevMissingEndpointIdsRef.current, next)) {
      return prevMissingEndpointIdsRef.current;
    }
    prevMissingEndpointIdsRef.current = next;
    return next;
  }, [definition, workspaceEndpoints]);

  const fileConnectedNodeIds = useMemo(() => {
    const next = new Set<string>();
    for (const edge of definition.edges) {
      if (edge.targetHandle === 'file') {
        next.add(edge.target);
      }
    }
    if (areStringSetsEqual(prevFileConnectedNodeIdsRef.current, next)) {
      return prevFileConnectedNodeIdsRef.current;
    }
    prevFileConnectedNodeIdsRef.current = next;
    return next;
  }, [definition.edges]);

  const primarySelectedNodeId = useMemo(
    () => getPrimarySelectedNodeId(selectedNodeIds, definition.nodes),
    [selectedNodeIds, definition.nodes]
  );

  const selectedNode = useMemo(
    () =>
      primarySelectedNodeId
        ? definition.nodes.find((n) => n.id === primarySelectedNodeId) || null
        : null,
    [definition.nodes, primarySelectedNodeId]
  );

  const upstreamLiveOutput = useMemo(() => {
    if (!selectedNode) return undefined;
    const incoming = definition.edges.find((e) => e.target === selectedNode.id);
    if (!incoming) return undefined;
    return runtime.nodeStates[incoming.source]?.output;
  }, [selectedNode, definition.edges, runtime.nodeStates]);

  const emptyWorkflow = useMemo(() => isWorkflowEmpty(definition), [definition]);

  const showToast = useCallback((msg: string, duration = 2200) => {
    setStatusMessage(msg);
    setTimeout(() => {
      setStatusMessage((curr) => (curr === msg ? null : curr));
    }, duration);
  }, []);

  const triggerSmoothFitView = useCallback(
    (delayMs = 45) => {
      setTimeout(() => {
        void fitView({ padding: 0.22, maxZoom: 1.05, duration: 240 });
      }, delayMs);
    },
    [fitView]
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      updateDefinition(
        (prev) => {
          const nextEdges = prev.edges.filter((e) => e.id !== edgeId);
          if (nextEdges.length === prev.edges.length) return prev;
          return { ...prev, edges: nextEdges };
        },
        { recordHistory: true }
      );
      if (selectedEdgeIdsRef.current.has(edgeId)) {
        const next = new Set(selectedEdgeIdsRef.current);
        next.delete(edgeId);
        updateSelectedEdgeIds(next.size === 0 ? EMPTY_ID_SET : next);
      }
    },
    [updateDefinition, updateSelectedEdgeIds]
  );

  const handleQuickStartTrigger = useCallback(
    (kind: QuickStartActionKind) => {
      const startNode = definitionRef.current.nodes.find((n) => n.type === 'start');
      if (kind === 'add_blocks') {
        if (startNode) {
          setPendingAutoConnect({
            sourceNodeId: startNode.id,
            sourceHandle: 'next',
            position: {
              x: Math.round(startNode.position.x + (startNode.width ?? 256) + 96),
              y: Math.round(startNode.position.y),
            },
          });
        }
        setPickerOpen(true);
        return;
      }
      if (kind === 'api_example') {
        const nextDef = buildApiExampleWorkflow(definitionRef.current, workspaceEndpoints);
        updateDefinition(nextDef, { recordHistory: true });
        triggerSmoothFitView(60);
        return;
      }
      if (kind === 'from_collection') {
        setCollectionImportOpen(true);
      }
    },
    [workspaceEndpoints, updateDefinition, triggerSmoothFitView]
  );

  // Project domain nodes & edges with strict reference preservation + virtual empty-state pills
  const projectedDomainNodes = useMemo(() => {
    const projected = projectWorkflowNodesToReactFlow({
      // React Flow requires Loop containers to precede their children
      nodes: orderNodesParentFirst(definition.nodes) as WorkflowNode[],
      selectedNodeIds,
      measuredMap: measuredRef.current,
      nodeStates: runtime.nodeStates,
      missingEndpointNodeIds,
      cache: nodeProjectionCacheRef.current,
      prevArray: prevRfNodesRef.current,
    });
    prevRfNodesRef.current = projected;
    return projected as unknown as Node[];
  }, [definition.nodes, selectedNodeIds, runtime.nodeStates, missingEndpointNodeIds]);

  const animateEdges = definition.settings?.animate_edges !== false;

  const projectedDomainEdges = useMemo(() => {
    const projected = projectWorkflowEdgesToReactFlow({
      edges: definition.edges,
      selectedEdgeIds,
      animateEdges,
      isWorkflowRunning: runtime.isRunning,
      nodeStates: runtime.nodeStates,
      edgePulses: runtime.edgePulses,
      onDeleteEdge: handleDeleteEdge,
      cache: edgeProjectionCacheRef.current,
      prevArray: prevRfEdgesRef.current,
    });
    prevRfEdgesRef.current = projected;
    return projected as unknown as Edge[];
  }, [
    definition.edges,
    selectedEdgeIds,
    animateEdges,
    runtime.edgePulses,
    runtime.isRunning,
    runtime.nodeStates,
    handleDeleteEdge,
  ]);

  const quickStartProjection = useMemo(() => {
    if (!emptyWorkflow || definition.nodes.length === 0) return null;
    const startNode = definition.nodes[0];
    return buildEmptyQuickStartProjection(startNode, handleQuickStartTrigger);
  }, [emptyWorkflow, definition.nodes, handleQuickStartTrigger]);

  const rfNodes: Node[] = useMemo(
    () =>
      quickStartProjection
        ? [...projectedDomainNodes, ...quickStartProjection.nodes]
        : projectedDomainNodes,
    [projectedDomainNodes, quickStartProjection]
  );

  const rfEdges: Edge[] = useMemo(
    () =>
      quickStartProjection
        ? [...projectedDomainEdges, ...quickStartProjection.edges]
        : projectedDomainEdges,
    [projectedDomainEdges, quickStartProjection]
  );

  const handleDragStart = useCallback(() => {
    draftSyncRef.current?.setDragging(true);
  }, []);

  const resolveNodeSize = useCallback((n: WorkflowNode) => {
    const measured = measuredRef.current.get(n.id);
    const bounds = getNodeSizeBounds(n.type);
    return {
      width: n.width ?? measured?.width ?? bounds.defaultWidth,
      height: n.height ?? measured?.height ?? bounds.defaultHeight ?? bounds.minHeight,
    };
  }, []);

  const [loopDropHints, setLoopDropHints] = useState<LoopDropHints>(null);
  const loopDropHintKeyRef = useRef('');
  const updateLoopDropHints = useCallback((hints: LoopDropHints) => {
    const key = hints ? JSON.stringify(hints) : '';
    if (key === loopDropHintKeyRef.current) return;
    loopDropHintKeyRef.current = key;
    setLoopDropHints(hints);
  }, []);

  // Live feedback: which Loop the dragged node will join, stay glued to, or leave (Alt)
  const handleNodeDrag = useCallback(
    (event: React.MouseEvent | MouseEvent | TouchEvent, dragged: Node) => {
      const domain = definitionRef.current.nodes.find((n) => n.id === dragged.id);
      if (!domain) return;
      const live: WorkflowNode = { ...domain, position: dragged.position };
      const nodes = definitionRef.current.nodes.map((n) => (n.id === live.id ? live : n));
      updateLoopDropHints(
        computeLoopDropHint(live, nodes, resolveNodeSize, isAltDragEvent(event))
      );
    },
    [resolveNodeSize, updateLoopDropHints]
  );

  const handleDragStop = useCallback(
    (event?: unknown, nodeOrNodes?: unknown, draggedNodes?: Node[]) => {
      draftSyncRef.current?.setDragging(false);
      updateLoopDropHints(null);
      // onNodeDragStop passes (event, node, nodes); onSelectionDragStop passes (event, nodes)
      const moved = draggedNodes ?? (Array.isArray(nodeOrNodes) ? (nodeOrNodes as Node[]) : []);
      const movedIds = moved.map((n) => n.id);
      if (movedIds.length > 0) {
        const before = definitionRef.current;
        // Children stay glued to their Loop (which grows to fit); Alt+drag pulls them out
        const next = applyLoopContainment(before, movedIds, resolveNodeSize, {
          detachFromParent: isAltDragEvent(event),
        });
        if (next !== before) {
          if (next.edges.length !== before.edges.length) {
            showToast('Removed connections that crossed the Loop boundary', 2400);
          }
          updateDefinition(next, { recordHistory: false });
        }
      }
      commitHistorySnapshot(definitionRef.current);
    },
    [commitHistorySnapshot, resolveNodeSize, updateDefinition, showToast, updateLoopDropHints]
  );

  const onNodesChange: OnNodesChange<Node> = useCallback(
    (changes) => {
      const rawList = changes
        .toArray()
        .filter((c) => !('id' in c && typeof c.id === 'string' && c.id.startsWith('__qs_')));
      const changeList = filterProtectedNodeRemovals(definitionRef.current.nodes, rawList);
      if (changeList.length === 0) return;

      const dragState = detectNodeDragStateChange(changeList);
      if (dragState === 'dragging') {
        draftSyncRef.current?.setDragging(true);
      }

      recordNodeDimensionChanges(changeList, measuredRef.current);

      const hasRemoval = changeList.some((c) => c.type === 'remove');
      if (hasWorkflowNodeDataChanges(changeList)) {
        updateDefinition(
          (prev) => {
            const result = applyWorkflowNodeChanges(prev.nodes, prev.edges, changeList);
            if (!result.changed) return prev;
            return {
              ...prev,
              nodes: result.nodes,
              edges: result.edges,
            };
          },
          { recordHistory: hasRemoval }
        );
      }

      if (hasSelectionChanges(changeList)) {
        const nextSelected = resolveSelectedIdsFromChanges(
          selectedNodeIdsRef.current,
          changeList
        );
        updateSelectedNodeIds(nextSelected);
        const newlySelectedNode = changeList.some(
          (c) => c.type === 'select' && Boolean((c as { selected?: boolean }).selected)
        );
        if (newlySelectedNode && selectedEdgeIdsRef.current.size > 0) {
          updateSelectedEdgeIds(EMPTY_ID_SET);
        }
      }

      if (dragState === 'idle') {
        draftSyncRef.current?.setDragging(false);
        commitHistorySnapshot(definitionRef.current);
      }
    },
    [updateDefinition, updateSelectedNodeIds, updateSelectedEdgeIds, commitHistorySnapshot]
  );

  const onEdgesChange: OnEdgesChange<Edge> = useCallback(
    (changes) => {
      const changeList = changes
        .toArray()
        .filter((c) => !('id' in c && typeof c.id === 'string' && c.id.startsWith('__qs_')));
      if (changeList.length === 0) return;

      if (hasWorkflowEdgeDataChanges(changeList)) {
        updateDefinition(
          (prev) => {
            const result = applyWorkflowEdgeChanges(prev.edges, changeList);
            if (!result.changed) return prev;
            return {
              ...prev,
              edges: result.edges,
            };
          },
          { recordHistory: true }
        );
      }

      if (hasSelectionChanges(changeList)) {
        const nextSelected = resolveSelectedIdsFromChanges(
          selectedEdgeIdsRef.current,
          changeList
        );
        updateSelectedEdgeIds(nextSelected);
        const newlySelectedEdge = changeList.some(
          (c) => c.type === 'select' && Boolean((c as { selected?: boolean }).selected)
        );
        if (newlySelectedEdge && selectedNodeIdsRef.current.size > 0) {
          updateSelectedNodeIds(EMPTY_ID_SET);
        }
      }
    },
    [updateDefinition, updateSelectedEdgeIds, updateSelectedNodeIds]
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      if (connection.source.startsWith('__qs_') || connection.target.startsWith('__qs_')) return;
      const currDef = definitionRef.current;
      const check = validateWorkflowConnection(currDef.nodes, currDef.edges, {
        source: connection.source,
        target: connection.target,
        sourceHandle: connection.sourceHandle,
        targetHandle: connection.targetHandle,
      });
      if (!check.valid) {
        showToast(check.reason || 'Invalid connection', 2600);
        return;
      }
      const newEdge: WorkflowEdge = {
        id: createWorkflowId('edge'),
        source: connection.source,
        target: connection.target,
        sourceHandle: connection.sourceHandle ?? null,
        targetHandle: connection.targetHandle ?? null,
        animated: true,
      };
      updateDefinition(
        (prev) => ({
          ...prev,
          edges: [...prev.edges, newEdge],
        }),
        { recordHistory: true }
      );
    },
    [updateDefinition, showToast]
  );

  const onConnectStart: OnConnectStart = useCallback((_event, params) => {
    if (!params.nodeId || params.nodeId.startsWith('__qs_')) return;
    const dragInfo: ActiveConnectionDrag = {
      nodeId: params.nodeId,
      handleId: params.handleId ?? null,
      handleType: params.handleType === 'target' ? 'target' : 'source',
    };
    connectingFromRef.current = dragInfo;
    setConnectingFrom(dragInfo);
  }, []);

  const onConnectEnd: OnConnectEnd = useCallback(
    (event) => {
      const origin = connectingFromRef.current;
      connectingFromRef.current = null;
      setConnectingFrom(null);

      if (!origin || origin.handleType !== 'source') return;
      const targetEl = event.target as HTMLElement | null;
      if (!targetEl?.classList.contains('react-flow__pane')) return;

      const clientPt =
        'changedTouches' in event && event.changedTouches.length > 0
          ? event.changedTouches[0]
          : (event as MouseEvent);
      const flowPos = screenToFlowPosition({ x: clientPt.clientX, y: clientPt.clientY });
      setPendingAutoConnect({
        sourceNodeId: origin.nodeId,
        sourceHandle: origin.handleId,
        position: { x: Math.round(flowPos.x), y: Math.round(flowPos.y - 40) },
      });
      setPickerOpen(true);
    },
    [screenToFlowPosition]
  );

  const handlePaneClick = useCallback(() => {
    selectSingleNode(null);
  }, [selectSingleNode]);

  const handleToggleLock = useCallback(() => {
    setCanvasLocked((prev) => !prev);
  }, []);

  const nextNewNodePosition = useCallback(() => {
    const nodes = definitionRef.current.nodes;
    if (nodes.length === 1 && nodes[0].type === 'start') {
      return {
        x: Math.round(nodes[0].position.x + (nodes[0].width ?? 256) + 96),
        y: Math.round(nodes[0].position.y),
      };
    }
    const maxX = nodes.reduce((acc, n) => Math.max(acc, n.position.x + (n.width ?? 280)), 80);
    return { x: Math.round(maxX + 76), y: 180 };
  }, []);

  const insertNodeWithOptionalAutoConnect = useCallback(
    (node: WorkflowNode, explicitConnect?: PendingAutoConnect | null) => {
      const connect = explicitConnect !== undefined ? explicitConnect : pendingAutoConnect;

      if (connect?.quickAdd) {
        const result = applyQuickAddNode(
          definitionRef.current,
          connect.sourceNodeId,
          connect.sourceHandle,
          node,
          resolveNodeSize
        );
        updateDefinition(result.definition, { recordHistory: true });
        if (!result.connected && result.reason && node.type !== 'note') {
          showToast(result.reason, 2600);
        }
        setPendingAutoConnect(null);
        selectSingleNode(node.id);
        return;
      }

      const wasEmpty = isWorkflowEmpty(definitionRef.current);

      updateDefinition(
        (prev) => {
          const nextNodes = [...prev.nodes, node];
          let nextEdges = prev.edges;

          const autoSourceId =
            connect?.sourceNodeId ||
            (wasEmpty ? prev.nodes.find((n) => n.type === 'start')?.id : undefined);

          if (autoSourceId && node.type !== 'note' && node.type !== 'start' && node.type !== 'file_asset') {
            const srcNode = prev.nodes.find((n) => n.id === autoSourceId);
            const sourceHandle =
              connect?.sourceHandle ?? (srcNode ? getDefaultSourceHandleForNode(srcNode) : 'next');
            const targetHandle = getDefaultTargetHandleForNode(node);
            const check = validateWorkflowConnection(nextNodes, nextEdges, {
              source: autoSourceId,
              target: node.id,
              sourceHandle,
              targetHandle,
            });
            if (check.valid) {
              nextEdges = [
                ...nextEdges,
                {
                  id: createWorkflowId('edge'),
                  source: autoSourceId,
                  target: node.id,
                  sourceHandle,
                  targetHandle,
                  animated: true,
                },
              ];
            }
          }

          return {
            ...prev,
            nodes: nextNodes,
            edges: nextEdges,
          };
        },
        { recordHistory: true }
      );

      setPendingAutoConnect(null);
      selectSingleNode(node.id);
    },
    [pendingAutoConnect, updateDefinition, selectSingleNode, resolveNodeSize, showToast]
  );

  const handleQuickAddNode = useCallback(
    (nodeId: string) => {
      if (canvasLocked) return;
      const source = definitionRef.current.nodes.find((n) => n.id === nodeId);
      if (!source || !canQuickAddFromNode(source)) return;
      setPendingAutoConnect({
        sourceNodeId: source.id,
        sourceHandle: null,
        position: source.position,
        quickAdd: true,
      });
      setPickerOpen(true);
    },
    [canvasLocked]
  );

  const handleAddEndpointNode = useCallback(
    (endpoint: WorkspaceEndpointSummary, explicitPos?: { x: number; y: number }) => {
      const pos = explicitPos || pendingAutoConnect?.position || nextNewNodePosition();
      const node = createNodeForEndpoint(endpoint, pos);
      insertNodeWithOptionalAutoConnect(node);
    },
    [pendingAutoConnect, nextNewNodePosition, insertNodeWithOptionalAutoConnect]
  );

  const handleAddUtilityNode = useCallback(
    (type: UtilityWorkflowNodeType, explicitPos?: { x: number; y: number }) => {
      const pos = explicitPos || pendingAutoConnect?.position || nextNewNodePosition();
      const node = createUtilityNode(type, pos);
      insertNodeWithOptionalAutoConnect(node);
    },
    [pendingAutoConnect, nextNewNodePosition, insertNodeWithOptionalAutoConnect]
  );

  const handleAddFileAssetNode = useCallback(
    (file: WorkflowFileMeta) => {
      const node = createUtilityNode('file_asset', nextNewNodePosition());
      node.data = {
        ...node.data,
        label: file.name,
        workflow_file_id: file.id,
        file_name: file.name,
        file_content_type: file.content_type,
        file_size_bytes: file.size_bytes,
      };
      insertNodeWithOptionalAutoConnect(node, null);
    },
    [nextNewNodePosition, insertNodeWithOptionalAutoConnect]
  );

  const handleUpdateNodeData = useCallback(
    (nodeId: string, patch: Partial<WorkflowNodeData>) => {
      updateDefinition(
        (prev) => ({
          ...prev,
          nodes: prev.nodes.map((n) =>
            n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n
          ),
        }),
        { recordHistory: true }
      );
    },
    [updateDefinition]
  );

  const canDeleteNode = useCallback((nodeId: string, nodeType: WorkflowNodeType) => {
    if (nodeType !== 'start') return true;
    const nodes = definitionRef.current.nodes;
    const startCount = nodes.filter((n) => n.type === 'start').length;
    return startCount > 1 || nodes.length > 1 && nodes.some((n) => n.id !== nodeId && n.type !== 'note');
  }, []);

  const handleDuplicateNode = useCallback(
    (nodeId: string) => {
      const source = definitionRef.current.nodes.find((n) => n.id === nodeId);
      if (!source) return;
      const dup = duplicateWorkflowNode(source, definitionRef.current.nodes);
      updateDefinition(
        (prev) => ({
          ...prev,
          nodes: [...prev.nodes, dup],
        }),
        { recordHistory: true }
      );
      selectSingleNode(dup.id);
    },
    [updateDefinition, selectSingleNode]
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const target = definitionRef.current.nodes.find((n) => n.id === nodeId);
      if (!target) return;
      if (!canDeleteNode(nodeId, target.type)) {
        showToast('Cannot delete the only Start node');
        return;
      }
      // Deleting a Loop container also removes the nodes inside it
      const removeIds = expandNodeRemovalWithChildren(definitionRef.current.nodes, [nodeId]);
      for (const id of removeIds) measuredRef.current.delete(id);
      updateDefinition(
        (prev) => ({
          ...prev,
          nodes: prev.nodes.filter((n) => !removeIds.has(n.id)),
          edges: prev.edges.filter((e) => !removeIds.has(e.source) && !removeIds.has(e.target)),
        }),
        { recordHistory: true }
      );
      if (selectedNodeIdsRef.current.has(nodeId)) {
        const next = new Set(selectedNodeIdsRef.current);
        next.delete(nodeId);
        updateSelectedNodeIds(next.size === 0 ? EMPTY_ID_SET : next);
      }
    },
    [canDeleteNode, showToast, updateDefinition, updateSelectedNodeIds]
  );

  const handleOpenNodeSettings = useCallback(
    (nodeId: string, requestedTab: WorkflowInspectorTab = 'inputs') => {
      selectSingleNode(nodeId);
      setInspectorRequestedTab(requestedTab);
      setInspectorTabNonce((n) => n + 1);
      setRightDrawer('inspector');
    },
    [selectSingleNode]
  );

  const handleOpenEndpointById = useCallback(
    (endpointId: string) => {
      const ep = workspaceEndpoints.find((item) => item.id === endpointId);
      if (ep) openEndpoint(ep);
    },
    [workspaceEndpoints, openEndpoint]
  );

  const handleNodeResizeStart = useCallback(() => {
    draftSyncRef.current?.setDragging(true);
  }, []);

  const handleNodeResize = useCallback(
    (nodeId: string, width: number, height: number) => {
      updateDefinition((prev) => {
        const size = clampLoopSizeToChildren(prev.nodes, nodeId, { width, height }, resolveNodeSize);
        const res = applyWorkflowNodeResize(prev.nodes, nodeId, size);
        return res.changed ? { ...prev, nodes: res.nodes } : prev;
      });
    },
    [updateDefinition, resolveNodeSize]
  );

  const handleNodeResizeEnd = useCallback(
    (nodeId: string, width: number, height: number) => {
      updateDefinition(
        (prev) => {
          const size = clampLoopSizeToChildren(prev.nodes, nodeId, { width, height }, resolveNodeSize);
          const res = applyWorkflowNodeResize(prev.nodes, nodeId, size);
          return res.changed ? { ...prev, nodes: res.nodes } : prev;
        },
        { recordHistory: true }
      );
      draftSyncRef.current?.setDragging(false);
    },
    [updateDefinition, resolveNodeSize]
  );

  const handleNodeResetSize = useCallback(
    (nodeId: string) => {
      updateDefinition(
        (prev) => {
          const res = applyWorkflowNodeResize(prev.nodes, nodeId, null);
          return res.changed ? { ...prev, nodes: res.nodes } : prev;
        },
        { recordHistory: true }
      );
    },
    [updateDefinition]
  );

  const handleAutoLayout = useCallback(() => {
    if (autoLayoutTimerRef.current) clearTimeout(autoLayoutTimerRef.current);
    setIsAutoLayouting(true);
    updateDefinition(
      (prev) => ({
        ...prev,
        nodes: autoLayoutWorkflowNodes(prev.nodes, prev.edges, {
          measuredSizes: measuredRef.current,
        }),
      }),
      { recordHistory: true }
    );
    triggerSmoothFitView(40);
    autoLayoutTimerRef.current = setTimeout(() => {
      setIsAutoLayouting(false);
    }, 280);
  }, [updateDefinition, triggerSmoothFitView]);

  // Drag-and-drop onto canvas (endpoints from Collections sidebar or nodes from Picker)
  const handleCanvasDragOver = useCallback((e: React.DragEvent) => {
    if (
      e.dataTransfer.types.includes('application/api-lab-endpoint') ||
      e.dataTransfer.types.includes('application/api-lab-workflow-node')
    ) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setIsDragOverCanvas(true);
    }
  }, []);

  const handleCanvasDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) {
      setIsDragOverCanvas(false);
    }
  }, []);

  const handleCanvasDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOverCanvas(false);
      if (canvasLocked) return;

      const dropPos = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      const pos = { x: Math.round(dropPos.x - 130), y: Math.round(dropPos.y - 40) };

      const nodeType = e.dataTransfer.getData('application/api-lab-workflow-node') as UtilityWorkflowNodeType;
      if (nodeType) {
        handleAddUtilityNode(nodeType, pos);
        return;
      }

      const rawEp = e.dataTransfer.getData('application/api-lab-endpoint');
      if (rawEp) {
        try {
          const parsed = JSON.parse(rawEp) as { id?: string };
          const fullEp = workspaceEndpoints.find((ep) => ep.id === parsed.id);
          if (fullEp) {
            handleAddEndpointNode(fullEp, pos);
          }
        } catch {
          // ignore malformed drag data
        }
      }
    },
    [canvasLocked, screenToFlowPosition, workspaceEndpoints, handleAddUtilityNode, handleAddEndpointNode]
  );

  const handleSave = useCallback(
    async (forceVersion?: number) => {
      // Only persist (and bump the version) when content actually changed
      if (
        forceVersion === undefined &&
        !hasWorkflowContentChanged(
          { name: workflow.name, description: workflow.description, definition: workflow.definition },
          { name: name.trim() || workflow.name, description, definition: definitionRef.current }
        )
      ) {
        clearWorkflowDraft(workflow.id);
        showToast('No changes to save', 1600);
        return;
      }
      setSaving(true);
      setStatusMessage(null);
      try {
        const res = await apiRequest<Workflow>(`/workflows/${workflow.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: name.trim() || workflow.name,
            description,
            definition: definitionRef.current,
            version: forceVersion ?? currentVersionRef.current,
          }),
        });
        setCurrentVersion(res.version);
        currentVersionRef.current = res.version;
        setConflictRemote(null);
        draftSyncRef.current?.markSaved(res.definition);
        clearWorkflowDraft(workflow.id);
        updateOpenWorkflow(res);
        queryClient.setQueryData(['workflow', workflow.id], res);
        queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
        showToast('Saved', 1800);
      } catch (err: any) {
        if (err?.message?.includes('version mismatch')) {
          try {
            const latest = await apiRequest<Workflow>(`/workflows/${workflow.id}`);
            setConflictRemote(latest);
          } catch {
            // ignore
          }
          setStatusMessage('Conflict: remote workflow changed');
        } else {
          setStatusMessage(err?.message || 'Save failed');
        }
      } finally {
        setSaving(false);
      }
    },
    [
      workflow.id,
      workflow.name,
      workflow.description,
      workflow.definition,
      name,
      description,
      clearWorkflowDraft,
      updateOpenWorkflow,
      queryClient,
      activeWorkspaceId,
      showToast,
    ]
  );

  const handleExportJson = useCallback(() => {
    const payload = JSON.stringify(
      { name, description, definition: definitionRef.current },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(name || 'workflow').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported JSON');
  }, [name, description, showToast]);

  const handleRunOrStop = useCallback(async () => {
    if (runtime.isRunning) {
      stopRun(workflow.id);
      return;
    }

    lastAutoOpenedFailureKeyRef.current = null;
    setConsoleRequestedStepId(null);

    const envMap: Record<string, string> = {};
    for (const v of envVars) envMap[v.key] = effectiveValue(v);

    const runStartSnapshot = {
      workflowVersion: currentVersionRef.current,
      workflowIsDraft:
        normalizeWorkflowDefinitionForDirtyCheck(definitionRef.current) !== savedDefinitionDigest ||
        name !== workflow.name ||
        description !== (workflow.description || ''),
      environmentId: activeEnvironmentId,
      environmentName: activeEnvironmentName,
      clientVersion: getBuildTimeAppVersion(),
      definition: definitionRef.current,
    };

    const adapter = createNativeWorkflowAdapter({
      workflowId: workflow.id,
      workspaceEndpoints,
      workflowFiles,
      collections,
      getFoldersForCollection: async (collectionId) => {
        const cached = queryClient.getQueryData<CollectionFolder[]>(['folders', collectionId]);
        if (cached) return cached;
        return apiRequest<CollectionFolder[]>(`/collections/${collectionId}/folders`);
      },
    });

    try {
      await startRun({
        workflowId: workflow.id,
        definition: definitionRef.current,
        mode: runMode,
        envVariables: envMap,
        adapter,
        onFinished: (result) => {
          // Persistent variables: write the new values back into the definition so they
          // survive the run and reach the server / collaborators via the normal save + collab path.
          if (result.persistentUpdates?.length) {
            updateDefinition(
              (prev) => applyPersistentVariableUpdates(prev, result.persistentUpdates),
              { recordHistory: true }
            );
          }

          const envUpdates = result.environmentUpdates || {};
          const envKeys = Object.keys(envUpdates);
          if (envKeys.length > 0) {
            if (activeEnvironmentId) {
              void syncEnvironmentVariables({}, envUpdates, activeEnvironmentId, {
                get: (path) => apiRequest(path),
                post: (path, body) =>
                  apiRequest(path, { method: 'POST', body: JSON.stringify(body) }),
                put: (path, body) =>
                  apiRequest(path, { method: 'PUT', body: JSON.stringify(body) }),
              })
                .then((syncRes) => {
                  queryClient.invalidateQueries({
                    queryKey: ['variables', activeEnvironmentId],
                  });
                  markEnvironmentVarsSynced(
                    workflow.id,
                    envKeys,
                    syncRes.syncedKeys,
                    activeEnvironmentName
                  );
                })
                .catch((syncErr: any) => {
                  appendLog(
                    workflow.id,
                    'error',
                    `[Env] Failed to sync environment variable(s) (${envKeys.join(', ')}): ${
                      syncErr?.message || String(syncErr)
                    }`
                  );
                });
            } else {
              appendLog(
                workflow.id,
                'warn',
                `[Env] pm.environment.set updated ${envKeys.join(
                  ', '
                )}, but no active environment is selected — changes stayed local to this run.`
              );
            }
          }

          void apiRequest(`/workflows/${workflow.id}/runs`, {
            method: 'POST',
            body: JSON.stringify(buildWorkflowRunPayload(runStartSnapshot, result)),
          })
            .then(() => {
              void refetchRuns();
              queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
            })
            .catch(() => {});
        },
      });
    } catch (err: any) {
      showToast(err?.message || 'Workflow execution failed', 3000);
    }
  }, [
    runtime.isRunning,
    stopRun,
    workflow.id,
    workflow.name,
    workflow.description,
    name,
    description,
    savedDefinitionDigest,
    envVars,
    workspaceEndpoints,
    workflowFiles,
    collections,
    queryClient,
    startRun,
    runMode,
    refetchRuns,
    activeWorkspaceId,
    activeEnvironmentId,
    activeEnvironmentName,
    markEnvironmentVarsSynced,
    appendLog,
    showToast,
    updateDefinition,
  ]);

  const handleDeleteRun = useCallback(
    async (runId: string) => {
      try {
        await apiRequest(`/workflows/${workflow.id}/runs/${runId}`, { method: 'DELETE' });
        await refetchRuns();
        queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
      } catch (err: any) {
        showToast(err?.message || 'Failed to delete run', 2600);
      }
    },
    [workflow.id, refetchRuns, queryClient, activeWorkspaceId, showToast]
  );

  const handleClearRunHistory = useCallback(async () => {
    try {
      await apiRequest(`/workflows/${workflow.id}/runs`, { method: 'DELETE' });
      await refetchRuns();
      queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
    } catch (err: any) {
      showToast(err?.message || 'Failed to clear history', 2600);
    }
  }, [workflow.id, refetchRuns, queryClient, activeWorkspaceId, showToast]);

  // Full screen: collapse main sidebar, console and right panel, then fit the flow.
  // Toggling again (or Esc) restores the exact previous layout.
  const [fullScreenSaved, setFullScreenSaved] = useState<WorkflowEditorLayout | null>(null);
  const fullScreenSavedRef = useRef<WorkflowEditorLayout | null>(null);
  fullScreenSavedRef.current = fullScreenSaved;
  const handleToggleFullScreen = useCallback(() => {
    const { layout, saved } = toggleFullScreenLayout(
      { sidebarCollapsed, consoleExpanded, rightDrawer },
      fullScreenSavedRef.current
    );
    if (layout.sidebarCollapsed !== sidebarCollapsed) setSidebarCollapsed(layout.sidebarCollapsed);
    setConsoleExpanded(layout.consoleExpanded);
    setRightDrawer(layout.rightDrawer);
    setFullScreenSaved(saved);
    fullScreenSavedRef.current = saved;
    // Fit after the panels have collapsed/expanded so the canvas has its final size
    window.setTimeout(() => {
      void fitView({ padding: 0.22, maxZoom: 1.05, duration: 220 });
    }, 80);
  }, [sidebarCollapsed, consoleExpanded, rightDrawer, setSidebarCollapsed, fitView]);

  // Leaving the editor while in full screen gives the sidebar back
  useEffect(() => {
    return () => {
      const saved = fullScreenSavedRef.current;
      if (saved && !saved.sidebarCollapsed) setSidebarCollapsed(false);
    };
  }, [setSidebarCollapsed]);

  const handleDeleteSelectedEdges = useCallback(() => {
    const ids = selectedEdgeIdsRef.current;
    if (ids.size === 0) return;
    updateDefinition(
      (prev) => {
        const nextEdges = removeEdgesById(prev.edges, ids);
        return nextEdges === prev.edges ? prev : { ...prev, edges: nextEdges };
      },
      { recordHistory: true }
    );
    updateSelectedEdgeIds(EMPTY_ID_SET);
  }, [updateDefinition, updateSelectedEdgeIds]);

  const handleEdgeClick = useCallback(
    (_event: React.MouseEvent, edge: Edge) => {
      if (edge.id.startsWith('__qs_')) return;
      updateSelectedEdgeIds(new Set([edge.id]));
      if (selectedNodeIdsRef.current.size > 0) updateSelectedNodeIds(EMPTY_ID_SET);
    },
    [updateSelectedEdgeIds, updateSelectedNodeIds]
  );

  // Ctrl/Cmd+` toggles the console; Esc exits full screen; Delete/Backspace removes a selected connection
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isToggleConsoleShortcut(e)) {
        e.preventDefault();
        setConsoleExpanded((prev) => !prev);
        return;
      }
      const editable = isEditableKeyboardTarget(e.target);
      if (
        shouldExitFullScreenOnKey(e, {
          isFullScreen: fullScreenSavedRef.current !== null,
          isEditableTarget: editable,
          hasOpenOverlay: pickerOpen || collectionImportOpen || runMenuOpen,
        })
      ) {
        e.preventDefault();
        handleToggleFullScreen();
        return;
      }
      if (
        shouldDeleteSelectedEdges(e, {
          selectedEdgeCount: selectedEdgeIdsRef.current.size,
          isEditableTarget: editable,
          canvasLocked,
        })
      ) {
        e.preventDefault();
        handleDeleteSelectedEdges();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleToggleFullScreen,
    handleDeleteSelectedEdges,
    pickerOpen,
    collectionImportOpen,
    runMenuOpen,
    canvasLocked,
  ]);

  // Keyboard shortcuts: Ctrl+S, Ctrl+Enter, Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y, Ctrl+D
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 's' || e.key === 'S') && !e.shiftKey) {
        e.preventDefault();
        void handleSave();
        return;
      }
      if (mod && e.key === 'Enter') {
        e.preventDefault();
        void handleRunOrStop();
        return;
      }
      if (isEditableKeyboardTarget(e.target)) return;

      if (mod && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if (mod && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        handleRedo();
      } else if (mod && (e.key === 'd' || e.key === 'D')) {
        const primaryId = getPrimarySelectedNodeId(
          selectedNodeIdsRef.current,
          definitionRef.current.nodes
        );
        if (primaryId) {
          e.preventDefault();
          handleDuplicateNode(primaryId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, handleRunOrStop, handleUndo, handleRedo, handleDuplicateNode]);

  const focusNodeOnCanvas = useCallback(
    (nodeId: string) => {
      selectSingleNode(nodeId);
      const target = getNodes().find((n) => n.id === nodeId);
      if (target) {
        void setCenter(target.position.x + 150, target.position.y + 80, {
          zoom: 1,
          duration: 220,
        });
      }
    },
    [getNodes, setCenter, selectSingleNode]
  );

  const canvasContextValue = useMemo<WorkflowCanvasContextValue>(
    () => ({
      activeEnvironmentName,
      workspaceEndpoints,
      fileConnectedNodeIds,
      canvasLocked,
      connectingFrom,
      canDeleteNode,
      onDuplicateNode: handleDuplicateNode,
      onQuickAddNode: handleQuickAddNode,
      onDeleteNode: handleDeleteNode,
      onUpdateNodeData: handleUpdateNodeData,
      onOpenNodeSettings: handleOpenNodeSettings,
      onOpenEndpointTab: handleOpenEndpointById,
      onNodeResizeStart: handleNodeResizeStart,
      onNodeResize: handleNodeResize,
      onNodeResizeEnd: handleNodeResizeEnd,
      onNodeResetSize: handleNodeResetSize,
      onChangeRunMode: setRunMode,
    }),
    [
      activeEnvironmentName,
      workspaceEndpoints,
      fileConnectedNodeIds,
      canvasLocked,
      connectingFrom,
      canDeleteNode,
      handleDuplicateNode,
      handleQuickAddNode,
      handleDeleteNode,
      handleUpdateNodeData,
      handleOpenNodeSettings,
      handleOpenEndpointById,
      handleNodeResizeStart,
      handleNodeResize,
      handleNodeResizeEnd,
      handleNodeResetSize,
    ]
  );

  // --- Real-time collaboration (logic lives in useWorkflowCollab / utils/workflowCollab) ---
  const { getViewport } = useReactFlow();
  const savedDigestRef = useRef(savedDefinitionDigest);
  savedDigestRef.current = savedDefinitionDigest;
  const workflowPropRef = useRef(workflow);
  workflowPropRef.current = workflow;
  const handleCollabRemoteSaved = useCallback(
    (version: number, savedDefinition: WorkflowDefinition) => {
      setCurrentVersion(version);
      currentVersionRef.current = version;
      setConflictRemote(null);
      draftSyncRef.current?.markSaved(savedDefinition);
      clearWorkflowDraft(workflow.id);
      updateOpenWorkflow({ ...workflowPropRef.current, version, definition: savedDefinition });
    },
    [workflow.id, clearWorkflowDraft, updateOpenWorkflow]
  );
  const collab = useWorkflowCollab({
    workflowId: workflow.id,
    definition,
    getDefinition: useCallback(() => definitionRef.current, []),
    applyRemoteDefinition: useCallback((next: WorkflowDefinition) => updateDefinition(next), [updateDefinition]),
    normalizeDefinition: useCallback(
      (def: WorkflowDefinition) => normalizeWorkflowDefinition(def, createDefaultWorkflowDefinition),
      []
    ),
    hasLocalDraft: useCallback(
      () => normalizeWorkflowDefinitionForDirtyCheck(definitionRef.current) !== savedDigestRef.current,
      []
    ),
    onRemoteSaved: handleCollabRemoteSaved,
    selectedNodeId: primarySelectedNodeId,
    inspectorOpen: rightDrawer === 'inspector',
  });
  const { reportPointer } = collab;
  const handleCanvasPointerMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      reportPointer(clientToFlowPoint(e, e.currentTarget.getBoundingClientRect(), getViewport()));
    },
    [reportPointer, getViewport]
  );
  const handleCanvasPointerLeave = useCallback(() => reportPointer(null), [reportPointer]);

  const currentNodeIds = useMemo(
    () => new Set(definition.nodes.map((n) => n.id)),
    [definition.nodes]
  );

  const currentDefinitionDigest = useMemo(
    () => normalizeWorkflowDefinitionForDirtyCheck(definition),
    [definition]
  );

  const dirty =
    currentDefinitionDigest !== savedDefinitionDigest ||
    name !== workflow.name ||
    description !== (workflow.description || '');

  const canUndo = canUndoWorkflowHistory(history);
  const canRedo = canRedoWorkflowHistory(history);
  const stopOnFailure = definition.settings?.stop_on_failure !== false;

  return (
    <WorkflowCanvasProvider value={canvasContextValue}>
    <LoopDropHintContext.Provider value={loopDropHints}>
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-zinc-950">
        {/* Slim Top Workflow Header (matching reference images 1 & 2) */}
        <div className="h-9 px-3 border-b border-zinc-800/80 bg-zinc-950 flex items-center justify-between gap-2 flex-shrink-0 select-none">
          <div className="flex items-center gap-2 min-w-0">
            {isEditingName ? (
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => setIsEditingName(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === 'Escape') setIsEditingName(false);
                }}
                autoFocus
                className="bg-zinc-900 border border-zinc-700 rounded-[4px] px-2 py-0.5 text-xs font-semibold text-zinc-100 focus:outline-none w-56"
              />
            ) : (
              <button
                type="button"
                onClick={() => setIsEditingName(true)}
                className="text-xs font-semibold text-zinc-100 hover:text-primary truncate max-w-[260px] transition-colors"
                title="Click to rename workflow"
              >
                {name}
              </button>
            )}
            <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
              v{currentVersion}
            </span>
            {dirty && (
              <span
                className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0"
                title="Unsaved changes"
              />
            )}
            {statusMessage && (
              <span className="text-[11px] font-mono text-primary truncate max-w-[260px]">
                · {statusMessage}
              </span>
            )}
            <EndpointConflictAlert users={collab.others} subject="workflow" />
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving}
              className={`h-6 px-2.5 rounded-[4px] text-[11px] font-medium border flex items-center gap-1 transition-colors ${
                dirty
                  ? 'bg-zinc-900 hover:bg-zinc-850 border-primary/60 text-zinc-100'
                  : 'bg-transparent hover:bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
              }`}
              title="Save Workflow (Ctrl+S)"
            >
              <Save size={11} />
              <span>{saving ? 'Saving...' : 'Save'}</span>
            </button>

            <button
              ref={overflowBtnRef}
              type="button"
              onClick={() => setOverflowMenuOpen((prev) => !prev)}
              className="w-7 h-6 rounded-[4px] flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900 transition-colors"
              title="Workflow actions"
              aria-label="Workflow actions"
            >
              <MoreHorizontal size={15} />
            </button>
          </div>
        </div>

        {/* Overflow Menu Portal */}
        <FloatingPortal
          isOpen={overflowMenuOpen}
          anchorRef={overflowBtnRef}
          ignoreRefs={[overflowBtnRef]}
          onClose={() => setOverflowMenuOpen(false)}
          width={196}
          offset={6}
          align="right"
          role="menu"
          className="bg-zinc-900 border border-zinc-800 rounded-[5px] shadow-xl py-1 text-xs select-none"
        >
          <button
            type="button"
            onClick={() => {
              setOverflowMenuOpen(false);
              setIsEditingName(true);
            }}
            className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
          >
            <Type size={12} className="text-zinc-400" />
            <span>Rename Workflow</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOverflowMenuOpen(false);
              setCollectionImportOpen(true);
            }}
            className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
          >
            <GitFork size={12} className="text-emerald-400" />
            <span>Import from Collection</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOverflowMenuOpen(false);
              setRightDrawer((curr) => (curr === 'files' ? 'none' : 'files'));
            }}
            className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center justify-between"
          >
            <span className="flex items-center gap-2">
              <Paperclip size={12} className="text-secondary" />
              <span>Stored Files</span>
            </span>
            <span className="text-[10px] font-mono text-zinc-400">{workflowFiles.length}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOverflowMenuOpen(false);
              handleExportJson();
            }}
            className="w-full px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800 flex items-center gap-2"
          >
            <Download size={12} className="text-zinc-400" />
            <span>Export JSON</span>
          </button>
        </FloatingPortal>

        {/* Optimistic Lock Conflict Banner */}
        {conflictRemote && (
          <div className="px-3 py-1.5 bg-amber-950/50 border-b border-amber-800/60 flex items-center justify-between text-xs text-amber-200 flex-shrink-0">
            <div className="flex items-center gap-2">
              <AlertTriangle size={13} className="text-amber-400" />
              <span>
                Remote server has workflow v{conflictRemote.version}. Overwrite server version or
                reload latest?
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const normalized = normalizeWorkflowDefinition(
                    conflictRemote.definition,
                    createDefaultWorkflowDefinition
                  );
                  draftSyncRef.current?.markSaved(normalized);
                  updateDefinition(normalized);
                  const nextHist = resetWorkflowHistory(normalized);
                  historyRef.current = nextHist;
                  setHistory(nextHist);
                  setName(conflictRemote.name);
                  setDescription(conflictRemote.description || '');
                  setCurrentVersion(conflictRemote.version);
                  currentVersionRef.current = conflictRemote.version;
                  updateOpenWorkflow(conflictRemote);
                  clearWorkflowDraft(workflow.id);
                  setConflictRemote(null);
                }}
                className="px-2 py-0.5 rounded-[4px] bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800"
              >
                Reload Server v{conflictRemote.version}
              </button>
              <button
                type="button"
                onClick={() => void handleSave(conflictRemote.version)}
                className="px-2 py-0.5 rounded-[4px] bg-amber-600 hover:bg-amber-500 text-zinc-950 font-semibold"
              >
                Force Overwrite
              </button>
            </div>
          </div>
        )}

        {/* Main Split: Full-Viewport Dotted Canvas + Optional Contextual Slide-Over Right Drawer */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div
            onDragOver={handleCanvasDragOver}
            onDragLeave={handleCanvasDragLeave}
            onDrop={handleCanvasDrop}
            onMouseMove={handleCanvasPointerMove}
            onMouseLeave={handleCanvasPointerLeave}
            className={`flex-1 relative min-w-0 min-h-0 transition-shadow ${
              isDragOverCanvas ? 'ring-2 ring-inset ring-primary/60' : ''
            }`}
          >
            <ReactFlow
              className={`api-lab-workflow-flow ${isAutoLayouting ? 'is-auto-layouting' : ''} ${
                connectingFrom ? 'is-connecting' : ''
              }`}
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onConnectStart={onConnectStart}
              onConnectEnd={onConnectEnd}
              onNodeDragStart={handleDragStart}
              onNodeDrag={handleNodeDrag}
              onNodeDragStop={handleDragStop}
              onSelectionDragStart={handleDragStart}
              onSelectionDragStop={handleDragStop}
              onPaneClick={handlePaneClick}
              onEdgeClick={handleEdgeClick}
              elevateEdgesOnSelect
              nodesDraggable={!canvasLocked}
              nodesConnectable={!canvasLocked}
              elementsSelectable
              fitView
              fitViewOptions={FIT_VIEW_OPTIONS}
              minZoom={0.25}
              maxZoom={2}
              proOptions={PRO_OPTIONS}
              deleteKeyCode={DELETE_KEY_CODE}
            >
              <Background
                variant={BackgroundVariant.Dots}
                gap={18}
                size={1.2}
                color="rgb(var(--color-zinc-750))"
              />
              <MiniMap
                nodeColor={minimapNodeColor}
                maskColor="rgb(var(--color-zinc-950) / 0.72)"
                style={MINIMAP_STYLE}
                pannable
                zoomable
              />
            </ReactFlow>

            <WorkflowCollabCursors
              cursors={collab.cursors}
              participants={collab.participants}
              nodes={definition.nodes}
            />

            {/* Top-Right Floating Vertical Utility Rail (matching reference images 1 & 2) */}
            <div className="absolute top-3 right-3 z-10 flex flex-col bg-zinc-900/95 border border-zinc-800 rounded-[6px] p-1 gap-0.5 shadow-lg select-none">
              <button
                type="button"
                onClick={() => {
                  selectSingleNode(null);
                  setRightDrawer((curr) => (curr === 'settings' ? 'none' : 'settings'));
                }}
                className={`w-7 h-7 rounded-[4px] flex items-center justify-center transition-colors ${
                  rightDrawer === 'settings'
                    ? 'bg-zinc-800 text-primary'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-850'
                }`}
                title="Workflow Settings & Variables"
                aria-label="Workflow Settings"
              >
                <Settings size={14} />
              </button>

              <button
                type="button"
                onClick={() =>
                  setRightDrawer((curr) => (curr === 'inspector' ? 'none' : 'inspector'))
                }
                className={`w-7 h-7 rounded-[4px] flex items-center justify-center transition-colors ${
                  rightDrawer === 'inspector'
                    ? 'bg-zinc-800 text-primary'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-850'
                }`}
                title="Toggle Node Inspector Drawer"
                aria-label="Toggle Node Inspector"
              >
                <PanelRight size={14} />
              </button>

              <button
                type="button"
                onClick={handleAutoLayout}
                className="w-7 h-7 rounded-[4px] flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-850 transition-colors"
                title="Auto-Arrange Flow"
                aria-label="Auto-Arrange Flow"
              >
                <GitFork size={14} />
              </button>

              <button
                type="button"
                onClick={() => setRightDrawer((curr) => (curr === 'files' ? 'none' : 'files'))}
                className={`relative w-7 h-7 rounded-[4px] flex items-center justify-center transition-colors ${
                  rightDrawer === 'files'
                    ? 'bg-zinc-800 text-primary'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-850'
                }`}
                title={`Workflow Stored Files (${workflowFiles.length})`}
                aria-label="Workflow Stored Files"
              >
                <Paperclip size={14} />
                {workflowFiles.length > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 min-w-[13px] h-[13px] px-0.5 rounded-full bg-secondary text-zinc-950 text-[8px] font-mono font-bold flex items-center justify-center">
                    {workflowFiles.length}
                  </span>
                )}
              </button>
            </div>

            {/* Bottom-Center Floating Action Dock (matching reference images 1 & 2) */}
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1 px-1.5 py-1 rounded-[6px] bg-zinc-900/95 border border-zinc-800 shadow-xl select-none">
              <button
                type="button"
                disabled={!canUndo}
                onClick={handleUndo}
                className="w-7 h-7 rounded-[4px] flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 disabled:opacity-35 disabled:hover:bg-transparent transition-colors"
                title="Undo (Ctrl+Z)"
                aria-label="Undo"
              >
                <Undo2 size={13} />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={handleRedo}
                className="w-7 h-7 rounded-[4px] flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 disabled:opacity-35 disabled:hover:bg-transparent transition-colors"
                title="Redo (Ctrl+Shift+Z)"
                aria-label="Redo"
              >
                <Redo2 size={13} />
              </button>

              <div className="w-px h-4 bg-zinc-800 mx-0.5" />

              <button
                type="button"
                onClick={handleToggleFullScreen}
                aria-pressed={fullScreenSaved !== null}
                className={`w-7 h-7 rounded-[4px] flex items-center justify-center transition-colors ${
                  fullScreenSaved
                    ? 'bg-zinc-800 text-primary'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
                }`}
                title={fullScreenSaved ? 'Exit full screen (Esc)' : 'Full screen'}
                aria-label={fullScreenSaved ? 'Exit full screen' : 'Full screen'}
              >
                {fullScreenSaved ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
              <button
                type="button"
                onClick={handleAutoLayout}
                className="w-7 h-7 rounded-[4px] flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                title="Auto-Arrange Nodes"
                aria-label="Auto-Arrange Nodes"
              >
                <LayoutGrid size={13} />
              </button>

              <div className="w-px h-4 bg-zinc-800 mx-0.5" />

              {/* Primary Theme-Colored Split Run / Stop Button */}
              <div className="flex items-center rounded-[4px] overflow-hidden">
                <button
                  type="button"
                  onClick={() => void handleRunOrStop()}
                  className={`h-7 px-3 text-xs font-semibold flex items-center gap-1.5 transition-colors ${
                    runtime.isRunning
                      ? 'bg-red-600 hover:bg-red-500 text-white'
                      : 'bg-primary hover:bg-primary-hover text-zinc-950'
                  }`}
                  title="Run or Stop Workflow (Ctrl+Enter)"
                >
                  {runtime.isRunning ? (
                    <>
                      <Square size={11} />
                      <span>Stop</span>
                    </>
                  ) : (
                    <>
                      <Play size={11} />
                      <span>{runMode === 'live' ? 'Live' : 'Run'}</span>
                    </>
                  )}
                </button>
                <button
                  ref={runMenuBtnRef}
                  type="button"
                  disabled={runtime.isRunning}
                  onClick={() => setRunMenuOpen((prev) => !prev)}
                  className={`h-7 px-1.5 border-l transition-colors disabled:opacity-50 ${
                    runtime.isRunning
                      ? 'bg-red-600 border-red-700 text-white'
                      : 'bg-primary hover:bg-primary-hover border-zinc-950/20 text-zinc-950'
                  }`}
                  title="Run mode options"
                  aria-label="Run mode options"
                >
                  <ChevronUp size={12} />
                </button>
              </div>

              <button
                type="button"
                onClick={() => setConsoleExpanded((prev) => !prev)}
                className={`relative w-7 h-7 rounded-[4px] flex items-center justify-center transition-colors ${
                  consoleExpanded
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
                }`}
                title={getConsoleToggleTitle(consoleExpanded, isMac)}
                aria-label={consoleExpanded ? 'Hide Console' : 'Show Console'}
                aria-pressed={consoleExpanded}
              >
                <History size={13} />
                {runtime.status !== 'idle' && (
                  <span
                    className={`absolute top-1 right-1 w-1.5 h-1.5 rounded-full ${
                      runtime.isRunning
                        ? 'bg-sky-400 animate-pulse'
                        : runtime.status === 'passed'
                        ? 'bg-emerald-400'
                        : 'bg-red-400'
                    }`}
                  />
                )}
              </button>

              <div className="w-px h-4 bg-zinc-800 mx-0.5" />

              <button
                type="button"
                onClick={() => {
                  setPendingAutoConnect(null);
                  setPickerOpen(true);
                }}
                className="h-7 px-2.5 rounded-[4px] text-xs font-medium text-zinc-200 hover:text-zinc-100 hover:bg-zinc-800 flex items-center gap-1 transition-colors"
                title="Add Node or Workspace Endpoint"
              >
                <Plus size={13} />
                <span>Node</span>
              </button>

              <button
                type="button"
                onClick={() => handleAddUtilityNode('note')}
                className="w-7 h-7 rounded-[4px] flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                title="Add Text Note Node"
                aria-label="Add Text Note Node"
              >
                <Type size={13} />
              </button>
            </div>

            {/* Run Mode Upward Popover */}
            <FloatingPortal
              isOpen={runMenuOpen}
              anchorRef={runMenuBtnRef}
              ignoreRefs={[runMenuBtnRef]}
              onClose={() => setRunMenuOpen(false)}
              width={220}
              offset={8}
              align="right"
              preferredPlacement="top"
              role="menu"
              className="bg-zinc-900 border border-zinc-800 rounded-[5px] shadow-xl p-1.5 text-xs select-none space-y-1"
            >
              <button
                type="button"
                onClick={() => {
                  setRunMode('test');
                  setRunMenuOpen(false);
                }}
                className={`w-full px-2.5 py-1.5 rounded-[4px] text-left flex items-center justify-between transition-colors ${
                  runMode === 'test'
                    ? 'bg-zinc-800 text-zinc-100 font-medium'
                    : 'text-zinc-300 hover:bg-zinc-850'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Play size={11} className="text-primary" />
                  <span>Test Run (DAG)</span>
                </span>
                {runMode === 'test' && <span className="w-1.5 h-1.5 rounded-full bg-primary" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  setRunMode('live');
                  setRunMenuOpen(false);
                }}
                className={`w-full px-2.5 py-1.5 rounded-[4px] text-left flex items-center justify-between transition-colors ${
                  runMode === 'live'
                    ? 'bg-zinc-800 text-sky-300 font-medium'
                    : 'text-zinc-300 hover:bg-zinc-850'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Radio size={11} className="text-sky-400" />
                  <span>Live Listen (Stream / FIX)</span>
                </span>
                {runMode === 'live' && <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />}
              </button>
              <div className="h-px bg-zinc-800 my-1" />
              <label className="px-2.5 py-1 flex items-center justify-between gap-2 text-[11px] text-zinc-300 cursor-pointer">
                <span>Stop on first failure</span>
                <input
                  type="checkbox"
                  checked={stopOnFailure}
                  onChange={(e) =>
                    updateDefinition(
                      (prev) => ({
                        ...prev,
                        settings: { ...prev.settings, stop_on_failure: e.target.checked },
                      }),
                      { recordHistory: true }
                    )
                  }
                  className="rounded border-zinc-700 bg-zinc-950 accent-amber-500"
                />
              </label>
            </FloatingPortal>

            {/* Integrated Zoom Controls over Minimap Corner */}
            <MinimapZoomOverlay locked={canvasLocked} onToggleLock={handleToggleLock} />
          </div>

          {/* Contextual Right Slide-Over Drawer (Hidden by default) */}
          {rightDrawer === 'files' && (
            <WorkflowFilesDrawer
              workflowId={workflow.id}
              files={workflowFiles}
              onClose={() => setRightDrawer('none')}
              onFilesChanged={() => {
                void refetchFiles();
                queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
              }}
              onAddFileNode={handleAddFileAssetNode}
            />
          )}

          {(rightDrawer === 'inspector' || rightDrawer === 'settings') && (
            <WorkflowResizablePanel>
              <WorkflowInspectorPanel
                workflowId={workflow.id}
                workflowDescription={description}
                definition={definition}
                selectedNode={rightDrawer === 'settings' ? null : selectedNode}
                requestedTab={inspectorRequestedTab}
                requestedTabNonce={inspectorTabNonce}
                liveState={
                  rightDrawer === 'inspector' && selectedNode
                    ? runtime.nodeStates[selectedNode.id]
                    : undefined
                }
                upstreamLiveOutput={
                  rightDrawer === 'inspector' && selectedNode ? upstreamLiveOutput : undefined
                }
                workspaceEndpoints={workspaceEndpoints}
                workflowFiles={workflowFiles}
                activeVariables={activeVariables}
                onClose={() => setRightDrawer('none')}
                onUpdateDescription={setDescription}
                onUpdateDefinition={(updater) => updateDefinition(updater, { recordHistory: true })}
                onUpdateNodeData={handleUpdateNodeData}
                onDuplicateNode={handleDuplicateNode}
                onDeleteNode={handleDeleteNode}
                onOpenEndpointInTab={(ep) => openEndpoint(ep)}
                onOpenFilesDrawer={() => setRightDrawer('files')}
              />
            </WorkflowResizablePanel>
          )}
        </div>

        {/* Collapsible Execution & Run History Console (Opened via Dock History button or auto-opened on failure) */}
        {consoleExpanded && (
          <WorkflowExecutionConsole
            runtime={runtime}
            runHistory={runHistory}
            activeEnvironmentName={activeEnvironmentName}
            currentWorkflowVersion={currentVersion}
            currentUserId={currentUser?.id}
            currentNodeIds={currentNodeIds}
            isExpanded={consoleExpanded}
            requestedTab={consoleRequestedTab}
            requestedStepId={consoleRequestedStepId}
            requestNonce={consoleRequestNonce}
            onToggleExpand={() => setConsoleExpanded((prev) => !prev)}
            hideConsoleTitle={getConsoleToggleTitle(true, isMac)}
            onClear={() => {
              lastAutoOpenedFailureKeyRef.current = null;
              setConsoleRequestedStepId(null);
              clearRun(workflow.id);
            }}
            onSelectNode={focusNodeOnCanvas}
            onDeleteRun={handleDeleteRun}
            onClearHistory={handleClearRunHistory}
          />
        )}

        {/* Node & Endpoint Picker Modal */}
        <WorkflowNodePickerModal
          isOpen={pickerOpen}
          workspaceEndpoints={workspaceEndpoints}
          subtitle={pendingAutoConnect ? 'Auto-connects to flow' : undefined}
          onClose={() => {
            setPickerOpen(false);
            setPendingAutoConnect(null);
          }}
          onPickEndpoint={(ep) => handleAddEndpointNode(ep)}
          onPickUtility={(type) => handleAddUtilityNode(type)}
        />

        {/* Create from Collection Modal */}
        <WorkflowCollectionImportModal
          isOpen={collectionImportOpen}
          collections={collections}
          workspaceEndpoints={workspaceEndpoints}
          onClose={() => setCollectionImportOpen(false)}
          onImport={(endpoints, appendDisplay) => {
            const nextDef = buildCollectionWorkflow(definitionRef.current, endpoints, {
              appendDisplay,
            });
            updateDefinition(nextDef, { recordHistory: true });
            triggerSmoothFitView(60);
          }}
        />
      </div>
    </LoopDropHintContext.Provider>
    </WorkflowCanvasProvider>
  );
};

const WorkflowEditorViewInner: React.FC<{ workflow: Workflow }> = ({ workflow }) => {
  return (
    <ReactFlowProvider>
      <WorkflowEditorInner workflow={workflow} />
    </ReactFlowProvider>
  );
};

export const WorkflowEditorView = React.memo(WorkflowEditorViewInner);
WorkflowEditorView.displayName = 'WorkflowEditorView';
