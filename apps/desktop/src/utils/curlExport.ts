/**
 * Renders an HTTP request as a cURL command (pure). Implemented in Rust
 * (packages/app-logic/src/curl/export.rs, where the tests live). Mirrors what the native
 * runner sends:
 * - non-empty `query_params` replace the URL's own query string;
 * - JSON and form bodies get a Content-Type when none is set;
 * - multipart text fields become `--form-string` (sent as typed, even with a leading @ or <),
 *   file fields `-F name=@file`; binary bodies `--data-binary @file`.
 * File contents are never inlined: file parts reference the file name.
 */

import type { HttpExecutionRequest } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

/** POSIX shell single-quoting. */
export function shellQuote(value: string): string {
  return appLogic.curlShellQuote(value);
}

export function curlUrl(url: string, queryParams: readonly [string, string][]): string {
  return unwrapAppLogic<string>(appLogic.curlUrl(url, JSON.stringify(queryParams)));
}

/** Headers merged by case-insensitive name: later sources win and keep their spelling. */
export function mergeHeaders(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const entries = sources.map((source) => Object.entries(source ?? {}));
  return Object.fromEntries(unwrapAppLogic<[string, string][]>(appLogic.curlMergeHeaders(JSON.stringify(entries))));
}

/**
 * `extraHeaders` are added before the request's own (e.g. the header its auth produces);
 * request headers with the same name win. Throws for a method that is not an HTTP token.
 */
export function buildCurlCommand(
  req: Pick<HttpExecutionRequest, 'method' | 'url' | 'headers' | 'query_params' | 'body' | 'body_type'>,
  extraHeaders: Record<string, string> = {}
): string {
  const request = {
    method: req.method,
    url: req.url,
    headers: Object.entries(req.headers ?? {}),
    query_params: req.query_params ?? [],
    body: req.body,
    body_type: req.body_type,
  };
  return unwrapAppLogic<string>(
    appLogic.curlBuildCommand(JSON.stringify(request), JSON.stringify(Object.entries(extraHeaders)))
  );
}
