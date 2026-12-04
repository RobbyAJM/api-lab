import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeJsonCompletionContext,
  applyJsonCompletion,
  buildFlatEnumCompletions,
  buildFlatFieldNameCompletions,
  buildGrpcSpecModel,
  buildHttpSpecModel,
  buildJsonCompletions,
  collectObjectKeysAfter,
  computeCaretAnchorRect,
  filterCompletionItems,
  formatSpecFieldType,
  getCaretLineColumn,
  parseSpecType,
  resolveFieldAtPath,
  resolveFieldsAtPath,
  shouldAutoOpenJsonCompletion,
  specModelFromSamplePayload,
  type SpecModel,
} from './specCompletion.ts';

const grpcModel: SpecModel = buildGrpcSpecModel({
  requestFields: [
    { name: 'symbol', field_type: 'string' },
    { name: 'quantity', field_type: 'int32' },
    { name: 'side', field_type: 'OrderSide' },
    { name: 'address', field_type: 'Address' },
    { name: 'legs', field_type: 'Leg[]' },
    { name: 'tags', field_type: 'string[]' },
    { name: 'sides', field_type: 'OrderSide[]' },
    { name: 'routing', field_type: 'OneOf' },
  ],
  schemas: {
    'trading.v1.Address': [
      { name: 'street', field_type: 'string' },
      { name: 'city', field_type: 'string' },
      { name: 'country', field_type: 'Country' },
    ],
    Address: [
      { name: 'street', field_type: 'string' },
      { name: 'city', field_type: 'string' },
      { name: 'country', field_type: 'Country' },
    ],
    Leg: [
      { name: 'leg_id', field_type: 'string' },
      { name: 'side', field_type: 'OrderSide' },
      { name: 'ratio', field_type: 'double' },
    ],
  },
  enums: {
    OrderSide: ['ORDER_SIDE_UNSPECIFIED', 'BUY', 'SELL'],
    Country: ['US', 'SG', 'ID'],
  },
})!;

const httpModel: SpecModel = buildHttpSpecModel({
  requestFields: [
    { name: 'name', type: 'string', required: true, description: 'Display name' },
    { name: 'status', type: 'string', enum: ['active', 'disabled'] },
    { name: 'role', type: 'Role' },
    { name: 'owner', type: 'User' },
    { name: 'members', type: 'User[]' },
  ],
  schemas: { User: [{ name: 'id', type: 'int64' }, { name: 'email', type: 'string' }] },
  enums: { Role: ['admin', 'viewer'] },
})!;

const labels = (items: { label: string }[]) => items.map((i) => i.label);
const names = (items: { name: string }[]) => items.map((i) => i.name);

function ctxAt(marked: string) {
  const cursor = marked.indexOf('|');
  const text = marked.replace('|', '');
  return { text, cursor, ctx: analyzeJsonCompletionContext(text, cursor) };
}

test('parseSpecType handles [] suffix, repeated prefix and bare array', () => {
  assert.deepEqual(parseSpecType('Leg[]'), { base: 'Leg', repeated: true });
  assert.deepEqual(parseSpecType('repeated string'), { base: 'string', repeated: true });
  assert.deepEqual(parseSpecType('int32'), { base: 'int32', repeated: false });
  assert.deepEqual(parseSpecType('array'), { base: '', repeated: true });
  assert.deepEqual(parseSpecType(undefined), { base: '', repeated: false });
});

test('formatSpecFieldType renders proto-style labels', () => {
  const byName = (n: string) => grpcModel.fields.find((f) => f.name === n)!;
  assert.equal(formatSpecFieldType(byName('symbol'), grpcModel), 'string');
  assert.equal(formatSpecFieldType(byName('quantity'), grpcModel), 'int32');
  assert.equal(formatSpecFieldType(byName('side'), grpcModel), 'enum OrderSide');
  assert.equal(formatSpecFieldType(byName('address'), grpcModel), 'message Address');
  assert.equal(formatSpecFieldType(byName('legs'), grpcModel), 'repeated message Leg');
  assert.equal(formatSpecFieldType(byName('tags'), grpcModel), 'repeated string');
  assert.equal(formatSpecFieldType(byName('sides'), grpcModel), 'repeated enum OrderSide');
  assert.equal(formatSpecFieldType(byName('routing'), grpcModel), 'oneof');
});

