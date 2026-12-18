// The message builder logic is tested in Rust (packages/app-logic/src/fix); these cover what stays in TS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fix44Json from '../data/fix/fix44.json' with { type: 'json' };
import { createFixDictionary } from './fixDictionary.ts';
import {
  DEFAULT_FIX_COMPOSER_HEIGHT_PCT,
  DEFAULT_FIX_EDITOR_MODE,
  FIX_EDITOR_MODE_STORAGE_KEY,
  formatFixUtcDate,
  formatFixUtcTime,
  formatFixUtcTimestamp,
  getStoredFixComposerHeightPct,
  getStoredFixEditorMode,
  isIdLikeFixField,
  setStoredFixComposerHeightPct,
  setStoredFixEditorMode,
} from './fixMessageBuilder.ts';
import { hasRawSohDelimiter, resolveFixMessageTypeLabel } from './fixSession.ts';

const fix44 = createFixDictionary(fix44Json as any);

test('hasRawSohDelimiter: detects literal SOH only', () => {
  assert.equal(hasRawSohDelimiter('35=V\u000155=X'), true);
  assert.equal(hasRawSohDelimiter('35=V|55=X'), false);
  assert.equal(hasRawSohDelimiter('35=V\\x0155=X'), false);
});

test('UTC formatters, ID detection, dictionary labels, and storage preferences work deterministically', () => {
  const sampleDate = new Date('2026-11-23T09:05:07.042Z');
  assert.equal(formatFixUtcTimestamp(sampleDate), '20261123-09:05:07.042');
  assert.equal(formatFixUtcDate(sampleDate), '20261123');
  assert.equal(formatFixUtcTime(sampleDate), '09:05:07.042');
  assert.equal(isIdLikeFixField(262, 'MDReqID'), true);
  assert.equal(isIdLikeFixField(55, 'Symbol'), false);

  assert.equal(resolveFixMessageTypeLabel('c', fix44), 'Security Definition Request');
  assert.equal(resolveFixMessageTypeLabel('V', null), 'Market Data Request');

  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };

  assert.equal(DEFAULT_FIX_EDITOR_MODE, 'advanced');
  assert.equal(getStoredFixEditorMode(storage), 'advanced');
  setStoredFixEditorMode('raw', storage);
  assert.equal(store.get(FIX_EDITOR_MODE_STORAGE_KEY), 'raw');
  assert.equal(getStoredFixEditorMode(storage), 'raw');
  setStoredFixEditorMode('advanced', storage);
  assert.equal(getStoredFixEditorMode(storage), 'advanced');

  assert.equal(getStoredFixComposerHeightPct(storage), DEFAULT_FIX_COMPOSER_HEIGHT_PCT);
  setStoredFixComposerHeightPct(99, storage);
  assert.equal(getStoredFixComposerHeightPct(storage), 72);
  setStoredFixComposerHeightPct(5, storage);
  assert.equal(getStoredFixComposerHeightPct(storage), 20);
});
