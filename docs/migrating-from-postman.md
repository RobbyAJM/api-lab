# Migrating from Postman to API Lab

API Lab runs Postman-style `pm.*` scripts, so most pre-request and test scripts work after copy-paste. This page lists exactly what is supported and how to bring your requests over.

## Bring your requests over

In Postman, export the collection as **Collection v2.1** and each environment as JSON. In API Lab, open **Import** next to *New Collection*, and add all the files together. Before anything is created you see what will be imported and what needs your attention, and you can leave out folders. The list stays open afterwards, with a link to each request.

| Postman | In API Lab |
|---|---|
| Folders, requests, order, examples | The same. The first example becomes the saved response |
| Params, path variables, headers | The same, with disabled rows and descriptions |
| Raw, form, multipart, binary and GraphQL bodies | GraphQL becomes a JSON body. Files have to be chosen again: Postman does not export them |
| No auth, Bearer, Basic, API key | The same. OAuth 2.0 becomes a Bearer token without refresh |
| AWS Signature, Digest, Hawk, NTLM, OAuth 1.0, EdgeGrid, JWT, ASAP | Not supported: the request is imported without auth, and the list says so |
| Scripts | Unchanged. Calls that API Lab does not have are listed with their line number |
| Collection variables and globals | Added to the imported environments that do not define them. Without an environment file, a new one is created |

**Secrets.** Values of secret variables are saved as *your* Local values, so your teammates see the names but not the values. Choose *Shared* to give them to the whole workspace. Tokens and passwords written directly in a request are moved to sensitive variables, unless you turn that off. Secrets inside scripts and bodies are not detected.

An import creates everything or nothing, and never overwrites: a name that is taken gets ` (2)`. One import can have 5,000 requests, 1,000 folders and files of 25 MB. The server has to be 0.1.291 or later.

### Back to Postman

Right-click a collection or folder and choose **Export…**, or use **Export** on the environments page. The dialog lists what the file will not contain before you save it.

- **Postman v2.1** has the HTTP requests, folders, scripts, auth and, if you want, saved responses. gRPC and FIX requests are left out. Postman has no default headers, so those of the collection and folders are copied to each request. Attached files have to be chosen again.
- **API Lab JSON** keeps everything, and **Import** reads it again. Use it for backups, git, or another workspace.
- **Secrets** (tokens, passwords, and Shared values of sensitive variables) are left blank unless you turn on *Include secrets*. Your Local values are never exported. Scripts and bodies are exported as they are, and the dialog names the ones that seem to contain a secret.
- The export has what is saved, not unsaved changes in open tabs.

Other ways to bring requests over:

| You have | Do this in API Lab |
|---|---|
| Individual requests | Copy the request as cURL from Postman's code snippet panel and paste it into a new tab. Method, URL, headers, body and auth are filled in. |
| An OpenAPI 3.x or Swagger 2.0 spec | Create a **Swagger sync folder** from the spec URL. Every endpoint is generated with sample payloads, and later spec changes appear as a diff. |
| A gRPC service with reflection | Create a **reflection folder** from the server address. Every method is generated. |
| Variables in a text file | Create an environment and use **bulk edit** to paste `KEY=value` lines. |

## Variables

`{{NAME}}` works in URLs, params, headers, bodies, auth, gRPC and FIX, as in Postman:

- Names can contain letters, digits, `_`, `.` and `-`, with optional spaces inside the braces: `{{base-url}}`, `{{ user.id }}`. The exact name is used first, then the same name in another case.
- A value can contain other variables (`baseUrl` = `https://{{host}}/v1`), up to 8 levels deep.
- **A request with an undefined variable is not sent.** It fails with `undefined variable: NAME`, also when the text was not meant as a variable, for example `{{first-name}}` in a message template. A variable that refers to itself fails too.
- Built-ins generate a new value for each use on every send, and the **Request** tab shows the value that was sent:

| Built-in | Value |
|---|---|
| `{{$guid}}`, `{{$randomUUID}}` | random UUID (v4) |
| `{{$timestamp}}` | current time in seconds since 1970 |
| `{{$isoTimestamp}}` | current time as ISO 8601, in UTC |
| `{{$randomInt}}` | random whole number from 0 to 1000 |

Postman's other `{{$random…}}` names are not available and fail as undefined.

## Scripts: what's supported

Scripts are JavaScript and can use `async`/`await`. Each request has three script phases, for both HTTP and gRPC (unary):

| Phase | Runs | Can change |
|---|---|---|
| **Pre-request** | before the request is sent | the request: method, URL, body, body type, headers (gRPC: payload, metadata) |
| **Before Response** | after the response arrives, before it is shown and before Post-response | the response body and headers (gRPC: body and metadata) |
| **Post-response** | after Before Response | variables; tests. `pm.response` is read-only here |

