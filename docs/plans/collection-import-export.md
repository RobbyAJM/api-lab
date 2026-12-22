# Plan: Import and export collections (Postman, Insomnia, Bruno)

Goal: bring a whole collection into API Lab from another tool in one step, and take it out
again. Import never drops anything silently: whatever cannot be carried over is listed
before the user confirms. Export never writes a secret unless the user asks for it.

Status: steps 1 to 7 are done, step 8 is optional and not started (§7). Code references checked against `main` at `ddc97b0`; vendor formats checked
2026-12-22 (see §9).

## 0. Requirements

1. **Import** a Postman collection (v2.1, v2.0) and Postman environment files. Then Insomnia
   (v5 YAML, v4 JSON), then Bruno (OpenCollection YAML, legacy `.bru`).
2. **Preview before saving**: counts, a tree with checkboxes, and every warning tied to its request.
3. **All or nothing**: a failed import leaves nothing behind.
4. **Export** a collection, a folder or an environment as:
   - **API Lab JSON**: complete, re-importable, covers HTTP, gRPC and FIX.
   - **Postman v2.1 JSON**: HTTP only, for sharing with people who use another tool.
5. Exported secrets are blank by default. Local values are never exported.
6. Parsing, conversion and serialization are Rust, tested without launching the app.

**Not in scope:** Insomnia, Bruno or OpenAPI export (Insomnia documents Postman v2.1 import, so
that file covers it), live two-way sync, merging into an existing collection, workflows,
Postman mocks/monitors, WebSocket/MQTT/MCP requests.

---

## 1. What we have today, and what is in the way

| Finding | Where | Effect on this feature |
|---|---|---|
| Variable names are `[A-Za-z0-9_]+` in the sender and about a dozen TypeScript copies | `packages/rust-core/src/variable.rs`, `authInheritance.ts`, `collectionSettings.ts`, `folderSettings.ts`, `requestPipeline.ts`, `scriptMessageApi.ts`, `variableHighlight.ts`, … | `{{base-url}}` is sent as literal text |
| The request preview already accepts `.`, `-` and inner spaces; the sender does not | `is_var_char` in `packages/app-logic/src/response/mod.rs` | The "Request" tab can show a resolved URL that was not the one sent |
| A normal send substitutes in a single pass; workflow runs already expand nested variables | `rust-core` `substitute_variables`; comment in `hookRunner.ts` | `baseUrl = https://{{host}}/v1` works in a workflow but not from the editor |
| No built-in variables | none found | `{{$guid}}`, `{{$timestamp}}` are sent as literal text |
| Only one environment is active; no collection variables | `CollectionSettings` in `packages/api-types` | Postman collection variables need a home (§3.3) |
| Create DTOs have no `sort_order` | `packages/rust-core/src/dto.rs` | Imported folders and requests would sort by name, not in the original order |
| Folders are created one call at a time, endpoints in chunks of 50 | `swaggerGenerator.ts` | A failure halfway leaves a partial collection |
| JSON routes use axum's default body limit (2 MB) | `apps/server/src/router.rs` | A large collection is rejected |
| Request headers are sent as a map | `HttpExecutionRequest.headers` | Two request headers with the same name cannot both be sent |
| One saved response per endpoint | `saved_responses`, `ON CONFLICT (endpoint_id)` | Only one Postman example per request can be kept |

---

## 2. Architecture

```
 file(s) ──► detect ──► reader ──► Bundle ──► preview + warnings ──► POST /workspaces/{id}/import
                       postman      (one internal model)                 (one transaction)
                       insomnia         ▲
                       bruno            │
                       api-lab          │
 saved collection ──► bundle builder ───┘──► secret scrub ──► writer: API Lab JSON | Postman v2.1
```

Every reader produces the same `Bundle`; both writers consume it. Adding a tool means adding
one reader. The API Lab JSON file is the `Bundle` itself plus a header.

### 2.1 Where the code goes

