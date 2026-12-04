import type { HttpAuth } from '@api-lab/api-types';
import { parseUrlQueryParams, type HttpBodyType, type QueryParamRow } from './httpRequest.ts';

/**
 * cURL command detection, tokenization and parsing for the HTTP address bar paste-import.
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

const CURL_PREFIX_RE = /^\s*(?:\$\s+|>\s+)?(?:[\w./\\:-]*[\\/])?curl(?:\.exe)?(?=\s|[\\^`]\s|$)/i;

/** Returns true when pasted text looks like a cURL command (`curl ...`, `$ curl ...`, `curl.exe ...`). */
export function looksLikeCurlCommand(text: string | null | undefined): boolean {
  if (!text) return false;
  const match = CURL_PREFIX_RE.exec(text);
  if (!match) return false;
  // Require at least one argument after `curl`
  return text.slice(match[0].length).trim().length > 0;
}

/** Windows cmd syntax is used when a line ends with `^` or quotes are caret-escaped. */
function isCmdSyntax(text: string): boolean {
  return /\^\s*\r?\n/.test(text) || /\^"/.test(text);
}

/** Strips cmd-style caret escapes: `^X` -> `X` (so `^^` -> `^`). */
function stripCmdCarets(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '^' && i + 1 < text.length) {
      out += text[i + 1];
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

const ANSI_C_ESCAPES: Record<string, string> = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '0': '\0',
  a: '\x07',
  b: '\b',
  e: '\x1b',
  f: '\f',
  v: '\v',
};

/**
 * Splits a shell command line into argv tokens.
 * Throws an Error for unterminated quotes.
 */
export function tokenizeShellCommand(input: string): string[] {
  let text = input.replace(/\r\n/g, '\n');
  const cmdMode = isCmdSyntax(text);
  if (cmdMode) {
    // Line continuation `^<newline>` first, then remaining caret escapes.
    text = text.replace(/\^[ \t]*\n/g, ' ');
    text = stripCmdCarets(text);
  } else {
    text = text.replace(/\\[ \t]*\n/g, ' ').replace(/`[ \t]*\n/g, ' ');
  }

  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      i++;
      continue;
    }

    inToken = true;

    if (ch === "'" && !cmdMode) {
      const end = text.indexOf("'", i + 1);
      if (end === -1) throw new Error('Unterminated single quote');
      current += text.slice(i + 1, end);
      i = end + 1;
      continue;
    }

    if (ch === '$' && text[i + 1] === "'" && !cmdMode) {
      i += 2;
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\' && i + 1 < text.length) {
          const next = text[i + 1];
          if (next === 'x' && /^[0-9a-fA-F]{1,2}/.test(text.slice(i + 2, i + 4))) {
            const hex = /^[0-9a-fA-F]{1,2}/.exec(text.slice(i + 2, i + 4))![0];
            current += String.fromCharCode(parseInt(hex, 16));
            i += 2 + hex.length;
            continue;
          }
          current += ANSI_C_ESCAPES[next] ?? `\\${next}`;
          i += 2;
          continue;
        }
        if (c === "'") {
          closed = true;
          i++;
          break;
        }
        current += c;
        i++;
      }
      if (!closed) throw new Error('Unterminated $\'...\' quote');
      continue;
    }

    if (ch === '"') {
      i++;
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\' && i + 1 < text.length) {
          const next = text[i + 1];
          // Bash: backslash only escapes these inside double quotes; cmd/MSVCRT: only `\"` and `\\`.
          const escapable = cmdMode ? '"\\' : '"\\$`\n';
          if (escapable.includes(next)) {
            if (next !== '\n') current += next;
            i += 2;
            continue;
          }
          current += c;
          i++;
          continue;
        }
        if (c === '"') {
          closed = true;
          i++;
          break;
        }
        current += c;
        i++;
      }
      if (!closed) throw new Error('Unterminated double quote');
      continue;
    }

    if (ch === '\\' && !cmdMode && i + 1 < text.length) {
      current += text[i + 1];
      i += 2;
      continue;
    }

    current += ch;
    i++;
  }

  if (inToken) tokens.push(current);
  return tokens;
}

/** Short flags that consume a value argument. */
const SHORT_WITH_VALUE = new Set([
  'X', 'H', 'd', 'F', 'u', 'A', 'e', 'b', 'o', 'T', 'w', 'x', 'm', 'E', 'c', 'D', 'K', 'r', 'U', 'y', 'Y', 'z', 'C', 'P', 'Q', 't',
]);

