import test from 'node:test';
import assert from 'node:assert/strict';
import { exportFile, loadExportSource, type ExportFetcher } from './exportFiles.ts';
import { readImport } from './importFiles.ts';

const server = (routes: Record<string, unknown>) => {
  const asked: string[] = [];
  const get: ExportFetcher = async <T>(path: string) => {
    asked.push(path);
    assert.ok(path in routes, `unexpected request: ${path}`);
    return structuredClone(routes[path]) as T;
  };
  return { asked, get };
};

const collection = {
  '/collections/c': { id: 'c', name: 'Shop', settings: { headers: [{ key: 'X-Trace', value: 'on', enabled: true }] } },
  '/collections/c/folders': [
    { id: 'f', name: 'Spec', settings: { swagger_base_url: '{{base}}' }, sort_order: 0, parent_folder_id: null },
  ],
  '/collections/c/endpoints': [
    {
      id: 'one',
      folder_id: 'f',
      name: 'List',
      protocol: 'http',
      sort_order: 0,
      config: { method: 'GET', url: 'http://old.test/items', swagger_path: '/items', query_params: [['q', 'a', '', true]] },
    },
    { id: 'two', folder_id: null, name: 'Ping', protocol: 'http', sort_order: 1, config: { url: 'https://x.test/ping' } },
  ],
};

const options = { includeSecrets: false, appVersion: '1.2.3' };

test('a Postman file gets the URL that is really sent, and default headers', async () => {
  const { get, asked } = server(collection);
  const source = await loadExportSource({ kind: 'collection', id: 'c', name: 'Shop' }, false, get);
  assert.equal(asked.length, 3);

  const file = exportFile(source, { ...options, format: 'postman' });
  assert.equal(file.file_name, 'Shop.postman_collection.json');
  assert.equal(file.requests, 2);
  const [folder, ping] = JSON.parse(file.text).item;
  assert.equal(folder.item[0].request.url.raw, '{{base}}/items?q=a');
  assert.deepEqual(ping.request.header, [{ key: 'X-Trace', value: 'on' }]);

  // An API Lab file keeps the stored URL: the folder comes with it.
  const own = exportFile(source, { ...options, format: 'api-lab' });
  assert.equal(JSON.parse(own.text).exported_with, '1.2.3');
  assert.match(own.text, /http:\/\/old\.test\/items/);
});

test('saved responses are loaded only when asked for', async () => {
  const { get, asked } = server({
    ...collection,
    '/endpoints/one/saved-response': null,
    '/endpoints/two/saved-response': {
      id: 'r',
      status_code: 200,
      response_headers: {},
      response_body: 'pong',
      response_time_ms: 3,
    },
  });
  const source = await loadExportSource({ kind: 'collection', id: 'c', name: 'Shop' }, true, get);
  assert.equal(asked.length, 5);
  const file = exportFile(source, { ...options, format: 'api-lab' });
  assert.equal(file.text.match(/"example"/g)?.length, 1);
  assert.match(file.text, /pong/);
});

test('a folder can be exported alone', async () => {
  const { get } = server(collection);
  const source = await loadExportSource({ kind: 'collection', id: 'c', name: 'Shop', folderId: 'f' }, false, get);
  const file = exportFile(source, { ...options, format: 'api-lab' });
  assert.equal(file.file_name, 'Shop - Spec.api-lab.json');
  assert.equal(file.requests, 1);
});

test('Local values do not leave the loader, and an exported environment can be imported', async () => {
  const { get } = server({
    '/environments/e/variables': [
      { key: 'host', value: 'x.test', is_sensitive: false, local_value: 'local-marker' },
      { key: 'pin', value: 'shared-marker', is_sensitive: true, local_value: null },
    ],
  });
  const source = await loadExportSource({ kind: 'environment', id: 'e', name: 'staging' }, false, get);
  assert.doesNotMatch(source.json, /local-marker/);

  const blank = exportFile(source, { ...options, format: 'api-lab' });
  assert.doesNotMatch(blank.text, /marker/);
  const { files, outline } = readImport([{ name: blank.file_name, text: blank.text }]);
  assert.equal(files[0].format, 'API Lab');
  assert.equal(outline.environments[0].variables, 2);

  const full = exportFile(source, { ...options, format: 'postman', includeSecrets: true });
  assert.match(full.text, /shared-marker/);
});
