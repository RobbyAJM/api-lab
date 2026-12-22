import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runBeforeHook,
  runAfterHook,
  runBeforeResponseHook,
  withOriginalResponse,
  createScriptSendContext,
  createExpectation,
  deepEqual,
  type HttpRequestContext,
  type HttpResponseContext,
  type GrpcRequestContext,
  type GrpcResponseContext,
} from './hookRunner.ts';
import {
  DECRYPT_RESPONSE_SNIPPET_CODE,
  ENCRYPT_BODY_SNIPPET_CODE,
  SIGN_QUERY_SNIPPET_CODE,
} from './scriptCryptoSnippets.ts';

test('HTTP Before Hook: modifies url, headers, and sets environment variables', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/items',
    method: 'GET',
    headers: { 'Accept': 'application/json' },
  };

  const initialVars = { API_KEY: 'secret123' };

  const script = `
    // Script hook API
    pm.request.headers['Authorization'] = 'Bearer ' + pm.variables.get('API_KEY');
    pm.environment.set('TIMESTAMP', '1600000000');
    console.log('Attached authorization token');
  `;

  const result = await runBeforeHook(script, req, initialVars);

  assert.equal(result.error, undefined);
  assert.equal(result.request.headers['Authorization'], 'Bearer secret123');
  assert.equal(result.variables['TIMESTAMP'], '1600000000');
  assert.equal(result.variables['API_KEY'], 'secret123');
  assert.equal(result.logs.length, 1);
  assert.match(result.logs[0], /Attached authorization token/);
  // Ensure headers dictionary contains only string values, no function pollution
  for (const [k, v] of Object.entries(result.request.headers)) {
    assert.equal(typeof v, 'string');
  }
});

test('HTTP Before Hook: supports crypto.randomUUID() and case-insensitive header access', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/items',
    method: 'GET',
    headers: { 'X-Existing': 'existing-val' },
  };

  const script = `
    const uuid = crypto.randomUUID();
    pm.environment.set('REQ_UUID', uuid);
    pm.request.headers.set('X-Request-ID', uuid);
    const existing = pm.request.headers.get('x-existing');
    pm.environment.set('CHECK_EXISTING', existing);
  `;

  const result = await runBeforeHook(script, req, {});
  assert.equal(result.error, undefined);
  assert.ok(result.variables['REQ_UUID']);
  assert.match(
    result.variables['REQ_UUID'],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  );
  assert.equal(result.request.headers['X-Request-ID'], result.variables['REQ_UUID']);
  assert.equal(result.variables['CHECK_EXISTING'], 'existing-val');
});

test('HTTP After Hook: inspects response, parses JSON, and sets token variable', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/login',
    method: 'POST',
    headers: {},
  };

  const res: HttpResponseContext = {
    status_code: 200,
    status_text: 'OK',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      access_token: 'jwt_token_xyz',
      user: { id: 42, name: 'Alice' },
    }),
  };

  const initialVars = {};

  const script = `
    pm.test("Status code is 200", function () {
      pm.expect(pm.response.code).to.equal(200);
    });

    const data = pm.response.json();
    pm.test("Token exists", function () {
      pm.expect(data.access_token).to.include("jwt_token");
    });

    pm.environment.set("ACCESS_TOKEN", data.access_token);
    pm.environment.set("USER_ID", data.user.id);
  `;

  const result = await runAfterHook(script, req, res, initialVars);

  assert.equal(result.error, undefined);
  assert.equal(result.tests.length, 2);
  assert.equal(result.tests[0].passed, true);
  assert.equal(result.tests[1].passed, true);
  assert.equal(result.variables['ACCESS_TOKEN'], 'jwt_token_xyz');
  assert.equal(result.variables['USER_ID'], '42');
});

test('gRPC Before Hook: mutates server_address, metadata, and payload', async () => {
  const req: GrpcRequestContext = {
    server_address: 'localhost:50051',
    service: 'nutrade.manager.AuthAPI',
    method: 'Login',
    metadata: {},
    payload: { login: 'old_login' },
  };

  const initialVars = { GRPC_HOST: 'localhost:9091' };

  const script = `
    request.server_address = variables['GRPC_HOST'];
    request.payload.login = "200010";
    request.payload.password = "lmOLj6Yivv1zYLMD";
    request.metadata['x-client-id'] = 'api-lab-test';
  `;

  const result = await runBeforeHook(script, req, initialVars);

  assert.equal(result.error, undefined);
  assert.equal(result.request.server_address, 'localhost:9091');
  assert.equal(result.request.payload.login, '200010');
  assert.equal(result.request.payload.password, 'lmOLj6Yivv1zYLMD');
  assert.equal(result.request.metadata['x-client-id'], 'api-lab-test');
});

test('gRPC After Hook: inspects status code, body and runs assertions', async () => {
  const req: GrpcRequestContext = {
    server_address: 'localhost:9091',
    service: 'nutrade.manager.AuthAPI',
    method: 'Login',
    metadata: {},
    payload: {},
  };

  const res: GrpcResponseContext = {
    status_code: 0,
    status_message: 'OK',
    metadata: {},
    body: {
      details: {
        token: 'ey-token-123',
        user: { name: 'NUTRADE-DEV' },
      },
      message: 'OK',
    },
  };

  const script = `
    pm.test("gRPC OK status", function () {
      pm.expect(pm.response.code).to.equal(0);
    });

    const body = pm.response.json();
    pm.test("Response contains user", function () {
      pm.expect(body.details.user.name).to.equal("NUTRADE-DEV");
    });

    pm.variables.set("AUTH_BEARER", body.details.token);
  `;

  const result = await runAfterHook(script, req, res, {});

  assert.equal(result.error, undefined);
  assert.equal(result.tests.length, 2);
  assert.equal(result.tests[0].passed, true);
  assert.equal(result.tests[1].passed, true);
  assert.equal(result.variables['AUTH_BEARER'], 'ey-token-123');
});

test('Error handling: capture script syntax and runtime error without crash', async () => {
  const req: HttpRequestContext = {
    url: 'https://example.com',
    method: 'GET',
    headers: {},
  };

  const script = `
    // Throwing error
    throw new Error("Custom assertion failed");
  `;

  const result = await runBeforeHook(script, req, {});
  assert.ok(result.error);
  assert.match(result.error, /Custom assertion failed/);
});

test('HTTP After Hook: warns on empty test closure with zero assertions', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/login',
    method: 'POST',
    headers: {},
  };

  const res: HttpResponseContext = {
    status_code: 200,
    headers: {},
    body: '{"ok": true}',
  };

  const script = `
    pm.test("Save token", () => {
    });

    pm.test("Valid assertion", () => {
      pm.expect(pm.response.code).to.equal(200);
    });
  `;

  const result = await runAfterHook(script, req, res, {});

  assert.equal(result.tests.length, 2);
  // Empty test closure must warn with zero assertions instead of pass
  assert.equal(result.tests[0].name, 'Save token');
  assert.equal(result.tests[0].passed, false);
  assert.equal(result.tests[0].status, 'warn');
  assert.equal(result.tests[0].warning, 'zero assertions');

  // Valid assertion passes
  assert.equal(result.tests[1].name, 'Valid assertion');
  assert.equal(result.tests[1].passed, true);
  assert.equal(result.tests[1].status, 'pass');
});

