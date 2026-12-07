# Plan: Two-Factor Authentication (TOTP + Recovery Codes + Workspace & Server Policy)

Goal: add RFC 6238 **TOTP 2FA** with single-use **recovery codes** to API Lab, controlled by a
**server-level enable/require config** and an optional **workspace-level `require_2fa` policy**
so self-hosted deployments can keep 2FA completely off, opt-in per user, required per workspace,
or enforced server-wide.

## 0. Requirements

1. **Server-level toggle**: server operators can turn 2FA on or off via env var
   (`API_LAB_2FA_ENABLED`), and optionally enforce 2FA for every user on the server
   (`API_LAB_2FA_REQUIRED`).
2. **Per-user TOTP 2FA**: users can enroll with any standard authenticator app (Google
   Authenticator, 1Password, Bitwarden, Ente Auth, Authy), verify a 6-digit code, receive
   10 one-time recovery codes, regenerate recovery codes, and disable 2FA.
3. **Workspace-level `require_2fa`**: workspace admins can require 2FA for all members of a
   workspace from **Configure Workspace → General**, and see each member's 2FA status in
   **Members & RBAC**.
4. **Anti-lockout enforcement**: users who belong to a `require_2fa` workspace (or a
   `API_LAB_2FA_REQUIRED=1` server) without 2FA enabled can still sign in, list workspaces, and
   open **Settings → Security** to enroll; access to protected workspace resources (REST &
   WebSocket) is blocked with a structured `403` (`TWO_FACTOR_REQUIRED`) until they complete setup.
5. **Backward compatibility**: users without 2FA on servers where 2FA is optional keep the exact
   same login response shape; existing sessions remain valid unless explicitly revoked on 2FA
   activation.

---

## 1. What we have today

| Piece | File | Notes |
|---|---|---|
| Startup config | `apps/server/src/config.rs`, `apps/server/src/main.rs`, `.env.example` | Already has `ENV_ENCRYPTION_KEY`, `API_LAB_ALLOW_INSECURE_DEV_KEY`, and `is_truthy_flag`. |
| Crypto helpers | `packages/rust-core/src/crypto.rs` | Already has `encrypt_aes_gcm`, `decrypt_aes_gcm`, `hash_password` (Argon2), `verify_password`, `generate_token_hex`, `hash_token_sha256`. |
| Auth handlers | `apps/server/src/handlers/auth.rs` | `register`, `accept_invitation`, `login`, `logout`, `forgot_password`, `reset_password`, `get_me`, `update_theme`, `update_profile`. |
| Auth & workspace guards | `apps/server/src/middleware/auth.rs`, `apps/server/src/handlers/ws.rs`, `apps/server/src/handlers/workflow_collab.rs` | `AuthUser`, `get_workspace_role`, `require_workspace_role`, `authenticate_ws_token`. |
| Workspace handlers | `apps/server/src/handlers/workspaces.rs` | `list_workspaces`, `list_workspace_overviews`, `update_workspace` (currently reuses `CreateWorkspaceDto`), `list_members`. |
| Shared types | `packages/rust-core/src/dto.rs`, `packages/rust-core/src/models.rs`, `packages/api-types/src/index.ts` | `User`, `UserSummary`, `WorkspaceSummary`, `WorkspaceOverview`, `MemberResponse`, `AuthResponse`. |
| Desktop Auth UI | `apps/desktop/src/components/auth/AuthModal.tsx` | Single-step email/password login (`POST /auth/login`). |
| Desktop Settings | `apps/desktop/src/components/settings/SettingsView.tsx`, `apps/desktop/src/store/useAppStore.ts` | Tabs: `profile`, `appearance`, `general`, `shortcuts`, `update`, `diagnostics`. |
| Desktop Workspace UI | `apps/desktop/src/components/members/MembersModal.tsx`, `apps/desktop/src/components/workspaces/WorkspacesView.tsx` | Configure Workspace modal (`General` + `Members & RBAC`) and Workspaces overview table. |
| Redaction | `apps/desktop/src/utils/redact.ts`, `apps/desktop/src-tauri/src/redact.rs` | Mirrors sensitive key names for log & diagnostics scrubbing. |

---

## 2. Decisions & Policy Matrix

### 2.1 Server-level configuration (`apps/server/src/config.rs`)

Two env vars following the existing `API_LAB_*` prefix:

