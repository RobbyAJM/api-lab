/**
 * Wires the app-wide logger to the desktop runtime: global error capture, the
 * `log_frontend` sink, Rust → DevTools console forwarding, and the verbose preference.
 * Call once, before React renders.
 */

import { logger, type ForwardedRustEntry, type WireEntry } from './logger.ts';
import { installGlobalErrorCapture } from './errorCapture.ts';
import { getServerUrl } from './serverConfig.ts';
import { redactUrl } from './redact.ts';
import { copyDiagnostics } from './diagnosticsCollector.ts';

/**
 * Helpers for the DevTools console, e.g. `__apiLab.logTail(50)`.
 * Rust entries written before the page loaded (startup banner) are only in the log
 * file, so `logTail` is the way to see them from the console.
 */
export interface ApiLabConsoleHelpers {
  recentLogs: () => ReturnType<typeof logger.recent>;
  logTail: (lines?: number) => Promise<string[]>;
  copyDiagnostics: () => Promise<string>;
  setVerboseLogging: (enabled: boolean) => Promise<void>;
}

declare global {
  interface Window {
    __apiLab?: ApiLabConsoleHelpers;
  }
}

export const LOG_FORWARD_EVENT = 'log://entry';

let initialized = false;

function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function initDesktopLogging(): Promise<void> {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  installGlobalErrorCapture(window, console, logger);
  window.addEventListener('beforeunload', () => {
    void logger.flush();
  });

  window.__apiLab = {
    recentLogs: () => logger.recent(),
    logTail: async (lines = 50) => {
      if (!isTauri()) return logger.recent().map((e) => `${e.ts} ${e.level.toUpperCase()} ${e.scope}: ${e.message}`);
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke<string[]>('read_log_tail', { lines });
    },
    copyDiagnostics: () => copyDiagnostics(),
    setVerboseLogging: async (enabled: boolean) => {
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('set_verbose_logging', { enabled });
      }
      logger.setVerbose(enabled);
    },
  };

  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const { listen } = await import('@tauri-apps/api/event');
      logger.setSink((entries: WireEntry[]) => invoke('log_frontend', { entries }));
      await listen<ForwardedRustEntry>(LOG_FORWARD_EVENT, (event) => {
        logger.printForwarded(event.payload);
      });
      const info = await invoke<{ verbose: boolean }>('get_log_info');
      logger.setVerbose(Boolean(info.verbose));
    } catch (error) {
      logger.warn('logger', 'desktop log wiring failed', { error });
    }
  }

  logger.info(
    'app',
    'debug helpers: __apiLab.recentLogs(), __apiLab.logTail(50), __apiLab.copyDiagnostics(), __apiLab.setVerboseLogging(true)'
  );
  logger.info('app', 'frontend started', {
    serverUrl: redactUrl(getServerUrl()),
    userAgent: navigator.userAgent,
    language: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    devicePixelRatio: window.devicePixelRatio,
  });
}
