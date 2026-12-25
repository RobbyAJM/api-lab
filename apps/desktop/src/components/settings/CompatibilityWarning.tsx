import React from 'react';
import { AlertTriangle } from 'lucide-react';

/** A warning that the app and its server do not match. Never blocks anything. */
export const CompatibilityWarning: React.FC<{ message: string }> = ({ message }) => (
  <p
    role="status"
    className="flex items-start gap-2 border border-amber-700/70 bg-amber-950/20 rounded px-3 py-2 text-xs text-amber-200"
  >
    <AlertTriangle size={14} className="flex-shrink-0 mt-0.5 text-amber-400" />
    <span className="min-w-0 break-words">{message}</span>
  </p>
);