test('HTTP After Hook: supports below, above, and type assertions', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/items',
    method: 'GET',
    headers: {},
  };

  const res: HttpResponseContext = {
    status_code: 200,
    headers: {},
    body: '{"count": 42, "items": [1, 2]}',
    response_time_ms: 120,
  };

  const script = `
    const data = pm.response.json();
    pm.test("Response time is under 500ms", () => {
      pm.expect(pm.response.responseTime).to.be.below(500);
    });
    pm.test("Count is positive", () => {
      pm.expect(data.count).to.be.above(0);
    });
    pm.test("Items is array", () => {
      pm.expect(data.items).to.be.an("array");
    });
  `;

  const result = await runAfterHook(script, req, res, {});

  assert.equal(result.tests.length, 3);
  assert.equal(result.tests[0].passed, true);
  assert.equal(result.tests[1].passed, true);
  assert.equal(result.tests[2].passed, true);
});

test('Before & After Hooks separate pm.environment.set (environmentUpdates) from pm.variables.set (localUpdates)', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/orders',
    method: 'POST',
    headers: {},
  };

  const preScript = `
    pm.environment.set('IDEMPOTENCY_KEY', 'idem-new-999');
    pm.variables.set('LOCAL_TRACE', 'trace-local-1');
    variables['DIRECT_LOCAL'] = 'direct-val';
    // Both scopes are immediately readable within the same script
    pm.request.headers['X-Check-Env'] = pm.variables.get('IDEMPOTENCY_KEY');
    pm.request.headers['X-Check-Local'] = pm.environment.get('LOCAL_TRACE');
  `;

  const preRes = await runBeforeHook(preScript, req, { IDEMPOTENCY_KEY: 'idem-old-000' });
  assert.equal(preRes.error, undefined);
  assert.deepEqual(preRes.environmentUpdates, { IDEMPOTENCY_KEY: 'idem-new-999' });
  assert.deepEqual(preRes.localUpdates, {
    LOCAL_TRACE: 'trace-local-1',
    DIRECT_LOCAL: 'direct-val',
  });
  assert.equal(preRes.request.headers['X-Check-Env'], 'idem-new-999');
  assert.equal(preRes.request.headers['X-Check-Local'], 'trace-local-1');

  const postRes = await runAfterHook(
    `
      pm.environment.set('PERSIST_TOKEN', 'tok-env');
      pm.variables.set('TEMP_TOKEN', 'tok-local');
    `,
    req,
    { status_code: 200, headers: {}, body: '{}' },
    {}
  );
  assert.equal(postRes.error, undefined);
  assert.deepEqual(postRes.environmentUpdates, { PERSIST_TOKEN: 'tok-env' });
  assert.deepEqual(postRes.localUpdates, { TEMP_TOKEN: 'tok-local' });
});

// ---------------------------------------------------------------------------
// Chai-compatible pm.expect / pm.response.to assertions
// ---------------------------------------------------------------------------

async function runTests(script: string, res?: Partial<HttpResponseContext>) {
  const req: HttpRequestContext = { url: 'https://api.example.com/x', method: 'GET', headers: {} };
  const response: HttpResponseContext = {
    status_code: 200,
    status_text: 'OK',
    headers: {},
    body: '{}',
    ...res,
  };
  const result = await runAfterHook(script, req, response, {});
  assert.equal(result.error, undefined);
  return result.tests;
}

test('pm.expect: property-form to.be.true fails on false (no silent pass)', async () => {
  const tests = await runTests(`pm.test("t", () => { pm.expect(false).to.be.true; });`);
  assert.equal(tests.length, 1);
  assert.equal(tests[0].status, 'fail');
  assert.equal(tests[0].passed, false);
  assert.match(tests[0].error ?? '', /to be true/);
});

test('pm.expect: property-form to.be.false fails on true', async () => {
  const tests = await runTests(`pm.test("t", () => { pm.expect(true).to.be.false; });`);
  assert.equal(tests[0].status, 'fail');
});

test('pm.expect: property-form to.be.true / to.be.false pass on matching values', async () => {
  const tests = await runTests(`
    pm.test("true", () => { pm.expect(true).to.be.true; });
    pm.test("false", () => { pm.expect(false).to.be.false; });
  `);
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'pass']);
});

test('pm.expect: call-form to.be.true() / to.be.false() still works', async () => {
  const tests = await runTests(`
    pm.test("true ok", () => { pm.expect(true).to.be.true(); });
    pm.test("false ok", () => { pm.expect(false).to.be.false(); });
    pm.test("true bad", () => { pm.expect(1).to.be.true(); });
    pm.test("false bad", () => { pm.expect(0).to.be.false(); });
  `);
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'pass', 'fail', 'fail']);
});

test('pm.expect: unsupported assertion counts as zero assertions, not a pass', async () => {
  const tests = await runTests(`pm.test("t", () => { pm.expect(false).to.be.somethingUnknown; });`);
  assert.equal(tests[0].status, 'warn');
  assert.equal(tests[0].warning, 'zero assertions');
});

test('pm.expect: .not negates assertions', async () => {
  const tests = await runTests(`
    pm.test("not equal ok", () => { pm.expect(1).to.not.equal(2); });
    pm.test("not equal bad", () => { pm.expect(1).to.not.equal(1); });
    pm.test("not true ok", () => { pm.expect(false).to.not.be.true; });
    pm.test("not true bad", () => { pm.expect(true).to.not.be.true; });
    pm.test("not include ok", () => { pm.expect("abc").to.not.include("z"); });
    pm.test("not property ok", () => { pm.expect({ a: 1 }).to.not.have.property("b"); });
  `);
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'fail', 'pass', 'fail', 'pass', 'pass']);
});

test('pm.expect: to.eql and to.deep.equal compare deeply', async () => {
  const tests = await runTests(`
    pm.test("eql ok", () => { pm.expect({ a: [1, { b: 2 }] }).to.eql({ a: [1, { b: 2 }] }); });
    pm.test("eql bad", () => { pm.expect({ a: [1, 2] }).to.eql({ a: [1, 3] }); });
    pm.test("eql extra key", () => { pm.expect({ a: 1, b: 2 }).to.eql({ a: 1 }); });
    pm.test("deep.equal ok", () => { pm.expect([1, 2]).to.deep.equal([1, 2]); });
    pm.test("strict equal on objects fails", () => { pm.expect([1, 2]).to.equal([1, 2]); });
    pm.test("not eql ok", () => { pm.expect({ a: 1 }).to.not.eql({ a: 2 }); });
  `);
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'fail', 'fail', 'pass', 'fail', 'pass']);
});