test('formatSpecFieldType renders openapi-style labels', () => {
  const byName = (n: string) => httpModel.fields.find((f) => f.name === n)!;
  assert.equal(formatSpecFieldType(byName('status'), httpModel), 'enum');
  assert.equal(formatSpecFieldType(byName('role'), httpModel), 'enum Role');
  assert.equal(formatSpecFieldType(byName('owner'), httpModel), 'object User');
  assert.equal(formatSpecFieldType(byName('members'), httpModel), 'object User[]');
});

test('resolveFieldsAtPath walks nested messages and arrays', () => {
  assert.deepEqual(names(resolveFieldsAtPath(grpcModel, ['address'])!), ['street', 'city', 'country']);
  assert.deepEqual(names(resolveFieldsAtPath(grpcModel, ['legs', 0])!), ['leg_id', 'side', 'ratio']);
  assert.deepEqual(names(resolveFieldsAtPath(grpcModel, [2])!).slice(0, 2), ['symbol', 'quantity']);
  assert.equal(resolveFieldsAtPath(grpcModel, ['symbol']), null);
  assert.equal(resolveFieldsAtPath(grpcModel, ['nope']), null);
  assert.equal(resolveFieldAtPath(grpcModel, ['legs', 1, 'side'])?.name, 'side');
  assert.equal(resolveFieldAtPath(grpcModel, ['sides', 3])?.name, 'sides');
});

test('analyze: key position inside partially typed quoted key', () => {
  const { ctx } = ctxAt('{\n  "symbol": "AAPL",\n  "qu|"\n}');
  assert.equal(ctx?.kind, 'key');
  assert.deepEqual(ctx?.path, []);
  assert.equal(ctx?.prefix, 'qu');
  assert.ok(ctx?.kind === 'key' && ctx.existingKeys.includes('symbol'));
});

test('analyze: bare key without quote and empty key after comma', () => {
  const bare = ctxAt('{ "symbol": "x", si| }').ctx;
  assert.equal(bare?.kind, 'key');
  assert.equal(bare?.prefix, 'si');

  const empty = ctxAt('{ "symbol": "x", | }').ctx;
  assert.equal(empty?.kind, 'key');
  assert.equal(empty?.prefix, '');
});

test('analyze: existing keys include keys after the caret, not the one being typed', () => {
  const { ctx } = ctxAt('{ "a|", "quantity": 1, "address": { "city": "x" }, "side": "BUY" }');
  assert.equal(ctx?.kind, 'key');
  assert.deepEqual(ctx?.kind === 'key' && ctx.existingKeys.sort(), ['address', 'quantity', 'side']);
});

test('analyze: nested object and array of messages paths', () => {
  const nested = ctxAt('{ "address": { "street": "1 Main", "c| } }').ctx;
  assert.equal(nested?.kind, 'key');
  assert.deepEqual(nested?.path, ['address']);
  assert.deepEqual(nested?.kind === 'key' && nested.existingKeys, ['street']);

  const arr = ctxAt('{ "legs": [ { "leg_id": "a" }, { "| } ] }').ctx;
  assert.equal(arr?.kind, 'key');
  assert.deepEqual(arr?.path, ['legs', 1]);
});

test('analyze: value positions for enum fields', () => {
  const quoted = ctxAt('{ "side": "B|" }').ctx;
  assert.equal(quoted?.kind, 'value');
  assert.deepEqual(quoted?.path, ['side']);
  assert.equal(quoted?.prefix, 'B');

  const gap = ctxAt('{ "side": | }').ctx;
  assert.equal(gap?.kind, 'value');
  assert.equal(gap?.prefix, '');

  const bare = ctxAt('{ "address": { "country": S| } }').ctx;
  assert.equal(bare?.kind, 'value');
  assert.deepEqual(bare?.path, ['address', 'country']);
  assert.equal(bare?.prefix, 'S');

  const repeated = ctxAt('{ "sides": ["BUY", "| ] }').ctx;
  assert.equal(repeated?.kind, 'value');
  assert.deepEqual(repeated?.path, ['sides', 1]);
  assert.equal(repeated?.kind === 'value' && repeated.key, 'sides');
});

