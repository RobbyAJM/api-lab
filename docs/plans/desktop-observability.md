# Plan: Desktop observability (log file, Diagnostics tab, DevTools)

Goal: when something goes wrong in API Lab desktop — a sync failure, a crash, a broken
render, a gRPC/FIX runner error, something we haven't predicted — we can find the root
cause from **one log file** plus **one diagnostics paste**, without reproducing it on a
dev machine.

---

## 1. What we have today

| Piece | State | Problem |
|---|---|---|
| Rust logging | `tracing` + `tracing-subscriber` are dependencies of `src-tauri` | **No subscriber is ever installed**, so existing `tracing::warn!` calls (e.g. updater init in `lib.rs`) go nowhere. |
| Frontend errors | `ErrorBoundary.tsx`, a few `console.error` calls | Only visible in a console nobody can open in release builds. |
| Network errors | `fetch` in `api/client.ts`, `utils/serverConfig.ts` | WebView `fetch` reports `TypeError: Failed to fetch` for DNS, TLS, refused, CORS and proxy failures alike. |
| DevTools | `tauri` built without the `devtools` feature | Inspector cannot be opened in release builds at all. |
| Settings | `SettingsView.tsx` sections: profile, appearance, general, shortcuts, update | No place to find logs or debug tooling. |

## 2. Decisions

### Log location
Tauri's `app_log_dir()`, resolved from the bundle identifier `com.apilab.desktop`:

| OS | Path |
|---|---|
| Windows | `%LOCALAPPDATA%\com.apilab.desktop\logs\` |
| macOS | `~/Library/Logs/com.apilab.desktop/` |
| Linux | `~/.local/share/com.apilab.desktop/logs/` |

Not the install folder: it can be under `Program Files` (not writable without admin), and
the updater replaces it on every release — logs from before the update would be lost,
which is exactly when we need them.

### File format and retention
- One file per day: `api-lab.YYYY-MM-DD.log` (`tracing-appender`, `Rotation::DAILY`).
- Keep the **14** most recent files (`max_log_files(14)`), so the folder self-cleans.
- Plain text, one event per line, no ANSI colors, UTC timestamps:
  `2026-12-05T08:14:02.311Z ERROR source=web scope=sync msg="websocket closed" code=1006 attempt=3`
  Readable when a user opens it in Notepad, still greppable.
- Non-blocking writer (`tracing_appender::non_blocking`); the `WorkerGuard` lives in Tauri
  managed state so buffered lines are flushed on exit.

### Levels
- Default `INFO` (errors, warnings, lifecycle, one line per sync/server call).
- **Verbose logging** toggle in the Diagnostics tab switches to `DEBUG` at runtime
  (`tracing_subscriber::reload`), persisted so it survives restart. Intended to be turned
  on while reproducing a problem, then off again.

### What is never written
API Lab holds users' credentials, so redaction is a hard rule, enforced in one tested
module on each side (`redact.rs`, `redact.ts`):
- No request/response **bodies** and no **header values** for user API calls (HTTP, gRPC,
  FIX runners). Log method, scheme+host+path, status/code, duration, byte sizes only.
- Header names `authorization`, `proxy-authorization`, `cookie`, `set-cookie`,
  `x-api-key`, and any containing `token|secret|key|auth|session` → `[redacted]`.
- Query parameters whose name matches `token|key|secret|password|signature|auth|code` →
  `[redacted]`.
- Free-text values: `Bearer <x>` and JWT-shaped strings (`eyJ…\.…\.…`) → `[redacted]`.
- Environment variable values are never logged; names only.

## 3. Implementation phases

### Phase 1 — Rust logging core (`apps/desktop/src-tauri/src/logging.rs`)
- `init_logging(dir: &Path, verbose: bool) -> Result<LoggingHandle, LoggingError>`:
  file layer + stderr layer (debug builds only) + reload handle for the level filter.
- Called at the top of `.setup()` in `lib.rs`; failure falls back to stderr only and
  never blocks startup.
- Startup banner line: app version, OS + version, arch, WebView2 version, log level,
  configured server URL (redacted), install path.
- `std::panic::set_hook` → log panic message + location at `ERROR` before the default hook.
- Add `#[tracing::instrument(skip(...))]`/explicit events to existing commands in
  `http_runner.rs`, `grpc_runner.rs`, `fix_runner.rs`: command name, target host, outcome,
  duration, error chain (`{error:#}` with sources). Bodies/headers skipped per §2.
- Tauri commands:
  - `log_frontend(entries: Vec<FrontendLogEntry>)` — batched writes from the web side.
  - `get_log_info() -> LogInfo { dir, current_file, files: Vec<{name, size_bytes}> }`
  - `open_log_dir()` — opens the folder from Rust (`tauri_plugin_opener::open_path`), so
    the capability file does not need a broad `opener:allow-open-path` scope.
  - `set_verbose_logging(enabled: bool)`
  - `read_log_tail(lines: u16) -> Vec<String>` — capped at 200, for diagnostics.
- Pure, unit-tested helpers: `redact_url`, `redact_header`, `redact_text`,
  `format_error_chain`, `prune_old_logs` (if `max_log_files` is insufficient).

### Phase 2 — Frontend logger (`apps/desktop/src/utils/logger.ts`)
- API: `logger.error|warn|info|debug(scope, message, fields?)`.
- Buffers entries, flushes via `invoke('log_frontend')` every 1 s or immediately on
  `error`; flushes on `beforeunload`. Mirrors to `console` too. In the non-Tauri web
  build it is console-only.
