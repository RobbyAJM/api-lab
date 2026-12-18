/**
 * MCP resources and prompts (Phase 5 of docs/plans/mcp-server.md).
 *
 * Resources are read through the read tools (`get_endpoint`, `get_workflow`, …), so they carry
 * the same redaction. Prompts are canned instructions that point the model at the tools.
 */

export const RESOURCE_MIME = 'application/json';

/** Wire shape of `rmcp::model::ResourceTemplate`. */
export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

/** Wire shape of `rmcp::model::Resource`. */
export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
}

export const MCP_RESOURCE_TEMPLATES: McpResourceTemplate[] = [
  {
    uriTemplate: 'apilab://workspace/{workspace_id}/tree',
    name: 'workspace-tree',
    title: 'Workspace tree',
    description: 'Every collection of a workspace with its folders and endpoints (folders nested past 50 levels are marked truncated).',
    mimeType: RESOURCE_MIME,
  },
  {
    uriTemplate: 'apilab://endpoint/{endpoint_id}',
    name: 'endpoint',
    title: 'Endpoint',
    description: 'Saved definition of an endpoint (secrets redacted).',
    mimeType: RESOURCE_MIME,
  },
  {
    uriTemplate: 'apilab://endpoint/{endpoint_id}/last-response',
    name: 'endpoint-last-response',
    title: 'Last response',
    description: 'The last response of an endpoint in this app session.',
    mimeType: RESOURCE_MIME,
  },
  {
    uriTemplate: 'apilab://workflow/{workflow_id}',
    name: 'workflow',
    title: 'Workflow',
    description: 'A workflow with its node summary and definition.',
    mimeType: RESOURCE_MIME,
  },
];

/** Sync events that add, rename or remove listed resources (endpoints, workflows, the tree). */
export function syncEventChangesResources(entity: string): boolean {
  return entity === 'collection' || entity === 'folder' || entity === 'endpoint' || entity === 'workflow';
}

export type ParsedResourceUri =
  | { kind: 'tree'; workspaceId: string }
  | { kind: 'endpoint'; endpointId: string }
  | { kind: 'last-response'; endpointId: string }
  | { kind: 'workflow'; workflowId: string };

const ID = '([A-Za-z0-9_-]+)';
const PATTERNS: Array<[RegExp, (id: string) => ParsedResourceUri]> = [
  [new RegExp(`^apilab://workspace/${ID}/tree$`), (id) => ({ kind: 'tree', workspaceId: id })],
  [new RegExp(`^apilab://endpoint/${ID}/last-response$`), (id) => ({ kind: 'last-response', endpointId: id })],
  [new RegExp(`^apilab://endpoint/${ID}$`), (id) => ({ kind: 'endpoint', endpointId: id })],
  [new RegExp(`^apilab://workflow/${ID}$`), (id) => ({ kind: 'workflow', workflowId: id })],
];

export function parseResourceUri(uri: string): ParsedResourceUri | null {
  for (const [re, make] of PATTERNS) {
    const m = re.exec(uri);
    if (m) return make(m[1]);
  }
  return null;
}

