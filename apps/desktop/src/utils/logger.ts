/**
 * Frontend logger. Every entry goes to two places:
 *  1. the DevTools console, through the *original* console functions (so the
 *     `console.error` patch in `errorCapture.ts` never sees our own output), and
 *  2. the desktop log file, batched through the `log_frontend` Tauri command.
 *
 * The core is `createLogger(deps)`, which is pure and unit-tested; `logger` is the
 * app-wide instance, wired to Tauri in `loggerRuntime.ts`.
 */

import { redactText, redactValue } from './redact.ts';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface LogEntry {
  level: LogLevel;
  scope: string;
  message: string;
  /** Serialized + redacted fields (what is written to the file). */
  fields?: Record<string, unknown>;
  /** ISO timestamp. */
  ts: string;
  source: 'web' | 'rust';
}

/** Shape sent to the `log_frontend` command. */
export interface WireEntry {
  level: LogLevel;
  scope: string;
  message: string;
  fields?: Record<string, unknown>;
  ts: string;
}

/** Shape of `log://entry` events emitted by the Rust forwarding layer. */
export interface ForwardedRustEntry {
  level: string;
  target: string;
  message: string;
  fields?: Record<string, unknown>;
}

export interface ConsoleLike {
  error: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}

export interface LogOptions {
  /** Print to the DevTools console (default true). False when the browser already printed it. */
  console?: boolean;
}

export interface LoggerDeps {
  console: ConsoleLike;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  flushIntervalMs?: number;
  ringSize?: number;
  maxPending?: number;
  rateLimit?: { max: number; windowMs: number };
}

export type LogSink = (entries: WireEntry[]) => Promise<void> | void;

export interface Logger {
  error: (scope: string, message: string, fields?: Record<string, unknown>, opts?: LogOptions) => void;
  warn: (scope: string, message: string, fields?: Record<string, unknown>, opts?: LogOptions) => void;
  info: (scope: string, message: string, fields?: Record<string, unknown>, opts?: LogOptions) => void;
  debug: (scope: string, message: string, fields?: Record<string, unknown>, opts?: LogOptions) => void;
  log: (
    level: LogLevel,
    scope: string,
    message: string,
    fields?: Record<string, unknown>,
    opts?: LogOptions
  ) => void;
  /** Prints an entry forwarded from Rust (already in the file, so not sent back). */
  printForwarded: (entry: ForwardedRustEntry) => void;
  /** Sends everything pending to the sink. */
  flush: () => Promise<void>;
  setSink: (sink: LogSink | null) => void;
  /** When false (default) debug entries go to the console only, not the file. */
  setVerbose: (verbose: boolean) => void;
  isVerbose: () => boolean;
  /** Most recent entries (web + rust), oldest first. Used to replay into DevTools. */
  recent: () => LogEntry[];
}

const MAX_STACK_LINES = 30;
const MAX_STRING = 2_000;
const MAX_DEPTH = 6;

function truncate(text: string, max = MAX_STRING): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

/**
 * Turns anything thrown into a plain, JSON-safe object: name, message, trimmed stack,
 * extra own properties (e.g. ApiError status/path) and the `cause` chain.
 */
export function serializeError(error: unknown, depth = 0): Record<string, unknown> {
  if (depth > 5) return { message: '[cause chain truncated]' };
  if (error instanceof Error) {
    const out: Record<string, unknown> = {
      name: error.name,
      message: truncate(error.message),
    };
    if (error.stack) {
      out.stack = error.stack.split('\n').slice(0, MAX_STACK_LINES).join('\n');
    }
    for (const key of Object.keys(error)) {
      if (key === 'cause' || key in out) continue;
      out[key] = toSerializable((error as unknown as Record<string, unknown>)[key], depth + 1);
    }
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined) out.cause = serializeError(cause, depth + 1);
    return out;
  }
  if (typeof error === 'string') return { message: truncate(error) };
  if (error && typeof error === 'object') {
    const value = toSerializable(error, depth + 1);
    const message =
      typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : safeStringify(value);
    return { message: truncate(message), value };
  }
  return { message: String(error) };
}

/** JSON-safe copy: Errors serialized, functions dropped, cycles and depth bounded. */
export function toSerializable(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) return serializeError(value, depth);
  switch (typeof value) {
    case 'string':
      return truncate(value);
    case 'number':
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }
  if (depth > MAX_DEPTH) return '[depth limit]';
  const obj = value as object;
  if (seen.has(obj)) return '[circular]';
  seen.add(obj);
  if (Array.isArray(obj)) {
    return obj.slice(0, 50).map((item) => toSerializable(item, depth + 1, seen));
  }
  if (obj instanceof Date) return obj.toISOString();
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(obj).slice(0, 50)) {
    const serialized = toSerializable(inner, depth + 1, seen);
    if (serialized !== undefined) out[key] = serialized;
  }
  return out;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Serialized + redacted copy of user-supplied fields; `undefined` when empty. */
export function prepareFields(
  fields: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  const serialized = toSerializable(fields) as Record<string, unknown>;
  if (!serialized || Object.keys(serialized).length === 0) return undefined;
  return redactValue(serialized) as Record<string, unknown>;
}

const CONSOLE_METHOD: Record<LogLevel, keyof ConsoleLike> = {
  error: 'error',
  warn: 'warn',
  info: 'info',
  debug: 'debug',
};

export function normalizeRustLevel(level: string): LogLevel {
  const lower = level.toLowerCase();
  if (lower === 'error' || lower === 'warn' || lower === 'info') return lower;
  return 'debug';
}