| Env var | Default | Meaning |
|---|---|---|
| `API_LAB_2FA_ENABLED` | `false` (when unset) | Master switch for 2FA on this server. Set `1`/`true`/`on` to enable 2FA; when `false`, login skips MFA challenges, workspace `require_2fa` is not enforced, `/auth/2fa/*` mutations return `403`, and the UI shows 2FA as disabled by the server. |
| `API_LAB_2FA_REQUIRED` | `false` | Server-wide mandate: every user must enable 2FA before accessing any workspace resource, regardless of per-workspace `require_2fa`. |

Startup validation in `config.rs`:
- `API_LAB_2FA_ENABLED=false` + `API_LAB_2FA_REQUIRED=true` → refuse to start with a clear config error (just like invalid `ENV_ENCRYPTION_KEY`) so misconfiguration never silently weakens security.
- Helper `resolve_two_factor_config(enabled_raw: Option<&str>, required_raw: Option<&str>) -> Result<TwoFactorConfig, TwoFactorConfigError>` is pure and unit-tested.
- Note: disabling `API_LAB_2FA_ENABLED` does **not** wipe existing user TOTP secrets or workspace `require_2fa` flags in Postgres; re-enabling restores them cleanly.

### 2.2 Effective Policy Matrix

| Server `enabled` | Server `required` | Workspace `require_2fa` | User `totp_enabled` | Login behavior | Workspace access | Can user disable 2FA? |
|---|---|---|---|---|---|---|
| `false` | `false` | any | any | Normal (no challenge) | Allowed | N/A (feature disabled) |
| `true` | `false` | `false` | `false` | Normal | Allowed | N/A |
| `true` | `false` | `false` | `true` | Challenge → TOTP/recovery | Allowed | Yes |
| `true` | `false` | `true` | `false` | Normal (so user can enroll) | Blocked (`403 TWO_FACTOR_REQUIRED`) | N/A |
| `true` | `false` | `true` | `true` | Challenge → TOTP/recovery | Allowed | No (blocked while in requiring workspace) |
| `true` | `true` | any | `false` | Normal (so user can enroll) | Blocked (`403 TWO_FACTOR_REQUIRED`) | N/A |
| `true` | `true` | any | `true` | Challenge → TOTP/recovery | Allowed | No (server requires 2FA) |

### 2.3 Guardrails (anti-lockout & security hardening)

1. **Admin self-lockout prevention**: a workspace admin cannot set `require_2fa: true` unless their own account already has `totp_enabled == true` (returns `400 Bad Request`).
2. **Disable protection**: a user cannot disable 2FA while `API_LAB_2FA_REQUIRED=true` or while they belong to any workspace with `require_2fa = true` (returns `409 Conflict` listing the blocking workspace names).
3. **TOTP parameters**: RFC 6238, SHA-1, 6 digits, 30s period, ±1 step skew window, issuer `API Lab`.
4. **Replay protection**: store `users.totp_last_used_step` (`unix_timestamp / 30`) and reject any code whose matched step is `<= totp_last_used_step`, updated atomically under `SELECT ... FOR UPDATE`.
5. **Challenge brute-force protection**: `mfa_challenges` expires in **5 minutes** and is deleted after **5 failed attempts** (returns `429 Too Many Requests` forcing fresh password login).
6. **Recovery codes**: 10 codes, 64-bit random entropy formatted as `XXXX-XXXX-XXXX` (unambiguous uppercase base32 alphabet without `0/O/1/I/L`), stored as SHA-256 hashes, single-use (`used_at` set atomically).
7. **QR code generation**: rendered server-side as inline SVG via pure-Rust `qrcode` crate (zero external API calls, zero new desktop npm deps) alongside the copyable Base32 secret and `otpauth://` URI.
8. **Session hygiene**:
   - Activating 2FA (`verify-setup`) revokes all *other* active sessions (`DELETE FROM sessions WHERE user_id = $1 AND token_hash != $2`).
   - `reset_password` revokes all sessions and deletes pending `mfa_challenges` without disabling 2FA.
9. **Invitation / Join flow**: `accept_invitation` and `join_workspace` still succeed for `require_2fa` workspaces so new invitees can create their account first, then immediately see the in-app 2FA setup gate before accessing workspace data.

---

## 3. Server

### 3.1 Migration `migrations/20261207042512_user_two_factor.sql`

```sql
-- User 2FA state
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT,
    ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS totp_enabled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS totp_last_used_step BIGINT;

-- Workspace-level 2FA enforcement
ALTER TABLE workspaces
    ADD COLUMN IF NOT EXISTS require_2fa BOOLEAN NOT NULL DEFAULT FALSE;

-- Single-use recovery codes (SHA-256 hashed)
CREATE TABLE IF NOT EXISTS user_recovery_codes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_user_recovery_code UNIQUE (user_id, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_user ON user_recovery_codes(user_id);

-- Short-lived login MFA challenges
CREATE TABLE IF NOT EXISTS mfa_challenges (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    attempts INT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id);
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_expires ON mfa_challenges(expires_at);
```

