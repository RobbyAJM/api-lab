import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_SCRIPT_COMPLETIONS,
  applyScriptCompletion,
  findScriptEntry,
  getScriptCompletions,
  getScriptMembers,
  normalizeScriptPath,
  readMemberChain,
  registerScriptCompletions,
  scanScriptState,
  shouldAutoOpenScriptCompletion,
  signatureType,
  type ScriptCompletionContext,
  type ScriptContext,
} from './scriptCompletions.ts';

const ALL_CONTEXTS: ScriptContext[] = ['http-pre', 'http-before-response', 'http-post', 'grpc-pre', 'grpc-before-response', 'grpc-post', 'workflow-script', 'workflow-evaluate', 'workflow-display'];

/** Completes `src` where `|` marks the caret. */
function complete(src: string, context: ScriptCompletionContext = 'any', variableNames?: string[]) {
  const cursor = src.indexOf('|');
  const text = src.slice(0, cursor) + src.slice(cursor + 1);
  return { text, result: getScriptCompletions(text, cursor, { context, variableNames }) };
}

function labels(src: string, context: ScriptCompletionContext = 'any', variableNames?: string[]) {
  return complete(src, context, variableNames).result?.items.map((i) => i.label) ?? null;
}

test('catalog: every entry parent exists in each of its contexts', () => {
  for (const entry of BUILTIN_SCRIPT_COMPLETIONS) {
    const idx = entry.path.lastIndexOf('.');
    if (idx < 0) continue;
    const parent = entry.path.slice(0, idx);
    for (const ctx of entry.contexts ?? ALL_CONTEXTS) {
      // `pm.expect()` is the call result of the `pm.expect` method.
      const lookup = parent.endsWith('()') ? parent.slice(0, -2) : parent;
      assert.ok(findScriptEntry(lookup, ctx), `${entry.path} has no parent ${lookup} in ${ctx}`);
    }
  }
});

test('catalog: entries have signature and doc', () => {
  for (const entry of BUILTIN_SCRIPT_COMPLETIONS) {
    assert.ok(entry.signature.trim(), entry.path);
    assert.ok(entry.doc.trim(), entry.path);
  }
});

test('getScriptMembers: pm members depend on context', () => {
  const names = (ctx: ScriptCompletionContext) => getScriptMembers('pm', ctx).map((e) => e.path);
  assert.ok(names('http-pre').includes('pm.request'));
  assert.ok(!names('http-pre').includes('pm.response'));
  assert.ok(names('http-post').includes('pm.response'));
  assert.ok(names('workflow-evaluate').includes('pm.response'));
  assert.ok(!names('workflow-evaluate').includes('pm.request'));
  assert.deepEqual(
    names('http-post').filter((p) => ['pm.test', 'pm.expect', 'pm.environment', 'pm.variables'].includes(p)).sort(),
    ['pm.environment', 'pm.expect', 'pm.test', 'pm.variables']
  );
});

test('getScriptMembers: http vs grpc request members', () => {
  const http = getScriptMembers('pm.request', 'http-pre').map((e) => e.path);
  const grpc = getScriptMembers('pm.request', 'grpc-pre').map((e) => e.path);
  assert.ok(http.includes('pm.request.headers'));
  assert.ok(!http.includes('pm.request.metadata'));
  assert.ok(grpc.includes('pm.request.metadata'));
  assert.ok(grpc.includes('pm.request.payload'));
  assert.ok(!grpc.includes('pm.request.headers'));
});

test('getScriptMembers: Pre Request override members', () => {
  const req = getScriptMembers('pm.request', 'http-pre').map((e) => e.path);
  for (const p of ['pm.request.method', 'pm.request.url', 'pm.request.bodyType', 'pm.request.body']) assert.ok(req.includes(p), p);
  const body = getScriptMembers('pm.request.body', 'http-pre').map((e) => e.path);
  assert.deepEqual(
    ['pm.request.body.raw', 'pm.request.body.mode', 'pm.request.body.update'].filter((p) => !body.includes(p)),
    []
  );
  const headers = getScriptMembers('pm.request.headers', 'http-pre').map((e) => e.path);
  for (const p of ['upsert', 'add', 'remove', 'get', 'set']) assert.ok(headers.includes(`pm.request.headers.${p}`), p);
  const meta = getScriptMembers('pm.request.metadata', 'grpc-pre').map((e) => e.path);
  for (const p of ['upsert', 'add', 'remove']) assert.ok(meta.includes(`pm.request.metadata.${p}`), p);
  assert.ok(getScriptMembers('pm.request', 'grpc-pre').some((e) => e.path === 'pm.request.body'));
});

