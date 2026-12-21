import type {
  GrpcExecutionResponse,
  HttpExecutionResponse,
  SavedResponse,
  WorkflowNodeType,
} from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { resolveWorkflowValue, type WorkflowNodeOutput } from './workflowExpressions.ts';

export type ResponseSampleSource = 'live' | 'tab' | 'saved';

export interface ResolvedNodeSampleResponse {
  output: WorkflowNodeOutput;
  source: ResponseSampleSource;
  sourceLabel: string;
}

export type ResponsePathCategory = 'body' | 'header' | 'metadata' | 'status' | 'fix';

export type ResponseValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'array'
  | 'object'
  | 'undefined';

export interface ResponsePathSuggestion {
  path: string;
  leafKey: string;
  category: ResponsePathCategory;
  valueType: ResponseValueType;
  previewValue: string;
}

export interface ExtractorValuePreview {
  found: boolean;
  preview: string;
  fullValue: string;
  valueType: ResponseValueType;
}

function parseJsonSafe(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return raw;
}

function getValueType(val: unknown): ResponseValueType {
  if (val === undefined) return 'undefined';
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean' || t === 'object') {
    return t;
  }
  return 'string';
}

export function formatSuggestionValuePreview(val: unknown, maxLen = 72): string {
  if (val === undefined) return 'undefined';
  if (val === null) return 'null';
  if (typeof val === 'string') {
    const singleLine = val.replace(/\s+/g, ' ');
    const clipped =
      singleLine.length > maxLen ? `${singleLine.slice(0, maxLen)}…` : singleLine;
    return `"${clipped}"`;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) {
    return `[${val.length} item${val.length === 1 ? '' : 's'}]`;
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val as Record<string, unknown>);
    return `{${keys.length} key${keys.length === 1 ? '' : 's'}}`;
  }
  return String(val);
}

function hasInspectableOutput(output: WorkflowNodeOutput | undefined): output is WorkflowNodeOutput {
  if (!output) return false;
  if (output.fix_message && output.fix_message.fields?.length > 0) return true;
  if (output.body !== undefined && output.body !== null && output.body !== '') return true;
  if (output.body_text !== undefined && output.body_text !== '') return true;
  if (output.headers && Object.keys(output.headers).length > 0) return true;
  if (output.metadata && Object.keys(output.metadata).length > 0) return true;
  if (output.status_code !== undefined) return true;
  return false;
}

/**
 * Resolves the best available sample response for a workflow node using priority:
 * 1. Live workflow run output (`liveOutput`, or `upstreamLiveOutput` for transform/assert/condition)
 * 2. Endpoint Tab's last live HTTP/gRPC response
 * 3. Endpoint's persisted Saved Response from the workspace
 */
export function resolveNodeSampleResponse(params: {
  nodeId: string;
  nodeType: WorkflowNodeType;
  liveOutput?: WorkflowNodeOutput;
  upstreamLiveOutput?: WorkflowNodeOutput;
  tabHttpResponse?: HttpExecutionResponse | null;
  tabGrpcResponse?: GrpcExecutionResponse | null;
  savedResponse?: SavedResponse | null;
}): ResolvedNodeSampleResponse | null {
  const {
    nodeId,
    nodeType,
    liveOutput,
    upstreamLiveOutput,
    tabHttpResponse,
    tabGrpcResponse,
    savedResponse,
  } = params;

  if (hasInspectableOutput(liveOutput)) {
    return {
      output: liveOutput,
      source: 'live',
      sourceLabel: 'Last run',
    };
  }

  if (
    (nodeType === 'transform' || nodeType === 'assert' || nodeType === 'condition') &&
    hasInspectableOutput(upstreamLiveOutput)
  ) {
    return {
      output: upstreamLiveOutput,
      source: 'live',
      sourceLabel: 'Upstream run',
    };
  }

  if (nodeType === 'http_request' && tabHttpResponse && !tabHttpResponse.error) {
    const parsedBody = parseJsonSafe(tabHttpResponse.body);
    return {
      output: {
        nodeId,
        protocol: 'http',
        status_code: tabHttpResponse.status_code,
        status_text: tabHttpResponse.status_text,
        response_time_ms: tabHttpResponse.response_time_ms,
        response_size_bytes: tabHttpResponse.response_size_bytes,
        headers: tabHttpResponse.headers,
        body: parsedBody !== undefined ? parsedBody : tabHttpResponse.body,
        body_text: tabHttpResponse.body,
      },
      source: 'tab',
      sourceLabel: 'Endpoint tab',
    };
  }

  if (
    (nodeType === 'grpc_unary' || nodeType === 'grpc_stream') &&
    tabGrpcResponse &&
    !tabGrpcResponse.error
  ) {
    return {
      output: {
        nodeId,
        protocol: 'grpc',
        status_code: tabGrpcResponse.status_code,
        status_message: tabGrpcResponse.status_message,
        response_time_ms: tabGrpcResponse.response_time_ms,
        response_size_bytes: tabGrpcResponse.response_size_bytes,
        metadata: tabGrpcResponse.metadata,
        body: tabGrpcResponse.body,
        body_text:
          typeof tabGrpcResponse.body === 'string'
            ? tabGrpcResponse.body
            : JSON.stringify(tabGrpcResponse.body ?? null),
      },
      source: 'tab',
      sourceLabel: 'Endpoint tab',
    };
  }

  if (savedResponse) {
    const isGrpc = nodeType === 'grpc_unary' || nodeType === 'grpc_stream';
    const parsedBody = parseJsonSafe(savedResponse.response_body);
    return {
      output: {
        nodeId,
        protocol: isGrpc ? 'grpc' : 'http',
        status_code: savedResponse.status_code,
        response_time_ms: savedResponse.response_time_ms,
        response_size_bytes: savedResponse.response_size_bytes,
        ...(isGrpc
          ? { metadata: savedResponse.response_headers }
          : { headers: savedResponse.response_headers }),
        body: parsedBody !== undefined ? parsedBody : savedResponse.response_body,
        body_text: savedResponse.response_body,
      },
      source: 'saved',
      sourceLabel: 'Saved response',
    };
  }

  return null;
}

