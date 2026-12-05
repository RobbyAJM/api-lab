import {
  getApiBaseUrl,
  getServerUrl,
  setServerUrl,
  resetServerUrl,
  getWsBaseUrl,
  DEFAULT_SERVER_URL,
  testServerConnection,
  normalizeServerUrl,
  type ServerConnectionTestResult,
} from '../utils/serverConfig';
import {
  ApiError,
  executeApiRequest,
  isApiError,
  type ApiRequestOptions,
} from '../utils/apiError.ts';
import { logger } from '../utils/logger.ts';
import type { ServerFailureInfo } from '../utils/diagnostics.ts';

export { ApiError, isApiError, type ApiRequestOptions };

export {
  getServerUrl,
  setServerUrl,
  resetServerUrl,
  getApiBaseUrl,
  getWsBaseUrl,
  DEFAULT_SERVER_URL,
  testServerConnection,
  normalizeServerUrl,
  type ServerConnectionTestResult,
};

export function getAuthToken(): string | null {
  return localStorage.getItem('api_lab_token');
}

export function setAuthToken(token: string | null) {
  if (token) {
    localStorage.setItem('api_lab_token', token);
  } else {
    localStorage.removeItem('api_lab_token');
  }
}

export const BACKEND_STATUS_EVENT = 'api_lab:backend_status';

export function notifyBackendStatus(unavailable: boolean) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(BACKEND_STATUS_EVENT, { detail: { unavailable } })
    );
  }
}

/**
 * Fired on `window` for every non-2xx response of a non-silent request.
 * `detail` is the {@link ApiError}. The error toast stack listens for it.
 */
export const API_ERROR_EVENT = 'api_lab:api_error';

export function notifyApiError(error: ApiError) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<ApiError>(API_ERROR_EVENT, { detail: error }));
  }
}

/**
 * Request to the API Lab server. Failures throw {@link ApiError} (status, path, server
 * message, request ID, duration) and are written to the log file and DevTools console.
 * Pass `{ silent: true }` for expected failures that should not raise an error toast.
 */
export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  try {
    return await executeApiRequest<T>(path, options, {
      fetch: (input, init) => fetch(input, init),
      baseUrl: getApiBaseUrl(),
      token: getAuthToken(),
      logger,
      onBackendStatus: notifyBackendStatus,
      onHttpError: notifyApiError,
    });
  } catch (error) {
    if (isApiError(error) && error.kind === 'network') {
      lastServerFailure = {
        message: error.message,
        method: error.method,
        path: error.path,
        timestamp: error.timestamp,
      };
    }
    throw error;
  }
}

let lastServerFailure: ServerFailureInfo | null = null;

/** The most recent request that could not reach the server (for the server card's diagnostics). */
export function getLastServerFailure(): ServerFailureInfo | null {
  return lastServerFailure;
}
