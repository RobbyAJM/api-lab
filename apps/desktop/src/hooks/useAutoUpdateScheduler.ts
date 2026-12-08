import { useEffect } from 'react';
import { useUpdateStore } from '../store/useUpdateStore';
import {
  SCHEDULER_HEARTBEAT_MS,
  canRetryFailedScheduledCheck,
  getMsUntilNextCheck,
  shouldRunAutoCheck,
} from '../utils/updateScheduler';
import { isTauriRuntime } from '../utils/appVersion';

/**
 * Whether the one-off launch check has been triggered in this app process. Module-level
 * (not a ref) so StrictMode double effects and remounts don't re-trigger it.
 */
let launchCheckDone = false;

/**
 * Schedules automatic update checks. The first evaluation after API Lab opens checks
 * immediately, regardless of when the previous session last checked; after that, checks
 * run hourly, measured from the last completed check (scheduled or manual). If the app
 * wakes from sleep more than an hour after the last check, triggers immediately. Uses a 60s heartbeat + exact short timer
 * + focus/visibility/online listeners to stay resilient across OS sleep.
 */
export function useAutoUpdateScheduler(): void {
  const autoCheckEnabled = useUpdateStore((s) => s.autoCheckEnabled);
  const lastCheckedAt = useUpdateStore((s) => s.lastCheckedAt);

  useEffect(() => {
    if (!isTauriRuntime() || !autoCheckEnabled) {
      return;
    }

    let exactTimerId: number | null = null;

    const clearExactTimer = () => {
      if (exactTimerId !== null) {
        window.clearTimeout(exactTimerId);
        exactTimerId = null;
      }
    };

    const evaluate = (bypassRetryCooldown = false) => {
      const state = useUpdateStore.getState();
      if (!state.autoCheckEnabled) return;
      if (
        state.status === 'checking' ||
        state.status === 'downloading' ||
        state.status === 'installing' ||
        state.status === 'ready'
      ) {
        return;
      }

      const now = new Date();
      if (
        shouldRunAutoCheck(now, state.lastCheckedAt, state.autoCheckEnabled, launchCheckDone)
      ) {
        if (
          bypassRetryCooldown ||
          canRetryFailedScheduledCheck(now.getTime(), state.lastFailedAutoAttemptAt)
        ) {
          launchCheckDone = true;
          void state.checkForUpdates({ source: 'scheduled' });
        }
        return;
      }

      clearExactTimer();
      const msUntilNext = getMsUntilNextCheck(now, state.lastCheckedAt);
      if (msUntilNext > 0 && msUntilNext <= SCHEDULER_HEARTBEAT_MS + 1_000) {
        exactTimerId = window.setTimeout(() => {
          exactTimerId = null;
          evaluate(false);
        }, msUntilNext + 50);
      }
    };

    evaluate(true);

    const heartbeatId = window.setInterval(() => {
      evaluate(false);
    }, SCHEDULER_HEARTBEAT_MS);

    const handleFocus = () => evaluate(false);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        evaluate(false);
      }
    };
    const handleOnline = () => evaluate(true);

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      clearExactTimer();
      window.clearInterval(heartbeatId);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
    };
  }, [autoCheckEnabled, lastCheckedAt]);
}
