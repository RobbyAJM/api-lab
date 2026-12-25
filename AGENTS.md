# Agent Instructions: API Lab

## Overview

API Lab is a high-density, keyboard-driven API & gRPC workbench desktop app built with **Tauri v2**, **React 18**, and **Rust**.

Monorepo layout:
- `apps/desktop`: Tauri v2 frontend (React 18, TypeScript, Tailwind CSS, Zustand, TanStack Query).
- `apps/desktop/src-tauri`: Native Rust desktop runner (HTTP & gRPC invocation via direct socket/TLS).
- `apps/server`: Axum + SQLx API server syncing workspaces and collections.
- `packages/rust-core`: Shared Rust types and domain logic.
- `packages/app-logic`: UI logic (cURL import/export, FIX, OpenAPI/gRPC spec sync) in Rust, compiled to WebAssembly and called synchronously from TypeScript through thin wrappers in `apps/desktop/src/utils`. Tests for that logic live in Rust; TypeScript tests cover only the glue.
- `packages/grpc-client`: Native Tonic gRPC client runner.
- `packages/api-types`: Generated / shared TypeScript interfaces.

---

## Language Priority: Rust First

Rust is the preferred language of this repository. When you implement a feature or fix a bug, write the logic in Rust unless it cannot reasonably live there.

- **Where it goes:**
  - UI logic (parsing, formatting, validation, planning, data transforms): `packages/app-logic`, called from TypeScript through a thin wrapper in `apps/desktop/src/utils`.
  - Networking, protocols, files and other native work: `apps/desktop/src-tauri` or the matching `packages/*` crate.
  - Types and domain logic shared by the client and server: `packages/rust-core`.
  - API and persistence: `apps/server`.
- **TypeScript is for:** React components and hooks, Zustand / TanStack Query state, browser and Tauri APIs, running user scripts (JavaScript), and the thin wrappers around Rust.
- **Fixing existing TypeScript:** fix a small bug where it is. When a fix or feature adds or substantially rewrites logic, move that logic to Rust, with its tests, instead of growing the TypeScript. Do not port unrelated code in the same change.
- **When you choose TypeScript for new logic**, say why in the summary of your change.

---

## Required Skills in this Codebase

Vendored skills live under `.opencode/skills/`:

### 1. Codebase Memory (`codebase-memory-mcp`)
- **Location:** `.opencode/skills/codebase-memory/SKILL.md`
- **When to use:** Structural code discovery, call hierarchies, function dependencies, impact analysis.
- **Rules:**
  - Prefer MCP graph tools (`search_graph`, `trace_path`, `get_code_snippet`, `query_graph`) over raw grep/glob for code architecture.
  - Project identifier for this repo is `C-Users-Robby-Alvian-Jaya-research-api-lab`.
  - Always verify candidate paths with `check_index_coverage`.

### 2. Rust Skills (`@rust-skills`)
- **Location:** `.opencode/skills/rust-skills/`
- **When to use:** Authoring, reviewing, or refactoring Rust code (`apps/server`, `apps/desktop/src-tauri`, `packages/*`).
- **Core Guidelines:**
  - **Ownership:** Prefer borrowing (`&T`, `&str`, `&[T]`) over `.clone()`. Use `Arc<T>` for cross-thread shared state.
  - **Error Handling:** Use `thiserror` in packages/libraries; `anyhow` in applications. Never `.unwrap()` in production paths.
  - **Async:** Never hold `Mutex` guards across `.await`. Use `tokio::select!` cancellation-safe futures.
  - **API Design:** Use `#[must_use]` on fallible or builder methods. Implement `From<T>` rather than `Into<U>`.

### 3. Impeccable (`@impeccable`)
- **Location:** `.opencode/skills/impeccable/`
- **When to use:** UI/UX design, frontend components, styling, polish, audits.
- **Contracts:**
  - `PRODUCT.md`: Durable product purpose, platform (`web`), target users, and constraints.
  - `DESIGN.md`: Visual system tokens (mineral dark surfaces, electric cobalt CTA, semantic method colors, 1px hairlines).
