// The FIX logic and its full test suite live in Rust (packages/app-logic/src/fix).
// These tests cover only the TypeScript glue: dictionary handles, definitions and
// lookup maps restored after the bridge, NaN tags, variables, entry ids, and errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FixMessageField } from '@api-lab/api-types';
import fix42Json from '../data/fix/fix42.json' with { type: 'json' };
import fix44Json from '../data/fix/fix44.json' with { type: 'json' };
import {
  createFixDictionary,
  fixDefinitionRef,
  fixDictionaryHandle,
  type FixFieldDefinition,
} from './fixDictionary.ts';
import {
  buildGroupEntrySummary,
  calculateFixPopoverPosition,
  formatFixFieldValue,
  getFixFieldReference,
  indexFixSensitiveFields,
  parseFixMessageForDisplay,
  resolveSensitiveFieldValue,
  type FixParsedFieldNode,
  type FixParsedGroupNode,
} from './fixParsedMessage.ts';
import {
  buildFixRawHoverInfo,
  getFixRawTokenClassName,
  tokenizeFixRaw,
} from './fixHighlight.ts';
import { getVariableTokenClassName } from './variableHighlight.ts';
import {
  buildBuilderEntrySummary,
  buildFixEnvelopePreview,
  changeBuilderMsgType,
  createEmptyGroupEntry,
  createFixGroupEntryId,
  getFixFieldPlaceholder,
  getFixMessageSchema,
  getFixTemporalKind,
  hydrateBuilderDraftFromRaw,
  searchAddableSchemaMembers,
  serializeBuilderDraft,
  validateBuilderDraft,
} from './fixMessageBuilder.ts';
import {
  getFixStatusMeta,
  normalizeFixEndpointConfig,
  parseFixDraftFields,
  validateFixDraft,
} from './fixSession.ts';

const fix44 = createFixDictionary(fix44Json as any);
const fix42 = createFixDictionary(fix42Json as any);

const fields = (raw: string): FixMessageField[] =>
  raw.split('|').filter(Boolean).map((part) => {
    const index = part.indexOf('=');
    return [part.slice(0, index), part.slice(index + 1)];
  });

test('dictionaries register once per data object and definitions cross by tag', () => {
  assert.equal(fix44.handle, fix44.handle);
  assert.equal(createFixDictionary(fix44Json as any).handle, fix44.handle);
  assert.notEqual(fix42.handle, fix44.handle);
  assert.equal(fixDictionaryHandle(null), -1);
  assert.equal(fixDictionaryHandle(fix42), fix42.handle);

  const symbol = fix44.fieldByTag(55)!;
  assert.equal(fixDefinitionRef(fix44, symbol), '55');
  assert.equal(fixDefinitionRef(fix44, undefined), '');
  const custom: FixFieldDefinition = { tag: 9001, name: 'Desk', type: 'STRING', enumValues: [{ value: 'A', name: 'ALPHA', description: 'Alpha desk' }] } as any;
  assert.equal(fixDefinitionRef(fix44, custom), JSON.stringify(custom));
  assert.equal(formatFixFieldValue(fix44, custom, 'A').label, 'ALPHA');
});

test('parsed messages carry the dictionary definitions and wire indexes', () => {
  const wire = fields('8=FIX.4.4|35=W|55=EURUSD|268=2|269=0|270=1.1|269=1|270=1.2|abc=x|554=********|10=000|');
  const parsed = parseFixMessageForDisplay(wire, fix44);
  const symbol = parsed.nodes.find((node): node is FixParsedFieldNode => node.kind === 'field' && node.tag === 55)!;
  assert.equal(symbol.definition, fix44.fieldByTag(55));

  const group = parsed.nodes.find((node): node is FixParsedGroupNode => node.kind === 'group')!;
  assert.equal(group.entries.length, 2);
  const entryType = group.entries[1].nodes[0] as FixParsedFieldNode;
  assert.equal(entryType.definition, fix44.fieldByTag(269));
  assert.equal(buildGroupEntrySummary(group.entries[1].nodes, group.name ?? ''), group.entries[1].summary);

  const invalid = parsed.nodes.find((node): node is FixParsedFieldNode => node.kind === 'field' && node.tagText === 'abc')!;
  assert.equal(invalid.tag, 0);
  assert.equal(invalid.definition, undefined);
  const unknown = parseFixMessageForDisplay(fields('35=ZZ|abc=x|'), fix44).nodes[1] as FixParsedFieldNode;
  assert.ok(Number.isNaN(unknown.tag));

  const password = parsed.nodes.find((node): node is FixParsedFieldNode => node.kind === 'field' && node.tag === 554)!;
  const passwordIndex = wire.findIndex(([tag]) => tag === '554');
  assert.equal(password.sourceIndex, passwordIndex);
  const indexed = indexFixSensitiveFields([{ field_index: passwordIndex, tag: '554', value: 'secret' }]);
  assert.equal(resolveSensitiveFieldValue(indexed, password), 'secret');
  assert.equal(
    resolveSensitiveFieldValue(indexFixSensitiveFields([{ field_index: passwordIndex, tag: '553', value: 'x' }]), password),
    undefined
  );
});

