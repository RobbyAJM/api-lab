import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectionLeaves,
  droppedFiles,
  environmentId,
  folderId,
  importableFiles,
  importErrorMessage,
  importReport,
  importedWarnings,
  keptSources,
  MAX_IMPORT_FILE_BYTES,
  prepareImport,
  readImport,
  readPickedFiles,
  selectedCounts,
  selectEverything,
  toggleSelection,
  type ImportResponse,
  type PickedFile,
} from './importFiles.ts';

const collection = JSON.stringify({
  info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [
    { name: 'Orders', item: [{ name: 'List', request: { url: 'https://shop.example.test', auth: { type: 'hawk' } } }] },
    { name: 'Old', item: [{ name: 'Gone', request: { url: 'https://shop.example.test', auth: { type: 'ntlm' } } }] },
    { name: 'Ping', request: 'https://shop.example.test/ping' },
  ],
});
const environment = JSON.stringify({
  name: 'staging',
  values: [{ key: 'token', value: 'not-a-real-token', type: 'secret' }],
});

const read = () =>
  readImport([
    { name: 'shop.json', text: collection },
    { name: 'staging.json', text: environment },
    { name: 'notes.txt', text: 'hello' },
  ]);

type Body = {
  collections: { endpoints: { name: string }[]; folders: { name: string }[] }[];
  environments: { variables: { value: string; local_value: string | null }[] }[];
};

test('files are read, and unreadable ones say why', () => {
  const { files, outline } = read();
  assert.deepEqual(
    files.map((f) => [f.format, f.requests, f.variables]),
    [['Postman v2.1', 3, 0], ['Postman environment', 0, 1], [null, 0, 0]]
  );
  assert.ok(files[2].error);
  assert.equal(outline.collections[0].loose_requests, 1);
});

test('YAML that is nested too deep is an error and leaves the module usable', () => {
  const type = 'type: collection.insomnia.rest/5.0\n';
  const block = Array.from({ length: 1000 }, (_, i) => `${' '.repeat(i)}a:`).join('\n');
  for (const text of [block, `a: ${'['.repeat(5000)}`, `a: ${'{a: '.repeat(5000)}`, `a:\n  ${'- '.repeat(5000)}`]) {
    const { files } = readImport([{ name: 'deep.yaml', text: type + text }]);
    assert.match(files[0].error ?? '', /nested deeper than/);
  }
  // Folders as deep as the server takes them.
  let folders = '';
  let pad = '';
  for (let i = 0; i < 20; i++) {
    folders += `${pad}collection:\n`.replace('collection', i ? 'children' : 'collection') + `${pad}  - name: F${i}\n`;
    pad += '    ';
  }
  folders += `${pad}children:\n${pad}  - {name: R, method: GET, url: 'https://x.test', body: {params: [{name: a, value: b}]}}\n`;
  const { files, outline } = readImport([{ name: 'folders.yaml', text: type + folders }]);
  assert.equal(files[0].error, null);
  assert.equal(outline.collections[0].folders[0].requests, 1);
});

test('files over the limit are refused without being read', async () => {
  const file = (path: string, size: number, text: () => Promise<string>) => ({ path, file: { size, text } });
  const { sources, refused } = await readPickedFiles([
    file('big.json', MAX_IMPORT_FILE_BYTES + 1, () => assert.fail('was read')),
    file('gone.json', 1, () => Promise.reject(new Error('gone'))),
    file('ok.json', 2, () => Promise.resolve('{}')),
  ]);
  assert.deepEqual(sources, [{ name: 'ok.json', text: '{}' }]);
  assert.deepEqual(refused.map((f) => f.name), ['big.json', 'gone.json']);
});

const inFolder = (files: Record<string, string>): PickedFile[] =>
  Object.entries(files).map(([path, text]) => ({ path, file: { size: text.length, text: async () => text } }));

test('a Bruno folder is read as one collection, and picked again it replaces itself', async () => {
  const request = "info: {name: R}\nhttp: {url: 'https://x.test'}\n";
  const wanted = importableFiles(
    inFolder({
      'shop/README.md': 'hello',
      'shop/opencollection.yml': 'opencollection: 1.0.0\ninfo: {name: Shop}\n',
      'shop/a/r.yml': request,
      'shop/node_modules/x.yml': request,
    })
  );
  const { sources } = await readPickedFiles(wanted);
  assert.deepEqual(sources.map((s) => s.name), ['shop/opencollection.yml', 'shop/a/r.yml']);
  const { files } = readImport([{ name: 'notes.txt', text: 'hello' }, ...sources]);
  assert.deepEqual(
    files.map((f) => [f.name, f.format, f.requests, f.sources]),
    [['notes.txt', null, 0, [0]], ['shop', 'Bruno', 1, [1, 2]]]
  );

  const kept = keptSources([{ name: 'notes.txt', text: '' }, { name: 'other/a.yml', text: '' }, ...sources], wanted);
  assert.deepEqual(kept.map((s) => s.name), ['notes.txt', 'other/a.yml']);
  assert.throws(() => importableFiles(inFolder({ 'x/readme.md': '' })), /no Bruno collection/);
});

