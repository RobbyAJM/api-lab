/**
 * Settings → MCP: status types and copy-ready client configuration (pure).
 */

/** Mirrors `McpStatus` in `src-tauri/src/mcp_commands.rs`. */
export interface McpServerStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  url: string;
  error: string | null;
  ready: boolean;
  tool_count: number;
  config_dir: string;
  allow_write: boolean;
  allow_destructive: boolean;
  /** MCP clients connected right now (older hosts do not send it). */
  client_count?: number;
}

export const MCP_DEFAULT_PORT = 47321;
export const MCP_SERVER_NAME = 'api-lab';
export const SIDECAR_BINARY = 'api-lab-mcp';

export type McpClientId =
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'opencode-tui'
  | 'opencode-desktop'
  | 'antigravity-cli'
  | 'antigravity-desktop';

export interface McpClientSnippet {
  id: McpClientId;
  label: string;
  /** Where the snippet goes, shown above it. */
  hint: string;
  language: 'shell' | 'json';
  text: string;
}

/** Returns null when valid, otherwise a short message for the port field. */
export function validatePort(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 'Port must be a number';
  const port = Number(trimmed);
  if (port < 1024 || port > 65535) return 'Use a port between 1024 and 65535';
  return null;
}

/** `abcd…wxyz` so the token can be recognised without being shown. */
export function maskToken(token: string): string {
  if (token.length <= 8) return '•'.repeat(token.length);
  return `${token.slice(0, 4)}${'•'.repeat(12)}${token.slice(-4)}`;
}

/** `api-lab-mcp(.exe)` next to the desktop executable. */
export function sidecarPath(exePath: string | null | undefined): string {
  const isWindows = !!exePath && /\\|^[A-Za-z]:/.test(exePath);
  const binary = isWindows ? `${SIDECAR_BINARY}.exe` : SIDECAR_BINARY;
  if (!exePath) return binary;
  const sep = isWindows ? '\\' : '/';
  const cut = exePath.lastIndexOf(sep);
  return cut >= 0 ? `${exePath.slice(0, cut)}${sep}${binary}` : binary;
}

export function buildClientSnippets(input: {
  url: string;
  token: string;
  sidecar: string;
}): McpClientSnippet[] {
  const { url, token, sidecar } = input;
  const authHeader = `Bearer ${token}`;
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  // OpenCode: a remote server under `mcp`; `oauth: false` because the bearer header is the auth.
  const openCode = json({
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      [MCP_SERVER_NAME]: { type: 'remote', url, enabled: true, oauth: false, headers: { Authorization: authHeader } },
    },
  });
  return [
    {
      id: 'claude-code',
      label: 'Claude Code',
      hint: 'Run in a terminal',
      language: 'shell',
      text: `claude mcp add --transport http ${MCP_SERVER_NAME} ${url} --header "Authorization: ${authHeader}"`,
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      hint: 'claude_desktop_config.json (stdio, via the api-lab-mcp sidecar)',
      language: 'json',
      text: json({ mcpServers: { [MCP_SERVER_NAME]: { command: sidecar } } }),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      hint: '.cursor/mcp.json',
      language: 'json',
      text: json({ mcpServers: { [MCP_SERVER_NAME]: { url, headers: { Authorization: authHeader } } } }),
    },
    {
      id: 'vscode',
      label: 'VS Code',
      hint: '.vscode/mcp.json',
      language: 'json',
      text: json({
        servers: { [MCP_SERVER_NAME]: { type: 'http', url, headers: { Authorization: authHeader } } },
      }),
    },
    {
      id: 'opencode-tui',
      label: 'OpenCode TUI',
      hint: 'opencode.json in the project root',
      language: 'json',
      text: openCode,
    },
    {
      id: 'opencode-desktop',
      label: 'OpenCode Desktop',
      hint: '~/.config/opencode/opencode.json (global, shared with the TUI)',
      language: 'json',
      text: openCode,
    },
    {
      id: 'antigravity-cli',
      label: 'Antigravity CLI',
      hint: 'Run in a terminal (writes ~/.gemini/config/mcp_config.json)',
      language: 'shell',
      text: `agy mcp add --type http -H "Authorization: ${authHeader}" ${MCP_SERVER_NAME} ${url}`,
    },
    {
      id: 'antigravity-desktop',
      label: 'Antigravity Desktop',
      hint: '~/.gemini/config/mcp_config.json (Agent panel → MCP Servers → View raw config)',
      language: 'json',
      text: json({ mcpServers: { [MCP_SERVER_NAME]: { serverUrl: url, headers: { Authorization: authHeader } } } }),
    },
  ];
}

export type McpStatusTone = 'off' | 'ok' | 'waiting' | 'error';

/** One-line status for the panel header. */
export function describeStatus(status: McpServerStatus | null): { tone: McpStatusTone; text: string } {
  if (!status) return { tone: 'off', text: 'Loading…' };
  if (status.error) return { tone: 'error', text: status.error };
  if (!status.enabled) return { tone: 'off', text: 'Off' };
  if (!status.running) return { tone: 'waiting', text: 'Starting…' };
  if (!status.ready) return { tone: 'waiting', text: `Listening on ${status.url}, waiting for tools` };
  const clients = status.client_count ?? 0;
  return {
    tone: 'ok',
    text:
      `Listening on ${status.url} · ${status.tool_count} tool${status.tool_count === 1 ? '' : 's'}` +
      (clients > 0 ? ` · ${clients} client${clients === 1 ? '' : 's'} connected` : ''),
  };
}

/** Mirrors `ActivityEntry` in `src-tauri/src/mcp/activity.rs`. */
export interface McpActivityEntry {
  at: string;
  client: string | null;
  tool: string;
  ok: boolean;
  elapsed_ms: number;
  error: string | null;
}

/** `14:03:07` in local time, or the raw value when unparseable. */
export function formatActivityTime(at: string, timeZone?: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleTimeString('en-GB', { hour12: false, timeZone });
}

/** `850 ms`, `1.2 s`, `2 m 05 s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes} m ${String(seconds).padStart(2, '0')} s`;
}

export type McpToolAvailability = 'on' | 'off' | 'asks';

/** Whether a tool of this tier is offered to clients under the current permissions. */
export function toolAvailability(
  tier: string,
  permissions: Pick<McpServerStatus, 'allow_write' | 'allow_destructive'> | null
): McpToolAvailability {
  if (tier === 'write') return permissions?.allow_write ? 'on' : 'off';
  if (tier === 'destructive') return permissions?.allow_destructive ? 'asks' : 'off';
  return 'on';
}
