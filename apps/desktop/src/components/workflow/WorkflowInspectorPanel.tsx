import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  Collection,
  CollectionFolder,
  HttpAuth,
  SavedResponse,
  WorkflowAssertionOperator,
  WorkflowAssertionRule,
  WorkflowDefinition,
  WorkflowDisplayFormat,
  WorkflowExtractorRule,
  WorkflowFileMeta,
  WorkflowKeyValueOverrideMode,
  WorkflowMultipartFileBinding,
  WorkflowNode,
  WorkflowNodeData,
  WorkflowScriptOverrideMode,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  Plus,
  RotateCcw,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { apiRequest } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { type WorkflowNodeLiveState } from '../../store/useWorkflowRunStore';
import { type WorkflowVariableCatalogGroup } from '../../utils/workflowVariableCatalog';
import { WorkflowVariableContext } from '../common/WorkflowVariableContext';
import { useWorkflowVariableContextValue } from './useWorkflowVariableContextValue';
import { WorkflowVariablesPanel } from './WorkflowVariablesPanel';
import type { WorkflowNodeOutput } from '../../utils/workflowExpressions';
import { formatNodeOutputBody } from '../../utils/workflowConsole';
import { FormattedBodyViewer } from '../response/FormattedBodyViewer';
import {
  extractResponsePathSuggestions,
  resolveNodeSampleResponse,
  suggestVariableNameFromPath,
} from '../../utils/workflowExtractorAssist';
import { VariableInput } from '../common/VariableInput';
import { JavaScriptEditor } from '../common/JavaScriptEditor';
import { JsonEditor } from '../common/JsonEditor';
import { ResponsePathCombobox } from './ResponsePathCombobox';
import { SCRIPT_SUB_TABS, getScriptSnippets } from '../request/ScriptEditorPane';
import { ScriptDictionaryButton } from '../request/ScriptDictionary';
import { ScriptChainList } from '../common/ScriptChainList';
import { SCRIPT_PHASE_LABELS, effectiveWorkflowScriptSubTab, inheritedScriptListState, scriptPhaseFromSubTab, workflowNodeScriptSubTabs } from '../../utils/scriptChain';
import {
  resolveWorkflowNodeScriptChain,
  toggleDisabledInheritedScript,
} from '../../utils/workflowRequestBuilders';
import {
  createWorkflowId,
  formatEndpointSummaryTarget,
  formatFileSize,
} from '../../utils/workflowSchema';
import {
  LOOP_DEFAULT_COUNT,
  LOOP_MAX_ITERATIONS,
  normalizeLoopCount,
} from '../../utils/workflowLoop';
import type { WorkflowInspectorTab } from './WorkflowCanvasContext';
import {
  WORKFLOW_DISPLAY_FORMAT_OPTIONS,
  getDefaultSettingsTabForNodeType,
  normalizeWorkflowDisplayFormat,
} from '../../utils/workflowSchema';
import { DEFAULT_DISPLAY_SCRIPT, buildDisplayFormatPatch } from '../../utils/workflowDisplayScript';
import {
  countInputSubTabOverrides,
  countVarsAndAsserts,
  describeVarsAssertCount,
  getInspectorTabCounts,
  type InspectorInputSubTab,
} from '../../utils/workflowInspectorBadges';
import {
  loadInspectorTabMemory,
  pruneInspectorTabMemory,
  recallInspectorTab,
  rememberInspectorTab,
  resolveRequestedInspectorTab,
  saveInspectorTabMemory,
  type InspectorScriptSubTab,
  type InspectorTabMemory,
} from '../../utils/workflowInspectorMemory';

/** Compact numeric count shown next to a tab label. Neutral ground, light text. */
const CountBadge: React.FC<{ count: number; active?: boolean; title?: string }> = ({
  count,
  active = false,
  title,
}) =>
  count > 0 ? (
    <span
      title={title}
      className={`inline-flex items-center justify-center min-w-[14px] h-[14px] px-1 rounded-[3px] text-[9px] font-mono leading-none tabular-nums ${
        active ? 'bg-zinc-700 text-zinc-100' : 'bg-zinc-800 text-zinc-300'
      }`}
    >
      {count}
    </span>
  ) : null;

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

const ASSERTION_OPERATORS: Array<{ value: WorkflowAssertionOperator; label: string }> = [
  { value: 'equals', label: 'equals (==)' },
  { value: 'not_equals', label: 'not equals (!=)' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'not contains' },
  { value: 'matches_regex', label: 'matches regex' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '>=' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '<=' },
  { value: 'exists', label: 'exists' },
  { value: 'not_exists', label: 'not exists' },
  { value: 'is_empty', label: 'is empty' },
  { value: 'not_empty', label: 'not empty' },
  { value: 'type_is', label: 'type is' },
  { value: 'in_list', label: 'in list' },
  { value: 'length_eq', label: 'length ==' },
  { value: 'length_gt', label: 'length >' },
];

const SCRIPT_MODES: Array<{ value: WorkflowScriptOverrideMode; label: string }> = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'override', label: 'Override' },
  { value: 'append', label: 'Append' },
  { value: 'disable', label: 'Disable' },
];

interface WorkflowInspectorPanelProps {
  /** Scopes the per-node "last opened tab" memory. */
  workflowId?: string;
  workflowDescription: string;
  definition: WorkflowDefinition;
  selectedNode: WorkflowNode | null;
  requestedTab?: WorkflowInspectorTab;
  requestedTabNonce?: number;
  liveState?: WorkflowNodeLiveState;
  upstreamLiveOutput?: WorkflowNodeOutput;
  workspaceEndpoints: WorkspaceEndpointSummary[];
  workflowFiles: WorkflowFileMeta[];
  activeVariables: Record<string, string>;
  onClose: () => void;
  onUpdateDescription: (description: string) => void;
  onUpdateDefinition: (updater: (prev: WorkflowDefinition) => WorkflowDefinition) => void;
  onUpdateNodeData: (nodeId: string, patch: Partial<WorkflowNodeData>) => void;
  onDuplicateNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onOpenEndpointInTab: (endpoint: WorkspaceEndpointSummary) => void;
  onOpenFilesDrawer: () => void;
}

function extractEndpointHeadersList(cfg?: Record<string, any>): [string, string, boolean][] {
  if (!cfg) return [];
  if (Array.isArray(cfg.headers_list)) {
    return cfg.headers_list
      .filter((row: any) => Array.isArray(row) && String(row[0] || '').trim())
      .map((row: any) => [String(row[0]), String(row[1] ?? ''), row[3] !== false]);
  }
  if (cfg.headers && typeof cfg.headers === 'object') {
    const disabled = cfg.header_disabled || {};
    return Object.entries(cfg.headers)
      .filter(([k]) => Boolean(k.trim()))
      .map(([k, v]) => [k, String(v ?? ''), !disabled[k]]);
  }
  return [];
}

function extractEndpointQueryList(cfg?: Record<string, any>): [string, string, boolean][] {
  if (!cfg || !Array.isArray(cfg.query_params)) return [];
  return cfg.query_params
    .filter((row: any) => Array.isArray(row) && String(row[0] || '').trim())
    .map((row: any) => [String(row[0]), String(row[1] ?? ''), row[3] !== false]);
}

function extractEndpointMetadataList(cfg?: Record<string, any>): [string, string, boolean][] {
  if (!cfg) return [];
  if (Array.isArray(cfg.metadata_list)) {
    return cfg.metadata_list
      .filter((row: any) => Array.isArray(row) && String(row[0] || '').trim())
      .map((row: any) => [String(row[0]), String(row[1] ?? ''), row[3] !== false]);
  }
  if (cfg.metadata && typeof cfg.metadata === 'object') {
    const disabled = cfg.metadata_disabled || {};
    return Object.entries(cfg.metadata)
      .filter(([k]) => Boolean(k.trim()))
      .map(([k, v]) => [k, String(v ?? ''), !disabled[k]]);
  }
  return [];
}

/**
 * Provides workflow variables (for `{{var}}` hover / highlighting in node settings) and the
 * variable catalog for the Workflow Variables list.
 */
export const WorkflowInspectorPanel: React.FC<WorkflowInspectorPanelProps> = (props) => {
  const { variableCatalog, variableContext } = useWorkflowVariableContextValue(
    props.definition,
    props.workflowId
  );
  return (
    <WorkflowVariableContext.Provider value={variableContext}>
      <WorkflowInspectorPanelBody {...props} variableCatalog={variableCatalog} />
    </WorkflowVariableContext.Provider>
  );
};

const WorkflowInspectorPanelBody: React.FC<
  WorkflowInspectorPanelProps & { variableCatalog: WorkflowVariableCatalogGroup[] }