test('a dropped folder is walked, in batches, without node_modules', async () => {
  type Entry = { name: string; fullPath: string; isDirectory: boolean };
  const file = (fullPath: string): Entry => ({
    name: fullPath.split('/').pop()!,
    fullPath,
    isDirectory: false,
    file: (resolve: (f: File) => void) => resolve(new File(['x'], 'x')),
  } as Entry);
  const directory = (fullPath: string, children: Entry[]): Entry => ({
    name: fullPath.split('/').pop()!,
    fullPath,
    isDirectory: true,
    createReader: () => {
      const left = [...children];
      return { readEntries: (resolve: (e: Entry[]) => void) => resolve(left.splice(0, 1)) };
    },
  } as Entry);
  const drop = (entries: Entry[]) =>
    ({ items: entries.map((e) => ({ webkitGetAsEntry: () => e })), files: [new File(['x'], 'a.json')] }) as unknown as DataTransfer;

  const { files, folder } = await droppedFiles(
    drop([
      file('/a.json'),
      directory('/shop', [file('/shop/r.yml'), directory('/shop/b', [file('/shop/b/s.yml')]), directory('/shop/node_modules', [file('/shop/node_modules/t.yml')])]),
    ])
  );
  assert.deepEqual(files.map((f) => f.path), ['a.json']);
  assert.deepEqual(folder.map((f) => f.path).sort(), ['shop/b/s.yml', 'shop/r.yml']);
  assert.deepEqual((await droppedFiles(drop([file('/a.json')]))).files.map((f) => f.path), ['a.json']);
});

test('only what is ticked is sent, and warnings link to the created requests', () => {
  const imported = read();
  const [shop] = imported.outline.collections;
  let selected = selectEverything(imported.outline);
  assert.deepEqual(selectedCounts(imported.outline, selected), { requests: 3, environments: 1, isEmpty: false });

  selected = toggleSelection(selected, [folderId(0, shop.folders[1].key)]);
  assert.equal(selectedCounts(imported.outline, selected).requests, 2);
  const options = { shareSecrets: false, protectSecrets: true };
  const prepared = prepareImport(imported, selected, options);
  const body = prepared.body as Body;
  assert.deepEqual(body.collections[0].endpoints.map((e) => e.name), ['List', 'Ping']);
  assert.deepEqual(body.environments[0].variables[0], {
    key: 'token',
    value: '',
    is_sensitive: true,
    local_value: 'not-a-real-token',
  });

  const response: ImportResponse = {
    collections: [{ id: 'c', name: 'Shop', endpoint_ids: ['id-list', 'id-ping'] }],
    environments: [{ id: 'e', name: 'staging' }],
    counts: { collections: 1, folders: 1, endpoints: 2, examples: 0, environments: 1, variables: 1 },
  };
  const warnings = importedWarnings(imported.warnings, prepared.places, response);
  const lost = warnings.filter((w) => w.severity === 'lost');
  assert.deepEqual(lost.map((w) => [w.path.at(-1), w.endpointId]), [['List', 'id-list']]);
  assert.match(importReport('Import', lost), /## Lost \(1\)\n\n- Shop \/ Orders \/ List: /);
});

test('a collection is ticked and unticked with its folders', () => {
  const { outline } = read();
  const ids = collectionLeaves(outline.collections[0], 0).map((leaf) => leaf.id);
  assert.equal(ids.length, 3);
  const everything = selectEverything(outline);
  const none = toggleSelection(everything, ids);
  assert.deepEqual([...none], [environmentId(0)]);
  // Partly ticked becomes fully ticked.
  assert.deepEqual(toggleSelection(new Set([...none, ids[0]]), ids), new Set([...none, ...ids]));
  assert.equal(selectedCounts(outline, toggleSelection(none, [environmentId(0)])).isEmpty, true);
  const prepared = prepareImport(read(), none, { shareSecrets: false, protectSecrets: true });
  assert.deepEqual((prepared.body as Body).collections, []);
});

test('an old server is named as the reason', () => {
  assert.match(importErrorMessage({ status: 404 }), /Update your API Lab server/);
  assert.match(importErrorMessage({ status: 413 }), /32 MB/);
  assert.equal(importErrorMessage(new Error('request "R": the name is empty')), 'request "R": the name is empty');
  assert.match(importErrorMessage(null), /Nothing was created/);
});