export interface ResourceDeps {
  /** Runs a registered tool; throws with its error message. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<any>;
  isSignedIn: () => boolean;
  getActiveWorkspaceId: () => string | null;
}

const LISTED_ENDPOINTS = 200;
const LISTED_WORKFLOWS = 200;

/** The active workspace's tree, endpoints and workflows. Empty when signed out. */
export async function listResources(deps: ResourceDeps): Promise<{ resources: McpResource[] }> {
  const ws = deps.getActiveWorkspaceId();
  if (!deps.isSignedIn() || !ws) return { resources: [] };
  const [endpoints, workflows] = await Promise.all([
    deps.callTool('search_endpoints', { workspace_id: ws, limit: LISTED_ENDPOINTS }).catch(() => ({ endpoints: [] })),
    deps.callTool('list_workflows', { workspace_id: ws }).catch(() => ({ workflows: [] })),
  ]);
  const resources: McpResource[] = [
    { uri: `apilab://workspace/${ws}/tree`, name: 'workspace-tree', title: 'Workspace tree', mimeType: RESOURCE_MIME },
  ];
  for (const ep of endpoints.endpoints ?? []) {
    const path = [ep.collection_name, ...(ep.folder_path ?? [])].filter(Boolean).join(' / ');
    resources.push({
      uri: `apilab://endpoint/${ep.id}`,
      name: ep.name,
      title: [ep.method, ep.name].filter(Boolean).join(' '),
      ...(path ? { description: path } : {}),
      mimeType: RESOURCE_MIME,
    });
  }
  for (const wf of (workflows.workflows ?? []).slice(0, LISTED_WORKFLOWS)) {
    resources.push({ uri: `apilab://workflow/${wf.id}`, name: wf.name, title: `Workflow: ${wf.name}`, mimeType: RESOURCE_MIME });
  }
  return { resources };
}

export async function readResource(
  deps: ResourceDeps,
  uri: string
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  const parsed = parseResourceUri(uri);
  if (!parsed) throw new Error(`Unknown resource: ${uri}`);
  let value: unknown;
  switch (parsed.kind) {
    case 'tree': {
      const { collections } = await deps.callTool('list_collections', { workspace_id: parsed.workspaceId });
      const trees = [];
      for (const c of collections ?? []) trees.push(await deps.callTool('get_collection_tree', { collection_id: c.id, depth: 50 }));
      value = { workspace_id: parsed.workspaceId, collections: trees };
      break;
    }
    case 'endpoint':
      value = await deps.callTool('get_endpoint', { endpoint_id: parsed.endpointId });
      break;
    case 'last-response':
      value = await deps.callTool('get_last_response', { endpoint_id: parsed.endpointId });
      break;
    case 'workflow':
      value = await deps.callTool('get_workflow', { workflow_id: parsed.workflowId });
      break;
  }
  return { contents: [{ uri, mimeType: RESOURCE_MIME, text: JSON.stringify(value, null, 2) }] };
}

// ------------------------------------------------------------------------------------ prompts

/** Wire shape of `rmcp::model::Prompt`. */
export interface McpPrompt {
  name: string;
  title: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

type PromptContent =
  | { type: 'text'; text: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; text: string } };

export interface McpPromptResult {
  description: string;
  messages: Array<{ role: 'user'; content: PromptContent }>;
}

export const MCP_PROMPTS: McpPrompt[] = [
  {
    name: 'debug-failing-request',
    title: 'Debug a failing request',
    description: 'Send an endpoint, find out why it fails, and propose a fix.',
    arguments: [
      { name: 'endpoint_id', description: 'The endpoint that fails (see search_endpoints).', required: true },
      { name: 'symptom', description: 'What goes wrong, in your words (optional).', required: false },
    ],
  },
  {
    name: 'write-tests-for-endpoint',
    title: 'Write tests for an endpoint',
    description: 'Write pm.test post-response checks for an endpoint from a real response.',
    arguments: [
      { name: 'endpoint_id', description: 'The endpoint to test (see search_endpoints).', required: true },
      { name: 'focus', description: 'What the tests should cover (optional).', required: false },
    ],
  },
];

export function debugPromptText(endpointId: string, symptom?: string): string {
  return [
    `Find out why the API Lab endpoint ${endpointId} fails${symptom ? ` (reported: ${symptom})` : ''}, then propose a fix.`,
    '',
    'These steps send HTTP and unary gRPC endpoints. For a FIX endpoint use fix_connect, fix_send and fix_read_events; for a streaming gRPC method use grpc_stream_start and grpc_stream_read instead of send_endpoint.',
    '',
    '1. Read the endpoint (attached, or get_endpoint) and get_collection_settings for the auth, headers and scripts it inherits.',
    '2. Reproduce with send_endpoint. Look at the status, body, script tests, logs and the resolved request.',
    '3. Check {{variables}} with resolve_template: an unresolved or wrong variable is a common cause. get_environment_variables shows what the environment holds (secrets stay masked).',
    '4. If a pre-request script blocked the send, read its logs first.',
    '5. Explain the cause in a few sentences and propose the smallest fix (endpoint, environment variable, or script).',
    'Do not change anything until the user agrees. With their go-ahead, apply it with update_endpoint or set_variable and send again to confirm.',
  ].join('\n');
}

export function testsPromptText(endpointId: string, focus?: string): string {
  return [
    `Write post-response tests for the API Lab endpoint ${endpointId}${focus ? `, focusing on: ${focus}` : ''}.`,
    '',
    'Post-response tests run after send_endpoint, so this is for HTTP and unary gRPC endpoints. If the endpoint is FIX or a streaming gRPC method, say that tests cannot be written for it this way and stop.',
    '',
    '1. Read the endpoint (attached, or get_endpoint), including any post-response script it already has.',
    '2. Send it with send_endpoint to see a real response.',
    '3. Write a Postman-style script using pm.test and pm.expect: the status code, the content type, the fields and types that matter, and a sensible response-time bound. Keep existing tests.',
    '4. Show the script to the user. With their go-ahead, save it with update_endpoint { scripts: { post_response } }.',
    '5. Send again and check that every test passes (the tests field of the result).',
  ].join('\n');
}

/** Renders a prompt; the endpoint is attached as a resource when it can be read. */
export async function renderPrompt(deps: ResourceDeps, name: string, args: Record<string, unknown>): Promise<McpPromptResult> {
  const prompt = MCP_PROMPTS.find((p) => p.name === name);
  if (!prompt) throw new Error(`Unknown prompt: ${name}`);
  for (const a of prompt.arguments) {
    if (a.required && (typeof args[a.name] !== 'string' || !(args[a.name] as string).trim())) {
      throw new Error(`${name}: argument ${a.name} is required`);
    }
  }
  const endpointId = String(args.endpoint_id).trim();
  const optional = (key: string) => (typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : undefined);
  const text = name === 'debug-failing-request' ? debugPromptText(endpointId, optional('symptom')) : testsPromptText(endpointId, optional('focus'));
  const messages: McpPromptResult['messages'] = [{ role: 'user', content: { type: 'text', text } }];
  if (deps.isSignedIn()) {
    try {
      const read = await readResource(deps, `apilab://endpoint/${endpointId}`);
      messages.push({ role: 'user', content: { type: 'resource', resource: read.contents[0] } });
    } catch {
      // The text alone still works; the model can call get_endpoint.
    }
  }
  return { description: prompt.description, messages };
}