| Piece | Location |
|---|---|
| `{{variable}}` scanner and resolver | **new** `packages/template`, dependency-free. Used by `rust-core` and `app-logic` (`rust-core` itself pulls in crypto crates that do not belong in the WASM build) |
| Sensitive header, parameter and field names | **new** `packages/sensitive-names`, dependency-free, used by `redact.rs` and `app-logic`. `redact.ts` keeps its copy (the logger runs before WebAssembly is loaded); a test compares the two |
| Bundle model, readers, writers, script checks, secret scrub | **new** `packages/app-logic/src/transfer/` (`model`, `detect`, `postman`, `insomnia`, `bruno`, `api_lab`, `scripts`, `secrets`) |
| WASM bridge | `packages/app-logic/src/bridge/transfer.rs`, `wasm.rs` |
| Import DTOs | `packages/rust-core/src/dto.rs`, mirrored in `packages/api-types` |
| Import endpoint | **new** `apps/server/src/handlers/import.rs` |
| Thin TypeScript wrapper | `apps/desktop/src/utils/collectionTransfer.ts` |
| Dialogs | `apps/desktop/src/components/collections/ImportModal.tsx`, `ExportModal.tsx` |

TypeScript only picks files, renders the dialogs, calls the API and refreshes queries.

### 2.2 The bundle

```rust
struct Bundle { collections: Vec<BundleCollection>, environments: Vec<BundleEnvironment> }
struct BundleCollection { name, settings, folders: Vec<BundleFolder>, endpoints: Vec<BundleEndpoint> }
struct BundleFolder { key: u32, parent: Option<u32>, name, grpc_url, swagger_url, settings, sort_order }
struct BundleEndpoint { folder: Option<u32>, name, protocol, config, sort_order, example: Option<Example> }
struct BundleEnvironment { name, variables: Vec<BundleVariable> } // key, value: Option<String>, is_sensitive
struct Warning { code, severity, path: Vec<String>, detail }      // severity: info | manual | lost
```

`config` and `settings` have exactly the shape the editors save (`httpConfigFromDraft`, the gRPC
`buildConfig`), including `headers_list`, `header_disabled` and `script_priorities`. The
database IDs of an exported collection are never written; `key` / `parent` are file-local.

---

## 3. Import rules

### 3.1 Postman requests

| Postman | API Lab | Note |
|---|---|---|
| Folders (`item[]`), order | Folders, `sort_order` | Any depth |
| `url` as string or object, `query[]`, `variable[]` | `url`, `query_params`, `path_variables` | Disabled rows and descriptions kept |
| `header[]` or header string | `headers_list` and the header maps | Repeated names: warn, the last enabled one is sent |
| `raw` + language | `json` or `text` | XML/HTML/JS become `text` plus a `Content-Type` header if none is set |
| `urlencoded` | `form` | Our form body is plain text, so disabled rows are dropped with a warning |
| `formdata` text / file | `multipart` | The export holds no file bytes: the row is imported disabled, "choose the file again" |
| `file` | `binary`, empty | Same warning |
| `graphql` | `json` with `query` and `variables` | Info |
| `auth` missing / `noauth` | `inherit` / `none` | |
| `bearer`, `basic` | Same | v2.1 stores attributes as a list, v2.0 as an object |
| `apikey` in header | `custom` | |
| `apikey` in query | A query param on the request | On a folder or collection: added to each inheriting request, with a warning |
| `oauth2` | `bearer` with the exported access token if there is one | Warn: no refresh |
| `awsv4`, `digest`, `hawk`, `ntlm`, `oauth1`, `edgegrid` | `none` | `lost`: request imported without auth |
| `event: prerequest` / `test` | `pre_request` / `post_response` scripts | Same on folders and collections; Postman's order (collection → folder → request) is already our default |
| `response[]` | First example as the saved response | Others counted in a warning; binary examples skipped |
| `protocolProfileBehavior`, certificates, proxy | none | Warn only when they change behaviour |

### 3.2 Scripts

Scripts are imported **unchanged**. A checker flags what will not run, with the line number:
`pm.sendRequest`, `pm.cookies`, `pm.iterationData`, `pm.info`, `pm.visualizer`,
`setNextRequest`, `require()`, `pm.environment.unset` / `clear`, `pm.response.to.be.ok`,
`to.have.header`, `to.have.jsonBody`, unsupported Chai assertions, and the legacy globals
(`tests[...]`, `responseBody`). The list is one Rust table so it is shortened as support grows.

It ignores comments and strings. It is a hint, not proof: dynamic calls can slip through.

### 3.3 Variables and environments

- **Collection variables are merged into every imported environment** where the key is missing.
  In Postman the environment wins over the collection, so this gives the same result. With no
  environment file, one named `<Collection> variables` is created. A separate environment
  would not work: only one can be active at a time.