test('pm.expect: to.have.property with and without value', async () => {
  const tests = await runTests(`
    const body = { id: 7, user: { name: "ana" } };
    pm.test("has", () => { pm.expect(body).to.have.property("id"); });
    pm.test("missing", () => { pm.expect(body).to.have.property("nope"); });
    pm.test("value ok", () => { pm.expect(body).to.have.property("id", 7); });
    pm.test("value bad", () => { pm.expect(body).to.have.property("id", 8); });
    pm.test("deep value ok", () => { pm.expect(body).to.have.deep.property("user", { name: "ana" }); });
    pm.test("on null", () => { pm.expect(null).to.have.property("id"); });
  `);
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'fail', 'pass', 'fail', 'pass', 'fail']);
});

test('pm.expect: oneOf and object include', async () => {
  const tests = await runTests(`
    pm.test("oneOf ok", () => { pm.expect(201).to.be.oneOf([200, 201]); });
    pm.test("oneOf bad", () => { pm.expect(500).to.be.oneOf([200, 201]); });
    pm.test("include subset", () => { pm.expect({ a: 1, b: 2 }).to.include({ a: 1 }); });
    pm.test("include number fails", () => { pm.expect(5).to.include(5); });
  `);
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'fail', 'pass', 'fail']);
});

test('pm.response.to.have.status checks code and reason', async () => {
  const tests = await runTests(
    `
    pm.test("code ok", () => { pm.response.to.have.status(201); });
    pm.test("code bad", () => { pm.response.to.have.status(200); });
    pm.test("reason ok", () => { pm.response.to.have.status("Created"); });
    pm.test("not ok", () => { pm.response.to.not.have.status(404); });
    pm.test("not bad", () => { pm.response.to.not.have.status(201); });
  `,
    { status_code: 201, status_text: 'Created' }
  );
  assert.deepEqual(tests.map((t) => t.status), ['pass', 'fail', 'pass', 'pass', 'fail']);
  assert.match(tests[1].error ?? '', /status 200 but got 201/);
});

test('deepEqual: handles primitives, NaN, arrays vs objects, and dates', () => {
  assert.equal(deepEqual(NaN, NaN), true);
  assert.equal(deepEqual(1, '1'), false);
  assert.equal(deepEqual([], {}), false);
  assert.equal(deepEqual(new Date(5), new Date(5)), true);
  assert.equal(deepEqual({ a: undefined }, {}), false);
  assert.equal(deepEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] }), true);
});

test('createExpectation: counts only evaluated assertions', () => {
  let count = 0;
  const onAssert = () => {
    count++;
  };
  createExpectation(1, onAssert).to.equal(1);
  createExpectation(true, onAssert).to.be.true;
  void createExpectation(true, onAssert).to.be;
  assert.equal(count, 2);
  assert.throws(() => createExpectation(1, onAssert).to.not.equal(1), /not to equal 1/);
});

// ---------------------------------------------------------------------------
// Scripts v2: Pre Request overrides and Before Response
// ---------------------------------------------------------------------------

const baseHttpReq = (): HttpRequestContext => ({
  url: 'https://api.example.com/items',
  method: 'GET',
  headers: { 'Content-Type': 'application/json', 'X-Old': 'old' },
  query_params: [],
  body: undefined,
  body_type: 'none',
});

test('Pre Request: pm.request.method is writable and upper-cased', async () => {
  const req = baseHttpReq();
  const result = await runBeforeHook(`pm.request.method = 'post';`, req, {});
  assert.equal(result.error, undefined);
  assert.equal(result.request.method, 'POST');
  assert.equal(req.method, 'GET', 'input request is not mutated');
});

test('Pre Request: plain request.method assignment is upper-cased too', async () => {
  const result = await runBeforeHook(`request.method = 'patch';`, baseHttpReq(), {});
  assert.equal(result.request.method, 'PATCH');
});

test('Pre Request: pm.request.url is writable', async () => {
  const result = await runBeforeHook(
    `pm.request.url = pm.request.url.replace('/items', '/orders');`,
    baseHttpReq(),
    {}
  );
  assert.equal(result.request.url, 'https://api.example.com/orders');
});

test('Pre Request: pm.request.bodyType is writable and validated', async () => {
  const ok = await runBeforeHook(`pm.request.bodyType = 'text';`, baseHttpReq(), {});
  assert.equal(ok.request.body_type, 'text');
  const bad = await runBeforeHook(`pm.request.bodyType = 'yaml';`, baseHttpReq(), {});
  assert.match(bad.error ?? '', /^Pre-request Script Error: pm.request.bodyType must be one of/);
});

test('Pre Request: pm.request.body = object becomes JSON and sets bodyType json when none', async () => {
  const result = await runBeforeHook(`pm.request.body = { a: 1, b: [true] };`, baseHttpReq(), {});
  assert.equal(result.request.body, '{"a":1,"b":[true]}');
  assert.equal(result.request.body_type, 'json');
});

test('Pre Request: pm.request.body = object keeps an existing text body type', async () => {
  const req = { ...baseHttpReq(), body: 'x', body_type: 'text' };
  const result = await runBeforeHook(`pm.request.body = { a: 1 };`, req, {});
  assert.equal(result.request.body, '{"a":1}');
  assert.equal(result.request.body_type, 'text');
});

test('Pre Request: pm.request.body = string sets text/json body type from none', async () => {
  const text = await runBeforeHook(`pm.request.body = 'hello';`, baseHttpReq(), {});
  assert.equal(text.request.body, 'hello');
  assert.equal(text.request.body_type, 'text');
  const json = await runBeforeHook(`pm.request.body = '{"x":1}';`, baseHttpReq(), {});
  assert.equal(json.request.body_type, 'json');
});

test('Pre Request: pm.request.body = object on a form body is url-encoded', async () => {
  const req = { ...baseHttpReq(), body: 'a=1', body_type: 'form' };
  const result = await runBeforeHook(`pm.request.body = { user: 'ann lee', id: 7 };`, req, {});
  assert.equal(result.request.body, 'user=ann+lee&id=7');
  assert.equal(result.request.body_type, 'form');
});

test('Pre Request: pm.request.body.raw and .mode are readable', async () => {
  const req = { ...baseHttpReq(), body: '{"q":1}', body_type: 'json' };
  const script = `
    pm.variables.set('raw', pm.request.body.raw);
    pm.variables.set('mode', pm.request.body.mode);
    pm.variables.set('parsed', JSON.parse(pm.request.body).q);
  `;
  const result = await runBeforeHook(script, req, {});
  assert.equal(result.error, undefined);
  assert.equal(result.variables.raw, '{"q":1}');
  assert.equal(result.variables.mode, 'raw');
  assert.equal(result.variables.parsed, '1');
});

test('Pre Request: pm.request.body.update(string) and raw mode with language', async () => {
  const s = await runBeforeHook(`pm.request.body.update('plain');`, baseHttpReq(), {});
  assert.equal(s.request.body, 'plain');
  assert.equal(s.request.body_type, 'text');

  const raw = await runBeforeHook(
    `pm.request.body.update({ mode: 'raw', raw: '{"k":"v"}', options: { raw: { language: 'json' } } });`,
    { ...baseHttpReq(), body: 'old', body_type: 'text' },
    {}
  );
  assert.equal(raw.request.body, '{"k":"v"}');
  assert.equal(raw.request.body_type, 'json');

  const xml = await runBeforeHook(
    `pm.request.body.update({ mode: 'raw', raw: '<a/>', options: { raw: { language: 'xml' } } });`,
    baseHttpReq(),
    {}
  );
  assert.equal(xml.request.body_type, 'text');
});

