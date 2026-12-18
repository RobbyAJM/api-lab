// The OpenAPI parser and its full test suite live in Rust (packages/app-logic/src/openapi).
// These tests cover only the TypeScript glue: caching, object identity, argument encoding.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  combineSwaggerUrl,
  extractUrlPathname,
  findMatchingSwaggerEndpoint,
  matchPathSegments,
  normalizeBaseUrlTemplate,
  normalizeSubstitutedHttpUrl,
  parseSwaggerSpec,
  resolveSwaggerSampleParams,
  resolveSwaggerSamplePayload,
  resolveSwaggerSampleResult,
  splitSwaggerUrl,
  type SwaggerDoc,
} from './swaggerParser.ts';

const doc: SwaggerDoc = {
  swagger: '2.0',
  host: 'api.example.com',
  schemes: ['https'],
  paths: {
    '/users/{id}': {
      get: {
        operationId: 'GetUser',
        tags: ['Users'],
        parameters: [
          { in: 'path', name: 'id', type: 'string' },
          { in: 'query', name: 'verbose', type: 'boolean', default: false, description: 'More' },
        ],
      },
      put: {
        operationId: 'UpdateUser',
        tags: ['Users'],
        parameters: [{ in: 'body', name: 'body', schema: { type: 'object', properties: { email: { type: 'string' } } } }],
      },
    },
  },
};

test('parseSwaggerSpec: results are cached per document and URLs', () => {
  const first = parseSwaggerSpec(doc, 'https://api.example.com/swagger.json');
  assert.equal(parseSwaggerSpec(doc, 'https://api.example.com/swagger.json'), first);
  assert.notEqual(parseSwaggerSpec(doc, 'https://api.example.com/swagger.json', '{{BASE}}'), first);
  assert.equal(first.totalEndpoints, 2);
  const [get] = first.services[0].endpoints;
  assert.equal(get.fullUrl, 'https://api.example.com/users/:id');
  assert.deepEqual(get.queryParams, [['verbose', 'false', 'More']]);
  assert.deepEqual(get.headers, {});
  assert.equal(parseSwaggerSpec({ ...doc, info: { title: 'Other' } }, '').title, 'Other');
});

test('findMatchingSwaggerEndpoint: returns the parsed endpoint object itself', () => {
  const parsed = parseSwaggerSpec(doc, 'https://api.example.com/swagger.json');
  const match = findMatchingSwaggerEndpoint(parsed, 'put', '{{BASE}}/users/42', 'Saved');
  assert.equal(match, parsed.services[0].endpoints[1]);
  assert.equal(findMatchingSwaggerEndpoint(parsed, 'DELETE', '/users/1', 'x'), null);
});

test('samples: documents, matched endpoints and current rows cross the bridge', () => {
  const source = 'https://api.example.com/swagger.json';
  const body = resolveSwaggerSampleResult('PUT', 'https://api.example.com/users/1', 'UpdateUser', doc, source);
  assert.deepEqual(body, { bodyType: 'json', body: '{\n  "email": "user@example.com"\n}' });
  assert.equal(
    resolveSwaggerSamplePayload('PUT', '/', 'x', null, undefined, { body: 'a=1', bodyType: 'form' } as any, 'json'),
    '{\n  "a": "1"\n}'
  );
  assert.equal(resolveSwaggerSampleResult('GET', '/', 'x', null), null);

  const params = resolveSwaggerSampleParams('GET', 'https://api.example.com/users/1', 'GetUser', doc, source, null, [
    ['verbose', 'true', undefined, false],
  ]);
  assert.deepEqual(params, {
    queryParams: [['verbose', 'false', 'More', false]],
    pathVariables: [['id', '1001', '', true]],
  });
});

test('url helpers forward to Rust', () => {
  assert.equal(normalizeBaseUrlTemplate('localhost:8080/'), 'http://localhost:8080');
  assert.equal(combineSwaggerUrl('{{BASE}}', '/v2/api-docs'), '{{BASE}}/v2/api-docs');
  assert.deepEqual(splitSwaggerUrl('https://x.dev/docs.json'), { baseUrl: 'https://x.dev', swaggerPath: 'docs.json' });
  assert.equal(normalizeSubstitutedHttpUrl('localhost:8080//api'), 'http://localhost:8080/api');
  assert.equal(extractUrlPathname('{{BASE}}/a/b/?q'), '/a/b');
  assert.equal(matchPathSegments('/users/{id}', '/users/7'), true);
});
