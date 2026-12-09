import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCRIPT_DICTIONARY,
  SCRIPT_DICTIONARY_LIMITS,
  SCRIPT_PHASES,
  SCRIPT_PROTOCOLS,
  allScriptDictionaryEntries,
  filterScriptDictionary,
  isScriptDictionaryShortcut,
  scriptDictionaryShortcutAction,
  scriptDictionaryEntryLabel,
  formatScriptScope,
  matchesScriptDictionaryEntry,
  scriptDictionaryEntryToMarkdown,
  scriptDictionarySectionToMarkdown,
  scriptDictionaryToMarkdown,
} from './scriptDictionary.ts';
import { BUILTIN_SCRIPT_COMPLETIONS } from './scriptCompletions.ts';

/**
 * Scripts v2 APIs documented in the dictionary before `scriptCompletions.ts` offers them.
 * Remove each path here once its completion entry lands; the last test fails on stale items.
 */
const UPCOMING_NOT_IN_COMPLETIONS: readonly string[] = [];

const entries = allScriptDictionaryEntries();
const documentedPaths = new Set(entries.flatMap((e) => e.paths));
const catalogPaths = new Set(BUILTIN_SCRIPT_COMPLETIONS.map((e) => e.path));

test('every entry has an id, signature, description, example, phases and protocols', () => {
  assert.ok(entries.length > 40);
  for (const e of entries) {
    assert.ok(e.id.trim(), `entry without id: ${e.signature}`);
    assert.ok(e.signature.trim(), `${e.id}: empty signature`);
    assert.ok(e.description.trim(), `${e.id}: empty description`);
    assert.ok(e.example.trim(), `${e.id}: empty example`);
    assert.ok(e.phases.length > 0, `${e.id}: no phases`);
    assert.ok(e.protocols.length > 0, `${e.id}: no protocols`);
    for (const p of e.phases) assert.ok(SCRIPT_PHASES.includes(p), `${e.id}: unknown phase ${p}`);
    for (const p of e.protocols) assert.ok(SCRIPT_PROTOCOLS.includes(p), `${e.id}: unknown protocol ${p}`);
  }
});

test('entry and section ids are unique', () => {
  const ids = entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  const sectionIds = SCRIPT_DICTIONARY.map((s) => s.id);
  assert.equal(new Set(sectionIds).size, sectionIds.length);
});

test('dictionary covers the execution order, every phase and complete examples per phase', () => {
  const order = SCRIPT_DICTIONARY.find((s) => s.id === 'basics');
  assert.ok(order?.notes && order.notes.length >= 5);
  const recipes = entries.filter((e) => e.kind === 'recipe');
  for (const phase of SCRIPT_PHASES) {
    assert.ok(entries.some((e) => e.phases.includes(phase)), `no entries for ${phase}`);
    assert.ok(recipes.some((e) => e.phases.includes(phase)), `no example for ${phase}`);
  }
});

test('scope line omits parts that cover every phase / protocol', () => {
  assert.equal(formatScriptScope({ phases: SCRIPT_PHASES, protocols: SCRIPT_PROTOCOLS }), '');
  assert.equal(formatScriptScope({ phases: ['before-response'], protocols: SCRIPT_PROTOCOLS }), 'Before Response');
  assert.equal(formatScriptScope({ phases: SCRIPT_PHASES, protocols: ['grpc'] }), 'gRPC');
  assert.equal(formatScriptScope({ phases: ['pre', 'workflow'], protocols: ['http'] }), 'Pre Request, Workflow · HTTP');
});

test('method index label is the bare API name', () => {
  assert.equal(scriptDictionaryEntryLabel({ signature: 'pm.variables.get(key: string): string | undefined' }), 'pm.variables.get');
  assert.equal(scriptDictionaryEntryLabel({ signature: 'pm.request.body = string | object' }), 'pm.request.body');
  assert.equal(scriptDictionaryEntryLabel({ signature: 'pm.context: Record<string, any>' }), 'pm.context');
  assert.equal(scriptDictionaryEntryLabel({ signature: 'Workflow: carry a cursor', kind: 'recipe' }), 'Workflow: carry a cursor');
});

test('descriptions, section intros and notes stay short enough to read', () => {
  const { description, note } = SCRIPT_DICTIONARY_LIMITS;
  for (const s of SCRIPT_DICTIONARY) {
    assert.ok(s.description.length <= description, `${s.id} intro is ${s.description.length} chars`);
    for (const n of s.notes ?? []) assert.ok(n.length <= note, `${s.id} note is ${n.length} chars: ${n}`);
  }
  for (const e of entries) {
    assert.ok(e.description.length <= description, `${e.id} description is ${e.description.length} chars`);
  }
});

