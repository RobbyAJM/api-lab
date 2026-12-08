import type {
  Endpoint,
  Protocol,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeData,
  WorkflowNodeType,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import { getLoopBoundaryViolation, LOOP_DEFAULT_COUNT } from './workflowLoop.ts';
import { canonicalizeWorkflowVariableItem } from './workflowPersistentVariables.ts';

export const WORKFLOW_MAX_FILE_BYTES = 512 * 1024;
export const WORKFLOW_MAX_FILES_PER_WORKFLOW = 20;

export interface WorkflowPortSpec {
  id: string;
  label: string;
  tone?: 'default' | 'success' | 'danger' | 'info' | 'asset';
}

export interface WorkflowNodePortLayout {
  inputs: WorkflowPortSpec[];
  outputs: WorkflowPortSpec[];
}

export interface WorkflowNodeSizeBounds {
  defaultWidth: number;
  defaultHeight?: number;
  minWidth: number;
  minHeight: number;
  maxWidth: number;
  maxHeight: number;
}

export const WORKFLOW_NODE_SIZE_BOUNDS: Record<WorkflowNodeType, WorkflowNodeSizeBounds> = {
  start: {
    defaultWidth: 256,
    minWidth: 228,
    minHeight: 108,
    maxWidth: 520,
    maxHeight: 460,
  },
  http_request: {
    defaultWidth: 304,
    minWidth: 264,
    minHeight: 176,
    maxWidth: 680,
    maxHeight: 620,
  },
  grpc_unary: {
    defaultWidth: 304,
    minWidth: 264,
    minHeight: 176,
    maxWidth: 680,
    maxHeight: 620,
  },
  grpc_stream: {
    defaultWidth: 304,
    minWidth: 264,
    minHeight: 184,
    maxWidth: 680,
    maxHeight: 620,
  },
  fix_session: {
    defaultWidth: 304,
    minWidth: 264,
    minHeight: 184,
    maxWidth: 680,
    maxHeight: 620,
  },
  fix_send: {
    defaultWidth: 288,
    minWidth: 252,
    minHeight: 156,
    maxWidth: 640,
    maxHeight: 540,
  },
  evaluate: {
    defaultWidth: 336,
    defaultHeight: 332,
    minWidth: 280,
    minHeight: 248,
    maxWidth: 880,
    maxHeight: 780,
  },
  display: {
    defaultWidth: 320,
    defaultHeight: 224,
    minWidth: 256,
    minHeight: 156,
    maxWidth: 880,
    maxHeight: 780,
  },
  assert: {
    defaultWidth: 284,
    minWidth: 248,
    minHeight: 164,
    maxWidth: 640,
    maxHeight: 540,
  },
  condition: {
    defaultWidth: 284,
    minWidth: 248,
    minHeight: 164,
    maxWidth: 640,
    maxHeight: 540,
  },
  transform: {
    defaultWidth: 284,
    minWidth: 248,
    minHeight: 164,
    maxWidth: 640,
    maxHeight: 540,
  },
  file_asset: {
    defaultWidth: 260,
    minWidth: 224,
    minHeight: 120,
    maxWidth: 520,
    maxHeight: 360,
  },
  note: {
    defaultWidth: 260,
    defaultHeight: 140,
    minWidth: 180,
    minHeight: 96,
    maxWidth: 760,
    maxHeight: 640,
  },
  loop: {
    defaultWidth: 560,
    defaultHeight: 320,
    minWidth: 320,
    minHeight: 200,
    maxWidth: 2400,
    maxHeight: 1600,
  },
};

export function getNodeSizeBounds(type: WorkflowNodeType): WorkflowNodeSizeBounds {
  return WORKFLOW_NODE_SIZE_BOUNDS[type] || WORKFLOW_NODE_SIZE_BOUNDS.http_request;
}

/**
 * Returns true when a workflow node type supports inspector configuration via the toolbar `Setting` action.
 */
export function isConfigurableWorkflowNodeType(type: WorkflowNodeType): boolean {
  return type !== 'note';
}

/**
 * Picks the most relevant Inspector tab to open when clicking `Setting` on a workflow node toolbar.
 */
export function getDefaultSettingsTabForNodeType(
  type: WorkflowNodeType
): 'config' | 'inputs' | 'assert' {
  switch (type) {
    case 'http_request':
    case 'grpc_unary':
    case 'grpc_stream':
    case 'fix_session':
      return 'inputs';
    case 'assert':
    case 'condition':
      return 'assert';
    default:
      return 'config';
  }
}

/**
 * Determines whether a request node actively uses a file from workflow stored files
 * (via binary_file_id, enabled multipart file binding, a connected File Asset edge,
 * or while the user is actively dragging a wire from a File Asset output port).
 */
export function doesWorkflowNodeUseFile(
  data: Pick<WorkflowNodeData, 'binary_file_id' | 'multipart_bindings'>,
  options?: {
    hasConnectedFileEdge?: boolean;
    isDraggingFileConnection?: boolean;
  }
): boolean {
  if (options?.hasConnectedFileEdge || options?.isDraggingFileConnection) {
    return true;
  }
  if (typeof data.binary_file_id === 'string' && data.binary_file_id.trim().length > 0) {
    return true;
  }
  if (Array.isArray(data.multipart_bindings)) {
    return data.multipart_bindings.some(
      (binding) =>
        binding.enabled !== false &&
        typeof binding.workflow_file_id === 'string' &&
        binding.workflow_file_id.trim().length > 0
    );
  }
  return false;
}

export function clampNodeSize(
  type: WorkflowNodeType,
  width: number,
  height: number
): { width: number; height: number } {
  const bounds = getNodeSizeBounds(type);
  const clampedW = Number.isFinite(width)
    ? Math.round(Math.max(bounds.minWidth, Math.min(bounds.maxWidth, width)))
    : bounds.defaultWidth;
  const clampedH = Number.isFinite(height)
    ? Math.round(Math.max(bounds.minHeight, Math.min(bounds.maxHeight, height)))
    : bounds.defaultHeight ?? bounds.minHeight;
  return { width: clampedW, height: clampedH };
}

export function getNodePortLayout(type: WorkflowNodeType): WorkflowNodePortLayout {
  switch (type) {
    case 'start':
      return {
        inputs: [],
        outputs: [{ id: 'next', label: 'Start', tone: 'info' }],
      };
    case 'http_request':
      return {
        inputs: [
          { id: 'in', label: 'Send' },
          { id: 'file', label: 'File', tone: 'asset' },
        ],
        outputs: [
          { id: 'success', label: 'Success', tone: 'success' },
          { id: 'failure', label: 'Fail', tone: 'danger' },
        ],
      };
    case 'grpc_unary':
    case 'fix_send':
      return {
        inputs: [{ id: 'in', label: 'Send' }],
        outputs: [
          { id: 'success', label: 'Success', tone: 'success' },
          { id: 'failure', label: 'Fail', tone: 'danger' },
        ],
      };
    case 'grpc_stream':
      return {
        inputs: [{ id: 'in', label: 'Start' }],
        outputs: [
          { id: 'on_message', label: 'Msg', tone: 'info' },
          { id: 'on_end', label: 'End' },
          { id: 'on_error', label: 'Err', tone: 'danger' },
        ],
      };
    case 'fix_session':
      return {
        inputs: [{ id: 'in', label: 'Connect' }],
        outputs: [
          { id: 'on_message', label: 'Msg', tone: 'info' },
          { id: 'on_logon', label: 'Logon', tone: 'success' },
          { id: 'on_error', label: 'Err', tone: 'danger' },
        ],
      };
    case 'evaluate':
      return {
        inputs: [{ id: 'in', label: 'request' }],
        outputs: [
          { id: 'result', label: 'Result', tone: 'default' },
          { id: 'tests', label: 'Tests', tone: 'success' },
          { id: 'evals', label: 'Evals', tone: 'info' },
        ],
      };
    case 'display':
      return {
        inputs: [{ id: 'in', label: 'Input' }],
        outputs: [],
      };
    case 'assert':
      return {
        inputs: [{ id: 'in', label: 'In' }],
        outputs: [
          { id: 'pass', label: 'Pass', tone: 'success' },
          { id: 'fail', label: 'Fail', tone: 'danger' },
        ],
      };
    case 'condition':
      return {
        inputs: [{ id: 'in', label: 'In' }],
        outputs: [
          { id: 'true', label: 'True', tone: 'success' },
          { id: 'false', label: 'False', tone: 'danger' },
        ],
      };
    case 'transform':
      return {
        inputs: [{ id: 'in', label: 'In' }],
        outputs: [{ id: 'next', label: 'Out' }],
      };
    case 'file_asset':
      return {
        inputs: [],
        outputs: [{ id: 'file', label: 'File', tone: 'asset' }],
      };
    case 'note':
      return {
        inputs: [],
        outputs: [],
      };
    case 'loop':
      return {
        inputs: [{ id: 'in', label: 'Run' }],
        outputs: [
          { id: 'done', label: 'Done', tone: 'success' },
          { id: 'failure', label: 'Fail', tone: 'danger' },
        ],
      };
    default:
      return {
        inputs: [{ id: 'in', label: 'In' }],
        outputs: [{ id: 'next', label: 'Out' }],
      };
  }
}

export function createWorkflowId(prefix = 'wf'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createDefaultWorkflowDefinition(): WorkflowDefinition {
  return {
    schema_version: 1,
    nodes: [
      {
        id: 'node_start',
        type: 'start',
        position: { x: 80, y: 180 },
        data: {
          label: 'Start',
          trigger_type: 'manual',
          variables: [],
          stop_on_failure: true,
        },
      },
    ],
    edges: [],
    variables: [],
    settings: {
      stop_on_failure: true,
      animate_edges: true,
      default_timeout_ms: 30000,
    },
  };
}

/**
 * Returns true when a workflow only contains its initial Start node (no added blocks or edges),
 * signalling the canvas to show the interactive quick-start fan-out.
 */
export function isWorkflowEmpty(definition: WorkflowDefinition | undefined | null): boolean {
  if (!definition) return true;
  const nodes = definition.nodes || [];
  const edges = definition.edges || [];
  if (edges.length > 0) return false;
  if (nodes.length === 0) return true;
  return nodes.length === 1 && nodes[0].type === 'start';
}

export function inferNodeTypeForEndpoint(endpoint: Endpoint): WorkflowNodeType {
  if (endpoint.protocol === 'http') return 'http_request';
  if (endpoint.protocol === 'fix') return 'fix_session';
  const streamType = endpoint.config?.stream_type || 'unary';
  if (streamType === 'omni_stream' || streamType === 'bidi_stream') {
    return 'grpc_stream';
  }
  return 'grpc_unary';
}

export function formatEndpointSummaryTarget(endpoint: Endpoint): string {
  const cfg = endpoint.config || {};
  if (endpoint.protocol === 'http') {
    return `${(cfg.method || 'GET').toUpperCase()} ${cfg.url || ''}`.trim();
  }
  if (endpoint.protocol === 'fix') {
    return `${cfg.begin_string || 'FIX.4.4'} · ${cfg.sender_comp_id || 'CLIENT'}→${cfg.target_comp_id || 'SERVER'}`;
  }
  if (cfg.service && cfg.method) {
    return `${cfg.service}/${cfg.method}`;
  }
  return cfg.server_address || 'gRPC';
}

export function createNodeForEndpoint(
  endpoint: Endpoint | WorkspaceEndpointSummary,
  position: { x: number; y: number },
  idFactory: () => string = () => createWorkflowId('node')
): WorkflowNode {
  const type = inferNodeTypeForEndpoint(endpoint);
  const cfg = endpoint.config || {};
  const collectionName =
    'collection_name' in endpoint ? endpoint.collection_name : undefined;
  const data: WorkflowNodeData = {
    label: endpoint.name,
    endpoint_id: endpoint.id,
    endpoint_name: endpoint.name,
    ...(collectionName ? { endpoint_collection_name: collectionName } : {}),
    endpoint_protocol: endpoint.protocol,
    endpoint_method:
      endpoint.protocol === 'http'
        ? (cfg.method || 'GET').toUpperCase()
        : endpoint.protocol === 'fix'
        ? 'FIX'
        : type === 'grpc_stream'
        ? 'STREAM'
        : 'gRPC',
    endpoint_target: formatEndpointSummaryTarget(endpoint),
    extractors: [],
    rules: [],
  };

  if (type === 'grpc_stream' || type === 'fix_session') {
    data.match_rules = [];
    data.rate_guard = {
      throttle_ms: 0,
      max_concurrency: 2,
      drop_policy: 'latest_only',
    };
    data.test_expect_count = 1;
    data.test_timeout_ms = 15000;
    if (type === 'fix_session') {
      data.include_admin_messages = false;
      data.on_logon_messages = cfg.message_draft ? [cfg.message_draft] : [];
    }
  }

  return {
    id: idFactory(),
    type,
    position,
    data,
  };
}

export type UtilityWorkflowNodeType = Extract<
  WorkflowNodeType,
  | 'start'
  | 'http_request'
  | 'evaluate'
  | 'display'
  | 'assert'
  | 'condition'
  | 'transform'
  | 'fix_send'
  | 'file_asset'
  | 'note'
  | 'loop'
>;

export function createUtilityNode(
  type: UtilityWorkflowNodeType,
  position: { x: number; y: number },
  idFactory: () => string = () => createWorkflowId('node')
): WorkflowNode {
  const labelMap: Record<UtilityWorkflowNodeType, string> = {
    start: 'Start',
    http_request: 'HTTP Request',
    evaluate: 'Evaluate',
    display: 'Display',
    assert: 'Assert',
    condition: 'Condition',
    transform: 'Transform',
    fix_send: 'FIX Send',
    file_asset: 'File Asset',
    note: 'Note',
    loop: 'Loop',
  };

  const data: WorkflowNodeData = {
    label: labelMap[type],
  };

  let width: number | undefined;
  let height: number | undefined;

  if (type === 'start') {
    data.trigger_type = 'manual';
    data.variables = [];
    data.stop_on_failure = true;
  } else if (type === 'http_request') {
    data.endpoint_protocol = 'http';
    data.endpoint_method = 'GET';
    data.override_method = 'GET';
    data.override_url = 'https://httpbin.org/get';
    data.endpoint_target = 'GET https://httpbin.org/get';
    data.extractors = [];
    data.rules = [];
  } else if (type === 'evaluate') {
    data.evaluate_language = 'ts';
    data.evaluate_inputs = [
      { id: createWorkflowId('in'), name: 'request', path: '' },
    ];
    data.evaluate_script =
      'pm.test("Status code is 200", function () {\n  pm.expect(request.http.status).to.equal(200);\n});';
    width = WORKFLOW_NODE_SIZE_BOUNDS.evaluate.defaultWidth;
    height = WORKFLOW_NODE_SIZE_BOUNDS.evaluate.defaultHeight;
  } else if (type === 'display') {
    data.display_format = 'auto';
    data.display_wrap = true;
    width = WORKFLOW_NODE_SIZE_BOUNDS.display.defaultWidth;
    height = WORKFLOW_NODE_SIZE_BOUNDS.display.defaultHeight;
  } else if (type === 'assert') {
    data.rules = [
      {
        id: createWorkflowId('rule'),
        name: 'Status is 200',
        enabled: true,
        target: 'status_code',
        operator: 'equals',
        expected: '200',
      },
    ];
    data.condition_mode = 'all';
  } else if (type === 'condition') {
    data.rules = [
      {
        id: createWorkflowId('rule'),
        name: 'Match rule',
        enabled: true,
        target: 'body.json.status',
        operator: 'equals',
        expected: 'ok',
      },
    ];
    data.condition_mode = 'all';
  } else if (type === 'transform') {
    data.transform_mode = 'map';
    data.extractors = [];
    data.delay_ms = 500;
  } else if (type === 'fix_send') {
    data.fix_message_template = '35=D|11=ORD-{{order_id}}|55=XAUUSD|54=1|38=1|40=2';
  } else if (type === 'loop') {
    data.loop_count = LOOP_DEFAULT_COUNT;
    data.loop_continue_on_error = false;
    width = WORKFLOW_NODE_SIZE_BOUNDS.loop.defaultWidth;
    height = WORKFLOW_NODE_SIZE_BOUNDS.loop.defaultHeight;
  } else if (type === 'note') {
    data.note_text = 'Add notes about this workflow section...';
    width = WORKFLOW_NODE_SIZE_BOUNDS.note.defaultWidth;
    height = WORKFLOW_NODE_SIZE_BOUNDS.note.defaultHeight;
  }

  return {
    id: idFactory(),
    type,
    position,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    data,
  };
}

/**
 * Deep-clones a workflow node with fresh IDs for the node and all nested list items
 * (rules, match_rules, extractors, variables, evaluate_inputs), preserving overrides,
 * scripts, and custom manual dimensions while avoiding exact coordinate overlap.
 */
export function duplicateWorkflowNode(
  source: WorkflowNode,
  existingNodes: WorkflowNode[] = [],
  idFactory: (prefix: string) => string = createWorkflowId
): WorkflowNode {
  const clonedData = JSON.parse(JSON.stringify(source.data || {})) as WorkflowNodeData;

  if (Array.isArray(clonedData.rules)) {
    clonedData.rules = clonedData.rules.map((r) => ({ ...r, id: idFactory('rule') }));
  }
  if (Array.isArray(clonedData.match_rules)) {
    clonedData.match_rules = clonedData.match_rules.map((r) => ({ ...r, id: idFactory('rule') }));
  }
  if (Array.isArray(clonedData.extractors)) {
    clonedData.extractors = clonedData.extractors.map((e) => ({ ...e, id: idFactory('ext') }));
  }
  if (Array.isArray(clonedData.variables)) {
    clonedData.variables = clonedData.variables.map((v) => ({ ...v, id: idFactory('var') }));
  }
  if (Array.isArray(clonedData.evaluate_inputs)) {
    clonedData.evaluate_inputs = clonedData.evaluate_inputs.map((inp) => ({
      ...inp,
      id: idFactory('in'),
    }));
  }

  const baseLabel = (clonedData.label || 'Untitled').replace(/\s+\(Copy(?:\s+\d+)?\)$/, '');
  clonedData.label = `${baseLabel} (Copy)`;

  // Step offset until no existing node sits at the exact same coordinates
  let posX = Math.round((source.position?.x ?? 0) + 36);
  let posY = Math.round((source.position?.y ?? 0) + 36);
  const occupied = new Set(
    existingNodes.map((n) => `${Math.round(n.position.x)},${Math.round(n.position.y)}`)
  );
  let attempts = 0;
  while (occupied.has(`${posX},${posY}`) && attempts < 20) {
    posX += 24;
    posY += 24;
    attempts++;
  }

  return {
    id: idFactory('node'),
    type: source.type,
    position: { x: posX, y: posY },
    ...(source.parentId ? { parentId: source.parentId } : {}),
    ...(source.width !== undefined ? { width: source.width } : {}),
    ...(source.height !== undefined ? { height: source.height } : {}),
    data: clonedData,
  };
}

export function validateWorkflowFile(
  file: { name: string; size: number },
  existingCount = 0
): { valid: boolean; error?: string } {
  if (!file.name || !file.name.trim()) {
    return { valid: false, error: 'File name is required.' };
  }
  if (file.size <= 0) {
    return { valid: false, error: 'File cannot be empty (0 bytes).' };
  }
  if (file.size > WORKFLOW_MAX_FILE_BYTES) {
    return {
      valid: false,
      error: `${file.name} (${formatFileSize(file.size)}) exceeds the 512 KB maximum limit.`,
    };
  }
  if (existingCount >= WORKFLOW_MAX_FILES_PER_WORKFLOW) {
    return {
      valid: false,
      error: `Workflow file limit reached (max ${WORKFLOW_MAX_FILES_PER_WORKFLOW} files).`,
    };
  }
  return { valid: true };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export function validateWorkflowConnection(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  candidate: {
    source: string;
    target: string;
    sourceHandle?: string | null;
    targetHandle?: string | null;
  }
): { valid: boolean; reason?: string } {
  if (candidate.source === candidate.target) {
    return { valid: false, reason: 'Cannot connect a node to itself.' };
  }

  const sourceNode = nodes.find((n) => n.id === candidate.source);
  const targetNode = nodes.find((n) => n.id === candidate.target);
  if (!sourceNode || !targetNode) {
    return { valid: false, reason: 'Source or target node does not exist.' };
  }

  if (sourceNode.type === 'note' || targetNode.type === 'note') {
    return { valid: false, reason: 'Note annotations cannot be connected.' };
  }

  if (sourceNode.type === 'display') {
    return { valid: false, reason: `${sourceNode.data.label} is a terminal display node.` };
  }

  if (targetNode.type === 'start' || targetNode.type === 'file_asset') {
    return { valid: false, reason: `${targetNode.data.label} cannot accept incoming edges.` };
  }

  // File asset ports must connect to file inputs
  if (sourceNode.type === 'file_asset' || candidate.sourceHandle === 'file') {
    if (targetNode.type !== 'http_request' || candidate.targetHandle !== 'file') {
      return {
        valid: false,
        reason: 'File assets can only connect to an HTTP Request node file input.',
      };
    }
  } else if (candidate.targetHandle === 'file') {
    return {
      valid: false,
      reason: 'Only File Asset nodes can connect to a file input port.',
    };
  }

  const boundaryViolation = getLoopBoundaryViolation(sourceNode, targetNode);
  if (boundaryViolation) {
    return { valid: false, reason: boundaryViolation };
  }

  // Prevent duplicate identical edge
  const duplicate = edges.some(
    (e) =>
      e.source === candidate.source &&
      e.target === candidate.target &&
      (e.sourceHandle || null) === (candidate.sourceHandle || null) &&
      (e.targetHandle || null) === (candidate.targetHandle || null)
  );
  if (duplicate) {
    return { valid: false, reason: 'This connection already exists.' };
  }

  // Prevent direct cycles in the graph (DFS from candidate.target to candidate.source)
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.source) || [];
    list.push(edge.target);
    adjacency.set(edge.source, list);
  }
  const visited = new Set<string>();
  const stack = [candidate.target];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr === candidate.source) {
      return { valid: false, reason: 'Cycle detected: workflow graphs must remain acyclic.' };
    }
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of adjacency.get(curr) || []) {
      stack.push(next);
    }
  }

  return { valid: true };
}

