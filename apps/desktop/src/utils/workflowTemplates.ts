import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import {
  createNodeForEndpoint,
  createUtilityNode,
  createWorkflowId,
  getNodePortLayout,
  WORKFLOW_NODE_SIZE_BOUNDS,
} from './workflowSchema.ts';

/**
 * Builds the "API example" starter workflow matching the 4-stage pipeline:
 * Start -> HTTP Request -> Evaluate -> Display.
 * Uses the first workspace HTTP endpoint if available; otherwise creates a
 * standalone ad-hoc HTTP POST request to https://httpbin.org/post so it runs
 * out-of-the-box even in an empty workspace.
 */
export function buildApiExampleWorkflow(
  existingDefinition: WorkflowDefinition,
  workspaceEndpoints: WorkspaceEndpointSummary[],
  idFactory: (prefix: string) => string = createWorkflowId
): WorkflowDefinition {
  const existingStart = existingDefinition.nodes.find((n) => n.type === 'start');
  const startNode: WorkflowNode = existingStart
    ? { ...existingStart, position: { x: 60, y: 180 } }
    : {
        id: idFactory('node'),
        type: 'start',
        position: { x: 60, y: 180 },
        data: {
          label: 'Start',
          trigger_type: 'manual',
          variables: [],
          stop_on_failure: true,
        },
      };

  const firstHttp = workspaceEndpoints.find((ep) => ep.protocol === 'http');
  const httpNode: WorkflowNode = firstHttp
    ? createNodeForEndpoint(firstHttp, { x: 380, y: 180 }, () => idFactory('node'))
    : {
        id: idFactory('node'),
        type: 'http_request',
        position: { x: 380, y: 180 },
        data: {
          label: 'Send POST Request to Echo',
          endpoint_name: 'Send POST Request to Echo',
          endpoint_collection_name: 'API Example',
          endpoint_protocol: 'http',
          endpoint_method: 'POST',
          endpoint_target: 'POST https://httpbin.org/post',
          override_method: 'POST',
          override_url: 'https://httpbin.org/post',
          override_headers: [['Content-Type', 'application/json', true]],
          override_body_type: 'json',
          override_body: '{\n  "message": "Hello from API Lab Workflow"\n}',
          override_body_enabled: true,
          extractors: [],
          rules: [],
        },
      };

  const evalNode: WorkflowNode = {
    id: idFactory('node'),
    type: 'evaluate',
    position: { x: 750, y: 164 },
    width: WORKFLOW_NODE_SIZE_BOUNDS.evaluate.defaultWidth,
    height: WORKFLOW_NODE_SIZE_BOUNDS.evaluate.defaultHeight,
    data: {
      label: 'Evaluate',
      evaluate_language: 'ts',
      evaluate_inputs: [{ id: idFactory('in'), name: 'request', path: '' }],
      evaluate_script:
        'pm.test("Status code is 200", function () {\n  pm.expect(request.http.status).to.equal(200);\n});',
    },
  };

  const displayNode: WorkflowNode = {
    id: idFactory('node'),
    type: 'display',
    position: { x: 1150, y: 180 },
    width: WORKFLOW_NODE_SIZE_BOUNDS.display.defaultWidth,
    height: WORKFLOW_NODE_SIZE_BOUNDS.display.defaultHeight,
    data: {
      label: 'Display',
      display_format: 'auto',
      display_wrap: true,
    },
  };

  const edges: WorkflowEdge[] = [
    {
      id: idFactory('edge'),
      source: startNode.id,
      target: httpNode.id,
      sourceHandle: 'next',
      targetHandle: 'in',
      animated: true,
    },
    {
      id: idFactory('edge'),
      source: httpNode.id,
      target: evalNode.id,
      sourceHandle: 'success',
      targetHandle: 'in',
      animated: true,
    },
    {
      id: idFactory('edge'),
      source: evalNode.id,
      target: displayNode.id,
      sourceHandle: 'tests',
      targetHandle: 'in',
      animated: true,
    },
  ];

  return {
    ...existingDefinition,
    nodes: [startNode, httpNode, evalNode, displayNode],
    edges,
  };
}

/**
 * Generates a connected workflow chain from a chosen list of workspace endpoints
 * (e.g. from "Create from collection"). Chains Start -> ep1 -> ep2 -> ... -> Display.
 */
export function buildCollectionWorkflow(
  existingDefinition: WorkflowDefinition,
  selectedEndpoints: WorkspaceEndpointSummary[],
  options?: { appendDisplay?: boolean; idFactory?: (prefix: string) => string }
): WorkflowDefinition {
  const idFactory = options?.idFactory ?? createWorkflowId;
  const appendDisplay = options?.appendDisplay !== false;

  if (selectedEndpoints.length === 0) {
    return existingDefinition;
  }

  const existingStart = existingDefinition.nodes.find((n) => n.type === 'start');
  const startNode: WorkflowNode = existingStart
    ? { ...existingStart, position: { x: 60, y: 180 } }
    : createUtilityNode('start', { x: 60, y: 180 }, () => idFactory('node'));

  const nodes: WorkflowNode[] = [startNode];
  const edges: WorkflowEdge[] = [];

  let prevNode: WorkflowNode = startNode;
  let prevSourceHandle = 'next';
  let cursorX = 380;

  for (const ep of selectedEndpoints) {
    const node = createNodeForEndpoint(ep, { x: cursorX, y: 180 }, () => idFactory('node'));
    nodes.push(node);
    edges.push({
      id: idFactory('edge'),
      source: prevNode.id,
      target: node.id,
      sourceHandle: prevSourceHandle,
      targetHandle: 'in',
      animated: true,
    });

    const ports = getNodePortLayout(node.type);
    prevNode = node;
    prevSourceHandle = ports.outputs[0]?.id || 'success';
    cursorX += 360;
  }

  if (appendDisplay && prevNode.type !== 'display') {
    const displayNode = createUtilityNode('display', { x: cursorX, y: 180 }, () => idFactory('node'));
    nodes.push(displayNode);
    edges.push({
      id: idFactory('edge'),
      source: prevNode.id,
      target: displayNode.id,
      sourceHandle: prevSourceHandle,
      targetHandle: 'in',
      animated: true,
    });
  }

  return {
    ...existingDefinition,
    nodes,
    edges,
  };
}

/**
 * Resolves the default source handle when auto-connecting a newly added block
 * from a source node (e.g., from Start or after drag-to-empty-canvas quick connect).
 */
export function getDefaultSourceHandleForNode(node: WorkflowNode): string | null {
  const layout = getNodePortLayout(node.type);
  return layout.outputs[0]?.id ?? null;
}

export function getDefaultTargetHandleForNode(node: WorkflowNode): string | null {
  const layout = getNodePortLayout(node.type);
  return layout.inputs[0]?.id ?? null;
}
