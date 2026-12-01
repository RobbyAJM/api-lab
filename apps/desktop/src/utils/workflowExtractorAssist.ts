import type {
  GrpcExecutionResponse,
  HttpExecutionResponse,
  SavedResponse,
  WorkflowNodeType,
} from '@api-lab/api-types';
import {
  parsePathSegments,
  resolveWorkflowValue,
  type WorkflowNodeOutput,
} from './workflowExpressions.ts';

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
  rawValue: unknown;
  previewValue: string;
}

export interface ExtractorValuePreview {
  found: boolean;
  preview: string;
  fullValue: string;
  valueType: ResponseValueType;
}

const SIMPLE_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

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

function appendPropertySegment(parentPath: string, key: string): string {
  if (SIMPLE_IDENTIFIER_RE.test(key)) {
    return `${parentPath}.${key}`;
  }
  const escaped = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `${parentPath}["${escaped}"]`;
}

/**
 * Extracts autofill path suggestions (body JSON fields, headers/metadata, FIX tags, status)
 * from a sample WorkflowNodeOutput. Bounded for performance on large payloads.
 */
export function extractResponsePathSuggestions(
  output: WorkflowNodeOutput | null | undefined,
  options?: {
    maxDepth?: number;
    maxArrayItems?: number;
    maxSuggestions?: number;
  }
): ResponsePathSuggestion[] {
  if (!output) return [];

  const maxDepth = options?.maxDepth ?? 6;
  const maxArrayItems = options?.maxArrayItems ?? 3;
  const maxSuggestions = options?.maxSuggestions ?? 250;

  const suggestions: ResponsePathSuggestion[] = [];
  const seenPaths = new Set<string>();

  const pushSuggestion = (item: ResponsePathSuggestion) => {
    if (suggestions.length >= maxSuggestions) return;
    if (seenPaths.has(item.path)) return;
    seenPaths.add(item.path);
    suggestions.push(item);
  };

  // 1. FIX message tags (highest priority for FIX nodes)
  if (output.fix_message) {
    const tagCounts = new Map<string, number>();
    for (const [tag, value] of output.fix_message.fields || []) {
      const idx = tagCounts.get(tag) ?? 0;
      tagCounts.set(tag, idx + 1);
      const path = idx === 0 ? `tag.${tag}` : `tag.${tag}[${idx}]`;
      pushSuggestion({
        path,
        leafKey: `tag_${tag}`,
        category: 'fix',
        valueType: 'string',
        rawValue: value,
        previewValue: formatSuggestionValuePreview(value),
      });
    }
    if (output.fix_message.message_type) {
      pushSuggestion({
        path: 'msg_type',
        leafKey: 'msg_type',
        category: 'fix',
        valueType: 'string',
        rawValue: output.fix_message.message_type,
        previewValue: formatSuggestionValuePreview(output.fix_message.message_type),
      });
    }
  }

  // 2. JSON body fields
  const parsedBody = parseJsonSafe(output.body ?? output.body_text);
  const bodyPrefix = output.protocol === 'grpc' ? 'body' : 'body.json';

  if (parsedBody !== undefined && parsedBody !== null && typeof parsedBody === 'object') {
    const visited = new Set<unknown>();

    const walk = (val: unknown, currentPath: string, leafKey: string, depth: number) => {
      if (suggestions.length >= maxSuggestions) return;
      if (val === undefined) return;

      if (val === null || typeof val !== 'object') {
        pushSuggestion({
          path: currentPath,
          leafKey,
          category: 'body',
          valueType: getValueType(val),
          rawValue: val,
          previewValue: formatSuggestionValuePreview(val),
        });
        return;
      }

      if (visited.has(val)) return;
      visited.add(val);

      if (Array.isArray(val)) {
        if (currentPath !== bodyPrefix) {
          pushSuggestion({
            path: currentPath,
            leafKey,
            category: 'body',
            valueType: 'array',
            rawValue: val,
            previewValue: formatSuggestionValuePreview(val),
          });
        }
        if (depth < maxDepth) {
          const limit = Math.min(val.length, maxArrayItems);
          for (let i = 0; i < limit; i++) {
            walk(val[i], `${currentPath}[${i}]`, leafKey || `item_${i}`, depth + 1);
          }
        }
        return;
      }

      const entries = Object.entries(val as Record<string, unknown>);
      if (currentPath !== bodyPrefix && entries.length === 0) {
        pushSuggestion({
          path: currentPath,
          leafKey,
          category: 'body',
          valueType: 'object',
          rawValue: val,
          previewValue: '{}',
        });
        return;
      }

      // Walk primitive properties first so leaf values are prioritized under maxSuggestions cap
      const primitiveEntries: Array<[string, unknown]> = [];
      const nestedEntries: Array<[string, unknown]> = [];
      for (const entry of entries) {
        if (entry[1] !== null && typeof entry[1] === 'object') {
          nestedEntries.push(entry);
        } else {
          primitiveEntries.push(entry);
        }
      }

      for (const [key, childVal] of primitiveEntries) {
        walk(childVal, appendPropertySegment(currentPath, key), key, depth + 1);
      }

      if (depth < maxDepth) {
        for (const [key, childVal] of nestedEntries) {
          const childPath = appendPropertySegment(currentPath, key);
          walk(childVal, childPath, key, depth + 1);
        }
      } else {
        for (const [key, childVal] of nestedEntries) {
          pushSuggestion({
            path: appendPropertySegment(currentPath, key),
            leafKey: key,
            category: 'body',
            valueType: getValueType(childVal),
            rawValue: childVal,
            previewValue: formatSuggestionValuePreview(childVal),
          });
        }
      }
    };

    walk(parsedBody, bodyPrefix, '', 0);
  } else if (typeof output.body_text === 'string' && output.body_text.length > 0) {
    pushSuggestion({
      path: 'body.text',
      leafKey: 'body_text',
      category: 'body',
      valueType: 'string',
      rawValue: output.body_text,
      previewValue: formatSuggestionValuePreview(output.body_text),
    });
  }

  // 3. Headers / gRPC Metadata
  if (output.headers && typeof output.headers === 'object') {
    for (const [key, val] of Object.entries(output.headers).sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      pushSuggestion({
        path: `headers.${key}`,
        leafKey: key,
        category: 'header',
        valueType: 'string',
        rawValue: val,
        previewValue: formatSuggestionValuePreview(val),
      });
    }
  }
  if (output.metadata && typeof output.metadata === 'object') {
    for (const [key, val] of Object.entries(output.metadata).sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      pushSuggestion({
        path: `metadata.${key}`,
        leafKey: key,
        category: 'metadata',
        valueType: 'string',
        rawValue: val,
        previewValue: formatSuggestionValuePreview(val),
      });
    }
  }

  // 4. Status metadata
  if (output.status_code !== undefined) {
    pushSuggestion({
      path: 'status_code',
      leafKey: 'status_code',
      category: 'status',
      valueType: 'number',
      rawValue: output.status_code,
      previewValue: String(output.status_code),
    });
  }
  if (output.status_text) {
    pushSuggestion({
      path: 'status_text',
      leafKey: 'status_text',
      category: 'status',
      valueType: 'string',
      rawValue: output.status_text,
      previewValue: formatSuggestionValuePreview(output.status_text),
    });
  }
  if (output.status_message) {
    pushSuggestion({
      path: 'status_message',
      leafKey: 'status_message',
      category: 'status',
      valueType: 'string',
      rawValue: output.status_message,
      previewValue: formatSuggestionValuePreview(output.status_message),
    });
  }
  if (output.response_time_ms !== undefined) {
    pushSuggestion({
      path: 'response_time_ms',
      leafKey: 'response_time_ms',
      category: 'status',
      valueType: 'number',
      rawValue: output.response_time_ms,
      previewValue: String(output.response_time_ms),
    });
  }

  return suggestions;
}

