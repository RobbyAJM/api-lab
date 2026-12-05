# Plan: Desktop observability (log file, error toasts, Diagnostics tab, DevTools)

Goal: make API Lab desktop debuggable. When anything goes wrong — a sync failure, a
crash, a broken render, a runner error, or something nobody predicted — we can find the
root cause from **one log file**, the **DevTools console**, and **one diagnostics paste**,
without reproducing it on a dev machine.

## 0. Requirements (agreed)

1. Every error is written to a **log file** stored outside the install folder.
2. Every error also appears in the **DevTools console**, including errors raised in Rust.
3. **DevTools** can be opened from a button and from Ctrl+Shift+I / F12. Nothing is hidden.
4. **Settings → Diagnostics** tab: log location, Open folder, Open DevTools, Copy diagnostics.
5. When an **API Lab server request returns a non-2xx status that the calling code does
   not handle**, an error toast with **Copy diagnostics** appears (see 2.4). It stays until the user clicks *Copy diagnostics* or
   the **X**. It never auto-dismisses.
6. The **ErrorBoundary crash screen** offers Copy diagnostics, Open logs and Reload.
7. The **Backend Server Unavailable** card offers Copy diagnostics and Open logs.

---

## 1. What we have today

| Piece | File | Problem |
|---|---|---|
| Rust logging | `src-tauri/Cargo.toml` has `tracing` + `tracing-subscriber` | **No subscriber is installed.** Existing `tracing::warn!` calls (e.g. updater init in `lib.rs`) go nowhere. |
| Server client | `src/api/client.ts` → `apiRequest` | Throws a plain `Error(message)`. Status, method, path, timing and request ID are lost. Nothing is logged. |
| Crash screen | `src/components/ErrorBoundary.tsx` | Shows the stack and Reload only. `console.error` only, invisible in release builds. |
| Toasts | none globally (only local to `WorkflowEditorView.tsx`) | No app-wide place to surface errors. |
| Query errors | `QueryClient` in `src/main.tsx` | No global `onError`. |
| DevTools | `tauri` built without the `devtools` feature | Cannot be opened in release builds. |
| Settings | `SettingsView.tsx` sections: profile, appearance, general, shortcuts, update | Nowhere to find logs or debug tools. |

---

## 2. Decisions

### 2.1 Log location
Tauri `app_log_dir()`, derived from the identifier `com.apilab.desktop`:

| OS | Path |
|---|---|
| Windows | `%LOCALAPPDATA%\com.apilab.desktop\logs\` |
| macOS | `~/Library/Logs/com.apilab.desktop/` |
| Linux | `~/.local/share/com.apilab.desktop/logs/` |

Not the install folder: it may be under `Program Files` (not writable without admin), and
the updater replaces it, wiping exactly the logs from before an update.

### 2.2 File format and retention
- One file per day, `api-lab.YYYY-MM-DD.log` (`tracing-appender`, `Rotation::DAILY`).
- Keep the 14 newest files (`max_log_files(14)`).
- Plain text, one event per line, UTC timestamps, no ANSI colors:
  `2026-12-05T08:14:02.311Z ERROR source=web scope=api msg="request failed" method=POST path=/api/v1/collections status=500 duration_ms=412 request_id=7c1e…`
- Non-blocking writer; the `WorkerGuard` lives in Tauri managed state so the buffer is
  flushed on exit.

### 2.3 Levels
- Default `INFO`: errors, warnings, lifecycle, one line per failed server call.
- A **Verbose logging** switch in Diagnostics changes to `DEBUG` at runtime
  (`tracing_subscriber::reload`) and is persisted. It also logs successful server calls
  (method, path, status, duration).

### 2.4 Which errors show a toast
| Error | Log + console | Toast with Copy diagnostics |
|---|---|---|
| API Lab server request returns non-2xx and **nothing handles it**: a failed query, a mutation without its own `onError`, an unhandled rejection, or a caller with nowhere to show it that calls `notifyApiError` | yes | **yes** |
| Non-2xx the caller handles (its own `onError`, a `try/catch` that recovers or shows the error inline, or `meta: { errorToast: false }`) | yes | no |
| `401 Unauthorized` (missing or expired session; the login flow handles it) | yes | no |
| API Lab server unreachable (fetch throws) | yes | no, the existing *Backend Server Unavailable* card shows it, and gets the button instead |
| Requests marked `silent` (health-check fallbacks, expected probes) | yes, at `DEBUG` | no |
| React render crash | yes | no, the crash screen shows it, with the button |
| Uncaught error / unhandled rejection / `console.error` (other than an unhandled server `ApiError`) | yes | no (too noisy; it's in the log and console) |
| Rust command error or panic | yes | no |
| **The user's own request** in the HTTP/gRPC/FIX runner returns 4xx/5xx | no | **no**. That is the API the user is testing; the response pane already shows it. |
| Runner transport failure (DNS, TLS, refused) | yes | no, shown in the response pane |

### 2.5 Never written to the log, console forwarding or diagnostics
API Lab holds users' credentials. One tested module per side (`redact.rs`, `redact.ts`):
- No request/response **bodies** and no **header values** for runner calls. Log method,
  scheme+host+path, status, duration and byte sizes only.
- Header names `authorization`, `proxy-authorization`, `cookie`, `set-cookie`,
  `x-api-key`, and any containing `token|secret|key|auth|session` → `[redacted]`.
- Query parameters named like `token|key|secret|password|signature|auth|code` → `[redacted]`.
- Free text: `Bearer <x>` and JWT-shaped strings (`eyJ….….…`) → `[redacted]`.
- Environment variable values never; names only.
- Server error bodies: only the `error` message field, truncated to 500 characters.

---

## 3. Phases

### Phase 1 — Rust logging core (`src-tauri/src/logging.rs`)
- `init_logging(dir: &Path, verbose: bool) -> Result<LoggingHandle, LoggingError>`
  (`thiserror`). Layers:
  1. file layer (non-blocking, daily rolling),
  2. stderr layer in debug builds,
  Both file and stderr writers pass every formatted line through `redact_text`
  (`RedactingMakeWriter`), so a careless Rust log call cannot leak a credential.
  3. **webview forwarding layer**: every event that passes the level filter (`INFO`+, or
     `DEBUG`+ when verbose) is emitted as a Tauri event `log://entry { level, target, message, fields }` so
     the frontend can print it in the DevTools console (§Phase 2). Events from
     `target = "web"` are skipped to avoid echoing frontend logs back.
  4. reload handle for the level filter.
- Called first thing in `.setup()` in `lib.rs`. If it fails, fall back to stderr only and
  never block startup.
- Startup banner: app version, OS + version, arch, WebView2 version, log level, server URL
  (redacted), install path.
- `std::panic::set_hook`: log message and location at `ERROR`, then call the previous hook.
- Instrument `http_runner.rs`, `grpc_runner.rs`, `fix_runner.rs` and each Tauri command:
  command name, target host, outcome, duration, error chain (`{error:#}`). Bodies and
  headers are skipped per §2.5.
- Commands:
  | Command | Purpose |
  |---|---|
  | `log_frontend(entries: Vec<FrontendLogEntry>)` | Batched writes from the web side (`target = "web"`). |
  | `get_log_info() -> LogInfo` | `{ dir, current_file, files: [{ name, size_bytes }] }` |
  | `open_log_dir()` | Opens the folder from Rust via `tauri_plugin_opener::open_path`, so the capability file needs no broad `opener:allow-open-path` scope. |
  | `set_verbose_logging(enabled: bool)` | Swaps the level filter, persists the choice. |
  | `read_log_tail(lines: u16) -> Vec<String>` | Capped at 200 lines, used by diagnostics. |
  | `get_system_info() -> SystemInfo` | OS family, arch, app/Tauri/WebView2 versions, exe path. |
- Pure, unit-tested helpers: `redact_url`, `redact_header`, `redact_text`,
  `format_error_chain`, `format_frontend_entry`, `tail_lines`.

### Phase 2 — Frontend logger (`src/utils/logger.ts`)
- API: `logger.error | warn | info | debug(scope, message, fields?)`.
- **Two outputs for every entry:**
  1. **DevTools console**: through the *original* `console.*` functions, captured before
     patching. Errors are passed as real `Error` objects so the console shows clickable
     stacks. Format: `[api-lab:<scope>] message {fields}`.
  2. **Log file**: buffered, flushed via `invoke('log_frontend')` every 1 s, immediately on
     `error`, and on `beforeunload`. Console-only in the non-Tauri web build.