test('filter by protocol drops entries of the other protocol only', () => {
  const grpc = filterScriptDictionary({ protocol: 'grpc' }).flatMap((s) => s.entries);
  assert.ok(grpc.some((e) => e.id === 'pm.request.payload'));
  assert.ok(grpc.some((e) => e.id === 'pm.test'));
  assert.ok(!grpc.some((e) => e.id === 'pm.request.body.update'));
  const http = filterScriptDictionary({ protocol: 'http' }).flatMap((s) => s.entries);
  assert.ok(!http.some((e) => e.id === 'pm.request.payload'));
});

test('text filter is case-insensitive, matches every term and drops empty sections', () => {
  const sections = filterScriptDictionary({ query: 'UPSERT headers' });
  const ids = sections.flatMap((s) => s.entries.map((e) => e.id));
  assert.ok(ids.includes('pm.request.headers.upsert'));
  assert.ok(ids.includes('pm.response.headers.upsert'));
  assert.ok(sections.every((s) => s.entries.length > 0));
  assert.deepEqual(filterScriptDictionary({ query: 'zzzz-no-such-thing' }), []);
});

test('basics section stays visible without a query and matches its prose', () => {
  assert.ok(filterScriptDictionary({}).some((s) => s.id === 'basics'));
  assert.ok(filterScriptDictionary({ query: 'priority' }).some((s) => s.id === 'basics'));
  assert.ok(!filterScriptDictionary({ query: 'toObject' }).some((s) => s.id === 'basics'));
});

test('combined filters', () => {
  const entry = entries.find((e) => e.id === 'pm.request.payload')!;
  assert.equal(matchesScriptDictionaryEntry(entry, { protocol: 'grpc', query: 'payload' }), true);
  assert.equal(matchesScriptDictionaryEntry(entry, { protocol: 'http' }), false);
  assert.equal(matchesScriptDictionaryEntry(entry, { protocol: 'all' }), true);
});

test('markdown contains every signature, description and example', () => {
  const md = scriptDictionaryToMarkdown();
  assert.ok(md.startsWith('# API Lab Script Dictionary'));
  for (const section of SCRIPT_DICTIONARY) assert.ok(md.includes(`## ${section.title}`), section.title);
  for (const e of entries) {
    assert.ok(md.includes(e.signature), `missing signature ${e.signature}`);
    assert.ok(md.includes(e.description), `missing description of ${e.id}`);
    assert.ok(md.includes(e.example), `missing example of ${e.id}`);
  }
});

test('markdown code fences are balanced and survive backticks in examples', () => {
  const entry = entries.find((e) => e.example.includes('`'))!;
  assert.ok(entry, 'expected an example containing a template literal');
  const md = scriptDictionaryEntryToMarkdown({ ...entry, example: 'const s = ```x```;' });
  assert.match(md, /^````js$/m);
  assert.match(md, /^````$/m);
  const fences = scriptDictionaryToMarkdown().match(/^`{3,}/gm) ?? [];
  assert.equal(fences.length % 2, 0);
});

test('section markdown lists phases and protocols per entry', () => {
  const section = SCRIPT_DICTIONARY.find((s) => s.id === 'request')!;
  const md = scriptDictionarySectionToMarkdown(section);
  assert.match(md, /^## Request$/m);
  assert.match(md, /^### `pm\.request\.payload/m);
  assert.match(md, /Protocols: gRPC\./);
  assert.match(md, /Phases: Pre Request, Before Response, After Response, Workflow\./);
});

test('every scriptCompletions catalog path has a dictionary entry', () => {
  const missing = [...catalogPaths].filter((p) => !documentedPaths.has(p));
  assert.deepEqual(missing, [], `add dictionary entries (paths) for: ${missing.join(', ')}`);
});

test('every documented pm.* path exists in scriptCompletions or is an allow-listed upcoming API', () => {
  const extra = [...documentedPaths].filter(
    (p) => p.startsWith('pm') && !catalogPaths.has(p) && !UPCOMING_NOT_IN_COMPLETIONS.includes(p)
  );
  assert.deepEqual(extra, [], `unknown pm paths documented: ${extra.join(', ')}`);
  const stale = UPCOMING_NOT_IN_COMPLETIONS.filter((p) => catalogPaths.has(p) || !documentedPaths.has(p));
  assert.deepEqual(stale, [], `remove from UPCOMING_NOT_IN_COMPLETIONS: ${stale.join(', ')}`);
});