- `pm.collectionVariables` becomes an alias of `pm.environment`, so those scripts keep working.
  A write goes to the user's Local value, as `pm.environment.set` does today.
- Folder variables (rare): merged the same way; two different values for one key raise a warning.
- `type: secret` → sensitive. In the dialog, **secret values are saved as the user's Local
  value** by default and the shared value is left blank, so importing does not hand one
  person's token to the whole workspace. A toggle switches to Shared.
- A literal token, password or API key in a request's own auth is stored in the collection,
  where teammates can see it. The preview counts these and offers **Move to sensitive
  variables**, on by default.
- Duplicate keys: last one wins, with a warning. Disabled variables are skipped with a warning.

### 3.4 Insomnia and Bruno

| | Insomnia | Bruno |
|---|---|---|
| Files | One YAML file, `type: collection.insomnia.rest/5.0` or `spec.…`; v4: one JSON file with a flat `resources` array | A folder: `opencollection.yml`, `folder.yml`, one file per request |
| Variables | `{{ _.name }}` → `{{name}}`; nested objects flattened as `a.b` | `{{name}}`, same as ours |
| Template tags | `{% … %}` left as text and flagged | n/a |
| Environments | Base + `subEnvironments` → one environment each, base merged in; `confidentialKeys` → sensitive | `environments/*.yml` |
| Scripts | `insomnia.*` mapped to `pm.*` where the call has the same meaning, otherwise flagged | `before-request`, `after-response`, `tests` use `bru` / `req` / `res`: imported **commented out** and flagged; declarative `assertions` with simple operators become `pm.test` |

Bruno made YAML the default in v3.1 and its docs say `.bru` support ends in January 2028, so
YAML comes first and the `.bru` parser is a separate last step that can be cut.

One YAML parser covers Insomnia v5, Bruno and, later, Postman v3. `serde_yaml` and `serde_yml`
are deprecated. It is built on `granit-parser` (see the notes on step 6): it builds for
`wasm32-unknown-unknown`, and alias expansion is bounded.

**Postman v3** (the YAML folder layout used by Native Git) is a later reader. v1 recognises it
and says: "Export this collection as v2.1 JSON".

---

## 4. Export rules

### 4.1 API Lab JSON

```json
{ "format": "api-lab.collection", "format_version": 1, "exported_with": "0.1.x", "bundle": { } }
```

- Lossless apart from secrets and database IDs: all three protocols, folder settings, script
  priorities and Before Response scripts.
- A reader accepts any `format_version` up to its own and refuses a newer one with "Update API Lab".
- Unknown `config` keys pass through untouched.
- Stable key order and two-space indentation, so files diff well in git.

### 4.2 Postman v2.1

The reverse of §3.1. What Postman cannot hold is listed in the dialog before saving:

- gRPC and FIX requests are left out.
- Before Response scripts and script priorities are left out.
- Requests in a Swagger folder get their full base URL written in, since Postman has no
  inherited base URL (`effectiveHttpUrl`).
- Collection/folder default headers are copied onto each request, following
  `folderSettings.ts` precedence.
- Environments export as a separate Postman environment file.

### 4.3 Secrets

Default: **Include secrets** is off.

| Value | Off | On |
|---|---|---|
| Sensitive variable | Key kept, value blank | Shared value written |
| Local value | Never | Never |
| Literal in auth (`token`, `password`, `header_value`) | Blank; `{{VARS}}` kept | Written |
| Literal in a sensitively named header or query param | Blank | Written |
| FIX password | Blank | Written |
| Saved response | Left out | Left out; own checkbox |
| Scripts and bodies | Written as they are | Same |

Scripts and bodies cannot be scrubbed reliably, so the dialog says so and lists requests whose
script or body looks like it holds a credential. The sensitive-name list is the one in
`redact.ts` / `redact.rs`, shared through `packages/sensitive-names`.

---

## 5. Server

`POST /workspaces/{workspace_id}/import` → `{ collections, environments, counts }`

- Same permission check as `create_collection` (`get_workspace_role`), including the 2FA rule.
- One transaction: collections → folders (parents first) → endpoints → examples → environments
  → variables. Sensitive values go through `encode_stored_value`.
- Validates first and returns 400 naming the item: unknown or cyclic parent, empty name,
  unsupported protocol. Names longer than 255 characters are shortened by the client, with a warning.
