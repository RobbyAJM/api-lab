/**
 * "Copy diagnostics" report: a redacted Markdown summary of the app, system, server,
 * session and recent errors, optionally headed by the failure that triggered it.
 *
 * `buildDiagnosticsReport` is pure; data collection lives in `diagnosticsCollector.ts`.
 */

import { redactText, redactUrl } from './redact.ts';
import type { ApiErrorSnapshot } from './errorToasts.ts';

export type DiagnosticsTrigger =
  | { kind: 'api'; error: ApiErrorSnapshot; count?: number }
  | { kind: 'crash'; name: string; message: string; stack?: string; componentStack?: string }
  | { kind: 'server'; serverUrl: string; message: string };

/** Trigger for the crash screen. Accepts anything thrown. */
export function crashTrigger(error: unknown, componentStack?: string | null): DiagnosticsTrigger {
  if (error instanceof Error) {
    return {
      kind: 'crash',
      name: error.name || 'Error',
      message: error.message,
      stack: error.stack,
      componentStack: componentStack ?? undefined,
    };
  }
  return { kind: 'crash', name: 'Thrown value', message: String(error), componentStack: componentStack ?? undefined };
}

export interface ServerFailureInfo {
  message: string;
  method?: string;
  path?: string;
  timestamp?: string;
}

/**
 * Trigger for the Backend Server Unavailable card: the latest manual retry result wins,
 * otherwise the last request that could not reach the server.
 */
export function serverTrigger(
  serverUrl: string,
  retryMessage?: string | null,
  lastFailure?: ServerFailureInfo | null
): DiagnosticsTrigger {
  let message = retryMessage?.trim() || '';
  if (!message && lastFailure) {
    const where = lastFailure.method && lastFailure.path ? ` (${lastFailure.method} ${lastFailure.path})` : '';
    const when = lastFailure.timestamp ? ` at ${lastFailure.timestamp}` : '';
    message = `${lastFailure.message}${where}${when}`;
  }
  return { kind: 'server', serverUrl, message: message || 'Server unreachable' };
}

export interface DiagnosticsSystemInfo {
  os?: string;
  osFamily?: string;
  arch?: string;
  webviewVersion?: string;
  tauriVersion?: string;
  userAgent?: string;
  language?: string;
  timeZone?: string;
  devicePixelRatio?: number;
}

export interface DiagnosticsInput {
  generatedAt: string;
  trigger?: DiagnosticsTrigger;
  app: { clientVersion?: string; serverVersion?: string; verbose?: boolean; runtime: 'desktop' | 'web' };
  system?: DiagnosticsSystemInfo;
  server?: { url: string; backendUnavailable: boolean };
  session?: {
    signedIn: boolean;
    userId?: string;
    workspaceId?: string;
    workspaceRole?: string;
    openEndpoints: number;
    openWorkflows: number;
    activeView?: string;
  };
  /** Already filtered to problem lines, oldest first. */
  recentErrors?: string[];
  log?: { dir: string; currentFile?: string };
}

export const MAX_RECENT_ERRORS = 20;
const MAX_STACK_LINES = 25;

/** Keeps only `ERROR` / `WARN` lines from a log tail, newest {@link MAX_RECENT_ERRORS}. */
export function filterProblemLines(lines: string[], max = MAX_RECENT_ERRORS): string[] {
  const problems = lines.filter((line) => /\b(ERROR|WARN)\b/.test(line));
  return problems.slice(Math.max(0, problems.length - max));
}