/**
 * Extracts autofill path suggestions (FIX tags, body JSON fields, headers/metadata, status)
 * from a sample WorkflowNodeOutput. Bounded for large payloads: 6 levels deep, 3 items per
 * array, 250 suggestions.
 */
export function extractResponsePathSuggestions(
  output: WorkflowNodeOutput | null | undefined
): ResponsePathSuggestion[] {
  if (!output) return [];
  const sample = {
    protocol: output.protocol,
    body: output.body,
    body_text: output.body_text,
    headers: output.headers,
    metadata: output.metadata,
    status_code: output.status_code,
    status_text: output.status_text,
    status_message: output.status_message,
    response_time_ms: output.response_time_ms,
    fix_message: output.fix_message
      ? { fields: output.fix_message.fields, message_type: output.fix_message.message_type }
      : output.fix_message,
  };
  // Suggestions are optional and the inspector asks for them while rendering: a response the
  // Rust side cannot read (for example JSON nested past its depth limit) gets no suggestions
  // instead of an error that would take down the view.
  try {
    return unwrapAppLogic<ResponsePathSuggestion[]>(appLogic.workflowPathSuggestions(JSON.stringify(sample)));
  } catch (error) {
    console.warn('Response path suggestions unavailable:', error);
    return [];
  }
}

/**
 * Filters response path suggestions by query tokens, ranking leaf-key and body matches highest.
 */
export function filterResponsePathSuggestions(
  suggestions: readonly ResponsePathSuggestion[],
  query: string
): ResponsePathSuggestion[] {
  const slim = suggestions.map(({ path, leafKey, category, previewValue }) => ({
    path,
    leafKey,
    category,
    previewValue,
  }));
  const order = unwrapAppLogic<number[]>(
    appLogic.workflowRankPaths(JSON.stringify({ suggestions: slim, query }))
  );
  return order.map((index) => suggestions[index]);
}

/**
 * Evaluates a user-entered extractor/assertion path against a sample response using the
 * exact same `resolveWorkflowValue` resolver used by the workflow execution engine.
 */
export function resolveExtractorPreview(
  sourcePath: string,
  sampleOutput: WorkflowNodeOutput | null | undefined
): ExtractorValuePreview {
  const trimmed = sourcePath.trim();
  if (!trimmed || !sampleOutput) {
    return {
      found: false,
      preview: '',
      fullValue: '',
      valueType: 'undefined',
    };
  }

  const resolved = resolveWorkflowValue(trimmed, {
    env: {},
    variables: {},
    nodes: { [sampleOutput.nodeId]: sampleOutput },
    prev: sampleOutput,
  });

  if (resolved === undefined) {
    return {
      found: false,
      preview: '',
      fullValue: '',
      valueType: 'undefined',
    };
  }

  const valueType = getValueType(resolved);
  let fullValue: string;
  if (typeof resolved === 'string') {
    fullValue = resolved;
  } else if (resolved === null) {
    fullValue = 'null';
  } else if (typeof resolved === 'object') {
    try {
      fullValue = JSON.stringify(resolved, null, 2);
    } catch {
      fullValue = String(resolved);
    }
  } else {
    fullValue = String(resolved);
  }

  const singleLine =
    typeof resolved === 'object' && resolved !== null
      ? (() => {
          try {
            const compact = JSON.stringify(resolved);
            return compact.length > 110 ? `${compact.slice(0, 110)}…` : compact;
          } catch {
            return formatSuggestionValuePreview(resolved, 110);
          }
        })()
      : formatSuggestionValuePreview(resolved, 110);

  return {
    found: true,
    preview: singleLine,
    fullValue,
    valueType,
  };
}

/**
 * Derives a clean snake_case variable name from a selected response path
 * (e.g. `body.json.data.accessToken` -> `access_token`, `headers.x-request-id` -> `x_request_id`).
 */
export function suggestVariableNameFromPath(path: string): string {
  return appLogic.workflowVariableNameForPath(path);
}