/** Short flags that take no value (known, safely ignorable or handled). */
const SHORT_NO_VALUE = new Set([
  'G', 'I', 'k', 'L', 's', 'S', 'v', 'i', 'f', 'g', 'N', 'O', 'R', 'n', 'j', 'l', 'p', 'q', 'Z', '0', '1', '2', '3', '4', '6', 'M', 'V', '#', 'a', 'B', 'J', 'h',
]);

/** Long flags that consume a value argument. */
const LONG_WITH_VALUE = new Set([
  'request', 'header', 'data', 'data-raw', 'data-binary', 'data-ascii', 'data-urlencode', 'json',
  'form', 'form-string', 'user', 'url', 'user-agent', 'referer', 'cookie', 'cookie-jar', 'output',
  'max-time', 'connect-timeout', 'proxy', 'proxy-user', 'cert', 'key', 'cacert', 'capath', 'resolve',
  'write-out', 'retry', 'retry-delay', 'retry-max-time', 'limit-rate', 'oauth2-bearer', 'upload-file',
  'url-query', 'request-target', 'connect-to', 'interface', 'cert-type', 'key-type', 'pass',
  'max-redirs', 'max-filesize', 'proto', 'proto-redir', 'trace', 'trace-ascii', 'config', 'dump-header',
  'aws-sigv4', 'variable', 'expand-url', 'expand-data', 'expand-header', 'ciphers', 'tls-max',
  'keepalive-time', 'local-port', 'dns-servers', 'unix-socket', 'abstract-unix-socket', 'service-name',
  'login-options', 'sasl-authzid', 'stderr', 'time-cond', 'range', 'continue-at', 'quote', 'mail-from',
  'mail-rcpt', 'telnet-option', 'socks5', 'socks4', 'socks4a', 'socks5-hostname', 'preproxy', 'noproxy',
  'netrc-file', 'ftp-port', 'happy-eyeballs-timeout-ms', 'expect100-timeout', 'output-dir', 'hsts', 'alt-svc',
]);

function isUrlEncodedFormBody(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return trimmed.split('&').every((part) => /^[^=&]+=[^&]*$/.test(part));
}

