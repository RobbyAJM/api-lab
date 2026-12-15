/**
 * In-app approval of destructive MCP calls (pure: no Tauri, no React).
 *
 * The Rust gate (`mcp/gate.rs`) emits `mcp://approval` and waits; the prompt answers with
 * `mcp_resolve_approval`. `mcp://approval-closed` removes a prompt that timed out or whose
 * client gave up. Several calls can wait at once: they queue, oldest first.
 */

import type { McpApprovalDescription, McpToolDefinition } from './mcpTools.ts';

export const MCP_APPROVAL_EVENT = 'mcp://approval';
export const MCP_APPROVAL_CLOSED_EVENT = 'mcp://approval-closed';

/** Wire shape of `ApprovalRequest` in `mcp/gate.rs`. */
export interface McpApprovalRequest {
  approval_id: string;
  tool: string;
  title: string | null;
  arguments: unknown;
  client: string | null;
  timeout_ms: number;
  /** Set when a running tool asked; then no lookup is needed. */
  summary?: string | null;
  details?: string[];
}

export interface McpApprovalItem {
  request: McpApprovalRequest;
  /** `Date.now()` when the prompt arrived; the countdown runs from here. */
  received_at: number;
  /** Filled in once the tool's `describe` answers. */
  description: McpApprovalDescription | null;
}

export type McpApprovalAction =
  | { type: 'added'; request: McpApprovalRequest; now: number }
  | { type: 'described'; approvalId: string; description: McpApprovalDescription }
  | { type: 'removed'; approvalId: string };

export function approvalQueueReducer(queue: McpApprovalItem[], action: McpApprovalAction): McpApprovalItem[] {
  switch (action.type) {
    case 'added':
      if (queue.some((item) => item.request.approval_id === action.request.approval_id)) return queue;
      return [...queue, { request: action.request, received_at: action.now, description: null }];
    case 'described':
      return queue.map((item) =>
        item.request.approval_id === action.approvalId ? { ...item, description: action.description } : item
      );
    case 'removed':
      return queue.filter((item) => item.request.approval_id !== action.approvalId);
  }
}

/** Whole seconds left before the host gives up on the prompt (never negative). */
export function secondsLeft(item: McpApprovalItem, now: number): number {
  return Math.max(0, Math.ceil((item.received_at + item.request.timeout_ms - now) / 1000));
}

const MAX_VALUE_CHARS = 120;
const MAX_ARGUMENT_ROWS = 12;

/** `[key, value]` rows for the raw arguments, flattened one level and truncated. */
export function formatApprovalArguments(args: unknown): Array<[string, string]> {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return [];
  const rows: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (value === undefined) continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    rows.push([key, text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS - 1)}…` : text]);
    if (rows.length === MAX_ARGUMENT_ROWS) break;
  }
  return rows;
}

/** A description from the tool's `describe`, or a generic one when it has none or it fails. */
export async function describeApproval(
  tools: readonly McpToolDefinition[],
  request: McpApprovalRequest
): Promise<McpApprovalDescription> {
  if (request.summary) return { summary: request.summary, details: request.details ?? [] };
  const fallback: McpApprovalDescription = { summary: request.title || request.tool };
  const tool = tools.find((t) => t.name === request.tool);
  if (!tool?.describe) return fallback;
  try {
    return await tool.describe((request.arguments ?? {}) as Record<string, unknown>);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { summary: fallback.summary, details: [`Could not look up the target: ${reason}`] };
  }
}

/** "Claude Code wants to…" heading text. */
export function approvalHeading(request: McpApprovalRequest): string {
  return `${request.client?.trim() || 'An MCP client'} wants to delete`;
}
