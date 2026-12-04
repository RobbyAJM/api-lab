import type { Environment, VariableResponse } from '@api-lab/api-types';

export interface EnvironmentApi {
  post: <T = any>(path: string, body: any) => Promise<T>;
}

/**
 * Computes duplicate environment name given an original environment name.
 * e.g. "DEV" -> "DEV [Duplicate]"
 */
export function getDuplicateEnvironmentName(originalName: string): string {
  const trimmed = (originalName || '').trim();
  if (!trimmed) {
    return '[Duplicate]';
  }
  return `${trimmed} [Duplicate]`;
}

/**
 * Validates environment name before creation or renaming.
 */
export function validateEnvironmentName(name: string): { valid: boolean; error?: string } {
  const trimmed = (name || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Environment name cannot be empty' };
  }
  if (trimmed.length > 100) {
    return { valid: false, error: 'Environment name cannot exceed 100 characters' };
  }
  return { valid: true };
}

/**
 * Filters environment variables by search keyword across key and value.
 */
export function filterVariables(variables: VariableResponse[], query: string): VariableResponse[] {
  const q = (query || '').trim().toLowerCase();
  if (!q) {
    return variables;
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  return variables.filter((v) => {
    const haystack = `${v.key} ${v.value}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface DuplicateResult {
  newEnvironment: Environment;
  copiedVariablesCount: number;
}

/**
 * Duplicates an existing environment and copies all its variables.
 * ponytail: clones variables directly. Version history snapshotting skipped, add when environment rollback requested.
 */
export async function duplicateEnvironment(
  sourceEnv: { id: string; name: string },
  sourceVariables: Array<{ key: string; value: string; is_sensitive: boolean }>,
  workspaceId: string,
  api: EnvironmentApi
): Promise<DuplicateResult> {
  const newName = getDuplicateEnvironmentName(sourceEnv.name);

  // 1. Create duplicate environment
  const newEnvironment = await api.post<Environment>(
    `/workspaces/${workspaceId}/environments`,
    { name: newName }
  );

  // 2. Clone variables sequentially or in parallel
  let copiedCount = 0;
  if (Array.isArray(sourceVariables) && sourceVariables.length > 0) {
    await Promise.all(
      sourceVariables.map(async (v) => {
        await api.post(`/environments/${newEnvironment.id}/variables`, {
          key: v.key,
          value: v.value,
          is_sensitive: v.is_sensitive,
        });
        copiedCount++;
      })
    );
  }

  return {
    newEnvironment,
    copiedVariablesCount: copiedCount,
  };
}

/**
 * Bulk edit: serialises plain (non-sensitive) variables as `KEY=value` lines.
 * Sensitive variables are left out on purpose so secrets never appear in
 * clear text; they stay editable in the table only.
 */
export function serializeVariablesToBulkText(variables: VariableResponse[]): string {
  return variables
    .filter((v) => !v.is_sensitive)
    .map((v) => `${v.key}=${v.value}`)
    .join('\n');
}

export interface BulkParseResult {
  entries: Array<{ key: string; value: string }>;
  errors: string[];
}

/**
 * Parses `KEY=value` lines. Blank lines and lines starting with `#` are
 * ignored; the value is everything after the first `=` (kept verbatim, so it
 * may itself contain `=`). Missing `=`, empty keys and duplicate keys are errors.
 */
export function parseBulkVariables(text: string): BulkParseResult {
  const entries: Array<{ key: string; value: string }> = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const lines = (text || '').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const eq = raw.indexOf('=');
    if (eq === -1) {
      errors.push(`Line ${i + 1}: expected KEY=value`);
      return;
    }
    const key = raw.slice(0, eq).trim();
    if (!key) {
      errors.push(`Line ${i + 1}: key is empty`);
      return;
    }
    if (seen.has(key)) {
      errors.push(`Line ${i + 1}: duplicate key "${key}"`);
      return;
    }
    seen.add(key);
    entries.push({ key, value: raw.slice(eq + 1) });
  });
  return { entries, errors };
}

export interface BulkVariableDiff {
  create: Array<{ key: string; value: string }>;
  update: Array<{ id: string; key: string; value: string; is_sensitive: boolean }>;
  remove: string[];
}

/**
 * Works out the API calls needed to make the plain variables match the bulk
 * text. Sensitive variables are never updated or removed by bulk edit; a bulk
 * line whose key belongs to a sensitive variable is reported as a conflict.
 */
export function diffBulkVariables(
  existing: VariableResponse[],
  entries: Array<{ key: string; value: string }>
): BulkVariableDiff & { conflicts: string[] } {
  const plainByKey = new Map(existing.filter((v) => !v.is_sensitive).map((v) => [v.key, v]));
  const sensitiveKeys = new Set(existing.filter((v) => v.is_sensitive).map((v) => v.key));
  const create: BulkVariableDiff['create'] = [];
  const update: BulkVariableDiff['update'] = [];
  const conflicts: string[] = [];
  const keep = new Set<string>();

  for (const entry of entries) {
    if (sensitiveKeys.has(entry.key)) {
      conflicts.push(entry.key);
      continue;
    }
    const current = plainByKey.get(entry.key);
    if (!current) {
      create.push(entry);
    } else {
      keep.add(current.id);
      if (current.value !== entry.value) {
        update.push({ id: current.id, key: entry.key, value: entry.value, is_sensitive: false });
      }
    }
  }
  const remove = [...plainByKey.values()].filter((v) => !keep.has(v.id)).map((v) => v.id);
  return { create, update, remove, conflicts };
}
