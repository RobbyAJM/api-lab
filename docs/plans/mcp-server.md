# Plan: API Lab as an MCP server

Goal: an MCP client (Claude Code, Claude Desktop, Cursor, VS Code, …) can operate API Lab
the way a user does: browse workspaces, collections and environments, send requests with the
full pipeline (scripts, inherited auth, variables), run workflows, drive gRPC streams and FIX
sessions, and edit collections. It acts **as the signed-in user** of the running desktop app.

## 0. Requirements

1. The desktop app hosts an MCP server. It is **off by default** and enabled in
   Settings → MCP.
2. Every tool goes through the same code path as the UI. MCP never reimplements variable
   resolution, script chains, auth inheritance, Swagger sync or the workflow runner.
3. It is local only: it binds to `127.0.0.1`, needs a bearer token, and checks `Origin`.
4. Secrets stay masked. Sensitive variables and redacted headers never reach the client unless
   the user turns on an explicit setting.
5. Tools have tiers (read / execute / write / destructive). Write and destructive tools can be
   turned off, and destructive ones need confirmation in the app.
6. Every MCP call is audit-logged (tool, args summary, outcome, duration) through the existing
   `logging.rs` pipeline, and it shows in an MCP Activity list.
7. Per AGENTS.md, every handler is a standalone, unit-testable function.

---

## 1. What we have today

| Piece | Where | What it means for MCP |
|---|---|---|
| Native runners | `apps/desktop/src-tauri/src/{http,grpc,fix}_runner.rs`, commands in `lib.rs` | These only do I/O on the network. They know nothing about collections or scripts. |
| Data (workspaces, collections, folders, endpoints, environments, variables, workflows, runs, saved responses) | `apps/server` REST `/api/v1/...` (`router.rs`) | It is reached from the **webview** with the session token in `localStorage` (`api/client.ts`). Rust has no token. |
| Send pipeline (pre-request chain → inherited settings → substitution → native call → before-response chain → post-response chain → env sync) | Inline in `components/request/HttpRequestEditor.tsx:930-1119` and `GrpcRequestEditor.tsx:~990` | This is tied to React state. **It must be extracted** before MCP can use it. |
| Workflow engine | `utils/workflowRunner.ts` `executeWorkflow(def, options)` + `workflowNativeAdapter.ts` | It is already headless and has an adapter interface, so it can be reused as is. |
| Helpers | `curlImport.ts`, `swaggerSync.ts` (`planSwaggerSync`/`executeSwaggerSync`), `grpcReflectionSync.ts`, `variableResolution.ts` (`buildMaskedVariableMap`), `envSync.ts`, `fixMessageBuilder.ts`, `workflowSchema.ts` | These are pure and tested, and MCP tools can call them directly. |
| UI state | `store/useAppStore.ts` (active workspace/env, open tabs, responses), `useFixSessionStore`, `useWorkflowRunStore` | Used for "current context" defaults and UI-navigation tools. |
| Redaction | `src-tauri/src/redact.rs`, `utils/redact.ts` | Reused for tool outputs and the audit log. |

**Conclusion:** the MCP *transport* belongs in Rust, because it is a long-lived local
listener. Tool *execution* belongs in the webview, where the session, the query cache and all
domain logic already live. A bridge connects the two.

---

## 2. Architecture

```
MCP client ──(Streamable HTTP, 127.0.0.1:<port>, Bearer token)──▶ Rust MCP host (rmcp + axum)
   │  stdio-only clients                                            │ tools/list ◀─ catalog registered by webview
   └─▶ api-lab-mcp (sidecar, stdio⇄HTTP proxy) ────────────────────┘ tools/call
                                                                      │ emit "mcp://call" {callId, tool, args}
                                                                      ▼
                                                    Webview: mcpBridge.ts → tool registry → handlers
                                                    (apiRequest, requestPipeline, executeWorkflow, native.ts)
                                                                      │ invoke("mcp_tool_result", {callId, result})
                                                                      ▼
                                                    Rust resolves the oneshot → MCP response
```

### 2.1 Rust host: `apps/desktop/src-tauri/src/mcp/`
- `server.rs`: an `rmcp` server with the Streamable HTTP transport, served by `axum` (already
  a workspace dependency) on Tauri's tokio runtime. It starts and stops when the setting
  toggles, with no app restart.
- `auth.rs`: a 256-bit token is generated on first enable and stored in the app config dir.
  The token is compared in constant time. Requests whose `Origin` is not localhost are
  rejected (DNS-rebinding guard).