export function findMissingEndpointNodeIds(
  definition: WorkflowDefinition | undefined | null,
  workspaceEndpoints: Endpoint[]
): Set<string> {
  const missing = new Set<string>();
  if (!definition?.nodes) return missing;
  const known = new Set(workspaceEndpoints.map((e) => e.id));
  for (const node of definition.nodes) {
    if (node.type === 'http_request') {
      const hasBoundId = Boolean(node.data.endpoint_id?.trim());
      if (hasBoundId) {
        if (!known.has(node.data.endpoint_id!)) {
          missing.add(node.id);
        }
      } else if (!node.data.override_url?.trim()) {
        // Standalone HTTP node without URL is still considered unbound
        missing.add(node.id);
      }
      continue;
    }

    if (
      node.type === 'grpc_unary' ||
      node.type === 'grpc_stream' ||
      node.type === 'fix_session'
    ) {
      if (!node.data.endpoint_id || !known.has(node.data.endpoint_id)) {
        missing.add(node.id);
      }
    }
  }
  return missing;
}

export function getWorkflowProtocols(definition: WorkflowDefinition | undefined | null): Protocol[] {
  if (!definition?.nodes) return [];
  const seen = new Set<Protocol>();
  const out: Protocol[] = [];
  for (const node of definition.nodes) {
    let proto: Protocol | null = null;
    if (node.type === 'http_request') proto = 'http';
    else if (node.type === 'grpc_unary' || node.type === 'grpc_stream') proto = 'grpc';
    else if (node.type === 'fix_session' || node.type === 'fix_send') proto = 'fix';
    if (proto && !seen.has(proto)) {
      seen.add(proto);
      out.push(proto);
    }
  }
  return out;
}

