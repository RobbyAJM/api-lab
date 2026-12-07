import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLocalDateToYmd,
  getDefaultExpirationDate,
  getMinExpirationDate,
  buildCreateInvitationPayload,
  formatInvitationExpiration,
  expiresAtToDateInput,
  getInvitationRowState,
  isInvitationEditable,
  countActiveInvitations,
  describeInvitationUsage,
  buildUpdateInvitationPayload,
} from './invitation.ts';

test('formatLocalDateToYmd: correctly formats Date to YYYY-MM-DD', () => {
  const d = new Date(2026, 9, 27); // Month is 0-indexed (9 = Oct)
  assert.equal(formatLocalDateToYmd(d), '2026-10-27');
});

test('getDefaultExpirationDate: offsets date by specified days', () => {
  const base = new Date(2026, 9, 27);
  assert.equal(getDefaultExpirationDate(7, base), '2026-11-03');
  assert.equal(getDefaultExpirationDate(1, base), '2026-10-28');
});

test('getMinExpirationDate: returns base date YYYY-MM-DD', () => {
  const base = new Date(2026, 9, 27);
  assert.equal(getMinExpirationDate(base), '2026-10-27');
});

test('buildCreateInvitationPayload: neverExpires = true produces null expires_at', () => {
  const payload = buildCreateInvitationPayload({
    role: 'developer',
    neverExpires: true,
    expirationDate: '2026-11-15',
  });
  assert.equal(payload.role, 'developer');
  assert.equal(payload.expires_at, null);
  assert.equal(payload.never_expires, true);
});

test('buildCreateInvitationPayload: specific expiration date produces ISO end-of-day UTC timestamp', () => {
  const payload = buildCreateInvitationPayload({
    role: 'admin',
    neverExpires: false,
    expirationDate: '2026-12-31',
  });
  assert.equal(payload.role, 'admin');
  assert.equal(payload.expires_at, '2026-12-31T23:59:59.999Z');
  assert.equal(payload.never_expires, false);
});

test('buildCreateInvitationPayload: fallback when expiration date is omitted or empty', () => {
  const fixedNow = new Date('2026-10-27T10:00:00.000Z');
  const payload = buildCreateInvitationPayload({
    role: 'developer',
    neverExpires: false,
    expirationDate: '',
    now: fixedNow,
  });
  assert.equal(payload.role, 'developer');
  assert.equal(payload.expires_at, '2026-11-03T10:00:00.000Z');
  assert.equal(payload.never_expires, false);
});

test('formatInvitationExpiration: handles null, undefined, and valid timestamps', () => {
  assert.equal(formatInvitationExpiration(null), 'Never expires');
  assert.equal(formatInvitationExpiration(undefined), 'Never expires');
  assert.equal(formatInvitationExpiration(''), 'Never expires');

  const formatted = formatInvitationExpiration('2026-11-15T23:59:59.999Z');
  assert.match(formatted, /^Expires /);
  assert.ok(formatted.includes('2026') || formatted.includes('11') || formatted.includes('15'));
});

test('buildCreateInvitationPayload: includes trimmed custom code, omits blank', async () => {
  const { buildCreateInvitationPayload } = await import('./invitation.ts');
  const withCode = buildCreateInvitationPayload({ role: 'developer', neverExpires: true, code: '  qa-team-01 ' });
  assert.equal(withCode.code, 'qa-team-01');
  assert.equal(withCode.never_expires, true);
  const blank = buildCreateInvitationPayload({ role: 'developer', neverExpires: true, code: '   ' });
  assert.equal('code' in blank, false);
});

test('getInvitationCodeState: never / active / expired', async () => {
  const { getInvitationCodeState } = await import('./invitation.ts');
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(getInvitationCodeState(null, now), 'never');
  assert.equal(getInvitationCodeState('2026-12-06T00:00:00Z', now), 'active');
  assert.equal(getInvitationCodeState('2026-12-05T11:59:59Z', now), 'expired');
  assert.equal(getInvitationCodeState('garbage', now), 'expired');
});

const NOW = Date.parse('2026-12-07T12:00:00Z');

test('expiresAtToDateInput: UTC date of the stored expiry, blank when missing/invalid', () => {
  assert.equal(expiresAtToDateInput('2026-12-14T23:59:59.999Z'), '2026-12-14');
  assert.equal(expiresAtToDateInput(null), '');
  assert.equal(expiresAtToDateInput('garbage'), '');
});