test('F1 without modifiers is the dictionary shortcut', () => {
  assert.equal(isScriptDictionaryShortcut({ key: 'F1' }), true);
  assert.equal(isScriptDictionaryShortcut({ key: 'F1', ctrlKey: true }), false);
  assert.equal(isScriptDictionaryShortcut({ key: 'F2' }), false);
});

const encryptionSection = SCRIPT_DICTIONARY.find((sec) => sec.id === 'recipe-encrypted-payloads')!;
const recipeCode = (id: string) => encryptionSection.entries.find((e) => e.id === id)!.example;

test('encrypted payloads recipe is documented with global-script priorities', () => {
  assert.ok(encryptionSection);
  const prose = [encryptionSection.description, ...(encryptionSection.notes ?? [])].join('\n');
  assert.match(prose, /-100/);
  assert.match(prose, /priority \(e\.g\. 100\)/);
  assert.match(prose, /Negative priorities are allowed/);
  assert.ok(SCRIPT_DICTIONARY.some((sec) => sec.id === 'web-apis'));
  for (const id of ['pm.context', 'pm.variables.replaceIn', 'web.crypto.subtle', 'web.base64']) {
    assert.ok(entries.some((e) => e.id === id), id);
  }
});

test('Copy all as Markdown contains the encryption recipe verbatim', () => {
  const md = scriptDictionaryToMarkdown();
  assert.ok(md.includes('## Encrypted payloads'));
  for (const entry of encryptionSection.entries) {
    assert.ok(md.includes('```js\n' + entry.example + '\n```'), `recipe ${entry.id} not verbatim`);
  }
  for (const note of encryptionSection.notes ?? []) assert.ok(md.includes(note));
});

// ---------------------------------------------------------------------------
// Generic crypto recipes executed against real Web Crypto with a mock `pm`.
// ---------------------------------------------------------------------------

const subtle = globalThis.crypto.subtle;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runScript = (id: string, pm: unknown) => new AsyncFunction('pm', recipeCode(id))(pm);

interface MockSend {
  pm: any;
  headers: Record<string, string>;
  query: Array<{ key: string; value: string }>;
  body: { mode: string; raw: string };
  bodyType: string;
}

function mockPreRequest(opts: {
  vars: Record<string, string>;
  query?: Array<{ key: string; value: string }>;
  body?: string;
}): MockSend {
  const send: MockSend = {
    pm: undefined,
    headers: {},
    query: [...(opts.query ?? [])],
    body: opts.body === undefined ? { mode: 'none', raw: '' } : { mode: 'raw', raw: opts.body },
    bodyType: opts.body === undefined ? 'none' : 'json',
  };
  const query = {
    all: () => send.query.map((q) => ({ ...q })),
    get: (k: string) => send.query.find((q) => q.key === k)?.value,
    has: (k: string) => send.query.some((q) => q.key === k),
    count: () => send.query.length,
    add: ({ key, value }: { key: string; value: string }) => void send.query.push({ key, value: String(value) }),
    upsert: ({ key, value }: { key: string; value: string }) => {
      const hit = send.query.find((q) => q.key === key);
      if (hit) hit.value = String(value);
      else send.query.push({ key, value: String(value) });
    },
    remove: (k: string) => void (send.query = send.query.filter((q) => q.key !== k)),
  };
  send.pm = {
    context: {},
    environment: { get: (k: string) => opts.vars[k] },
    variables: {
      get: (k: string) => opts.vars[k],
      replaceIn: (str: string) => str.replace(/\{\{([^}]+)\}\}/g, (m, k) => opts.vars[k] ?? m),
    },
    request: {
      url: { query },
      get body() {
        return {
          ...send.body,
          update: (u: any) => {
            send.body = { mode: u.mode, raw: u.raw };
            send.bodyType = u.options?.raw?.language ?? 'text';
          },
        };
      },
      headers: { upsert: ({ key, value }: { key: string; value: string }) => (send.headers[key] = String(value)) },
    },
  };
  return send;
}

async function runDecrypt(context: any, responseBody: string) {
  let replaced: unknown;
  let called = false;
  await runScript('recipe.encrypt.before', {
    context,
    response: {
      text: () => responseBody,
      json: () => JSON.parse(responseBody),
      setBody: (b: unknown) => {
        called = true;
        replaced = b;
      },
    },
  });
  return { called, replaced };
}

const sharedKeyB64 = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64');