/** Canvas / runtime-only keys that never represent a meaningful workflow change. */
const VOLATILE_WORKFLOW_KEYS: ReadonlySet<string> = new Set([
  'viewport',
  'selected',
  'dragging',
  'measured',
  'positionAbsolute',
  'resizing',
  'liveState',
  'isMissingEndpoint',
  'nodeType',
  'updated_at',
  'created_at',
]);

/**
 * Recursively sorts object keys and drops volatile keys / `undefined` values so two definitions
 * with identical content always serialize to the same string regardless of key order.
 */
export function canonicalizeWorkflowValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => canonicalizeWorkflowValue(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_WORKFLOW_KEYS.has(key)) continue;
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = canonicalizeWorkflowValue(v);
    }
    return out;
  }
  return value;
}

export function normalizeWorkflowDefinitionForDirtyCheck(
  def: WorkflowDefinition | undefined | null
): string {
  const safe = def || createDefaultWorkflowDefinition();
  return JSON.stringify(
    canonicalizeWorkflowValue({
      schema_version: safe.schema_version ?? 1,
      nodes: (safe.nodes || []).map((n) => ({
        id: n.id,
        type: n.type,
        position: {
          x: Math.round(n.position?.x ?? 0),
          y: Math.round(n.position?.y ?? 0),
        },
        ...(n.parentId ? { parentId: n.parentId } : {}),
        ...(n.width !== undefined ? { width: Math.round(n.width) } : {}),
        ...(n.height !== undefined ? { height: Math.round(n.height) } : {}),
        data:
          n.type === 'start' && Array.isArray(n.data?.variables)
            ? { ...n.data, variables: n.data.variables.map(canonicalizeWorkflowVariableItem) }
            : n.data || {},
      })),
      edges: (safe.edges || []).map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle ?? null,
        targetHandle: e.targetHandle ?? null,
        label: e.label ?? '',
      })),
      variables: (safe.variables || []).map(canonicalizeWorkflowVariableItem),
      settings: safe.settings || {},
    })
  );
}

export interface WorkflowSaveSnapshot {
  name: string;
  description?: string | null;
  definition: WorkflowDefinition | undefined | null;
}

/**
 * Returns true when saving `draft` would change persisted workflow content compared with `saved`
 * (name, description or canonical definition). Used to skip no-op saves so the version only
 * increments when something actually changed.
 */
export function hasWorkflowContentChanged(
  saved: WorkflowSaveSnapshot,
  draft: WorkflowSaveSnapshot
): boolean {
  if (saved.name.trim() !== draft.name.trim()) return true;
  if ((saved.description ?? '').trim() !== (draft.description ?? '').trim()) return true;
  return (
    normalizeWorkflowDefinitionForDirtyCheck(saved.definition) !==
    normalizeWorkflowDefinitionForDirtyCheck(draft.definition)
  );
}

export function isWorkflowDirty(
  saved: WorkflowDefinition | undefined | null,
  draft: WorkflowDefinition | undefined | null
): boolean {
  if (!draft) return false;
  return (
    normalizeWorkflowDefinitionForDirtyCheck(saved) !==
    normalizeWorkflowDefinitionForDirtyCheck(draft)
  );
}
