// Regression tests for the fourth round of PR #86 review feedback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReconcileLedger } from './mcpWriteTools.ts';
import { pairResponse } from './responsePairing.ts';
import type { ExecutedRequestMeta } from './responseViewerUtils.ts';

test('a pending removal does not swallow a later update of the same endpoint', () => {
  const ledger = createReconcileLedger();
  ledger.record('c', ['e'], []); // a deletion whose reload failed: e may still exist
  const loadStarted = ledger.generation();
  ledger.record('c', [], ['e']); // a later sync updated e; its reload failed too
  ledger.settle('c', loadStarted); // an older load settles only the removal
  const left = ledger.pendingUpTo('c', ledger.generation());
  assert.deepEqual([...left.removals], []);
  assert.deepEqual([...left.updates], ['e'], 'the update is still owed a reload');
  // Both pending at once: a load that finds e present reloads it.
  ledger.record('c', ['e'], []);
  const both = ledger.pendingUpTo('c', ledger.generation());
  assert.deepEqual([[...both.removals], [...both.updates]], [['e'], ['e']]);
});

test('pairResponse pairs a response that sent nothing with no request', () => {
  const meta = (id: string) => ({ timestamp: id }) as unknown as ExecutedRequestMeta;
  const executed = { e1: meta('other-send') };
  const paired = { e1: meta('earlier') };
  assert.deepEqual(pairResponse(paired, executed, 'e1', { error: 'x' }, null), {}, 'never the latest send of someone else');
  assert.deepEqual(pairResponse({}, executed, 'e1', { ok: 1 }, null), {});
  assert.equal(pairResponse(paired, executed, 'e1', { ok: 1 }, meta('mine')).e1.timestamp, 'mine');
  assert.equal(pairResponse({}, executed, 'e1', { ok: 1 }).e1.timestamp, 'other-send', 'omitted: the last executed');
});
