import type { Endpoint, HttpExecutionResponse, GrpcExecutionResponse } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { getEffectiveEndpointConfig } from './tabManager.ts';

// Size, time, status, error and trace formatting live in packages/app-logic/src/response.

/**
 * Formats byte size into human-readable B / KB / MB.
 */
export function formatResponseSize(bytes: number): string {
  return appLogic.responseFormatSize(Number(bytes));
}

/**
 * Formats elapsed response time into ms or s.
 */
export function formatElapsedTime(ms: number): string {
  return appLogic.responseFormatElapsed(Number(ms));
}

export interface StatusBadgeInfo {
  label: string;
  isSuccess: boolean;
  isWarning: boolean;
  isError: boolean;
}

export interface HttpStatusColors {
  badgeClass: string;
  dotClass: string;
}

/**
 * Returns color classes for HTTP response status based on status tier:
 * 2xx (Green), 3xx (Blue), 4xx (Amber), 5xx (Red).
 */
export function getHttpStatusColors(code: number): HttpStatusColors {
  return unwrapAppLogic<HttpStatusColors>(appLogic.responseStatusColors(Number(code)));
}

/**
 * Formats HTTP or gRPC status code into a standard status label and tone.
 */
export function formatStatusCode(
  protocol: 'http' | 'grpc',
  code: number,
  statusText?: string
): StatusBadgeInfo {
  return unwrapAppLogic<StatusBadgeInfo>(appLogic.responseStatusBadge(protocol, Number(code), statusText ?? ''));
}

export interface ExecutedRequestMeta {
  timestamp: string;
  protocol: 'http' | 'grpc';
  http?: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    queryParams?: [string, string][];
    body?: string;
    bodyType?: string;
    /** Body as written in the editor, kept only when a Pre-request script changed it (e.g. encrypted it). */
    bodyBeforeScripts?: string;
    bodyTypeBeforeScripts?: string;
  };
  grpc?: {
    serverAddress: string;
    service?: string;
    method?: string;
    metadata?: Record<string, string>;
    payload?: any;
  };
}


/** Group and decimal separators of the UI locale, as `Number.prototype.toLocaleString` uses them. */
let separators: { group: string; decimal: string } | null = null;
function localeSeparators(): { group: string; decimal: string } {
  if (!separators) {
    const parts = new Intl.NumberFormat().formatToParts(1234567.5);
    separators = {
      group: parts.find((p) => p.type === 'group')?.value ?? ',',
      decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
    };
  }
  return separators;
}

/**
 * Formats request body for copy trace diagnostics.
 * When payload is multipart, suppresses base64 file buffers and reveals only filename and filesize.
 */
export function formatTraceRequestBody(
  body?: string | null,
  bodyType?: string | null
): string {
  return unwrapAppLogic<string>(
    appLogic.responseTraceBody(JSON.stringify({ body: body ?? null, bodyType: bodyType ?? null, separators: localeSeparators() }))
  );
}

/**
 * Layout styling classes for the request execution progress indicator.
 * Absolute positioning guarantees zero layout shift (CLS) during execution state transitions.
 */
export const RESPONSE_PROGRESS_BAR_CONTAINER_CLASS =
  'absolute top-0 inset-x-0 h-[2px] z-10 pointer-events-none overflow-hidden bg-zinc-900';

export interface FormatCopyTraceOptions {
  endpoint: Endpoint;
  response?: (HttpExecutionResponse & { error?: string }) | (GrpcExecutionResponse & { error?: string }) | null;
  executedMeta?: ExecutedRequestMeta | null;
  draftConfig?: Record<string, any> | null;
  variables?: Record<string, string>;
}

/**
 * Substitutes {{VARIABLE_NAME}} tokens with values from the variables map (case-insensitive fallback).
 */
export function substituteVariables(
  text: string,
  variables?: Record<string, string>
): string {
  if (typeof text !== 'string') return String(text ?? '');
  // No token, nothing to replace: skip the round trip (headers and params call this per entry).
  if (!text.includes('{{') || !variables) return text;
  return unwrapAppLogic<string>(appLogic.responseSubstituteVariables(text, JSON.stringify(variables)));
}

/**
 * Extracts connected IP/host and port from underlying socket/transport error strings
 * when template variables were unresolvable in the environment.
 */
export function extractAddressFromError(rawError?: string): string | null {
  if (!rawError) return null;
  return unwrapAppLogic<string | null>(appLogic.responseAddressFromError(String(rawError)));
}