test('field references and popovers keep their call shapes', () => {
  const reference = getFixFieldReference(fix44, '269', '0', 'NoMDEntries[1]', 'Snapshot');
  assert.equal(reference.tag, 269);
  assert.equal(reference.currentEnum?.value, '0');
  assert.equal(reference.groupContext, 'NoMDEntries[1]');
  assert.ok(Number.isNaN(getFixFieldReference(fix44, NaN).tag));
  assert.ok(Number.isNaN(getFixFieldReference(fix44, 'nope').tag));

  const position = calculateFixPopoverPosition({ top: 700, right: 300, bottom: 720, left: 100 }, { width: 1200, height: 800 });
  assert.equal(position.width, 420);
  assert.equal(position.placement, 'above');
});

test('raw tokens resolve variables from either source and keep every character', () => {
  const raw = '35=D|11={{ID}}|55={{MISSING}}|';
  for (const variables of [{ ID: '1' }, new Set(['ID'])]) {
    const tokens = tokenizeFixRaw(raw, fix44, variables as any);
    assert.equal(tokens.map((token) => token.text).join(''), raw);
    const defined = tokens.find((token) => token.text === '{{ID}}')!;
    const missing = tokens.find((token) => token.text === '{{MISSING}}')!;
    assert.equal(defined.isDefined, true);
    assert.equal(missing.isDefined, false);
    assert.equal(getFixRawTokenClassName(defined), getVariableTokenClassName(true, true));
    assert.equal(getFixRawTokenClassName(missing), getVariableTokenClassName(false, true));
  }
  assert.deepEqual(tokenizeFixRaw(''), []);
  const tag = tokenizeFixRaw('55=X', null)[0];
  assert.equal(tag.text, '55');
  assert.notEqual(getFixRawTokenClassName(tag), '');
  assert.equal(buildFixRawHoverInfo({ tag: 35, value: 'D' }, fix44).valueLabel !== undefined, true);
});

test('builder schemas get lookup maps and the dictionary definitions back', () => {
  const schema = getFixMessageSchema(fix44, 'V')!;
  assert.equal(getFixMessageSchema(fix44, 'V'), schema);
  assert.equal(getFixMessageSchema(fix44, 'ZZ'), null);
  assert.equal(schema.fieldByTag.get(262), schema.fields.find((field) => field.tag === 262));
  assert.equal(schema.fieldByTag.get(262)?.definition, fix44.fieldByTag(262));
  const group = schema.groupByCounterTag.get(267)!;
  assert.equal(group.definition, fix44.fieldByTag(267));
  assert.equal(group.fieldByTag.get(269)?.definition, fix44.fieldByTag(269));
  for (const field of schema.conditionalFields) assert.ok(schema.fields.includes(field));
  for (const tags of schema.requiredComponentTags.values()) assert.ok(tags instanceof Set);

  const entry = createEmptyGroupEntry(group);
  assert.match(entry.id, /^fix-entry-[0-9a-z]+$/);
  assert.equal(entry.fields[0].tag, 269);
  const [a, b] = [createFixGroupEntryId(), createFixGroupEntryId()];
  assert.equal(parseInt(b.slice(10), 36), parseInt(a.slice(10), 36) + 1);

  const added = searchAddableSchemaMembers(schema, fix44, new Set([262]), new Set([267]), '146');
  assert.ok(added.some((member) => member.tag === 146));
  assert.ok(!searchAddableSchemaMembers(schema, fix44, new Set([262]), new Set(), '262').some((m) => m.tag === 262 && m.kind === 'field'));
});

test('builder drafts round-trip through the bridge', () => {
  const raw = '8=FIX.4.4\u000135=V\u000149=ME\u0001262=REQ\u0001263=1\u0001264=1\u0001267=1\u0001269=0\u0001146=1\u000155=EURUSD\u000110=000\u0001';
  const draft = hydrateBuilderDraftFromRaw(raw, fix44);
  assert.equal(draft.msgType, 'V');
  assert.ok(draft.strippedEnvelopeFields.some(([tag]) => tag === 49));
  const body = serializeBuilderDraft(draft, fix44);
  assert.match(body, /^35=V\|/);
  assert.match(body, /267=1\|269=0/);
  assert.equal(validateBuilderDraft(draft, fix44).blockingError, null);
  assert.notEqual(buildBuilderEntrySummary(draft.groups[0].entries[0], fix44), undefined);

  const changed = changeBuilderMsgType(draft, 'D', fix44);
  assert.equal(changed.msgType, 'D');
  assert.ok(changed.fields.some((field) => field.tag === 55 && field.value === 'EURUSD'));
  assert.equal(serializeBuilderDraft(hydrateBuilderDraftFromRaw('35=D|9001=x', null)), '35=D|9001=x');

  const preview = buildFixEnvelopePreview({ begin_string: 'FIX.4.4', sender_comp_id: 'ME', target_comp_id: 'YOU' }, []);
  assert.ok(preview.some((field) => field.tag === 49 && field.effectiveValue === 'ME'));
  assert.equal(getFixTemporalKind(undefined), null);
  assert.equal(getFixTemporalKind('UTCTimestamp'), 'timestamp');
  assert.notEqual(getFixFieldPlaceholder(fix44.fieldByTag(54)), '');
});

test('session helpers return values and throw errors as before', () => {
  assert.throws(() => parseFixDraftFields('35=D|oops'), /missing '='/);
  assert.equal(validateFixDraft('35=D|11=A'), null);
  assert.equal(typeof validateFixDraft(''), 'string');
  assert.equal(normalizeFixEndpointConfig(undefined).begin_string, 'FIX.4.4');
  assert.equal(getFixStatusMeta(undefined).label, 'Idle');
});
