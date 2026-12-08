/** Automatic update checks run once per hour, measured from the last completed check. */
export const AUTO_CHECK_INTERVAL_MS = 60 * 60 * 1000;
export const UPDATER_PREFS_STORAGE_KEY = 'api_lab_updater_prefs';
export const OFFLINE_RETRY_COOLDOWN_MS = 30 * 60 * 1000;
export const SCHEDULER_HEARTBEAT_MS = 60 * 1000;

export interface UpdaterPreferences {
  autoCheckEnabled: boolean;
  /** ISO-8601 timestamp of the most recent completed update check (scheduled or manual). */
  lastCheckedAt: string | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEFAULT_UPDATER_PREFS: UpdaterPreferences = {
  autoCheckEnabled: true,
  lastCheckedAt: null,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a Date into a local calendar date key (`YYYY-MM-DD`) using the user's
 * local timezone (never UTC).
 */
export function getLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseCheckedAtMs(lastCheckedAt: string | null): number | null {
  if (!lastCheckedAt) return null;
  const ms = new Date(lastCheckedAt).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Computes the next Date when an automatic check should occur:
 * - Never checked (or unparseable timestamp) -> `now` (due immediately)
 * - Last check was an hour or more ago -> `now` (due immediately, e.g. after launch or sleep)
 * - Otherwise -> one hour after the last completed check
 * A last-checked timestamp in the future (clock skew) is clamped so the next check
 * is never more than one interval away.
 */
export function getNextScheduledCheckTime(
  now: Date,
  lastCheckedAt: string | null,
  intervalMs: number = AUTO_CHECK_INTERVAL_MS
): Date {
  const lastMs = parseCheckedAtMs(lastCheckedAt);
  if (lastMs === null) {
    return new Date(now.getTime());
  }
  const nowMs = now.getTime();
  const dueMs = Math.min(lastMs + intervalMs, nowMs + intervalMs);
  return new Date(Math.max(dueMs, nowMs));
}

/**
 * Returns milliseconds remaining until the next hourly check (0 when due).
 */
export function getMsUntilNextCheck(
  now: Date,
  lastCheckedAt: string | null,
  intervalMs: number = AUTO_CHECK_INTERVAL_MS
): number {
  const next = getNextScheduledCheckTime(now, lastCheckedAt, intervalMs);
  return Math.max(0, next.getTime() - now.getTime());
}

/**
 * Determines whether an automatic scheduled update check should run right now:
 * enabled, and at least one hour has passed since the last completed check
 * (or no check has ever completed).
 */
export function shouldRunScheduledCheck(
  now: Date,
  lastCheckedAt: string | null,
  autoCheckEnabled: boolean,
  intervalMs: number = AUTO_CHECK_INTERVAL_MS
): boolean {
  if (!autoCheckEnabled) {
    return false;
  }
  return getMsUntilNextCheck(now, lastCheckedAt, intervalMs) === 0;
}

/**
 * Determines whether an automatic update check should run right now, taking app launch
 * into account:
 * - Auto-check disabled -> never.
 * - First evaluation after API Lab opens (`launchCheckDone === false`) -> always, regardless
 *   of how recently the previous session checked, so users see updates as soon as they open the app.
 * - Afterwards -> the regular hourly cadence from {@link shouldRunScheduledCheck}.
 */
export function shouldRunAutoCheck(
  now: Date,
  lastCheckedAt: string | null,
  autoCheckEnabled: boolean,
  launchCheckDone: boolean,
  intervalMs: number = AUTO_CHECK_INTERVAL_MS
): boolean {
  if (!autoCheckEnabled) {
    return false;
  }
  if (!launchCheckDone) {
    return true;
  }
  return shouldRunScheduledCheck(now, lastCheckedAt, autoCheckEnabled, intervalMs);
}

/**
 * Returns whether enough time has elapsed since a failed background check attempt
 * to retry automatically on the periodic heartbeat.
 */
export function canRetryFailedScheduledCheck(
  nowMs: number,
  lastFailedAttemptMs: number | null,
  cooldownMs: number = OFFLINE_RETRY_COOLDOWN_MS
): boolean {
  if (lastFailedAttemptMs === null) {
    return true;
  }
  return nowMs - lastFailedAttemptMs >= cooldownMs;
}

/**
 * Loads persisted updater preferences safely from storage.
 */
export function loadUpdaterPrefs(storage?: StorageLike): UpdaterPreferences {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!store) return { ...DEFAULT_UPDATER_PREFS };
    const raw = store.getItem(UPDATER_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UPDATER_PREFS };
    const parsed = JSON.parse(raw) as Partial<UpdaterPreferences>;
    return {
      autoCheckEnabled:
        typeof parsed.autoCheckEnabled === 'boolean'
          ? parsed.autoCheckEnabled
          : DEFAULT_UPDATER_PREFS.autoCheckEnabled,
      lastCheckedAt:
        typeof parsed.lastCheckedAt === 'string' && parsed.lastCheckedAt.trim().length > 0
          ? parsed.lastCheckedAt
          : null,
    };
  } catch {
    return { ...DEFAULT_UPDATER_PREFS };
  }
}

/**
 * Persists updater preferences safely to storage.
 */
export function saveUpdaterPrefs(
  prefs: UpdaterPreferences,
  storage?: StorageLike
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!store) return;
    store.setItem(UPDATER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or restricted-context failures
  }
}

/**
 * Formats a local Date into concise 12-hour clock time (e.g., `10:00 AM`, `2:05 PM`).
 */
export function formatTime12Hour(date: Date): string {
  const hours24 = date.getHours();
  const period = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${pad2(date.getMinutes())} ${period}`;
}

/**
 * Formats the next scheduled automatic check label for display in Settings -> Update.
 */
export function formatNextCheckLabel(
  now: Date,
  lastCheckedAt: string | null,
  autoCheckEnabled: boolean
): string {
  if (!autoCheckEnabled) {
    return 'Disabled';
  }
  if (shouldRunScheduledCheck(now, lastCheckedAt, true)) {
    return 'Due now';
  }
  const next = getNextScheduledCheckTime(now, lastCheckedAt);
  const nextKey = getLocalDateKey(next);
  const todayKey = getLocalDateKey(now);
  const tomorrowKey = getLocalDateKey(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  );
  const timeStr = formatTime12Hour(next);
  if (nextKey === todayKey) {
    return `Today at ${timeStr}`;
  }
  if (nextKey === tomorrowKey) {
    return `Tomorrow at ${timeStr}`;
  }
  return `${nextKey} at ${timeStr}`;
}

/**
 * Formats the last completed update check timestamp for display in Settings -> Update.
 */
export function formatLastCheckedLabel(
  lastCheckedAt: string | null,
  now: Date = new Date()
): string {
  if (!lastCheckedAt) {
    return 'Never';
  }
  const parsed = new Date(lastCheckedAt);
  if (Number.isNaN(parsed.getTime())) {
    return 'Never';
  }
  const checkedKey = getLocalDateKey(parsed);
  const todayKey = getLocalDateKey(now);
  const yesterdayKey = getLocalDateKey(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  );
  const timeStr = formatTime12Hour(parsed);
  if (checkedKey === todayKey) {
    return `Today at ${timeStr}`;
  }
  if (checkedKey === yesterdayKey) {
    return `Yesterday at ${timeStr}`;
  }
  return `${checkedKey} · ${timeStr}`;
}