- `serializeError(unknown)`: name, message, stack (trimmed), `cause` chain, and
  `ApiError` fields (status, code) — pure + tested.
- Capture points (each one line, all go through `logger`):
  | Source | Where |
  |---|---|
  | Uncaught errors | `window.addEventListener('error')` in `main.tsx` |
  | Unhandled promise rejections | `window.addEventListener('unhandledrejection')` |
  | React render crashes | `ErrorBoundary.componentDidCatch` (+ component stack) |
  | All queries/mutations | `QueryCache({ onError })` / `MutationCache({ onError })` in `main.tsx` |
  | Server API calls | `api/client.ts`: method, redacted URL, status, duration, `x-request-id` |
  | Native runner calls | `api/native.ts`: command, duration, error |
  | Health check / server config | `utils/serverConfig.ts` |
  | Realtime sync | `useWorkspaceSync.ts`, `useWorkflowCollab.ts`: connect/close codes/reconnect attempts |
  | Updater | `UpdateSettingsTab.tsx` check/download/install failures |
  | Everything else | patch `console.error` / `console.warn` to also forward to `logger` (with a re-entrancy guard) — catches React and library warnings we didn't anticipate |
- Rate limit: identical message+scope repeated > 20×/min is collapsed into one
  `repeated N times` line so a render loop can't fill the disk.

### Phase 3 — DevTools
- `Cargo.toml`: `tauri = { version = "2", features = ["devtools"] }`.
- Command `open_devtools(window: WebviewWindow)` → `window.open_devtools()`.
- Shortcut **Ctrl+Shift+I** (also **F12**), registered in the app's keydown handler and
  listed in `SHORTCUTS` (`utils/shortcuts.ts`, category `General`) so it appears in the
  Shortcuts tab and help modal. Not hidden.
- Button in the Diagnostics tab (Phase 4).

### Phase 4 — Settings → "Diagnostics" tab
- `AppSettingsTab` gains `'diagnostics'`; new `SECTIONS` entry
  (label *Diagnostics*, icon `Bug`, description *Logs and developer tools for
  troubleshooting.*), rendered by `components/settings/DiagnosticsSettingsTab.tsx`.
- Layout (dense rows, 1px hairlines per DESIGN.md):
  ```
  LOG FILES
  Location   C:\Users\…\AppData\Local\com.apilab.desktop\logs   [Copy path] [Open folder]
  Current    api-lab.2026-12-05.log · 184 KB · 9 files kept (max 14)
  Verbose    [ ] Include debug-level detail (turn on while reproducing an issue)

  DEVELOPER TOOLS
  Inspector  Open the WebView inspector (Ctrl+Shift+I)                     [Open DevTools]

  DIAGNOSTICS
  Report     App, OS, server and recent errors as text for bug reports     [Copy diagnostics]
             ┌ preview (monospace, scrolls at viewer level) ──────────────┐
  ```
- "Open folder" also reachable from the Backend Server Unavailable card (link
  *Open logs*), and that card shows the last logged error detail instead of only
  "Failed to fetch".

### Phase 5 — Copy diagnostics
- Pure builder `buildDiagnosticsReport(input): string` in `utils/diagnostics.ts`, input
  collected by a hook (`useDiagnosticsInput`). Sections:
  1. App: client version, server version, build channel, verbose on/off.
  2. Environment: OS, arch, WebView2 version, locale, timezone, screen scale.
  3. Server: configured URL, last health check result + timestamp + error, websocket state.
  4. Session: signed in yes/no, user id (no email), workspace id, open tab count.
  5. Recent errors: last 20 `ERROR`/`WARN` lines from `read_log_tail`.
  6. Log location path.
- Output is Markdown fenced text so it pastes cleanly into GitHub issues / chat.
- Everything passes through redaction again before copying.

### Phase 6 — Better network errors (follow-up, independent)
- Route the health check (and optionally all `api/client.ts` calls) through a Rust
  command using `reqwest`, returning a typed error: `dns | connect | tls | timeout | http
  (status) | other` plus the source chain. Shown on the server-unavailable card and logged.

### Phase 7 — Server correlation (optional)
- `apps/server`: `tower-http` `SetRequestIdLayer` + `PropagateRequestIdLayer` for
  `x-request-id`, and include it in server logs. The desktop logs it per call (Phase 2),
  so one id links a desktop log line to the server log line.

## 4. Tests
- Rust (`cargo test -p` desktop crate): redaction tables, error-chain formatting,
  log-dir pruning, `LogInfo` from a temp dir, frontend entry → line formatting.
- TS (`pnpm run test:ts`): `serializeError`, `redact.ts`, rate-limit collapse,
  `buildDiagnosticsReport` snapshot with fixed input, logger flush/batching with a fake
  `invoke`.
- `pnpm run lint:design` for the new tab.
- Manual check on a release build: log file appears at the documented path, panic is
  logged, DevTools opens via button and shortcut, diagnostics paste contains no tokens.

## 5. Release notes
- Bump client version (`tauri.conf.json` via `pnpm run version:sync`) and server version
  if Phase 7 lands, per AGENTS.md.
- Enabling `devtools` slightly increases binary size; acceptable for a developer tool.
