import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runBeforeHook,
  runAfterHook,
  createExpectation,
  deepEqual,
  type HttpRequestContext,
  type HttpResponseContext,
  type GrpcRequestContext,
  type GrpcResponseContext,
} from './hookRunner.ts';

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
