# Plan: Environment variables — per-user "Local value" column

Goal: every environment variable gets a second value, the **Local value**, that belongs to
the signed-in user only. It is stored on the server (so it follows the user across devices
and reinstalls) but no teammate can read it. When set, it **overrides the shared value for
that user's requests**. Sensitive (encryption + masking) and Bulk edit keep working for it.

## 0. Requirements

1. New **Local value** column between *Value* and *Sensitive*, with an **ⓘ info icon** in the
   header that explains the column on hover *and* keyboard focus.
2. Local values are stored in the server DB, keyed by `(variable, user)`. Only the owner can
   read or write their row. Teammates never receive it, not even over WebSocket.
3. Variable resolution everywhere (HTTP, gRPC, FIX, workflows, hover cards, highlighting,
   Swagger/Reflection sync, generators) uses **local value if set, else shared value**.
4. **Sensitive**: one flag per variable covers both values. Both are AES-GCM encrypted at
   rest and both are masked with their own eye toggle.
5. **Bulk edit** can edit local values. Sensitive variables stay out of the text, as today.

---

## 1. What we have today

| Piece | File | Notes |
|---|---|---|
| Schema | `migrations/20260101000000_init_schema.sql` | `environment_variables(id, environment_id, key, value_encrypted, is_sensitive, …)`, `UNIQUE(environment_id, key)`. `value_encrypted` holds plain text when not sensitive. |
| Handlers | `apps/server/src/handlers/environments.rs` | list/create/update/delete variable. Encrypt/decrypt inline with `encrypt_aes_gcm` / `decrypt_aes_gcm`. Every write broadcasts a `WsSyncEvent { entity: "variable" }` to the workspace. |
| DTOs | `packages/rust-core/src/dto.rs` (`CreateVariableDto`, `UpdateVariableDto`, `VariableResponse`) and `packages/api-types/src/index.ts` (`VariableResponse`) | |
| UI | `apps/desktop/src/components/environments/EnvironmentsView.tsx` | Table: Key / Value / Sensitive / actions. Add row on top. Double-click row → inline edit. Bulk edit = `KEY=value` textarea, plain vars only. |
| Pure helpers | `apps/desktop/src/utils/environmentManager.ts` (+ `.test.ts`) | `filterVariables`, `serializeVariablesToBulkText`, `parseBulkVariables`, `diffBulkVariables`, `duplicateEnvironment`. |
| Script writes | `apps/desktop/src/utils/envSync.ts` | `pm.environment.set` → PATCH/POST of the **shared** value. |
| Consumers of `v.value` | ~20 files (see §5.4) | Each builds its own `{key: value}` map from `['variables', envId]`. |

Problem in the screenshot: `NUTRADE_CLIENT_TOKEN`, `CLIENT_EMAIL`, `CLIENT_PASSWORD` are
personal by nature, but today one user's login script overwrites everyone's token.

---

## 2. UX decisions

### 2.1 Table

```
KEY                     SHARED VALUE                 LOCAL VALUE ⓘ                SENSITIVE
[NEW_VARIABLE      ]    [shared value          ]     [local value (optional)]     [ ] 🔒   [+ Add]
CLIENT_EMAIL            testqa_alex@harakirimail…    ● robby@harakirimail.com        —
NUGATEWAY_URL           https://nu-gateway.dev…      uses shared                     —
NUTRADE_CLIENT_TOKEN    ••••••••••••  👁             ● ••••••••••••  👁              🔒 Encrypted
```

- Headers become **Shared value** and **Local value**. Renaming *Value* to *Shared value* makes
  the difference clear at a glance. It costs nothing, because nothing else changes.
- **Overridden rows**: the local cell shows a small cobalt dot (`bg-primary`, 6px) before the value.
  The shared value text in that row dims to `text-zinc-500` so the user can see which value
  is in effect. No strikethrough, no badge pills.
- **Empty local cell**: `uses shared` in `text-zinc-600` italic-free mono. This is not an empty string.
  The UI tells apart **unset** (`null`, falls back to the shared value) and **set to empty string**
  (overrides with `""`, shown as `""` in `text-zinc-500`).
- **Fast edit**: one click on a local cell edits only that cell inline (Enter saves, Esc
  cancels). This is the common "paste my token" case. Double-click on the row still opens
  the full row editor, which now has 3 inputs.
- **Reset**: a hover-only `RotateCcw` icon button in the local cell, labelled "Use shared value".
  It clears the override with a DELETE. No confirm, because it is cheap to redo.
