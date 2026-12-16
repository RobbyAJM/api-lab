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

// Brace-free content between the delimiters, whitespace only between templates: no two parts can
// match the same characters, so long inputs cannot backtrack.
const TEMPLATE_ONLY_RE = /^\s*(?:\{\{[^{}]+\}\}\s*)+$/;
const MAX_DEPTH = 12;

/** True when the string is nothing but `{{var}}` references (safe to show). */
export function isTemplateOnly(value: string): boolean {
  return TEMPLATE_ONLY_RE.test(value);
}

/** Field names that describe structure, never hold a secret, but match the sensitive-name list. */
const STRUCTURAL_KEYS = new Set(['key', 'name', 'auth_type', 'header_name', 'type', 'enabled', 'description', 'id']);

/** Fields that always hold a credential, whatever their name says (custom auth header value). */
const CREDENTIAL_KEYS = new Set(['header_value']);

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return CREDENTIAL_KEYS.has(lower) || (!STRUCTURAL_KEYS.has(lower) && isSensitiveName(key));
}

function isCodeKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'code' || lower.endsWith('_script');
}

/**
 * FIX credential tags: Password (554) and NewPassword (925), with the rules of
 * `parseFixDraftFields`: fields end at SOH, an escaped `\x01`, caret `^A`, `|`, LF or CRLF (a lone
 * CR stays in the value), and the tag is trimmed like `String.trim()` (any whitespace, a lone CR
 * included, but not a line break, which ends the field).
 */
const FIX_CREDENTIAL_FIELD_RE =
  /(^|\||\x01|\\x01|\^A|\n)((?:(?!\r?\n)\s)*(?:554|925)(?:(?!\r?\n)\s)*=)((?:(?!\\x01|\^A|\r?\n)[^|\x01])*)/g;

/** A FIX message draft with password fields masked; other fields and `{{var}}` values kept. */
export function redactFixDraft(draft: string): string {
  return draft.replace(FIX_CREDENTIAL_FIELD_RE, (all, sep: string, tag: string, value: string) =>
    !value.trim() || isTemplateOnly(value.trim()) ? all : `${sep}${tag}${REDACTED}`
  );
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
      } else if (key.toLowerCase() === 'message_draft' && typeof inner === 'string') {
        out[key] = redactFixDraft(inner);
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

/** Values (shared and local) of the variables in `list` that are masked. */
export function maskedVariableValues(
  list: readonly { key: string; is_sensitive: boolean; value?: string | null; local_value?: string | null }[]
): string[] {
  const out: string[] = [];
  for (const v of list) {
    if (!shouldMaskVariable(v)) continue;
    for (const value of [v.value, v.local_value]) if (typeof value === 'string' && value) out.push(value);
  }
  return out;
}