Script changes apply to the current send only and never change the saved request. Tests from Before Response and Post-response are reported together. Workflow request nodes run all three phases, so extraction and assertions see the response as Before Response left it.

### Collection and folder scripts

Collections and folders have a **Scripts** tab in their settings with the same three phases. Scripts chain: for each phase the collection's script, every ancestor folder's script and the request's own script all run, in order of **priority** (a whole number, default `0`, negatives allowed; higher runs first). Equal priorities run collection → outer folder → inner folder → request. Each script sees the request or response and the variables left by the one before it, and all of them share one `pm.context` per send.

- The request's own priority is set in its Scripts tab, next to the phase tabs; the **Execution order** list beside the editor shows the resolved chain.
- Logs and test names are prefixed with their source, e.g. `[Collection: Payments]`, `[Folder: Orders]`, `[Request]`.
- A script that throws stops the rest of that phase's chain and the error names its source. A Pre-request error stops the send: the request editors show the error instead of a response and send nothing, and a workflow node fails. A Before Response error drops that script's partial response rewrite.
- Collection and folder scripts run with your credentials: they can change the URL, headers and body of every request below them, including requests that carry inherited auth, so they decide where those credentials go. Only use scripts you trust.
- Workflow request nodes (HTTP, gRPC unary) run the same chains. Their Scripts tab lists every script of the chain with a checkbox, checked by default; unchecked scripts are skipped on that node only. The node's Inherit / Override / Append / Disable mode only changes the request's own slot, so collection and folder scripts keep running under Override or Disable unless unchecked.
- gRPC streams run the Pre-request and Post-response chains (no Before Response). Workflow gRPC stream nodes run the Pre-request chain only, so their Scripts tab shows only Pre-request.

### `pm.environment`, `pm.variables` and `pm.collectionVariables`