- `bridge.rs`: `PendingCalls = Arc<Mutex<HashMap<CallId, oneshot::Sender<ToolResult>>>>`.
  The lock is never held across `.await`. Each call has a timeout (default 60 s; the run/send
  tools take `timeout_ms`) and is cancelled if the MCP request is cancelled. The pure
  correlation logic has no Tauri dependency so it can be unit-tested (same `desktop` feature
  gating as `lib.rs`).
- `catalog.rs`: holds the tool catalog the webview registers through
  `invoke("mcp_register_tools")`. TypeScript owns the schemas, so there is one source of
  truth. While the webview is not ready, `tools/list` returns the catalog and calls return
  "API Lab is starting / not signed in".
- `discovery.rs`: writes `<config>/mcp.json` `{port, token_path, pid}` so that the sidecar
  and the copy-config UI can find the server.
- Commands: `mcp_get_status`, `mcp_set_enabled`, `mcp_rotate_token`, `mcp_register_tools`,
  `mcp_tool_result`, `mcp_confirm_result`.

### 2.2 Stdio sidecar: `packages/mcp-stdio-bridge` → `api-lab-mcp(.exe)`
The release exe is a Windows GUI-subsystem app, so it has no usable stdio. A small bin crate
proxies stdio JSON-RPC to the local HTTP endpoint using `mcp.json`. It ships as a Tauri
`externalBin` sidecar. Clients configure it with `{"command": "<install>/api-lab-mcp.exe"}`.

### 2.3 Webview: `apps/desktop/src/mcp/`
- `bridge.ts`: listens for `mcp://call`, looks up the handler, validates args (zod), enforces
  the tier, runs the handler, redacts the result, sends it back with `mcp_tool_result`, and
  writes an audit entry.
- `registry.ts`: `defineTool({name, tier, description, input, handler})`. It produces JSON
  Schema for `mcp_register_tools`.
- `context.ts`: an injected `McpDeps` (`apiRequest`, `queryClient`, `native`, store
  accessors) so that handlers are pure and testable with fakes.
