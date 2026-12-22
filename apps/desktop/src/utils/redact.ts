/**
 * Redaction for anything written to the log file, the DevTools console via the logger,
 * or a diagnostics report. Mirrors `src-tauri/src/redact.rs`; keep the two in sync.
 *
 * The sensitive names are also in `packages/sensitive-names` (Rust). This copy exists because
 * the logger runs before the WebAssembly module is loaded; `redact.test.ts` compares them.
 */

export const REDACTED = '[redacted]';

export const SENSITIVE_EXACT = new Set(['key', 'sig', 'pwd', 'pass', 'jwt', 'otp', 'mfa']);
export const SENSITIVE_PARTS = [
  'token',
  'secret',
  'password',
  'passwd',
  'signature',
  'auth',
  'session',
  'cookie',
  'apikey',
  'api_key',
  'api-key',
  'access_key',
  'access-key',
  'private',
  'credential',
  'totp',
  'otpauth',
  'recovery_code',
  'recovery-code',
  'backup_code',
  'backup-code',
];

/** True when a header, query parameter or field name carries a secret. */
export function isSensitiveName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return (
    SENSITIVE_EXACT.has(lower) ||
    lower.endsWith('_key') ||
    lower.endsWith('-key') ||
    SENSITIVE_PARTS.some((part) => lower.includes(part))
  );
}

/** OAuth `code` is a credential in a URL, but "code: 500" in a message is not. */
export function isSensitiveQueryName(name: string): boolean {
  return isSensitiveName(name) || name.trim().toLowerCase() === 'code';
}

const BEARER_RE = /\b(bearer|basic|token)\s+[A-Za-z0-9\-._~+/=]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const PAIR_RE = /([A-Za-z0-9_-]{2,64})("?\s*[=:]\s*"?)([^\s&"',;}]+)/g;

/** Redacts `Bearer <x>`, JWT-shaped strings and `name=value` pairs with sensitive names. */
export function redactText(text: string): string {
  return text
    .replace(BEARER_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(PAIR_RE, (match, key: string, sep: string, value: string) =>
      isSensitiveName(key) && value !== REDACTED ? `${key}${sep}${REDACTED}` : match
    );
}

/**
 * Removes userinfo and sensitive query values. Works for absolute URLs and for
 * relative paths such as `/api/v1/items?token=x`; anything unparseable falls back to
 * {@link redactText}.
 */
export function redactUrl(raw: string): string {
  const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  let url: URL;
  try {
    url = new URL(raw, isAbsolute ? undefined : 'http://relative.invalid');
  } catch {
    return redactText(raw);
  }
  url.username = '';
  url.password = '';
  const params = url.searchParams;
  for (const key of Array.from(new Set(params.keys()))) {
    if (isSensitiveQueryName(key)) {
      const count = params.getAll(key).length;
      params.delete(key);
      for (let i = 0; i < count; i++) params.append(key, REDACTED);
    }
  }
  const query = params.toString();
  const tail = `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
  if (!isAbsolute) {
    // Keep the caller's relative form (no leading slash added when there was none).
    return raw.startsWith('/') ? tail : tail.replace(/^\//, '');
  }
  return `${url.protocol}//${url.host}${tail}`;
}

/** Redacts a header value when its name is sensitive. */
export function redactHeader(name: string, value: string): string {
  return isSensitiveName(name) ? REDACTED : redactText(value);
}

/**
 * Deeply redacts a JSON-like value: sensitive keys are replaced and every string is
 * scrubbed. Non-plain objects should be serialized before calling this.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth limit]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        isSensitiveName(key) && inner !== null && inner !== undefined
          ? REDACTED
          : redactValue(inner, depth + 1);
    }
    return out;
  }
  return value;
}