- Limits: 32 MB body on this route only; 5,000 endpoints, 1,000 folders, depth 20; 200
  collections and environments together, 5,000 variables per environment.
- The server, not the client, gives a taken name its ` (2)`, inside the transaction. The response
  has the final names and the endpoint ids in the order sent, so the dialog can link to requests.
- Text with a NUL character is refused with the item's name: PostgreSQL cannot store it.
- Sends one WebSocket event per collection and environment, not one per request.
- No migration needed: the `sort_order` columns exist.
- An older server answers 404: the dialog says "Update your API Lab server to import", and
  does not fall back to many small calls.

---

## 6. UI

**Import**: a button next to *New Collection*, plus *Import* on the environments page.

```
┌ Import ──────────────────────────────────────────────────────────────┐
│ Drop files here, or  [Choose files]  [Choose folder]                 │
│ shop.postman_collection.json      Postman v2.1    142 requests       │
│ staging.postman_environment.json  Postman env      23 variables      │
├──────────────────────────────┬───────────────────────────────────────┤
│ ☑ Shop API               142 │ 3 lost · 6 need attention · 4 info    │
│   ☑ Auth                   4 │ LOST    Orders / Export               │
│   ☑ Orders                38 │         AWS SigV4 is not supported    │
│   ☐ Old                   21 │ MANUAL  Files / Upload                │
│ ☑ Environment: staging    23 │         Choose the file again         │
├──────────────────────────────┴───────────────────────────────────────┤
│ Secret values  (•) Only me   ( ) Shared     ☑ Move literal tokens    │
│                                         [Cancel]  [Import 121]       │
└──────────────────────────────────────────────────────────────────────┘
```

- After importing, the same warning list stays open with links to each request and **Copy report**.
- A name that already exists gets ` (2)`; nothing is overwritten.
- Files over 25 MB are refused before parsing.
- Unrecognised files name what is supported. OpenAPI files point to *Generate Swagger*.

**Export**: *Export…* in the collection and folder menus and on the environments page. The
dialog has the format, the options in §4.3 and the list of what will be left out. Saving uses
`downloadBlob`.

Both follow `DESIGN.md`: flush panels, 1px hairlines, no nested cards, full keyboard use.

---

## 7. Steps

Each step is one PR, useful on its own, with a version bump and tests.

| # | PR | Contents | Size |
|---|---|---|---|
| 1 | **Variables** | `packages/template`; names may contain `.` and `-`; inner spaces allowed; nested values in every send, with a depth limit and cycle detection; built-ins `$guid`, `$randomUUID`, `$timestamp`, `$isoTimestamp`, `$randomInt`; TypeScript copies replaced; `pm.collectionVariables` alias | M |
| 2 | **Bundle and Postman reader** | Model, detection, v2.1/v2.0 and environment readers, script checker. Rust only | M |
| 3 | **Import endpoint** | Handler, DTOs, limits, server tests | S–M |
| 4 | **Import dialog** | Preview, warnings, report, docs. **Postman import ships here** | M |
| 5 | **Export** | Secret scrub, both writers, API Lab reader, dialog. **Export ships here** | M |
| 6 | **Insomnia** | YAML parser, v5 and v4 readers | M |
| 7 | **Bruno** | OpenCollection reader, folder picking | M |
| 8 | **`.bru`** (optional) | Legacy parser | S–M |

2 and 3 can run in parallel once the DTOs are agreed. 6 and 7 need only 2–4.

### Notes on step 1

- **Behaviour change:** the sender fails on an undefined variable. A body that contains
  `{{first-name}}` as literal text is sent today and would fail afterwards. Same for a variable
  whose value contains `{{…}}`. Call both out in the release notes.
- Built-ins are resolved **once**, after pre-request scripts and before the request is
  described and sent, so the Request tab shows the value that was sent. Each occurrence gets
  its own value. The function takes the time and random bytes as arguments, so tests are exact.
- Nested values: reuse the rules workflow runs already have, so both give the same result.
  Script reads follow: `pm.environment.get` returns the value with its templates resolved, as it
  already did in workflow runs.
- A variable that refers to itself fails like an undefined one, and so does an unknown `$name`.
- Name lookup is the same everywhere: exact, lower case, upper case, then any case. The preview
  already had the last one; the sender gained it.
- Requests that never show a preview (FIX) get their built-ins from the native sender.
- MCP: a sensitive variable reached through another variable is withheld and masked too, and a
  saved host built from several variables is protected as a whole.