- `tools/*.ts`: one file per domain (see §3).
- `confirm.ts`: destructive tools await an in-app modal ("An MCP client wants to delete
  collection **Payments** · Allow / Deny"). The modal reuses `confirmDelete.ts`.

### 2.4 Prerequisite refactor: headless request pipeline
Extract `utils/requestPipeline.ts`:
- `sendHttp(endpoint, draft, {environmentId, overrides, runScripts, syncEnvironment}, deps)`
- `sendGrpc(...)`

Both return `{request (resolved, masked), response, tests, logs, variableUpdates, error}`.
`HttpRequestEditor`/`GrpcRequestEditor` then call it and only map the result into store
state. This also gives the UI send flow unit tests it does not have today.

### 2.5 Output shaping
- Response bodies are capped by `max_body_bytes` (default 64 KB) with
  `truncated: true, total_bytes`. Binary bodies are returned as metadata only.
- JSON bodies go out as structured content plus a text fallback. Headers pass through
  `redact`.
- IDs are always returned with names, so the model can chain calls.

---

## 3. MCP tools

Common optional args: `workspace_id` (defaults to the active workspace) and `environment_id`
(defaults to the active environment). Tier: **R** read · **X** execute (network I/O, no data
change) · **W** write · **D** destructive (needs confirmation) · **UI** changes the app view only.

### 3.1 Context and workspaces
| Tool | Tier | Purpose |
|---|---|---|
| `get_app_status` | R | App version, server URL, signed-in user, active workspace/env, backend reachability, MCP tier settings |
| `list_workspaces` | R | Workspaces with role and member count (`/workspaces/overview`) |
| `set_active_workspace` | UI | Switch the app's active workspace |

### 3.2 Collections, folders, endpoints
| Tool | Tier | Purpose |
|---|---|---|
| `list_collections` | R | Collections in a workspace (id, name, type http/grpc/swagger) |
| `get_collection_tree` | R | Folder/endpoint tree with method, protocol, url (`depth`, `include_settings`) |
| `search_endpoints` | R | Fuzzy search by name/url/method/protocol across the workspace |
| `get_endpoint` | R | Full definition: url, method, headers, query, body, auth, scripts, gRPC/FIX config |
| `get_collection_settings` | R | Collection/folder inherited auth, headers, scripts, effective merge for a folder |
| `create_collection` | W | New collection (name, type, optional spec URL) |
| `update_collection` | W | Rename, or patch settings (auth, headers, scripts) |
| `create_folder` / `update_folder` | W | Folder CRUD (name, parent, settings) |
| `create_endpoint` | W | New HTTP/gRPC/FIX endpoint in a collection/folder |
| `update_endpoint` | W | Patch an endpoint (any field, including scripts) |
| `import_curl` | W | `parseCurlCommand` → create an endpoint (or `dry_run` returns the parsed request) |
| `export_curl` | R | Render an endpoint (resolved or with `{{vars}}`) as a cURL command (new pure helper) |
| `sync_swagger_collection` | W | `planSwaggerSync`; with `dry_run` (default true) returns the plan, otherwise applies it |
| `sync_grpc_reflection_collection` | W | Refresh a gRPC collection from server reflection (plan / apply) |
| `delete_collection` / `delete_folder` / `delete_endpoint` | D | Delete with in-app confirmation |

### 3.3 Environments and variables
| Tool | Tier | Purpose |
|---|---|---|
| `list_environments` | R | Environments in the workspace and which one is active |
| `get_environment_variables` | R | Key, shared value, local value, effective value. Sensitive values are masked |
| `resolve_template` | R | Preview `{{var}}` substitution for a string with an env (masked), and list unresolved vars |
| `set_active_environment` | UI | Change the app's active environment |
| `create_environment` | W | New environment (optionally duplicated from another) |
| `set_variable` | W | Upsert a variable: `scope: shared \| local`, `sensitive` |
| `delete_variable` / `delete_environment` | D | Remove with confirmation |

### 3.4 Request execution
| Tool | Tier | Purpose |
|---|---|---|
| `send_endpoint` | X | Run a saved endpoint through the full pipeline. Optional one-off `overrides` (url, headers, query, body, path vars), `run_scripts`, `sync_environment`, `max_body_bytes`, `timeout_ms`. Returns the resolved request, response, script tests, logs and env updates |
| `send_http_request` | X | Ad-hoc HTTP request. Optional `inherit_from` collection/folder for auth, headers and scripts, plus env substitution |
| `get_last_response` | R | The last response held for an endpoint in the app (from the UI or MCP) |
| `save_response_example` | W | Save the last response as the endpoint's saved response |
| `grpc_discover_services` | X | Server reflection: services, methods, streaming kind |
| `grpc_sample_payload` | X | Generate a sample JSON request for a method |
| `send_grpc_endpoint` | X | Unary gRPC call through the full pipeline, saved or ad-hoc |

### 3.5 Streaming sessions (stateful, polled)
The `rust-core` stream and session events are buffered per id in a ring buffer
(`mcp/sessions.ts`) so a model can poll them.

| Tool | Tier | Purpose |
|---|---|---|
| `grpc_stream_start` | X | Open a server/client/bidi stream for an endpoint → `stream_id` |
| `grpc_stream_send` | X | Send a message on a client/bidi stream |
| `grpc_stream_read` | R | Messages after `cursor`, waiting up to `wait_ms` → `{messages, cursor, closed}` |
| `grpc_stream_cancel` | X | Cancel the stream |
| `fix_connect` | X | Connect a FIX endpoint session → `session_id` |
| `fix_send` | X | Send a FIX message (`msg_type` + fields, or a raw tag=value string) via `fixMessageBuilder` |
| `fix_read_events` | R | State, message and transport events after `cursor`, waiting up to `wait_ms` |
| `fix_disconnect` | X | Logout and close |
| `list_active_sessions` | R | Open gRPC streams and FIX sessions, including those owned by the UI |

### 3.6 Workflows
| Tool | Tier | Purpose |
|---|---|---|
| `list_workflows` | R | Workflows in the workspace |
| `get_workflow` | R | Definition (nodes, edges, settings) with a compact node summary |
| `validate_workflow` | R | Run `workflowSchema` validation on a proposed definition without saving |
| `create_workflow` / `update_workflow` | W | Save a definition (validated first) |
| `duplicate_workflow` | W | `/workflows/{id}/duplicate` |
| `run_workflow` | X | `executeWorkflow` in `test`/`live` mode, with env and inputs. `wait` (default true) returns the summary: status, assertions passed/failed, failing steps with request/response excerpts, variables. With `wait: false` it returns `run_id` |
| `get_workflow_run` | R | Status or result of a run (in progress or persisted) |
| `list_workflow_runs` | R | Run history (`/workflows/{id}/runs`) |
| `stop_workflow_run` | X | Stop a running workflow |
| `delete_workflow` / `clear_workflow_runs` | D | Delete with confirmation |

### 3.7 App navigation and diagnostics
| Tool | Tier | Purpose |
|---|---|---|
| `open_endpoint` | UI | Open an endpoint tab and focus it, so the user sees what the agent is doing |
| `open_workflow` | UI | Open a workflow tab |
| `read_app_logs` | R | Redacted tail of the desktop log (`read_log_tail`) for debugging |

**Total: 59 tools** (21 R · 13 X · 14 W · 7 D · 4 UI, counting each name in a combined row).

### 3.8 Resources and prompts (phase 5)
- Resources: `apilab://workspace/{id}/tree`, `apilab://endpoint/{id}`,
  `apilab://workflow/{id}`, `apilab://endpoint/{id}/last-response`. Workspace WebSocket sync
  events (`WsSyncEvent`) are forwarded as `notifications/resources/list_changed`.
- Prompts: `debug-failing-request` (send, inspect, propose a fix) and `write-tests-for-endpoint`
  (generate `pm.test` post-response scripts).

---

## 4. Settings → MCP panel
- An enable toggle, the port (default `47321`, editable), and status (running / stopped / error).
- The token: show/copy and rotate. Rotating disconnects existing clients.
- Permission toggles: **Allow write tools**, **Allow destructive tools (with confirmation)**,
  **Reveal sensitive values** (off, with a warning).
- Copy-config snippets for Claude Code (`claude mcp add --transport http …`), Claude Desktop
  (stdio sidecar), Cursor and VS Code.
- MCP Activity: the last 200 calls (time, tool, tier, outcome, duration), from the audit log.
- The panel follows DESIGN.md: a flush hairline table, no cards in cards, and it must pass
  `pnpm run lint:design`.

---

## 5. Phases

| Phase | Scope | Done when |
|---|---|---|
| **0. Spike** | `rmcp` Streamable HTTP inside the Tauri runtime; emit/invoke round-trip latency; sidecar stdio on Windows | MCP Inspector lists a dummy tool and calls it end to end |
| **1. Foundation + read** | Rust host, auth, bridge, discovery, sidecar, registry, Settings panel, audit log; tools in 3.1, the R tools of 3.2/3.3, `read_app_logs` | Claude Code can browse a workspace; tokens, origin checks and timeouts are tested |
| **2. Execution** | Extract `requestPipeline.ts` (editors switched to it), `send_endpoint`, `send_http_request`, `get_last_response`, `resolve_template`, `export_curl`, gRPC discovery/sample/unary | Same outputs as the UI for the same endpoint (shared tests); the editors still pass |
| **3. Writes** | W/D tools, tier enforcement, confirmation modal, `import_curl`, Swagger/reflection sync | CRUD round-trip works; destructive calls block until Allow/Deny |
| **4. Workflows** | §3.6 on top of `executeWorkflow` + `workflowNativeAdapter`; live run state in `useWorkflowRunStore` | `run_workflow` matches a UI run of the same definition |
| **5. Sessions + extras** | gRPC stream and FIX session tools, ring buffers, UI tools, resources, notifications, prompts | A bidi stream and a FIX logon/order/logout can be driven by polling |

### Phase 0 outcome (2026-12-10)

Built:
- `src-tauri/src/mcp/{bridge,config,server}.rs`: Tauri-free host using `rmcp` 3.13
  (`transport-streamable-http-server`) behind axum, with a bearer token and Origin pinned to
  its own localhost origins.
- `src-tauri/src/mcp_commands.rs`: the Tauri commands `mcp_get_status`, `mcp_set_enabled`,
  `mcp_get_token`, `mcp_rotate_token`, `mcp_register_tools` and `mcp_tool_result`, plus the
  `mcp://call` emitter.
- `packages/mcp-stdio-bridge`: the `api-lab-mcp` sidecar.
- Webview: `utils/mcpTools.ts` (registry, dispatch, `ping`, `get_app_status`) and
  `utils/mcpRuntime.ts`.
- Settings → MCP tab.

Learned:
- Files: `mcp-settings.json` holds the user settings, `mcp-token` the token, and `mcp.json`
  the sidecar discovery (written only while the server is running).
- In legacy session mode, rmcp answers POSTs as `text/event-stream` even with
  `json_response`. Clients and the sidecar must accept SSE.
- rmcp checks `Origin` only when an allow-list is set. We pin it with
  `enforce_origin_validation()`. Requests with no `Origin` (CLI clients) still pass.
- `rmcp::model::Tool` deserializes from the camelCase catalog the webview sends, so
  TypeScript stays the single source of tool schemas.
- Still open for Phase 1: bundling the sidecar as a Tauri `externalBin` (it needs
  target-triple-named binaries in `src-tauri/binaries/`). Done in Phase 1.

### Phase 1 outcome (2026-12-10)

Built:
- `utils/mcpReadTools.ts`: `list_workspaces`, `set_active_workspace`, `list_collections`,
  `get_collection_tree`, `search_endpoints`, `get_endpoint`, `get_collection_settings`,
  `list_environments`, `get_environment_variables`, `set_active_environment` (added, ui tier),
  `read_app_logs`. Every effect goes through an injected `ReadToolDeps`, so the tests run
  against fake API routes.
- `utils/mcpRedact.ts`: `redactForMcp`, which is looser than the log redaction in `redact.ts`.
  - Values under secret-looking names are replaced with `[redacted]`, unless the value is only
    a `{{variable}}` reference.
  - Header rows (`[name, value, …]` and `{key, value}`) are handled by their name.
  - Structural fields such as `key` and `auth_type` stay readable.
  - Script code is returned verbatim, so hard-coded secrets inside scripts are visible.
  - Environment values are shown as `[masked]` when the variable is flagged sensitive or its
    name looks secret. The shared, local and effective values are all masked.
- Activity log:
  - `src-tauri/src/mcp/activity.rs` keeps an in-memory ring of 200 entries: time, client name
    from the handshake, tool, ok, duration and error.
  - New commands `mcp_get_activity` and `mcp_clear_activity`.
  - A Settings → MCP → Activity table.
  - The `target: "mcp"` log line now includes the client name.
  - `call_tool` stops waiting when the client cancels the request.
- Sidecar bundling:
  - `scripts/build-mcp-sidecar.mjs` (`pnpm run build:mcp-sidecar`) builds
    `binaries/api-lab-mcp-<triple>[.exe]`. Universal macOS builds use `lipo`.
  - The overlay `src-tauri/tauri.sidecar.conf.json` adds `bundle.externalBin`. It is passed
    with `--config` only by `build:desktop:exe` and the release workflow, so `tauri dev` and
    `cargo test` don't need the binary.
  - Tauri copies the sidecar next to the app exe as `api-lab-mcp(.exe)`, which is the path the
    Settings snippet shows.

Verified live in a dev build, with no backend and signed out:
- All 13 tools are listed with the right `readOnlyHint`.
- Signed-in tools fail with "Not signed in…".
- `read_app_logs` returns real log lines.
- The Activity table shows each call.
- The copied sidecar answers `initialize` and `tools/list` over stdio.

Not yet verified: the signed-in tools against a real server. Their behaviour is covered by the
unit tests with fake data.

### Phase 2 outcome (2026-12-10)

Built:
- `utils/requestPipeline.ts`: one send pipeline for both protocols. It runs the pre-request
  chain, then collection/folder settings, the native call, the before-response chain and the
  post-response chain.
  - Small adapters (`httpProtocol`, `grpcProtocol`) hold the per-protocol differences.
  - `httpDraftFromConfig` and `grpcDraftFromConfig` rebuild the editors' start state from a saved
    config, so a saved endpoint is sent exactly as its open tab would send it.
- The editors now send through it: `HttpRequestEditor.handleSend` and the unary
  `GrpcRequestEditor.handleSend`.
  - Each now only maps the result into its own state; environment sync stays in the editor.
  - gRPC streaming still has its own path (Phase 5).
  - The editors' other state resets (conflict restore, cURL paste, Swagger sync) still parse
    config themselves.
- `utils/curlExport.ts`: renders cURL the way the native runner sends: query rows replace the
  URL query, JSON/form bodies get a Content-Type, files are referenced by name. Its output parses
  with `parseCurlCommand`.
- `utils/mcpExecTools.ts`:
  - Tools: `send_endpoint` (HTTP and unary gRPC, with one-off overrides), `send_http_request`,
    `send_grpc_request` (ad-hoc, optional `inherit_from` a collection/folder),
    `get_last_response`, `resolve_template`, `export_curl`, `grpc_discover_services`,
    `grpc_sample_payload`.
  - `send_grpc_endpoint` from §3.4 was folded into `send_endpoint` plus `send_grpc_request`.
- Behaviour shared with the UI:
  - Sends of saved endpoints show up in that endpoint's tab.
  - Variables set by `pm.environment.set` are saved to the environment unless
    `sync_environment: false`, and the cached variables are refreshed.
- Secret handling in results:
  - Values of sensitive or secret-named variables, including ones scripts set, are replaced
    with `[masked]` anywhere in the output.
  - Secret-named headers are `[redacted]`.
  - Response bodies are capped by `max_body_bytes`; binary bodies are described, not returned.
- `send_endpoint` refuses FIX endpoints and streaming gRPC methods.
- `timeout_ms` is capped at 55 s, below the bridge's 60 s.
- Ad-hoc tools work signed out when they need no server data (no environment or collection).
- `validateArguments` now checks nested object schemas, so a misspelled override is reported,
  not ignored.

Verified live in a dev build, signed out:
- All 21 tools are listed.
- `send_http_request` went through the native runner to a local echo server. The echo confirmed
  the query, body and headers. In the returned request `Authorization` is `[redacted]`, and the
  response's `set-cookie` is redacted.
- A closed port comes back as a status-0 response with the transport error, as in the UI.
- Reflection against a closed port reports the error.
- A misspelled nested argument is rejected.

Not yet verified live: saved-endpoint sends, environment sync and gRPC calls against a real API
server and gRPC server. They are covered by unit tests that run real script chains.

### Phase 3 outcome (2026-12-10)

Built:
- `src-tauri/src/mcp/gate.rs`: tier policy and approvals.
  - The webview puts each tool's tier in `_meta["api-lab/tier"]`. The host reads the tier from
    the catalog the app registered, never from the client.
  - Write and destructive tools are hidden from `tools/list` and refused until the user allows
    them. Both permissions are off by default and saved in `mcp-settings.json`.
  - Destructive calls wait for the user's answer in the app (`mcp://approval` →
    `mcp_resolve_approval`). No answer in 2 minutes, a closed window, or a client cancel counts as
    a refusal, and the prompt closes (`mcp://approval-closed`).
  - `mcp_confirm` lets a running write tool ask the same question. Syncs use it when their plan
    removes endpoints. It needs the delete permission and only works while that call is pending.