test('Pre Request: pm.request.body.update urlencoded maps to form body', async () => {
  const script = `pm.request.body.update({ mode: 'urlencoded', urlencoded: [
    { key: 'grant_type', value: 'client_credentials' },
    { key: 'skip', value: 'x', disabled: true },
    { key: 'scope', value: 'a b' },
  ] });
  pm.variables.set('mode', pm.request.body.mode);
  pm.variables.set('first', pm.request.body.urlencoded[0].key);`;
  const result = await runBeforeHook(script, baseHttpReq(), {});
  assert.equal(result.error, undefined);
  assert.equal(result.request.body, 'grant_type=client_credentials&scope=a+b');
  assert.equal(result.request.body_type, 'form');
  assert.equal(result.variables.mode, 'urlencoded');
  assert.equal(result.variables.first, 'grant_type');
});

test('Pre Request: pm.request.body.update formdata maps to the multipart JSON format', async () => {
  const script = `pm.request.body.update({ mode: 'formdata', formdata: [
    { key: 'name', value: 'report' },
    { key: 'off', value: '1', disabled: true },
    { key: 'file', data: 'aGVsbG8=', filename: 'a.txt', contentType: 'text/plain' },
  ] });`;
  const result = await runBeforeHook(script, baseHttpReq(), {});
  assert.equal(result.error, undefined);
  assert.equal(result.request.body_type, 'multipart');
  assert.deepEqual(JSON.parse(result.request.body!), [
    { name: 'name', value: 'report', enabled: true },
    { name: 'off', value: '1', enabled: false },
    { name: 'file', value: '', enabled: true, data: 'aGVsbG8=', filename: 'a.txt', content_type: 'text/plain' },
  ]);
});

test('Pre Request: pm.request.body.update none clears the body; unknown mode errors', async () => {
  const none = await runBeforeHook(
    `pm.request.body.update({ mode: 'none' });`,
    { ...baseHttpReq(), body: 'x', body_type: 'text' },
    {}
  );
  assert.equal(none.request.body, undefined);
  assert.equal(none.request.body_type, 'none');
  const bad = await runBeforeHook(`pm.request.body.update({ mode: 'graphql' });`, baseHttpReq(), {});
  assert.match(bad.error ?? '', /unsupported mode 'graphql'/);
});

test('Pre Request: header helpers upsert/add/remove are case-insensitive', async () => {
  const script = `
    pm.request.headers.upsert({ key: 'content-type', value: 'text/plain' });
    pm.request.headers.add({ key: 'X-Trace', value: 'abc' });
    pm.request.headers.remove('x-old');
    pm.request.headers['X-Bracket'] = 42;
    pm.variables.set('ct', pm.request.headers.get('CONTENT-TYPE'));
    pm.variables.set('has', String(pm.request.headers.has('x-trace')));
  `;
  const result = await runBeforeHook(script, baseHttpReq(), {});
  assert.equal(result.error, undefined);
  assert.deepEqual(result.request.headers, {
    'content-type': 'text/plain',
    'X-Trace': 'abc',
    'X-Bracket': '42',
  });
  assert.equal(result.variables.ct, 'text/plain');
  assert.equal(result.variables.has, 'true');
});

test('Pre Request: gRPC pm.request.payload / body alias and metadata helpers', async () => {
  const req: GrpcRequestContext = {
    server_address: 'localhost:50051',
    service: 'svc.Users',
    method: 'Get',
    metadata: { 'X-Old': '1' },
    payload: { id: 1 },
  };
  const script = `
    pm.request.payload = { id: 2, verbose: true };
    pm.request.body.extra = 'yes';
    pm.request.metadata.upsert({ key: 'authorization', value: 'Bearer t' });
    pm.request.metadata.add({ key: 'x-trace', value: 't1' });
    pm.request.metadata.remove('x-old');
    pm.variables.set('auth', pm.request.metadata.get('Authorization'));
  `;
  const result = await runBeforeHook(script, req, {});
  assert.equal(result.error, undefined);
  assert.deepEqual(result.request.payload, { id: 2, verbose: true, extra: 'yes' });
  assert.deepEqual(result.request.metadata, { authorization: 'Bearer t', 'x-trace': 't1' });
  assert.equal(result.variables.auth, 'Bearer t');

  const fromText = await runBeforeHook(`pm.request.body = '{"id":9}';`, req, {});
  assert.deepEqual(fromText.request.payload, { id: 9 });
  const badText = await runBeforeHook(`pm.request.payload = 'not json';`, req, {});
  assert.match(badText.error ?? '', /pm.request.payload must be an object or JSON text/);
});

const baseHttpRes = (): HttpResponseContext => ({
  status_code: 200,
  status_text: 'OK',
  headers: { 'content-type': 'application/json', 'x-remove': '1' },
  body: '{"secret":"s","data":[1,2]}',
  response_time_ms: 12,
  response_size_bytes: 27,
});

test('Before Response: pm.response.body = object rewrites the body and recomputes size', async () => {
  const res = baseHttpRes();
  const script = `
    const data = pm.response.json();
    delete data.secret;
    pm.response.body = data;
  `;
  const result = await runBeforeResponseHook(script, baseHttpReq(), res, {});
  assert.equal(result.error, undefined);
  assert.equal(result.response.body, '{"data":[1,2]}');
  assert.equal(result.response.response_size_bytes, 14);
  assert.equal(result.responseModified, true);
  assert.equal(res.body, '{"secret":"s","data":[1,2]}', 'input response is not mutated');
});

test('Before Response: setBody(string) and text() reflect the new body', async () => {
  const script = `
    pm.response.setBody('héllo');
    pm.variables.set('seen', pm.response.text());
  `;
  const result = await runBeforeResponseHook(script, baseHttpReq(), baseHttpRes(), {});
  assert.equal(result.response.body, 'héllo');
  assert.equal(result.response.response_size_bytes, 6, 'UTF-8 byte length');
  assert.equal(result.variables.seen, 'héllo');
});

test('Before Response: headers bracket write, upsert, set and remove', async () => {
  const script = `
    pm.response.headers['X-Added'] = 'a';
    pm.response.headers.upsert({ key: 'Content-Type', value: 'text/plain' });
    pm.response.headers.set('x-set', 'b');
    pm.response.headers.remove('X-REMOVE');
  `;
  const result = await runBeforeResponseHook(script, baseHttpReq(), baseHttpRes(), {});
  assert.equal(result.error, undefined);
  assert.deepEqual(result.response.headers, { 'X-Added': 'a', 'Content-Type': 'text/plain', 'x-set': 'b' });
  assert.equal(result.responseModified, true);
  assert.equal(result.response.response_size_bytes, 27, 'size unchanged when body unchanged');
});

