import { create } from 'zustand';
import type { ContextMenuEntry } from '../utils/contextMenu';

export interface OpenContextMenuRequest {
  x: number;
  y: number;
  entries: ContextMenuEntry[];
}

interface ContextMenuState {
  menu: (OpenContextMenuRequest & { key: number }) | null;
  open: (request: OpenContextMenuRequest) => void;
  close: () => void;
}

let openCounter = 0;

/** State for the single shared app context menu rendered by `<ContextMenuHost />`. */
export const useContextMenuStore = create<ContextMenuState>((set) => ({
  menu: null,
  open: (request) => {
    openCounter += 1;
    set({ menu: { ...request, key: openCounter } });
  },
  close: () => set({ menu: null }),
}));

/** Imperatively opens the shared app context menu at a point with explicit entries. */
export function openContextMenu(request: OpenContextMenuRequest): void {
  useContextMenuStore.getState().open(request);
}
