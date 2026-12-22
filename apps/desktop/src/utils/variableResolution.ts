import type { VariableResponse } from '@api-lab/api-types';

type ResolvableVariable = Pick<VariableResponse, 'key' | 'value'> & {
  local_value?: string | null;
};

/**
 * Default for a variables query without data (no environment selected, loading or failed).
 * One shared array: an inline `= []` is a new value on every render, so an effect that depends
 * on it and sets state never stops running.
 */
export const NO_VARIABLES: VariableResponse[] = [];

/** True when the signed-in user has a local value (including the empty string). */
export function hasLocalValue(v: Pick<ResolvableVariable, 'local_value'>): boolean {
  return v.local_value !== null && v.local_value !== undefined;
}

/** The value requests use: the user's local value when set, otherwise the shared value. */
export function effectiveValue(v: ResolvableVariable): string {
  return hasLocalValue(v) ? (v.local_value as string) : v.value ?? '';
}

/** Single source of truth for `{KEY: value}` maps used by every runner and preview. */
export function buildVariableMap(
  vars: ResolvableVariable[] | null | undefined
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const v of vars ?? []) {
    if (v.key) map[v.key] = effectiveValue(v);
  }
  return map;
}

/** Like {@link buildVariableMap}, but masks sensitive values for display-only previews. */
export function buildMaskedVariableMap(
  vars: Array<ResolvableVariable & { is_sensitive?: boolean }> | null | undefined,
  mask = '••••••'
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const v of vars ?? []) {
    if (v.key) map[v.key] = v.is_sensitive ? mask : effectiveValue(v);
  }
  return map;
}

type KeyedVariableSource =
  | Record<string, string>
  | Set<string>
  | Map<string, string>
  | ResolvableVariable[]
  | null
  | undefined;

function sourceHasKey(source: KeyedVariableSource, key: string): boolean {
  if (!source) return false;
  if (Array.isArray(source)) return source.some((v) => v.key === key);
  if (source instanceof Set || source instanceof Map) return source.has(key);
  return Object.prototype.hasOwnProperty.call(source, key);
}

/**
 * Adds workflow variable names (e.g. values extracted by nodes that have not run yet) to a
 * variable source so `{{name}}` is not highlighted as undefined. Existing values win; added
 * names get an empty value. Returns the source unchanged when nothing is missing.
 */
export function withExtraVariableKeys(
  source: KeyedVariableSource,
  extraKeys: readonly string[] | null | undefined
): KeyedVariableSource {
  const missing = (extraKeys ?? []).filter((k) => k && !sourceHasKey(source, k));
  if (missing.length === 0) return source;
  if (source instanceof Set) return new Set([...source, ...missing]);
  const map = new Map<string, string>();
  if (Array.isArray(source)) {
    for (const v of source) if (v.key) map.set(v.key, effectiveValue(v));
  } else if (source instanceof Map) {
    for (const [k, v] of source) map.set(k, v);
  } else if (source) {
    for (const [k, v] of Object.entries(source)) map.set(k, v);
  }
  for (const k of missing) map.set(k, '');
  return map;
}