- **Column widths** (`table-fixed`): Key `24%`, Shared `auto`, Local `auto`, Sensitive `w-28`,
  actions `w-20`. Shared and Local split the rest evenly. Values truncate per cell, with
  scrolling at the viewer level (design rule: no per-line `overflow-x-auto`).
- **Command bar count**: `11 vars · 3 local · 2 encrypted`.
- **Filter** also matches local values.
- **Rail footer** text: "Sensitive values are encrypted at rest with AES-GCM. Local values
  are private to you."

### 2.2 Info icon

`Info` (lucide, 11px, `text-zinc-500 hover:text-zinc-300`) inside the `<th>`, wrapped in a
`<button type="button" aria-describedby="local-value-help">`. A small popover (zinc-900,
1px `zinc-800` hairline, `rounded-[3px]`, max-w 280px, no shadow blob) opens on hover **and**
focus and closes on Esc and blur. Copy:

> **Local value**: your private value for this variable.
> It is saved to your account on the server and is never shared with teammates.
> When set, your requests use it instead of the shared value. Leave it empty to use the shared value.
> Scripts (`pm.environment.set`) write here.

Build it as a reusable `components/common/InfoTip.tsx` (the repo has `TruncatedTextTooltip`
but no generic info tooltip), so other headers can use it later.

### 2.3 Sensitive

- One `is_sensitive` flag per variable covers **both** values. It is simple, and a secret's
  local copy is a secret too.
- Masked independently: separate eye toggles per cell (`showMasked[id:shared]`,
  `showMasked[id:local]`).
- In the add/edit row, both inputs switch to `type="password"` with their own eye button.
- Turning Sensitive on or off re-encrypts **every user's** local value for that variable on the
  server, in the same transaction (see §3.3).

### 2.4 Bulk edit

Add a scope switch in the bulk view's footer, left of Cancel/Apply: a segmented
`Shared | Local` control. The same textarea and the same `KEY=value` grammar are used for both.

| | Shared scope (today) | Local scope (new) |
|---|---|---|
| Serialises | non-sensitive shared values | non-sensitive variables **that have a local value** |
| New key line | creates variable | creates variable with **empty shared value** + this local value. The footer warns: "2 new keys will be added to the environment for everyone (shared value empty)." |
| Changed line | updates shared value | sets local value |
| Removed line | **deletes the variable** | **clears the local value** (variable stays) |
| Sensitive key line | conflict error | conflict error |

Unapplied edits in one scope are kept when the user switches scopes. Apply sends both scopes
in one go. That means two text states (`bulkText.shared`, `bulkText.local`), and each one is
diffed against its own column.

### 2.5 Script writes (`pm.environment.set`) — behaviour change

Scripts write to the **local value**, not the shared one. This is the main reason for
the feature: a login script that saves `NUTRADE_CLIENT_TOKEN` should no longer overwrite
the token for the whole team. A key that does not exist is created with an empty shared value and the
local value set. (Postman does the same with "current value".)

### 2.6 Other surfaces

- **Variable hover card** (`VariableHoverCard`) shows the effective value. When overridden it shows
  a `LOCAL` mono tag and both lines (`local` / `shared`).
- **EditVariableModal** gets a *Local value* input under *Value*, with the same help text in
  an `InfoTip`.
