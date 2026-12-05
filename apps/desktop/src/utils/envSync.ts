import { effectiveValue } from './variableResolution.ts';

export interface EnvSyncApi {
  get: <T = any>(path: string) => Promise<T>;
  post: <T = any>(path: string, body: any) => Promise<T>;
  put: <T = any>(path: string, body: any) => Promise<T>;
}

export interface EnvSyncResult {
  syncedCount: number;
  syncedKeys: string[];
}

/**
 * Persists variables added or changed by scripts (e.g. `pm.environment.set`) to
 * the active environment.
 *
 * Scripts write to the signed-in user's **local value**, never the shared value,
 * so one person's login script cannot overwrite a token for the whole team.
 * A key that does not exist yet is created with an empty shared value and the
 * script's value as the local value.
 */
export async function syncEnvironmentVariables(
  originalVars: Record<string, string>,
  updatedVars: Record<string, string>,
  activeEnvironmentId: string | null | undefined,
  api: EnvSyncApi
): Promise<EnvSyncResult> {
  if (!activeEnvironmentId) {
    return { syncedCount: 0, syncedKeys: [] };
  }

  const changed: [string, string][] = [];
  for (const [key, val] of Object.entries(updatedVars)) {
    if (originalVars[key] !== val) changed.push([key, String(val)]);
  }
  if (changed.length === 0) {
    return { syncedCount: 0, syncedKeys: [] };
  }

  const existingVars = await api.get<
    Array<{ id: string; key: string; value: string; local_value?: string | null }>
  >(`/environments/${activeEnvironmentId}/variables`);

  const existingMap = new Map<string, { id: string; current: string }>();
  for (const v of Array.isArray(existingVars) ? existingVars : []) {
    existingMap.set(v.key, { id: v.id, current: effectiveValue(v) });
  }

  const syncedKeys: string[] = [];
  for (const [key, val] of changed) {
    const existing = existingMap.get(key);
    if (existing) {
      if (existing.current !== val) {
        await api.put(`/variables/${existing.id}/local-value`, { value: val });
        syncedKeys.push(key);
      }
    } else {
      await api.post(`/environments/${activeEnvironmentId}/variables`, {
        key,
        value: '',
        is_sensitive: false,
        local_value: val,
      });
      syncedKeys.push(key);
    }
  }

  return { syncedCount: syncedKeys.length, syncedKeys };
}
