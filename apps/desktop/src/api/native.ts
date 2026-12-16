import type {
  HttpExecutionRequest,
  HttpExecutionResponse,
  GrpcExecutionRequest,
  GrpcExecutionResponse,
  GrpcReflectionRequest,
  GrpcReflectionResponse,
  GrpcSamplePayloadRequest,
  GrpcSamplePayloadResponse,
  FixConnectRequest,
  FixSessionEvent,
} from '@api-lab/api-types';
import { substituteVariables } from '../utils/responseViewerUtils.ts';
import { normalizeSubstitutedHttpUrl } from '../utils/swaggerParser.ts';
import { logger } from '../utils/logger.ts';

/**
 * `invoke` with logging: rejected commands are logged as errors (Rust already logs the
 * runner outcome itself); successful calls are logged at debug level with their duration.
 */
async function invokeLogged<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  const started = performance.now();
  try {
    const result = await invoke<T>(command, args);
    logger.debug('native', `${command} ok`, {
      command,
      durationMs: Math.round(performance.now() - started),
    });
    return result;
  } catch (error) {
    logger.error('native', `${command} failed`, {
      command,
      durationMs: Math.round(performance.now() - started),
      error,
    });
    throw error;
  }
}

/**
 * `fetch` options for the browser dev-mode fallback. Never caches (responses can depend on
 * credential headers the HTTP cache does not key on), and when `same_origin_redirects` is set
 * refuses redirects, because the browser cannot inspect a redirect target before following it.
 */
export function browserFetchInit(req: HttpExecutionRequest): RequestInit {
  return {
    method: req.method,
    headers: req.headers,
    body: req.body,
    cache: 'no-store',
    redirect: req.same_origin_redirects ? 'manual' : 'follow',
  };
}

export const BROWSER_REDIRECT_BLOCKED_ERROR =
  'Redirect not followed: credentials are only sent to the original origin. Use the final spec URL directly.';

async function isTauri(): Promise<boolean> {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function executeNativeHttp(
  req: HttpExecutionRequest,
  variables: Record<string, string>
): Promise<HttpExecutionResponse> {
  if (await isTauri()) {
    return invokeLogged<HttpExecutionResponse>('execute_http_request', {
      req,
      variables,
    });
  }

  // Fallback for browser dev mode: direct fetch where possible
  const start = performance.now();
  try {
    const resolvedUrl = normalizeSubstitutedHttpUrl(
      substituteVariables(req.url, variables)
    );
    const res = await fetch(resolvedUrl, browserFetchInit(req));
    if (res.type === 'opaqueredirect') {
      return {
        status_code: 0,
        status_text: 'Redirect Blocked',
        response_time_ms: Math.round(performance.now() - start),
        response_size_bytes: 0,
        headers: {},
        body: '',
        error: BROWSER_REDIRECT_BLOCKED_ERROR,
      };
    }
    const body = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });

    return {
      status_code: res.status,
      status_text: res.statusText,
      response_time_ms: Math.round(performance.now() - start),
      response_size_bytes: new Blob([body]).size,
      headers,
      body,
    };
  } catch (err: any) {
    return {
      status_code: 0,
      status_text: 'Error',
      response_time_ms: Math.round(performance.now() - start),
      response_size_bytes: 0,
      headers: {},
      body: '',
      error: `Browser fetch failed: ${err.message}. Run via Tauri desktop app for native HTTP & TLS bypass.`,
    };
  }
}

export async function executeNativeGrpc(
  req: GrpcExecutionRequest,
  variables: Record<string, string>
): Promise<GrpcExecutionResponse> {
  if (await isTauri()) {
    return invokeLogged<GrpcExecutionResponse>('execute_grpc_request', {
      req,
      variables,
    });
  }

  return {
    status_code: 14,
    status_message: 'Native execution required',
    response_time_ms: 0,
    response_size_bytes: 0,
    metadata: {},
    body: null,
    error: 'gRPC calls require native desktop runtime. Please run inside the Tauri desktop client.',
  };
}

export async function discoverNativeGrpcServices(
  req: GrpcReflectionRequest,
  variables: Record<string, string>
): Promise<GrpcReflectionResponse> {
  if (await isTauri()) {
    return invokeLogged<GrpcReflectionResponse>('discover_grpc_services', {
      req,
      variables,
    });
  }

  return {
    services: [],
    error: 'gRPC reflection requires native desktop runtime. Please run inside the Tauri desktop client.',
  };
}

export async function generateNativeGrpcSamplePayload(
  req: GrpcSamplePayloadRequest,
  variables: Record<string, string>
): Promise<GrpcSamplePayloadResponse> {
  if (await isTauri()) {
    return invokeLogged<GrpcSamplePayloadResponse>('generate_grpc_sample_payload', {
      req,
      variables,
    });
  }

  return {
    payload: {},
    error: 'Sample payload generation requires native desktop runtime.',
  };
}

export async function executeNativeGrpcStream(
  req: GrpcExecutionRequest,
  variables: Record<string, string>,
  streamId: string,
  onMessage: (msg: any) => void
): Promise<GrpcExecutionResponse> {
  if (await isTauri()) {
    const { Channel } = await import('@tauri-apps/api/core');
    const channel = new Channel<any>();
    channel.onmessage = (msg) => {
      onMessage(msg);
    };
    return invokeLogged<GrpcExecutionResponse>('execute_grpc_stream', {
      req,
      variables,
      streamId,
      channel,
    });
  }

  return {
    status_code: 14,
    status_message: 'Native execution required',
    response_time_ms: 0,
    response_size_bytes: 0,
    metadata: {},
    body: [],
    error: 'gRPC stream calls require native desktop runtime. Please run inside the Tauri desktop client.',
  };
}

export async function connectNativeFixSession(
  req: FixConnectRequest,
  variables: Record<string, string>,
  sessionId: string,
  onEvent: (event: FixSessionEvent) => void
): Promise<void> {
  if (!(await isTauri())) {
    throw new Error('FIX sessions require the native desktop runtime.');
  }
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<FixSessionEvent>();
  channel.onmessage = (event) => onEvent(event);
  return invokeLogged<void>('connect_fix_session', {
    req,
    variables,
    sessionId,
    channel,
  });
}

export async function sendNativeFixSessionMessage(
  sessionId: string,
  message: string,
  variables: Record<string, string>
): Promise<void> {
  if (!(await isTauri())) {
    throw new Error('FIX sessions require the native desktop runtime.');
  }
  return invokeLogged<void>('send_fix_session_message', { sessionId, message, variables });
}

export async function disconnectNativeFixSession(sessionId: string): Promise<boolean> {
  if (!(await isTauri())) {
    return false;
  }
  return invokeLogged<boolean>('disconnect_fix_session', { sessionId });
}

export async function cancelNativeGrpcStream(streamId: string): Promise<boolean> {
  if (await isTauri()) {
    return invokeLogged<boolean>('cancel_grpc_stream', { streamId });
  }
  return false;
}

/** Half-closes a client/bidi stream: the server sees the end of input; responses keep coming. */
export async function finishNativeGrpcStreamInput(streamId: string): Promise<boolean> {
  if (await isTauri()) {
    return invokeLogged<boolean>('finish_grpc_stream_input', { streamId });
  }
  return false;
}

export async function sendNativeGrpcStreamMessage(
  streamId: string,
  payload: any
): Promise<boolean> {
  if (await isTauri()) {
    await invokeLogged('send_grpc_stream_message', { streamId, payload });
    return true;
  }
  return false;
}
