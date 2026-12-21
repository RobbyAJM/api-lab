import type { HttpAuth } from '@api-lab/api-types';
import type { HttpBodyType, QueryParamRow } from './httpRequest.ts';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

/**
 * cURL command detection, tokenization and parsing for the HTTP address bar paste-import.
 * Implemented in Rust (packages/app-logic/src/curl/import.rs, where the tests live).
 * Supports bash (`\` continuation, single/double/$'' quotes), Windows cmd (`^` continuation
 * and `^"` escapes, as produced by "Copy as cURL (cmd)") and PowerShell backtick continuations.
 */

export type CurlHeaderRow = [string, string, string, boolean];

export interface CurlMultipartField {
  name: string;
  value: string;
  enabled: boolean;
  filename?: string;
  content_type?: string;
}

export interface ParsedCurlRequest {
  method: string;
  /** Full URL including the query string (editor keeps URL and params in sync). */
  url: string;
  queryParams: QueryParamRow[];
  headers: CurlHeaderRow[];
  bodyType: HttpBodyType;
  body: string;
  multipartFields: CurlMultipartField[];
  auth: HttpAuth;
  insecure: boolean;
  compressed: boolean;
  followRedirects: boolean;
  warnings: string[];
}

export type CurlParseResult =
  | { ok: true; request: ParsedCurlRequest }
  | { ok: false; error: string };

/** Returns true when pasted text looks like a cURL command (`curl ...`, `$ curl ...`, `curl.exe ...`). */
export function looksLikeCurlCommand(text: string | null | undefined): boolean {
  return !!text && appLogic.curlLooksLikeCommand(text);
}

/**
 * Splits a shell command line into argv tokens.
 * Throws an Error for unterminated quotes.
 */
export function tokenizeShellCommand(input: string): string[] {
  return unwrapAppLogic<string[]>(appLogic.curlTokenize(input));
}

/** Encodes a single `--data-urlencode` argument the way curl does. */
export function encodeCurlDataUrlencode(arg: string): string {
  return appLogic.curlEncodeDataUrlencode(arg);
}

/** Parses a cURL command line into a structured HTTP request. Never throws. */
export function parseCurlCommand(input: string): CurlParseResult {
  try {
    return { ok: true, request: unwrapAppLogic<ParsedCurlRequest>(appLogic.curlParse(input)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Could not parse cURL command' };
  }
}