- `bridge.rs`:
  - A tool can ask for a longer wait with `_meta["api-lab/timeout_ms"]`, capped at 10 minutes.
    Syncs use 5 minutes.
  - Calls carry the client's name, so prompts can say who is asking.
- `McpApprovalPrompt.tsx` (mounted at the app root):
  - Lists queued calls oldest first, with a countdown.
  - Names the target through the tool's `describe` (e.g. `Delete folder "Auth" from Petstore`,
    with what goes with it).
  - Deny is the default button, and Escape denies.
- Settings → MCP → Permissions: "Allow write tools" and "Allow delete tools, with
  confirmation". The tool list marks tools that are off or ask first.
- `utils/mcpWriteTools.ts`, 16 tools:
  - `create_collection`, `update_collection`, `delete_collection`
  - `create_folder`, `update_folder`, `delete_folder`
  - `create_endpoint`, `update_endpoint`, `delete_endpoint`, `import_curl`
  - `create_environment`, `delete_environment`, `set_variable`, `delete_variable`
  - `sync_swagger_collection`, `sync_grpc_reflection_collection`
- How the write tools reuse the UI's code:
  - They use the UI's routes and builders: `validateCollectionName`, `defaultEndpointConfig`
    (moved out of the Sidebar), `httpConfigFromDraft` (now also the editor's `buildConfig`),
    `parseCurlCommand`, `duplicateEnvironment`, and the Swagger/reflection planners and
    executors.
  - Updated endpoints refresh their open tabs; deleted ones close them.
- Safety checks in the write tools:
  - `update_endpoint` sends the endpoint version and reports conflicts.
  - Writes are refused while the target's tab has unsaved edits, so they never discard work.
  - Endpoints cannot be added to Swagger or reflection folders.
  - Results pass through `redactForMcp`; variables come back through `describeVariable`
    (masked).
- Syncs:
  - They use the folder's saved source and spec authentication. `dry_run` defaults to true.
  - The plan summary counts endpoints in new and removed service folders too.
- `validateArguments` now accepts type arrays (`["string","null"]`) and `enum`.
- Changes to the plan's tool list:
  - `create_collection` takes a name and settings only. Spec-based collections are a
    `create_folder` with a source plus a sync.
  - `update_folder` and `delete_folder` take `collection_id` (there is no single-folder GET).
  - `delete_variable` has `scope: "local"` to clear only the caller's override.

Verified live in a dev build, signed out:
- With permissions off, 21 tools are listed, and write/delete calls are refused with a message
  pointing to Settings.
- Turning both checkboxes on saves them and lists all 37 tools at once. The syncs carry the
  5-minute timeout.
- `delete_endpoint` shows the prompt with the client name and countdown:
  - Deny → "declined".
  - Allow → the call reaches the webview.
  - A client's `notifications/cancelled` closes the prompt.
- Every case appears in the Activity table.

Not yet verified live: the write tools against a real server. The local server refused to start
with the example `ENV_ENCRYPTION_KEY` from `.env`. Their requests, payloads and sync plans are
covered by unit tests against an in-memory API.

Known limit: clients that cached `tools/list` see permission changes only after reconnecting
(no `tools/list_changed` notification yet; Phase 5).

### Phase 4 outcome (2026-12-15)

Built:
- `utils/workflowRunFinish.ts`: what happens after a run (environment sync of
  `pm.environment.set` values, saving the run to history), moved out of the editor's Run
  handler. The editor and `run_workflow` both call `finishWorkflowRun`, so a run from either
  side is synced and recorded the same way. Persistent workflow variables stay with the caller.
- `useWorkflowRunStore.startRun` takes an optional `runId`, so MCP can follow the run it started.
- `utils/mcpWorkflowTools.ts`, 12 tools (§3.6):
  - read: `list_workflows`, `get_workflow`, `validate_workflow`, `get_workflow_run`,
    `list_workflow_runs`
  - write: `create_workflow`, `update_workflow`, `duplicate_workflow`
  - execute: `run_workflow`, `stop_workflow_run`
  - destructive: `delete_workflow`, `clear_workflow_runs` (with `describe` for the prompt)
- `run_workflow`:
  - Starts the run through the run store with the native adapter, exactly like the Run button,
    so the run shows live on the canvas and the user can stop it there.
  - Runs the **saved** definition; a tab with unsaved edits is reported in `notes`.
  - `wait` (default true) up to `wait_ms` (default 5 min, max 9.5 min; the tool's timeout is
    10 min). A run not finished by then returns its live state; `wait: false` returns the
    `run_id` at once. `live` mode requires `wait: false`.
  - Result: status, assertion totals, every step in one line, failing steps with redacted
    request, response excerpt (`max_body_bytes`), failed assertions and logs. Values of
    sensitive environment variables are masked everywhere in it.
  - Persistent variable changes are reported (`persistent_updates`), not written: an execute
    tool does not change the workflow. Save them with `update_workflow`.
  - Refuses to start a second run of a running workflow (the store would abort the first).
- `validate_workflow` (`validateWorkflowDefinition`): node types, unique ids, labels, Loop
  parents, every edge through the canvas's `validateWorkflowConnection` (ports, duplicates,
  cycles), endpoint references against the workspace. Missing positions and edge ids are filled
  in with a warning. `create_workflow` and `update_workflow` validate first and save nothing
  when it fails.
