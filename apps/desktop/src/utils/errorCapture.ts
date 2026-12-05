/**
 * Global capture of errors nobody handled, so they reach the log file:
 * uncaught errors, unhandled promise rejections, and every `console.error` /
 * `console.warn` call (React and library warnings included).
 *
 * The browser already prints uncaught errors and console calls to DevTools, so these
 * entries are logged with `console: false` to avoid printing them twice.
 */

import type { Logger, ConsoleLike } from './logger.ts';

interface EventTargetLike {
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
}

type MutableConsole = Pick<ConsoleLike, 'error' | 'warn'>;

/** Builds a message + fields from raw console arguments, pulling out the first Error. */
export function describeConsoleArgs(args: unknown[]): {
  message: string;
  fields?: Record<string, unknown>;
} {
  const error = args.find((arg): arg is Error => arg instanceof Error);
  const parts = args
    .filter((arg) => arg !== error)
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .filter((part) => part !== undefined && part !== '');
  const message = (parts.join(' ') || error?.message || 'console call').slice(0, 2_000);
  return error ? { message, fields: { error } } : { message };
}

/** Installs listeners and the console patch. Returns an uninstall function (for tests/HMR). */
export function installGlobalErrorCapture(
  target: EventTargetLike,
  consoleObj: MutableConsole,
  log: Pick<Logger, 'log'>
): () => void {
  const onError = (event: {
    error?: unknown;
    message?: string;
    filename?: string;
    lineno?: number;
    colno?: number;
  }) => {
    const error = event.error ?? event.message;
    const message =
      error instanceof Error ? error.message : String(event.message ?? 'uncaught error');
    const source = event.filename ? `${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0}` : undefined;
    log.log('error', 'window', `uncaught error: ${message}`, { error, source }, { console: false });
  };

  const onRejection = (event: { reason?: unknown }) => {
    const reason = event.reason;
    const message = reason instanceof Error ? reason.message : String(reason);
    log.log('error', 'promise', `unhandled rejection: ${message}`, { error: reason }, { console: false });
  };

  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);

  const originalError = consoleObj.error;
  const originalWarn = consoleObj.warn;
  let forwarding = false;

  const patch = (level: 'error' | 'warn', original: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      original(...args);
      if (forwarding) return;
      forwarding = true;
      try {
        const { message, fields } = describeConsoleArgs(args);
        log.log(level, 'console', message, fields, { console: false });
      } finally {
        forwarding = false;
      }
    };

  consoleObj.error = patch('error', originalError);
  consoleObj.warn = patch('warn', originalWarn);

  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
    consoleObj.error = originalError;
    consoleObj.warn = originalWarn;
  };
}