export function createLogger(deps: LoggerDeps): Logger {
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = deps.cancel ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const flushIntervalMs = deps.flushIntervalMs ?? 1_000;
  const ringSize = deps.ringSize ?? 200;
  const maxPending = deps.maxPending ?? 500;
  const rateLimit = deps.rateLimit ?? { max: 20, windowMs: 60_000 };

  let sink: LogSink | null = null;
  let verbose = false;
  let pending: WireEntry[] = [];
  let timer: unknown = null;
  let sinkFailed = false;
  const ring: LogEntry[] = [];
  const windows = new Map<string, { start: number; count: number; suppressed: number }>();

  function remember(entry: LogEntry) {
    ring.push(entry);
    if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
  }

  function enqueue(entry: WireEntry) {
    if (entry.level === 'debug' && !verbose) return;
    pending.push(entry);
    if (pending.length > maxPending) pending.splice(0, pending.length - maxPending);
    if (!sink) return;
    if (entry.level === 'error') {
      void flush();
    } else if (timer === null) {
      timer = schedule(() => {
        timer = null;
        void flush();
      }, flushIntervalMs);
    }
  }

  async function flush(): Promise<void> {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    if (!sink || pending.length === 0) return;
    const batch = pending;
    pending = [];
    try {
      await sink(batch);
      sinkFailed = false;
    } catch (error) {
      if (!sinkFailed) {
        sinkFailed = true;
        deps.console.warn('[api-lab:logger] could not write to the log file', error);
      }
    }
  }

  /** Returns false when the entry should be dropped; may emit a "repeated" summary. */
  function admit(level: LogLevel, scope: string, message: string): boolean {
    const key = `${level}|${scope}|${message}`;
    const t = now();
    let w = windows.get(key);
    if (!w || t - w.start >= rateLimit.windowMs) {
      if (w && w.suppressed > 0) {
        emit(level, scope, `${message} (repeated ${w.suppressed} more times in the last minute)`, undefined, {}, true);
      }
      w = { start: t, count: 0, suppressed: 0 };
      windows.set(key, w);
      if (windows.size > 500) {
        const oldest = windows.keys().next().value;
        if (oldest !== undefined) windows.delete(oldest);
      }
    }
    w.count += 1;
    if (w.count > rateLimit.max) {
      w.suppressed += 1;
      return false;
    }
    return true;
  }

  function emit(
    level: LogLevel,
    scope: string,
    message: string,
    fields: Record<string, unknown> | undefined,
    opts: LogOptions,
    bypassRateLimit = false
  ) {
    if (!bypassRateLimit && !admit(level, scope, message)) return;
    const ts = new Date(now()).toISOString();
    const prepared = prepareFields(fields);
    const safeMessage = redactText(message);

    if (opts.console !== false) {
      const prefix = `[api-lab:${scope}] ${safeMessage}`;
      // Pass original Error objects so DevTools renders clickable stacks.
      const consoleFields = fields && Object.keys(fields).length > 0 ? redactConsoleFields(fields) : undefined;
      if (consoleFields === undefined) deps.console[CONSOLE_METHOD[level]](prefix);
      else deps.console[CONSOLE_METHOD[level]](prefix, consoleFields);
    }

    remember({ level, scope, message: safeMessage, fields: prepared, ts, source: 'web' });
    enqueue({ level, scope, message: safeMessage, fields: prepared, ts });
  }

  /** Keeps Error instances (for stacks) but redacts everything else. */
  function redactConsoleFields(fields: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const prepared = prepareFields(fields) ?? {};
    for (const [key, value] of Object.entries(fields)) {
      out[key] = value instanceof Error ? value : prepared[key];
    }
    return out;
  }

  const log: Logger['log'] = (level, scope, message, fields, opts = {}) => {
    try {
      emit(level, scope, message, fields, opts);
    } catch (error) {
      // Logging must never break the caller.
      deps.console.warn('[api-lab:logger] failed to log entry', error);
    }
  };

  return {
    log,
    error: (scope, message, fields, opts) => log('error', scope, message, fields, opts),
    warn: (scope, message, fields, opts) => log('warn', scope, message, fields, opts),
    info: (scope, message, fields, opts) => log('info', scope, message, fields, opts),
    debug: (scope, message, fields, opts) => log('debug', scope, message, fields, opts),
    printForwarded(entry) {
      const level = normalizeRustLevel(entry.level);
      const fields = entry.fields && Object.keys(entry.fields).length > 0 ? entry.fields : undefined;
      const prefix = `[api-lab:rust:${entry.target}] ${entry.message}`;
      if (fields) deps.console[CONSOLE_METHOD[level]](prefix, fields);
      else deps.console[CONSOLE_METHOD[level]](prefix);
      remember({
        level,
        scope: `rust:${entry.target}`,
        message: entry.message,
        fields,
        ts: new Date(now()).toISOString(),
        source: 'rust',
      });
    },
    flush,
    setSink(next) {
      sink = next;
      if (sink && pending.length > 0) void flush();
    },
    setVerbose(next) {
      verbose = next;
    },
    isVerbose: () => verbose,
    recent: () => ring.slice(),
  };
}

/** Original console functions, captured before `errorCapture.ts` patches them. */
export function captureConsole(target: ConsoleLike): ConsoleLike {
  return {
    error: target.error.bind(target),
    warn: target.warn.bind(target),
    info: target.info.bind(target),
    debug: target.debug.bind(target),
  };
}

/** App-wide logger. Console-only until `initDesktopLogging()` attaches the Tauri sink. */
export const logger: Logger = createLogger({ console: captureConsole(globalThis.console) });
