import type { GrpcServiceSummary } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

/**
 * Utilities for formatting and inspecting gRPC Reflection specifications & error statuses.
 */

/** The canonical name of a gRPC status, else a short single-line server message, else `CODE_n`. */
export function getGrpcStatusLabel(code: number, rawMessage?: string): string {
  return appLogic.responseGrpcStatusLabel(Number(code), rawMessage ?? '');
}

export interface FriendlyError {
  title: string;
  summary: string;
  details?: string;
}

/**
 * An execution error as the response viewer explains it: refused connections, DNS failures,
 * timeouts and TLS failures get a title and summary; anything else keeps its first line.
 * Lives in packages/app-logic/src/response.
 */
export function formatExecutionError(error: string, statusCode?: number): FriendlyError {
  const code = typeof statusCode === 'number' ? statusCode : undefined;
  return unwrapAppLogic<FriendlyError>(appLogic.responseFriendlyError(String(error ?? ''), code));
}

export function formatRpcSignature(
  methodName: string,
  inputType?: string,
  outputType?: string
): string {
  return `rpc ${methodName} (${inputType || 'Unknown'}) returns (${outputType || 'Unknown'});`;
}

export function formatMethodStreamingLabel(
  streamType?: string,
  isClientStreaming?: boolean,
  isServerStreaming?: boolean
): string {
  if (streamType === 'bidi_stream' || (isClientStreaming && isServerStreaming)) {
    return 'Bidirectional Stream';
  }
  if (streamType === 'omni_stream' || isServerStreaming) {
    return 'Server Stream';
  }
  if (isClientStreaming) {
    return 'Client Stream';
  }
  return 'Unary RPC';
}

export function formatGrpcStreamTag(
  streamType?: string,
  isClientStreaming?: boolean,
  isServerStreaming?: boolean
): 'Unary' | 'Bidi Stream' | 'Omni Stream' {
  if (streamType === 'bidi_stream' || (isClientStreaming && isServerStreaming)) {
    return 'Bidi Stream';
  }
  if (streamType === 'omni_stream' || isServerStreaming || isClientStreaming) {
    return 'Omni Stream';
  }
  return 'Unary';
}

export interface GrpcSpecField {
  name: string;
  type: string;
}

export function extractFieldsFromSamplePayload(payload: any): GrpcSpecField[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  return Object.entries(payload).map(([k, v]) => {
    let type = 'string';
    if (typeof v === 'number') {
      type = Number.isInteger(v) ? 'int32' : 'double';
    } else if (typeof v === 'boolean') {
      type = 'bool';
    } else if (Array.isArray(v)) {
      type = 'repeated';
    } else if (v && typeof v === 'object') {
      type = 'OneOf';
    }
    return { name: k, type };
  });
}

/**
 * Filters discovered gRPC services and methods by query keywords.
 * Matches service names and method names.
 */
export function filterGrpcServices(
  services: GrpcServiceSummary[],
  query: string
): GrpcServiceSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return services;

  const keywords = q.split(/\s+/).filter(Boolean);
  const result: GrpcServiceSummary[] = [];

  for (const svc of services) {
    const serviceNameMatches = keywords.every((kw) => svc.name.toLowerCase().includes(kw));

    if (serviceNameMatches) {
      result.push(svc);
    } else {
      const matchingMethods = svc.methods.filter((m) => {
        const text = `${svc.name} ${m.name} ${m.stream_type || ''}`.toLowerCase();
        return keywords.every((kw) => text.includes(kw));
      });

      if (matchingMethods.length > 0) {
        result.push({
          ...svc,
          methods: matchingMethods,
        });
      }
    }
  }

  return result;
}