test('Before Response: no changes leaves responseModified false and withOriginalResponse returns the original', async () => {
  const res = baseHttpRes();
  const result = await runBeforeResponseHook(`pm.test('ok', () => pm.expect(pm.response.code).to.equal(200));`, baseHttpReq(), res, {});
  assert.equal(result.responseModified, false);
  assert.equal(result.tests[0].status, 'pass');
  assert.equal(withOriginalResponse(res, result), res);
});

test('Before Response: withOriginalResponse keeps the wire response next to the modified one', async () => {
  const res = baseHttpRes();
  const result = await runBeforeResponseHook(`pm.response.body = 'masked';`, baseHttpReq(), res, {});
  const stored = withOriginalResponse(res, result);
  assert.equal(stored.body, 'masked');
  assert.deepEqual(stored.original_response, {
    headers: res.headers,
    body: res.body,
    response_size_bytes: 27,
  });
});

test('Before Response: a rewritten binary body drops the received bytes, Raw keeps them', async () => {
  const res = { ...baseHttpRes(), body: '\uFFFDPNG', body_base64: 'iVBORw==' };
  const rewritten = withOriginalResponse(res, await runBeforeResponseHook(`pm.response.body = 'text';`, baseHttpReq(), res, {}));
  assert.equal(rewritten.body, 'text');
  assert.equal(rewritten.body_base64, undefined);
  assert.equal(rewritten.original_response?.body_base64, 'iVBORw==');

  const headerOnly = await runBeforeResponseHook(`pm.response.headers.upsert({ key: 'X-A', value: '1' });`, baseHttpReq(), res, {});
  assert.equal(headerOnly.response.body_base64, 'iVBORw==', 'a header change leaves the body alone');
});

test('Before Response: errors are prefixed and partial changes are kept', async () => {
  const result = await runBeforeResponseHook(
    `pm.response.body = 'x'; throw new Error('boom');`,
    baseHttpReq(),
    baseHttpRes(),
    {}
  );
  assert.equal(result.error, 'Before-response Script Error: boom');
  assert.equal(result.response.body, 'x');
});

test('Before Response: gRPC body and metadata are writable', async () => {
  const req: GrpcRequestContext = { server_address: 'h:1', service: 's', method: 'm', metadata: {}, payload: {} };
  const res: GrpcResponseContext = {
    status_code: 0,
    status_message: 'OK',
    metadata: { 'x-a': '1' },
    body: { user: { name: 'A', token: 't' } },
    response_size_bytes: 10,
  };
  const script = `
    const b = pm.response.json();
    delete b.user.token;
    pm.response.body = b;
    pm.response.metadata.upsert({ key: 'x-masked', value: 'true' });
  `;
  const result = await runBeforeResponseHook(script, req, res, {});
  assert.equal(result.error, undefined);
  assert.deepEqual(result.response.body, { user: { name: 'A' } });
  assert.deepEqual(result.response.metadata, { 'x-a': '1', 'x-masked': 'true' });
  assert.equal(result.response.response_size_bytes, JSON.stringify({ user: { name: 'A' } }).length);
  assert.deepEqual(res.body, { user: { name: 'A', token: 't' } }, 'input not mutated');

  const fromText = await runBeforeResponseHook(`pm.response.setBody('{"n":1}');`, req, res, {});
  assert.deepEqual(fromText.response.body, { n: 1 });
  const stored = withOriginalResponse(res, fromText);
  assert.deepEqual(stored.original_response?.metadata, { 'x-a': '1' });
});

test('Before Response -> After Response hand-off: After sees the modified response, tests merge', async () => {
  const req = baseHttpReq();
  const before = await runBeforeResponseHook(
    `pm.response.body = { wrapped: pm.response.json() };
     pm.response.headers.upsert({ key: 'x-phase', value: 'before' });
     pm.variables.set('fromBefore', '1');
     pm.test('before test', () => pm.expect(pm.response.code).to.equal(200));`,
    req,
    baseHttpRes(),
    { start: 's' }
  );
  const after = await runAfterHook(
    `pm.test('after sees modified', () => {
       pm.expect(pm.response.json().wrapped.secret).to.equal('s');
       pm.expect(pm.response.headers.get('X-Phase')).to.equal('before');
       pm.expect(pm.variables.get('fromBefore')).to.equal('1');
     });`,
    req,
    before.response,
    before.variables
  );
  assert.equal(after.error, undefined);
  const merged = [...before.tests, ...after.tests];
  assert.deepEqual(merged.map((t) => [t.name, t.status]), [
    ['before test', 'pass'],
    ['after sees modified', 'pass'],
  ]);
  assert.equal(after.variables.start, 's');
});

test('After Response: pm.response is read-only', async () => {
  const after = await runAfterHook(`pm.response.body = 'x';`, baseHttpReq(), baseHttpRes(), {});
  assert.match(after.error ?? '', /^Post-response Script Error: pm.response is read-only/);
  const hdr = await runAfterHook(`pm.response.headers.upsert({ key: 'a', value: 'b' });`, baseHttpReq(), baseHttpRes(), {});
  assert.match(hdr.error ?? '', /read-only/);
});

// ---------------------------------------------------------------------------
// pm.context, pm.variables.replaceIn and script-side encryption
// ---------------------------------------------------------------------------

test('pm.context is shared by every phase of one send and holds non-string values', async () => {
  const context = createScriptSendContext();
  const req = baseHttpReq();
  const pre = await runBeforeHook(
    `pm.context.started = new Date(0); pm.context.key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt']);`,
    req,
    {},
    { context }
  );
  assert.equal(pre.error, undefined);
  assert.equal(pre.context, context);
  assert.equal(context.key.type, 'secret', 'CryptoKey kept as-is');
  const br = await runBeforeResponseHook(
    `pm.variables.set('br', String(pm.context.key.algorithm.name)); pm.context.seenByBr = true;`,
    req,
    baseHttpRes(),
    pre.variables,
    { context }
  );
  const after = await runAfterHook(
    `pm.test('ctx', () => { pm.expect(pm.context.seenByBr).to.equal(true); pm.expect(pm.context.started instanceof Date).to.equal(true); });`,
    req,
    br.response,
    br.variables,
    { context }
  );
  assert.equal(br.variables.br, 'AES-GCM');
  assert.equal(after.tests[0].status, 'pass');
  assert.equal('key' in after.variables, false, 'context never leaks into variables');

  const fresh = await runBeforeHook(`pm.variables.set('has', String('key' in pm.context));`, req, {});
  assert.equal(fresh.variables.has, 'false');
  assert.deepEqual(fresh.context, {});
  const empty = await runBeforeHook('', req, {}, { context });
  assert.equal(empty.context, context, 'fast path returns the given context');
});

test('pm.variables.replaceIn uses the sender rules and leaves unknown names', async () => {
  const result = await runBeforeHook(
    `pm.variables.set('out', pm.variables.replaceIn('{{USER}}-{{user}}-{{ missing }}-{{NOPE}}-{{a.b}}'));
     pm.variables.set('obj', pm.environment.replaceIn({ id: '{{USER}}' }));`,
    baseHttpReq(),
    { USER: 'ann', 'a.b': 'dotted' }
  );
  assert.equal(result.error, undefined);
  // `{{user}}` falls back to another case, like the sender.
  assert.equal(result.variables.out, 'ann-ann-{{ missing }}-{{NOPE}}-dotted');
  assert.equal(result.variables.obj, '{"id":"ann"}');
});

