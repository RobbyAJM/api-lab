// Glue tests: the completion logic is tested in Rust (packages/app-logic/src/editor/tests.rs).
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
  computeCaretAnchorRect,
  filterCompletionItems,
  getCaretLineColumn,
  shouldAutoOpenJsonCompletion,
  specModelFromSamplePayload,
  type SpecModel,
} from './specCompletion.ts';

const enums = { OrderSide: ['ORDER_SIDE_UNSPECIFIED', 'BUY', 'SELL'] };
const grpcModel: SpecModel = buildGrpcSpecModel({
  requestFields: [
    { name: 'symbol', field_type: 'string' },
    { name: 'side', field_type: 'OrderSide' },
    { name: 'legs', field_type: 'Leg[]' },
  ],
  schemas: { Leg: [{ name: 'leg_id', field_type: 'string' }, { name: 'side', field_type: 'OrderSide' }] },
  enums,
})!;

const labels = (items: { label: string }[]) => items.map((i) => i.label);

function ctxAt(marked: string) {
  const cursor = marked.indexOf('|');
  const text = marked.replace('|', '');
  return { text, ctx: analyzeJsonCompletionContext(text, cursor) };
}

test('gRPC model: reflection fields become typed fields; enums are the caller object', () => {
  assert.deepEqual(grpcModel.fields, [
    { name: 'symbol', type: 'string' },
    { name: 'side', type: 'OrderSide' },
    { name: 'legs', type: 'Leg[]' },
  ]);
  assert.equal(grpcModel.enums, enums);
  assert.equal(grpcModel.style, 'proto');
  assert.equal(buildGrpcSpecModel({}), null);
  assert.deepEqual(buildGrpcSpecModel({ samplePayload: { a: 1 } })?.enums, {});
});

test('context and suggestions round-trip through the bridge', () => {
  const { ctx } = ctxAt('{ "legs": [{ "side": "S|" }] }');
  assert.deepEqual(ctx, { kind: 'value', path: ['legs', 0, 'side'], key: 'side', prefix: 'S', replaceStart: 21, replaceEnd: 24 });
  const items = buildJsonCompletions(grpcModel, ctx);
  assert.deepEqual(items, [
    { label: 'SELL', kind: 'enum', detail: 'OrderSide' },
    { label: 'ORDER_SIDE_UNSPECIFIED', kind: 'enum', detail: 'OrderSide' },
  ]);
  // The registered model is reused for later keystrokes.
  assert.deepEqual(labels(buildJsonCompletions(grpcModel, ctxAt('{ "s| }').ctx)), ['symbol', 'side', 'legs']);
  assert.deepEqual(buildJsonCompletions(null, ctx), []);
  assert.deepEqual(buildJsonCompletions(grpcModel, null), []);
  assert.equal(ctxAt('|{ }').ctx, null);
});

test('an invalid key after the caret throws like JSON.parse did', () => {
  assert.throws(() => analyzeJsonCompletionContext('{ "a", "b\\x": 1 }', 3));
});

test('applyJsonCompletion and the auto-open rule', () => {
  const { text, ctx } = ctxAt('{ "sy|": 1 }');
  assert.deepEqual(applyJsonCompletion(text, ctx!, { label: 'symbol', kind: 'field' }), { text: '{ "symbol": 1 }', cursor: 12 });
  assert.equal(shouldAutoOpenJsonCompletion(ctxAt('{ "a": 1, | }').ctx), false);
  assert.equal(shouldAutoOpenJsonCompletion(ctx), true);
  assert.equal(shouldAutoOpenJsonCompletion(null), false);
});

test('filterCompletionItems returns the caller items in ranked order', () => {
  const items = ['created_at', 'id', 'status_id'].map((label) => ({ label, kind: 'field' as const, extra: label.length }));
  const out = filterCompletionItems(items, 'id');
  assert.deepEqual(labels(out), ['id', 'status_id']);
  assert.equal(out[0], items[1]);
  assert.deepEqual(labels(filterCompletionItems(items, '', 2)), ['created_at', 'id']);
});

test('HTTP model keeps the caller arrays; flat suggestions', () => {
  const requestFields = [
    { name: 'name', type: 'string', required: true, description: 'Display name' },
    { name: 'role', type: 'Role' },
  ];
  const model = buildHttpSpecModel({ requestFields, enums: { Role: ['admin', 'viewer'] } })!;
  assert.equal(model.fields, requestFields);
  assert.equal(buildHttpSpecModel(null), null);
  assert.deepEqual(buildFlatFieldNameCompletions(model, 'na', new Set(['na'])), [
    { label: 'name', kind: 'field', detail: 'string', description: 'Display name', required: true },
  ]);
  assert.deepEqual(labels(buildFlatEnumCompletions(model, 'role')), ['admin', 'viewer']);
  assert.deepEqual(buildFlatEnumCompletions(model, ''), []);
  assert.deepEqual(buildFlatFieldNameCompletions(null, '', []), []);
});

test('sample payload model carries the caller enums and style', () => {
  const sampleEnums = { OrderSide: ['BUY', 'SELL'] };
  const model = specModelFromSamplePayload({ side: 'BUY', legs: [{ ratio: 1.5 }] }, sampleEnums, 'openapi');
  assert.deepEqual(model, {
    fields: [{ name: 'side', type: 'OrderSide' }, { name: 'legs', type: 'Legs[]' }],
    schemas: { Legs: [{ name: 'ratio', type: 'double' }] },
    enums: sampleEnums,
    style: 'openapi',
  });
  assert.deepEqual(specModelFromSamplePayload(undefined).fields, []);
});

test('caret geometry', () => {
  assert.deepEqual(getCaretLineColumn('{\n  "ab', 7), { line: 1, column: 5 });
  assert.deepEqual(getCaretLineColumn('\tx', 2, 4), { line: 0, column: 5 });
  assert.deepEqual(getCaretLineColumn('ab', -3), { line: 0, column: 0 });
  const rect = computeCaretAnchorRect('{\n  "ab', 4, {
    rectLeft: 100, rectTop: 50, paddingLeft: 12, paddingTop: 12,
    scrollLeft: 0, scrollTop: 20, charWidth: 7, lineHeight: 20,
  });
  assert.deepEqual(rect, { left: 126, right: 126, top: 62, bottom: 82, width: 0, height: 20 });
});