test('analyze: returns null in comments, after complete values and outside containers', () => {
  assert.equal(ctxAt('{ // "si|\n }').ctx, null);
  assert.equal(ctxAt('{ "a": 1 | }').ctx, null);
  assert.equal(ctxAt('|{ }').ctx, null);
  assert.equal(ctxAt('{ "a"| : 1 }').ctx, null);
});

test('analyze: tolerates template variables', () => {
  const { ctx } = ctxAt('{ "quantity": {{QTY}}, "s| }');
  assert.equal(ctx?.kind, 'key');
  assert.deepEqual(ctx?.kind === 'key' && ctx.existingKeys, ['quantity']);
});

test('buildJsonCompletions suggests unused fields with types, prefix matches first', () => {
  const { ctx } = ctxAt('{ "symbol": "x", "s| }');
  const items = buildJsonCompletions(grpcModel, ctx);
  assert.deepEqual(labels(items), ['side', 'sides', 'address', 'legs', 'tags']);
  assert.equal(items[0].detail, 'enum OrderSide');
  assert.equal(items[0].kind, 'field');
});

test('buildJsonCompletions suggests nested schema fields and enum values', () => {
  const nested = buildJsonCompletions(grpcModel, ctxAt('{ "legs": [{ "| }] }').ctx);
  assert.deepEqual(labels(nested), ['leg_id', 'side', 'ratio']);
  assert.equal(nested[2].detail, 'double');

  const values = buildJsonCompletions(grpcModel, ctxAt('{ "legs": [{ "side": "S|" }] }').ctx);
  assert.deepEqual(labels(values), ['SELL', 'ORDER_SIDE_UNSPECIFIED']);
  assert.equal(values[0].kind, 'enum');
  assert.equal(values[0].detail, 'OrderSide');

  assert.deepEqual(buildJsonCompletions(grpcModel, ctxAt('{ "symbol": "A|" }').ctx), []);
  assert.deepEqual(buildJsonCompletions(null, ctxAt('{ "| }').ctx), []);
});

test('buildJsonCompletions hides list when the only match is already typed', () => {
  assert.deepEqual(buildJsonCompletions(grpcModel, ctxAt('{ "side": "SELL|" }').ctx), []);
});

test('applyJsonCompletion inserts keys and values', () => {
  const k = ctxAt('{\n  "qu|"\n}');
  const keyEdit = applyJsonCompletion(k.text, k.ctx!, { label: 'quantity', kind: 'field' });
  assert.equal(keyEdit.text, '{\n  "quantity": \n}');
  assert.equal(keyEdit.text.slice(0, keyEdit.cursor), '{\n  "quantity": ');

  const bare = ctxAt('{ sy| }');
  assert.equal(applyJsonCompletion(bare.text, bare.ctx!, { label: 'symbol', kind: 'field' }).text, '{ "symbol":  }');

  const existingColon = ctxAt('{ "sy|": 1 }');
  const ec = applyJsonCompletion(existingColon.text, existingColon.ctx!, { label: 'symbol', kind: 'field' });
  assert.equal(ec.text, '{ "symbol": 1 }');
  assert.equal(ec.cursor, '{ "symbol": '.length);

  const v = ctxAt('{ "side": "B|" }');
  const valueEdit = applyJsonCompletion(v.text, v.ctx!, { label: 'BUY', kind: 'enum' });
  assert.equal(valueEdit.text, '{ "side": "BUY" }');
  assert.equal(valueEdit.cursor, '{ "side": "BUY"'.length);

  const gap = ctxAt('{ "side": | }');
  assert.equal(applyJsonCompletion(gap.text, gap.ctx!, { label: 'SELL', kind: 'enum' }).text, '{ "side": "SELL" }');
});