- Check every send path: both editors, workflow nodes, MCP tools, gRPC streams and FIX.

### Notes on step 2

- A request description has no field in the editor. It is kept in the config (`description`), so
  it survives saving and an export.
- `:order-id` path variables are renamed to `:order_id`, with a note: the editor accepts letters,
  digits and `_`.
- Methods the native sender does not know (`COPY`, `PURGE`, …) are imported and flagged.
- Folders deeper than 20 levels are flattened into the last level, with a warning.
- Globals files are read too; they rank below collection variables.
- Variables used by a request and defined in no imported file are listed once per collection,
  because API Lab does not send a request with an undefined variable. So are unknown built-ins
  such as `{{$randomFirstName}}`, per request.
- A variable that looks like a secret but is not marked as one is flagged, not hidden.
- Supported assertions are read from the editor's catalog; everything else is in the tables of
  `transfer/scripts.rs`.

### Notes on step 4

- The checkbox of §6 also covers variables that look like a secret but are not marked as one:
  they are imported as sensitive. Without this they would reach the whole workspace, since
  Postman has no secret type for many collection variables.
- Secrets move to a variable in every imported environment. The scheme (`Bearer `) stays in
  place, equal secrets share a variable, and names that requests or scripts use are avoided.
- An API key whose query parameter has a harmless name (`k`) cannot be recognised later, so
  the reader flags it.
- The tree shows collections, their top-level folders and requests in no folder.
- When no environment is active, the first imported one is activated.
- 5,000 requests (3.8 MB) are read in 130 to 250 ms and prepared in about 0.6 s, so parsing stays
  on the main thread. The WebAssembly module grew from 2.61 to 3.08 MB with steps 2 to 4.

### Notes on step 5

- A folder is exported with its collection's settings and its parent folders, because its requests
  inherit auth, headers and scripts from them.
- Blanked by default as well: variables that look like a secret but are not marked as one, and
  path variables with such a name. The latter are also protected on import now.
- Collections keep OpenAPI and gRPC sources by folder id. The file has no ids, so they move to the
  folder's settings, with a new key `grpc_use_tls`, which the reflection sync reads too.
- API Lab files contain attached files; the dialog says so. Blank secrets are listed on re-import.
- Saved responses have their own checkbox, off by default: they can contain personal data.
- Postman check: 15 requests exported and run with Postman CLI 1.73.0 (no login) against a local
  server, and sent with API Lab's own runner. 10 were identical. The others: Postman adds
  `Content-Type: text/plain` to text bodies, writes a space in a query as `%20` instead of `+`,
  encodes variables in form bodies, and sends the content type of a multipart text field, which
  API Lab ignores. In the fifth the sample had `{id}` in a synced path, which API Lab stores as
  `:id`; the export converts it.
- Saving uses the same `downloadBlob` as saved response bodies. It was tried in a browser, not in
  the built app.
- The WebAssembly module is 3.31 MB.

### Notes on step 6

- v4 exports are first brought into the shape of v5 files, so one reader covers both. A v4 file
  with several workspaces becomes several collections.
- `serde-saphyr` met the requirements but added 1.06 MB to the WebAssembly module and overflowed
  its stack at 200 levels. `granit-parser`, the parser inside it, is used directly instead: 0.33 MB,
  and values are built without recursion. Limits: 100 levels, one document, and what anchors and
  aliases may copy.
- The base environment is treated like Postman's collection variables: it joins every environment
  of the import. A file with only environments joins its base like Postman globals.
- A value that uses itself (`url: "{{ _.url }}/v2"`) gets the base value filled in. API Lab would
  refuse it as a cycle.
- Vault secrets are used as `vault.name` and exported encrypted, so they arrive blank.
- Folder variables lose against an environment with another value, with a warning.
- Insomnia uses TLS for gRPC only with `grpcs://`; API Lab also does for public host names. Such
  addresses are imported with `http://`, which keeps them without TLS.
- Authorization that is turned off is imported as "none".
- WebSocket and Socket.IO requests, test suites, cookies and certificates are not imported, and
  listed.
- Nested variables made one check stricter: the last part of a name (`db.pass`) counts when
  looking for unprotected secrets.
- 5,000 requests (5 MB of YAML) are read in 0.3 to 0.7 s and prepared in 0.8 to 1 s. The
  WebAssembly module is 3.64 MB.

