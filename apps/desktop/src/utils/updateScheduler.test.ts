import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_CHECK_INTERVAL_MS,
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
  loadUpdaterPrefs,
  saveUpdaterPrefs,
  shouldRunAutoCheck,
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

const HOUR = 60 * 60 * 1000;

test('AUTO_CHECK_INTERVAL_MS is one hour', () => {
  assert.equal(AUTO_CHECK_INTERVAL_MS, HOUR);
});

test('shouldRunScheduledCheck: due when never checked, waits under an hour, fires at one hour', () => {
  const lastChecked = new Date(2026, 11, 2, 13, 2, 0, 0);
  const iso = lastChecked.toISOString();

  // Never checked (or unparseable) -> due immediately
  assert.equal(shouldRunScheduledCheck(lastChecked, null, true), true);
  assert.equal(shouldRunScheduledCheck(lastChecked, 'not-a-date', true), true);

  // Just checked / 59m59.999s later -> wait
  assert.equal(shouldRunScheduledCheck(lastChecked, iso, true), false);
  assert.equal(
    shouldRunScheduledCheck(new Date(lastChecked.getTime() + HOUR - 1), iso, true),
    false
  );

  // Exactly one hour, or long after (app reopened / woke from sleep) -> due
  assert.equal(shouldRunScheduledCheck(new Date(lastChecked.getTime() + HOUR), iso, true), true);
  assert.equal(
    shouldRunScheduledCheck(new Date(lastChecked.getTime() + 26 * HOUR), iso, true),
    true
  );

  // Disabled -> never auto-triggers
  assert.equal(shouldRunScheduledCheck(new Date(lastChecked.getTime() + 2 * HOUR), iso, false), false);
});

test('getNextScheduledCheckTime & getMsUntilNextCheck count down one hour from the last check', () => {
  const lastChecked = new Date(2026, 11, 2, 13, 2, 0, 0);
  const iso = lastChecked.toISOString();

  const later = new Date(lastChecked.getTime() + 20 * 60 * 1000);
  assert.equal(
    getNextScheduledCheckTime(later, iso).getTime(),
    lastChecked.getTime() + HOUR
  );
  assert.equal(getMsUntilNextCheck(later, iso), 40 * 60 * 1000);

  // Overdue -> due now (0ms)
  const overdue = new Date(lastChecked.getTime() + 3 * HOUR);
  assert.equal(getNextScheduledCheckTime(overdue, iso).getTime(), overdue.getTime());
  assert.equal(getMsUntilNextCheck(overdue, iso), 0);
  assert.equal(getMsUntilNextCheck(overdue, null), 0);

  // Last check timestamp in the future (clock moved back) -> at most one hour away
  const skewed = new Date(lastChecked.getTime() + 5 * HOUR).toISOString();
  assert.equal(getMsUntilNextCheck(lastChecked, skewed), HOUR);

  // Crosses midnight / year boundary cleanly
  const nye = new Date(2026, 11, 31, 23, 30, 0, 0);
  const next = getNextScheduledCheckTime(nye, nye.toISOString());
  assert.equal(getLocalDateKey(next), '2027-01-01');
  assert.equal(next.getHours(), 0);
  assert.equal(next.getMinutes(), 30);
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
      lastCheckedAt: '2026-12-02T03:00:00.000Z',
    },
    storage
  );
  assert.deepEqual(loadUpdaterPrefs(storage), {
    autoCheckEnabled: false,
    lastCheckedAt: '2026-12-02T03:00:00.000Z',
  });

  const corrupt = createMemoryStorage({ [UPDATER_PREFS_STORAGE_KEY]: '{not-json' });
  assert.deepEqual(loadUpdaterPrefs(corrupt), DEFAULT_UPDATER_PREFS);

  const invalidDate = createMemoryStorage({
    [UPDATER_PREFS_STORAGE_KEY]: JSON.stringify({
      autoCheckEnabled: true,
      lastScheduledCheckDate: '2026-12-01',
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

  const afternoon = new Date(2026, 11, 2, 14, 0);
  const lateNight = new Date(2026, 11, 2, 23, 30);

  assert.equal(formatNextCheckLabel(afternoon, null, false), 'Disabled');
  assert.equal(formatNextCheckLabel(afternoon, null, true), 'Due now');
  assert.equal(
    formatNextCheckLabel(afternoon, new Date(2026, 11, 2, 13, 2).toISOString(), true),
    'Today at 2:02 PM'
  );
  assert.equal(
    formatNextCheckLabel(afternoon, new Date(2026, 11, 2, 11, 0).toISOString(), true),
    'Due now'
  );
  assert.equal(
    formatNextCheckLabel(lateNight, lateNight.toISOString(), true),
    'Tomorrow at 12:30 AM'
  );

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

test('shouldRunAutoCheck runs immediately on launch even if last check was recent', () => {
  const now = new Date(2026, 11, 8, 10, 0, 0, 0);
  const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
  assert.equal(shouldRunAutoCheck(now, fiveMinutesAgo, true, false), true);
  assert.equal(shouldRunAutoCheck(now, null, true, false), true);
});

test('shouldRunAutoCheck never runs when auto-check is disabled, even on launch', () => {
  const now = new Date(2026, 11, 8, 10, 0, 0, 0);
  assert.equal(shouldRunAutoCheck(now, null, false, false), false);
  assert.equal(shouldRunAutoCheck(now, null, false, true), false);
});

test('shouldRunAutoCheck follows the hourly cadence after the launch check', () => {
  const now = new Date(2026, 11, 8, 10, 0, 0, 0);
  const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
  const overAnHourAgo = new Date(now.getTime() - HOUR - 1).toISOString();
  assert.equal(shouldRunAutoCheck(now, tenMinutesAgo, true, true), false);
  assert.equal(shouldRunAutoCheck(now, overAnHourAgo, true, true), true);
});