- **Quality Floor:**
  - **Refuse AI Slop:** No thick side-tab borders (`border-l-4`), no nested cards inside cards, no floating rounded-xl bubbles, no decorative gradients, no gray text on colored grounds.
  - **Density:** High information density, flush edge-to-edge tabs, single-row monolithic command bars.
  - **Scrollbars:** Code line containers must NOT have `overflow-x-auto` per line; scroll at viewer level.
  - **Linter:** Run `pnpm run lint:design` to verify with 61 deterministic rules.

---

## Development & Testing

- Ensure every implemented or modified function is independently testable without launching the app. Refactor into standalone functions when necessary.
- Run relevant tests and verify the changes work correctly.
- **You decide the version change, on every commit.** Whenever you commit, determine whether the change is **major**, **minor**, **patch** or **none**, using the tables in "Versioning" in `CONTRIBUTING.md`. Decide it yourself from what the change does; do not leave it to the user. Then:
  - Record it in the commit type, which decides the next version: `!` for major (`feat!: …`), `feat` for minor, `fix` / `perf` / `revert` for patch, any other type for none.
  - For a major change, put `!` on the commit **and** the PR title, and say in the commit body what stops working and what to do about it.
  - Tell the user which one you chose, and why, in your summary.
- **Keep the client and server versions in sync.** The desktop app, the server and every crate share one version: `[workspace.package] version` in the root `Cargo.toml`, with `Cargo.lock` updated in the same commit. Never set a version anywhere else, such as `tauri.conf.json`.
- **A new version on `main` publishes a release**, so change the number only when preparing one, not in a feature or fix. Run `pnpm release:prepare` with the largest change since the last release; you determine that too (see "Releasing" in `CONTRIBUTING.md`).

---

## Database Migrations

Migrations live in the root `migrations/` directory and are embedded by `sqlx::migrate!("../../migrations")`.

- **File name:** `YYYYMMDDHHMMSS_snake_case_description.sql` (14-digit UTC timestamp: year, month, day, hour, minute, second), e.g. `20261207042512_user_two_factor.sql`.
- **Version must be unique.** sqlx tracks applied migrations by the numeric prefix only: two files sharing a prefix make one of them silently look "already applied", which breaks compile-time `sqlx::query!` checks and server startup (checksum mismatch).
- **Pick the version from the current time** (`date -u +%Y%m%d%H%M%S`), never by incrementing the last file by hand, and make sure it is greater than every existing version. After rebasing or merging `main`, run `ls migrations` again and rename yours if another branch took the same or a later version.
- **Never rename or edit a migration that is already on `main`**; it may already be recorded in deployed databases. Add a new migration instead. The only exception is fixing a duplicate version, and then you rename the newer file.
- Write migrations idempotently where possible (`IF NOT EXISTS`, `CREATE OR REPLACE`).
- Verify with `cargo test -p api-lab-server --test migration_versions_tests` before committing a new migration.

---

## Development & Verification Commands

```bash
# Build packages/app-logic as WebAssembly into apps/desktop/src/wasm/ (git-ignored).
# Needs: rustup target add wasm32-unknown-unknown; cargo install wasm-bindgen-cli --version 0.2.130 --locked
# test:ts, build:desktop and the desktop dev server run it first.
pnpm run build:app-logic

# Frontend Unit Tests (143+ tests)
pnpm run test:ts

# Rust Workspace Tests
pnpm run test:rust
# or: cargo test --workspace

# Design Quality & Anti-Slop Check
pnpm run lint:design

# Build Desktop Web Frontend
pnpm run build:desktop

# Build Desktop Executable (Tauri Release)
# Note: Ensure any running api-lab-desktop.exe process is closed first.
pnpm run build:desktop:exe
```