| Call | Supported |
|---|---|
| `get(key)`, `set(key, value)`, `has(key)`, `toObject()` | ✅ |
| `replaceIn(text)`: resolves `{{NAME}}` and [built-ins](#variables) with the sender's rules; unknown names stay as-is | ✅ |
| `unset(key)`, `clear()` | ❌ |

Values set by a script are saved to **your Local value** in the active environment, never to the Shared value. A login script can't overwrite a token your teammates rely on.

`get` returns the value as requests use it, with any `{{NAME}}` inside it resolved.

`pm.collectionVariables` is the same store as `pm.environment`: API Lab has no separate collection variables. `pm.globals` is not available. Use environment variables instead.

### `pm.context`

A plain object shared by every script of **one send**: Pre-request, Before Response and Post-response (in a workflow, one node execution). It can hold any value, including a `CryptoKey`. It lives in memory only, is never saved or synced, and starts empty on every send. Use it for values that must not end up in the environment, such as a per-request encryption key.

```js
pm.context.startedAt = Date.now();          // Pre-request
console.log(Date.now() - pm.context.startedAt); // Before Response or Post-response
```

### `pm.request`

Writes in a Pre-request script are what gets sent, and what the executed-request view shows.

| HTTP | gRPC |
|---|---|
| `method` (upper-cased), `url`, `bodyType` (`none`, `json`, `text`, `form`, `multipart`, `binary`), `query_params`, `auth` | `server_address`, `service`, `method`, `use_tls` |
| `body = "text"` or `body = { ... }` (an object becomes JSON and sets `bodyType` to `json` when it was `none`; on a `form` body it is URL-encoded) | `payload` (alias `body`): mutate it or assign an object or JSON text |
| `body.raw`, `body.mode` (`none`, `raw`, `urlencoded`, `formdata`, `file`), `body.urlencoded`, `body.formdata` | |
| `body.update(text)`, `body.update({ mode: 'raw', raw, options: { raw: { language } } })`, `body.update({ mode: 'urlencoded', urlencoded: [{ key, value }] })`, `body.update({ mode: 'formdata', formdata: [{ key, value }] })`, `body.update({ mode: 'none' })` | |
| `headers` as an object, or `headers.get`, `has`, `set`, `upsert({ key, value })`, `add({ key, value })`, `remove(name)`, `toObject()` | `metadata` with the same helpers |

Header and metadata helpers ignore case. `set`, `upsert` and `add` replace an existing header with the same name.

#### `pm.request.url` and the query

`pm.request.url` is a `String` object: `String(pm.request.url)`, template literals, `.includes()`, `.replace()` and `==` work as with a plain string (`===` against a string literal does not; compare `String(pm.request.url)`). Its text is the full URL including the query, with `{{variables}}` left in place. It is a snapshot: read `pm.request.url` again after changing the query. Assigning a string (`pm.request.url = "..."`) sets the URL, and the string's own `?query` becomes the request's query (no `?` means no query params).

| Member | Does |
|---|---|
| `url.query.all()` | every enabled param as `{ key, value }`, in send order: the Params table rows, or the inline `?a=b` of the URL when the table is empty |
| `url.query.get(key)`, `has(key)`, `count()`, `toObject()`, `each(fn)` | read helpers (`get` returns the first value; `toObject` keeps the last) |
| `url.query.add({ key, value })`, `upsert({ key, value })`, `remove(key)`, `clear()` | any write replaces the sent query with exactly the resulting list (the inline `?…` is dropped, so nothing is sent twice) |
| `url.getQueryString()` | the query as `URLSearchParams.toString()`, e.g. `page=1&limit=20` (no `?`) |
| `url.getPath()` | the path, e.g. `/v1/items` |

Query values are decoded (`a%20b` reads as `a b`) and encoded again by the sender.

`{{variables}}` in the URL, headers and body are resolved **after** the Pre-request script, by the sender. `pm.request.body.raw` is therefore the unresolved text; call `pm.variables.replaceIn(...)` first if the script transforms the body (for example encrypts it). A header the script sets, such as `Content-Type: text/plain`, is sent as the only `Content-Type`; the automatic `application/json` / form type is added only when the request has none. With `bodyType = "text"` the body goes out byte-for-byte.

```js
// Pre-request: send a POST with a JSON body and a trace header
pm.request.method = "POST";
pm.request.body = { id: pm.variables.get("USER_ID") };
pm.request.headers.upsert({ key: "X-Trace-Id", value: crypto.randomUUID() });
pm.request.headers.remove("X-Debug");
```

### `pm.response`

| Property | Supported |
|---|---|
| `code`, `status`, `responseTime`, `responseSize`, `body` | ✅ |
| `headers` (gRPC metadata for gRPC; also `pm.response.metadata`) with `get`, `has`, `toObject()` | ✅ |
| `json()`, `text()` | ✅ |
| `pm.response.to.have.status(code or text)` (also `.not`) | ✅ |
| Before Response only: `body = "text" \| { ... }`, `setBody(x)`, `headers['X'] = v`, `headers.upsert / set / add / remove` | ✅ |
| `pm.response.to.be.ok`, `pm.response.to.have.header()`, `pm.response.to.have.jsonBody()` | ❌ Use `pm.expect(pm.response.code).to.equal(200)` |

Repeated response headers are read as one value joined with `, `. `Set-Cookie` is joined with a newline instead, because cookie dates contain commas: `pm.response.headers.get("Set-Cookie").split("\n")` gives every cookie.

`text()` and `body` of a binary response (an image, PDF or archive) are only an approximate rendering of its bytes. Use the viewer's **Save to file** to get the exact content.

In Before Response an object body becomes JSON text for HTTP (gRPC keeps the message object) and the response size is recomputed. The response viewer shows the modified response with a **Modified by script** badge; **Raw** shows it as received.

```js
// Before Response: hide a token before it is shown, tested or extracted
const data = pm.response.json();
data.token = "***";
pm.response.body = data;
pm.response.headers.upsert({ key: "X-Masked", value: "true" });
```

### End-to-end encryption in scripts

Scripts can use WebCrypto (`await crypto.subtle.*`, `crypto.getRandomValues`, `TextEncoder`, `btoa`/`atob`) in every phase, in the request editors and the workflow runner. Scripts can't use `export` / `import`; define helpers inside the script and share them, together with keys, through `pm.context` (functions, async functions and `CryptoKey` objects work across phases of the same send).

Three example snippets show the pattern:

| Snippet | Phase | What it does |
|---|---|---|
| **Encrypt body (AES-GCM, shared key)** | Pre-request | Imports a 32-byte key from `pm.environment.get("ENCRYPTION_KEY")` (standard base64), resolves `{{variables}}` with `pm.variables.replaceIn`, and replaces the body with `{ "iv": "<base64>", "data": "<base64>" }`, `Content-Type: application/json` and `X-Payload-Format: envelope-v1`. The key and helpers are cached in `pm.context.crypto`. |
| **Decrypt response (AES-GCM)** | Before Response | If the response JSON is an object with string `iv` and `data`, decrypts it with the cached key and calls `pm.response.setBody(...)`. Anything else (plain JSON, text, empty or 204 bodies) passes through untouched. |
| **Sign query string (HMAC-SHA256)** | Pre-request | Upserts a `ts` param, sorts the params, HMACs the query string with `pm.environment.get("SIGNING_SECRET")` and adds a `sig` param. The sent query is exactly the signed list. |

To encrypt every request of a collection, put the encrypt (and sign) script in the collection's Pre-request script at priority `-100`, so it runs after request scripts have finished editing the body and query, and the decrypt script in its Before Response script at priority `100`, so request scripts and tests see plain JSON. The two share the key and helpers through `pm.context`.

The decrypted JSON is shown pretty-printed (even if the server's `Content-Type` is `text/plain`), Post-response tests and workflow extraction see it, and **Raw** shows the body as received. Copy Trace includes the request body before scripts next to the body that was sent.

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