### 3.2 Core TOTP helpers (`packages/rust-core/src/totp.rs`)

Dependencies added to workspace `Cargo.toml`:
- `totp-rs` (default minimal features — no PNG/image stack)
- `qrcode` (SVG rendering only, `default-features = false`)

Pure functions (all unit-tested):
- `generate_totp_secret_base32() -> String` (160-bit random via `OsRng`)
- `build_otpauth_uri(issuer: &str, email: &str, secret_base32: &str) -> Result<String, CoreError>`
- `render_qr_svg(otpauth_uri: &str) -> Result<String, CoreError>`
- `verify_totp_code(secret_base32: &str, code: &str, unix_now: u64, last_used_step: Option<i64>) -> Result<Option<i64>, CoreError>` — returns `Some(matched_step)` when valid & non-replayed
- `generate_recovery_codes(count: usize) -> Vec<String>`
- `normalize_recovery_code(raw: &str) -> String` (strips whitespace/dashes, uppercases)

### 3.3 Error handling (`apps/server/src/error.rs`)

Add two variants to `ApiError`:
- `TooManyRequests(String)` → `429 Too Many Requests` (`{ "error": msg }`)
- `TwoFactorRequired(String)` → `403 Forbidden` (`{ "error": msg, "code": "TWO_FACTOR_REQUIRED" }`)

Structured `"code": "TWO_FACTOR_REQUIRED"` lets the desktop client distinguish a 2FA policy block from a regular RBAC `403` and suppress noisy error toasts when showing the dedicated 2FA setup gate.

### 3.4 Enforcement point (`apps/server/src/middleware/auth.rs`, `ws.rs`, `workflow_collab.rs`)

Centralize enforcement so no workspace route can accidentally bypass it:
- Add `enforce_workspace_2fa(state: &AppState, workspace_id: Uuid, user: &User) -> Result<(), ApiError>`:
  - If `!state.two_factor_config.enabled` or `user.totp_enabled` → `Ok(())`.
  - If `state.two_factor_config.required` → `Err(ApiError::TwoFactorRequired("this server requires two-factor authentication".into()))`.
  - Query `workspaces.require_2fa` (combined into the existing `get_workspace_role` join query so there is **zero extra DB round-trip**!).
  - If `require_2fa` → `Err(ApiError::TwoFactorRequired("this workspace requires two-factor authentication".into()))`.
- Update `get_workspace_role` / `require_workspace_role` (or pass `&AppState` + `&User`) across:
  - `collections.rs`, `environments.rs`, `saved_responses.rs`, `workflows.rs`, `workspaces.rs` (members, invitations, update/delete workspace)
  - `ws.rs` (`ws_handler` before `ws.on_upgrade`)
  - `workflow_collab.rs` (`workflow_collab_ws` before `ws.on_upgrade`)
- Keep `list_workspaces` and `list_workspace_overviews` accessible without 2FA so the UI can show which workspaces require 2FA.

### 3.5 Handlers & Routes (`apps/server/src/handlers/two_factor.rs`, `auth.rs`, `workspaces.rs`, `router.rs`)

| Method & Route | Auth | Request / Response |
|---|---|---|
| `GET /api/v1/auth/2fa/config` | Public | `{ enabled, required }` |
| `POST /api/v1/auth/login` | Public | Existing `AuthResponse` if 2FA off/disabled; `{ mfa_required: true, challenge_token, expires_at }` if 2FA active |
| `POST /api/v1/auth/login/2fa` | Public | `{ challenge_token, code }` → `AuthResponse` (accepts 6-digit TOTP or recovery code) |
| `GET /api/v1/auth/me` | `AuthUser` | Existing `MeResponse` + `two_factor_config: { enabled, required }`; `user.totp_enabled`; `workspaces[].require_2fa` |
| `GET /api/v1/auth/2fa/status` | `AuthUser` | `{ server_enabled, server_required, enabled, enabled_at, recovery_codes_remaining, required_by_workspaces: Vec<String> }` |
| `POST /api/v1/auth/2fa/setup` | `AuthUser` | `{ current_password }` → `{ secret, otpauth_uri, qr_svg }` (fails if server disabled or already enabled) |
| `POST /api/v1/auth/2fa/verify-setup` | `AuthUser` | `{ code }` → `{ recovery_codes: Vec<String> }` (enables 2FA, stores hashed recovery codes, revokes other sessions) |
| `POST /api/v1/auth/2fa/disable` | `AuthUser` | `{ current_password, code }` → `{ message }` (blocked if `server_required` or member of any `require_2fa` workspace) |
| `POST /api/v1/auth/2fa/recovery-codes/regenerate` | `AuthUser` | `{ current_password, code }` → `{ recovery_codes: Vec<String> }` |
| `PATCH /api/v1/workspaces/{workspace_id}` | `AuthUser` (Admin) | `UpdateWorkspaceDto { name?: String, require_2fa?: bool }` → `WorkspaceSummary` (broadcasts `WsSyncEvent` on update) |
| `GET /api/v1/workspaces/{workspace_id}/members` | `AuthUser` | Existing `MemberResponse` + `totp_enabled: bool` |

