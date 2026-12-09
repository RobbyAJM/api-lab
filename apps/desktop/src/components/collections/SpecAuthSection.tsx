import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, KeyRound } from 'lucide-react';
import type { VariableSource } from '../../utils/variableHighlight';
import type { ResolvedInheritedAuth } from '../../utils/folderSettings';
import type { AuthFormState } from '../../utils/folderAuth';
import { SPEC_AUTH_TYPE_OPTIONS, specAuthSummary } from '../../utils/specFetchAuth';
import { FolderAuthPanel } from './FolderAuthPanel';

interface SpecAuthSectionProps {
  value: AuthFormState;
  onChange: (next: AuthFormState) => void;
  /** What "Inherit" resolves to (nearest folder or collection auth). */
  inheritedAuth: ResolvedInheritedAuth | null;
  variables?: VariableSource;
  disabled?: boolean;
  /** "Swagger JSON" or "reflection" — used in hint text. */
  target: 'swagger' | 'reflection';
}

/**
 * Collapsible "Authentication" row for spec import/sync dialogs. Controls only how the
 * spec (Swagger JSON / gRPC reflection) is fetched, never how endpoints authenticate.
 */
export const SpecAuthSection: React.FC<SpecAuthSectionProps> = ({
  value,
  onChange,
  inheritedAuth,
  variables,
  disabled,
  target,
}) => {
  const [open, setOpen] = useState(value.authType !== 'none');
  // Expand when a saved/selected auth is loaded so configured auth is visible.
  useEffect(() => {
    if (value.authType !== 'none') setOpen(true);
  }, [value.authType]);
  const what = target === 'swagger' ? 'the Swagger JSON request' : 'gRPC reflection calls';
  const active = value.authType !== 'none';

  return (
    <div className="border border-zinc-800 rounded">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex items-center justify-between px-2.5 h-8 text-[11px] text-zinc-300 hover:bg-zinc-900/60"
      >
        <span className="flex items-center gap-1.5 font-medium">
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <KeyRound size={12} className={active ? 'text-emerald-400' : 'text-zinc-500'} />
          Authentication
        </span>
        <span className={`font-mono ${active ? 'text-emerald-400' : 'text-zinc-500'}`}>
          {specAuthSummary(value)}
        </span>
      </button>
      {open && (
        <div className="border-t border-zinc-800 p-2.5">
          <FolderAuthPanel
            value={value}
            onChange={onChange}
            parentResolvedAuth={inheritedAuth}
            variables={variables}
            disabled={disabled}
            options={SPEC_AUTH_TYPE_OPTIONS}
            typeLabel="Auth Type"
            noneHint={`No authorization is sent with ${what}.`}
            inheritEmptyHint={`No collection or folder auth found; ${what} will be sent without authorization.`}
          />
        </div>
      )}
    </div>
  );
};
