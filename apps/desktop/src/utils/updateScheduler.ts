export const DAILY_CHECK_HOUR = 10;
export const DAILY_CHECK_MINUTE = 0;
export const UPDATER_PREFS_STORAGE_KEY = 'api_lab_updater_prefs';
export const OFFLINE_RETRY_COOLDOWN_MS = 30 * 60 * 1000;
export const SCHEDULER_HEARTBEAT_MS = 60 * 1000;

export interface UpdaterPreferences {
  autoCheckEnabled: boolean;
  /** Local YYYY-MM-DD date key for which the daily 10:00 AM slot has been satisfied. */
  lastScheduledCheckDate: string | null;
  /** ISO-8601 timestamp of the most recent completed update check (scheduled or manual). */
  lastCheckedAt: string | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEFAULT_UPDATER_PREFS: UpdaterPreferences = {
  autoCheckEnabled: true,
  lastScheduledCheckDate: null,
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

/**
 * Returns today's 10:00:00.000 AM timestamp in the user's local timezone.
 */
export function getTodayScheduledTime(now: Date): Date {
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    DAILY_CHECK_HOUR,
    DAILY_CHECK_MINUTE,
    0,
    0
  );
}

/**
 * Returns true if `now` is at or after today's 10:00 AM local scheduled time.
 */
export function isAtOrPastDailySchedule(now: Date): boolean {
  return now.getTime() >= getTodayScheduledTime(now).getTime();
}

/**
 * Determines whether an automatic scheduled update check should run right now.
 * Triggers daily at 10:00 AM local time, and triggers immediately if opened later
 * in the day (e.g., 11:00 AM) when today's scheduled check has not yet completed.
 */
export function shouldRunScheduledCheck(
  now: Date,
  lastScheduledCheckDate: string | null,
  autoCheckEnabled: boolean
): boolean {
  if (!autoCheckEnabled) {
    return false;
  }
  if (!isAtOrPastDailySchedule(now)) {
    return false;
  }
  return lastScheduledCheckDate !== getLocalDateKey(now);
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
 * A check completed at or after 10:00 AM local time satisfies today's daily slot.
 * A manual check before 10:00 AM does not suppress today's 10:00 AM automatic check.
 */
export function shouldMarkSlotConsumed(now: Date): boolean {
  return isAtOrPastDailySchedule(now);
}

/**
 * Computes the next local Date when an automatic check should occur:
 * - Before 10:00 AM today -> today at 10:00:00 AM local
 * - At/after 10:00 AM today and not yet checked today -> `now` (due immediately)
 * - Already checked for today's slot -> tomorrow at 10:00:00 AM local
 */
export function getNextScheduledCheckTime(
  now: Date,
  lastScheduledCheckDate: string | null
): Date {
  const todaySlot = getTodayScheduledTime(now);
  if (now.getTime() < todaySlot.getTime()) {
    return todaySlot;
  }
  if (lastScheduledCheckDate !== getLocalDateKey(now)) {
    return new Date(now.getTime());
  }
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    DAILY_CHECK_HOUR,
    DAILY_CHECK_MINUTE,
    0,
    0
  );
}

/**
 * Returns milliseconds remaining until the next scheduled 10:00 AM check.
 */
export function getMsUntilNextCheck(
  now: Date,
  lastScheduledCheckDate: string | null
): number {
  const next = getNextScheduledCheckTime(now, lastScheduledCheckDate);
  return Math.max(0, next.getTime() - now.getTime());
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
      lastScheduledCheckDate:
        typeof parsed.lastScheduledCheckDate === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastScheduledCheckDate)
          ? parsed.lastScheduledCheckDate
          : null,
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
  lastScheduledCheckDate: string | null,
  autoCheckEnabled: boolean
): string {
  if (!autoCheckEnabled) {
    return 'Disabled';
  }
  if (shouldRunScheduledCheck(now, lastScheduledCheckDate, true)) {
    return 'Due now';
  }
  const next = getNextScheduledCheckTime(now, lastScheduledCheckDate);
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
