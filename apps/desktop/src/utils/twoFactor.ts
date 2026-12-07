import type {
  LoginResponse,
  MfaChallengeResponse,
  ServerTwoFactorConfig,
  UserSummary,
  WorkspaceSummary,
} from '@api-lab/api-types';
import { isApiError } from './apiError.ts';

export const DEFAULT_SERVER_TWO_FACTOR_CONFIG: ServerTwoFactorConfig = {
  enabled: false,
  required: false,
};

export function isMfaChallengeResponse(res: LoginResponse): res is MfaChallengeResponse {
  return (
    typeof res === 'object' &&
    res !== null &&
    'mfa_required' in res &&
    (res as MfaChallengeResponse).mfa_required === true &&
    typeof (res as MfaChallengeResponse).challenge_token === 'string'
  );
}

export function isTwoFactorRequiredError(error: unknown): boolean {
  return isApiError(error) && error.status === 403 && error.serverCode === 'TWO_FACTOR_REQUIRED';
}

export type TwoFactorRequirementReason = 'server' | 'workspace' | null;

/**
 * Determines whether the signed-in user must complete 2FA enrollment before
 * accessing `workspace` under the current server policy.
 */
export function getTwoFactorRequirementReason(
  user: Pick<UserSummary, 'totp_enabled'> | null | undefined,
  workspace: Pick<WorkspaceSummary, 'require_2fa'> | null | undefined,
  serverConfig: ServerTwoFactorConfig | null | undefined
): TwoFactorRequirementReason {
  if (!user || !serverConfig?.enabled) return null;
  if (user.totp_enabled) return null;
  if (serverConfig.required) return 'server';
  if (workspace?.require_2fa) return 'workspace';
  return null;
}

export function needsTwoFactorForWorkspace(
  user: Pick<UserSummary, 'totp_enabled'> | null | undefined,
  workspace: Pick<WorkspaceSummary, 'require_2fa'> | null | undefined,
  serverConfig: ServerTwoFactorConfig | null | undefined
): boolean {
  return getTwoFactorRequirementReason(user, workspace, serverConfig) !== null;
}

/** Strips spaces/dashes from a 6-digit TOTP input and clamps to 6 numeric chars. */
export function normalizeTotpInput(raw: string): string {
  return raw.replace(/[^0-9]/g, '').slice(0, 6);
}

export function isValidTotpInput(raw: string): boolean {
  return /^\d{6}$/.test(normalizeTotpInput(raw));
}

/** Strips spaces and normalizes recovery code text to uppercase. */
export function normalizeRecoveryInput(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidRecoveryInput(raw: string): boolean {
  const cleaned = raw.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{8,24}$/.test(cleaned);
}

export function formatRecoveryCodesText(email: string, codes: string[]): string {
  return [
    'API Lab Two-Factor Recovery Codes',
    `Account: ${email}`,
    `Generated: ${new Date().toISOString()}`,
    '',
    'Keep these single-use recovery codes in a safe place.',
    'Each code can only be used once if you lose access to your authenticator app.',
    '',
    ...codes,
    '',
  ].join('\n');
}