### 3.6 Types (`packages/rust-core/src/dto.rs`, `packages/api-types/src/index.ts`)

- `UserSummary`: add `totp_enabled: bool`
- `WorkspaceSummary` & `WorkspaceOverview`: add `require_2fa: bool`
- `MemberResponse`: add `totp_enabled: bool`
- `ServerTwoFactorConfig`: `{ enabled: boolean; required: boolean }`
- `UpdateWorkspaceDto`: `{ name?: string; require_2fa?: boolean }`
- `LoginResponse`: `AuthResponse | MfaChallengeResponse`
- `TwoFactorStatusResponse`, `TwoFactorSetupResponse`, `TwoFactorRecoveryCodesResponse`

---

## 4. Desktop: Pure Helpers & Redaction

- `apps/desktop/src/utils/twoFactor.ts` (+ `twoFactor.test.ts`):
  - `isMfaChallengeResponse(res): res is MfaChallengeResponse`
  - `isTwoFactorRequiredError(err): boolean` (checks `ApiError` status `403` + `code === 'TWO_FACTOR_REQUIRED'`)
  - `needsTwoFactorForWorkspace(user, workspace, serverConfig): boolean`
  - `normalizeTotpInput(raw)` / `isValidTotpInput(code)` / `formatRecoveryCodesText(email, codes)`
- `apps/desktop/src/utils/apiError.ts`: preserve optional server `code` on `ApiError`, and suppress automatic error toasts for `TWO_FACTOR_REQUIRED` (handled by the in-app gate).
- `apps/desktop/src/utils/redact.ts` & `apps/desktop/src-tauri/src/redact.rs` (+ tests): add `totp`, `otp`, `mfa`, `recovery` to sensitive key fragments.

---

## 5. Desktop: UI & Wiring

1. **App Store (`apps/desktop/src/store/useAppStore.ts`)**:
   - Add `'security'` to `AppSettingsTab`.
   - Store `serverTwoFactor: { enabled: boolean; required: boolean }` (populated from `GET /auth/me` and `GET /auth/2fa/config`, defaulting to `{ enabled: true, required: false }` until fetched).
2. **Login Challenge (`apps/desktop/src/components/auth/AuthModal.tsx`)**:
   - Add `'mfa_challenge'` step storing `challengeToken` only in component state (never `localStorage`).
   - 6-digit TOTP input (autofocus, numeric) + toggle *"Use a recovery code"* + *"Back to Sign In"*.
   - Clear feedback on wrong code, expired challenge, or `429` lockout.
3. **Settings → Security (`apps/desktop/src/components/settings/SecuritySettingsTab.tsx`, `SettingsView.tsx`)**:
   - Add `Security` (`Shield` icon) section in `SettingsView.tsx`.
   - When `serverTwoFactor.enabled === false`: show muted info card (*"Two-factor authentication is disabled on this server."*).
   - When off: *Enable 2FA* flow → password confirm → QR SVG + copyable Base32 key → 6-digit confirm → one-time recovery codes modal/card with *Copy all*, *Download `.txt`*, and *"I have saved these codes"* confirmation.
   - When on: status badge, enabled date, recovery codes remaining, *Regenerate recovery codes* and *Disable 2FA* (disabled with tooltip/reason when enforced by server or workspace).
4. **Configure Workspace (`apps/desktop/src/components/members/MembersModal.tsx`)**:
   - Under **General** (visible when `serverTwoFactor.enabled` is true): **Security** card with *"Require Two-Factor Authentication"* toggle for admins.
     - Disabled with explanation if `serverTwoFactor.required` is already true (*"Already enforced globally by server"*) or if the admin has not enabled 2FA on their own account (*"Enable 2FA in Settings → Security first"*).
   - Under **Members & RBAC**: show compact `2FA` / `No 2FA` pill next to each member.
5. **Workspaces Table (`apps/desktop/src/components/workspaces/WorkspacesView.tsx`)**:
   - Show small `2FA` badge on workspaces with `require_2fa: true`.