- `update_workflow` sends the version (conflicts reported) and is refused while the tab has
  unsaved edits. Open editors pick up the saved change through the collab room
  (`notify_saved`), like a save by another user.

Tests: `workflowRunFinish.test.ts` (3) and `mcpWorkflowTools.test.ts` (10). The parity test
runs the same definition through `run_workflow` and through `executeWorkflow` the way the store
does for the editor, and compares status, assertions and every step. It also checks that an
echoed token is masked and that the run is saved with the workflow version and environment.

Not verified live: workflow runs against a real server (same blocker as Phase 3: the local
server needs a real `ENV_ENCRYPTION_KEY`). No Rust changes in this phase.

### Phase 5 outcome (2026-12-15)

Built (webview):
- `utils/mcpSessionTools.ts`, 9 tools (§3.5):
  - `grpc_stream_start` runs the endpoint through `runRequestPipeline` like the gRPC editor:
    pre-request scripts, inherited settings and auth, then, when the stream ends, post-response
    scripts and the environment sync. Streams skip Before Response, as in the editor (new
    `skipBeforeResponse` pipeline option). A blocking pre-request script is an error and nothing
    is sent. Optional `payload`, extra `metadata`, `timeout_ms` (default 60 s, max 1 h).
  - Messages (sent, received, closed) go into a ring buffer per stream (`EventBuffer`, 1000
    events). `grpc_stream_read` takes a `cursor` and waits up to `wait_ms` (max 50 s); dropped
    events are counted. `grpc_stream_send` substitutes `{{variables}}`. `grpc_stream_cancel`
    returns the final status, trailers, tests and logs. Closed streams are kept (last 20).
  - FIX tools use `fixSessionManager` keyed by endpoint, so a session started by an agent is
    the one the endpoint's FIX tab shows, and the other way round. `fix_connect` waits for
    logon; `fix_send` takes raw `35=D|…` or `msg_type` + `fields`, is checked with
    `validateFixDraft` (no admin messages) and needs `logged_on`; `fix_read_events` reads the
    transcript after a message-id cursor, oldest first, without heartbeats unless
    `include_admin`, with the last transport lines; `fix_disconnect` logs out.
  - `list_active_sessions` covers agent streams, the stream running in a gRPC tab, and FIX
    sessions.
  - Masking: sensitive environment values everywhere; FIX tags 554/925 and the native
    `sensitive_fields` in both `raw` and `fields`.
