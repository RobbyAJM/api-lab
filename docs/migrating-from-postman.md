# Migrating from Postman to API Lab

API Lab runs Postman-style `pm.*` scripts, so most pre-request and test scripts work after copy-paste. This page lists exactly what is supported and how to bring your requests over.

## Bring your requests over

Importing Postman collection files isn't supported yet. These are the quickest routes today:

| You have | Do this in API Lab |
|---|---|
| Individual requests | Copy the request as cURL from Postman's code snippet panel and paste it into a new tab. Method, URL, headers, body and auth are filled in. |
| An OpenAPI 3.x or Swagger 2.0 spec | Create a **Swagger sync folder** from the spec URL. Every endpoint is generated with sample payloads, and later spec changes appear as a diff. |
| A gRPC service with reflection | Create a **reflection folder** from the server address. Every method is generated. |
| Environments | Create an environment and use **bulk edit** to paste `KEY=value` lines. |

## Scripts: what's supported

Scripts are JavaScript and can use `async`/`await`. They run before the request (pre-request) and after the response (post-response) for both HTTP and gRPC.

### `pm.environment` and `pm.variables`

| Call | Supported |
|---|---|
| `get(key)`, `set(key, value)`, `has(key)`, `toObject()` | ✅ |
| `unset(key)`, `clear()`, `replaceIn(text)` | ❌ |

Values set by a script are saved to **your Local value** in the active environment, never to the Shared value. A login script can't overwrite a token your teammates rely on.

`pm.globals` and `pm.collectionVariables` are not available. Use environment variables instead.

### `pm.request`

| HTTP | gRPC |
|---|---|
| `url`, `method`, `body`, `body_type`, `query_params` | `server_address`, `service`, `method`, `payload` |
| `headers` as an object, or `headers.get(name)`, `headers.set(name, value)`, `headers.add(name, value)` | `metadata` as an object, or `metadata.get(name)`, `metadata.set(name, value)` |

Header lookups with `get()` ignore case.

### `pm.response`

| Property | Supported |
|---|---|
| `code`, `status`, `responseTime`, `headers` (plain object; gRPC metadata for gRPC) | ✅ |
| `json()`, `text()` | ✅ |
| `pm.response.to.have.status(code or text)` (also `.not`) | ✅ |
| `pm.response.to.be.ok`, `pm.response.to.have.header()`, `pm.response.to.have.jsonBody()` | ❌ Use `pm.expect(pm.response.code).to.equal(200)` |

### `pm.test` and `pm.expect`

`pm.test(name, fn)` works with synchronous and `async` functions. A test that makes no assertions is reported as a warning rather than a pass.

| Assertion | Supported |
|---|---|
| `.to.equal(x)`, `.to.be.equal(x)` (strict `===`) | ✅ |
| `.to.be.above(n)`, `.to.be.below(n)` | ✅ |
| `.to.be.a(type)`, `.to.be.an(type)` (`'array'` is recognised) | ✅ |
| `.to.include(x)` for strings, arrays and object subsets | ✅ |
| `.to.be.true`, `.to.be.false` (property form, as in Postman; `()` also works) | ✅ |
| `.to.eql(x)`, `.to.deep.equal(x)` (deep equality) | ✅ |
| `.to.have.property(name[, value])` | ✅ |
| `.to.be.oneOf([...])` | ✅ |
| `.not` negation of any of the above | ✅ |
| Other Chai assertions (`.to.exist`, `.to.be.empty`, `.lengthOf`, `.match`, ...) | ❌ Reported as a "zero assertions" warning, never a silent pass |

Example:

```js
const data = pm.response.json();

pm.test("Status code is 200", () => {
  pm.expect(pm.response.code).to.equal(200);
});

pm.test("Returns a token", () => {
  pm.expect(data.token).to.be.a("string");
});

pm.environment.set("AUTH_TOKEN", data.token);
```

### Other APIs

`console.log`, `console.warn` and `console.error` write to the script log. These are not available: `pm.sendRequest`, `pm.cookies`, `pm.iterationData`, `pm.info`, `pm.visualizer`, `postman.setNextRequest` and `require()`. Use the [workflow builder](../README.md#visual-api-workflows) to chain requests instead of `pm.sendRequest` / `setNextRequest`.

## What you gain by switching

- A 7.9 MB native Rust app instead of an Electron one ([performance](performance.md)).
- Your collections on your own server, with real-time collaboration and no vendor account ([self-hosting](self-hosting.md)).
- gRPC reflection folders that diff and sync, plus FIX 4.2/4.4 sessions ([gRPC](grpc-client.md), [FIX](fix-protocol-client.md)).

Full comparison: [API Lab vs Postman](comparisons/postman-alternative.md).