6. **Workspace 2FA Enforcement Gate (`apps/desktop/src/App.tsx` + `apps/desktop/src/components/auth/TwoFactorRequiredGate.tsx`)**:
   - When `needsTwoFactorForWorkspace(user, activeWorkspace, serverTwoFactor)` is true:
     - Pause workspace resource queries & WebSocket connection for that workspace.
     - Render a clean centered prompt explaining whether the server or the workspace requires 2FA, with a primary **"Set up 2FA now"** button (opens Settings → Security) and a secondary button to switch workspaces (if another workspace doesn't require 2FA).
     - As soon as `verify-setup` succeeds and updates `user.totp_enabled = true`, React Query invalidates workspace queries and WebSocket reconnects automatically.

---

## 6. Tests

- **Unit tests (`packages/rust-core`)**:
  - RFC 6238 TOTP vectors, ±1 window skew, replay step rejection, Base32 secret generation, `otpauth://` URI encoding, QR SVG generation, recovery code generation & normalization.
- **Unit tests (`apps/server/src/config.rs`)**:
  - `resolve_two_factor_config`: default `(true, false)`, explicit off `(false, false)`, global required `(true, true)`, invalid conflict `(false, true)` → error.
- **Integration tests (`apps/server/tests/two_factor_tests.rs`)**:
  - Full enroll flow (setup → invalid code rejected → valid code activates + 10 recovery codes + other sessions revoked).
  - Login with 2FA → challenge returned → TOTP completes login → replay of same code rejected.
  - Recovery code login → succeeds once → second use rejected → remaining count decrements.
  - 5 failed challenge attempts → `429` & challenge invalidated; expired challenge rejected.
  - Disable 2FA & regenerate recovery codes (password + TOTP verification).
  - `API_LAB_2FA_ENABLED=false` → login bypasses 2FA, workspace `require_2fa` bypassed, 2FA mutations rejected.
  - `API_LAB_2FA_REQUIRED=true` → user without 2FA blocked (`403 TWO_FACTOR_REQUIRED`) on workspace endpoints & WS, allowed on `/auth/2fa/*`, unblocked immediately after setup; cannot disable 2FA.
  - Workspace `require_2fa`: admin without 2FA cannot enable it; admin with 2FA enables it → non-2FA member blocked (`403 TWO_FACTOR_REQUIRED`) on collections/envs/workflows/WS while still able to list workspaces and enroll; member cannot disable 2FA while in requiring workspace.
- **Frontend tests (`apps/desktop`)**:
  - `npm test`: `twoFactor.test.ts`, `redact.test.ts`, `apiError.test.ts`.
  - `npm run build`: TypeScript + Vite production build.

---

## 7. Rollout Order

1. **Step 1**: Migration + `config.rs` (`TwoFactorConfig`) + `packages/rust-core/src/totp.rs` + unit tests.
2. **Step 2**: `apps/server` DTOs, `ApiError`, `middleware/auth.rs` enforcement, `handlers/two_factor.rs`, `handlers/auth.rs`, `handlers/workspaces.rs`, `handlers/ws.rs`, `handlers/workflow_collab.rs`, `.env.example`.
3. **Step 3**: `apps/server/tests/two_factor_tests.rs` + verify existing `api_tests.rs` pass unchanged.
4. **Step 4**: `packages/api-types`, `utils/twoFactor.ts`, `utils/apiError.ts`, `redact.ts` & `src-tauri/src/redact.rs` + unit tests.
5. **Step 5**: Desktop UI (`AuthModal.tsx`, `SecuritySettingsTab.tsx`, `SettingsView.tsx`, `MembersModal.tsx`, `WorkspacesView.tsx`, `TwoFactorRequiredGate.tsx`, `App.tsx`, `useAppStore.ts`).
6. **Step 6**: Docs update (`docs/self-hosting.md` for `API_LAB_2FA_ENABLED`, `API_LAB_2FA_REQUIRED`, and `ENV_ENCRYPTION_KEY` backup note) + full verification (`cargo test`, `npm test`, `npm run build`).

---

## 8. Defaults Chosen (easy to flip)

- **`API_LAB_2FA_ENABLED` defaults to `false`**: self-hosted servers opt in explicitly by setting `API_LAB_2FA_ENABLED=true` (and optionally `API_LAB_2FA_REQUIRED=true`) in `.env`.
- **Admin emergency reset** (user lost both authenticator & all 10 recovery codes): in v1, handled via SQL/server admin; an Admin UI reset button or CLI subcommand can be added in a follow-up.
