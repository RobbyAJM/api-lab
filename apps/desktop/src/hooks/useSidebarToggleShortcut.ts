import { useEffect } from 'react';
import { useAppStore } from '../store/useAppStore';
import { shouldToggleSidebarFromKeyEvent } from '../utils/sidebarLayout';

/**
 * Global Ctrl+B (Windows/Linux) / Cmd+B (macOS) handler that shows or hides the
 * main sidebar. Listens in the bubble phase so a focused component can claim
 * the chord first by calling `preventDefault()`. See
 * `shouldToggleSidebarFromKeyEvent` for the editor/input policy.
 */
export function useSidebarToggleShortcut(): void {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!shouldToggleSidebarFromKeyEvent(e)) return;
      e.preventDefault();
      useAppStore.getState().toggleSidebarCollapsed();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}