test('getInvitationRowState: revoked/used win, otherwise expiry decides', () => {
  assert.equal(getInvitationRowState({ status: 'revoked', expires_at: null }, NOW), 'revoked');
  assert.equal(getInvitationRowState({ status: 'pending', state: 'revoked', expires_at: null }, NOW), 'revoked');
  assert.equal(getInvitationRowState({ status: 'accepted', expires_at: null }, NOW), 'used');
  assert.equal(getInvitationRowState({ status: 'pending', expires_at: null }, NOW), 'active');
  assert.equal(getInvitationRowState({ status: 'pending', expires_at: '2026-12-08T00:00:00Z' }, NOW), 'active');
  // Server said active, but it lapsed since: local clock wins.
  assert.equal(
    getInvitationRowState({ status: 'pending', state: 'active', expires_at: '2026-12-06T00:00:00Z' }, NOW),
    'expired'
  );
});

test('isInvitationEditable: only active and expired codes', () => {
  assert.equal(isInvitationEditable('active'), true);
  assert.equal(isInvitationEditable('expired'), true);
  assert.equal(isInvitationEditable('revoked'), false);
  assert.equal(isInvitationEditable('used'), false);
});

test('countActiveInvitations: counts only currently usable codes', () => {
  const list = [
    { status: 'pending' as const, expires_at: null },
    { status: 'pending' as const, expires_at: '2026-12-01T00:00:00Z' },
    { status: 'revoked' as const, expires_at: null },
    { status: 'accepted' as const, expires_at: null },
    { status: 'pending' as const, expires_at: '2027-01-01T00:00:00Z' },
  ];
  assert.equal(countActiveInvitations(list, NOW), 2);
  assert.equal(countActiveInvitations([], NOW), 0);
});

test('describeInvitationUsage: pluralises use count', () => {
  assert.equal(describeInvitationUsage(0), 'Unused');
  assert.equal(describeInvitationUsage(undefined), 'Unused');
  assert.equal(describeInvitationUsage(1), '1 use');
  assert.equal(describeInvitationUsage(5), '5 uses');
});

test('buildUpdateInvitationPayload: null when nothing changed', () => {
  const original = { token: 'team-2026-a', expires_at: '2026-12-14T23:59:59.999Z' };
  assert.equal(
    buildUpdateInvitationPayload({ original, code: ' team-2026-a ', neverExpires: false, expirationDate: '2026-12-14' }),
    null
  );
  assert.equal(
    buildUpdateInvitationPayload({
      original: { token: 'team-2026-a', expires_at: null },
      code: '',
      neverExpires: true,
      expirationDate: '',
    }),
    null
  );
});

test('buildUpdateInvitationPayload: sends only the changed fields', () => {
  const original = { token: 'team-2026-a', expires_at: '2026-12-14T23:59:59.999Z' };
  assert.deepEqual(
    buildUpdateInvitationPayload({ original, code: 'team-2026-b', neverExpires: false, expirationDate: '2026-12-14' }),
    { code: 'team-2026-b' }
  );
  assert.deepEqual(
    buildUpdateInvitationPayload({ original, code: 'team-2026-a', neverExpires: false, expirationDate: '2027-01-31' }),
    { expires_at: '2027-01-31T23:59:59.999Z' }
  );
  assert.deepEqual(
    buildUpdateInvitationPayload({ original, code: 'team-2026-a', neverExpires: true, expirationDate: '2026-12-14' }),
    { never_expires: true, expires_at: null }
  );
  // Never-expiring code gets a date.
  assert.deepEqual(
    buildUpdateInvitationPayload({
      original: { token: 'team-2026-a', expires_at: null },
      code: 'team-2026-a',
      neverExpires: false,
      expirationDate: '2027-02-01',
    }),
    { expires_at: '2027-02-01T23:59:59.999Z' }
  );
  // Both, and a code from before codes were stored (token missing).
  assert.deepEqual(
    buildUpdateInvitationPayload({
      original: { token: null as unknown as undefined, expires_at: null },
      code: 'fresh-code-1',
      neverExpires: false,
      expirationDate: '2027-02-01',
    }),
    { code: 'fresh-code-1', expires_at: '2027-02-01T23:59:59.999Z' }
  );
});
