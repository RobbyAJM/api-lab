import { useEffect } from 'react';
import { useUpdateStore } from '../store/useUpdateStore';
import {
  SCHEDULER_HEARTBEAT_MS,
  canRetryFailedScheduledCheck,
  getMsUntilNextCheck,
  shouldRunScheduledCheck,
} from '../utils/updateScheduler';
import { isTauriRuntime } from '../utils/appVersion';

/**
 * Schedules automatic daily update checks at 10:00 AM user local time.
 * If API Lab is opened later in the day (e.g., 11:00 AM) and today's check has
 * not yet run, triggers immediately. Uses a 60s heartbeat + exact short timer
 * + focus/visibility/online listeners to stay resilient across OS sleep and DST.
 */
export function useAutoUpdateScheduler(): void {
  const autoCheckEnabled = useUpdateStore((s) => s.autoCheckEnabled);
  const lastScheduledCheckDate = useUpdateStore((s) => s.lastScheduledCheckDate);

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
      if (shouldRunScheduledCheck(now, state.lastScheduledCheckDate, state.autoCheckEnabled)) {
        if (
          bypassRetryCooldown ||
          canRetryFailedScheduledCheck(now.getTime(), state.lastFailedAutoAttemptAt)
        ) {
          void state.checkForUpdates({ source: 'scheduled' });
        }
        return;
      }

      clearExactTimer();
      const msUntilNext = getMsUntilNextCheck(now, state.lastScheduledCheckDate);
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
  }, [autoCheckEnabled, lastScheduledCheckDate]);
}
