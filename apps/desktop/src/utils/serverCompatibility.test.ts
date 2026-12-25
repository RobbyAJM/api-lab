import test from 'node:test';
import assert from 'node:assert/strict';
import { serverMismatch, updateServerWarning } from './serverCompatibility.ts';

test('serverMismatch returns the outdated side and its message, or null', () => {
  assert.deepEqual(serverMismatch('1.0.0', '0.1.283', '0.1.298'), {
    outdated: 'server',
    message: 'This server (0.1.283) may be too old for API Lab 1.0.0. Upgrade it to 0.1.298 or later.',
  });
  assert.equal(serverMismatch('1.0.0', '2.0.0', '0.1.298')?.outdated, 'app');
  assert.equal(serverMismatch('1.0.0', '1.0.0', '0.1.298'), null);
  assert.equal(serverMismatch('1.0.0', null, '0.1.298'), null);
  assert.equal(serverMismatch('1.0.0', undefined), null);
});

test('updateServerWarning only speaks when the update needs a newer server', () => {
  const update = { version: '2.0.0', minServerVersion: '2.0.0' };
  assert.equal(
    updateServerWarning(update, '1.4.2'),
    'Version 2.0.0 needs server 2.0.0 or later. Yours is 1.4.2. Upgrade the server first.'
  );
  assert.equal(updateServerWarning(update, '2.0.0'), null);
  assert.equal(updateServerWarning(update, undefined), null);
  assert.equal(updateServerWarning({ version: '2.0.0' }, '1.4.2'), null);
  assert.equal(updateServerWarning(null, '1.4.2'), null);
});
