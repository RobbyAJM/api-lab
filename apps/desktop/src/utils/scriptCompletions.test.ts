// Glue tests: the catalog, caret analysis and ranking are tested in Rust
// (packages/app-logic/src/editor/tests.rs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyScriptCompletion,
  getBuiltinScriptCompletions,
  getScriptCompletionCatalog,
  getScriptCompletions,
  registerScriptCompletions,
  shouldAutoOpenScriptCompletion,
  type ScriptCompletionContext,
  type ScriptCompletionEntry,
} from './scriptCompletions.ts';

function complete(src: string, context: ScriptCompletionContext = 'any', variableNames?: string[]) {
  const cursor = src.indexOf('|');
  const text = src.slice(0, cursor) + src.slice(cursor + 1);
  return { text, result: getScriptCompletions(text, cursor, { context, variableNames }) };
}

const labels = (src: string, context: ScriptCompletionContext = 'any') =>
  complete(src, context).result?.items.map((i) => i.label) ?? null;

test('the built-in catalog loads once, in display order', () => {
  const catalog = getBuiltinScriptCompletions();
  assert.equal(getBuiltinScriptCompletions(), catalog);
  assert.equal(getScriptCompletionCatalog(), catalog);
  assert.deepEqual(catalog[0], { path: 'pm', kind: 'global', signature: 'pm', doc: 'Script API: variables, environment, request, response, test, expect.' });
  assert.ok(catalog.length > 100);
  assert.ok(catalog.some((e) => e.path === 'pm.request.headers.upsert' && e.contexts?.includes('http-pre')));
});

test('member, root and variable results', () => {
  const { result } = complete('pm.environment.g|', 'http-pre');
  assert.deepEqual(result, {
    kind: 'member',
    replaceStart: 15,
    replaceEnd: 16,
    query: 'g',
    items: [
      {
        label: 'get',
        kind: 'method',
        detail: 'string | undefined',
        signature: 'get(key: string): string | undefined',
        description: 'Reads a variable (active environment view of the merged variable map).',
      },
    ],
  });
  assert.deepEqual(labels('con|', 'http-post'), ['console']);
  const vars = complete("pm.environment.get('A|')", 'http-pre', ['BASE_URL', 'API_KEY', 'API_KEY']).result!;
  assert.equal(vars.kind, 'variable');
  assert.deepEqual(vars.items, [
    { label: 'API_KEY', kind: 'variable', detail: 'variable' },
    { label: 'BASE_URL', kind: 'variable', detail: 'variable' },
  ]);
  assert.equal(labels('// pm.|'), null);
});

test('registered entries extend the catalog until removed', () => {
  const entries: ScriptCompletionEntry[] = [
    { path: 'pm.sandbox', kind: 'namespace', signature: 'pm.sandbox', doc: 'Test API.', contexts: ['workflow-evaluate'] },
    { path: 'pm.sandbox.display', kind: 'namespace', signature: 'display', doc: 'Display.', contexts: ['workflow-evaluate'] },
  ];
  const remove = registerScriptCompletions(entries);
  try {
    assert.deepEqual(labels('pm.sandbox.|', 'workflow-evaluate'), ['display']);
    assert.ok(!labels('pm.|', 'http-pre')!.includes('sandbox'));
    assert.equal(getScriptCompletionCatalog().length, getBuiltinScriptCompletions().length + 2);
  } finally {
    remove();
  }
  assert.equal(labels('pm.sandbox.|', 'workflow-evaluate'), null);
});

test('an explicit catalog replaces the built-in one', () => {
  const catalog: ScriptCompletionEntry[] = [{ path: 'only', kind: 'global', signature: 'only', doc: 'Only.' }];
  assert.deepEqual(getScriptCompletions('o', 1, { catalog })?.items.map((i) => i.label), ['only']);
  assert.equal(getScriptCompletions('pm.', 3, { catalog }), null);
});

test('shouldAutoOpenScriptCompletion', () => {
  assert.equal(shouldAutoOpenScriptCompletion(complete('pm.|', 'http-pre').result), true);
  assert.equal(shouldAutoOpenScriptCompletion(complete('p|', 'http-pre').result), false);
  assert.equal(shouldAutoOpenScriptCompletion(complete('co|', 'http-pre').result), true);
  assert.equal(shouldAutoOpenScriptCompletion(null), false);
});

test('applyScriptCompletion', () => {
  const at = (edit: { text: string; cursor: number }) => edit.text.slice(0, edit.cursor) + '|' + edit.text.slice(edit.cursor);
  const range = { replaceStart: 15, replaceEnd: 16 };
  assert.equal(at(applyScriptCompletion('pm.environment.g', range, { label: 'get', kind: 'method', signature: 'get(key: string)' })), 'pm.environment.get(|)');
  assert.equal(at(applyScriptCompletion('pm.response.j', { replaceStart: 12, replaceEnd: 13 }, { label: 'json', kind: 'method', signature: 'json(): any' })), 'pm.response.json()|');
  assert.equal(at(applyScriptCompletion('pm.res', { replaceStart: 3, replaceEnd: 6 }, { label: 'response', kind: 'namespace' })), 'pm.response|');
  assert.equal(at(applyScriptCompletion('x', { replaceStart: 0, replaceEnd: 1 }, { label: 'run', kind: 'method' })), 'run()|');
});