- **Duplicate environment** copies shared values for everyone and **the current user's**
  local values (it cannot copy other users' values, and must not).

---

## 3. Server

### 3.1 Migration `migrations/20261206000000_environment_local_values.sql`

```sql
CREATE TABLE IF NOT EXISTS environment_variable_local_values (
    variable_id     UUID NOT NULL REFERENCES environment_variables(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value_encrypted TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (variable_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_env_var_local_user ON environment_variable_local_values(user_id);
```

- A separate table, not a JSON column. Cascades handle variable, environment and user deletion,
  and the PK enforces one value per user per variable. A row exists = set (it may be `''`).
  No row = unset.
- Encryption follows the parent's `is_sensitive`, as for shared values.

### 3.2 Shared helpers (`packages/rust-core/src/crypto.rs` or a new `env_values.rs`)

Pull the repeated inline logic into pure, unit-testable functions:

```rust
#[must_use = "stored value must be persisted"]
pub fn encode_stored_value(plain: &str, sensitive: bool, key: &[u8]) -> Result<String, CryptoError>;
pub fn decode_stored_value(stored: &str, sensitive: bool, key: &[u8]) -> Result<String, CryptoError>;
/// Re-encode when the sensitivity flag changes (no-op if unchanged).
pub fn recode_stored_value(stored: &str, from: bool, to: bool, key: &[u8]) -> Result<String, CryptoError>;
```

Switch the existing shared-value code to use them too, so both paths behave the same.

### 3.3 Handlers (`apps/server/src/handlers/environments.rs`)

| Route | Change |
|---|---|
| `GET /environments/{id}/variables` | `LEFT JOIN environment_variable_local_values lv ON lv.variable_id = ev.id AND lv.user_id = $auth_user`. Return `local_value: Option<String>` (decoded). Only the caller's row is ever joined. |
| `POST /environments/{id}/variables` | `CreateVariableDto` gains `local_value: Option<String>`. Insert both rows in one transaction. |
| `PATCH /variables/{id}` | Wrap in a transaction. If `is_sensitive` changes, `SELECT … FOR UPDATE` all local rows of the variable and recode each one with `recode_stored_value`. Response includes the caller's `local_value`. |
| **new** `PUT /variables/{id}/local-value` body `{ "value": string }` | Membership check (any role, since it is personal data), then `INSERT … ON CONFLICT (variable_id, user_id) DO UPDATE`. Returns the full `VariableResponse`. |
| **new** `DELETE /variables/{id}/local-value` | Delete the caller's row. Idempotent (200 even if no row). |
| `DELETE /variables/{id}` | No change (cascade). |

Rules:
- `user_id` **always** comes from `AuthUser`. It is never read from path or body.
- Local-value writes **do not** broadcast `WsSyncEvent`. The workspace channel goes to every
  member, and private changes should not even leak timing. The writing client invalidates its
  own query, and other devices pick it up on refetch or focus. (If multi-device live sync is
  needed later, add a per-user channel. That is out of scope here.)
- Router: add the two routes next to `/variables/{id}` in `apps/server/src/router.rs`.
- Optional cleanup: when a member is removed from a workspace, delete their local values for
  that workspace's variables (`members` handler). The rows are unreadable after removal anyway
  because of the membership check, so this is only about keeping data tidy and minimal.

### 3.4 Types

- `rust-core/src/models.rs`: `EnvironmentVariableLocalValue { variable_id, user_id, value_encrypted, created_at, updated_at }`.
- `rust-core/src/dto.rs`: `VariableResponse.local_value: Option<String>`,
  `CreateVariableDto.local_value: Option<String>` (`#[serde(default)]`),
  `SetLocalValueDto { value: String }`.
- `packages/api-types/src/index.ts`: `local_value: string | null` on `VariableResponse`,
  plus `local_value?: string` on the create payload type if one exists.
- If sqlx offline mode is used in CI, run `cargo sqlx prepare --workspace` after the queries change.

---

## 4. Desktop: pure helpers (all in `utils/`, all unit tested)

New `utils/variableResolution.ts`:

```ts
export const hasLocalValue = (v: VariableResponse) => v.local_value !== null && v.local_value !== undefined;
export const effectiveValue = (v: VariableResponse) => (hasLocalValue(v) ? v.local_value! : v.value);
/** Single source of truth for `{KEY: value}` maps used by every runner. */
export function buildVariableMap(vars: VariableResponse[] | undefined): Record<string, string>;
```

`utils/environmentManager.ts`:
- `filterVariables`: haystack includes `local_value`.
- `serializeLocalBulkText(vars)`: non-sensitive vars with a local value.
- `diffBulkLocalValues(existing, entries)` → `{ set: {id,value}[], clear: id[], createWithLocal: {key,value}[], conflicts: string[] }`.
- `duplicateEnvironment`: also carries the caller's `local_value` in the create payload.

`utils/envSync.ts`: compare against `effectiveValue`, write through
`PUT /variables/{id}/local-value`, and create missing keys with `{ value: '', local_value }`.

---

## 5. Desktop: UI and wiring

1. **`components/common/InfoTip.tsx`**: generic hover/focus popover (§2.2).
2. **`EnvironmentsView.tsx`**
   - New state: `newLocal`, `editLocal`, `showNewLocal`, `showEditLocal`, `editingLocalId`,
     `localDraft`, `bulkScope: 'shared' | 'local'`, and `bulkText` as `{shared, local}`.
   - Mutations: `setLocalMutation` (PUT), `clearLocalMutation` (DELETE). Both invalidate
     `['variables', selectedEnvId]`.
   - The row editor's save PATCHes shared fields only when they changed, then PUTs or DELETEs the local
     value only when it changed (`resolveLocalEdit`). An empty local input means *unset*. An explicit
     empty-string local value (e.g. set by a script) is shown as `""` and kept as is when the input is left empty.
   - `applyBulk` runs both scope diffs. Order: shared removes → shared updates → shared
     creates → local clears → local sets → local creates.
   - The file is already 879 lines. Extract `VariableRow.tsx` (view + edit row) and
     `VariablesBulkEditor.tsx` while touching it.
3. **`EditVariableModal.tsx`**: local value field. Save = PATCH/POST, then PUT/DELETE local.
4. **Consumers**: replace hand-rolled `vars[v.key] = v.value` with `buildVariableMap` and
   `found.value` with `effectiveValue(found)`:
   `HttpRequestEditor`, `GrpcRequestEditor`, `FixSessionView`, `FixRawEditor`, `JsonEditor`,
   `VariableInput`, `LockedVariableText`, `ResponseViewer`, `WorkflowEditorView` (+ runner
   inputs), `GenerateGrpcModal`, `GenerateSwaggerModal`, `SyncSwaggerModal`,
   `SyncReflectionModal`, `CollectionSettingsModal`, `FolderSettingsModal`,
   `SwaggerFolderSettingsModal`, `ReflectionFolderSettingsModal`, `utils/variableHover.ts`,
   `utils/variableHighlight.ts`. Finish with a grep for `\.value\b` near `VariableResponse`
   to confirm nothing still reads the shared value for resolution.
5. **`useWorkspaceSync.ts`**: no change needed. Shared `variable` events already invalidate
   `['variables']`, and the refetch brings the caller's local values back.

---

## 6. Tests

**Rust**
- Unit (`rust-core`): `encode/decode/recode_stored_value` round-trips; recode with no flag change is a no-op;
  a wrong key errors.
- Integration (`apps/server/tests/api_tests.rs`, new `test_variable_local_values`):
  1. User A and user B are in the same workspace. A sets a local value. A's list shows it, and B's list shows `local_value: null`.
  2. B sets a different local value. A's value is unchanged.
  3. PUT with an empty string sets `""` (not null). DELETE resets to null and is idempotent.
  4. Toggle sensitive on. The DB rows for both users are no longer plain text, and the list still decrypts them.
     Toggle off: plain text again.
  5. Deleting the variable cascades its local rows.
  6. A non-member gets 403/404 on PUT/DELETE local-value.
  7. Create with `local_value` sets both in one call.

**TypeScript** (`pnpm run test:ts`)
- `variableResolution.test.ts`: null vs `""` vs set; `buildVariableMap` precedence.
- `environmentManager.test.ts`: `filterVariables` matches local; `serializeLocalBulkText`
  skips sensitive and unset; `diffBulkLocalValues` covers set / clear / create / conflict.
- `envSync.test.ts`: script writes go to local-value PUT. Unknown key → POST with empty shared
  value. Unchanged effective value → no call.
- `variableHover.test.ts` / `variableHighlight.test.ts`: the effective value is used.

**Manual / design**
- `pnpm run lint:design` (no new side-tab borders, no nested cards, popover hairline only).
- In the app, as two users: set a local value for `NUTRADE_CLIENT_TOKEN`, send a request, and
  confirm the resolved header uses it. The second user still sees the shared value.

---

## 7. Rollout order (each step builds and tests cleanly)

1. Migration + rust-core helpers + DTOs (`local_value` always `null` at first). Tests.
2. Handlers: list join, PUT/DELETE, create with local, sensitive recode in a transaction. Integration test.
3. `api-types` + `variableResolution.ts` + switch all consumers to `buildVariableMap`
   (no behaviour change yet, since every local value is null).
4. EnvironmentsView column + `InfoTip` + inline cell edit + row edit + reset.
5. Bulk edit scope switch.
6. EditVariableModal, hover card, duplicate, `envSync` → local (the behaviour change; call it out
   in release notes).
7. Version bump (`tauri.conf.json` via `pnpm run version:sync`, workspace `Cargo.toml`), per AGENTS.md.

## 8. Open questions (defaults chosen, easy to flip)

- **Scripts write to local** (§2.5). Default: yes. Flip: one line in `envSync.ts`.
- **Header label "Shared value"** vs keeping "Value". Default: "Shared value".
- **Local-only keys** (a key that exists only for me): not supported. Such a key is created with an
  empty shared value, so the *name* is visible to the team but the value is not.
