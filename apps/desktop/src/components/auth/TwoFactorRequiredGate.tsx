import React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ShieldAlert, ArrowRight, Layers, RefreshCw } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import type { TwoFactorRequirementReason } from '../../utils/twoFactor';

interface TwoFactorRequiredGateProps {
  reason: Exclude<TwoFactorRequirementReason, null>;
  workspaceName?: string;
}

export const TwoFactorRequiredGate: React.FC<TwoFactorRequiredGateProps> = ({
  reason,
  workspaceName,
}) => {
  const queryClient = useQueryClient();
  const { openSystemTab, workspaces } = useAppStore();
  const hasOtherWorkspaces = workspaces.length > 1;

  const handleRefresh = () => {
    queryClient.invalidateQueries({ queryKey: ['auth_me'] });
    queryClient.invalidateQueries({ queryKey: ['workspaces'] });
    queryClient.invalidateQueries({ queryKey: ['workspace_overviews'] });
  };

  return (
    <div className="flex-1 flex items-center justify-center p-8 bg-zinc-950 text-zinc-100">
      <div className="w-full max-w-md border border-zinc-800 bg-zinc-900/40 rounded-md p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded bg-amber-950/60 border border-amber-800/70 flex items-center justify-center flex-shrink-0">
            <ShieldAlert size={16} className="text-amber-400" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">
              Two-Factor Authentication Required
            </h2>
            <p className="text-[11px] text-zinc-400">
              {reason === 'server'
                ? 'This API Lab server requires every member to enable 2FA.'
                : `Workspace "${workspaceName || 'current workspace'}" requires all members to enable 2FA.`}
            </p>
          </div>
        </div>

        <p className="text-xs text-zinc-400 leading-relaxed">
          Set up an authenticator app in <span className="text-zinc-200 font-medium">Settings → Security</span>{' '}
          to unlock collections, environments, workflows, and real-time sync.
        </p>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => openSystemTab('settings', { section: 'security' })}
            className="px-3.5 py-1.5 bg-primary hover:bg-primary-hover text-white rounded text-xs font-medium flex items-center gap-1.5 transition"
          >
            <span>Set up 2FA now</span>
            <ArrowRight size={13} />
          </button>
          {reason === 'workspace' && hasOtherWorkspaces && (
            <button
              type="button"
              onClick={() => openSystemTab('workspaces')}
              className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-xs font-medium flex items-center gap-1.5 transition"
            >
              <Layers size={13} />
              <span>Switch workspace</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleRefresh}
            className="px-3 py-1.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 rounded text-xs font-medium flex items-center gap-1.5 transition"
            title="Re-check workspace 2FA requirement"
          >
            <RefreshCw size={12} />
            <span>Refresh</span>
          </button>
        </div>
      </div>
    </div>
  );
};