function tryFormatJson(body: string): { ok: boolean; formatted: string } {
  const trimmed = body.trim();
  if (!trimmed || !/^[[{]/.test(trimmed)) return { ok: false, formatted: body };
  try {
    return { ok: true, formatted: JSON.stringify(JSON.parse(trimmed), null, 2) };
  } catch {
    return { ok: false, formatted: body };
  }
}

/** Encodes a single `--data-urlencode` argument the way curl does. */
export function encodeCurlDataUrlencode(arg: string): string {
  const atIdx = arg.indexOf('@');
  const eqIdx = arg.indexOf('=');
  // `@file` or `name@file` (when no `=` precedes the `@`) reference files: keep verbatim
  if (atIdx !== -1 && (eqIdx === -1 || atIdx < eqIdx)) return arg;
  if (eqIdx === -1) return encodeURIComponent(arg);
  const name = arg.slice(0, eqIdx);
  const content = arg.slice(eqIdx + 1);
  const encoded = encodeURIComponent(content);
  return name ? `${name}=${encoded}` : encoded;
}

function parseHeaderLine(raw: string): [string, string] | null {
  const idx = raw.indexOf(':');
  if (idx <= 0) {
    // `-H "X-Empty;"` sends an empty header in curl
    const semi = raw.trim().match(/^([^;:\s]+);$/);
    return semi ? [semi[1], ''] : null;
  }
  return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];
}

function parseFormField(raw: string, isString: boolean): CurlMultipartField | null {
  const idx = raw.indexOf('=');
  if (idx <= 0) return null;
  const name = raw.slice(0, idx);
  let value = raw.slice(idx + 1);
  if (!isString && (value.startsWith('@') || value.startsWith('<'))) {
    const parts = value.slice(1).split(';');
    const path = parts[0];
    const typePart = parts.find((p) => p.trim().startsWith('type='));
    const filename = path.split(/[\\/]/).pop() || path;
    return {
      name,
      value: '',
      enabled: true,
      filename,
      ...(typePart ? { content_type: typePart.trim().slice(5) } : {}),
    };
  }
  let contentType: string | undefined;
  if (!isString) {
    const typeMatch = /;type=([^;]+)$/.exec(value);
    if (typeMatch) {
      contentType = typeMatch[1];
      value = value.slice(0, typeMatch.index);
    }
  }
  return { name, value, enabled: true, ...(contentType ? { content_type: contentType } : {}) };
}

/** Parses a cURL command line into a structured HTTP request. Never throws. */
export function parseCurlCommand(input: string): CurlParseResult {
  if (!looksLikeCurlCommand(input)) {
    return { ok: false, error: 'Not a cURL command' };
  }

  let tokens: string[];
  try {
    tokens = tokenizeShellCommand(input.trim().replace(/^(?:\$|>)\s+/, ''));
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Could not tokenize cURL command' };
  }

  if (tokens.length === 0 || !/(?:^|[\\/])curl(?:\.exe)?$/i.test(tokens[0])) {
    return { ok: false, error: 'Not a cURL command' };
  }

  let explicitMethod: string | null = null;
  let url: string | null = null;
  const headers: CurlHeaderRow[] = [];
  const dataParts: string[] = [];
  let usedUrlencode = false;
  let usedJsonFlag = false;
  const formFields: CurlMultipartField[] = [];
  let auth: HttpAuth = { auth_type: 'none' };
  let getMode = false;
  let headMode = false;
  let insecure = false;
  let compressed = false;
  let followRedirects = false;
  const warnings: string[] = [];

  const handle = (flag: string, value: string | undefined): void => {
    switch (flag) {
      case 'X':
      case 'request':
        explicitMethod = (value || '').toUpperCase();
        break;
      case 'H':
      case 'header': {
        const parsed = parseHeaderLine(value || '');
        if (parsed && parsed[0]) headers.push([parsed[0], parsed[1], '', true]);
        else warnings.push(`Ignored malformed header: ${value}`);
        break;
      }
      case 'd':
      case 'data':
      case 'data-ascii':
      case 'data-raw':
      case 'data-binary':
        if ((value || '').startsWith('@') && flag !== 'data-raw') {
          warnings.push(`File reference ${value} cannot be read; inserted as literal text`);
        }
        dataParts.push(value || '');
        break;
      case 'data-urlencode':
        usedUrlencode = true;
        dataParts.push(encodeCurlDataUrlencode(value || ''));
        break;
      case 'json':
        usedJsonFlag = true;
        dataParts.push(value || '');
        break;
      case 'F':
      case 'form':
      case 'form-string': {
        const field = parseFormField(value || '', flag === 'form-string');
        if (field) {
          if (field.filename) warnings.push(`File field "${field.name}" needs its file re-selected`);
          formFields.push(field);
        } else {
          warnings.push(`Ignored malformed form field: ${value}`);
        }
        break;
      }
      case 'u':
      case 'user': {
        const raw = value || '';
        const idx = raw.indexOf(':');
        auth = {
          auth_type: 'basic',
          username: idx === -1 ? raw : raw.slice(0, idx),
          password: idx === -1 ? '' : raw.slice(idx + 1),
        };
        break;
      }
      case 'oauth2-bearer':
        auth = { auth_type: 'bearer', token: value || '' };
        break;
      case 'url':
        if (url === null) url = value || '';
        break;
      case 'A':
      case 'user-agent':
        headers.push(['User-Agent', value || '', '', true]);
        break;
      case 'e':
      case 'referer':
        headers.push(['Referer', value || '', '', true]);
        break;
      case 'b':
      case 'cookie':
        if ((value || '').includes('=')) headers.push(['Cookie', value || '', '', true]);
        else warnings.push(`Cookie file ${value} ignored`);
        break;
      case 'G':
      case 'get':
        getMode = true;
        break;
      case 'I':
      case 'head':
        headMode = true;
        break;
      case 'k':
      case 'insecure':
        insecure = true;
        break;
      case 'compressed':
        compressed = true;
        break;
      case 'L':
      case 'location':
        followRedirects = true;
        break;
      default:
        break;
    }
  };

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];

    if (tok === '--') {
      for (let j = i + 1; j < tokens.length; j++) if (url === null) url = tokens[j];
      break;
    }

    if (tok.startsWith('--')) {
      let name = tok.slice(2);
      let inlineValue: string | undefined;
      const eq = name.indexOf('=');
      if (eq !== -1 && LONG_WITH_VALUE.has(name.slice(0, eq))) {
        inlineValue = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      if (LONG_WITH_VALUE.has(name)) {
        let value = inlineValue;
        if (value === undefined) {
          if (i + 1 >= tokens.length) {
            return { ok: false, error: `Option --${name} requires a value` };
          }
          value = tokens[++i];
        }
        handle(name, value);
      } else {
        handle(name, undefined);
      }
      continue;
    }

    if (tok.startsWith('-') && tok.length > 1) {
      const chars = tok.slice(1);
      for (let c = 0; c < chars.length; c++) {
        const flag = chars[c];
        if (SHORT_WITH_VALUE.has(flag)) {
          let value = chars.slice(c + 1);
          if (!value) {
            if (i + 1 >= tokens.length) {
              return { ok: false, error: `Option -${flag} requires a value` };
            }
            value = tokens[++i];
          }
          handle(flag, value);
          break;
        }
        if (!SHORT_NO_VALUE.has(flag)) {
          warnings.push(`Unknown option -${flag} ignored`);
        }
        handle(flag, undefined);
      }
      continue;
    }

    if (url === null) {
      url = tok;
    } else {
      warnings.push(`Extra argument ignored: ${tok}`);
    }
  }

  if (!url || !url.trim()) {
    return { ok: false, error: 'No URL found in cURL command' };
  }
  url = url.trim();

  // Authorization: Bearer <token> header becomes structured bearer auth (unless -u given).
  if (auth.auth_type === 'none') {
    const idx = headers.findIndex(
      ([k, v]) => k.toLowerCase() === 'authorization' && /^bearer\s+\S/i.test(v)
    );
    if (idx !== -1) {
      auth = { auth_type: 'bearer', token: headers[idx][1].replace(/^bearer\s+/i, '').trim() };
      headers.splice(idx, 1);
    }
  }

  const joinedData = dataParts.join('&');
  let bodyType: HttpBodyType = 'none';
  let body = '';
  let multipartFields: CurlMultipartField[] = [];

  if (getMode && dataParts.length > 0) {
    // -G: data is appended to the URL query string
    const sep = url.includes('?') ? (url.endsWith('?') || url.endsWith('&') ? '' : '&') : '?';
    url = `${url}${sep}${joinedData}`;
  } else if (formFields.length > 0) {
    bodyType = 'multipart';
    multipartFields = formFields;
    if (dataParts.length > 0) warnings.push('Both -d and -F given; -d data ignored');
  } else if (dataParts.length > 0) {
    const contentTypeHeader = headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1]?.toLowerCase() || '';
    const asJson = tryFormatJson(joinedData);
    if (usedJsonFlag || contentTypeHeader.includes('json')) {
      bodyType = 'json';
      body = asJson.formatted;
    } else if (contentTypeHeader.includes('x-www-form-urlencoded')) {
      bodyType = 'form';
      body = joinedData;
    } else if (contentTypeHeader) {
      bodyType = 'text';
      body = joinedData;
    } else if (asJson.ok) {
      bodyType = 'json';
      body = asJson.formatted;
    } else if (usedUrlencode || isUrlEncodedFormBody(joinedData)) {
      bodyType = 'form';
      body = joinedData;
    } else {
      bodyType = 'text';
      body = joinedData;
    }
  }

  // Drop Content-Type headers that the runner sets itself for structured body types
  // (multipart in particular must not carry a stale boundary).
  let finalHeaders = headers;
  if (bodyType === 'json' || bodyType === 'form' || bodyType === 'multipart') {
    const expected = bodyType === 'json' ? 'json' : bodyType === 'form' ? 'x-www-form-urlencoded' : 'multipart/form-data';
    finalHeaders = headers.filter(
      ([k, v]) => !(k.toLowerCase() === 'content-type' && v.toLowerCase().includes(expected))
    );
  }
  if (usedJsonFlag && !finalHeaders.some(([k]) => k.toLowerCase() === 'accept')) {
    finalHeaders = [...finalHeaders, ['Accept', 'application/json', '', true]];
  }

  let method: string;
  if (explicitMethod) method = explicitMethod;
  else if (headMode) method = 'HEAD';
  else if (getMode) method = 'GET';
  else if (dataParts.length > 0 || formFields.length > 0) method = 'POST';
  else method = 'GET';

  const queryParams = parseUrlQueryParams(url).map(
    ([k, v]) => [k, v, '', true] as QueryParamRow
  );

  return {
    ok: true,
    request: {
      method,
      url,
      queryParams,
      headers: finalHeaders,
      bodyType,
      body,
      multipartFields,
      auth,
      insecure,
      compressed,
      followRedirects,
      warnings,
    },
  };
}
