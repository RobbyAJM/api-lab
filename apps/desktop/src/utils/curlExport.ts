/**
 * Renders an HTTP request as a cURL command (pure). Mirrors what the native runner sends:
 * - non-empty `query_params` replace the URL's own query string;
 * - JSON and form bodies get a Content-Type when none is set;
 * - multipart text fields become `--form-string` (sent as typed, even with a leading @ or <),
 *   file fields `-F name=@file`; binary bodies `--data-binary @file`.
 * File contents are never inlined: file parts reference the file name.
 */

import type { HttpExecutionRequest } from '@api-lab/api-types';
import { encodeQueryParamComponent } from './httpRequest.ts';

/** POSIX shell single-quoting. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const AUTO_CONTENT_TYPE: Record<string, string> = {
  json: 'application/json',
  form: 'application/x-www-form-urlencoded',
};

export function curlUrl(url: string, queryParams: readonly [string, string][]): string {
  if (queryParams.length === 0) return url;
  // The query goes before the #fragment, which the client keeps to itself.
  const hash = url.indexOf('#');
  const fragment = hash === -1 ? '' : url.slice(hash);
  const base = (hash === -1 ? url : url.slice(0, hash)).split('?')[0];
  const query = queryParams
    .map(([k, v]) => `${encodeQueryParamComponent(k)}=${encodeQueryParamComponent(v)}`)
    .join('&');
  return `${base}?${query}${fragment}`;
}

/** An HTTP method token (RFC 9110); anything else cannot be sent and is refused. */
const METHOD_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Headers merged by case-insensitive name: later sources win and keep their spelling. */
export function mergeHeaders(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const byName = new Map<string, [string, string]>();
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) byName.set(name.toLowerCase(), [name, value]);
  }
  return Object.fromEntries(byName.values());
}

interface MultipartPart {
  name?: string;
  value?: string;
  filename?: string;
  content_type?: string;
  enabled?: boolean;
}

function multipartArgs(body: string): string[] {
  let parts: MultipartPart[];
  try {
    const parsed = JSON.parse(body);
    parts = Array.isArray(parsed) ? parsed : [];
  } catch {
    return ['--data-raw', shellQuote(body)];
  }
  const args: string[] = [];
  for (const part of parts) {
    if (part.enabled === false || !part.name?.trim()) continue;
    if (part.filename) {
      const type = part.content_type ? `;type=${part.content_type}` : '';
      args.push('-F', shellQuote(`${part.name}=@${part.filename}${type}`));
    } else {
      // -F would read `@path` or `<path` values from disk; --form-string sends them as typed.
      args.push('--form-string', shellQuote(`${part.name}=${part.value ?? ''}`));
    }
  }
  return args;
}

function binaryArgs(body: string): string[] {
  try {
    const parsed = JSON.parse(body) as { filename?: string };
    if (parsed?.filename) return ['--data-binary', shellQuote(`@${parsed.filename}`)];
  } catch {
    // Not a file descriptor.
  }
  return ['--data-binary', shellQuote(body)];
}

/**
 * `extraHeaders` are added before the request's own (e.g. the header its auth produces);
 * request headers with the same name win.
 */
export function buildCurlCommand(
  req: Pick<HttpExecutionRequest, 'method' | 'url' | 'headers' | 'query_params' | 'body' | 'body_type'>,
  extraHeaders: Record<string, string> = {}
): string {
  const method = (req.method || 'GET').toUpperCase();
  if (!METHOD_TOKEN.test(method)) throw new Error(`"${req.method}" is not a valid HTTP method.`);
  const bodyType = req.body_type ?? 'json';
  const hasBody = bodyType !== 'none' && req.body !== undefined && req.body !== '';
  const headers = mergeHeaders(extraHeaders, req.headers);
  const auto = AUTO_CONTENT_TYPE[bodyType];
  if (hasBody && auto && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = auto;
  }

  const lines: string[] = [`curl ${method === 'GET' && !hasBody ? '' : `-X ${/^[A-Z]+$/.test(method) ? method : shellQuote(method)} `}${shellQuote(curlUrl(req.url, req.query_params))}`];
  for (const [name, value] of Object.entries(headers)) lines.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  if (hasBody) {
    const body = req.body as string;
    const args =
      bodyType === 'multipart' ? multipartArgs(body) : bodyType === 'binary' ? binaryArgs(body) : ['--data-raw', shellQuote(body)];
    for (let i = 0; i < args.length; i += 2) lines.push(`${args[i]} ${args[i + 1]}`);
  }
  return lines.join(' \\\n  ');
}
