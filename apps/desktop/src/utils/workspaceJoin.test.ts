import test from 'node:test';
import assert from 'node:assert/strict';
import { validateInvitationToken, formatJoinErrorMessage } from './workspaceJoin.ts';

test('validateInvitationToken: rejects empty or whitespace-only code', () => {
  assert.equal(validateInvitationToken('').error, 'Invitation code is required.');
  assert.equal(validateInvitationToken('   ').valid, false);
});

test('validateInvitationToken: enforces 8–64 characters', () => {
  const short = validateInvitationToken('abc1234');
  assert.equal(short.valid, false);
  assert.match(short.error || '', /at least 8 characters \(currently 7\)/);
  const long = validateInvitationToken('b'.repeat(65));
  assert.equal(long.valid, false);
  assert.match(long.error || '', /at most 64 characters \(currently 65\)/);
});

test('validateInvitationToken: rejects spaces and symbols other than - and _', () => {
  assert.equal(validateInvitationToken('team code 1').valid, false);
  assert.equal(validateInvitationToken('teamcode!!').valid, false);
  assert.equal(validateInvitationToken('tëamcode99').valid, false);
});

test('validateInvitationToken: accepts generated hex and custom codes, trims, keeps case', () => {
  const hex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  assert.deepEqual(validateInvitationToken(`  ${hex}  `), { valid: true, error: null, token: hex });
  assert.deepEqual(validateInvitationToken('NuTrade-QA_2026'), {
    valid: true,
    error: null,
    token: 'NuTrade-QA_2026',
  });
});

test('formatJoinErrorMessage: provides user-friendly error messages', () => {
  assert.equal(
    formatJoinErrorMessage({ message: 'invitation has expired or is no longer valid' }),
    'This invitation has expired or is no longer valid.'
  );

  assert.equal(
    formatJoinErrorMessage(new Error('user is already a member of this workspace')),
    'You are already a member of this workspace.'
  );

  assert.equal(
    formatJoinErrorMessage({ message: 'invalid invitation token format' }),
    "Invalid invitation code format. Use 8–64 letters, numbers, '-' or '_'."
  );

  assert.equal(
    formatJoinErrorMessage({ message: 'invalid token provided' }),
    'Invalid invitation code.'
  );

  assert.equal(
    formatJoinErrorMessage('Some generic failure'),
    'Some generic failure'
  );

  assert.equal(
    formatJoinErrorMessage(null),
    'Failed to join workspace. Please verify your invitation code.'
  );
});
