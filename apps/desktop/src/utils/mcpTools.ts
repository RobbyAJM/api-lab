/**
 * MCP tool registry and dispatch (pure: no Tauri, no React, no store).
 *
 * The Rust host forwards every `tools/call` to the webview as a {@link McpBridgeCall};
 * {@link dispatchMcpCall} runs the matching tool and produces the {@link McpBridgeOutcome}
 * that goes back through the `mcp_tool_result` command. See docs/plans/mcp-server.md.
 */

/** read: no changes · execute: network I/O · write: changes data · destructive: deletes · ui: view only */
export type McpToolTier = 'read' | 'execute' | 'write' | 'destructive' | 'ui';

export interface McpJsonSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean | Record<string, unknown>;
}

export interface McpToolDefinition<TArgs = Record<string, unknown>> {
  name: string;
  title: string;
  description: string;
  tier: McpToolTier;
  inputSchema: McpJsonSchema;
  handler: (args: TArgs, context: McpCallContext) => Promise<unknown> | unknown;
  /** Longer wait than the host default (60 s), e.g. for syncs. The host caps it at 10 min. */
  timeoutMs?: number;
  /**
   * Destructive tools: names what the call would remove, for the in-app approval prompt
   * (read-only lookups). Without it the prompt shows the raw arguments.
   */
  describe?: (args: TArgs) => Promise<McpApprovalDescription> | McpApprovalDescription;
}

/** What the approval prompt shows for a destructive call. */
export interface McpApprovalDescription {
  /** One line, e.g. `Delete endpoint "Get user" from Petstore`. */
  summary: string;
  /** Extra facts, e.g. what else goes with it. */
  details?: string[];
}

/** `_meta` key the Rust host reads the tier from (see `mcp/gate.rs`). */
export const MCP_TIER_META_KEY = 'api-lab/tier';
/** `_meta` key for a tool's own call timeout (see `mcp/bridge.rs`). */
export const MCP_TIMEOUT_META_KEY = 'api-lab/timeout_ms';

/** Who is calling, for tools that ask the user mid-call. */
export interface McpCallContext {
  callId: string;
  client: string | null;
  /** Aborted when the call ended without an answer (client cancel, timeout). */
  signal?: AbortSignal;
}

/** Throws when the call was cancelled, so a tool starts no further writes. */
export function throwIfCancelled(context: McpCallContext, what: string): void {
  if (context.signal?.aborted) throw new Error(`${what}: the call was cancelled or timed out; stopped before changing anything more.`);
}

const NO_CONTEXT: McpCallContext = { callId: '', client: null };

/** What the host asks for (`CallKind` in `mcp/bridge.rs`); absent means a tool call. */
export type McpCallKind = 'tool' | 'resources_list' | 'resource_read' | 'prompt_get' | 'cancel';

export interface McpBridgeCall {
  call_id: string;
  kind?: McpCallKind;
  /** Tool name; for `prompt_get` the prompt name. */
  tool: string;
  arguments: unknown;
  client?: string | null;
}

export type McpBridgeOutcome =
  | { status: 'ok'; value: unknown }
  | { status: 'error'; message: string };

/** Wire shape of `rmcp::model::Tool` (camelCase) sent with `mcp_register_tools`. */
export interface McpCatalogEntry {
  name: string;
  title: string;
  description: string;
  inputSchema: McpJsonSchema;
  _meta: { [MCP_TIER_META_KEY]: McpToolTier; [MCP_TIMEOUT_META_KEY]?: number };
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export const MCP_CALL_EVENT = 'mcp://call';

export function defineTool<TArgs>(tool: McpToolDefinition<TArgs>): McpToolDefinition {
  return tool as unknown as McpToolDefinition;
}

/** The catalog the Rust host serves for `tools/list`. Names must be unique. */
export function toCatalog(tools: readonly McpToolDefinition[]): McpCatalogEntry[] {
  const seen = new Set<string>();
  return tools.map((tool) => {
    if (seen.has(tool.name)) throw new Error(`duplicate MCP tool name: ${tool.name}`);
    seen.add(tool.name);
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      _meta: {
        [MCP_TIER_META_KEY]: tool.tier,
        ...(tool.timeoutMs ? { [MCP_TIMEOUT_META_KEY]: tool.timeoutMs } : {}),
      },
      annotations: {
        title: tool.title,
        readOnlyHint: tool.tier === 'read',
        destructiveHint: tool.tier === 'destructive',
        idempotentHint: tool.tier === 'read' || tool.tier === 'ui',
        // Execute tools reach arbitrary hosts the user points them at.
        openWorldHint: tool.tier === 'execute',
      },
    };
  });
}

/**
 * Checks arguments against the tool's top-level schema: an object, required keys present,
 * and primitive `type`s matching. Full JSON-Schema validation is not needed for our
 * flat argument shapes. Returns an error message, or null when valid.
 */
