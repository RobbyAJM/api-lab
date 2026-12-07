/**
 * Structured errors and logging for requests to the API Lab server.
 *
 * `executeApiRequest` is the dependency-injected core of `apiRequest` in
 * `src/api/client.ts`, so it can be tested without a browser or a server.
 */

import type { Logger } from './logger.ts';
import { redactUrl } from './redact.ts';

export type ApiErrorKind = 'http' | 'network';

export interface ApiErrorInit {
  kind: ApiErrorKind;
  method: string;
  /** Request path, query redacted. */
  path: string;
  /** HTTP status; 0 when the server could not be reached. */
  status: number;
  statusText: string;
  /** The server's `error` message, when it sent one. */
  serverMessage?: string;
  /** Optional machine-readable error code sent by the server (e.g. `TWO_FACTOR_REQUIRED`). */
  serverCode?: string;
  /** `x-request-id` response header, when present. */
  requestId?: string;
  durationMs: number;
  /** ISO timestamp of when the request finished. */
  timestamp: string;
  message: string;
  cause?: unknown;
  /** The request was made with `{ silent: true }`: the failure is expected. */
  silent?: boolean;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly statusText: string;
  readonly serverMessage?: string;
  readonly serverCode?: string;
  readonly requestId?: string;
  readonly durationMs: number;
  readonly timestamp: string;
  readonly silent: boolean;

  constructor(init: ApiErrorInit) {
    super(init.message);
    if (init.cause !== undefined) {
      // `ErrorOptions.cause` needs lib ES2022; define it the same way the runtime would.
      Object.defineProperty(this, 'cause', {
        value: init.cause,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
    this.name = 'ApiError';
    this.kind = init.kind;
    this.method = init.method;
    this.path = init.path;
    this.status = init.status;
    this.statusText = init.statusText;
    this.serverMessage = init.serverMessage;
    this.serverCode = init.serverCode;
    this.requestId = init.requestId;
    this.durationMs = init.durationMs;
    this.timestamp = init.timestamp;
    this.silent = init.silent ?? false;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/** Fields describing a failed request, for logs and diagnostics. */
export function apiErrorFields(error: ApiError): Record<string, unknown> {
  return {
    method: error.method,
    path: error.path,
    status: error.status,
    statusText: error.statusText || undefined,
    serverMessage: error.serverMessage,
    requestId: error.requestId,
    durationMs: error.durationMs,
    kind: error.kind,
  };
}

/**
 * True when a failure deserves an error toast: an HTTP error from a non-silent request
 * that is not a 401 (an expired or missing session is handled by the login flow).
 * Network failures are left to the Backend Server Unavailable card.
 */
export function shouldToastApiError(error: unknown): error is ApiError {
  return (
    isApiError(error) &&
    error.kind === 'http' &&
    !error.silent &&
    error.status !== 401 &&
    error.serverCode !== 'TWO_FACTOR_REQUIRED'
  );
}

/**
 * Query/mutation `meta` opt-out: `meta: { errorToast: false }` marks a query or mutation
 * whose component shows its own error (e.g. inline under a form field).
 */
export function errorToastAllowed(meta: unknown): boolean {
  return !(meta && typeof meta === 'object' && (meta as { errorToast?: unknown }).errorToast === false);
}

/**
 * Wraps `dispatch` so each toastable error is reported once, even when it reaches
 * several handlers (a mutation's cache handler and then `unhandledrejection`).
 * Returns true when `dispatch` was called.
 */
export function createApiErrorNotifier(
  dispatch: (error: ApiError) => void
): (error: unknown) => boolean {
  const seen = new WeakSet<ApiError>();
  return (error) => {
    if (!shouldToastApiError(error) || seen.has(error)) return false;
    seen.add(error);
    dispatch(error);
    return true;
  };
}

/** Level used to log a failed response: 5xx are errors, 4xx are warnings. */
export function levelForStatus(status: number): 'error' | 'warn' {
  return status === 0 || status >= 500 ? 'error' : 'warn';
}

export interface ApiRequestOptions extends RequestInit {
  /**
   * Expected failures (probes, optional lookups): logged at debug level and never
   * toasted, even when nothing catches them.
   */
  silent?: boolean;
}

export interface ApiRequestDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  baseUrl: string;
  token: string | null;
  logger: Pick<Logger, 'log' | 'debug'>;
  now?: () => number;
  onBackendStatus?: (unavailable: boolean) => void;
}

async function readServerErrorBody(
  response: Response
): Promise<{ message?: string; code?: string }> {
  try {
    const body = await response.json();
    if (body && typeof body === 'object') {
      const rec = body as { error?: unknown; message?: unknown; code?: unknown };
      const rawMsg = rec.error ?? rec.message;
      const message =
        typeof rawMsg === 'string' && rawMsg.trim() ? rawMsg.slice(0, 500) : undefined;
      const code =
        typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim().slice(0, 100) : undefined;
      return { message, code };
    }
  } catch {
    // Not JSON — fall back to the status line.
  }
  return {};
}

export async function executeApiRequest<T>(
  path: string,
  options: ApiRequestOptions,
  deps: ApiRequestDeps
): Promise<T> {
  const now = deps.now ?? (() => Date.now());
  const { silent = false, ...init } = options;
  const method = (init.method ?? 'GET').toUpperCase();
  const safePath = redactUrl(path);

  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'application/json');
  if (deps.token) headers.set('Authorization', `Bearer ${deps.token}`);

  const started = now();
  let response: Response;
  try {
    response = await deps.fetch(`${deps.baseUrl}${path}`, { ...init, headers });
  } catch (cause) {
    const durationMs = Math.round(now() - started);
    deps.onBackendStatus?.(true);
    const error = new ApiError({
      kind: 'network',
      method,
      path: safePath,
      status: 0,
      statusText: '',
      durationMs,
      timestamp: new Date(now()).toISOString(),
      // Keep the original message ("Failed to fetch") so existing UI text is unchanged.
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
      silent,
    });
    deps.logger.log(silent ? 'debug' : 'error', 'api', `server unreachable: ${method} ${safePath}`, {
      ...apiErrorFields(error),
      error: cause,
    });
    throw error;
  }

  deps.onBackendStatus?.(false);
  const durationMs = Math.round(now() - started);
  const requestId = response.headers.get('x-request-id') ?? undefined;

  if (!response.ok) {
    const { message: serverMessage, code: serverCode } = await readServerErrorBody(response);
    const error = new ApiError({
      kind: 'http',
      method,
      path: safePath,
      status: response.status,
      statusText: response.statusText,
      serverMessage,
      serverCode,
      requestId,
      durationMs,
      timestamp: new Date(now()).toISOString(),
      message: serverMessage ?? `Request failed: ${response.status} ${response.statusText}`,
      silent,
    });
    deps.logger.log(
      silent ? 'debug' : levelForStatus(response.status),
      'api',
      `request failed: ${method} ${safePath} → ${response.status}`,
      apiErrorFields(error)
    );
    throw error;
  }

  deps.logger.debug('api', `${method} ${safePath} → ${response.status}`, {
    status: response.status,
    durationMs,
    requestId,
  });

  try {
    return (await response.json()) as T;
  } catch (cause) {
    deps.logger.log('error', 'api', `invalid JSON response: ${method} ${safePath}`, {
      status: response.status,
      durationMs,
      requestId,
      error: cause,
    });
    throw cause;
  }
}