/** First 8 characters of an identifier, enough to correlate without exposing it whole. */
export function shortId(id: string | undefined | null): string | undefined {
  if (!id) return undefined;
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

const UNAVAILABLE = 'unavailable';

function line(label: string, value: string | undefined): string {
  return `${label.padEnd(9)}${value && value.trim() ? value : UNAVAILABLE}`;
}

function join(parts: Array<string | number | undefined | null | false>, sep = ' · '): string {
  return parts.filter((p) => p !== undefined && p !== null && p !== false && p !== '').join(sep);
}

function trimStack(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  return stack
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(0, MAX_STACK_LINES)
    .join('\n');
}

function triggerSection(trigger: DiagnosticsTrigger): string[] {
  switch (trigger.kind) {
    case 'api': {
      const e = trigger.error;
      const count = trigger.count && trigger.count > 1 ? `×${trigger.count}` : undefined;
      const head = `${e.method} ${redactUrl(e.path)} → ${e.status}${e.statusText ? ` ${e.statusText}` : ''}`;
      const meta = join([`${e.durationMs} ms`, e.requestId && `request ${e.requestId}`, count, e.timestamp], ', ');
      return ['### Trigger: server request failed', `${head} (${meta})`, `"${e.serverMessage ?? e.message}"`];
    }
    case 'crash': {
      const out = ['### Trigger: application crash', `${trigger.name}: ${trigger.message}`];
      const stack = trimStack(trigger.stack);
      if (stack) out.push('Stack:', stack);
      const componentStack = trimStack(trigger.componentStack);
      if (componentStack) out.push('Component stack:', componentStack);
      return out;
    }
    case 'server':
      return ['### Trigger: backend server unavailable', `${redactUrl(trigger.serverUrl)}`, `"${trigger.message}"`];
  }
}

/** Builds the report. Missing sections print `unavailable` instead of failing. */
export function buildDiagnosticsReport(input: DiagnosticsInput): string {
  const out: string[] = [`## API Lab diagnostics — ${input.generatedAt}`];

  if (input.trigger) out.push(...triggerSection(input.trigger));

  out.push(
    '### App',
    line(
      'Client',
      join([
        input.app.clientVersion,
        input.app.serverVersion && `server ${input.app.serverVersion}`,
        input.app.runtime,
        input.app.verbose === undefined ? undefined : `verbose ${input.app.verbose ? 'on' : 'off'}`,
      ])
    )
  );

  const s = input.system;
  out.push(
    '### System',
    line(
      'OS',
      s && join([s.os, s.arch, s.webviewVersion && `WebView ${s.webviewVersion}`, s.tauriVersion && `Tauri ${s.tauriVersion}`])
    ),
    line(
      'Locale',
      s &&
        join([
          s.language,
          s.timeZone,
          s.devicePixelRatio !== undefined && `${Math.round(s.devicePixelRatio * 100)}% scale`,
        ])
    ),
    line('Agent', s?.userAgent)
  );

  out.push(
    '### Server',
    line(
      'URL',
      input.server &&
        join([redactUrl(input.server.url), input.server.backendUnavailable ? 'UNREACHABLE' : 'reachable'])
    )
  );

  const sess = input.session;
  out.push(
    '### Session',
    line(
      'State',
      sess &&
        join([
          sess.signedIn ? 'signed in' : 'signed out',
          sess.userId && `user ${shortId(sess.userId)}`,
          sess.workspaceId && `workspace ${shortId(sess.workspaceId)}`,
          sess.workspaceRole && `role ${sess.workspaceRole}`,
          `${sess.openEndpoints} endpoint tabs`,
          `${sess.openWorkflows} workflow tabs`,
          sess.activeView && `view ${sess.activeView}`,
        ])
    )
  );

  out.push(`### Recent errors (last ${MAX_RECENT_ERRORS} ERROR/WARN lines)`);
  const errors = input.recentErrors ?? [];
  out.push(errors.length > 0 ? errors.join('\n') : 'none');

  out.push(
    '### Logs',
    input.log
      ? join([input.log.dir, input.log.currentFile], input.log.dir.includes('\\') ? '\\' : '/')
      : UNAVAILABLE
  );

  // Fenced so it pastes cleanly into GitHub issues and chat; redacted once more as a whole.
  return redactText(['```text', ...out, '```'].join('\n'));
}

/** Human-readable byte size: `512 B`, `184 KB`, `3.2 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export interface LogFileSummaryInput {
  current_file: string | null;
  files: Array<{ name: string; size_bytes: number }>;
  max_files: number;
}

/** "api-lab.2026-12-05.log · 184 KB · 9 files kept (max 14)". */
export function summarizeLogFiles(info: LogFileSummaryInput): string {
  if (!info.current_file || info.files.length === 0) return 'No log file yet';
  const current = info.files.find((f) => f.name === info.current_file);
  const total = info.files.reduce((sum, f) => sum + f.size_bytes, 0);
  const kept = `${info.files.length} ${info.files.length === 1 ? 'file' : 'files'} kept (max ${info.max_files}, ${formatBytes(total)} total)`;
  return [info.current_file, current ? formatBytes(current.size_bytes) : undefined, kept]
    .filter(Boolean)
    .join(' · ');
}