> = ({
  variableCatalog,
  workflowDescription,
  definition,
  selectedNode,
  requestedTab,
  requestedTabNonce,
  liveState,
  upstreamLiveOutput,
  workspaceEndpoints,
  workflowFiles,
  activeVariables,
  onClose,
  onUpdateDescription,
  onUpdateDefinition,
  onUpdateNodeData,
  onDuplicateNode,
  onDeleteNode,
  onOpenEndpointInTab,
  onOpenFilesDrawer,
  workflowId,
}) => {
  const [tab, setTab] = useState<WorkflowInspectorTab>('config');
  const [inputSubTab, setInputSubTab] = useState<InspectorInputSubTab>('body');
  const [rawScriptSubTab, setScriptSubTab] = useState<InspectorScriptSubTab>('pre');

  // Last opened tab / sub-tab per (workflow, node), persisted to localStorage.
  const tabMemoryRef = useRef<InspectorTabMemory | null>(null);
  if (tabMemoryRef.current === null) tabMemoryRef.current = loadInspectorTabMemory();
  const memoryWorkflowId = workflowId || 'default';
  const selectedNodeId = selectedNode?.id;
  const selectedNodeType = selectedNode?.type;

  const rememberTab = (patch: Parameters<typeof rememberInspectorTab>[3]) => {
    if (!selectedNodeId || !tabMemoryRef.current) return;
    const next = rememberInspectorTab(tabMemoryRef.current, memoryWorkflowId, selectedNodeId, patch);
    if (next !== tabMemoryRef.current) {
      tabMemoryRef.current = next;
      saveInspectorTabMemory(next);
    }
  };
  const selectTab = (next: WorkflowInspectorTab) => {
    setTab(next);
    rememberTab({ tab: next });
  };
  const selectInputSubTab = (next: InspectorInputSubTab) => {
    setInputSubTab(next);
    rememberTab({ tab: 'inputs', inputSubTab: next });
  };
  const selectScriptSubTab = (next: InspectorScriptSubTab) => {
    setScriptSubTab(next);
    rememberTab({ tab: 'scripts', scriptSubTab: next });
  };

  // Restore the remembered tab when the node changes or settings are (re)opened.
  // An explicit request for a non-default tab (e.g. the Vars row) wins over memory.
  const lastRestoreRef = useRef<{ nodeId?: string; nonce?: number }>({});
  useEffect(() => {
    const prev = lastRestoreRef.current;
    const nodeChanged = prev.nodeId !== selectedNodeId;
    const nonceChanged = prev.nonce !== requestedTabNonce;
    lastRestoreRef.current = { nodeId: selectedNodeId, nonce: requestedTabNonce };
    if (!nodeChanged && !nonceChanged) return;

    const remembered =
      selectedNodeId && tabMemoryRef.current
        ? recallInspectorTab(tabMemoryRef.current, memoryWorkflowId, selectedNodeId)
        : undefined;
    if (nonceChanged && requestedTab) {
      const defaultTab = selectedNodeType
        ? getDefaultSettingsTabForNodeType(selectedNodeType)
        : 'config';
      const resolved = resolveRequestedInspectorTab({ requestedTab, defaultTab, remembered });
      setTab(resolved);
      if (resolved !== remembered?.tab) rememberTab({ tab: resolved });
    } else if (remembered) {
      setTab(remembered.tab);
    }
    if (remembered?.inputSubTab) setInputSubTab(remembered.inputSubTab);
    if (remembered?.scriptSubTab) setScriptSubTab(remembered.scriptSubTab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNodeId, requestedTabNonce]);

  // Forget remembered tabs of nodes that were deleted from this workflow.
  const nodeIdsKey = definition.nodes.map((n) => n.id).join('|');
  useEffect(() => {
    // An empty definition is usually a workflow that has not loaded yet.
    if (!tabMemoryRef.current || definition.nodes.length === 0) return;
    const pruned = pruneInspectorTabMemory(
      tabMemoryRef.current,
      memoryWorkflowId,
      definition.nodes.map((n) => n.id)
    );
    if (pruned !== tabMemoryRef.current) {
      tabMemoryRef.current = pruned;
      saveInspectorTabMemory(pruned);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeIdsKey, memoryWorkflowId]);

  useEffect(() => {
    if (!selectedNode) return;
    const isReq =
      selectedNode.type === 'http_request' ||
      selectedNode.type === 'grpc_unary' ||
      selectedNode.type === 'grpc_stream' ||
      selectedNode.type === 'fix_session';
    const hasScripts =
      selectedNode.type === 'http_request' ||
      selectedNode.type === 'grpc_unary' ||
      selectedNode.type === 'grpc_stream';
    const hasAssert =
      isReq ||
      selectedNode.type === 'assert' ||
      selectedNode.type === 'condition' ||
      selectedNode.type === 'transform';

    if (tab === 'inputs' && !isReq) setTab('config');
    if (tab === 'scripts' && !hasScripts) setTab('config');
    if (tab === 'assert' && !hasAssert) setTab('config');
  }, [selectedNode?.id, selectedNode?.type, tab]);

  // Resolve sample response (last workflow run -> endpoint tab response -> saved response)
  // for Vars & Assert key autofill and live value previews.
  const selectedEndpointId = selectedNode?.data?.endpoint_id?.trim() || undefined;
  const upstreamNode = useMemo(() => {
    if (!selectedNode) return undefined;
    if (
      selectedNode.type !== 'transform' &&
      selectedNode.type !== 'assert' &&
      selectedNode.type !== 'condition'
    ) {
      return undefined;
    }
    const incoming = definition.edges.find((e) => e.target === selectedNode.id);
    if (!incoming) return undefined;
    return definition.nodes.find((n) => n.id === incoming.source);
  }, [selectedNode, definition.edges, definition.nodes]);

  const sampleEndpointId =
    selectedEndpointId || upstreamNode?.data?.endpoint_id?.trim() || undefined;

  const tabResponse = useAppStore((s) =>
    sampleEndpointId ? s.endpointResponses[sampleEndpointId] : undefined
  );

  const { data: savedResponse = null } = useQuery<SavedResponse | null>({
    queryKey: ['saved_response', sampleEndpointId],
    queryFn: async () => {
      if (!sampleEndpointId) return null;
      try {
        return await apiRequest<SavedResponse | null>(`/endpoints/${sampleEndpointId}/saved-response`);
      } catch {
        return null;
      }
    },
    enabled: Boolean(sampleEndpointId) && tab === 'assert',
    staleTime: 30_000,
  });

  // Collection + folders of the bound endpoint, for the inherited global-script list (Scripts tab).
  // Same query keys as the request editors, so the cache is shared.
  const scriptsCollectionId =
    workspaceEndpoints.find((ep) => ep.id === selectedNode?.data?.endpoint_id)?.collection_id || '';
  const scriptsTabOpen = tab === 'scripts' && Boolean(scriptsCollectionId);
  const { data: scriptsCollection, isPending: scriptsCollectionPending, isError: scriptsCollectionError } = useQuery<Collection>({
    queryKey: ['collection', scriptsCollectionId],
    queryFn: () => apiRequest<Collection>(`/collections/${scriptsCollectionId}`),
    enabled: scriptsTabOpen,
  });
  const { data: scriptsFolders = [], isPending: scriptsFoldersPending, isError: scriptsFoldersError } = useQuery<CollectionFolder[]>({
    queryKey: ['folders', scriptsCollectionId],
    queryFn: () => apiRequest<CollectionFolder[]>(`/collections/${scriptsCollectionId}/folders`),
    enabled: scriptsTabOpen,
  });

  const sampleResponse = useMemo(() => {
    if (!selectedNode) return null;
    const effectiveType = selectedEndpointId
      ? selectedNode.type
      : upstreamNode?.type ?? selectedNode.type;
    return resolveNodeSampleResponse({
      nodeId: selectedNode.id,
      nodeType: effectiveType,
      liveOutput: liveState?.output,
      upstreamLiveOutput,
      tabHttpResponse: tabResponse?.http,
      tabGrpcResponse: tabResponse?.grpc,
      savedResponse,
    });
  }, [
    selectedNode,
    selectedEndpointId,
    upstreamNode?.type,
    liveState?.output,
    upstreamLiveOutput,
    tabResponse?.http,
    tabResponse?.grpc,
    savedResponse,
  ]);

  const responsePathSuggestions = useMemo(
    () => extractResponsePathSuggestions(sampleResponse?.output),
    [sampleResponse?.output]
  );

  // Workflow-level settings when no node is selected
  if (!selectedNode) {
    const animateEdges = definition.settings?.animate_edges !== false;
    const stopOnFailure = definition.settings?.stop_on_failure !== false;

    return (
      <aside className="workflow-drawer-enter w-[380px] border-l border-zinc-800/80 bg-zinc-950 flex flex-col h-full flex-shrink-0 overflow-hidden">
        <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between flex-shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-semibold text-zinc-100">Workflow Settings</span>
            <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
              {definition.nodes.length}n · {definition.edges.length}e
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 transition-colors"
            title="Close panel"
          >
            <X size={13} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-4 text-xs">
          <div className="space-y-1">
            <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Description
            </label>
            <textarea
              value={workflowDescription}
              onChange={(e) => onUpdateDescription(e.target.value)}
              rows={2}
              placeholder="Describe what this workflow automates or tests..."
              className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-zinc-700 resize-none"
            />
          </div>

          <div className="space-y-2 border-t border-zinc-800/70 pt-3">
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-zinc-300">Stop test run on first failure</span>
              <input
                type="checkbox"
                checked={stopOnFailure}
                onChange={(e) =>
                  onUpdateDefinition((prev) => ({
                    ...prev,
                    settings: { ...prev.settings, stop_on_failure: e.target.checked },
                  }))
                }
                className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-zinc-300">Live animated edge pulses</span>
              <input
                type="checkbox"
                checked={animateEdges}
                onChange={(e) =>
                  onUpdateDefinition((prev) => ({
                    ...prev,
                    settings: { ...prev.settings, animate_edges: e.target.checked },
                  }))
                }
                className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
              />
            </label>
          </div>

          <WorkflowVariablesPanel
            definition={definition}
            groups={variableCatalog}
            onUpdateDefinition={onUpdateDefinition}
          />

          <div className="border-t border-zinc-800/70 pt-3 flex items-center justify-between">
            <span className="text-[11px] text-zinc-400">
              Stored DB Files:{' '}
              <strong className="text-zinc-200 font-mono">{workflowFiles.length}</strong>
            </span>
            <button
              type="button"
              onClick={onOpenFilesDrawer}
              className="px-2 py-1 rounded-[4px] text-[11px] bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 transition-colors"
            >
              Manage Files
            </button>
          </div>
        </div>
      </aside>
    );
  }

  const node = selectedNode;
  const data = node.data;
  const isEndpointNode =
    node.type === 'http_request' ||
    node.type === 'grpc_unary' ||
    node.type === 'grpc_stream' ||
    node.type === 'fix_session';
  const isGrpcNode = node.type === 'grpc_unary' || node.type === 'grpc_stream';
  const isListenerNode = node.type === 'grpc_stream' || node.type === 'fix_session';
  const hasScriptsTab = node.type === 'http_request' || isGrpcNode;
  const boundEndpoint = workspaceEndpoints.find((ep) => ep.id === data.endpoint_id);
  const matchingEndpoints = workspaceEndpoints.filter((ep) => {
    if (node.type === 'http_request') return ep.protocol === 'http';
    if (node.type === 'fix_session') return ep.protocol === 'fix';
    if (node.type === 'grpc_unary') {
      return ep.protocol === 'grpc' && (ep.config?.stream_type || 'unary') === 'unary';
    }
    if (node.type === 'grpc_stream') {
      return ep.protocol === 'grpc' && (ep.config?.stream_type || 'unary') !== 'unary';
    }
    return false;
  });

  const fixNodes = definition.nodes.filter((n) => n.type === 'fix_session');

  const updateRules = (field: 'rules' | 'match_rules', next: WorkflowAssertionRule[]) => {
    onUpdateNodeData(node.id, { [field]: next });
  };
  const updateExtractors = (next: WorkflowExtractorRule[]) => {
    onUpdateNodeData(node.id, { extractors: next });
  };
  const updateMultipartBindings = (next: WorkflowMultipartFileBinding[]) => {
    onUpdateNodeData(node.id, { multipart_bindings: next });
  };

  const renderKeyValueOverrides = (params: {
    title: string;
    rows: [string, string, boolean?][];
    mode: WorkflowKeyValueOverrideMode;
    onRowsChange: (next: [string, string, boolean?][]) => void;
    onModeChange: (next: WorkflowKeyValueOverrideMode) => void;
    onCopyFromEndpoint?: () => void;
    inheritedCount?: number;
    keyPlaceholder: string;
    valPlaceholder: string;
  }) => {
    const {
      title,
      rows,
      mode,
      onRowsChange,
      onModeChange,
      onCopyFromEndpoint,
      inheritedCount = 0,
      keyPlaceholder,
      valPlaceholder,
    } = params;

    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            {title}
          </span>
          <div className="flex items-center gap-1">
            <div className="flex items-center rounded-[4px] border border-zinc-800 bg-zinc-900 p-0.5 text-[10px]">
              {(['merge', 'replace'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => onModeChange(m)}
                  className={`px-1.5 py-0.5 rounded-[3px] capitalize transition-colors ${
                    mode === m
                      ? 'bg-zinc-800 text-zinc-100 font-medium'
                      : 'text-zinc-500 hover:text-zinc-300'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => onRowsChange([...rows, ['', '', true]])}
              className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
            >
              <Plus size={10} />
              Add
            </button>
          </div>
        </div>

        {onCopyFromEndpoint && inheritedCount > 0 && (
          <div className="flex items-center justify-between text-[10px] text-zinc-500 bg-zinc-900/50 border border-zinc-800/80 rounded-[4px] px-2 py-1">
            <span>{inheritedCount} inherited from endpoint</span>
            <button
              type="button"
              onClick={onCopyFromEndpoint}
              className="text-primary hover:underline"
            >
              Copy to override
            </button>
          </div>
        )}

        {rows.length === 0 ? (
          <p className="text-[11px] text-zinc-500">
            {mode === 'replace'
              ? 'Replace mode with 0 rows removes all inherited entries.'
              : 'Add entries to override or disable inherited values (uncheck a matching key to suppress it).'}
          </p>
        ) : (
          <div className="space-y-1.5">
            {rows.map(([k, v, enabled], idx) => (
              <div key={idx} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={enabled !== false}
                  onChange={(e) =>
                    onRowsChange(
                      rows.map((r, i) => (i === idx ? [r[0], r[1], e.target.checked] : r))
                    )
                  }
                  title={enabled !== false ? 'Enabled (overrides key)' : 'Disabled (suppresses inherited key)'}
                  className="rounded border-zinc-700 bg-zinc-900 accent-amber-500 flex-shrink-0"
                />
                <input
                  value={k}
                  onChange={(e) =>
                    onRowsChange(
                      rows.map((r, i) => (i === idx ? [e.target.value, r[1], r[2]] : r))
                    )
                  }
                  placeholder={keyPlaceholder}
                  className="w-28 bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                />
                <div className="flex-1 min-w-0 bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                  <VariableInput
                    value={v}
                    onChange={(val) =>
                      onRowsChange(rows.map((r, i) => (i === idx ? [r[0], val, r[2]] : r)))
                    }
                    variables={activeVariables}
                    placeholder={valPlaceholder}
                    className="w-full h-full text-[11px] font-mono"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => onRowsChange(rows.filter((_, i) => i !== idx))}
                  className="p-1 text-zinc-500 hover:text-red-400 flex-shrink-0"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderAuthOverride = () => {
    const auth: HttpAuth = data.override_auth || { auth_type: 'inherit' };
    const setAuth = (patch: Partial<HttpAuth>) => {
      onUpdateNodeData(node.id, {
        override_auth: { ...auth, ...patch },
      });
    };

    return (
      <div className="space-y-2.5">
        <div className="space-y-1">
          <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Auth Override
          </label>
          <select
            value={auth.auth_type || 'inherit'}
            onChange={(e) => setAuth({ auth_type: e.target.value as HttpAuth['auth_type'] })}
            className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs text-zinc-200"
          >
            <option value="inherit">Inherit from endpoint / collection</option>
            <option value="none">No Auth (disable inherited auth)</option>
            <option value="bearer">Bearer Token</option>
            <option value="basic">Basic Auth</option>
            <option value="custom">Custom Header</option>
          </select>
        </div>

        {auth.auth_type === 'bearer' && (
          <div className="space-y-1">
            <label className="text-[10px] text-zinc-400">Token (supports {'{{var}}'})</label>
            <div className="bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
              <VariableInput
                value={auth.token || ''}
                onChange={(val) => setAuth({ token: val })}
                variables={activeVariables}
                placeholder="{{AUTH_TOKEN}}"
                className="w-full h-full text-xs font-mono"
              />
            </div>
          </div>
        )}

        {auth.auth_type === 'basic' && (
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="text-[10px] text-zinc-400">Username</label>
              <div className="bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                <VariableInput
                  value={auth.username || ''}
                  onChange={(val) => setAuth({ username: val })}
                  variables={activeVariables}
                  placeholder="username"
                  className="w-full h-full text-xs font-mono"
                />
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-[10px] text-zinc-400">Password</label>
              <div className="bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                <VariableInput
                  value={auth.password || ''}
                  onChange={(val) => setAuth({ password: val })}
                  variables={activeVariables}
                  placeholder="password"
                  className="w-full h-full text-xs font-mono"
                />
              </div>
            </div>
          </div>
        )}

        {auth.auth_type === 'custom' && (
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="text-[10px] text-zinc-400">Header Name</label>
              <input
                value={auth.header_name || ''}
                onChange={(e) => setAuth({ header_name: e.target.value })}
                placeholder="X-API-Key"
                className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-xs font-mono text-zinc-200"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[10px] text-zinc-400">Header Value</label>
              <div className="bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                <VariableInput
                  value={auth.header_value || ''}
                  onChange={(val) => setAuth({ header_value: val })}
                  variables={activeVariables}
                  placeholder="{{API_KEY}}"
                  className="w-full h-full text-xs font-mono"
                />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  const targetPlaceholder =
    node.type === 'fix_session'
      ? 'tag.55 / tag.270 / msg_type'
      : isGrpcNode
      ? 'status_code / body.field'
      : 'status_code / body.json.id';

  const renderRulesEditor = (
    field: 'rules' | 'match_rules',
    heading: string,
    emptyText: string
  ) => {
    const list = (data[field] || []) as WorkflowAssertionRule[];
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            {heading}
          </span>
          <button
            type="button"
            onClick={() =>
              updateRules(field, [
                ...list,
                {
                  id: createWorkflowId('rule'),
                  name: '',
                  enabled: true,
                  target: node.type === 'fix_session' ? 'tag.55' : 'status_code',
                  operator: 'equals',
                  expected: node.type === 'fix_session' ? 'XAUUSD' : '200',
                },
              ])
            }
            className="flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
          >
            <Plus size={10} />
            Add Rule
          </button>
        </div>

        {list.length === 0 ? (
          <p className="text-[11px] text-zinc-500">{emptyText}</p>
        ) : (
          <div className="space-y-2">
            {list.map((rule, idx) => (
              <div
                key={rule.id}
                className="p-2 rounded-[4px] border border-zinc-800/80 bg-zinc-900/50 space-y-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={rule.enabled !== false}
                    onChange={(e) =>
                      updateRules(
                        field,
                        list.map((r, i) => (i === idx ? { ...r, enabled: e.target.checked } : r))
                      )
                    }
                    className="rounded border-zinc-700 bg-zinc-950 accent-amber-500"
                  />
                  <input
                    value={rule.name || ''}
                    onChange={(e) =>
                      updateRules(
                        field,
                        list.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r))
                      )
                    }
                    placeholder="Rule label (optional)"
                    className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-[4px] px-2 py-0.5 text-[11px] text-zinc-200 focus:outline-none focus:border-zinc-700"
                  />
                  <button
                    type="button"
                    onClick={() => updateRules(field, list.filter((_, i) => i !== idx))}
                    className="p-0.5 text-zinc-500 hover:text-red-400"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>

                <ResponsePathCombobox
                  value={rule.target}
                  onChange={(nextTarget) =>
                    updateRules(
                      field,
                      list.map((r, i) => (i === idx ? { ...r, target: nextTarget } : r))
                    )
                  }
                  suggestions={responsePathSuggestions}
                  sampleOutput={sampleResponse?.output ?? null}
                  placeholder={targetPlaceholder}
                  ariaLabel="Assertion target path"
                />

                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={rule.operator}
                    onChange={(e) =>
                      updateRules(
                        field,
                        list.map((r, i) =>
                          i === idx
                            ? { ...r, operator: e.target.value as WorkflowAssertionOperator }
                            : r
                        )
                      )
                    }
                    className="bg-zinc-950 border border-zinc-800 rounded-[4px] px-1.5 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none"
                  >
                    {ASSERTION_OPERATORS.map((op) => (
                      <option key={op.value} value={op.value}>
                        {op.label}
                      </option>
                    ))}
                  </select>
                  <div className="bg-zinc-950 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                    <VariableInput
                      value={rule.expected ?? ''}
                      onChange={(val) =>
                        updateRules(
                          field,
                          list.map((r, i) => (i === idx ? { ...r, expected: val } : r))
                        )
                      }
                      variables={activeVariables}
                      placeholder="expected / {{var}}"
                      className="w-full h-full text-[11px] font-mono"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const inheritedPreScript = String(boundEndpoint?.config?.pre_request_script || '');
  const inheritedPostScript = String(
    boundEndpoint?.config?.post_response_script ||
      boundEndpoint?.config?.post_request_script ||
      ''
  );
  const inheritedBeforeResponseScript = String(boundEndpoint?.config?.before_response_script || '');
  const preScriptMode: WorkflowScriptOverrideMode = data.pre_script_mode || 'inherit';
  const beforeResponseScriptMode: WorkflowScriptOverrideMode =
    data.before_response_script_mode || 'inherit';
  const postScriptMode: WorkflowScriptOverrideMode = data.post_script_mode || 'inherit';
  const tabCounts = getInspectorTabCounts(node.type, data);
  const varsAssertCounts = countVarsAndAsserts(node.type, data);
  const inputSubTabCounts = countInputSubTabOverrides(node.type, data);

  const handleResetAllInputs = () => {
    onUpdateNodeData(node.id, {
      override_method: undefined,
      override_url: undefined,
      override_path_variables: undefined,
      override_query_params: undefined,
      override_query_params_mode: undefined,
      override_headers: undefined,
      override_headers_mode: undefined,
      override_body_type: 'inherit',
      override_body: undefined,
      override_body_enabled: undefined,
      override_auth: { auth_type: 'inherit' },
      override_timeout_ms: undefined,
      multipart_bindings: undefined,
      binary_file_id: undefined,
      override_server_address: undefined,
      override_use_tls: undefined,
      override_metadata: undefined,
      override_metadata_mode: undefined,
      override_payload: undefined,
      override_fix_host: undefined,
      override_fix_port: undefined,
      override_sender_comp_id: undefined,
      override_target_comp_id: undefined,
    });
  };

  return (
    <aside className="workflow-drawer-enter w-[392px] border-l border-zinc-800/80 bg-zinc-950 flex flex-col h-full flex-shrink-0 overflow-hidden">
      {/* Node Drawer Header */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <span className="text-xs font-semibold text-zinc-100 truncate">{data.label}</span>
        <div className="flex items-center gap-0.5 flex-shrink-0">
          <button
            type="button"
            onClick={() => onDuplicateNode(node.id)}
            className="p-1 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 transition-colors"
            title="Duplicate node"
          >
            <Copy size={12} />
          </button>
          <button
            type="button"
            onClick={() => onDeleteNode(node.id)}
            className="p-1 rounded text-zinc-500 hover:text-red-400 hover:bg-zinc-900 transition-colors"
            title="Delete node"
          >
            <Trash2 size={12} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 transition-colors"
            title="Close inspector"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Primary Inspector Tabs */}
      <div className="flex items-center border-b border-zinc-800/80 bg-zinc-950 px-1.5 flex-shrink-0 overflow-x-auto scrollbar-none">
        {(
          [
            { id: 'config', label: 'Config', show: true, hint: undefined },
            { id: 'inputs', label: 'Inputs', show: isEndpointNode, hint: 'overridden inputs' },
            { id: 'scripts', label: 'Scripts', show: hasScriptsTab, hint: 'script overrides' },
            {
              id: 'assert',
              label: 'Vars & Assert',
              show: isEndpointNode || node.type === 'assert' || node.type === 'condition' || node.type === 'transform',
              hint: describeVarsAssertCount(varsAssertCounts),
            },
            { id: 'output', label: 'Output', show: node.type !== 'note', hint: undefined },
          ] as const
        )
          .filter((t) => t.show)
          .map((t) => {
            const count = tabCounts[t.id] ?? 0;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => selectTab(t.id)}
                className={`px-2.5 py-1.5 text-[11px] font-medium border-b-2 transition-colors whitespace-nowrap flex items-center gap-1 ${
                  tab === t.id
                    ? 'border-b-primary text-zinc-100'
                    : 'border-b-transparent text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <span>{t.label}</span>
                <CountBadge
                  count={count}
                  active={tab === t.id}
                  title={t.id === 'assert' ? t.hint : `${count} ${t.hint ?? ''}`.trim()}
                />
              </button>
            );
          })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3.5 text-xs min-h-0">
        {tab === 'config' && (
          <>
            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Node Label
              </label>
              <input
                value={data.label}
                onChange={(e) => onUpdateNodeData(node.id, { label: e.target.value })}
                className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:border-zinc-700"
              />
            </div>

            {isEndpointNode && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Workspace Endpoint
                  </label>
                  {boundEndpoint && (
                    <button
                      type="button"
                      onClick={() => onOpenEndpointInTab(boundEndpoint)}
                      className="flex items-center gap-1 text-[10px] text-primary hover:underline"
                    >
                      <span>Open Tab</span>
                      <ExternalLink size={10} />
                    </button>
                  )}
                </div>
                <select
                  value={data.endpoint_id || ''}
                  onChange={(e) => {
                    const ep = matchingEndpoints.find((item) => item.id === e.target.value);
                    if (!ep) {
                      onUpdateNodeData(node.id, { endpoint_id: undefined });
                      return;
                    }
                    onUpdateNodeData(node.id, {
                      endpoint_id: ep.id,
                      endpoint_name: ep.name,
                      endpoint_collection_name: ep.collection_name,
                      endpoint_protocol: ep.protocol,
                      endpoint_method:
                        ep.protocol === 'http'
                          ? (ep.config?.method || 'GET').toUpperCase()
                          : ep.protocol === 'fix'
                          ? 'FIX'
                          : node.type === 'grpc_stream'
                          ? 'STREAM'
                          : 'gRPC',
                      endpoint_target: formatEndpointSummaryTarget(ep),
                    });
                  }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                >
                  <option value="">
                    {node.type === 'http_request'
                      ? 'Standalone HTTP (use Inputs tab URL/Body)'
                      : 'Select endpoint in this workspace...'}
                  </option>
                  {matchingEndpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      [{ep.collection_name}] {ep.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {node.type === 'evaluate' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Evaluate Script
                  </span>
                  <select
                    value={data.evaluate_language || 'ts'}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, {
                        evaluate_language: e.target.value as 'js' | 'ts',
                      })
                    }
                    className="bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-0.5 text-[11px] font-mono text-zinc-200"
                  >
                    <option value="ts">TypeScript (TS)</option>
                    <option value="js">JavaScript (JS)</option>
                  </select>
                </div>
                <div className="h-56 border border-zinc-800 rounded-[4px] overflow-hidden">
                  <JavaScriptEditor
                    value={data.evaluate_script ?? data.script ?? ''}
                    onChange={(val) => onUpdateNodeData(node.id, { evaluate_script: val })}
                    placeholder={'pm.test("Status code is 200", () => {\n  pm.expect(request.http.status).to.equal(200);\n});'}
                  />
                </div>
              </div>
            )}

            {node.type === 'display' && (
              <div className="space-y-3 border-t border-zinc-800/70 pt-3">
                <div className="space-y-1">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Display Format
                  </label>
                  <select
                    value={normalizeWorkflowDisplayFormat(data.display_format)}
                    onChange={(e) =>
                      onUpdateNodeData(
                        node.id,
                        buildDisplayFormatPatch(e.target.value as WorkflowDisplayFormat, data)
                      )
                    }
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs text-zinc-200"
                  >
                    {WORKFLOW_DISPLAY_FORMAT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
                {normalizeWorkflowDisplayFormat(data.display_format) === 'custom' && (
                  <div className="space-y-1.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Display Script
                    </span>
                    <div className="h-56 border border-zinc-800 rounded-[4px] overflow-hidden">
                      <JavaScriptEditor
                        value={data.display_script ?? ''}
                        onChange={(val) => onUpdateNodeData(node.id, { display_script: val })}
                        completionContext="workflow-display"
                        placeholder={DEFAULT_DISPLAY_SCRIPT}
                      />
                    </div>
                    <p className="text-[10px] leading-snug text-zinc-500">
                      <span className="font-mono text-zinc-400">pm.workflow.display.show(label, value)</span>{' '}
                      adds a row. Read the upstream output with{' '}
                      <span className="font-mono text-zinc-400">pm.workflow.input.json()</span>,{' '}
                      <span className="font-mono text-zinc-400">.get(path)</span> or{' '}
                      <span className="font-mono text-zinc-400">.text()</span>.
                    </p>
                  </div>
                )}
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-zinc-300">Wrap long lines</span>
                  <input
                    type="checkbox"
                    checked={data.display_wrap !== false}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, { display_wrap: e.target.checked })
                    }
                    className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                  />
                </label>
              </div>
            )}

            {node.type === 'note' && (
              <div className="space-y-1 border-t border-zinc-800/70 pt-3">
                <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Note Content
                </label>
                <textarea
                  rows={6}
                  value={data.note_text || ''}
                  onChange={(e) => onUpdateNodeData(node.id, { note_text: e.target.value })}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] p-2 text-xs text-zinc-200 focus:outline-none focus:border-zinc-700"
                />
              </div>
            )}

            {/* Stream & FIX Listener Options */}
            {isListenerNode && (
              <div className="space-y-3 border-t border-zinc-800/70 pt-3">
                {node.type === 'fix_session' && (
                  <>
                    <div className="space-y-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                        On-Logon FIX Message(s) (one per line)
                      </label>
                      <textarea
                        rows={2}
                        value={(data.on_logon_messages || []).join('\n')}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            on_logon_messages: e.target.value
                              .split('\n')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          })
                        }
                        placeholder="35=V|262=MD-1|263=1|55=XAUUSD"
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                      />
                    </div>
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <span className="text-zinc-300 text-[11px]">Include FIX Admin messages (35=0/A/5)</span>
                      <input
                        type="checkbox"
                        checked={Boolean(data.include_admin_messages)}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, { include_admin_messages: e.target.checked })
                        }
                        className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                      />
                    </label>
                  </>
                )}

                {renderRulesEditor(
                  'match_rules',
                  'Incoming Trigger Filter',
                  'No filter rules — every incoming message triggers downstream nodes.'
                )}

                <div className="space-y-2 border-t border-zinc-800/70 pt-3">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Rate &amp; Test Mode Guards
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Throttle (ms)</label>
                      <input
                        type="number"
                        min={0}
                        value={data.rate_guard?.throttle_ms ?? 0}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            rate_guard: {
                              ...data.rate_guard,
                              throttle_ms: Math.max(0, Number(e.target.value) || 0),
                            },
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Max Concurrency</label>
                      <input
                        type="number"
                        min={1}
                        value={data.rate_guard?.max_concurrency ?? 2}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            rate_guard: {
                              ...data.rate_guard,
                              max_concurrency: Math.max(1, Number(e.target.value) || 1),
                            },
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Test Expect Msgs</label>
                      <input
                        type="number"
                        min={1}
                        value={data.test_expect_count ?? 1}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            test_expect_count: Math.max(1, Number(e.target.value) || 1),
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Test Timeout (ms)</label>
                      <input
                        type="number"
                        min={500}
                        step={500}
                        value={data.test_timeout_ms ?? 15000}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            test_timeout_ms: Math.max(500, Number(e.target.value) || 15000),
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* FIX Send Config */}
            {node.type === 'fix_send' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
                    Target FIX Session Node
                  </label>
                  <select
                    value={data.target_fix_node_id || ''}
                    onChange={(e) => onUpdateNodeData(node.id, { target_fix_node_id: e.target.value })}
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                  >
                    <option value="">First active FIX session</option>
                    {fixNodes.map((fn) => (
                      <option key={fn.id} value={fn.id}>
                        {fn.data.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
                    FIX Message Template
                  </label>
                  <textarea
                    rows={3}
                    value={data.fix_message_template || ''}
                    onChange={(e) => onUpdateNodeData(node.id, { fix_message_template: e.target.value })}
                    placeholder="35=D|11={{order_id}}|55={{trigger.tag.55}}|54=1|38=1|40=2"
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-[11px] font-mono text-zinc-200"
                  />
                </div>
              </div>
            )}

            {/* Loop / For Config */}
            {node.type === 'loop' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div>
                  <label
                    htmlFor={`loop-count-${node.id}`}
                    className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1"
                  >
                    Iterations (N times)
                  </label>
                  <input
                    id={`loop-count-${node.id}`}
                    type="number"
                    min={0}
                    max={LOOP_MAX_ITERATIONS}
                    step={1}
                    value={data.loop_count ?? LOOP_DEFAULT_COUNT}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, { loop_count: normalizeLoopCount(e.target.value) })
                    }
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                  />
                  <p className="mt-1 text-[10px] text-zinc-500 leading-relaxed">
                    Inner nodes run once per iteration. Use {'{{loop.index}}'} (0-based),{' '}
                    {'{{loop.iteration}}'} (1-based) and {'{{loop.count}}'}. Done outputs an array of
                    per-iteration results. Max {LOOP_MAX_ITERATIONS}.
                  </p>
                </div>
                <label className="flex items-center justify-between gap-2 text-[11px] text-zinc-300 cursor-pointer">
                  <span>Continue after a failed iteration</span>
                  <input
                    type="checkbox"
                    checked={data.loop_continue_on_error === true}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, { loop_continue_on_error: e.target.checked })
                    }
                    className="rounded border-zinc-700 bg-zinc-950 accent-amber-500"
                  />
                </label>
              </div>
            )}

            {/* Transform Config */}
            {node.type === 'transform' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
                    Mode
                  </label>
                  <select
                    value={data.transform_mode || 'map'}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, {
                        transform_mode: e.target.value as 'map' | 'script' | 'delay',
                      })
                    }
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs text-zinc-200"
                  >
                    <option value="map">Extract / Map Variables</option>
                    <option value="script">JavaScript Transform (pm.variables)</option>
                    <option value="delay">Delay / Wait (ms)</option>
                  </select>
                </div>
                {data.transform_mode === 'delay' && (
                  <div>
                    <label className="block text-[10px] text-zinc-400 mb-1">Delay (milliseconds)</label>
                    <input
                      type="number"
                      min={0}
                      step={100}
                      value={data.delay_ms ?? 500}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, { delay_ms: Math.max(0, Number(e.target.value) || 0) })
                      }
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                    />
                  </div>
                )}
                {data.transform_mode === 'script' && (
                  <div className="h-44 border border-zinc-800 rounded-[4px] overflow-hidden">
                    <JavaScriptEditor
                      value={data.script || ''}
                      onChange={(val) => onUpdateNodeData(node.id, { script: val })}
                      placeholder={"// const body = pm.response.json();\n// pm.variables.set('price_idr', Number(body.bid) * 16000);"}
                    />
                  </div>
                )}
              </div>
            )}

            {/* File Asset Config */}
            {node.type === 'file_asset' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Stored PostgreSQL File
                  </label>
                  <button
                    type="button"
                    onClick={onOpenFilesDrawer}
                    className="text-[10px] text-primary hover:underline"
                  >
                    Upload New (&le; 512 KB)
                  </button>
                </div>
                <select
                  value={data.workflow_file_id || ''}
                  onChange={(e) => {
                    const selectedFile = workflowFiles.find((f) => f.id === e.target.value);
                    onUpdateNodeData(node.id, {
                      workflow_file_id: selectedFile?.id,
                      file_name: selectedFile?.name,
                      file_content_type: selectedFile?.content_type,
                      file_size_bytes: selectedFile?.size_bytes,
                      label: selectedFile ? selectedFile.name : 'File Asset',
                    });
                  }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                >
                  <option value="">Choose uploaded workflow file...</option>
                  {workflowFiles.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({formatFileSize(f.size_bytes)})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </>
        )}

        {/* === INPUT OVERRIDES TAB === */}
        {tab === 'inputs' && node.type === 'http_request' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-0.5 bg-zinc-900 border border-zinc-800 rounded-[4px] p-0.5 text-[10px]">
                {(
                  [
                    { id: 'general', label: 'URL' },
                    { id: 'params', label: 'Params' },
                    { id: 'headers', label: 'Headers' },
                    { id: 'body', label: 'Body' },
                    { id: 'auth', label: 'Auth' },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => selectInputSubTab(st.id)}
                    className={`px-2 py-0.5 rounded-[3px] transition-colors flex items-center gap-1 ${
                      inputSubTab === st.id
                        ? 'bg-zinc-800 text-zinc-100 font-medium'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <span>{st.label}</span>
                    <CountBadge
                      count={inputSubTabCounts[st.id]}
                      active={inputSubTab === st.id}
                      title={`${inputSubTabCounts[st.id]} overridden`}
                    />
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={handleResetAllInputs}
                className="p-1 text-zinc-500 hover:text-zinc-200 rounded hover:bg-zinc-900 transition-colors"
                title="Reset all input overrides to inherit"
              >
                <RotateCcw size={12} />
              </button>
            </div>

            {inputSubTab === 'general' && (
              <div className="space-y-3">
                <div className="grid grid-cols-[110px_1fr] gap-2">
                  <div className="space-y-1">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Method
                    </label>
                    <select
                      value={data.override_method || ''}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, {
                          override_method: e.target.value || undefined,
                          endpoint_method:
                            e.target.value || boundEndpoint?.config?.method || 'GET',
                        })
                      }
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                    >
                      <option value="">Inherit</option>
                      {HTTP_METHODS.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Timeout (ms)
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={500}
                      value={data.override_timeout_ms ?? ''}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, {
                          override_timeout_ms: e.target.value
                            ? Math.max(0, Number(e.target.value))
                            : undefined,
                        })
                      }
                      placeholder="Inherit (30000)"
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200 placeholder-zinc-600"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Override URL (supports {'{{...}}'})
                  </label>
                  <div className="bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                    <VariableInput
                      value={data.override_url || ''}
                      onChange={(val) => onUpdateNodeData(node.id, { override_url: val })}
                      variables={activeVariables}
                      placeholder={
                        boundEndpoint?.config?.url || 'https://api.example.com/v1/resource'
                      }
                      className="w-full h-full text-xs font-mono"
                    />
                  </div>
                </div>
              </div>
            )}

            {inputSubTab === 'params' && (
              <div className="space-y-4">
                {renderKeyValueOverrides({
                  title: 'Query Parameters Override',
                  rows: data.override_query_params || [],
                  mode: data.override_query_params_mode || 'merge',
                  onRowsChange: (next) =>
                    onUpdateNodeData(node.id, { override_query_params: next }),
                  onModeChange: (next) =>
                    onUpdateNodeData(node.id, { override_query_params_mode: next }),
                  inheritedCount: extractEndpointQueryList(boundEndpoint?.config).length,
                  onCopyFromEndpoint: () =>
                    onUpdateNodeData(node.id, {
                      override_query_params: extractEndpointQueryList(boundEndpoint?.config),
                    }),
                  keyPlaceholder: 'param',
                  valPlaceholder: 'value / {{var}}',
                })}

                <div className="border-t border-zinc-800/70 pt-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Path Variables Override (:id / {'{id}'})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateNodeData(node.id, {
                          override_path_variables: [
                            ...(data.override_path_variables || []),
                            ['', '', true],
                          ],
                        })
                      }
                      className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
                    >
                      <Plus size={10} />
                      Add
                    </button>
                  </div>
                  {(data.override_path_variables || []).map(([k, v, enabled], idx) => (
                    <div key={idx} className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={enabled !== false}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            override_path_variables: (data.override_path_variables || []).map(
                              (r, i) => (i === idx ? [r[0], r[1], e.target.checked] : r)
                            ),
                          })
                        }
                        className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                      />
                      <input
                        value={k}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            override_path_variables: (data.override_path_variables || []).map(
                              (r, i) => (i === idx ? [e.target.value, r[1], r[2]] : r)
                            ),
                          })
                        }
                        placeholder="id"
                        className="w-24 bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                      <div className="flex-1 min-w-0 bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                        <VariableInput
                          value={v}
                          onChange={(val) =>
                            onUpdateNodeData(node.id, {
                              override_path_variables: (data.override_path_variables || []).map(
                                (r, i) => (i === idx ? [r[0], val, r[2]] : r)
                              ),
                            })
                          }
                          variables={activeVariables}
                          placeholder="{{user_id}}"
                          className="w-full h-full text-[11px] font-mono"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateNodeData(node.id, {
                            override_path_variables: (data.override_path_variables || []).filter(
                              (_, i) => i !== idx
                            ),
                          })
                        }
                        className="p-1 text-zinc-500 hover:text-red-400"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {inputSubTab === 'headers' &&
              renderKeyValueOverrides({
                title: 'HTTP Headers Override',
                rows: data.override_headers || [],
                mode: data.override_headers_mode || 'merge',
                onRowsChange: (next) => onUpdateNodeData(node.id, { override_headers: next }),
                onModeChange: (next) =>
                  onUpdateNodeData(node.id, { override_headers_mode: next }),
                inheritedCount: extractEndpointHeadersList(boundEndpoint?.config).length,
                onCopyFromEndpoint: () =>
                  onUpdateNodeData(node.id, {
                    override_headers: extractEndpointHeadersList(boundEndpoint?.config),
                  }),
                keyPlaceholder: 'Header-Name',
                valPlaceholder: 'value / {{token}}',
              })}

            {inputSubTab === 'body' && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Body Type Override
                    </label>
                    {boundEndpoint?.config?.body && (
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateNodeData(node.id, {
                            override_body_type:
                              (boundEndpoint.config?.body_type as WorkflowNodeData['override_body_type']) ||
                              'json',
                            override_body: String(boundEndpoint.config?.body || ''),
                            override_body_enabled: true,
                          })
                        }
                        className="text-[10px] text-primary hover:underline"
                      >
                        Copy endpoint body
                      </button>
                    )}
                  </div>
                  <select
                    value={data.override_body_type || 'inherit'}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, {
                        override_body_type: e.target.value as WorkflowNodeData['override_body_type'],
                      })
                    }
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                  >
                    <option value="inherit">Inherit from endpoint</option>
                    <option value="none">None</option>
                    <option value="json">JSON</option>
                    <option value="multipart">Multipart Form (DB files)</option>
                    <option value="binary">Binary File (DB files)</option>
                    <option value="form">Form URL-Encoded</option>
                    <option value="text">Raw Text</option>
                  </select>
                </div>

                {/* Multipart File & Text Bindings */}
                {(data.override_body_type === 'multipart' ||
                  ((!data.override_body_type || data.override_body_type === 'inherit') &&
                    boundEndpoint?.config?.body_type === 'multipart')) && (
                  <div className="space-y-2 border-t border-zinc-800/70 pt-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                        Multipart Bindings
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={onOpenFilesDrawer}
                          className="text-[10px] text-primary hover:underline"
                        >
                          Files ({workflowFiles.length})
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            updateMultipartBindings([
                              ...(data.multipart_bindings || []),
                              {
                                field_name: 'file',
                                workflow_file_id: workflowFiles[0]?.id,
                                enabled: true,
                              },
                            ])
                          }
                          className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
                        >
                          <Plus size={10} />
                          Add
                        </button>
                      </div>
                    </div>
                    {(data.multipart_bindings || []).map((b, idx) => (
                      <div
                        key={idx}
                        className="p-2 rounded-[4px] border border-zinc-800 bg-zinc-900/50 space-y-1.5"
                      >
                        <div className="flex items-center gap-1.5">
                          <input
                            value={b.field_name}
                            onChange={(e) =>
                              updateMultipartBindings(
                                (data.multipart_bindings || []).map((item, i) =>
                                  i === idx ? { ...item, field_name: e.target.value } : item
                                )
                              )
                            }
                            placeholder="field name"
                            className="flex-1 bg-zinc-950 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              updateMultipartBindings(
                                (data.multipart_bindings || []).filter((_, i) => i !== idx)
                              )
                            }
                            className="p-1 text-zinc-500 hover:text-red-400"
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                        <select
                          value={b.workflow_file_id || ''}
                          onChange={(e) =>
                            updateMultipartBindings(
                              (data.multipart_bindings || []).map((item, i) =>
                                i === idx
                                  ? {
                                      ...item,
                                      workflow_file_id: e.target.value || undefined,
                                      text_value: e.target.value ? undefined : item.text_value || '',
                                    }
                                  : item
                              )
                            )
                          }
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200"
                        >
                          <option value="">-- Text value instead of file --</option>
                          {workflowFiles.map((f) => (
                            <option key={f.id} value={f.id}>
                              File: {f.name} ({formatFileSize(f.size_bytes)})
                            </option>
                          ))}
                        </select>
                        {!b.workflow_file_id && (
                          <div className="bg-zinc-950 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                            <VariableInput
                              value={b.text_value || ''}
                              onChange={(val) =>
                                updateMultipartBindings(
                                  (data.multipart_bindings || []).map((item, i) =>
                                    i === idx ? { ...item, text_value: val } : item
                                  )
                                )
                              }
                              variables={activeVariables}
                              placeholder="text value or {{var}}"
                              className="w-full h-full text-[11px] font-mono"
                            />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Binary File Selector */}
                {(data.override_body_type === 'binary' ||
                  ((!data.override_body_type || data.override_body_type === 'inherit') &&
                    boundEndpoint?.config?.body_type === 'binary')) && (
                  <div className="space-y-1.5 border-t border-zinc-800/70 pt-2.5">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Binary Payload File (PostgreSQL)
                    </label>
                    <select
                      value={data.binary_file_id || ''}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, { binary_file_id: e.target.value || undefined })
                      }
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                    >
                      <option value="">Inherit endpoint binary / connected File node</option>
                      {workflowFiles.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name} ({formatFileSize(f.size_bytes)})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* JSON / Raw Body Editor */}
                {data.override_body_type !== 'multipart' &&
                  data.override_body_type !== 'binary' &&
                  data.override_body_type !== 'none' && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                          Override Body (supports {'{{...}}'})
                        </label>
                        <label className="flex items-center gap-1.5 text-[10px] text-zinc-400 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(data.override_body_enabled || data.override_body)}
                            onChange={(e) =>
                              onUpdateNodeData(node.id, {
                                override_body_enabled: e.target.checked,
                                ...(e.target.checked ? {} : { override_body: '' }),
                              })
                            }
                            className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                          />
                          <span>Active</span>
                        </label>
                      </div>
                      {(data.override_body_type || boundEndpoint?.config?.body_type || 'json') ===
                      'json' ? (
                        <div>
                          <JsonEditor
                            resizeStorageKey="workflow-node-body"
                            defaultHeight={176}
                            value={data.override_body || ''}
                            onChange={(val) =>
                              onUpdateNodeData(node.id, {
                                override_body: val,
                                override_body_enabled: val.length > 0 || data.override_body_enabled,
                              })
                            }
                            variables={activeVariables}
                            placeholder='{"key": "{{var}}"} // leave empty to inherit'
                          />
                        </div>
                      ) : (
                        <textarea
                          rows={6}
                          value={data.override_body || ''}
                          onChange={(e) =>
                            onUpdateNodeData(node.id, {
                              override_body: e.target.value,
                              override_body_enabled:
                                e.target.value.length > 0 || data.override_body_enabled,
                            })
                          }
                          placeholder="Leave empty to inherit endpoint body"
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] p-2 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                        />
                      )}
                    </div>
                  )}
              </div>
            )}

            {inputSubTab === 'auth' && renderAuthOverride()}
          </div>
        )}

        {/* gRPC Input Overrides */}
        {tab === 'inputs' && isGrpcNode && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-0.5 bg-zinc-900 border border-zinc-800 rounded-[4px] p-0.5 text-[10px]">
                {(
                  [
                    { id: 'general', label: 'Server' },
                    { id: 'headers', label: 'Metadata' },
                    { id: 'body', label: 'Payload' },
                    { id: 'auth', label: 'Auth' },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => selectInputSubTab(st.id)}
                    className={`px-2 py-0.5 rounded-[3px] transition-colors flex items-center gap-1 ${
                      inputSubTab === st.id
                        ? 'bg-zinc-800 text-zinc-100 font-medium'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <span>{st.label}</span>
                    <CountBadge
                      count={inputSubTabCounts[st.id]}
                      active={inputSubTab === st.id}
                      title={`${inputSubTabCounts[st.id]} overridden`}
                    />
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={handleResetAllInputs}
                className="p-1 text-zinc-500 hover:text-zinc-200 rounded hover:bg-zinc-900"
                title="Reset gRPC overrides"
              >
                <RotateCcw size={12} />
              </button>
            </div>

            {inputSubTab === 'general' && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Server Address Override
                  </label>
                  <div className="bg-zinc-900 border border-zinc-800 rounded-[4px] h-7 flex items-center">
                    <VariableInput
                      value={data.override_server_address || ''}
                      onChange={(val) =>
                        onUpdateNodeData(node.id, { override_server_address: val })
                      }
                      variables={activeVariables}
                      placeholder={boundEndpoint?.config?.server_address || 'localhost:50051'}
                      className="w-full h-full text-xs font-mono"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      TLS Mode
                    </label>
                    <select
                      value={
                        data.override_use_tls === true
                          ? 'true'
                          : data.override_use_tls === false
                          ? 'false'
                          : 'inherit'
                      }
                      onChange={(e) =>
                        onUpdateNodeData(node.id, {
                          override_use_tls:
                            e.target.value === 'true'
                              ? true
                              : e.target.value === 'false'
                              ? false
                              : null,
                        })
                      }
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs text-zinc-200"
                    >
                      <option value="inherit">Inherit</option>
                      <option value="true">Force TLS</option>
                      <option value="false">Force Plaintext</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Timeout (ms)
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={500}
                      value={data.override_timeout_ms ?? ''}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, {
                          override_timeout_ms: e.target.value
                            ? Math.max(0, Number(e.target.value))
                            : undefined,
                        })
                      }
                      placeholder="Inherit"
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1.5 text-xs font-mono text-zinc-200"
                    />
                  </div>
                </div>
              </div>
            )}

            {inputSubTab === 'headers' &&
              renderKeyValueOverrides({
                title: 'gRPC Metadata Override',
                rows: data.override_metadata || [],
                mode: data.override_metadata_mode || 'merge',
                onRowsChange: (next) => onUpdateNodeData(node.id, { override_metadata: next }),
                onModeChange: (next) =>
                  onUpdateNodeData(node.id, { override_metadata_mode: next }),
                inheritedCount: extractEndpointMetadataList(boundEndpoint?.config).length,
                onCopyFromEndpoint: () =>
                  onUpdateNodeData(node.id, {
                    override_metadata: extractEndpointMetadataList(boundEndpoint?.config),
                  }),
                keyPlaceholder: 'metadata-key',
                valPlaceholder: 'value / {{var}}',
              })}

            {(inputSubTab === 'body' || inputSubTab === 'params') && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Override JSON Payload
                  </label>
                  {boundEndpoint?.config?.payload && (
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateNodeData(node.id, {
                          override_payload:
                            typeof boundEndpoint.config.payload === 'string'
                              ? boundEndpoint.config.payload
                              : JSON.stringify(boundEndpoint.config.payload, null, 2),
                        })
                      }
                      className="text-[10px] text-primary hover:underline"
                    >
                      Copy endpoint payload
                    </button>
                  )}
                </div>
                <div>
                  <JsonEditor
                    resizeStorageKey="workflow-node-payload"
                    defaultHeight={192}
                    value={data.override_payload || ''}
                    onChange={(val) => onUpdateNodeData(node.id, { override_payload: val })}
                    variables={activeVariables}
                    placeholder='{"symbol": "{{trigger.tag.55}}"}'
                  />
                </div>
              </div>
            )}

            {inputSubTab === 'auth' && renderAuthOverride()}
          </div>
        )}

        {/* FIX Connection Overrides */}
        {tab === 'inputs' && node.type === 'fix_session' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                FIX Connection Overrides
              </span>
              <button
                type="button"
                onClick={handleResetAllInputs}
                className="text-[10px] text-zinc-400 hover:text-zinc-200 flex items-center gap-1"
              >
                <RotateCcw size={10} />
                Reset
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">Host Override</label>
                <input
                  value={data.override_fix_host || ''}
                  onChange={(e) => onUpdateNodeData(node.id, { override_fix_host: e.target.value })}
                  placeholder={boundEndpoint?.config?.host || 'Inherit'}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-xs font-mono text-zinc-200"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">Port Override</label>
                <input
                  value={data.override_fix_port || ''}
                  onChange={(e) => onUpdateNodeData(node.id, { override_fix_port: e.target.value })}
                  placeholder={boundEndpoint?.config?.port || 'Inherit'}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-xs font-mono text-zinc-200"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">SenderCompID</label>
                <input
                  value={data.override_sender_comp_id || ''}
                  onChange={(e) =>
                    onUpdateNodeData(node.id, { override_sender_comp_id: e.target.value })
                  }
                  placeholder={boundEndpoint?.config?.sender_comp_id || 'Inherit'}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-xs font-mono text-zinc-200"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">TargetCompID</label>
                <input
                  value={data.override_target_comp_id || ''}
                  onChange={(e) =>
                    onUpdateNodeData(node.id, { override_target_comp_id: e.target.value })
                  }
                  placeholder={boundEndpoint?.config?.target_comp_id || 'Inherit'}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-xs font-mono text-zinc-200"
                />
              </div>
            </div>
          </div>
        )}

        {/* === PRE / POST SCRIPT OVERRIDES TAB === */}
        {tab === 'scripts' && hasScriptsTab && (() => {
          // gRPC stream nodes run the Pre Request chain only; a remembered other tab shows Pre.
          const scriptSubTab = effectiveWorkflowScriptSubTab(node.type, rawScriptSubTab);
          const nodeScriptSubTabs = workflowNodeScriptSubTabs(node.type);
          return (
          <div className="space-y-3">
            {/* Pre / Post Sub-Tab Switcher */}
            <div className="flex items-center gap-1 border-b border-zinc-800/80 pb-2">
              {SCRIPT_SUB_TABS.filter((sub) => nodeScriptSubTabs.includes(sub.id)).map((sub) => {
                const subMode =
                  sub.id === 'pre'
                    ? preScriptMode
                    : sub.id === 'before-response'
                    ? beforeResponseScriptMode
                    : postScriptMode;
                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => selectScriptSubTab(sub.id)}
                    className={`px-2.5 py-1 rounded-[4px] text-[11px] font-medium flex items-center gap-1.5 transition-colors ${
                      scriptSubTab === sub.id
                        ? 'bg-zinc-800 text-zinc-100'
                        : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
                    }`}
                  >
                    <span>{sub.label}</span>
                    {subMode !== 'inherit' && <span className="w-1.5 h-1.5 rounded-full bg-primary" />}
                  </button>
                );
              })}
              <ScriptDictionaryButton
                protocol={node.type === 'http_request' ? 'http' : 'grpc'}
                className="ml-auto"
              />
            </div>

            {(() => {
              const isPre = scriptSubTab === 'pre';
              const isBeforeResponse = scriptSubTab === 'before-response';
              const mode = isPre ? preScriptMode : isBeforeResponse ? beforeResponseScriptMode : postScriptMode;
              const inherited = isPre
                ? inheritedPreScript
                : isBeforeResponse
                ? inheritedBeforeResponseScript
                : inheritedPostScript;
              const value = isPre
                ? data.override_pre_script || ''
                : isBeforeResponse
                ? data.override_before_response_script || ''
                : data.override_post_script || '';
              const phaseLabel =
                SCRIPT_SUB_TABS.find((t) => t.id === scriptSubTab)?.label ?? 'Pre-request';
              const snippets = getScriptSnippets(node.type === 'http_request' ? 'http' : 'grpc', scriptSubTab);
              const modeKey = isPre
                ? 'pre_script_mode'
                : isBeforeResponse
                ? 'before_response_script_mode'
                : 'post_script_mode';
              const valueKey = isPre
                ? 'override_pre_script'
                : isBeforeResponse
                ? 'override_before_response_script'
                : 'override_post_script';

              const setMode = (nextMode: WorkflowScriptOverrideMode) => {
                onUpdateNodeData(node.id, { [modeKey]: nextMode } as Partial<WorkflowNodeData>);
              };
              const setVal = (nextVal: string) => {
                onUpdateNodeData(node.id, { [valueKey]: nextVal } as Partial<WorkflowNodeData>);
              };
              // Global-script chain for this phase, unchecked entries included (shown struck through)
              const chainPhase = scriptPhaseFromSubTab(scriptSubTab);
              const nodeChain = resolveWorkflowNodeScriptChain(
                node,
                boundEndpoint
                  ? { endpoint: boundEndpoint, collection: scriptsCollection, folders: scriptsFolders }
                  : null,
                chainPhase,
                { includeDisabled: true }
              );
              const disabledInherited = data.disabled_inherited_scripts || [];
              const inheritedScriptsState = inheritedScriptListState(Boolean(boundEndpoint?.collection_id), {
                pending: scriptsCollectionPending || scriptsFoldersPending,
                error: scriptsCollectionError || scriptsFoldersError,
              });

              return (
                <div className="space-y-3">
                  {/* Mode Selector */}
                  <div className="space-y-1">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Execution Mode
                    </label>
                    <div className="grid grid-cols-4 gap-1 p-0.5 rounded-[4px] bg-zinc-900 border border-zinc-800">
                      {SCRIPT_MODES.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setMode(opt.value)}
                          className={`py-1 rounded-[3px] text-[11px] font-medium transition-colors ${
                            mode === opt.value
                              ? 'bg-zinc-800 text-zinc-100'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Global-script chain: one checkbox per script, all checked by default */}
                  <div className="space-y-1">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Execution Order
                    </span>
                    {inheritedScriptsState === 'error' && (
                      <p className="text-[11px] text-rose-400" role="alert">
                        Could not load the collection and folder scripts; this list may be incomplete.
                      </p>
                    )}
                    {inheritedScriptsState === 'loading' ? (
                      <p className="text-[11px] text-zinc-500">Loading collection and folder scripts…</p>
                    ) : nodeChain.length === 0 ? (
                      inheritedScriptsState === 'ready' && (
                        <p className="text-[11px] text-zinc-500">
                          No {SCRIPT_PHASE_LABELS[chainPhase]} scripts for this step.
                        </p>
                      )
                    ) : (
                      <ScriptChainList
                        chain={nodeChain}
                        isHighlighted={(entry) => entry.sourceType === 'request'}
                        highlightLabel={mode === 'inherit' ? 'endpoint' : mode === 'disable' ? undefined : mode}
                        checkable={{
                          disabledIds: disabledInherited,
                          onToggle: (entryId, enabled) =>
                            onUpdateNodeData(node.id, {
                              disabled_inherited_scripts: toggleDisabledInheritedScript(
                                disabledInherited,
                                entryId,
                                enabled
                              ),
                            }),
                        }}
                      />
                    )}
                    <p className="text-[10px] text-zinc-500 leading-snug">
                      Unchecked scripts are skipped on this step only. The mode above only decides what runs in
                      the Request slot; collection and folder scripts keep running unless unchecked.
                    </p>
                  </div>

                  {/* Inherited Script Preview */}
                  {(mode === 'inherit' || mode === 'append') && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                          Inherited from Endpoint
                        </span>
                        {inherited.trim() && mode === 'inherit' && (
                          <button
                            type="button"
                            onClick={() =>
                              onUpdateNodeData(node.id, { [modeKey]: 'override', [valueKey]: inherited } as Partial<WorkflowNodeData>)
                            }
                            className="text-[10px] text-primary hover:underline"
                          >
                            Copy &amp; override
                          </button>
                        )}
                      </div>
                      <pre className="p-2 rounded-[4px] bg-zinc-900/70 border border-zinc-800 font-mono text-[11px] text-zinc-400 max-h-28 overflow-auto whitespace-pre-wrap">
                        {inherited.trim() || '// Endpoint has no script configured'}
                      </pre>
                    </div>
                  )}

                  {mode === 'disable' && (
                    <p className="text-[11px] text-zinc-400 bg-zinc-900/60 border border-zinc-800 rounded-[4px] px-2.5 py-2">
                      Endpoint {phaseLabel} script is disabled for this
                      workflow step. Collection and folder scripts still run unless unchecked above.
                    </p>
                  )}

                  {(mode === 'override' || mode === 'append') && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                          {mode === 'override' ? 'Custom Override Script' : 'Additional Appended Script'}
                        </span>
                        {inherited.trim() && mode === 'override' && !value.trim() && (
                          <button
                            type="button"
                            onClick={() => setVal(inherited)}
                            className="text-[10px] text-primary hover:underline"
                          >
                            Load from endpoint
                          </button>
                        )}
                      </div>
                      <div className="h-44 border border-zinc-800 rounded-[4px] overflow-hidden">
                        <JavaScriptEditor
                          key={`${node.id}-${scriptSubTab}-${mode}`}
                          value={value}
                          onChange={setVal}
                          placeholder={
                            isPre
                              ? '// Override pm.request (method, url, body, headers) or pm.variables.set(...)'
                              : isBeforeResponse
                              ? '// Rewrite pm.response.body / headers before assertions and extraction'
                              : '// Run pm.test(...) or extract variables from pm.response.json()'
                          }
                        />
                      </div>

                      {/* Quick Snippets */}
                      <div className="space-y-1">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                          Quick Snippets
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {snippets.map((snip) => (
                            <button
                              key={snip.title}
                              type="button"
                              onClick={() =>
                                setVal(value.trim() ? `${value.trim()}\n\n${snip.code}` : snip.code)
                              }
                              className="px-2 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 transition-colors"
                              title={snip.description}
                            >
                              + {snip.title}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
          );
        })()}

        {/* === VARS & ASSERT TAB === */}
        {tab === 'assert' && (
          <div className="space-y-4">
            {(isEndpointNode || node.type === 'transform') && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Extract Variables
                    </span>
                    {sampleResponse && (
                      <span
                        className="px-1.5 py-0.2 rounded-[3px] border border-zinc-800 bg-zinc-900 text-[9px] font-mono text-zinc-400 truncate"
                        title={`Key autofill & previews loaded from ${sampleResponse.sourceLabel.toLowerCase()} (${responsePathSuggestions.length} keys)`}
                      >
                        {sampleResponse.sourceLabel}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      updateExtractors([
                        ...(data.extractors || []),
                        {
                          id: createWorkflowId('ext'),
                          enabled: true,
                          variable: '',
                          source:
                            responsePathSuggestions[0]?.path ||
                            (node.type === 'fix_session' ? 'tag.270' : 'body.json.token'),
                        },
                      ])
                    }
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 flex-shrink-0"
                  >
                    <Plus size={10} />
                    Add
                  </button>
                </div>
                {(data.extractors || []).length === 0 ? (
                  <p className="text-[11px] text-zinc-500">
                    Extract fields like <code>body.json.token</code> or <code>headers.set-cookie</code>{' '}
                    into <code>{'{{var}}'}</code> variables.
                    {sampleResponse
                      ? ` (${responsePathSuggestions.length} autofill keys available from ${sampleResponse.sourceLabel.toLowerCase()}.)`
                      : ' Run this node or save a response on the endpoint to enable key autofill.'}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {(data.extractors || []).map((ext, idx) => (
                      <div
                        key={ext.id}
                        className="p-2 rounded-[4px] border border-zinc-800 bg-zinc-900/50 space-y-2"
                      >
                        {/* Save as variable row */}
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <label className="flex items-center gap-1.5 text-[10px] text-zinc-400">
                              <input
                                type="checkbox"
                                checked={ext.enabled !== false}
                                onChange={(e) =>
                                  updateExtractors(
                                    (data.extractors || []).map((item, i) =>
                                      i === idx ? { ...item, enabled: e.target.checked } : item
                                    )
                                  )
                                }
                                className="rounded border-zinc-700 bg-zinc-950 accent-amber-500"
                              />
                              <span>Save as Variable</span>
                            </label>
                            <button
                              type="button"
                              onClick={() =>
                                updateExtractors((data.extractors || []).filter((_, i) => i !== idx))
                              }
                              className="p-0.5 text-zinc-500 hover:text-red-400 transition-colors"
                              title="Remove variable extractor"
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                          <div className="flex items-center bg-zinc-950 border border-zinc-800 focus-within:border-zinc-600 rounded-[4px] px-2 transition-colors">
                            <span className="text-[10px] font-mono text-zinc-600 select-none">
                              {'{{'}
                            </span>
                            <input
                              value={ext.variable}
                              onChange={(e) =>
                                updateExtractors(
                                  (data.extractors || []).map((item, i) =>
                                    i === idx ? { ...item, variable: e.target.value } : item
                                  )
                                )
                              }
                              placeholder="variable_name"
                              aria-label="Variable name"
                              className="flex-1 min-w-0 bg-transparent px-1 py-1 text-[11px] font-mono text-primary placeholder-zinc-600 focus:outline-none"
                            />
                            <span className="text-[10px] font-mono text-zinc-600 select-none">
                              {'}}'}
                            </span>
                          </div>
                        </div>

                        {/* Response key / path autofill + live value preview */}
                        <div className="space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] text-zinc-400">Response Key / Path</span>
                            {responsePathSuggestions.length > 0 && (
                              <span className="text-[9px] font-mono text-zinc-500">
                                {responsePathSuggestions.length} keys
                              </span>
                            )}
                          </div>
                          <ResponsePathCombobox
                            value={ext.source}
                            onChange={(nextSource) =>
                              updateExtractors(
                                (data.extractors || []).map((item, i) =>
                                  i === idx ? { ...item, source: nextSource } : item
                                )
                              )
                            }
                            onSelectSuggestion={(suggestion) => {
                              const nextVariable = !ext.variable.trim()
                                ? suggestVariableNameFromPath(suggestion.path)
                                : ext.variable;
                              updateExtractors(
                                (data.extractors || []).map((item, i) =>
                                  i === idx
                                    ? {
                                        ...item,
                                        source: suggestion.path,
                                        variable: nextVariable,
                                      }
                                    : item
                                )
                              );
                            }}
                            suggestions={responsePathSuggestions}
                            sampleOutput={sampleResponse?.output ?? null}
                            placeholder={targetPlaceholder}
                            ariaLabel="Response key or path"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {(isEndpointNode || node.type === 'assert' || node.type === 'condition') && (
              <div className="space-y-3 border-t border-zinc-800/70 pt-3">
                {(node.type === 'assert' || node.type === 'condition') && (
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-zinc-400">Rule Combination</span>
                    <select
                      value={data.condition_mode || 'all'}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, {
                          condition_mode: e.target.value as 'all' | 'any',
                        })
                      }
                      className="bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-0.5 text-[11px] font-mono text-zinc-200"
                    >
                      <option value="all">ALL must pass (AND)</option>
                      <option value="any">ANY must pass (OR)</option>
                    </select>
                  </div>
                )}

                {renderRulesEditor(
                  'rules',
                  node.type === 'condition' ? 'Branch Condition Rules' : 'Assertion Rules',
                  'Add assertions to validate responses or incoming Stream/FIX messages.'
                )}

                <div className="space-y-1.5 border-t border-zinc-800/70 pt-3">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Optional JS Assertion Script
                  </span>
                  <div className="h-32 border border-zinc-800 rounded-[4px] overflow-hidden">
                    <JavaScriptEditor
                      value={data.assertion_script || ''}
                      onChange={(val) => onUpdateNodeData(node.id, { assertion_script: val })}
                      placeholder={"pm.test('Response OK', () => {\n  pm.expect(pm.response.code).to.equal(200);\n});"}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* === OUTPUT TAB === */}
        {tab === 'output' && (
          <div className="space-y-3">
            {!liveState || liveState.status === 'idle' ? (
              <p className="text-zinc-500 text-xs">
                No execution output recorded for this node yet.
              </p>
            ) : (
              <>
                <div className="flex items-center justify-between px-2.5 py-1.5 rounded-[4px] bg-zinc-900 border border-zinc-800 font-mono text-[11px]">
                  <span className="uppercase font-bold text-zinc-200">{liveState.status}</span>
                  <span className="text-zinc-400 truncate max-w-[200px]">{liveState.detail}</span>
                </div>

                {liveState.assertions && liveState.assertions.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Assertions &amp; Tests
                    </div>
                    {liveState.assertions.map((a) => (
                      <div
                        key={a.id}
                        className="flex items-start gap-1.5 px-2 py-1 rounded-[4px] bg-zinc-900/60 border border-zinc-800/80 text-[11px]"
                      >
                        {a.passed ? (
                          <CheckCircle2 size={12} className="text-emerald-400 mt-0.5 flex-shrink-0" />
                        ) : (
                          <XCircle size={12} className="text-red-400 mt-0.5 flex-shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-zinc-200">{a.name}</div>
                          {!a.passed && a.error && (
                            <div className="text-[10px] font-mono text-red-400">{a.error}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {liveState.output && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Last Payload / Message
                    </div>
                    <NodeOutputViewer output={liveState.output} nodeType={node.type} />
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};

/** Output tab payload with the same auto-detected syntax highlighting as the response viewer. */
const NodeOutputViewer: React.FC<{ output: WorkflowNodeOutput; nodeType: WorkflowNode['type'] }> = ({
  output,
  nodeType,
}) => {
  const formatted = useMemo(() => formatNodeOutputBody(output, nodeType), [output, nodeType]);
  if (formatted.isEmpty) {
    return <p className="text-zinc-500 text-xs">Empty payload.</p>;
  }
  return (
    <div className="rounded-[4px] bg-zinc-900 border border-zinc-800 max-h-72 overflow-auto text-[11px] font-mono select-text">
      <FormattedBodyViewer content={formatted.text} format={formatted.format} />
    </div>
  );
};