### Notes on step 7

- The files of a folder are first put together into one document, the shape Bruno uses for a
  single-file export, so both are read by the same code. Several collections in one folder are
  told apart by their `opencollection.yml`.
- Folder picking uses `webkitdirectory`. The webview library supports it on Windows and macOS;
  on Linux it is not certain. Dropping the folder on the dialog, or a single-file collection,
  works without it, so there is no `.zip` and no native dialog.
- Tauri's own drop handler swallows files dropped on the window on Windows. Nothing uses it, so
  it is turned off (`dragDropEnabled`), which the dialog's drop area needs.
- Only `.yml` files of the collection are read, never hidden folders or `node_modules`, and
  100 MB at most.
- A script that uses none of Bruno's globals stays active.
- Request variables are set in the pre-request script with `pm.variables.set`.
- Assertions on `res('…')`, on the whole `res.body`, or with variables in their value are not
  converted: their meaning differs in ways a file does not show.
- A request without `auth` has none; a folder without it passes on that of the collection.
- 5,000 request files are read in 0.3 to 0.4 s. The WebAssembly module is 3.81 MB, of which
  YAML, Insomnia and Bruno are 0.50 MB.
- The time test found that naming the variables for literal secrets took cubic time: minutes for
  5,000 requests with a different token each. It is now 0.1 to 0.2 s for all formats.

---

## 8. Tests

- **Readers:** hand-written fixtures per format covering every row of §3, plus malformed,
  truncated, deeply nested and wrong-type input. A bad file returns an error, never a panic.
- **No silent loss:** a test walks each fixture and requires every request to be in the bundle
  and every unsupported field to have a warning.
- **Round trips:** API Lab → file → API Lab is identical for HTTP, gRPC and FIX.
  Postman → API Lab → Postman keeps all supported fields.
- **Valid output:** exported files validate against the published v2.1.0 JSON Schema.
- **Real tool check:** run an exported collection with the Postman CLI against a local echo
  server and compare the requests received with those API Lab sends.
- **Secrets:** plant a unique marker in every secret field and assert it is absent from the
  export, and that no local value appears even with secrets on.
- **Server:** rollback on failure, order kept, encryption, non-member refused, limits, cyclic folders.
- **Size:** 5,000 requests parse without freezing the UI; record the time and the WASM size
  change. Move parsing to a worker if it blocks for more than about 200 ms.
- **Built app:** file and folder picking and saving on Windows, macOS and Linux.

Fixtures must not contain real collections or credentials.

---

## 9. Risks and open points

| Risk | Handling |
|---|---|
| Folder picking (`webkitdirectory`) may not work in every platform's webview | Dropping the folder on the dialog and single-file collections work without it. Not tried yet in the built app |
| Saving a file from the built app is not yet verified on any platform | Verify in step 5 before building on `downloadBlob` |
| Insomnia v5: only the overview and the schema's outline were read, not every field | Start step 6 from Kong's published JSON Schema |
| Postman may move its export to v3 only | v2.1 export exists today; the v3 reader reuses the YAML parser |
| Vendor formats change | Unknown fields produce an info warning instead of an error |

**Decisions to confirm**

1. Merge collection variables into environments (§3.3), rather than building real collection
   variables first. Recommended: merge now, since native ones touch every resolver.
2. Imported secrets go to the user's Local value by default.
3. Exported secrets are blank by default.
4. Export formats are API Lab JSON and Postman v2.1 only.

**Docs to update when steps 4–7 ship:** `README.md` FAQ, `docs/migrating-from-postman.md`,
`docs/comparisons/postman-alternative.md`, `insomnia-alternative.md`.

**Sources**

- Postman: [v2.1.0 JSON Schema](https://schema.getpostman.com/json/collection/v2.1.0/collection.json),
  [collection schemas](https://learning.postman.com/docs/use/use-collections/collections-schemas)
- Insomnia: [import and export reference](https://developer.konghq.com/insomnia/import-export/),
  [v5 JSON Schema](https://raw.githubusercontent.com/Kong/insomnia/develop/schemas/insomnia.schema.5.1.json)
- Bruno: [OpenCollection YAML](https://docs.usebruno.com/opencollection-yaml/overview),
  [structure reference](https://docs.usebruno.com/opencollection-yaml/structure-reference),
  [YAML migration](https://docs.usebruno.com/bru-lang/yaml-migration)
