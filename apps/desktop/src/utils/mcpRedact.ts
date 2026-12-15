/**
 * Redaction for data handed to MCP clients (pure).
 *
 * Stricter than "show everything", looser than the log redaction in `redact.ts`: an agent has to
 * read request definitions and scripts to work with them, so:
 * - values under sensitive names (token, password, authorization, api_key, …) become `[redacted]`,
 *   unless the value is only a variable reference such as `{{API_TOKEN}}`, which reveals nothing;
 * - `[name, value, …]` header/param rows are treated like `{ name: value }`;
 * - other strings go through {@link redactText} (Bearer tokens, JWTs, `token=…` pairs);
 * - script code (`*_script`, `code`) is returned as written, because rewriting `token = …` inside
 *   code would make it unreadable. Hard-coded secrets in scripts are therefore visible.
 * - `auth`-like objects are walked, not blanked, so `auth_type` stays readable.
 */

import { REDACTED, isSensitiveName, redactText } from './redact.ts';

export { REDACTED };

/** Placeholder for environment values flagged sensitive or with a secret-looking name. */
export const MASKED = '[masked]';

const TEMPLATE_ONLY_RE = /^\s*(\{\{\s*[^{}]+?\s*\}\}\s*)+$/;
const MAX_DEPTH = 12;

/** True when the string is nothing but `{{var}}` references (safe to show). */
export function isTemplateOnly(value: string): boolean {
  return TEMPLATE_ONLY_RE.test(value);
}

/** Field names that describe structure, never hold a secret, but match the sensitive-name list. */
const STRUCTURAL_KEYS = new Set(['key', 'name', 'auth_type', 'header_name', 'type', 'enabled', 'description', 'id']);

function isSecretKey(key: string): boolean {
  return !STRUCTURAL_KEYS.has(key.toLowerCase()) && isSensitiveName(key);
}

function isCodeKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'code' || lower.endsWith('_script') || lower === 'message_draft';
}

/** Objects whose own key looks sensitive but that hold structure worth keeping (auth configs). */
function isWalkableSensitiveObject(key: string, value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    key.toLowerCase().includes('auth')
  );
}

function redactSecretValue(value: unknown): unknown {
  if (value === null || value === undefined || value === '') return value;
  if (typeof value === 'string' && isTemplateOnly(value)) return value;
  if (typeof value === 'boolean') return value;
  return REDACTED;
}

/** `[name, value, ...rest]` rows used for headers, query params and metadata. */
function isNameValueRow(value: unknown[]): value is [string, unknown, ...unknown[]] {
  return value.length >= 2 && typeof value[0] === 'string';
}

export function redactForMcp(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[depth limit]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) {
    if (isNameValueRow(value) && isSensitiveName(value[0])) {
      return [value[0], redactSecretValue(value[1]), ...value.slice(2)];
    }
    return value.map((item) => redactForMcp(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    // { key: 'Authorization', value: '…' } rows (collection header settings).
    const rowName = typeof record.key === 'string' ? record.key : typeof record.name === 'string' ? record.name : null;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(record)) {
      if (key === 'value' && rowName !== null && isSensitiveName(rowName)) {
        out[key] = redactSecretValue(inner);
      } else if (isCodeKey(key) && typeof inner === 'string') {
        out[key] = inner;
      } else if (isSecretKey(key) && !isWalkableSensitiveObject(key, inner)) {
        out[key] = typeof inner === 'object' && inner !== null ? redactForMcp(inner, depth + 1) : redactSecretValue(inner);
      } else {
        out[key] = redactForMcp(inner, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Whether an environment variable value may be shown: not flagged sensitive and not named like a
 * secret. Masked values are replaced with {@link MASKED}.
 */
export function shouldMaskVariable(variable: { key: string; is_sensitive: boolean }): boolean {
  return variable.is_sensitive || isSensitiveName(variable.key);
}
