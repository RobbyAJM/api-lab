import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UPDATER_PREFS,
  OFFLINE_RETRY_COOLDOWN_MS,
  UPDATER_PREFS_STORAGE_KEY,
  canRetryFailedScheduledCheck,
  formatLastCheckedLabel,
  formatNextCheckLabel,
  formatTime12Hour,
  getLocalDateKey,
  getMsUntilNextCheck,
  getNextScheduledCheckTime,
  getTodayScheduledTime,
  isAtOrPastDailySchedule,
  loadUpdaterPrefs,
  saveUpdaterPrefs,
  shouldMarkSlotConsumed,
  shouldRunScheduledCheck,
  type StorageLike,
} from './updateScheduler.ts';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

test('getLocalDateKey formats YYYY-MM-DD in local time', () => {
  const d = new Date(2026, 0, 5, 23, 59, 0, 0);
  assert.equal(getLocalDateKey(d), '2026-01-05');
});

test('getTodayScheduledTime returns 10:00:00.000 local time', () => {
  const now = new Date(2026, 11, 2, 14, 22, 15, 500);
  const slot = getTodayScheduledTime(now);
  assert.equal(slot.getFullYear(), 2026);
  assert.equal(slot.getMonth(), 11);
  assert.equal(slot.getDate(), 2);
  assert.equal(slot.getHours(), 10);
  assert.equal(slot.getMinutes(), 0);
  assert.equal(slot.getSeconds(), 0);
  assert.equal(slot.getMilliseconds(), 0);
});

test('shouldRunScheduledCheck: waits before 10:00 AM, fires at 10:00 AM, catches up at 11:00 AM', () => {
  const before10 = new Date(2026, 11, 2, 9, 59, 59, 999);
  const exact10 = new Date(2026, 11, 2, 10, 0, 0, 0);
  const at11 = new Date(2026, 11, 2, 11, 0, 0, 0);

  assert.equal(isAtOrPastDailySchedule(before10), false);
  assert.equal(shouldRunScheduledCheck(before10, null, true), false);
  assert.equal(shouldRunScheduledCheck(before10, '2026-12-01', true), false);

  assert.equal(isAtOrPastDailySchedule(exact10), true);
  assert.equal(shouldRunScheduledCheck(exact10, null, true), true);
  assert.equal(shouldRunScheduledCheck(exact10, '2026-12-01', true), true);

  // User opened at 11:00 AM and today's check hasn't triggered yet -> trigger immediately
  assert.equal(shouldRunScheduledCheck(at11, null, true), true);
  assert.equal(shouldRunScheduledCheck(at11, '2026-12-01', true), true);

  // Already triggered today -> do not re-trigger
  assert.equal(shouldRunScheduledCheck(at11, '2026-12-02', true), false);

  // Disabled -> never auto-triggers
  assert.equal(shouldRunScheduledCheck(at11, null, false), false);
});

test('shouldMarkSlotConsumed: manual check before 10:00 AM does not consume 10:00 AM slot', () => {
  assert.equal(shouldMarkSlotConsumed(new Date(2026, 11, 2, 9, 30, 0, 0)), false);
  assert.equal(shouldMarkSlotConsumed(new Date(2026, 11, 2, 10, 0, 0, 0)), true);
  assert.equal(shouldMarkSlotConsumed(new Date(2026, 11, 2, 15, 0, 0, 0)), true);
});

test('getNextScheduledCheckTime & getMsUntilNextCheck handle before/due/done and year rollover', () => {
  // 08:30 AM -> waits 90 minutes for today 10:00 AM
  const morning = new Date(2026, 11, 2, 8, 30, 0, 0);
  const nextMorning = getNextScheduledCheckTime(morning, '2026-12-01');
  assert.equal(getLocalDateKey(nextMorning), '2026-12-02');
  assert.equal(nextMorning.getHours(), 10);
  assert.equal(getMsUntilNextCheck(morning, '2026-12-01'), 90 * 60 * 1000);

  // 11:00 AM not checked today -> due immediately (0ms)
  const lateUnchecked = new Date(2026, 11, 2, 11, 0, 0, 0);
  assert.equal(getMsUntilNextCheck(lateUnchecked, '2026-12-01'), 0);

  // Dec 31 at 11:00 AM already checked -> rolls over cleanly to Jan 1 10:00 AM next year
  const nye = new Date(2026, 11, 31, 11, 0, 0, 0);
  const nextYear = getNextScheduledCheckTime(nye, '2026-12-31');
  assert.equal(getLocalDateKey(nextYear), '2027-01-01');
  assert.equal(nextYear.getHours(), 10);
  assert.equal(nextYear.getMinutes(), 0);
  assert.equal(getMsUntilNextCheck(nye, '2026-12-31'), 23 * 60 * 60 * 1000);
});

