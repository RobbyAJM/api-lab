import { effectiveValue } from './variableResolution.ts';

export interface EnvSyncApi {
  get: <T = any>(path: string) => Promise<T>;
  post: <T = any>(path: string, body: any) => Promise<T>;
  put: <T = any>(path: string, body: any) => Promise<T>;
}

/**
 * `api` with every call refused (before it is made) once `allowed()` turns false, e.g. after the
 * account that started the work signed out: a sync never writes for whoever signed in next.
 */
export function guardedEnvSyncApi(api: EnvSyncApi, allowed: () => boolean, message: string): EnvSyncApi {
  const check = () => {
    if (!allowed()) throw new Error(message);
  };
  return {
    get: async (path) => {
      check();
      return api.get(path);
    },
    post: async (path, body) => {
      check();
      return api.post(path, body);
    },
    put: async (path, body) => {
      check();
      return api.put(path, body);
    },
  };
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

  // Keys that already hold the requested value need no write: they count as confirmed even
  // when a later write fails.
  const alreadySet = changed.filter(([key, val]) => existingMap.get(key)?.current === val).map(([key]) => key);
  const syncedKeys: string[] = [];
  try {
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
  } catch (err) {
    throw new EnvSyncError(err instanceof Error ? err.message : String(err), syncedKeys, [...syncedKeys, ...alreadySet]);
  }

  return { syncedCount: syncedKeys.length, syncedKeys };
}

/** A sync that failed part way: `syncedKeys` were written before the failure. */
export class EnvSyncError extends Error {
  readonly syncedKeys: string[];
  /** Keys the environment holds as requested: the written ones plus those already equal. */
  readonly confirmedKeys: string[];
  constructor(message: string, syncedKeys: string[], confirmedKeys: string[] = syncedKeys) {
    super(message);
    this.name = 'EnvSyncError';
    this.syncedKeys = [...syncedKeys];
    this.confirmedKeys = [...confirmedKeys];
  }
}

/** Keys a failed sync left at their requested value (written or already equal; empty for other errors). */
export function partiallyConfirmedKeys(err: unknown): string[] {
  return err instanceof EnvSyncError ? err.confirmedKeys : [];
}

/** Keys a failed sync still wrote (empty for other errors). */
export function partiallySyncedKeys(err: unknown): string[] {
  return err instanceof EnvSyncError ? err.syncedKeys : [];
}
