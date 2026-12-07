import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, shouldToastApiError } from './apiError.ts';
import {
  formatRecoveryCodesText,
  getTwoFactorRequirementReason,
  isMfaChallengeResponse,
  isTwoFactorRequiredError,
  isValidRecoveryInput,
  isValidTotpInput,
  needsTwoFactorForWorkspace,
  normalizeTotpInput,
} from './twoFactor.ts';

describe('twoFactor helpers', () => {
  it('distinguishes MFA challenge responses from authenticated responses', () => {
    assert.equal(
      isMfaChallengeResponse({
        mfa_required: true,
        challenge_token: 'abc',
        expires_at: '2026-12-07T00:00:00Z',
      }),
      true
    );
    assert.equal(
      isMfaChallengeResponse({
        token: 'session',
        user: { id: '1', email: 'a@b.c', name: 'A', role: 'admin' },
      }),
      false
    );
  });

  it('detects TWO_FACTOR_REQUIRED ApiError and suppresses automatic toast', () => {
    const err = new ApiError({
      kind: 'http',
      method: 'GET',
      path: '/workspaces/1/collections',
      status: 403,
      statusText: 'Forbidden',
      serverMessage: 'two-factor authentication is required for this workspace',
      serverCode: 'TWO_FACTOR_REQUIRED',
      durationMs: 10,
      timestamp: '2026-12-07T00:00:00Z',
      message: 'two-factor authentication is required for this workspace',
    });
    assert.equal(isTwoFactorRequiredError(err), true);
    assert.equal(shouldToastApiError(err), false);
  });

  it('evaluates server and workspace 2FA enforcement matrix', () => {
    const no2fa = { totp_enabled: false };
    const has2fa = { totp_enabled: true };
    const wsOpt = { require_2fa: false };
    const wsReq = { require_2fa: true };

    // Server disabled -> never required
    assert.equal(getTwoFactorRequirementReason(no2fa, wsReq, { enabled: false, required: false }), null);
    // Server enabled, optional, ws optional -> not required
    assert.equal(getTwoFactorRequirementReason(no2fa, wsOpt, { enabled: true, required: false }), null);
    // Server enabled, ws required, user has no 2FA -> workspace
    assert.equal(
      getTwoFactorRequirementReason(no2fa, wsReq, { enabled: true, required: false }),
      'workspace'
    );
    assert.equal(needsTwoFactorForWorkspace(no2fa, wsReq, { enabled: true, required: false }), true);
    // Server enabled, ws required, user has 2FA -> null
    assert.equal(getTwoFactorRequirementReason(has2fa, wsReq, { enabled: true, required: false }), null);
    // Server required globally -> server (even when ws optional)
    assert.equal(
      getTwoFactorRequirementReason(no2fa, wsOpt, { enabled: true, required: true }),
      'server'
    );
    assert.equal(getTwoFactorRequirementReason(has2fa, wsOpt, { enabled: true, required: true }), null);
  });

  it('normalizes and validates TOTP and recovery inputs', () => {
    assert.equal(normalizeTotpInput('123 456'), '123456');
    assert.equal(normalizeTotpInput('12a34-5678'), '123456');
    assert.equal(isValidTotpInput('123 456'), true);
    assert.equal(isValidTotpInput('12345'), false);

    assert.equal(isValidRecoveryInput('abcd-efgh-2345'), true);
    assert.equal(isValidRecoveryInput('short'), false);
  });

  it('formats recovery codes export text', () => {
    const text = formatRecoveryCodesText('alice@example.com', ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF']);
    assert.ok(text.includes('Account: alice@example.com'));
    assert.ok(text.includes('AAAA-BBBB-CCCC'));
    assert.ok(text.includes('DDDD-EEEE-FFFF'));
  });
});