- `utils/mcpUiTools.ts`: `open_endpoint`, `open_workflow` (tier `ui`). They open the tab, bring
  the window forward, and refuse items of another workspace.
- `utils/mcpResources.ts`: the four resource templates of §3.8, read through the read tools (so
  the same redaction applies); `resources/list` lists the active workspace's tree, endpoints and
  workflows. Prompts `debug-failing-request` and `write-tests-for-endpoint`, with the endpoint
  attached as a resource when it can be read.
- `mcpTools.ts`: `dispatchMcpRequest` routes host calls by `kind` (tool, resources list/read,
  prompt). Workspace sync events for collections, folders, endpoints and workflows call
  `notifyMcpResourcesChanged` (debounced 1 s).
- Settings → MCP shows how many clients are connected.

Built (Rust host):
- The bridge carries a call `kind`; prompts and resource templates are registered with the tool
  catalog (`mcp_register_tools`). `resources/list`, `resources/read` and `prompts/get` go to the
  webview; templates and the prompt list are answered from the registry.
- `mcp/clients.rs` keeps the peers of initialized sessions. Changing permissions or
  re-registering tools sends `notifications/tools/list_changed`; `mcp_notify_resources_changed`
  sends `notifications/resources/list_changed`. Capabilities advertise both.

Tests: `mcpSessionTools.test.ts` (5: ring buffer, FIX masking and cursors, a full stream
start/read/wait/send/cancel cycle, a blocked pre-request script, FIX logon/order/read/logout),
`mcpResources.test.ts` (5: URIs, list/read, prompts, kind routing, UI tools). Rust: bridge call
kinds and extras, resources and prompts through the HTTP host, list-change notifications on a
connected SSE stream, and a check that the webview's shapes parse as rmcp types.