export function validateArguments(schema: McpJsonSchema, args: unknown): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return 'arguments must be an object';
  }
  const record = args as Record<string, unknown>;
  const own = (obj: object | undefined, key: string) => !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  for (const key of schema.required ?? []) {
    if (!own(record, key) || record[key] === undefined) return `missing required argument: ${key}`;
  }
  // Maps such as `variables: { type: 'object', additionalProperties: { type: 'string' } }`.
  const extra = schema.additionalProperties;
  for (const [key, value] of Object.entries(record)) {
    // Only declared properties count: `toString` is not an argument.
    const prop = (own(schema.properties, key) ? schema.properties![key] : undefined) as
      | (Omit<McpJsonSchema, 'type'> & { type?: string | string[]; enum?: unknown[] })
      | undefined;
    if (!prop) {
      if (extra === false) return `unknown argument: ${key}`;
      if (extra && typeof extra === 'object' && (extra as { type?: unknown }).type !== undefined) {
        const types = ([] as string[]).concat((extra as { type: string | string[] }).type);
        if (value !== undefined && !types.some((t) => matchesType(t, value))) return `${key} must be ${types.join(' or ')}`;
      }
      continue;
    }
    const types = prop.type === undefined ? [] : Array.isArray(prop.type) ? prop.type : [prop.type];
    if (types.length > 0 && value !== undefined && !types.some((t) => matchesType(t, value))) {
      return `argument ${key} must be ${types.join(' or ')}`;
    }
    if (prop.enum && value !== undefined && !prop.enum.includes(value)) {
      return `argument ${key} must be one of: ${prop.enum.map(String).join(', ')}`;
    }
    // Nested objects with their own properties (e.g. `overrides`) or typed maps are checked the same way.
    const typedMap = !!prop.additionalProperties && typeof prop.additionalProperties === 'object';
    if (types.includes('object') && (prop.properties || typedMap) && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const nested = validateArguments(prop as McpJsonSchema, value);
      if (nested) return `${key}: ${nested}`;
    }
  }
  return null;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/** Runs one call. Never throws: every failure becomes an error outcome the model can read. */
export async function dispatchMcpCall(
  tools: readonly McpToolDefinition[],
  call: Pick<McpBridgeCall, 'tool' | 'arguments'> & Partial<Pick<McpBridgeCall, 'call_id' | 'client'>>,
  signal?: AbortSignal
): Promise<McpBridgeOutcome> {
  const tool = tools.find((t) => t.name === call.tool);
  if (!tool) return { status: 'error', message: `unknown tool: ${call.tool}` };
  const args = call.arguments ?? {};
  const invalid = validateArguments(tool.inputSchema, args);
  if (invalid) return { status: 'error', message: `${tool.name}: ${invalid}` };
  try {
    const context = call.call_id ? { callId: call.call_id, client: call.client ?? null, signal } : NO_CONTEXT;
    const value = await tool.handler(args as Record<string, unknown>, context);
    return { status: 'ok', value: value === undefined ? null : value };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Answers the non-tool calls: `resources/list`, `resources/read`, `prompts/get`. */
export interface McpExtrasHandlers {
  listResources: () => Promise<unknown>;
  readResource: (uri: string) => Promise<unknown>;
  getPrompt: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

/** Routes a host call by kind. Tool names and prompt names never mix. */
export async function dispatchMcpRequest(
  tools: readonly McpToolDefinition[],
  extras: McpExtrasHandlers,
  call: McpBridgeCall,
  signal?: AbortSignal
): Promise<McpBridgeOutcome> {
  const kind = call.kind ?? 'tool';
  if (kind === 'tool') return dispatchMcpCall(tools, call, signal);
  const args = (call.arguments && typeof call.arguments === 'object' ? call.arguments : {}) as Record<string, unknown>;
  try {
    let value: unknown;
    if (kind === 'resources_list') value = await extras.listResources();
    else if (kind === 'resource_read') {
      if (typeof args.uri !== 'string') throw new Error('uri is required');
      value = await extras.readResource(args.uri);
    } else if (kind === 'prompt_get') value = await extras.getPrompt(call.tool, args);
    else throw new Error(`unknown call kind: ${String(kind)}`);
    return { status: 'ok', value };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Runs a tool from code (resources, prompts) and returns its value; throws with its error. */
export async function callToolValue(tools: readonly McpToolDefinition[], name: string, args: Record<string, unknown>): Promise<any> {
  const outcome = await dispatchMcpCall(tools, { tool: name, arguments: args });
  if (outcome.status === 'error') throw new Error(outcome.message);
  return outcome.value;
}

// ---------------------------------------------------------------------------
// Phase 0 tools
// ---------------------------------------------------------------------------

export interface McpAppStatus {
  app_version: string;
  server_url: string;
  backend_reachable: boolean;
  signed_in: boolean;
  user: { id: string; name: string; email: string } | null;
  active_workspace: { id: string; name: string; role: string | null } | null;
  active_environment_id: string | null;
}

export interface CoreToolDeps {
  getAppStatus: () => McpAppStatus;
  now?: () => Date;
}

export function createCoreTools(deps: CoreToolDeps): McpToolDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineTool<{ message?: string }>({
      name: 'ping',
      title: 'Ping API Lab',
      description: 'Checks that the API Lab desktop app is reachable. Echoes the optional message.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: { message: { type: 'string', description: 'Text to echo back.' } },
        additionalProperties: false,
      },
      handler: (args) => ({ pong: true, message: args.message ?? null, at: now().toISOString() }),
    }),
    defineTool<Record<string, never>>({
      name: 'get_app_status',
      title: 'Get app status',
      description:
        'App version, server URL and reachability, the signed-in user, and the active workspace and environment. ' +
        'Call this first: other tools act in the active workspace and environment by default.',
      tier: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: () => deps.getAppStatus(),
    }),
  ];
}