/**
 * Formats full execution trace for clipboard copy.
 * Captures endpoint, method/protocol, timestamp, status code, request params,
 * request headers, sanitized request body (filename/filesize only for multipart/binary),
 * and error details.
 */
export function formatCopyTrace(options: FormatCopyTraceOptions): string {
  const { endpoint, response, executedMeta, draftConfig, variables } = options;
  return unwrapAppLogic<string>(
    appLogic.responseCopyTrace(
      JSON.stringify({
        protocol: endpoint.protocol,
        config: getEffectiveEndpointConfig(endpoint, draftConfig) ?? {},
        // Only the outcome is traced; the response body can be large.
        response: response
          ? {
              status_code: response.status_code,
              status_text: (response as HttpExecutionResponse).status_text,
              status_message: (response as GrpcExecutionResponse).status_message,
              error: response.error,
            }
          : null,
        executed: executedMeta ?? null,
        variables: variables ?? null,
        now: new Date().toISOString(),
        separators: localeSeparators(),
      })
    )
  );
}

export interface DisplayedResponseParts {
  /** Body to render (string for HTTP, any JSON value for gRPC). */
  body: any;
  /** Exact bytes of a binary HTTP body; `body` is then only a lossy rendering. */
  bodyBase64?: string;
  /** Headers (HTTP) or metadata (gRPC) to render. */
  headers: Record<string, string>;
  sizeBytes: number;
  /** A Before Response script changed this response (an original is stored). */
  isModified: boolean;
  /** The original wire response is being shown (Raw toggle on). */
  showingOriginal: boolean;
}

/**
 * Picks what the response viewer shows: the script-modified response by default, or the
 * stored `original_response` when `showRaw` is on and one exists.
 */
export function selectDisplayedResponse(
  response: HttpExecutionResponse | GrpcExecutionResponse | null | undefined,
  showRaw: boolean
): DisplayedResponseParts | null {
  if (!response) return null;
  const isHttp = 'headers' in response;
  const original = response.original_response;
  const isModified = Boolean(original);
  const showingOriginal = Boolean(showRaw && original);
  if (showingOriginal && original) {
    return {
      body: original.body,
      bodyBase64: (original as { body_base64?: string }).body_base64,
      headers: (isHttp ? (original as { headers?: Record<string, string> }).headers : (original as { metadata?: Record<string, string> }).metadata) || {},
      sizeBytes: Number(original.response_size_bytes || 0),
      isModified,
      showingOriginal,
    };
  }
  return {
    body: response.body,
    bodyBase64: (response as HttpExecutionResponse).body_base64,
    headers: (isHttp ? (response as HttpExecutionResponse).headers : (response as GrpcExecutionResponse).metadata) || {},
    sizeBytes: Number(response.response_size_bytes || 0),
    isModified,
    showingOriginal: false,
  };
}

/** Header rows to list: several cookies in one `Set-Cookie` value (one per line) get a row each. */
export function headerRows(headers: Record<string, string>): [string, string][] {
  return Object.entries(headers).flatMap(([name, value]) =>
    name.toLowerCase() === 'set-cookie'
      ? String(value).split('\n').map((cookie): [string, string] => [name, cookie])
      : [[name, value] as [string, string]]
  );
}

function looksLikeJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Content type the viewer formats a body with. A Before Response script may turn a
 * `text/plain` body (e.g. a decrypted payload) into JSON without touching the header, so for a
 * script-modified body that parses as JSON, JSON wins over the header. The Raw view
 * (original response) keeps using the server's header.
 */
export function resolveViewerContentType(
  contentType: string | undefined,
  body: unknown,
  parts: Pick<DisplayedResponseParts, 'isModified' | 'showingOriginal'> | null | undefined
): string | undefined {
  if (!parts?.isModified || parts.showingOriginal) return contentType;
  if (typeof body === 'string' && looksLikeJsonText(body)) return 'application/json';
  return contentType;
}

/**
 * Executed-request fields describing the body before Pre-request scripts ran; empty when
 * the scripts left the body and body type unchanged.
 */
export function bodyBeforeScriptsMeta(
  before: { body?: string; body_type?: string },
  sent: { body?: string; body_type?: string }
): { bodyBeforeScripts?: string; bodyTypeBeforeScripts?: string } {
  return unwrapAppLogic(appLogic.responseBodyBeforeScripts(JSON.stringify({ before, sent })));
}