test('getScriptMembers: pm.request.url query API', () => {
  const url = getScriptMembers('pm.request.url', 'http-pre').map((e) => e.path);
  for (const p of ['query', 'getQueryString', 'getPath']) assert.ok(url.includes(`pm.request.url.${p}`), p);
  const q = getScriptMembers('pm.request.url.query', 'http-pre').map((e) => e.path.split('.').pop());
  assert.deepEqual(
    ['all', 'get', 'toObject', 'add', 'upsert', 'remove', 'clear', 'count'].filter((m) => !q.includes(m)),
    []
  );
});

test('getScriptMembers: pm.context and replaceIn exist in request script phases', () => {
  for (const ctx of ['http-pre', 'http-before-response', 'http-post', 'grpc-pre'] as const) {
    assert.ok(getScriptMembers('pm', ctx).some((e) => e.path === 'pm.context'), ctx);
    assert.ok(getScriptMembers('pm.variables', ctx).some((e) => e.path === 'pm.variables.replaceIn'), ctx);
  }
  assert.ok(!getScriptMembers('pm', 'workflow-evaluate').some((e) => e.path === 'pm.context'));
});

test('getScriptMembers: Before Response contexts expose a writable pm.response', () => {
  const pmHttp = getScriptMembers('pm', 'http-before-response').map((e) => e.path);
  assert.ok(pmHttp.includes('pm.response'));
  assert.ok(pmHttp.includes('pm.request'));
  assert.ok(pmHttp.includes('pm.test'));
  const resp = getScriptMembers('pm.response', 'http-before-response').map((e) => e.path);
  assert.ok(resp.includes('pm.response.setBody'));
  assert.ok(resp.includes('pm.response.body'));
  const headers = getScriptMembers('pm.response.headers', 'http-before-response').map((e) => e.path);
  for (const p of ['upsert', 'set', 'remove', 'get']) assert.ok(headers.includes(`pm.response.headers.${p}`), p);
  assert.ok(getScriptMembers('pm.response', 'grpc-before-response').some((e) => e.path === 'pm.response.metadata'));
  // After Response keeps pm.response read-only
  assert.ok(!getScriptMembers('pm.response', 'http-post').some((e) => e.path === 'pm.response.setBody'));
  assert.ok(!getScriptMembers('pm.response.headers', 'http-post').some((e) => e.path === 'pm.response.headers.upsert'));
  assert.ok(getScriptMembers('pm.response.headers', 'http-post').some((e) => e.path === 'pm.response.headers.get'));
});

test('getScriptMembers: "any" dedupes labels that exist in several contexts', () => {
  const methods = getScriptMembers('pm.request', 'any').filter((e) => e.path === 'pm.request.method');
  assert.equal(methods.length, 1);
});

test('normalizeScriptPath: collapses language chains', () => {
  assert.equal(normalizeScriptPath('pm.expect().to.not.be', 'http-post'), 'pm.expect()');
  assert.equal(normalizeScriptPath('pm.expect().to.not.be', 'workflow-evaluate'), 'pm.expect().to.be');
  assert.equal(normalizeScriptPath('pm.response.to.not.have', 'http-post'), 'pm.response.to');
  assert.equal(normalizeScriptPath('pm.environment', 'http-post'), 'pm.environment');
});

test('signatureType', () => {
  assert.equal(signatureType('get(key: string): string | undefined', 'method'), 'string | undefined');
  assert.equal(signatureType('above(n: number)', 'method'), 'fn');
  assert.equal(signatureType('code: number', 'property'), 'number');
  assert.equal(signatureType('pm.response', 'namespace'), 'namespace');
});

test('registerScriptCompletions: adds and removes entries', () => {
  const remove = registerScriptCompletions([
    { path: 'pm.sandbox', kind: 'namespace', signature: 'pm.sandbox', doc: 'Test API.', contexts: ['workflow-evaluate'] },
    { path: 'pm.sandbox.display', kind: 'namespace', signature: 'display', doc: 'Display.', contexts: ['workflow-evaluate'] },
  ]);
  try {
    assert.deepEqual(labels('pm.sandbox.|', 'workflow-evaluate'), ['display']);
    assert.ok(!labels('pm.|', 'http-pre')!.includes('sandbox'));
  } finally {
    remove();
  }
  assert.equal(labels('pm.sandbox.|', 'workflow-evaluate'), null);
});

