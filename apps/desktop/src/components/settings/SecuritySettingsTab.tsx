import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Shield,
  ShieldCheck,
  ShieldAlert,
  Copy,
  Check,
  Download,
  RefreshCw,
  KeyRound,
  Lock,
} from 'lucide-react';
import { apiRequest } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import type {
  TwoFactorRecoveryCodesResponse,
  TwoFactorSetupResponse,
  TwoFactorStatusResponse,
} from '@api-lab/api-types';
import {
  formatRecoveryCodesText,
  isValidRecoveryInput,
  isValidTotpInput,
  normalizeRecoveryInput,
  normalizeTotpInput,
} from '../../utils/twoFactor';

const inputCls =
  'w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-primary';

export const SecuritySettingsTab: React.FC = () => {
  const queryClient = useQueryClient();
  const { token, user, setUserTotpEnabled, setServerTwoFactor } = useAppStore();

  // Enrollment state
  const [enrolling, setEnrolling] = useState(false);
  const [setupPassword, setSetupPassword] = useState('');
  const [setupData, setSetupData] = useState<TwoFactorSetupResponse | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [copiedSecret, setCopiedSecret] = useState(false);

  // One-time recovery codes display (after enrollment or regeneration)
  const [freshCodes, setFreshCodes] = useState<string[] | null>(null);
  const [codesConfirmed, setCodesConfirmed] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);

  // Regenerate recovery codes panel
  const [showRegenerate, setShowRegenerate] = useState(false);
  const [regenPassword, setRegenPassword] = useState('');
  const [regenCode, setRegenCode] = useState('');

  // Disable 2FA panel
  const [showDisable, setShowDisable] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const {
    data: status,
    isLoading,
    isError,
    error: statusError,
    refetch,
  } = useQuery<TwoFactorStatusResponse>({
    queryKey: ['two_factor_status', token],
    queryFn: async () => {
      const res = await apiRequest<TwoFactorStatusResponse>('/auth/2fa/status');
      setServerTwoFactor({
        enabled: res.server_enabled,
        required: res.server_required,
      });
      return res;
    },
    enabled: !!token,
    meta: { errorToast: false },
  });

  const invalidateAfter2faChange = () => {
    queryClient.invalidateQueries({ queryKey: ['two_factor_status'] });
    queryClient.invalidateQueries({ queryKey: ['auth_me'] });
    queryClient.invalidateQueries({ queryKey: ['workspaces'] });
    queryClient.invalidateQueries({ queryKey: ['workspace_overviews'] });
    queryClient.invalidateQueries({ queryKey: ['collections'] });
    queryClient.invalidateQueries({ queryKey: ['environments'] });
    queryClient.invalidateQueries({ queryKey: ['workflows'] });
    queryClient.invalidateQueries({ queryKey: ['members'] });
  };

  const setupMutation = useMutation({
    mutationFn: (current_password: string) =>
      apiRequest<TwoFactorSetupResponse>('/auth/2fa/setup', {
        method: 'POST',
        body: JSON.stringify({ current_password }),
      }),
    onSuccess: (data) => {
      setSetupData(data);
      setSetupPassword('');
      setErrorMsg(null);
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Failed to start 2FA setup'),
    meta: { errorToast: false },
  });

  const verifySetupMutation = useMutation({
    mutationFn: (code: string) =>
      apiRequest<TwoFactorRecoveryCodesResponse>('/auth/2fa/verify-setup', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),
    onSuccess: (data) => {
      setUserTotpEnabled(true);
      setFreshCodes(data.recovery_codes);
      setCodesConfirmed(false);
      setSetupData(null);
      setEnrolling(false);
      setVerifyCode('');
      setErrorMsg(null);
      setSuccessMsg('Two-factor authentication is now enabled. Save your recovery codes below.');
      invalidateAfter2faChange();
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Invalid verification code'),
    meta: { errorToast: false },
  });

  const regenerateMutation = useMutation({
    mutationFn: (payload: { current_password: string; code: string }) =>
      apiRequest<TwoFactorRecoveryCodesResponse>('/auth/2fa/recovery-codes/regenerate', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: (data) => {
      setFreshCodes(data.recovery_codes);
      setCodesConfirmed(false);
      setShowRegenerate(false);
      setRegenPassword('');
      setRegenCode('');
      setErrorMsg(null);
      setSuccessMsg('Recovery codes regenerated. Previous codes are no longer valid.');
      queryClient.invalidateQueries({ queryKey: ['two_factor_status'] });
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Failed to regenerate recovery codes'),
    meta: { errorToast: false },
  });

  const disableMutation = useMutation({
    mutationFn: (payload: { current_password: string; code: string }) =>
      apiRequest<{ message: string }>('/auth/2fa/disable', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      setUserTotpEnabled(false);
      setShowDisable(false);
      setDisablePassword('');
      setDisableCode('');
      setFreshCodes(null);
      setErrorMsg(null);
      setSuccessMsg('Two-factor authentication has been disabled.');
      invalidateAfter2faChange();
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Failed to disable 2FA'),
    meta: { errorToast: false },
  });

  const handleCopySecret = async () => {
    if (!setupData) return;
    try {
      await navigator.clipboard.writeText(setupData.secret);
      setErrorMsg(null);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      setCopiedSecret(false);
      setErrorMsg('Failed to copy setup key to clipboard. Please copy it manually.');
    }
  };

  const handleCopyCodes = async () => {
    if (!freshCodes) return;
    try {
      await navigator.clipboard.writeText(freshCodes.join('\n'));
      setErrorMsg(null);
      setCopiedCodes(true);
      setTimeout(() => setCopiedCodes(false), 2000);
    } catch {
      setCopiedCodes(false);
      setErrorMsg('Failed to copy recovery codes to clipboard. Please download or copy them manually.');
    }
  };

  const handleDownloadCodes = () => {
    if (!freshCodes) return;
    const text = formatRecoveryCodesText(user?.email || 'account', freshCodes);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'api-lab-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  if (isError && !status) {
    return (
      <div className="p-4 border border-red-900/70 bg-red-950/20 rounded space-y-2.5">
        <div className="text-xs font-semibold text-red-200">
          Failed to load two-factor authentication status
        </div>
        <p className="text-xs text-zinc-400">
          {(statusError as Error | null)?.message || 'Unable to reach the server.'}
        </p>
        <button
          type="button"
          onClick={() => void refetch()}
          className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-xs font-medium inline-flex items-center gap-1.5 transition"
        >
          <RefreshCw size={12} />
          <span>Retry</span>
        </button>
      </div>
    );
  }

  if (isLoading || !status) {
    return (
      <div className="text-xs text-zinc-500 py-4">Loading two-factor authentication status...</div>
    );
  }

  if (!status.server_enabled) {
    return (
      <div className="p-4 border border-zinc-800 rounded bg-zinc-900/40 space-y-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
          <Shield size={14} className="text-zinc-500" />
          <span>Two-Factor Authentication is Disabled</span>
        </div>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Two-factor authentication is currently turned off on this API Lab server. Ask your server
          administrator to set <code className="font-mono text-zinc-300">API_LAB_2FA_ENABLED=true</code>{' '}
          if your team wants to use authenticator-based 2FA.
        </p>
      </div>
    );
  }

  const cannotDisableReason = status.server_required
    ? 'Required globally by this server (API_LAB_2FA_REQUIRED).'
    : status.required_by_workspaces.length > 0
    ? `Required by workspace${status.required_by_workspaces.length > 1 ? 's' : ''}: ${status.required_by_workspaces.join(', ')}.`
    : null;

  return (
    <div className="space-y-5 select-text">
      {isError && status && (
        <div className="p-2.5 bg-red-950/60 border border-red-800/80 rounded text-red-300 text-xs flex items-center justify-between gap-2">
          <span>Failed to refresh two-factor status. Showing the last loaded status.</span>
          <button
            type="button"
            onClick={() => void refetch()}
            className="px-2 py-0.5 bg-red-900/60 hover:bg-red-800/60 text-red-100 rounded text-[11px] font-medium inline-flex items-center gap-1 flex-shrink-0 transition"
          >
            <RefreshCw size={11} />
            <span>Retry</span>
          </button>
        </div>
      )}
      {errorMsg && (
        <div className="p-2.5 bg-red-950/60 border border-red-800/80 rounded text-red-300 text-xs">
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div className="p-2.5 bg-emerald-950/60 border border-emerald-800/80 rounded text-emerald-300 text-xs">
          {successMsg}
        </div>
      )}

      {/* Fresh one-time recovery codes */}
      {freshCodes && (
        <section className="p-4 border border-amber-700/70 bg-amber-950/20 rounded space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-xs font-semibold text-amber-200 flex items-center gap-1.5">
                <KeyRound size={13} />
                Save Your Recovery Codes
              </h3>
              <p className="text-[11px] text-zinc-400 mt-0.5 leading-relaxed">
                These single-use codes are shown only once. Store them in a password manager so you
                can regain access if you lose your authenticator app.
              </p>
            </div>
            <div className="flex items-center gap-1.5 flex-shrink-0">
              <button
                type="button"
                onClick={handleCopyCodes}
                className="px-2.5 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-[11px] font-medium flex items-center gap-1.5 transition"
              >
                {copiedCodes ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                <span>{copiedCodes ? 'Copied' : 'Copy all'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadCodes}
                className="px-2.5 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-[11px] font-medium flex items-center gap-1.5 transition"
              >
                <Download size={12} />
                <span>Download .txt</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 p-3 bg-zinc-950 border border-zinc-800 rounded font-mono text-xs text-zinc-100">
            {freshCodes.map((code) => (
              <div key={code} className="px-2 py-1 bg-zinc-900/70 rounded text-center tracking-wider">
                {code}
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={codesConfirmed}
                onChange={(e) => setCodesConfirmed(e.target.checked)}
                className="rounded border-zinc-700 bg-zinc-900 text-primary focus:ring-0"
              />
              <span>I have stored these recovery codes in a safe place</span>
            </label>
            <button
              type="button"
              disabled={!codesConfirmed}
              onClick={() => {
                setFreshCodes(null);
                setCodesConfirmed(false);
              }}
              className="px-3 py-1 bg-primary hover:bg-primary-hover disabled:opacity-40 text-white rounded text-xs font-medium transition"
            >
              Done
            </button>
          </div>
        </section>
      )}

      {/* Status header */}
      <section className="p-4 border border-zinc-800 rounded space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              {status.enabled ? (
                <ShieldCheck size={15} className="text-emerald-400" />
              ) : (
                <ShieldAlert size={15} className="text-amber-400" />
              )}
              <h3 className="text-xs font-semibold text-zinc-100">
                Authenticator App (TOTP)
              </h3>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono uppercase tracking-wider border ${
                  status.enabled
                    ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-700/70'
                }`}
              >
                {status.enabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              {status.enabled
                ? `Enabled${status.enabled_at ? ` on ${new Date(status.enabled_at).toLocaleDateString()}` : ''}. ${status.recovery_codes_remaining} single-use recovery code${status.recovery_codes_remaining === 1 ? '' : 's'} remaining.`
                : 'Protect your account with a 6-digit time-based code from Google Authenticator, 1Password, Bitwarden, or any TOTP app.'}
            </p>
            {cannotDisableReason && (
              <p className="text-[11px] text-amber-300/90 flex items-center gap-1.5 pt-0.5">
                <Lock size={11} />
                <span>{cannotDisableReason}</span>
              </p>
            )}
          </div>

          {!status.enabled && !enrolling && (
            <button
              type="button"
              onClick={() => {
                setEnrolling(true);
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
              className="px-3 py-1.5 bg-primary hover:bg-primary-hover text-white rounded text-xs font-medium flex-shrink-0 transition"
            >
              Enable 2FA
            </button>
          )}
        </div>

        {/* Enrollment Step 1: Confirm password */}
        {!status.enabled && enrolling && !setupData && (
          <form
            className="pt-3 border-t border-zinc-800/80 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              setErrorMsg(null);
              setupMutation.mutate(setupPassword);
            }}
          >
            <p className="text-xs text-zinc-300">
              Confirm your current password to generate a new authenticator key.
            </p>
            <div className="flex items-center gap-2 max-w-md">
              <input
                type="password"
                required
                autoFocus
                value={setupPassword}
                onChange={(e) => setSetupPassword(e.target.value)}
                placeholder="Current password"
                className={inputCls}
              />
              <button
                type="submit"
                disabled={setupMutation.isPending || !setupPassword}
                className="px-3 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white rounded text-xs font-medium flex-shrink-0 transition"
              >
                {setupMutation.isPending ? 'Generating...' : 'Continue'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEnrolling(false);
                  setSetupPassword('');
                  setErrorMsg(null);
                }}
                className="px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {/* Enrollment Step 2: Scan QR & verify first 6-digit code */}
        {!status.enabled && setupData && (
          <div className="pt-3 border-t border-zinc-800/80 space-y-4">
            <div className="flex flex-col sm:flex-row gap-4 items-start">
              <div
                className="p-2 bg-white rounded border border-zinc-700 flex-shrink-0 w-[184px] h-[184px] [&>svg]:w-full [&>svg]:h-full"
                dangerouslySetInnerHTML={{ __html: setupData.qr_svg }}
              />
              <div className="flex-1 min-w-0 space-y-3">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-zinc-200">
                    1. Scan QR code with your authenticator app
                  </div>
                  <p className="text-[11px] text-zinc-400 leading-relaxed">
                    Or enter this setup key manually:
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 px-2.5 py-1.5 bg-zinc-950 border border-zinc-800 rounded font-mono text-[11px] text-zinc-200 tracking-wider break-all">
                      {setupData.secret}
                    </code>
                    <button
                      type="button"
                      onClick={handleCopySecret}
                      className="px-2.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-[11px] flex items-center gap-1 flex-shrink-0 transition"
                    >
                      {copiedSecret ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                      <span>{copiedSecret ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                </div>

                <form
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setErrorMsg(null);
                    verifySetupMutation.mutate(normalizeTotpInput(verifyCode));
                  }}
                >
                  <label className="block text-xs font-medium text-zinc-200">
                    2. Enter the 6-digit code to activate
                  </label>
                  <div className="flex items-center gap-2 max-w-xs">
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={7}
                      autoFocus
                      value={verifyCode}
                      onChange={(e) => setVerifyCode(normalizeTotpInput(e.target.value))}
                      placeholder="000000"
                      className="w-32 bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-sm tracking-[0.25em] text-center text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-primary"
                    />
                    <button
                      type="submit"
                      disabled={verifySetupMutation.isPending || !isValidTotpInput(verifyCode)}
                      className="px-3 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white rounded text-xs font-medium transition"
                    >
                      {verifySetupMutation.isPending ? 'Verifying...' : 'Verify & Enable'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSetupData(null);
                        setEnrolling(false);
                        setVerifyCode('');
                        setErrorMsg(null);
                      }}
                      className="px-2 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
                    >
                      Cancel
                    </button>
                  </div>
                  <p className="text-[11px] text-zinc-500">
                    Enabling 2FA will sign out any other active sessions on your account.
                  </p>
                </form>
              </div>
            </div>
          </div>
        )}

        {/* Active 2FA actions */}
        {status.enabled && (
          <div className="pt-3 border-t border-zinc-800/80 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowRegenerate((v) => !v);
                  setShowDisable(false);
                  setErrorMsg(null);
                }}
                className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-xs font-medium flex items-center gap-1.5 transition"
              >
                <RefreshCw size={12} />
                <span>Regenerate recovery codes</span>
              </button>

              <button
                type="button"
                disabled={!!cannotDisableReason}
                title={cannotDisableReason || 'Disable two-factor authentication'}
                onClick={() => {
                  setShowDisable((v) => !v);
                  setShowRegenerate(false);
                  setErrorMsg(null);
                }}
                className="px-3 py-1.5 bg-red-950/60 hover:bg-red-900/60 border border-red-800/70 disabled:opacity-40 disabled:cursor-not-allowed text-red-200 rounded text-xs font-medium transition"
              >
                Disable 2FA
              </button>
            </div>

            {showRegenerate && (
              <form
                className="p-3 bg-zinc-900/50 border border-zinc-800 rounded space-y-2.5 max-w-md"
                onSubmit={(e) => {
                  e.preventDefault();
                  setErrorMsg(null);
                  regenerateMutation.mutate({
                    current_password: regenPassword,
                    code: normalizeTotpInput(regenCode),
                  });
                }}
              >
                <div className="text-xs font-medium text-zinc-200">
                  Regenerate 10 new recovery codes
                </div>
                <p className="text-[11px] text-zinc-400">
                  All existing unused recovery codes will be invalidated immediately.
                </p>
                <input
                  type="password"
                  required
                  value={regenPassword}
                  onChange={(e) => setRegenPassword(e.target.value)}
                  placeholder="Current password"
                  className={inputCls}
                />
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  maxLength={7}
                  value={regenCode}
                  onChange={(e) => setRegenCode(normalizeTotpInput(e.target.value))}
                  placeholder="6-digit authenticator code"
                  className={`${inputCls} font-mono`}
                />
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={
                      regenerateMutation.isPending || !regenPassword || !isValidTotpInput(regenCode)
                    }
                    className="px-3 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white rounded text-xs font-medium transition"
                  >
                    {regenerateMutation.isPending ? 'Regenerating...' : 'Generate New Codes'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowRegenerate(false);
                      setRegenPassword('');
                      setRegenCode('');
                    }}
                    className="px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {showDisable && !cannotDisableReason && (
              <form
                className="p-3 bg-red-950/20 border border-red-900/70 rounded space-y-2.5 max-w-md"
                onSubmit={(e) => {
                  e.preventDefault();
                  setErrorMsg(null);
                  disableMutation.mutate({
                    current_password: disablePassword,
                    code: normalizeRecoveryInput(disableCode),
                  });
                }}
              >
                <div className="text-xs font-medium text-red-200">
                  Disable two-factor authentication
                </div>
                <p className="text-[11px] text-zinc-400">
                  Confirm your password and enter either a 6-digit authenticator code or a recovery code.
                </p>
                <input
                  type="password"
                  required
                  value={disablePassword}
                  onChange={(e) => setDisablePassword(e.target.value)}
                  placeholder="Current password"
                  className={inputCls}
                />
                <input
                  type="text"
                  required
                  value={disableCode}
                  onChange={(e) => setDisableCode(e.target.value)}
                  placeholder="6-digit code or XXXX-XXXX-XXXX recovery code"
                  className={`${inputCls} font-mono`}
                />
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={
                      disableMutation.isPending ||
                      !disablePassword ||
                      (!isValidTotpInput(disableCode) && !isValidRecoveryInput(disableCode))
                    }
                    className="px-3 py-1.5 bg-red-700 hover:bg-red-600 disabled:opacity-50 text-white rounded text-xs font-medium transition"
                  >
                    {disableMutation.isPending ? 'Disabling...' : 'Confirm Disable'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowDisable(false);
                      setDisablePassword('');
                      setDisableCode('');
                    }}
                    className="px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
