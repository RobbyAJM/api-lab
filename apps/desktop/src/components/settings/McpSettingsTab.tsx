import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Eye, EyeOff, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { isTauriRuntime } from '../../utils/appVersion.ts';
import { writeClipboard } from '../../utils/diagnosticsCollector.ts';
import { logger } from '../../utils/logger.ts';
import {
  buildClientSnippets,
  describeStatus,
  formatActivityTime,
  formatDuration,
  maskToken,
  sidecarPath,
  toolAvailability,
  validatePort,
  type McpActivityEntry,
  type McpClientId,
  type McpServerStatus,
  type McpStatusTone,
} from '../../utils/mcpClientConfig.ts';
import {
  buildMcpTools,
  clearMcpActivity,
  getExecutablePath,
  getMcpActivity,
  getMcpStatus,
  getMcpToken,
  rotateMcpToken,
  setMcpEnabled,
  setMcpPermissions,
} from '../../utils/mcpRuntime.ts';

const SECTION_LABEL =
  'px-1 pb-1 mb-2 text-[10px] font-mono tracking-wider uppercase text-zinc-500 font-semibold border-b border-zinc-800/60';
const SECONDARY_BUTTON =
  'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[3px] bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-xs font-medium transition cursor-pointer disabled:opacity-50 disabled:cursor-default';
const ROW = 'flex items-center gap-3 px-3 py-2';
const ROW_LABEL = 'w-20 flex-shrink-0 text-zinc-400';

const TONE_DOT: Record<McpStatusTone, string> = {
  off: 'bg-zinc-600',
  ok: 'bg-emerald-400',
  waiting: 'bg-amber-400',
  error: 'bg-rose-400',
};

const TIER_LABEL: Record<string, string> = {
  read: 'read',
  execute: 'execute',
  write: 'write',
  destructive: 'delete',
  ui: 'ui',
};

