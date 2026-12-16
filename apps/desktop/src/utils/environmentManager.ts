import type { Environment, VariableResponse } from '@api-lab/api-types';
import { hasLocalValue } from './variableResolution.ts';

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
 * Filters environment variables by search keyword across key, shared value and local value.
 */
export function filterVariables(variables: VariableResponse[], query: string): VariableResponse[] {
  const q = (query || '').trim().toLowerCase();
  if (!q) {
    return variables;
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  return variables.filter((v) => {
    const haystack = `${v.key} ${v.value} ${v.local_value ?? ''}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface DuplicateResult {
  newEnvironment: Environment;
  copiedVariablesCount: number;
  /** Variables that could not be copied (the environment was still created). */
  failedKeys: string[];
}

/** The outcome of a duplicate worth showing: tied to the environment it is about. */
export interface DuplicateStatus {
  workspaceId: string | null;
  /** The new copy for a partial copy, the source for a failed duplicate. */
  environmentId: string;
  message: string;
}

/** Status for a duplicate that created `result.newEnvironment` but missed some variables. */
export function partialDuplicateStatus(
  sourceName: string,
  result: Pick<DuplicateResult, 'newEnvironment' | 'failedKeys'>,
  workspaceId: string | null
): DuplicateStatus | null {
  if (result.failedKeys.length === 0) return null;
  return {
    workspaceId,
    environmentId: result.newEnvironment.id,
    message: `Copied from "${sourceName}", but ${result.failedKeys.length} variable(s) failed: ${result.failedKeys.join(', ')}`,
  };
}

/** The status message to show beside `environmentId` in `workspaceId`, if it is about that one. */
export function duplicateStatusFor(
  status: DuplicateStatus | null,
  environmentId: string | null | undefined,
  workspaceId: string | null
): string | null {
  if (!status || !environmentId) return null;
  return status.environmentId === environmentId && status.workspaceId === workspaceId ? status.message : null;
}

/**
 * Duplicates an existing environment and copies all its variables.
 * ponytail: clones variables directly. Version history snapshotting skipped, add when environment rollback requested.
 */
export async function duplicateEnvironment(
  sourceEnv: { id: string; name: string },
  sourceVariables: Array<{
    key: string;
    value: string;
    is_sensitive: boolean;
    local_value?: string | null;
  }>,
  workspaceId: string,
  api: EnvironmentApi,
  options: { name?: string } = {}
): Promise<DuplicateResult> {
  const newName = options.name ?? getDuplicateEnvironmentName(sourceEnv.name);

  // 1. Create duplicate environment
  const newEnvironment = await api.post<Environment>(
    `/workspaces/${workspaceId}/environments`,
    { name: newName }
  );

  // 2. Clone variables sequentially or in parallel
  let copiedCount = 0;
  const failedKeys: string[] = [];
  if (Array.isArray(sourceVariables) && sourceVariables.length > 0) {
    // The environment exists now: a failed copy is reported with it, not thrown away.
    await Promise.all(
      sourceVariables.map(async (v) => {
        try {
          // Only the caller's own local value is known (and copied); teammates' never are.
          await api.post(`/environments/${newEnvironment.id}/variables`, {
            key: v.key,
            value: v.value,
            is_sensitive: v.is_sensitive,
            ...(hasLocalValue(v) ? { local_value: v.local_value } : {}),
          });
          copiedCount++;
        } catch {
          failedKeys.push(v.key);
        }
      })
    );
  }

  return {
    newEnvironment,
    copiedVariablesCount: copiedCount,
    failedKeys,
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

/**
 * Bulk edit (Local scope): serialises the signed-in user's local values of
 * non-sensitive variables as `KEY=value` lines. Variables without a local value
 * are left out; sensitive ones are never shown in clear text.
 */
export function serializeLocalValuesToBulkText(variables: VariableResponse[]): string {
  return variables
    .filter((v) => !v.is_sensitive && hasLocalValue(v))
    .map((v) => `${v.key}=${v.local_value}`)
    .join('\n');
}

export interface BulkLocalDiff {
  /** Set or change the local value of an existing variable. */
  set: Array<{ id: string; key: string; value: string }>;
  /** Clear the local value (the variable itself stays). */
  clear: string[];
  /** Unknown keys: create the variable with an empty shared value plus this local value. */
  createWithLocal: Array<{ key: string; value: string }>;
  /** Keys of sensitive variables, which bulk edit never touches. */
  conflicts: string[];
}

/**
 * Works out the API calls needed to make the user's local values match the
 * bulk text. Removing a line clears that local value; it never deletes the variable.
 */
export function diffBulkLocalValues(
  existing: VariableResponse[],
  entries: Array<{ key: string; value: string }>
): BulkLocalDiff {
  const byKey = new Map(existing.map((v) => [v.key, v]));
  const set: BulkLocalDiff['set'] = [];
  const createWithLocal: BulkLocalDiff['createWithLocal'] = [];
  const conflicts: string[] = [];
  const keep = new Set<string>();

  for (const entry of entries) {
    const current = byKey.get(entry.key);
    if (!current) {
      createWithLocal.push(entry);
      continue;
    }
    if (current.is_sensitive) {
      conflicts.push(entry.key);
      continue;
    }
    keep.add(current.id);
    if (!hasLocalValue(current) || current.local_value !== entry.value) {
      set.push({ id: current.id, key: entry.key, value: entry.value });
    }
  }
  const clear = existing
    .filter((v) => !v.is_sensitive && hasLocalValue(v) && !keep.has(v.id))
    .map((v) => v.id);
  return { set, clear, createWithLocal, conflicts };
}

export type LocalEditAction =
  | { action: 'none' }
  | { action: 'set'; value: string }
  | { action: 'clear' };

/**
 * Decides what saving a local-value input means. An empty input means "use the
 * shared value" (clear), except when the stored local value already is the
 * empty string (set by a script), which is left as it is.
 */
export function resolveLocalEdit(original: string | null | undefined, input: string): LocalEditAction {
  const has = original !== null && original !== undefined;
  if (input === '') {
    return has && original !== '' ? { action: 'clear' } : { action: 'none' };
  }
  return input === original ? { action: 'none' } : { action: 'set', value: input };
}