test('canRetryFailedScheduledCheck enforces cooldown between background retries', () => {
  const base = 1_000_000;
  assert.equal(canRetryFailedScheduledCheck(base, null), true);
  assert.equal(canRetryFailedScheduledCheck(base + 1_000, base), false);
  assert.equal(
    canRetryFailedScheduledCheck(base + OFFLINE_RETRY_COOLDOWN_MS - 1, base),
    false
  );
  assert.equal(
    canRetryFailedScheduledCheck(base + OFFLINE_RETRY_COOLDOWN_MS, base),
    true
  );
});

test('loadUpdaterPrefs & saveUpdaterPrefs round-trip and handle corrupt storage', () => {
  const storage = createMemoryStorage();
  assert.deepEqual(loadUpdaterPrefs(storage), DEFAULT_UPDATER_PREFS);

  saveUpdaterPrefs(
    {
      autoCheckEnabled: false,
      lastScheduledCheckDate: '2026-12-02',
      lastCheckedAt: '2026-12-02T03:00:00.000Z',
    },
    storage
  );
  assert.deepEqual(loadUpdaterPrefs(storage), {
    autoCheckEnabled: false,
    lastScheduledCheckDate: '2026-12-02',
    lastCheckedAt: '2026-12-02T03:00:00.000Z',
  });

  const corrupt = createMemoryStorage({ [UPDATER_PREFS_STORAGE_KEY]: '{not-json' });
  assert.deepEqual(loadUpdaterPrefs(corrupt), DEFAULT_UPDATER_PREFS);

  const invalidDate = createMemoryStorage({
    [UPDATER_PREFS_STORAGE_KEY]: JSON.stringify({
      autoCheckEnabled: true,
      lastScheduledCheckDate: 'invalid',
      lastCheckedAt: '',
    }),
  });
  assert.deepEqual(loadUpdaterPrefs(invalidDate), DEFAULT_UPDATER_PREFS);
});

test('format helpers produce crisp local-time labels', () => {
  assert.equal(formatTime12Hour(new Date(2026, 11, 2, 0, 5)), '12:05 AM');
  assert.equal(formatTime12Hour(new Date(2026, 11, 2, 10, 0)), '10:00 AM');
  assert.equal(formatTime12Hour(new Date(2026, 11, 2, 12, 30)), '12:30 PM');
  assert.equal(formatTime12Hour(new Date(2026, 11, 2, 15, 7)), '3:07 PM');

  const morning = new Date(2026, 11, 2, 8, 30);
  const afternoon = new Date(2026, 11, 2, 14, 0);

  assert.equal(formatNextCheckLabel(morning, null, false), 'Disabled');
  assert.equal(formatNextCheckLabel(morning, null, true), 'Today at 10:00 AM');
  assert.equal(formatNextCheckLabel(afternoon, null, true), 'Due now');
  assert.equal(formatNextCheckLabel(afternoon, '2026-12-02', true), 'Tomorrow at 10:00 AM');

  assert.equal(formatLastCheckedLabel(null, afternoon), 'Never');
  assert.equal(formatLastCheckedLabel('not-a-date', afternoon), 'Never');
  assert.equal(
    formatLastCheckedLabel(new Date(2026, 11, 2, 10, 0).toISOString(), afternoon),
    'Today at 10:00 AM'
  );
  assert.equal(
    formatLastCheckedLabel(new Date(2026, 11, 1, 10, 15).toISOString(), afternoon),
    'Yesterday at 10:15 AM'
  );
  assert.equal(
    formatLastCheckedLabel(new Date(2026, 10, 28, 14, 5).toISOString(), afternoon),
    '2026-11-28 · 2:05 PM'
  );
});