/** Settings → MCP: run the local MCP server, manage its token, and copy client configs. */
export const McpSettingsTab: React.FC = () => {
  const desktop = isTauriRuntime();
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [portInput, setPortInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [exePath, setExePath] = useState<string | null>(null);
  const [client, setClient] = useState<McpClientId>('claude-code');
  const [copied, setCopied] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [activity, setActivity] = useState<McpActivityEntry[]>([]);

  const tools = useMemo(() => buildMcpTools(), []);
  // Bumped by every change: a status poll that started before one must not restore old values.
  const statusGeneration = useRef(0);
  const busyRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!desktop) return;
    const generation = statusGeneration.current;
    try {
      const [next, calls] = await Promise.all([getMcpStatus(), getMcpActivity(50)]);
      setActivity(calls);
      if (generation !== statusGeneration.current) return;
      setStatus(next);
      setPortInput((current) => current || String(next.port));
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    void refresh();
    void getExecutablePath().then(setExePath);
    void getMcpToken()
      .then(setToken)
      .catch((error) => logger.error('mcp', 'could not read the MCP token', { error }));
    // Pick up "ready" once the webview registers its tools, and start/stop transitions.
    const timer = window.setInterval(() => void refresh(), 2_000);
    return () => window.clearInterval(timer);
  }, [desktop, refresh]);

  const portError = portInput ? validatePort(portInput) : null;

  const apply = async (enabled: boolean, port?: number) => {
    if (busyRef.current) return;
    busyRef.current = true;
    statusGeneration.current++;
    setBusy(true);
    setActionError(null);
    try {
      const next = await setMcpEnabled(enabled, port);
      statusGeneration.current++;
      setStatus(next);
      setPortInput(String(next.port));
      if (enabled && !token) setToken(await getMcpToken());
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const applyPermissions = async (allowWrite: boolean, allowDestructive: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    statusGeneration.current++;
    setBusy(true);
    setActionError(null);
    try {
      const next = await setMcpPermissions(allowWrite, allowDestructive);
      statusGeneration.current++;
      setStatus(next);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleRotate = async () => {
    if (!confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    setConfirmRotate(false);
    try {
      setToken(await rotateMcpToken());
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const copy = async (key: string, text: string) => {
    try {
      await writeClipboard(text);
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1_800);
    } catch (error) {
      logger.error('mcp', 'could not copy to the clipboard', { error });
    }
  };

  if (!desktop) {
    return (
      <p className="text-xs text-zinc-400">
        The MCP server runs inside the API Lab desktop app. Open the desktop app to turn it on.
      </p>
    );
  }

  const summary = describeStatus(status);
  const url = status?.url ?? '';
  const snippets = token ? buildClientSnippets({ url, token, sidecar: sidecarPath(exePath) }) : [];
  const snippet = snippets.find((s) => s.id === client) ?? null;
  const portChanged = !!status && !portError && portInput.trim() !== '' && Number(portInput) !== status.port;

  return (
    <div className="space-y-6 text-xs">
      {/* Server */}
      <section>
        <div className={SECTION_LABEL}>Server</div>
        <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded bg-zinc-900/40">
          <div className={ROW}>
            <span className={ROW_LABEL}>Status</span>
            <span className="flex-1 min-w-0 flex items-center gap-2" role="status">
              <span className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${TONE_DOT[summary.tone]}`} aria-hidden />
              <span className={`truncate font-mono ${summary.tone === 'error' ? 'text-rose-300' : 'text-zinc-200'}`}>
                {summary.text}
              </span>
            </span>
            <button
              type="button"
              onClick={() => void refresh()}
              aria-label="Refresh MCP status"
              title="Refresh"
              className="p-1 rounded-[3px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer"
            >
              <RefreshCw size={12} />
            </button>
          </div>

          <label className="flex items-start gap-3 px-3 py-2 cursor-pointer">
            <span className={ROW_LABEL}>Enabled</span>
            <input
              type="checkbox"
              checked={!!status?.enabled}
              disabled={busy || !status}
              onChange={(e) => void apply(e.target.checked)}
              className="mt-0.5 rounded border-zinc-700 bg-zinc-900 text-blue-600 focus:ring-0 focus:ring-offset-0"
            />
            <span className="space-y-0.5">
              <span className="block text-zinc-200">Run the MCP server while API Lab is open</span>
              <span className="block text-[11px] text-zinc-500">
                Listens on 127.0.0.1 only and needs the access token below. Tools act as you, in your active
                workspace and environment.
              </span>
            </span>
          </label>

          <div className={ROW}>
            <label htmlFor="mcp-port" className={ROW_LABEL}>
              Port
            </label>
            <input
              id="mcp-port"
              inputMode="numeric"
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && portChanged && !busy) void apply(!!status?.enabled, Number(portInput));
              }}
              aria-invalid={!!portError}
              className="w-24 h-7 px-2 rounded-[3px] bg-zinc-950 border border-zinc-700 focus:border-blue-500 outline-none font-mono text-zinc-200 tabular-nums"
            />
            <span className="flex-1 min-w-0 text-[11px] text-rose-300 truncate">{portError}</span>
            <button
              type="button"
              disabled={!portChanged || busy}
              onClick={() => void apply(!!status?.enabled, Number(portInput))}
              className={SECONDARY_BUTTON}
            >
              Apply
            </button>
          </div>

          <div className={ROW}>
            <span className={ROW_LABEL}>Endpoint</span>
            <span className="flex-1 min-w-0 font-mono text-zinc-200 truncate select-text">{url || '—'}</span>
            <button type="button" disabled={!url} onClick={() => void copy('url', url)} className={SECONDARY_BUTTON}>
              {copied === 'url' ? <Check size={12} /> : <Copy size={12} />}
              {copied === 'url' ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
        {actionError && <p className="mt-2 px-1 text-rose-300">{actionError}</p>}
      </section>

      {/* Access token */}
      <section>
        <div className={SECTION_LABEL}>Access token</div>
        <div className={`${ROW} border border-zinc-800/80 rounded bg-zinc-900/40`}>
          <span className={ROW_LABEL}>Token</span>
          <span className="flex-1 min-w-0 font-mono text-zinc-200 truncate select-text">
            {token ? (showToken ? token : maskToken(token)) : 'Created when you turn the server on'}
          </span>
          <button
            type="button"
            disabled={!token}
            onClick={() => setShowToken((v) => !v)}
            aria-label={showToken ? 'Hide token' : 'Show token'}
            title={showToken ? 'Hide' : 'Show'}
            className="p-1 rounded-[3px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer disabled:opacity-50"
          >
            {showToken ? <EyeOff size={12} /> : <Eye size={12} />}
          </button>
          <button type="button" disabled={!token} onClick={() => token && void copy('token', token)} className={SECONDARY_BUTTON}>
            {copied === 'token' ? <Check size={12} /> : <Copy size={12} />}
            {copied === 'token' ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            disabled={!token}
            onClick={() => void handleRotate()}
            onBlur={() => setConfirmRotate(false)}
            className={SECONDARY_BUTTON}
          >
            <RotateCcw size={12} />
            {confirmRotate ? 'Confirm rotate' : 'Rotate'}
          </button>
        </div>
        <p className="mt-2 px-1 text-[11px] text-zinc-500">
          Anyone with this token can use API Lab as you while the app is open. Rotating it disconnects every
          configured client until you update their config.
        </p>
      </section>

      {/* Permissions */}
      <section>
        <div className={SECTION_LABEL}>Permissions</div>
        <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded bg-zinc-900/40">
          <label className="flex items-start gap-3 px-3 py-2 cursor-pointer">
            <span className={ROW_LABEL}>Write</span>
            <input
              type="checkbox"
              checked={!!status?.allow_write}
              disabled={busy || !status}
              onChange={(e) => void applyPermissions(e.target.checked, !!status?.allow_destructive)}
              className="mt-0.5 rounded border-zinc-700 bg-zinc-900 text-blue-600 focus:ring-0 focus:ring-offset-0"
            />
            <span className="space-y-0.5">
              <span className="block text-zinc-200">Allow write tools</span>
              <span className="block text-[11px] text-zinc-500">
                Clients can create and change collections, folders, endpoints, environments and variables, and run
                Swagger and reflection syncs. Read and send tools are always on.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 px-3 py-2 cursor-pointer">
            <span className={ROW_LABEL}>Delete</span>
            <input
              type="checkbox"
              checked={!!status?.allow_destructive}
              disabled={busy || !status}
              onChange={(e) => void applyPermissions(!!status?.allow_write, e.target.checked)}
              className="mt-0.5 rounded border-zinc-700 bg-zinc-900 text-blue-600 focus:ring-0 focus:ring-offset-0"
            />
            <span className="space-y-0.5">
              <span className="block text-zinc-200">Allow delete tools, with confirmation</span>
              <span className="block text-[11px] text-zinc-500">
                Every delete, and every sync that would remove endpoints, waits for you to click Allow in API Lab.
                No answer within 2 minutes counts as Deny.
              </span>
            </span>
          </label>
        </div>
        <p className="mt-2 px-1 text-[11px] text-zinc-500">
          Turned-off tools are hidden from clients. Some clients only see the change after reconnecting.
        </p>
      </section>

      {/* Connect a client */}
      <section>
        <div className={SECTION_LABEL}>Connect a client</div>
        {snippets.length === 0 ? (
          <p className="px-1 text-zinc-400">Turn the server on to get a ready-to-paste configuration.</p>
        ) : (
          <div className="border border-zinc-800/80 rounded bg-zinc-900/40">
            <div role="tablist" aria-label="MCP client" className="flex overflow-x-auto border-b border-zinc-800/80">
              {snippets.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  aria-selected={s.id === client}
                  onClick={() => setClient(s.id)}
                  className={`h-8 px-3 shrink-0 whitespace-nowrap text-xs border-b-2 transition cursor-pointer ${
                    s.id === client
                      ? 'border-blue-500 text-zinc-100'
                      : 'border-transparent text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
            {snippet && (
              <div className="p-3 space-y-2">
                <div className="flex items-center gap-3">
                  <span className="flex-1 text-zinc-400">{snippet.hint}</span>
                  <button type="button" onClick={() => void copy('snippet', snippet.text)} className={SECONDARY_BUTTON}>
                    {copied === 'snippet' ? <Check size={12} /> : <Copy size={12} />}
                    {copied === 'snippet' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                {/* Scrolls as one viewer, never per line. */}
                <pre className="m-0 max-h-60 overflow-auto rounded border border-zinc-800/80 bg-zinc-950 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-zinc-300 whitespace-pre select-text">
                  {showToken ? snippet.text : snippet.text.split(token ?? '').join(maskToken(token ?? ''))}
                </pre>
                {client === 'claude-desktop' && (
                  <p className="text-[11px] text-zinc-500">
                    The sidecar reads the port and token from <span className="font-mono">{status?.config_dir}</span>, so
                    this config never needs updating.
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Activity */}
      <section>
        <div className={`${SECTION_LABEL} flex items-center`}>
          <span className="flex-1">Activity · last {activity.length}</span>
          <button
            type="button"
            disabled={activity.length === 0}
            onClick={() => void clearMcpActivity().then(() => setActivity([]))}
            aria-label="Clear MCP activity"
            title="Clear"
            className="p-0.5 rounded-[3px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition cursor-pointer disabled:opacity-40 disabled:cursor-default"
          >
            <Trash2 size={11} />
          </button>
        </div>
        {activity.length === 0 ? (
          <p className="px-1 text-zinc-500">No tool calls yet. Calls from MCP clients appear here while the app runs.</p>
        ) : (
          <div className="max-h-72 overflow-auto border border-zinc-800/80 rounded bg-zinc-900/40">
            <table className="w-full text-left font-mono text-[11px]">
              <thead className="sticky top-0 bg-zinc-900 text-[10px] uppercase tracking-wider text-zinc-500">
                <tr>
                  <th className="px-3 py-1.5 font-semibold">Time</th>
                  <th className="px-3 py-1.5 font-semibold">Client</th>
                  <th className="px-3 py-1.5 font-semibold">Tool</th>
                  <th className="px-3 py-1.5 font-semibold text-right">Took</th>
                  <th className="px-3 py-1.5 font-semibold w-full">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {activity.map((entry, index) => (
                  <tr key={`${entry.at}-${index}`} className="align-top">
                    <td className="px-3 py-1.5 text-zinc-500 tabular-nums whitespace-nowrap">{formatActivityTime(entry.at)}</td>
                    <td className="px-3 py-1.5 text-zinc-400 whitespace-nowrap">{entry.client ?? '—'}</td>
                    <td className="px-3 py-1.5 text-zinc-200 whitespace-nowrap">{entry.tool}</td>
                    <td className="px-3 py-1.5 text-zinc-500 tabular-nums text-right whitespace-nowrap">
                      {formatDuration(entry.elapsed_ms)}
                    </td>
                    <td className={`px-3 py-1.5 break-words ${entry.ok ? 'text-emerald-400' : 'text-rose-300'}`}>
                      {entry.ok ? 'ok' : entry.error ?? 'error'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Tools */}
      <section>
        <div className={SECTION_LABEL}>Tools · {tools.length}</div>
        <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded bg-zinc-900/40">
          {tools.map((tool) => {
            const availability = toolAvailability(tool.tier, status);
            return (
              <div key={tool.name} className="flex items-baseline gap-3 px-3 py-2">
                <span className={`w-52 flex-shrink-0 font-mono ${availability === 'off' ? 'text-zinc-500' : 'text-zinc-200'}`}>
                  {tool.name}
                </span>
                <span className="w-14 flex-shrink-0 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                  {TIER_LABEL[tool.tier]}
                </span>
                <span className="w-10 flex-shrink-0 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                  {availability === 'on' ? '' : availability}
                </span>
                <span className="flex-1 min-w-0 text-zinc-400">{tool.description}</span>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
};