test('pm.workflow.variables: workflow contexts only, with variable-name arguments', () => {
  assert.deepEqual(labels('pm.workflow.|', 'workflow-script'), ['variables']);
  assert.deepEqual(labels('pm.workflow.variables.|', 'workflow-evaluate'), ['get', 'set', 'has', 'toObject']);
  assert.deepEqual(labels("pm.workflow.variables.set('|", 'workflow-script', ['counter']), ['counter']);
  assert.ok(!labels('pm.|', 'http-pre')!.includes('workflow'));
  assert.ok(labels('pm.|', 'workflow-script')!.includes('workflow'));
});

test('scanScriptState: strings, templates and comments', () => {
  assert.equal(scanScriptState('const a = "x', 12).mode, '"');
  assert.equal(scanScriptState('const a = "x', 12).stringStart, 10);
  assert.equal(scanScriptState('const a = "x"; b', 16).mode, 'code');
  assert.equal(scanScriptState('// pm.', 6).mode, 'line-comment');
  assert.equal(scanScriptState('/* pm. */ pm.', 13).mode, 'code');
  assert.equal(scanScriptState('`a ${pm.', 8).mode, 'code');
  assert.equal(scanScriptState('`a ${ {x:1} } b', 15).mode, '`');
  assert.equal(scanScriptState("'it\\'s", 6).mode, "'");
});

test('readMemberChain', () => {
  assert.equal(readMemberChain('pm.response.', 11), 'pm.response');
  assert.equal(readMemberChain('pm.expect(body.items[0]).to.', 27), 'pm.expect().to');
  assert.equal(readMemberChain('pm . environment .', 17), 'pm.environment');
  assert.equal(readMemberChain('pm?.response?.', 13), 'pm.response');
  assert.equal(readMemberChain('arr[0].', 6), null);
});

test('member completion: pm.res| suggests response first', () => {
  const { text, result } = complete('pm.res|', 'http-post');
  assert.ok(result);
  assert.equal(result.kind, 'member');
  assert.equal(result.items[0].label, 'response');
  assert.equal(result.items[0].kind, 'namespace');
  assert.equal(result.replaceStart, 3);
  assert.equal(result.replaceEnd, 6);
  assert.equal(text, 'pm.res');
});

test('member completion: ranking prefers prefix matches over substring', () => {
  // "e" prefixes environment/expect; "test" only contains it.
  const l = labels('pm.e|', 'http-post')!;
  assert.deepEqual(l.slice(0, 2), ['environment', 'expect']);
  assert.ok(l.includes('test'));
  assert.ok(l.indexOf('test') > 1);
});

test('member completion: no pm.response in pre-request scripts', () => {
  assert.ok(!labels('pm.|', 'http-pre')!.includes('response'));
  assert.ok(labels('pm.|', 'http-pre')!.includes('request'));
});

test('member completion: environment methods carry signature and doc', () => {
  const { result } = complete('pm.environment.|', 'http-pre');
  const get = result!.items.find((i) => i.label === 'get')!;
  assert.equal(get.kind, 'method');
  assert.equal(get.signature, 'get(key: string): string | undefined');
  assert.ok(get.description);
  assert.equal(get.detail, 'string | undefined');
});

test('member completion: expect chains', () => {
  const hook = labels('pm.expect(x).to.be.|', 'http-post')!;
  assert.ok(hook.includes('equal'));
  assert.ok(hook.includes('above'));
  const evalLabels = labels('pm.expect(x).to.|', 'workflow-evaluate')!;
  assert.deepEqual(evalLabels, ['not', 'equal', 'eql', 'include', 'be', 'have']);
  assert.deepEqual(labels('pm.expect(x).to.not.have.|', 'workflow-evaluate'), ['property', 'lengthOf']);
});

test('member completion: response assertions', () => {
  assert.ok(labels('pm.response.to.have.|', 'http-post')!.includes('status'));
  assert.equal(labels('pm.response.to.|', 'workflow-evaluate'), null);
});

test('member completion: evaluate request binding', () => {
  assert.ok(labels('request.http.|', 'workflow-evaluate')!.includes('status'));
  assert.ok(labels('request.|', 'http-pre') === null);
});

test('member completion: unknown chains and comments give nothing', () => {
  assert.equal(labels('foo.|'), null);
  assert.equal(labels('pm.response.json().|', 'http-post'), null);
  assert.equal(labels('// pm.|'), null);
  assert.equal(labels('const x = 1.|'), null);
});