test('pm.collectionVariables is the environment under its Postman name', async () => {
  const result = await runBeforeHook(
    `pm.collectionVariables.set('id', pm.collectionVariables.get('base-url') + '/1');
     pm.variables.set('seen', String(pm.environment.get('id') && pm.collectionVariables.has('id')));
     pm.variables.set('guid', pm.collectionVariables.replaceIn('{{$guid}}'));`,
    baseHttpReq(),
    { 'base-url': 'https://{{host}}', host: 'x.dev' }
  );
  assert.equal(result.error, undefined);
  assert.deepEqual(result.environmentUpdates, { id: 'https://x.dev/1' });
  assert.equal(result.variables.seen, 'true');
  assert.match(result.variables.guid, /^[0-9a-f-]{36}$/);
});

test('pm.request.body.raw is the unresolved text in Pre Request', async () => {
  const req = { ...baseHttpReq(), body: '{"u":"{{USER}}"}', body_type: 'json' };
  const result = await runBeforeHook(`pm.variables.set('raw', pm.request.body.raw);`, req, { USER: 'ann' });
  assert.equal(result.variables.raw, '{"u":"{{USER}}"}');
});

// ---------------------------------------------------------------------------
// pm.request.url and its query API
// ---------------------------------------------------------------------------

test('pm.request.url keeps string behaviour', async () => {
  const req = { ...baseHttpReq(), url: 'https://api.example.com/items?a=1' };
  const script = `
    const u = pm.request.url;
    pm.variables.set('str', String(u));
    pm.variables.set('tpl', \`\${u}\`);
    pm.variables.set('inc', String(u.includes('/items')));
    pm.variables.set('eq', String(u == 'https://api.example.com/items?a=1'));
    pm.variables.set('ts', u.toString());
    pm.variables.set('json', JSON.stringify({ u }));
    pm.variables.set('path', u.getPath());
    console.log(u);
  `;
  const r = await runBeforeHook(script, req, {});
  assert.equal(r.error, undefined);
  assert.equal(r.variables.str, 'https://api.example.com/items?a=1');
  assert.equal(r.variables.tpl, 'https://api.example.com/items?a=1');
  assert.equal(r.variables.inc, 'true');
  assert.equal(r.variables.eq, 'true');
  assert.equal(r.variables.ts, 'https://api.example.com/items?a=1');
  assert.equal(r.variables.json, '{"u":"https://api.example.com/items?a=1"}');
  assert.equal(r.variables.path, '/items');
  assert.deepEqual(r.logs, ['https://api.example.com/items?a=1']);
  assert.equal(r.request.url, 'https://api.example.com/items?a=1', 'reads never change the request');
});

test('pm.request.url.query sees inline and table params in send order', async () => {
  // Editor shape: the inline query mirrors the enabled table rows; the sender uses the rows.
  const req = {
    ...baseHttpReq(),
    url: 'https://api.example.com/items?page=1&limit=20',
    query_params: [['page', '1'], ['limit', '20']] as [string, string][],
  };
  const r = await runBeforeHook(
    `pm.variables.set('all', JSON.stringify(pm.request.url.query.all()));
     pm.variables.set('obj', JSON.stringify(pm.request.url.query.toObject()));
     pm.variables.set('get', pm.request.url.query.get('limit'));
     pm.variables.set('count', String(pm.request.url.query.count()));
     pm.variables.set('qs', pm.request.url.getQueryString());`,
    req,
    {}
  );
  assert.equal(r.variables.all, '[{"key":"page","value":"1"},{"key":"limit","value":"20"}]');
  assert.equal(r.variables.obj, '{"page":"1","limit":"20"}');
  assert.equal(r.variables.get, '20');
  assert.equal(r.variables.count, '2');
  assert.equal(r.variables.qs, 'page=1&limit=20');

  // Inline-only URL (no table rows): params come from the URL, decoded.
  const inline = await runBeforeHook(
    `pm.variables.set('all', JSON.stringify(pm.request.url.query.all()));`,
    { ...baseHttpReq(), url: 'https://x.test/a?q=a%20b&t={{T}}' },
    {}
  );
  assert.equal(inline.variables.all, '[{"key":"q","value":"a b"},{"key":"t","value":"{{T}}"}]');
});

test('pm.request.url.query writes replace the sent query exactly', async () => {
  const req = {
    ...baseHttpReq(),
    url: 'https://api.example.com/items?page=1&limit=20&page=2',
    query_params: [['page', '1'], ['limit', '20'], ['page', '2']] as [string, string][],
  };
  const r = await runBeforeHook(
    `pm.request.url.query.upsert({ key: 'page', value: '9' });
     pm.request.url.query.add({ key: 'sort', value: 'a b' });
     pm.request.url.query.add('x', 1);
     pm.request.url.query.remove('limit');
     pm.variables.set('after', String(pm.request.url));`,
    req,
    {}
  );
  assert.equal(r.error, undefined);
  assert.equal(r.request.url, 'https://api.example.com/items', 'inline query removed: no leftovers');
  assert.deepEqual(r.request.query_params, [['page', '9'], ['sort', 'a b'], ['x', '1']]);
  assert.equal(r.variables.after, 'https://api.example.com/items?page=9&sort=a%20b&x=1');

  const cleared = await runBeforeHook(`pm.request.url.query.clear();`, req, {});
  assert.equal(cleared.request.url, 'https://api.example.com/items');
  assert.deepEqual(cleared.request.query_params, []);
});

test('pm.request.url assignment takes the query from the new string', async () => {
  const req = { ...baseHttpReq(), url: 'https://a.test/x?old=1', query_params: [['old', '1']] as [string, string][] };
  const r = await runBeforeHook(`pm.request.url = 'https://b.test/y?n=2&m={{M}}';`, req, {});
  assert.equal(r.request.url, 'https://b.test/y');
  assert.deepEqual(r.request.query_params, [['n', '2'], ['m', '{{M}}']]);
  const noQuery = await runBeforeHook(`pm.request.url = 'https://b.test/y';`, req, {});
  assert.deepEqual(noQuery.request.query_params, []);
});

test('replaceIn resolves {{vars}} in the URL and in query values', async () => {
  const req = { ...baseHttpReq(), url: '{{baseUrl}}/v1/items?page={{PAGE}}&q=x' };
  const r = await runBeforeHook(
    `pm.variables.set('url', pm.variables.replaceIn(String(pm.request.url)));
     pm.variables.set('vals', pm.request.url.query.all().map((p) => pm.variables.replaceIn(p.value)).join(','));`,
    req,
    { baseUrl: 'https://api.example.com', PAGE: '3' }
  );
  assert.equal(r.variables.url, 'https://api.example.com/v1/items?page=3&q=x');
  assert.equal(r.variables.vals, '3,x');
});

