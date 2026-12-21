// Glue tests plus the recipe examples run against real Web Crypto. The dictionary content,
// filtering, Markdown and its sync with the completion catalog are tested in Rust
// (packages/app-logic/src/editor/tests.rs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allScriptDictionaryEntries,
  filterScriptDictionary,
  formatScriptScope,
  getScriptDictionary,
  isScriptDictionaryShortcut,
  scriptDictionaryEntryLabel,
  scriptDictionaryEntryToMarkdown,
  scriptDictionarySectionToMarkdown,
  scriptDictionaryShortcutAction,
  scriptDictionaryToMarkdown,
  SCRIPT_PHASES,
  SCRIPT_PROTOCOLS,
} from './scriptDictionary.ts';

const dictionary = getScriptDictionary();
const entries = allScriptDictionaryEntries();

test('the dictionary loads once, with typed sections and entries', () => {
  assert.equal(getScriptDictionary(), dictionary);
  assert.equal(dictionary[0].id, 'basics');
  assert.ok(dictionary[0].notes!.length >= 5);
  assert.ok(entries.length > 40);
  const payload = entries.find((e) => e.id === 'pm.request.payload')!;
  assert.deepEqual(payload.protocols, ['grpc']);
  assert.ok(payload.paths.includes('pm.request.payload'));
  assert.ok(entries.some((e) => e.kind === 'recipe'));
  assert.ok(!entries.some((e) => 'kind' in e && e.kind !== 'recipe'));
});

test('filtering returns the loaded sections and entries', () => {
  const grpc = filterScriptDictionary({ protocol: 'grpc' });
  const basics = grpc.find((s) => s.id === 'basics');
  assert.equal(basics, dictionary[0], 'notes-only sections are kept whole');
  const ids = grpc.flatMap((s) => s.entries.map((e) => e.id));
  assert.ok(ids.includes('pm.request.payload') && !ids.includes('pm.request.body.update'));
  const hit = filterScriptDictionary({ query: 'UPSERT headers' }).flatMap((s) => s.entries);
  assert.ok(hit.length > 0 && hit.every((e) => entries.includes(e)));
  assert.deepEqual(filterScriptDictionary({ query: 'zzzz-no-such-thing' }), []);
  assert.equal(filterScriptDictionary({}).length, dictionary.length);
});

test('labels, scope and Markdown go through the bridge', () => {
  assert.equal(scriptDictionaryEntryLabel({ signature: 'pm.variables.get(key: string)' }), 'pm.variables.get');
  assert.equal(scriptDictionaryEntryLabel({ signature: 'Workflow: carry a cursor', kind: 'recipe' }), 'Workflow: carry a cursor');
  assert.equal(formatScriptScope({ phases: SCRIPT_PHASES, protocols: SCRIPT_PROTOCOLS }), '');
  assert.equal(formatScriptScope({ phases: ['pre', 'workflow'], protocols: ['http'] }), 'Pre Request, Workflow · HTTP');
  const entry = entries.find((e) => e.id === 'pm.test')!;
  const md = scriptDictionaryEntryToMarkdown({ ...entry, example: 'const s = ```x```;' }, 4);
  assert.ok(md.startsWith('#### `pm.test'));
  assert.match(md, /^````js$/m);
  const request = scriptDictionarySectionToMarkdown(dictionary.find((s) => s.id === 'request')!);
  assert.match(request, /^## Request$/m);
  assert.match(request, /^### `pm\.request\.payload/m);
  const all = scriptDictionaryToMarkdown();
  assert.ok(all.startsWith('# API Lab Script Dictionary'));
  assert.ok(all.includes(md.split('\n')[4]), 'entry description');
});

test('F1 without modifiers is the dictionary shortcut', () => {
  assert.equal(isScriptDictionaryShortcut({ key: 'F1' }), true);
  assert.equal(isScriptDictionaryShortcut({ key: 'F1', ctrlKey: true }), false);
  assert.equal(isScriptDictionaryShortcut({ key: 'F2' }), false);
});

const encryptionSection = dictionary.find((sec) => sec.id === 'recipe-encrypted-payloads')!;
const recipeCode = (id: string) => encryptionSection.entries.find((e) => e.id === id)!.example;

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
