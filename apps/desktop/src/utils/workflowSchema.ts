import type {
  Endpoint,
  Protocol,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeData,
  WorkflowNodeType,
} from '@api-lab/api-types';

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
          { id: 'in', label: 'In' },
          { id: 'file', label: 'File', tone: 'asset' },
        ],
        outputs: [
          { id: 'success', label: 'OK', tone: 'success' },
          { id: 'failure', label: 'Err', tone: 'danger' },
        ],
      };
    case 'grpc_unary':
    case 'fix_send':
      return {
        inputs: [{ id: 'in', label: 'In' }],
        outputs: [
          { id: 'success', label: 'OK', tone: 'success' },
          { id: 'failure', label: 'Err', tone: 'danger' },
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
  endpoint: Endpoint,
  position: { x: number; y: number },
  idFactory: () => string = () => createWorkflowId('node')
): WorkflowNode {
  const type = inferNodeTypeForEndpoint(endpoint);
  const cfg = endpoint.config || {};
  const data: WorkflowNodeData = {
    label: endpoint.name,
    endpoint_id: endpoint.id,
    endpoint_name: endpoint.name,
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

export function createUtilityNode(
  type: Extract<
    WorkflowNodeType,
    'start' | 'assert' | 'condition' | 'transform' | 'fix_send' | 'file_asset'
  >,
  position: { x: number; y: number },
  idFactory: () => string = () => createWorkflowId('node')
): WorkflowNode {
  const labelMap: Record<typeof type, string> = {
    start: 'Start',
    assert: 'Assert',
    condition: 'Condition',
    transform: 'Transform',
    fix_send: 'FIX Send',
    file_asset: 'File Asset',
  };

  const data: WorkflowNodeData = {
    label: labelMap[type],
  };

  if (type === 'start') {
    data.variables = [];
    data.stop_on_failure = true;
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
  }

  return {
    id: idFactory(),
    type,
    position,
    data,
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
    if (
      node.type === 'http_request' ||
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

export function normalizeWorkflowDefinitionForDirtyCheck(
  def: WorkflowDefinition | undefined | null
): string {
  const safe = def || createDefaultWorkflowDefinition();
  return JSON.stringify({
    schema_version: safe.schema_version ?? 1,
    nodes: (safe.nodes || []).map((n) => ({
      id: n.id,
      type: n.type,
      position: {
        x: Math.round(n.position?.x ?? 0),
        y: Math.round(n.position?.y ?? 0),
      },
      data: n.data || {},
    })),
    edges: (safe.edges || []).map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
      label: e.label ?? '',
    })),
    variables: safe.variables || [],
    settings: safe.settings || {},
  });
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
