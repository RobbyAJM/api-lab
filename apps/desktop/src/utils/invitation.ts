import type {
  InvitationResponse,
  InvitationState,
  Role,
  UpdateInvitationPayload,
} from '@api-lab/api-types';

export interface CreateInvitationPayload {
  role: Role;
  expires_at: string | null;
  never_expires: boolean;
  /** Admin-chosen code; omitted so the server generates a random one. */
  code?: string;
}

export function formatLocalDateToYmd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getDefaultExpirationDate(daysFromNow: number = 7, baseDate: Date = new Date()): string {
  const target = new Date(baseDate.getTime() + daysFromNow * 24 * 60 * 60 * 1000);
  return formatLocalDateToYmd(target);
}

export function getMinExpirationDate(baseDate: Date = new Date()): string {
  return formatLocalDateToYmd(baseDate);
}

export function buildCreateInvitationPayload(params: {
  role: Role;
  neverExpires: boolean;
  expirationDate?: string | null;
  now?: Date;
  /** Custom code; blank means "generate one". */
  code?: string | null;
}): CreateInvitationPayload {
  const base = buildExpiryPayload(params);
  const code = (params.code ?? '').trim();
  return code ? { ...base, code } : base;
}

function buildExpiryPayload(params: {
  role: Role;
  neverExpires: boolean;
  expirationDate?: string | null;
  now?: Date;
}): CreateInvitationPayload {
  const { role, neverExpires, expirationDate, now = new Date() } = params;

  if (neverExpires) {
    return {
      role,
      expires_at: null,
      never_expires: true,
    };
  }

  if (expirationDate && YMD_PATTERN.test(expirationDate.trim())) {
    const isoDate = endOfDayIso(expirationDate.trim());
    return {
      role,
      expires_at: isoDate,
      never_expires: false,
    };
  }

  // Fallback to 7 days from now if expirationDate is absent or invalid
  const fallback = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  return {
    role,
    expires_at: fallback,
    never_expires: false,
  };
}

export function formatInvitationExpiration(expiresAt: string | null | undefined): string {
  if (!expiresAt) {
    return 'Never expires';
  }
  const date = new Date(expiresAt);
  if (isNaN(date.getTime())) {
    return 'Invalid expiration date';
  }
  return `Expires ${date.toLocaleDateString()}`;
}

export type InvitationCodeState = 'active' | 'expired' | 'never';

/** Whether a pending invitation code can still be used right now. */
export function getInvitationCodeState(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now()
): InvitationCodeState {
  if (!expiresAt) return 'never';
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return 'expired';
  return t > nowMs ? 'active' : 'expired';
}

/** Short absolute date-time for invitation rows, e.g. "Dec 5, 2026, 14:03". */
export function formatInvitationDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const YMD_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** A date input value (YYYY-MM-DD) as the end-of-day UTC timestamp the server stores. */
function endOfDayIso(ymd: string): string {
  return `${ymd}T23:59:59.999Z`;
}

/** An invitation expiry as a date input value (UTC date, matching `endOfDayIso`). */
export function expiresAtToDateInput(expiresAt: string | null | undefined): string {
  if (!expiresAt) return '';
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return '';
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * Current admin-facing state of a code. Expiry is re-checked against the local
 * clock so a code that lapses while the modal is open shows as expired.
 */
export function getInvitationRowState(
  inv: Pick<InvitationResponse, 'status' | 'state' | 'expires_at'>,
  nowMs: number = Date.now()
): InvitationState {
  if (inv.state === 'revoked' || inv.status === 'revoked') return 'revoked';
  if (inv.state === 'used' || inv.status === 'accepted') return 'used';
  return getInvitationCodeState(inv.expires_at, nowMs) === 'expired' ? 'expired' : 'active';
}

/** Only active and expired codes can be edited; revoked and used ones are history. */
export function isInvitationEditable(state: InvitationState): boolean {
  return state === 'active' || state === 'expired';
}

export function countActiveInvitations(
  invitations: Pick<InvitationResponse, 'status' | 'state' | 'expires_at'>[],
  nowMs: number = Date.now()
): number {
  return invitations.filter((inv) => getInvitationRowState(inv, nowMs) === 'active').length;
}

/** "Unused", "1 use", "3 uses". */
export function describeInvitationUsage(useCount: number | null | undefined): string {
  const n = useCount ?? 0;
  if (n <= 0) return 'Unused';
  return n === 1 ? '1 use' : `${n} uses`;
}

/**
 * The PATCH body for an inline edit, containing only what changed, or `null`
 * when nothing did. Code validity is checked separately (validateInvitationToken).
 */
export function buildUpdateInvitationPayload(params: {
  original: Pick<InvitationResponse, 'token' | 'expires_at'>;
  code: string;
  neverExpires: boolean;
  expirationDate: string;
}): UpdateInvitationPayload | null {
  const { original, neverExpires } = params;
  const payload: UpdateInvitationPayload = {};

  const code = params.code.trim();
  if (code && code !== (original.token ?? '')) {
    payload.code = code;
  }

  if (neverExpires) {
    if (original.expires_at) {
      payload.never_expires = true;
      payload.expires_at = null;
    }
  } else {
    const date = params.expirationDate.trim();
    if (YMD_PATTERN.test(date) && (!original.expires_at || expiresAtToDateInput(original.expires_at) !== date)) {
      payload.expires_at = endOfDayIso(date);
    }
  }

  return Object.keys(payload).length > 0 ? payload : null;
}
