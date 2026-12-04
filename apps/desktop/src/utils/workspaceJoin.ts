export interface TokenValidationResult {
  valid: boolean;
  error: string | null;
  token: string;
}

export const INVITATION_CODE_MIN_LENGTH = 8;
export const INVITATION_CODE_MAX_LENGTH = 64;
const INVITATION_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Validates an invitation code the same way the server does: trimmed, 8–64
 * characters of letters, numbers, `-` and `_`. Generated codes (64 hex chars)
 * and admin-chosen custom codes both pass. Codes are case-sensitive.
 */
export function validateInvitationToken(rawToken: string): TokenValidationResult {
  const token = (rawToken || '').trim();

  if (!token) {
    return { valid: false, error: 'Invitation code is required.', token: '' };
  }
  if (token.length < INVITATION_CODE_MIN_LENGTH) {
    return {
      valid: false,
      error: `Invitation code must be at least ${INVITATION_CODE_MIN_LENGTH} characters (currently ${token.length}).`,
      token,
    };
  }
  if (token.length > INVITATION_CODE_MAX_LENGTH) {
    return {
      valid: false,
      error: `Invitation code must be at most ${INVITATION_CODE_MAX_LENGTH} characters (currently ${token.length}).`,
      token,
    };
  }
  if (!INVITATION_CODE_PATTERN.test(token)) {
    return {
      valid: false,
      error: "Invitation code may only contain letters, numbers, '-' and '_'.",
      token,
    };
  }
  return { valid: true, error: null, token };
}

export function formatJoinErrorMessage(err: unknown): string {
  if (!err) return 'Failed to join workspace. Please verify your invitation code.';

  const message = typeof err === 'object' && err !== null && 'message' in err
    ? String((err as { message: unknown }).message)
    : String(err);

  const lower = message.toLowerCase();

  if (lower.includes('already a member')) {
    return 'You are already a member of this workspace.';
  }

  if (lower.includes('format')) {
    return "Invalid invitation code format. Use 8–64 letters, numbers, '-' or '_'.";
  }

  if (lower.includes('expired') || lower.includes('no longer valid')) {
    return 'This invitation has expired or is no longer valid.';
  }

  if (lower.includes('invalid') || lower.includes('not found')) {
    return 'Invalid invitation code.';
  }

  return message || 'Failed to join workspace. Please verify your invitation code.';
}
