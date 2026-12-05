import { create } from 'zustand';
import type { ApiError } from '../utils/apiError.ts';
import {
  addToast,
  dismissToast,
  snapshotApiError,
  type ErrorToast,
} from '../utils/errorToasts.ts';

interface ErrorToastState {
  toasts: ErrorToast[];
  /** Show every toast instead of only the newest three. */
  expanded: boolean;
  pushApiError: (error: ApiError) => void;
  dismiss: (id: string) => void;
  dismissAll: () => void;
  setExpanded: (expanded: boolean) => void;
}

let nextId = 0;

export const useErrorToastStore = create<ErrorToastState>((set) => ({
  toasts: [],
  expanded: false,
  pushApiError: (error) =>
    set((state) => ({
      toasts: addToast(state.toasts, snapshotApiError(error), `api-error-${++nextId}`, Date.now()),
    })),
  dismiss: (id) =>
    set((state) => {
      const toasts = dismissToast(state.toasts, id);
      return { toasts, expanded: toasts.length === 0 ? false : state.expanded };
    }),
  dismissAll: () => set({ toasts: [], expanded: false }),
  setExpanded: (expanded) => set({ expanded }),
}));