async function serverKey() {
  return subtle.importKey('raw', Buffer.from(sharedKeyB64, 'base64'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

test('encrypt body recipe: produces an iv/data envelope the server can decrypt', async () => {
  const send = mockPreRequest({ vars: { ENCRYPTION_KEY: sharedKeyB64, USER: 'ada' }, body: '{"user":"{{USER}}"}' });
  await runScript('recipe.encrypt.pre', send.pm);
  assert.equal(send.headers['content-type'], 'application/json');
  assert.equal(send.headers['X-Payload-Format'], 'envelope-v1');
  assert.equal(send.bodyType, 'json');
  const envelope = JSON.parse(send.body.raw);
  assert.deepEqual(Object.keys(envelope).sort(), ['data', 'iv']);
  assert.match(envelope.iv, /^[A-Za-z0-9+/]+=*$/, 'standard base64');
  assert.equal(Buffer.from(envelope.iv, 'base64').length, 12);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64') },
    await serverKey(),
    Buffer.from(envelope.data, 'base64')
  );
  assert.equal(new TextDecoder().decode(plain), '{"user":"ada"}');
  assert.equal(typeof send.pm.context.envelope.decrypt, 'function');
});

test('encrypt body recipe: leaves a request without body alone and rejects a bad key', async () => {
  const send = mockPreRequest({ vars: { ENCRYPTION_KEY: sharedKeyB64 } });
  await runScript('recipe.encrypt.pre', send.pm);
  assert.equal(send.body.mode, 'none');
  assert.deepEqual(send.headers, {});
  assert.ok(send.pm.context.envelope, 'helpers cached for Before Response');
  await assert.rejects(runScript('recipe.encrypt.pre', mockPreRequest({ vars: {} }).pm), /ENCRYPTION_KEY/);
  await assert.rejects(
    runScript('recipe.encrypt.pre', mockPreRequest({ vars: { ENCRYPTION_KEY: btoa('short') } }).pm),
    /32 bytes/
  );
});

test('decrypt response recipe: round-trips an envelope and passes everything else through', async () => {
  const send = mockPreRequest({ vars: { ENCRYPTION_KEY: sharedKeyB64 }, body: '{"q":1}' });
  await runScript('recipe.encrypt.pre', send.pm);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, await serverKey(), new TextEncoder().encode('{"id":7}'));
  const reply = JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') });

  assert.deepEqual(await runDecrypt(send.pm.context, reply), { called: true, replaced: { id: 7 } });
  for (const body of ['{"id":8}', '', 'plain text', '{"iv":1,"data":"x"}', '[1,2]']) {
    assert.deepEqual(await runDecrypt(send.pm.context, body), { called: false, replaced: undefined }, body);
  }
  await assert.rejects(runDecrypt({}, reply), /Encrypt body/);
});

test('sign query recipe: adds ts and a verifiable HMAC-SHA256 sig over sorted params', async () => {
  const send = mockPreRequest({
    vars: { SIGNING_SECRET: 's3cret', LIMIT: '20' },
    query: [
      { key: 'page', value: '1' },
      { key: 'limit', value: '{{LIMIT}}' },
      { key: 'sig', value: 'stale' },
      { key: 'a b', value: 'x&y' },
    ],
  });
  await runScript('recipe.sign.query', send.pm);
  const keys = send.query.map((q) => q.key);
  assert.deepEqual(keys, ['page', 'limit', 'a b', 'ts', 'sig']);
  const sig = send.query.at(-1)!.value;
  assert.match(sig, /^[0-9a-f]{64}$/);
  const ts = send.query.find((q) => q.key === 'ts')!.value;
  assert.match(ts, /^\d+$/);

  const canonical = `a%20b=x%26y&limit=20&page=1&ts=${ts}`;
  const key = await subtle.importKey('raw', new TextEncoder().encode('s3cret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const ok = await subtle.verify('HMAC', key, Buffer.from(sig, 'hex'), new TextEncoder().encode(canonical));
  assert.equal(ok, true, 'signature verifies with the shared secret');
  await assert.rejects(runScript('recipe.sign.query', mockPreRequest({ vars: {} }).pm), /SIGNING_SECRET/);
});

test('F1 inside the open panel closes it through the focus-restoring path', () => {
  assert.equal(scriptDictionaryShortcutAction({ inScope: false, inPanel: true }), 'close-and-refocus');
  assert.equal(scriptDictionaryShortcutAction({ inScope: true, inPanel: false }), 'toggle');
  assert.equal(scriptDictionaryShortcutAction({ inScope: false, inPanel: false }), null);
});