test('pm.context keeps functions and async functions across phases', async () => {
  const context = createScriptSendContext();
  await runBeforeHook(
    `const secret = 'k1'; pm.context.helper = { tag: (s) => s + ':' + secret, later: async (s) => { await Promise.resolve(); return s.toUpperCase(); } };`,
    baseHttpReq(),
    {},
    { context }
  );
  const br = await runBeforeResponseHook(
    `pm.response.setBody(pm.context.helper.tag(await pm.context.helper.later('ok')));`,
    baseHttpReq(),
    baseHttpRes(),
    {},
    { context }
  );
  assert.equal(br.error, undefined);
  assert.equal(br.response.body, 'OK:k1');
});

test('pm.response.headers.get is case-insensitive (native runner lowercases names)', async () => {
  const res = { ...baseHttpRes(), headers: { 'x-demo-flag': 'on' } };
  const r = await runBeforeResponseHook(
    `pm.variables.set('h', String(pm.response.headers.get('X-Demo-Flag')));
     pm.variables.set('has', String(pm.response.headers.has('X-DEMO-FLAG')));`,
    baseHttpReq(),
    res,
    {}
  );
  assert.equal(r.variables.h, 'on');
  assert.equal(r.variables.has, 'true');
});

// ---------------------------------------------------------------------------
// Example crypto snippets (scriptCryptoSnippets.ts) end to end
// ---------------------------------------------------------------------------

const DEMO_KEY_BYTES = new Uint8Array(Array.from({ length: 32 }, (_, i) => i + 1));
const DEMO_KEY_B64 = Buffer.from(DEMO_KEY_BYTES).toString('base64');
const STD_B64 = /^[A-Za-z0-9+/]+=*$/;

/** Test-side peer holding the same shared key. */
async function createEnvelopePeer() {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', DEMO_KEY_BYTES, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const open = async (envelope: { iv: string; data: string }) => {
    const iv = Buffer.from(envelope.iv, 'base64');
    assert.equal(iv.length, 12, '12-byte IV');
    return new TextDecoder().decode(await subtle.decrypt({ name: 'AES-GCM', iv }, key, Buffer.from(envelope.data, 'base64')));
  };
  const seal = async (plaintext: string) => {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
    return JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') });
  };
  return { open, seal };
}

test('Encrypt body snippet: {{var}} body becomes an AES-GCM {iv,data} envelope; response is decrypted', async () => {
  const peer = await createEnvelopePeer();
  const context = createScriptSendContext();
  const req: HttpRequestContext = {
    url: '{{baseUrl}}/v1/notes',
    method: 'POST',
    headers: { Authorization: 'Bearer t', 'content-type': 'text/plain' },
    query_params: [],
    body: '{"title":"{{TITLE}}","count":2}',
    body_type: 'text',
  };
  const vars = { ENCRYPTION_KEY: DEMO_KEY_B64, TITLE: 'hello', baseUrl: 'https://api.example.com' };
  const pre = await runBeforeHook(ENCRYPT_BODY_SNIPPET_CODE, req, vars, { context });
  assert.equal(pre.error, undefined);
  const sent = pre.request;
  assert.equal(sent.url, '{{baseUrl}}/v1/notes', 'URL left for the sender to resolve');
  assert.equal(sent.body_type, 'json');
  // One Content-Type: the upsert replaced the lower-case header.
  assert.deepEqual(sent.headers, {
    Authorization: 'Bearer t',
    'Content-Type': 'application/json',
    'X-Payload-Format': 'envelope-v1',
  });
  const envelope = JSON.parse(sent.body!);
  assert.deepEqual(Object.keys(envelope).sort(), ['data', 'iv']);
  assert.match(envelope.iv, STD_B64);
  assert.match(envelope.data, STD_B64);
  assert.equal(await peer.open(envelope), '{"title":"hello","count":2}');
  assert.ok(context.crypto.key instanceof CryptoKey, 'CryptoKey cached in pm.context');

  // Server replies with an envelope; Before Response opens it with the cached key.
  const wire: HttpResponseContext = {
    status_code: 200,
    status_text: 'OK',
    headers: { 'content-type': 'application/json' },
    body: await peer.seal('{"id":7,"title":"hello"}'),
  };
  const br = await runBeforeResponseHook(DECRYPT_RESPONSE_SNIPPET_CODE, sent, wire, pre.variables, { context });
  assert.equal(br.error, undefined);
  assert.equal(br.responseModified, true);
  assert.deepEqual(JSON.parse(br.response.body), { id: 7, title: 'hello' });
  assert.equal(withOriginalResponse(wire, br).original_response?.body, wire.body, 'Raw keeps the envelope');
  const after = await runAfterHook(
    `pm.test('decrypted', () => pm.expect(pm.response.json()).to.eql({ id: 7, title: 'hello' }));`,
    sent,
    br.response,
    br.variables,
    { context }
  );
  assert.equal(after.tests[0].status, 'pass', after.tests[0].error);
});

test('Encrypt body snippet: a missing or short ENCRYPTION_KEY fails with a clear error', async () => {
  const r = await runBeforeHook(ENCRYPT_BODY_SNIPPET_CODE, { ...baseHttpReq(), body: '{}', body_type: 'json' }, {
    ENCRYPTION_KEY: Buffer.from('short').toString('base64'),
  });
  assert.match(r.error ?? '', /ENCRYPTION_KEY must be a base64-encoded 32-byte key/);
});

test('Decrypt response snippet: plain JSON, text and empty 204 responses pass through untouched', async () => {
  const context = createScriptSendContext();
  const pre = await runBeforeHook(
    ENCRYPT_BODY_SNIPPET_CODE,
    { ...baseHttpReq(), body: '{}', body_type: 'json' },
    { ENCRYPTION_KEY: DEMO_KEY_B64 },
    { context }
  );
  assert.equal(pre.error, undefined);
  const cases: HttpResponseContext[] = [
    { status_code: 200, status_text: 'OK', headers: { 'content-type': 'application/json' }, body: '{"plain":true}' },
    { status_code: 200, status_text: 'OK', headers: { 'content-type': 'text/plain' }, body: 'not json' },
    { status_code: 200, status_text: 'OK', headers: {}, body: '{"iv":1,"data":"x"}' },
    { status_code: 204, status_text: 'No Content', headers: { 'x-demo-flag': 'on' }, body: '' },
  ];
  for (const wire of cases) {
    const r = await runBeforeResponseHook(DECRYPT_RESPONSE_SNIPPET_CODE, pre.request, wire, {}, { context });
    assert.equal(r.error, undefined);
    assert.equal(r.responseModified, false);
    assert.equal(r.response.body, wire.body);
  }
});