Not verified live: a real gRPC bidi server or FIX venue, and the signed-in server (same
`ENV_ENCRYPTION_KEY` blocker). The acceptance flow is covered by the fakes above.

Each phase ships on its own branch and PR with a version bump (`pnpm run version:sync`, plus
`Cargo.toml` workspace version), per AGENTS.md.

---

## 6. Testing
- **Rust**: `bridge.rs` correlation, timeout and cancel; `auth.rs` token and Origin checks;
  catalog serialization; sidecar framing. Tests use plain tokio and no Tauri
  (`cargo test -p api-lab-desktop --no-default-features`).
- **TS (vitest)**: each tool handler with fake `McpDeps`; arg validation; tier enforcement;
  redaction of sensitive variables and auth headers; truncation; `requestPipeline` parity
  tests (HTTP plus scripts plus inheritance), reusing the existing script and auth fixtures.
- **End to end**: a script drives the local endpoint with MCP Inspector or a raw JSON-RPC
  client (a Postman CLI collection of `initialize` → `tools/list` → `tools/call` requests
  works too) against a dev build with a seeded workspace.
- `pnpm run test:ts`, `pnpm run test:rust`, `pnpm run lint:design` before every PR.

---

## 7. Open decisions
1. **App must be running.** v1 only works while the desktop app is open and signed in.
   A tray / background mode, where closing the window keeps MCP alive, is a possible
   follow-up.
2. **Server-side MCP.** A remote MCP endpoint on `apps/server` (for CI or cloud agents) could
   cover CRUD but not native execution or scripts. It is out of scope here.
3. **Default port and multiple instances.** If the port is taken, try the next free one and
   record it in `mcp.json`.
4. **Write tools default.** The proposal is reads and execution on, writes off until the user
   opts in.