- **Rust → console**: `listen('log://entry')` prints Rust warnings and errors with a
  `[api-lab:rust:<target>]` prefix. They are already in the file, so they are not sent back.
- `console.error` / `console.warn` patch: also forwards to the log file (re-entrancy guard,
  so the logger's own console output is not forwarded twice). This catches React and
  library warnings we didn't anticipate.
- `serializeError(unknown)`: name, message, stack (trimmed), `cause` chain, and `ApiError`
  fields. Pure, tested.
- Rate limit: same scope+message more than 20 times per minute collapses into one
  `repeated N times` line so a render loop can't fill the disk or the console.
- Capture points:
  | Source | Where | Scope |
  |---|---|---|
  | Uncaught errors | `window` `error` listener in `main.tsx` | `window` |
  | Unhandled promise rejections | `window` `unhandledrejection` listener | `promise` |
  | React render crashes | `ErrorBoundary.componentDidCatch` (+ component stack) | `react` |
  | Queries and mutations | `QueryCache({ onError })` / `MutationCache({ onError })` in `main.tsx` | `query` |
  | Server API calls | `api/client.ts` (Phase 3) | `api` |
  | Native runner calls | `api/native.ts`: command, duration, error | `native` |
  | Health check / server config | `utils/serverConfig.ts` | `server` |
  | Realtime sync | `useWorkspaceSync.ts`, `useWorkflowCollab.ts`: connect, close codes, reconnect attempts | `sync` |
  | Updater | `UpdateSettingsTab.tsx`: check, download, install failures | `update` |
  | Anything else | `console.error` / `console.warn` patch | `console` |

### Phase 3 — `ApiError` and server request logging (`src/api/client.ts`)
- New `ApiError extends Error` with `method`, `path` (query redacted), `status`,
  `statusText`, `serverMessage`, `requestId` (from the `x-request-id` response header when
  present), `durationMs`, `timestamp`. `instanceof Error` still holds, so existing
  `err.message` callers keep working.
- `apiRequest` measures duration, throws `ApiError` on non-2xx, and on network failure
  throws an `ApiError` with `status: 0` and the original error as `cause`.
- Every failure → `logger.error('api', …)`. Successes → `logger.debug` (verbose only).
- New option `apiRequest(path, { silent: true })`: still logged (at `DEBUG`), no toast.
- `apiRequest` itself never toasts; `ApiError.silent` records the option. The toast is
  raised by `notifyApiError` (gated by `shouldToastApiError`: HTTP, not silent, not 401;
  deduplicated per error) from `QueryCache.onError`, `MutationCache.onError` when the
  mutation has no `onError`, and `unhandledrejection`. Handled failures are only logged.
  Expected empty states return 2xx (e.g. `GET /endpoints/{id}/saved-response` returns
  `200 null` when nothing is saved).

### Phase 4 — Persistent error toasts
- Store `src/store/useErrorToastStore.ts` (Zustand) with pure reducer helpers in
  `src/utils/errorToasts.ts`:
  - `addToast(state, toast)` with **grouping**: same `method + path + status` within 10 s
    bumps a count (`×3`) and the timestamp on the existing toast instead of stacking a new one.
  - `dismissToast(state, id)`.
  - At most **3 visible**. Older ones collapse into a `+N more errors` row that expands.
- **No timer.** A toast only leaves when the user clicks **Copy diagnostics** (copies, then
  dismisses, then shows a brief "Diagnostics copied" confirmation that fades by itself) or **X**.
- Component `src/components/common/ErrorToastStack.tsx`, mounted once in `App.tsx`,
  bottom-right above the status bar, `role="alert"`, `aria-live="assertive"`:
  ```
  ┌──────────────────────────────────────────────────────────────┐
  │ ⚠ Request failed · 500                                     ✕ │
  │ POST /api/v1/collections                                     │
  │ "duplicate key value violates unique constraint"   08:14:02  │
  │                                       [ Copy diagnostics ]   │
  └──────────────────────────────────────────────────────────────┘
  ```
  Dense row, 1px hairline border, rose accent icon only (no gray text on colored grounds,
  no thick side border), per DESIGN.md.
- Keyboard: `Esc` dismisses the focused toast. The X has `aria-label="Dismiss"`.

### Phase 5 — Diagnostics report (`src/utils/diagnostics.ts`)
- Pure builder `buildDiagnosticsReport(input: DiagnosticsInput): string`, plus
  `collectDiagnosticsInput(trigger?)`, which gathers the data (store state, `get_system_info`,
  `get_log_info`, `read_log_tail(200)`), and `copyDiagnostics(trigger?)`, which builds,
  redacts and writes to the clipboard.
- `trigger` describes what caused the copy and goes at the top of the report:
  - toast → the `ApiError` (method, path, status, server message, request ID, duration,
    timestamp, repeat count),
  - crash screen → error name, message, stack, React component stack,
  - server card → the last health-check error,
  - Settings → none.
- Report (Markdown, pastes cleanly into GitHub issues and chat):
  ```
  ## API Lab diagnostics — 2026-12-05T08:14:05Z
  ### Trigger
  POST /api/v1/collections → 500 Internal Server Error (412 ms, request 7c1e…, ×3)
  "duplicate key value violates unique constraint"
  ### App
  client 0.1.197 · server 0.1.197 · verbose off
  ### System
  Windows 11 Pro 26300 · x64 · WebView2 131.0 · en-US · UTC+07:00 · 150% scale
  ### Server
  https://api-lab.nt-lab.dxtr.asia · health OK 08:13:40 · websocket connected
  ### Session
  signed in · user 4f2a… · workspace 91c0… · 7 tabs open · route: collections
  ### Recent errors (last 20 ERROR/WARN lines)
  …
  ### Logs
  C:\Users\…\AppData\Local\com.apilab.desktop\logs\api-lab.2026-12-05.log
  ```
- Must work when React is dead (crash screen): it only touches the Zustand stores'
  `getState()` and `invoke`, never hooks. Every section is optional, so a missing piece
  prints `unavailable` instead of throwing.
- No email addresses, tokens, request bodies or header values. The whole string passes
  through `redact.ts` again before it is copied.
- Clipboard: `navigator.clipboard.writeText`, with a fallback to a hidden textarea plus
  `document.execCommand('copy')`.

### Phase 6 — ErrorBoundary crash screen (`src/components/ErrorBoundary.tsx`)
- `componentDidCatch`: `logger.error('react', …)` with the error and component stack, and
  an immediate flush (the app may be about to be reloaded).
- Crash screen actions: **Copy diagnostics** (primary), **Open logs**, **Reload application**.
  Stack shown in a viewer that scrolls as a whole. No per-line `overflow-x-auto`.
- The screen keeps no dependency on providers inside the boundary (QueryClient, router),
  so it renders even when they are what crashed.
- Also wrap each workbench pane in a smaller `PaneErrorBoundary` with the same actions, so
  one broken panel doesn't take down the whole window. *(Optional, can ship separately.)*

### Phase 7 — Backend Server Unavailable card
- Add **Copy diagnostics** and **Open logs** next to *Refresh Connection*.
- The diagnostics trigger is the last health-check failure.

### Phase 8 — DevTools
- `Cargo.toml`: `tauri = { version = "2", optional = true, features = ["devtools"] }`.
- Command `open_devtools(window: tauri::WebviewWindow)` → `window.open_devtools()`.
- **Ctrl+Shift+I** and **F12** in the global keydown handler, plus an entry in `SHORTCUTS`
  (`utils/shortcuts.ts`, category `General`) so it shows in the Shortcuts tab and the help modal.
- Chromium keeps console messages logged before DevTools opens, so nothing is replayed
  (replaying would print every entry twice). Rust entries written before the page loaded
  (the startup banner) are only in the file; `window.__apiLab` exposes console helpers:
  `recentLogs()`, `logTail(n)`, `copyDiagnostics()`, `setVerboseLogging(bool)`.

### Phase 9 — Settings → "Diagnostics" tab
- `AppSettingsTab` gains `'diagnostics'`. New `SECTIONS` entry: label *Diagnostics*, icon
  `Bug`, description *Logs and developer tools for troubleshooting.* Rendered by
  `components/settings/DiagnosticsSettingsTab.tsx`.
  ```
  LOG FILES
  Location   C:\Users\…\AppData\Local\com.apilab.desktop\logs     [Copy path] [Open folder]
  Current    api-lab.2026-12-05.log · 184 KB · 9 files kept (max 14)
  Verbose    [ ] Include debug-level detail (turn on while reproducing an issue)

  DEVELOPER TOOLS
  Inspector  Open the WebView inspector · Ctrl+Shift+I                      [Open DevTools]

  DIAGNOSTICS
  Report     App, system, server and recent errors as text for bug reports  [Copy diagnostics]
             ┌ preview (monospace, scrolls at viewer level) ───────────────┐
  ```

### Phase 10 — Better network errors (follow-up, independent)
- Run the health check (and optionally all `apiRequest` calls) through a Rust `reqwest`
  command that returns a typed error kind: `dns | connect | tls | timeout | http(status) |
  other` with its source chain. Shown on the server-unavailable card instead of
  "Failed to fetch", and logged.

### Phase 11 — Server request IDs (optional, `apps/server`)
- `tower-http` `SetRequestIdLayer` + `PropagateRequestIdLayer` for `x-request-id`, included
  in server log spans. The desktop already records it (Phase 3), so one ID links a toast,
  a desktop log line and a server log line.

---

## 4. Files

| New | Changed |
|---|---|
| `src-tauri/src/logging.rs`, `src-tauri/src/redact.rs` | `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml` (`tracing-appender`, `devtools`) |
| `src/utils/logger.ts`, `src/utils/redact.ts` | `src/main.tsx` (listeners, `QueryCache`/`MutationCache`) |
| `src/utils/errorToasts.ts`, `src/store/useErrorToastStore.ts` | `src/api/client.ts` (`ApiError`, logging, toasts) |
| `src/components/common/ErrorToastStack.tsx` | `src/api/native.ts`, `src/utils/serverConfig.ts` |
| `src/utils/diagnostics.ts` | `src/components/ErrorBoundary.tsx` |
| `src/components/settings/DiagnosticsSettingsTab.tsx` | `src/components/settings/SettingsView.tsx`, `src/store/useAppStore.ts` |
| | `src/utils/shortcuts.ts`, `src/App.tsx` (mount toast stack, server card buttons) |
| | `src/hooks/useWorkspaceSync.ts`, `src/hooks/useWorkflowCollab.ts`, `UpdateSettingsTab.tsx` |

## 5. Tests

- **Rust** (`pnpm run test:rust`):
  - redaction tables (headers, URLs, Bearer/JWT text);
  - `format_error_chain` with nested sources;
  - `format_frontend_entry` output line;
  - `tail_lines` on a temp file;
  - `get_log_info` on a temp dir;
  - the forwarding layer skips `target = "web"`.
- **TS** (`pnpm run test:ts`):
  - `redact.ts`;
  - `serializeError` (cause chains, non-Error throwables);
  - logger: batching, immediate flush on error, rate-limit collapse, console output via the
    original functions with no double forwarding;
  - `apiRequest`: `ApiError` fields on 500 / 404 / network failure, `silent` skips the toast,
    success logs only when verbose (mocked `fetch`);
  - toast reducers: grouping within 10 s, max 3 visible + overflow, dismiss, no auto-expiry;
  - `buildDiagnosticsReport` snapshots for each trigger type, and with missing sections;
  - `copyDiagnostics` dismisses the originating toast.
- `pnpm run lint:design` for the toast, crash screen and Diagnostics tab.
- Release-build manual check: log file at the documented path; a forced 500 shows a toast
  that survives 5+ minutes and clears only via Copy or X; a thrown render error shows the
  crash screen and its Copy works; a Rust error shows in the DevTools console; the pasted
  report contains no tokens.

## 6. Delivery
- Suggested PR order: 1 → 2 → 3 → 4+5 → 6+7 → 8+9. Phases 10 and 11 are separate PRs.
- Bump the client version (`tauri.conf.json` via `pnpm run version:sync`) with each PR,
  and the server version when Phase 11 lands, per AGENTS.md.
- Enabling `devtools` adds a little to the binary size; acceptable for a developer tool.