const CATEGORY_PRIORITY: Record<ResponsePathCategory, number> = {
  fix: 4,
  body: 3,
  header: 2,
  metadata: 2,
  status: 1,
};

/**
 * Filters response path suggestions by query tokens, ranking leaf-key and body matches highest.
 */
export function filterResponsePathSuggestions(
  suggestions: readonly ResponsePathSuggestion[],
  query: string
): ResponsePathSuggestion[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...suggestions];

  const tokens = Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)));
  const scored: Array<{
    item: ResponsePathSuggestion;
    matchedCount: number;
    score: number;
    index: number;
  }> = [];

  for (let i = 0; i < suggestions.length; i++) {
    const item = suggestions[i];
    const pathLower = item.path.toLowerCase();
    const leafLower = item.leafKey.toLowerCase();
    const previewLower = item.previewValue.toLowerCase();

    let matchedCount = 0;
    let score = CATEGORY_PRIORITY[item.category] * 2;

    if (pathLower === trimmed || leafLower === trimmed) {
      score += 120;
    } else if (leafLower.startsWith(trimmed)) {
      score += 70;
    } else if (pathLower.startsWith(trimmed)) {
      score += 50;
    }

    for (const token of tokens) {
      const inLeaf = leafLower.includes(token);
      const inPath = pathLower.includes(token);
      const inPreview = previewLower.includes(token);
      if (inLeaf || inPath || inPreview) {
        matchedCount++;
        if (leafLower === token) score += 45;
        else if (leafLower.startsWith(token)) score += 30;
        else if (inLeaf) score += 20;
        if (inPath) score += 12;
        if (inPreview) score += 5;
      }
    }

    if (matchedCount > 0) {
      scored.push({ item, matchedCount, score, index: i });
    }
  }

  scored.sort((a, b) => {
    if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  return scored.map((s) => s.item);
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
  const trimmed = path.trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('tag.')) {
    const tagNum = trimmed.slice(4).replace(/\[.*\]$/, '');
    return tagNum ? `tag_${tagNum}` : '';
  }

  const segments = parsePathSegments(trimmed).filter((seg) => !/^\d+$/.test(seg));
  const rawLeaf = segments[segments.length - 1] || trimmed;

  return rawLeaf
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}
