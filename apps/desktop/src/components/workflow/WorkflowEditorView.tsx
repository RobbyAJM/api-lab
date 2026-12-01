import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type OnEdgesChange,
  type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Collection,
  CollectionFolder,
  VariableResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowFileMeta,
  WorkflowNodeData,
  WorkflowNodeType,
  WorkflowRun,
  WorkflowRunMode,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import {
  AlertTriangle,
  LayoutGrid,
  Lock,
  Maximize2,
  Minus,
  Paperclip,
  Play,
  Plus,
  Radio,
  Save,
  Square,
  Unlock,
} from 'lucide-react';
import { apiRequest } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import {
  EMPTY_WORKFLOW_RUNTIME,
  useWorkflowRunStore,
} from '../../store/useWorkflowRunStore';
import { createNativeWorkflowAdapter } from '../../utils/workflowNativeAdapter';
import {
  applyWorkflowEdgeChanges,
  applyWorkflowNodeChanges,
  areStringSetsEqual,
  createWorkflowDraftSyncController,
  detectNodeDragStateChange,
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
  findMissingEndpointNodeIds,
  normalizeWorkflowDefinitionForDirtyCheck,
  validateWorkflowConnection,
} from '../../utils/workflowSchema';
import { autoLayoutWorkflowNodes } from '../../utils/workflowLayout';
import { WorkflowNodeCard, type WorkflowCanvasNodeData } from './WorkflowNodeCard';
import { WorkflowAnimatedEdge } from './WorkflowAnimatedEdge';
import { WorkflowNodePickerModal } from './WorkflowNodePickerModal';
import { WorkflowFilesDrawer } from './WorkflowFilesDrawer';
import { WorkflowInspectorPanel } from './WorkflowInspectorPanel';
import { WorkflowExecutionConsole } from './WorkflowExecutionConsole';

const NODE_TYPES = {
  workflowNode: WorkflowNodeCard,
};

const EDGE_TYPES = {
  workflowEdge: WorkflowAnimatedEdge,
};

const EMPTY_ENDPOINTS: WorkspaceEndpointSummary[] = [];
const EMPTY_COLLECTIONS: Collection[] = [];
const EMPTY_ENV_VARS: VariableResponse[] = [];
const EMPTY_FILES: WorkflowFileMeta[] = [];
const EMPTY_RUNS: WorkflowRun[] = [];
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const FIT_VIEW_OPTIONS = { padding: 0.24 };
const PRO_OPTIONS = { hideAttribution: true };
const DELETE_KEY_CODE = ['Backspace', 'Delete'];
const MINIMAP_STYLE: React.CSSProperties = {
  width: 156,
  height: 98,
  borderRadius: 5,
  border: '1px solid rgb(var(--color-zinc-800))',
  bottom: 36,
  right: 12,
};

function minimapNodeColor(node: Node): string {
  const data = node.data as WorkflowCanvasNodeData | undefined;
  switch (data?.nodeType) {
    case 'start':
      return '#f59e0b';
    case 'http_request':
      return '#22c55e';
    case 'grpc_unary':
      return '#fbbf24';
    case 'grpc_stream':
      return '#38bdf8';
    case 'fix_session':
    case 'fix_send':
      return '#60a5fa';
    case 'assert':
      return '#34d399';
    case 'condition':
      return '#a855f7';
    case 'file_asset':
      return '#f97316';
    default:
      return '#9ca3af';
  }
}

const WorkflowCanvasControls: React.FC<{
  locked: boolean;
  onToggleLock: () => void;
  onAutoLayout: () => void;
}> = ({ locked, onToggleLock, onAutoLayout }) => {
  const { zoomIn, zoomOut, fitView } = useReactFlow();

  return (
    <div className="absolute bottom-3 left-3 z-10 flex flex-col bg-zinc-900/95 border border-zinc-800 rounded-[5px] divide-y divide-zinc-800 select-none">
      <button
        type="button"
        onClick={() => void zoomIn({ duration: 150 })}
        className="w-7 h-7 flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition"
        title="Zoom In"
      >
        <Plus size={13} />
      </button>
      <button
        type="button"
        onClick={() => void zoomOut({ duration: 150 })}
        className="w-7 h-7 flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition"
        title="Zoom Out"
      >
        <Minus size={13} />
      </button>
      <button
        type="button"
        onClick={() => void fitView({ padding: 0.22, duration: 200 })}
        className="w-7 h-7 flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition"
        title="Fit View"
      >
        <Maximize2 size={12} />
      </button>
      <button
        type="button"
        onClick={onToggleLock}
        className={`w-7 h-7 flex items-center justify-center transition ${
          locked
            ? 'text-primary bg-zinc-850'
            : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
        }`}
        title={locked ? 'Unlock Canvas' : 'Lock Canvas'}
      >
        {locked ? <Lock size={12} /> : <Unlock size={12} />}
      </button>
      <button
        type="button"
        onClick={onAutoLayout}
        className="w-7 h-7 flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition"
        title="Auto-Layout Nodes"
      >
        <LayoutGrid size={12} />
      </button>
    </div>
  );
};

