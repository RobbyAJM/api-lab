import React from 'react';
import { Shield, FileCode } from 'lucide-react';
import { VariableInput } from '../common/VariableInput';
import { Select } from '../common/Select';
import type { VariableSource } from '../../utils/variableHighlight';
import type { ResolvedInheritedAuth } from '../../utils/folderSettings';
import { AUTH_TYPE_OPTIONS, type AuthFormState, type AuthType } from '../../utils/folderAuth';

interface FolderAuthPanelProps {
  value: AuthFormState;
  onChange: (next: AuthFormState) => void;
  /** What the folder would inherit when set to "inherit" (nearest parent folder or collection). */
  parentResolvedAuth: ResolvedInheritedAuth | null;
  variables?: VariableSource;
  disabled?: boolean;
  /** Auth type choices; defaults to the folder request-auth options. */
  options?: { value: AuthType; label: string }[];
  /** Hint shown for "inherit" when no parent auth exists. */
  inheritEmptyHint?: string;
  /** Hint shown when "none" is selected. */
  noneHint?: string;
  /** Label above the auth type picker. */
  typeLabel?: string;
}

/**
 * Authorization tab body for folder settings dialogs. Same auth types and fields
 * as collection-level auth; endpoints set to "inherit" pick this up, and it overrides
 * collection auth and parent folders.
 */
export const FolderAuthPanel: React.FC<FolderAuthPanelProps> = ({
  value,
  onChange,
  parentResolvedAuth,
  variables,
  disabled,
  options = AUTH_TYPE_OPTIONS,
  inheritEmptyHint = 'Endpoints inside this folder will inherit from the nearest parent folder or collection settings.',
  noneHint = 'Endpoints set to inherit inside this folder send no authorization, even if the collection defines one.',
  typeLabel = 'Authentication Type',
}) => {
  const set = <K extends keyof AuthFormState>(key: K, v: AuthFormState[K]) =>
    onChange({ ...value, [key]: v });

  return (
    <div className="space-y-3.5 text-xs">
      <div>
        <label className="block text-zinc-400 font-medium mb-1 text-[11px]">{typeLabel}</label>
        <Select
          value={value.authType}
          onChange={(val) => set('authType', val as AuthType)}
          options={options}
          fontMono
          disabled={disabled}
        />
      </div>

      {value.authType === 'inherit' && (
        <div className="p-3 bg-zinc-900 border border-zinc-800 rounded text-xs space-y-1">
          <div className="text-zinc-200 font-medium flex items-center gap-1.5">
            <Shield size={13} className="text-secondary" />
            <span>
              {parentResolvedAuth
                ? `Inherited from ${parentResolvedAuth.sourceType}: ${parentResolvedAuth.sourceName}`
                : 'No parent authorization configured'}
            </span>
          </div>
          <div className="text-zinc-400 text-[11px]">
            {parentResolvedAuth
              ? `Type: ${parentResolvedAuth.auth.auth_type.toUpperCase()}`
              : inheritEmptyHint}
          </div>
        </div>
      )}

      {value.authType === 'none' && (
        <div className="text-zinc-400 text-[11px]">{noneHint}</div>
      )}

      {value.authType === 'bearer' && (
        <div className="space-y-1.5">
          <label className="block text-zinc-400 font-medium text-[11px]">Bearer Token</label>
          <div className="bg-zinc-900 border border-zinc-800 rounded focus-within:border-primary h-8">
            <VariableInput
              value={value.token}
              onChange={(v) => set('token', v)}
              variables={variables}
              disabled={disabled}
              placeholder="{{TOKEN}} or raw-token"
              className="w-full h-full"
            />
          </div>
        </div>
      )}

      {value.authType === 'basic' && (
        <div className="space-y-2">
          <div>
            <label className="block text-zinc-400 font-medium mb-1 text-[11px]">Username</label>
            <input
              type="text"
              value={value.username}
              disabled={disabled}
              onChange={(e) => set('username', e.target.value)}
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:border-primary focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-zinc-400 font-medium mb-1 text-[11px]">Password</label>
            <input
              type="password"
              value={value.password}
              disabled={disabled}
              onChange={(e) => set('password', e.target.value)}
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:border-primary focus:outline-none"
            />
          </div>
        </div>
      )}

      {value.authType === 'custom' && (
        <div className="space-y-2">
          <div>
            <label className="block text-zinc-400 font-medium mb-1 text-[11px]">Header Name</label>
            <input
              type="text"
              value={value.headerName}
              disabled={disabled}
              onChange={(e) => set('headerName', e.target.value)}
              placeholder="X-API-KEY"
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:border-primary focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-zinc-400 font-medium mb-1 text-[11px]">Header Value</label>
            <div className="bg-zinc-900 border border-zinc-800 rounded focus-within:border-primary h-8">
              <VariableInput
                value={value.headerValue}
                onChange={(v) => set('headerValue', v)}
                variables={variables}
                disabled={disabled}
                placeholder="{{API_KEY}}"
                className="w-full h-full"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export type FolderSettingsTab = 'general' | 'auth' | 'scripts';

interface FolderSettingsTabsProps {
  active: FolderSettingsTab;
  onChange: (tab: FolderSettingsTab) => void;
  authType: AuthType;
  generalIcon: React.ReactNode;
  /** Number of script phases with code; shows the Scripts tab when provided. */
  scriptCount?: number;
}

/** Flush General / Authorization / Scripts tab strip used by the folder settings dialogs. */
export const FolderSettingsTabs: React.FC<FolderSettingsTabsProps> = ({ active, onChange, authType, generalIcon, scriptCount }) => {
  const tabClass = (tab: FolderSettingsTab) =>
    `py-2 px-3 font-medium border-b-2 transition flex items-center gap-1.5 ${
      active === tab ? 'border-primary text-zinc-100' : 'border-transparent text-zinc-400 hover:text-zinc-200'
    }`;
  return (
    <div className="flex border-b border-zinc-800/80 bg-zinc-900/40 px-4 text-xs select-none" role="tablist">
      <button type="button" role="tab" aria-selected={active === 'general'} onClick={() => onChange('general')} className={tabClass('general')}>
        {generalIcon}
        <span>General</span>
      </button>
      <button type="button" role="tab" aria-selected={active === 'auth'} onClick={() => onChange('auth')} className={tabClass('auth')}>
        <Shield size={12} />
        <span>Authorization</span>
        {authType !== 'inherit' && authType !== 'none' && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
      </button>
      {scriptCount !== undefined && (
        <button type="button" role="tab" aria-selected={active === 'scripts'} onClick={() => onChange('scripts')} className={tabClass('scripts')}>
          <FileCode size={12} />
          <span>Scripts</span>
          {scriptCount > 0 && <span className="text-[10px] font-mono text-zinc-500">{scriptCount}</span>}
        </button>
      )}
    </div>
  );
};