test('collectObjectKeysAfter stops at the closing brace and skips nested keys', () => {
  assert.deepEqual(collectObjectKeysAfter('"a": { "inner": 1 }, "b": [ { "x": 2 } ] }, "outer": 3', 0), ['a', 'b']);
});

test('filterCompletionItems ranks prefix before substring', () => {
  const items = ['created_at', 'id', 'status_id'].map((label) => ({ label, kind: 'field' as const }));
  assert.deepEqual(labels(filterCompletionItems(items, 'id')), ['id', 'status_id']);
  assert.deepEqual(labels(filterCompletionItems(items, '')), ['created_at', 'id', 'status_id']);
});

test('flat (multipart) completions: field names exclude used ones, enum values by field', () => {
  const names = buildFlatFieldNameCompletions(httpModel, '', ['name']);
  assert.deepEqual(labels(names), ['status', 'role', 'owner', 'members']);
  assert.equal(names[1].detail, 'enum Role');

  const typing = buildFlatFieldNameCompletions(httpModel, 'na', ['na']);
  assert.deepEqual(labels(typing), ['name']);
  assert.equal(typing[0].required, true);
  assert.equal(typing[0].description, 'Display name');

  assert.deepEqual(labels(buildFlatEnumCompletions(httpModel, 'status')), ['active', 'disabled']);
  assert.deepEqual(labels(buildFlatEnumCompletions(httpModel, 'role')), ['admin', 'viewer']);
  assert.deepEqual(buildFlatEnumCompletions(httpModel, 'name'), []);
});

test('specModelFromSamplePayload derives nested schemas and enum types', () => {
  const model = specModelFromSamplePayload(
    { side: 'BUY', qty: 1, price: 1.5, ok: true, address: { city: 'x' }, legs: [{ ratio: 1 }] },
    { OrderSide: ['BUY', 'SELL'] }
  );
  const types = Object.fromEntries(model.fields.map((f) => [f.name, formatSpecFieldType(f, model)]));
  assert.deepEqual(types, {
    side: 'enum OrderSide',
    qty: 'int32',
    price: 'double',
    ok: 'bool',
    address: 'message Address',
    legs: 'repeated message Legs',
  });
  assert.deepEqual(names(resolveFieldsAtPath(model, ['legs', 0])!), ['ratio']);
});

test('buildGrpcSpecModel falls back to sample payload, null without data', () => {
  assert.equal(buildGrpcSpecModel({}), null);
  const m = buildGrpcSpecModel({ samplePayload: { a: 1 } });
  assert.deepEqual(names(m!.fields), ['a']);
  assert.equal(buildHttpSpecModel(null), null);
});

test('caret geometry maps offsets to line/column and viewport rect', () => {
  assert.deepEqual(getCaretLineColumn('{\n  "ab', 7), { line: 1, column: 5 });
  assert.deepEqual(getCaretLineColumn('\tx', 2, 4), { line: 0, column: 5 });
  const rect = computeCaretAnchorRect('{\n  "ab', 4, {
    rectLeft: 100, rectTop: 50, paddingLeft: 12, paddingTop: 12,
    scrollLeft: 0, scrollTop: 20, charWidth: 7, lineHeight: 20,
  });
  assert.deepEqual(rect, { left: 126, right: 126, top: 62, bottom: 82, width: 0, height: 20 });
});

test('shouldAutoOpenJsonCompletion keeps empty unquoted key slots closed', () => {
  assert.equal(shouldAutoOpenJsonCompletion(ctxAt('{ "a": 1, | }').ctx), false);
  assert.equal(shouldAutoOpenJsonCompletion(ctxAt('{ "a": 1, "| }').ctx), true);
  assert.equal(shouldAutoOpenJsonCompletion(ctxAt('{ "a": 1, b| }').ctx), true);
  assert.equal(shouldAutoOpenJsonCompletion(ctxAt('{ "side": | }').ctx), true);
  assert.equal(shouldAutoOpenJsonCompletion(null), false);
});
