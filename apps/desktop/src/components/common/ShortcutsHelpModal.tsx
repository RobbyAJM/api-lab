import React from 'react';
import { useAppStore } from '../../store/useAppStore';
import { ShortcutsList } from './ShortcutsList';
import { Keyboard, X } from 'lucide-react';

export const ShortcutsHelpModal: React.FC = () => {
  const { shortcutsHelpOpen, setShortcutsHelpOpen } = useAppStore();

  if (!shortcutsHelpOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overlay-backdrop-enter"
      onClick={() => setShortcutsHelpOpen(false)}
    >
      <div
        className="w-full max-w-lg bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overflow-hidden flex flex-col overlay-modal-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800 bg-zinc-900/60 select-none">
          <div className="flex items-center gap-2">
            <Keyboard size={16} className="text-zinc-300" />
            <h3 className="text-xs font-semibold text-zinc-100">Keyboard Shortcuts</h3>
          </div>
          <button
            onClick={() => setShortcutsHelpOpen(false)}
            className="text-zinc-500 hover:text-zinc-300 p-0.5"
          >
            <X size={14} />
          </button>
        </div>

        {/* Shortcuts List by Category (shared with Settings → Shortcuts) */}
        <div className="p-4 max-h-[70vh] overflow-y-auto">
          <ShortcutsList filterable autoFocusFilter />
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-zinc-800 bg-zinc-900/40 text-[11px] text-zinc-500 flex justify-between items-center select-none">
          <span>Shortcuts are active across workspace</span>
          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 border border-zinc-700/60">
            Esc to close
          </kbd>
        </div>
      </div>
    </div>
  );
};
