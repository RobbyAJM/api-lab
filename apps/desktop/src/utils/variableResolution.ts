import type { VariableResponse } from '@api-lab/api-types';

type ResolvableVariable = Pick<VariableResponse, 'key' | 'value'> & {
  local_value?: string | null;
};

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