test('member completion: replace range covers the rest of the word', () => {
  const { result } = complete('pm.envi|ronment.get', 'http-pre');
  assert.equal(result!.replaceStart, 3);
  assert.equal(result!.replaceEnd, 14);
});

test('root completion: globals by context', () => {
  const pre = labels('|', 'http-pre')!;
  assert.ok(pre.includes('pm'));
  assert.ok(pre.includes('console'));
  assert.ok(!pre.includes('response'));
  assert.ok(!pre.includes('prev'));
  const evalRoot = labels('|', 'workflow-evaluate')!;
  assert.ok(evalRoot.includes('prev'));
  assert.ok(evalRoot.includes('nodes'));
  assert.deepEqual(labels('con|', 'http-post'), ['console']);
});

test('root completion: skipped after declaration keywords', () => {
  assert.equal(complete('const res|', 'http-post').result, null);
  assert.ok(complete('x = res|', 'http-post').result);
});

test('variable completion inside pm.environment.get string', () => {
  const vars = ['BASE_URL', 'API_KEY', 'AUTH_TOKEN'];
  const { result } = complete("pm.environment.get('A|')", 'http-pre', vars);
  assert.equal(result!.kind, 'variable');
  assert.deepEqual(result!.items.map((i) => i.label), ['API_KEY', 'AUTH_TOKEN', 'BASE_URL']);
  assert.equal(result!.replaceStart, 20);
  assert.equal(result!.replaceEnd, 21);
  assert.deepEqual(labels('pm.variables.set("|', 'http-pre', vars), ['API_KEY', 'AUTH_TOKEN', 'BASE_URL']);
  assert.equal(labels("console.log('|')", 'http-pre', vars), null);
  assert.deepEqual(labels("pm.environment.get('|')", 'http-pre'), []);
});

test('shouldAutoOpenScriptCompletion', () => {
  assert.equal(shouldAutoOpenScriptCompletion(complete('pm.|', 'http-pre').result), true);
  assert.equal(shouldAutoOpenScriptCompletion(complete('p|', 'http-pre').result), false);
  assert.equal(shouldAutoOpenScriptCompletion(complete('co|', 'http-pre').result), true);
  assert.equal(shouldAutoOpenScriptCompletion(null), false);
});

test('applyScriptCompletion: methods, properties and variables', () => {
  const apply = (src: string, label: string, context: ScriptCompletionContext = 'http-post', vars?: string[]) => {
    const { text, result } = complete(src, context, vars);
    const item = result!.items.find((i) => i.label === label)!;
    const edit = applyScriptCompletion(text, result!, item);
    return edit.text.slice(0, edit.cursor) + '|' + edit.text.slice(edit.cursor);
  };
  assert.equal(apply('pm.res|', 'response'), 'pm.response|');
  assert.equal(apply('pm.environment.g|', 'get'), 'pm.environment.get(|)');
  assert.equal(apply('pm.response.j|', 'json'), 'pm.response.json()|');
  assert.equal(apply('pm.environment.g|("A")', 'get'), 'pm.environment.get(|"A")');
  assert.equal(apply('pm.envi|ronment', 'environment'), 'pm.environment|');
  assert.equal(apply("pm.environment.get('BA|')", 'BASE_URL', 'http-pre', ['BASE_URL']), "pm.environment.get('BASE_URL|')");
});

test('workflow-display: pm.workflow.input / display only in Custom Display scripts', () => {
  const members = (path: string, ctx: ScriptCompletionContext) => getScriptMembers(path, ctx).map((e) => e.path);
  assert.deepEqual(members('pm.workflow', 'workflow-display').sort(), [
    'pm.workflow.display',
    'pm.workflow.input',
    'pm.workflow.variables',
  ]);
  assert.deepEqual(members('pm.workflow.input', 'workflow-display').sort(), [
    'pm.workflow.input.get',
    'pm.workflow.input.json',
    'pm.workflow.input.text',
  ]);
  assert.deepEqual(members('pm.workflow.display', 'workflow-display').sort(), [
    'pm.workflow.display.clear',
    'pm.workflow.display.show',
  ]);
  assert.ok(!members('pm.workflow', 'workflow-evaluate').includes('pm.workflow.display'));
  assert.ok(members('pm', 'workflow-display').includes('pm.environment'));
  assert.ok(labels('pm.workflow.display.|', 'workflow-display').includes('show'));
  assert.ok(labels('pm.workflow.input.|', 'workflow-display').includes('json'));
});