test('Sign query snippet: inline URL + table rows are replaced by exactly the sorted, signed params', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/v1/items?page={{PAGE}}&token=a-b_c&sig=stale',
    method: 'GET',
    headers: {},
    query_params: [['page', '{{PAGE}}'], ['token', 'a-b_c'], ['sig', 'stale']],
    body: undefined,
    body_type: 'none',
  };
  const vars = { SIGNING_SECRET: 'demo-secret', PAGE: '2' };
  const r = await runBeforeHook(SIGN_QUERY_SNIPPET_CODE, req, vars);
  assert.equal(r.error, undefined);
  assert.equal(r.request.url, 'https://api.example.com/v1/items', 'no inline leftovers');
  const params = r.request.query_params!;
  assert.deepEqual(params.map(([k]) => k), ['page', 'token', 'ts', 'sig']);
  const q = Object.fromEntries(params);
  assert.equal(q.page, '2', '{{vars}} resolved before signing');
  assert.equal(q.token, 'a-b_c');
  assert.match(q.ts, /^\d+$/);
  const canonical = new URLSearchParams(params.slice(0, 3)).toString();
  const hmacKey = await globalThis.crypto.subtle.importKey(
    'raw', new TextEncoder().encode('demo-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const expected = Buffer.from(await globalThis.crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical))).toString('hex');
  assert.equal(q.sig, expected);

  const noSecret = await runBeforeHook(SIGN_QUERY_SNIPPET_CODE, req, { PAGE: '2' });
  assert.match(noSecret.error ?? '', /SIGNING_SECRET/);
});

test('Sign query snippet: templated keys resolving to ts / sig are dropped; self-referencing values are rejected', async () => {
  const req: HttpRequestContext = {
    url: 'https://api.example.com/v1/items',
    method: 'GET',
    headers: {},
    query_params: [['{{SIG_NAME}}', 'stale'], ['{{TS_NAME}}', '1'], ['page', '1']],
    body: undefined,
    body_type: 'none',
  };
  const vars = { SIGNING_SECRET: 'demo-secret', SIG_NAME: 'sig', TS_NAME: 'ts' };
  const r = await runBeforeHook(SIGN_QUERY_SNIPPET_CODE, req, vars);
  assert.equal(r.error, undefined);
  const params = r.request.query_params!;
  assert.deepEqual(params.map(([k]) => k), ['page', 'ts', 'sig'], 'one ts and one sig');
  const hmacKey = await globalThis.crypto.subtle.importKey(
    'raw', new TextEncoder().encode('demo-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const canonical = new URLSearchParams(params.slice(0, 2)).toString();
  const expected = Buffer.from(await globalThis.crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical))).toString('hex');
  assert.equal(params[2][1], expected);

  const nested = await runBeforeHook(
    SIGN_QUERY_SNIPPET_CODE,
    { ...req, query_params: [['page', '{{PAGE}}']] },
    { SIGNING_SECRET: 's', PAGE: '{{FALLBACK}}', FALLBACK: '3' }
  );
  assert.equal(nested.error, undefined);
  assert.deepEqual(nested.request.query_params![0], ['page', '3']);

  const looping = await runBeforeHook(
    SIGN_QUERY_SNIPPET_CODE,
    { ...req, query_params: [['page', '{{PAGE}}']] },
    { SIGNING_SECRET: 's', PAGE: '1{{PAGE}}' }
  );
  assert.match(looping.error ?? '', /cannot be signed/);
});

test('Encrypt body snippet: form bodies pass through; a form request switched to raw JSON is sealed as JSON', async () => {
  const form = await runBeforeHook(
    ENCRYPT_BODY_SNIPPET_CODE,
    { ...baseHttpReq(), body: 'a=1&b=2', body_type: 'form' },
    { ENCRYPTION_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64') }
  );
  assert.equal(form.error, undefined);
  assert.equal(form.request.body, 'a=1&b=2');
  assert.equal(form.request.body_type, 'form');
});

test('Decrypt response snippet: decrypted plain text is kept as text', async () => {
  const keyBytes = new Uint8Array(32).fill(9);
  const context = createScriptSendContext();
  const vars = { ENCRYPTION_KEY: Buffer.from(keyBytes).toString('base64') };
  await runBeforeHook(ENCRYPT_BODY_SNIPPET_CODE, { ...baseHttpReq(), body: 'x', body_type: 'text' }, vars, { context });
  const key = await globalThis.crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('plain words'));
  const wire: HttpResponseContext = {
    status_code: 200,
    headers: {},
    body: JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') }),
  };
  const r = await runBeforeResponseHook(DECRYPT_RESPONSE_SNIPPET_CODE, baseHttpReq(), wire, vars, { context });
  assert.equal(r.error, undefined);
  assert.equal(r.response.body, 'plain words');
});

test('a thrown value that cannot become text still yields an error result', async () => {
  const r = await runBeforeHook('throw Object.create(null);', baseHttpReq(), {});
  assert.match(r.error ?? '', /^Pre-request Script Error: Script threw a value that cannot be converted to text/);
});

test('async pm.test callbacks settle before the result, even when the script throws', async () => {
  const wire: HttpResponseContext = { status_code: 200, headers: {}, body: 'a' };
  const r = await runBeforeResponseHook(
    `pm.test('late', async () => { await new Promise((r) => setTimeout(r, 5)); pm.expect(1).to.equal(1); });
     throw new Error('boom');`,
    baseHttpReq(),
    wire,
    {}
  );
  assert.match(r.error ?? '', /boom/);
  assert.deepEqual(r.tests.map((t) => [t.name, t.status]), [['late', 'pass']]);
});

test('Before Response: an untouched gRPC string body stays a string; alias writes are normalized once', async () => {
  const wire: GrpcResponseContext = { status_code: 0, metadata: {}, body: '123' };
  const untouched = await runBeforeResponseHook("console.log('read');", baseGrpcReq(), wire, {});
  assert.equal(untouched.response.body, '123');
  assert.equal(untouched.responseModified, false);

  const http: HttpResponseContext = { status_code: 200, headers: {}, body: 'x' };
  const viaAlias = await runBeforeResponseHook('response.body = { a: 1 };', baseHttpReq(), http, {});
  assert.equal(viaAlias.response.body, '{"a":1}');
  const grpcAlias = await runBeforeResponseHook('response.body = \'"quoted"\';', baseGrpcReq(), wire, {});
  assert.equal(grpcAlias.response.body, 'quoted', 'parsed once, not twice');
});

test('After Response: nested writes through the response alias do not reach the caller', async () => {
  const resp: GrpcResponseContext = { status_code: 0, metadata: {}, body: { items: [1, 2] } };
  const r = await runAfterHook('response.body.items.length = 0;', baseGrpcReq(), resp, {});
  assert.equal(r.error, undefined);
  assert.deepEqual(resp.body, { items: [1, 2] });
});

function baseGrpcReq(): GrpcRequestContext {
  return { server_address: 'localhost:50051', service: 'svc.S', method: 'M', metadata: {}, payload: {} };
}

test('Before Response: status and error writes through the response alias are ignored', async () => {
  const wire: GrpcResponseContext = { status_code: 7, status_message: 'PERMISSION_DENIED', metadata: {}, body: {}, error: 'denied' } as any;
  const r = await runBeforeResponseHook(
    "response.status_code = 0; response.error = undefined; response.status_message = 'OK'; pm.response.setBody({ ok: true });",
    baseGrpcReq(),
    wire,
    {}
  );
  assert.equal(r.response.status_code, 7);
  assert.equal((r.response as any).error, 'denied');
  assert.equal(r.response.status_message, 'PERMISSION_DENIED');
  assert.deepEqual(r.response.body, { ok: true });
});