const WorkflowEditorInner: React.FC<{ workflow: Workflow }> = ({ workflow }) => {
  const queryClient = useQueryClient();
  const { fitView, setCenter, getNodes } = useReactFlow();
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const activeEnvironmentId = useAppStore((s) => s.activeEnvironmentId);
  const updateOpenWorkflow = useAppStore((s) => s.updateOpenWorkflow);
  const setWorkflowDraft = useAppStore((s) => s.setWorkflowDraft);
  const clearWorkflowDraft = useAppStore((s) => s.clearWorkflowDraft);
  const openEndpoint = useAppStore((s) => s.openEndpoint);

  const runtime = useWorkflowRunStore(
    (s) => s.runs[workflow.id] ?? EMPTY_WORKFLOW_RUNTIME
  );
  const startRun = useWorkflowRunStore((s) => s.startRun);
  const stopRun = useWorkflowRunStore((s) => s.stopRun);
  const clearRun = useWorkflowRunStore((s) => s.clearRun);

  const measuredRef = useRef<Map<string, NodeMeasuredSize>>(new Map());
  const nodeProjectionCacheRef = useRef<Map<string, ProjectedNodeCacheEntry>>(new Map());
  const edgeProjectionCacheRef = useRef<Map<string, ProjectedEdgeCacheEntry>>(new Map());
  const prevRfNodesRef = useRef<ProjectedCanvasNode[] | undefined>(undefined);
  const prevRfEdgesRef = useRef<ProjectedCanvasEdge[] | undefined>(undefined);
  const prevMissingEndpointIdsRef = useRef<ReadonlySet<string>>(EMPTY_ID_SET);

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
  // Authoritative ref updated ONLY through updateDefinition (never overwritten during render)
  // so concrete value updates prevent React 18 mixed-lane rebase re-allocation loops.
  const definitionRef = useRef<WorkflowDefinition>(definition);

  const updateDefinition = useCallback(
    (updater: WorkflowDefinition | ((prev: WorkflowDefinition) => WorkflowDefinition)) => {
      const prev = definitionRef.current;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next === prev) return;
      definitionRef.current = next;
      setDefinition(next);
    },
    []
  );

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

  const [pickerOpen, setPickerOpen] = useState(false);
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(false);
  const [consoleExpanded, setConsoleExpanded] = useState(true);
  const [canvasLocked, setCanvasLocked] = useState(false);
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

  // Sync draft state for dirty indicator in workbench tab bar (deferred while dragging)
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
    };
  }, []);

  // Fetch same-workspace endpoints
  const { data: workspaceEndpoints = EMPTY_ENDPOINTS } = useQuery<WorkspaceEndpointSummary[]>({
    queryKey: ['workspace_endpoints', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<WorkspaceEndpointSummary[]>(`/workspaces/${activeWorkspaceId}/endpoints`)
        : Promise.resolve(EMPTY_ENDPOINTS),
    enabled: !!activeWorkspaceId,
  });

  // Fetch workspace collections (for auth/header inheritance)
  const { data: collections = EMPTY_COLLECTIONS } = useQuery<Collection[]>({
    queryKey: ['collections', activeWorkspaceId],
    queryFn: () =>
      activeWorkspaceId
        ? apiRequest<Collection[]>(`/workspaces/${activeWorkspaceId}/collections`)
        : Promise.resolve(EMPTY_COLLECTIONS),
    enabled: !!activeWorkspaceId,
  });

  // Fetch active environment variables
  const { data: envVars = EMPTY_ENV_VARS } = useQuery<VariableResponse[]>({
    queryKey: ['variables', activeEnvironmentId],
    queryFn: () =>
      activeEnvironmentId
        ? apiRequest<VariableResponse[]>(`/environments/${activeEnvironmentId}/variables`)
        : Promise.resolve(EMPTY_ENV_VARS),
    enabled: !!activeEnvironmentId,
  });

  // Fetch workflow stored files metadata
  const { data: workflowFiles = EMPTY_FILES, refetch: refetchFiles } = useQuery<WorkflowFileMeta[]>({
    queryKey: ['workflow_files', workflow.id],
    queryFn: () => apiRequest<WorkflowFileMeta[]>(`/workflows/${workflow.id}/files`),
    initialData: workflow.files,
  });

  // Fetch workflow run history
  const { data: runHistory = EMPTY_RUNS, refetch: refetchRuns } = useQuery<WorkflowRun[]>({
    queryKey: ['workflow_runs', workflow.id],
    queryFn: () => apiRequest<WorkflowRun[]>(`/workflows/${workflow.id}/runs`),
  });

  const activeVariables = useMemo(() => {
    const map: Record<string, string> = {};
    for (const v of envVars) map[v.key] = v.value;
    for (const v of definition.variables || []) {
      if (v.enabled !== false && v.key?.trim()) map[v.key.trim()] = v.value;
    }
    Object.assign(map, runtime.variables);
    return map;
  }, [envVars, definition.variables, runtime.variables]);

  const missingEndpointNodeIds = useMemo(() => {
    const next = findMissingEndpointNodeIds(definition, workspaceEndpoints);
    if (areStringSetsEqual(prevMissingEndpointIdsRef.current, next)) {
      return prevMissingEndpointIdsRef.current;
    }
    prevMissingEndpointIdsRef.current = next;
    return next;
  }, [definition, workspaceEndpoints]);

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

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      updateDefinition((prev) => {
        const nextEdges = prev.edges.filter((e) => e.id !== edgeId);
        if (nextEdges.length === prev.edges.length) return prev;
        return { ...prev, edges: nextEdges };
      });
      if (selectedEdgeIdsRef.current.has(edgeId)) {
        const next = new Set(selectedEdgeIdsRef.current);
        next.delete(edgeId);
        updateSelectedEdgeIds(next.size === 0 ? EMPTY_ID_SET : next);
      }
    },
    [updateDefinition, updateSelectedEdgeIds]
  );

  // Build React Flow Node[] and Edge[] projections while preserving per-item object identity
  const rfNodes: Node[] = useMemo(() => {
    const projected = projectWorkflowNodesToReactFlow({
      nodes: definition.nodes,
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

  const rfEdges: Edge[] = useMemo(() => {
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

  const handleDragStart = useCallback(() => {
    draftSyncRef.current?.setDragging(true);
  }, []);

  const handleDragStop = useCallback(() => {
    draftSyncRef.current?.setDragging(false);
  }, []);

  const onNodesChange: OnNodesChange<Node> = useCallback(
    (changes) => {
      const changeList = changes.toArray();
      const dragState = detectNodeDragStateChange(changeList);
      if (dragState === 'dragging') {
        draftSyncRef.current?.setDragging(true);
      }

      // Record node measurements synchronously outside React state updaters
      recordNodeDimensionChanges(changeList, measuredRef.current);

      if (hasWorkflowNodeDataChanges(changeList)) {
        updateDefinition((prev) => {
          const result = applyWorkflowNodeChanges(prev.nodes, prev.edges, changeList);
          if (!result.changed) return prev;
          return {
            ...prev,
            nodes: result.nodes,
            edges: result.edges,
          };
        });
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
      }
    },
    [updateDefinition, updateSelectedNodeIds, updateSelectedEdgeIds]
  );

  const onEdgesChange: OnEdgesChange<Edge> = useCallback(
    (changes) => {
      const changeList = changes.toArray();
      if (hasWorkflowEdgeDataChanges(changeList)) {
        updateDefinition((prev) => {
          const result = applyWorkflowEdgeChanges(prev.edges, changeList);
          if (!result.changed) return prev;
          return {
            ...prev,
            edges: result.edges,
          };
        });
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
      const currDef = definitionRef.current;
      const check = validateWorkflowConnection(currDef.nodes, currDef.edges, {
        source: connection.source,
        target: connection.target,
        sourceHandle: connection.sourceHandle,
        targetHandle: connection.targetHandle,
      });
      if (!check.valid) {
        setStatusMessage(check.reason || 'Invalid connection');
        setTimeout(() => setStatusMessage(null), 2600);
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
      updateDefinition((prev) => ({
        ...prev,
        edges: [...prev.edges, newEdge],
      }));
    },
    [updateDefinition]
  );

  const handlePaneClick = useCallback(() => {
    selectSingleNode(null);
  }, [selectSingleNode]);

  const handleToggleLock = useCallback(() => {
    setCanvasLocked((prev) => !prev);
  }, []);

  const nextNewNodePosition = useCallback(() => {
    const count = definitionRef.current.nodes.length;
    const col = count % 4;
    const row = Math.floor(count / 4);
    return { x: 100 + col * 290, y: 120 + row * 170 };
  }, []);

  const handleAddEndpointNode = useCallback(
    (endpoint: WorkspaceEndpointSummary) => {
      const node = createNodeForEndpoint(endpoint, nextNewNodePosition());
      updateDefinition((prev) => ({
        ...prev,
        nodes: [...prev.nodes, node],
      }));
      selectSingleNode(node.id);
    },
    [nextNewNodePosition, updateDefinition, selectSingleNode]
  );

  const handleAddUtilityNode = useCallback(
    (
      type: Extract<
        WorkflowNodeType,
        'start' | 'assert' | 'condition' | 'transform' | 'fix_send' | 'file_asset'
      >
    ) => {
      const node = createUtilityNode(type, nextNewNodePosition());
      updateDefinition((prev) => ({
        ...prev,
        nodes: [...prev.nodes, node],
      }));
      selectSingleNode(node.id);
    },
    [nextNewNodePosition, updateDefinition, selectSingleNode]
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
      updateDefinition((prev) => ({
        ...prev,
        nodes: [...prev.nodes, node],
      }));
      selectSingleNode(node.id);
    },
    [nextNewNodePosition, updateDefinition, selectSingleNode]
  );

  const handleUpdateNodeData = useCallback(
    (nodeId: string, patch: Partial<WorkflowNodeData>) => {
      updateDefinition((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n
        ),
      }));
    },
    [updateDefinition]
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      measuredRef.current.delete(nodeId);
      updateDefinition((prev) => ({
        ...prev,
        nodes: prev.nodes.filter((n) => n.id !== nodeId),
        edges: prev.edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
      }));
      if (selectedNodeIdsRef.current.has(nodeId)) {
        const next = new Set(selectedNodeIdsRef.current);
        next.delete(nodeId);
        updateSelectedNodeIds(next.size === 0 ? EMPTY_ID_SET : next);
      }
    },
    [updateDefinition, updateSelectedNodeIds]
  );

  const handleAutoLayout = useCallback(() => {
    updateDefinition((prev) => ({
      ...prev,
      nodes: autoLayoutWorkflowNodes(prev.nodes, prev.edges),
    }));
    setTimeout(() => void fitView({ padding: 0.22, duration: 220 }), 30);
  }, [fitView, updateDefinition]);

  const handleSave = useCallback(
    async (forceVersion?: number) => {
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
        setStatusMessage('Saved');
        setTimeout(() => setStatusMessage(null), 1800);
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
      name,
      description,
      clearWorkflowDraft,
      updateOpenWorkflow,
      queryClient,
      activeWorkspaceId,
    ]
  );

  const handleRunOrStop = useCallback(async () => {
    if (runtime.isRunning) {
      stopRun(workflow.id);
      return;
    }

    setConsoleExpanded(true);
    const envMap: Record<string, string> = {};
    for (const v of envVars) envMap[v.key] = v.value;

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
          void apiRequest(`/workflows/${workflow.id}/runs`, {
            method: 'POST',
            body: JSON.stringify({
              mode: result.mode,
              status: result.status,
              total_steps: result.totalSteps,
              passed_assertions: result.passedAssertions,
              failed_assertions: result.failedAssertions,
              duration_ms: result.durationMs,
              started_at: result.startedAt,
              finished_at: result.finishedAt,
              summary: {
                steps: result.steps.slice(0, 50).map((s) => ({
                  nodeId: s.nodeId,
                  nodeLabel: s.nodeLabel,
                  status: s.status,
                  durationMs: s.durationMs,
                  error: s.error,
                  assertionsPassed: s.assertions.filter((a) => a.passed).length,
                  assertionsFailed: s.assertions.filter((a) => !a.passed).length,
                })),
              },
            }),
          })
            .then(() => {
              void refetchRuns();
              queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
            })
            .catch(() => {
              // ignore persistence errors on offline dev runs
            });
        },
      });
    } catch (err: any) {
      setStatusMessage(err?.message || 'Workflow execution failed');
    }
  }, [
    runtime.isRunning,
    stopRun,
    workflow.id,
    envVars,
    workspaceEndpoints,
    workflowFiles,
    collections,
    queryClient,
    startRun,
    runMode,
    refetchRuns,
    activeWorkspaceId,
  ]);

  // Keyboard shortcuts: Ctrl+S save, Ctrl+Enter run/stop
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S') && !e.shiftKey) {
        e.preventDefault();
        void handleSave();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleRunOrStop();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, handleRunOrStop]);

  const focusNodeOnCanvas = useCallback(
    (nodeId: string) => {
      selectSingleNode(nodeId);
      const target = getNodes().find((n) => n.id === nodeId);
      if (target) {
        void setCenter(target.position.x + 124, target.position.y + 40, {
          zoom: 1,
          duration: 220,
        });
      }
    },
    [getNodes, setCenter, selectSingleNode]
  );

  const currentDefinitionDigest = useMemo(
    () => normalizeWorkflowDefinitionForDirtyCheck(definition),
    [definition]
  );

  const dirty =
    currentDefinitionDigest !== savedDefinitionDigest ||
    name !== workflow.name ||
    description !== (workflow.description || '');

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-zinc-950">
      {/* Monolithic Workflow Command Bar */}
      <div className="h-10 px-3 border-b border-zinc-800/80 bg-zinc-950 flex items-center justify-between gap-2 flex-shrink-0 select-none">
        {/* Left: Editable Name + Version + Status */}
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
              className="bg-zinc-900 border border-zinc-700 rounded px-2 py-0.5 text-xs font-semibold text-zinc-100 focus:outline-none w-52"
            />
          ) : (
            <button
              type="button"
              onClick={() => setIsEditingName(true)}
              className="text-xs font-semibold text-zinc-100 hover:text-primary truncate max-w-[220px] transition"
              title="Click to rename workflow"
            >
              {name}
            </button>
          )}
          <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
            v{currentVersion}
          </span>
          {statusMessage && (
            <span className="text-[11px] font-mono text-amber-400 truncate max-w-[240px]">
              · {statusMessage}
            </span>
          )}
        </div>

        {/* Center/Right: Mode Toggle, Run/Stop CTA, Add Node, Files, Save */}
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {/* Test Run vs Live Listen Mode Switch */}
          <div className="flex items-center rounded border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
            <button
              type="button"
              disabled={runtime.isRunning}
              onClick={() => setRunMode('test')}
              className={`px-2 py-0.5 rounded-[3px] font-medium transition ${
                runMode === 'test'
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
              title="Automation Test Mode: runs DAG & waits for configured stream/FIX expectations"
            >
              Test Run
            </button>
            <button
              type="button"
              disabled={runtime.isRunning}
              onClick={() => setRunMode('live')}
              className={`px-2 py-0.5 rounded-[3px] font-medium flex items-center gap-1 transition ${
                runMode === 'live'
                  ? 'bg-zinc-800 text-sky-300'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
              title="Live Reactive Mode: keeps gRPC Stream / FIX Market Data connected indefinitely"
            >
              <Radio size={10} />
              <span>Live</span>
            </button>
          </div>

          {/* Primary Run / Stop Monolithic Action */}
          <button
            type="button"
            onClick={() => void handleRunOrStop()}
            className={`h-7 px-3 rounded text-xs font-semibold flex items-center gap-1.5 transition ${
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
                <span>{runMode === 'live' ? 'Start Live' : 'Run Test'}</span>
              </>
            )}
          </button>

          <div className="h-4 w-px bg-zinc-800 mx-0.5" />

          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="h-7 px-2.5 rounded text-xs font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 flex items-center gap-1 transition"
          >
            <Plus size={12} className="text-primary" />
            <span>Add Node</span>
          </button>

          <button
            type="button"
            onClick={() => setFilesDrawerOpen((prev) => !prev)}
            className={`h-7 px-2.5 rounded text-xs font-medium border flex items-center gap-1.5 transition ${
              filesDrawerOpen
                ? 'bg-zinc-800 border-zinc-700 text-zinc-100'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300'
            }`}
            title="Manage PostgreSQL-stored workflow files (<= 512 KB)"
          >
            <Paperclip size={12} className="text-secondary" />
            <span>Files</span>
            <span className="text-[10px] font-mono text-zinc-400 tabular-nums">
              ({workflowFiles.length})
            </span>
          </button>

          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className={`h-7 px-2.5 rounded text-xs font-medium border flex items-center gap-1 transition ${
              dirty
                ? 'bg-zinc-800 hover:bg-zinc-750 border-primary/60 text-zinc-100'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300'
            }`}
            title="Save Workflow (Ctrl+S)"
          >
            <Save size={12} />
            <span>{saving ? 'Saving...' : 'Save'}</span>
          </button>
        </div>
      </div>

      {/* Optimistic Lock Conflict Banner */}
      {conflictRemote && (
        <div className="px-3 py-1.5 bg-amber-950/50 border-b border-amber-800/60 flex items-center justify-between text-xs text-amber-200 flex-shrink-0">
          <div className="flex items-center gap-2">
            <AlertTriangle size={13} className="text-amber-400" />
            <span>
              Remote server has workflow v{conflictRemote.version}. Overwrite server version or reload latest?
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
                setName(conflictRemote.name);
                setDescription(conflictRemote.description || '');
                setCurrentVersion(conflictRemote.version);
                currentVersionRef.current = conflictRemote.version;
                updateOpenWorkflow(conflictRemote);
                clearWorkflowDraft(workflow.id);
                setConflictRemote(null);
              }}
              className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800"
            >
              Reload Server v{conflictRemote.version}
            </button>
            <button
              type="button"
              onClick={() => void handleSave(conflictRemote.version)}
              className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 text-zinc-950 font-semibold"
            >
              Force Overwrite
            </button>
          </div>
        </div>
      )}

      {/* Main Split: Canvas + Contextual Right Panel */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* React Flow Interactive Dotted Canvas */}
        <div className="flex-1 relative min-w-0 min-h-0">
          <ReactFlow
            className="api-lab-workflow-flow"
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeDragStart={handleDragStart}
            onNodeDragStop={handleDragStop}
            onSelectionDragStart={handleDragStart}
            onSelectionDragStop={handleDragStop}
            onPaneClick={handlePaneClick}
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

          {/* Bottom-Left Vertical Control Rail */}
          <WorkflowCanvasControls
            locked={canvasLocked}
            onToggleLock={handleToggleLock}
            onAutoLayout={handleAutoLayout}
          />

          {/* Bottom-Right Compact Shortcut Hint Strip */}
          <div className="absolute bottom-2.5 right-3 z-10 px-2.5 py-1 rounded-[4px] bg-zinc-900/95 border border-zinc-800 text-[10px] font-mono text-zinc-400 select-none pointer-events-none">
            Drag ports to link · Del to remove · Ctrl+Enter to run
          </div>
        </div>

        {/* Right Panel: Files Drawer OR Contextual Node Inspector */}
        {filesDrawerOpen ? (
          <WorkflowFilesDrawer
            workflowId={workflow.id}
            files={workflowFiles}
            onClose={() => setFilesDrawerOpen(false)}
            onFilesChanged={() => {
              void refetchFiles();
              queryClient.invalidateQueries({ queryKey: ['workflows', activeWorkspaceId] });
            }}
            onAddFileNode={handleAddFileAssetNode}
          />
        ) : (
          <WorkflowInspectorPanel
            workflowDescription={description}
            definition={definition}
            selectedNode={selectedNode}
            liveState={selectedNode ? runtime.nodeStates[selectedNode.id] : undefined}
            workspaceEndpoints={workspaceEndpoints}
            workflowFiles={workflowFiles}
            activeVariables={activeVariables}
            onUpdateDescription={setDescription}
            onUpdateDefinition={updateDefinition}
            onUpdateNodeData={handleUpdateNodeData}
            onDeleteNode={handleDeleteNode}
            onOpenEndpointInTab={(ep) => openEndpoint(ep)}
            onOpenFilesDrawer={() => setFilesDrawerOpen(true)}
          />
        )}
      </div>

      {/* Bottom Automation Test & Execution Console */}
      <WorkflowExecutionConsole
        runtime={runtime}
        runHistory={runHistory}
        isExpanded={consoleExpanded}
        onToggleExpand={() => setConsoleExpanded((prev) => !prev)}
        onClear={() => clearRun(workflow.id)}
        onSelectNode={focusNodeOnCanvas}
      />

      {/* Same-Workspace Node Picker Modal */}
      <WorkflowNodePickerModal
        isOpen={pickerOpen}
        workspaceEndpoints={workspaceEndpoints}
        onClose={() => setPickerOpen(false)}
        onPickEndpoint={handleAddEndpointNode}
        onPickUtility={handleAddUtilityNode}
      />
    </div>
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
