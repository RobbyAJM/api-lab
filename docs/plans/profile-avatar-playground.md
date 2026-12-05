# Plan: "Profile & Avatar" → DiceBear-style Advanced playground

Reference: https://www.dicebear.com/playground/ (Advanced mode). Source read from
`dicebear/dicebear` → `apps/docs/.vitepress/theme/components/playground/*` (MIT).
Vue 3 + Pinia there; we port the **behaviour and data model**, not the code, into React + Zustand.

---

## 1. What we have today

| Piece | File | Problem |
|---|---|---|
| Playground UI | `apps/desktop/src/components/settings/DiceBearPlayground.tsx` (742 lines) | Stacked cards, one variant per component, no presets / colors / probability / undo. |
| Style schema | `apps/desktop/src/utils/dicebearSchema.ts` (793 lines) | **Hand-written** component/variant lists. Drifted from upstream (e.g. Lorelei shows 48 hair variants upstream too, but many styles have `components: []`, made-up descriptions, no colors). |
| Rendering | `apps/desktop/src/utils/dicebear.ts` → `https://api.dicebear.com/10.x/...` | Network per thumbnail (a 48-variant grid = 48 HTTP calls). 10.x is outdated: upstream is **11.2.0** with 69 styles (bears, cats, dogs, gaze-3d, jonna, jonna-kids, shape-face, skyline… are missing). |
| Persistence | `users.avatar VARCHAR(255)`, format `style:seed?k=v` | v11 options are arrays/weights/tags/color lists — they don't fit 255 chars or a flat query string. |
| Host | `SettingsView.tsx` → profile section, `max-w-6xl` form | Needs a full-bleed 3-column layout. |

## 2. Upstream architecture we're mirroring

- **Engine**: `@dicebear/core@11` (`Style`, `Avatar`, `OptionsDescriptor`) + per-style JSON from `@dicebear/styles@11` (lazy `import()` per style).
- **Entries are derived, not hand-written** (`usePlaygroundEntries.ts`):
  - *Components* = every `*Variant` field in the descriptor that is `enum` + `weighted`; count shown as `active/total`; eye toggle = `${name}Probability: 0`.
  - *Colors* = every `*Color` field (`background` first), with `Fill/Angle/FillStops/Order` sub-keys.
  - *General* = Presets (if the style has any), Canvas (flip/rotate/scale/translate/borderRadius + font), Output, Tags (if descriptor has `tags`).
- **Presets** = `theme/presets/<style>.json` (`{id,name,summary,description,options}`) + synthetic "Default" (empty options). Active preset detected by fingerprinting the current non-default options.
- **Style picker** = search + category chips (Minimalist / Characters / Scenes from `config/styleCategories.ts`) + "Recent" group + license per row.
- **Stage** = checkerboard preview, seed field with shuffle, row of 6 alternate-seed thumbnails (click to adopt seed), status footer with combination count + license attribution.
- **Toolbar** = undo / redo / reset all.

## 3. Target layout (adapted to our DESIGN.md — dense, 1px hairlines, cobalt CTA, no pill bubbles / yellow)

```
┌ Settings nav ┬───────────────────────────────────────────────────────────────────────────┐
│              │ [◉ Lorelei · CC0 ▾]          ↶ ↷ │ ⟲            Display name [______]  [Save] │  ← 40px command bar
│              ├──────────────┬────────────────────────────────────────┬────────────────────┤
│              │ GENERAL      │                                        │ Presets            │
│              │ Presets  Def │          ┌────────────────┐            │ ─────────────────  │
│              │ Canvas     • │          │  checkerboard  │            │ ▣ Default        ✓ │
│              │ Tags         │          │    avatar      │            │ ▣ Happy            │
│              │ COMPONENTS   │          └────────────────┘            │ ▣ Masculine        │
│              │ Beard  2/2 👁│        SEED [ Felix        ][⤨]        │ …                  │
│              │ Eyes  24/24👁│        ◉ ◉ ◉ ◉ ◉ ◉  (alt seeds)        │                    │
│              │ Hair  48/48👁│                                        │                    │
│              │ COLORS       │                                        ├────────────────────┤
│              │ Background   │ 2,794,881,024 combinations · Lorelei by│ [Copy SVG][Download]│
│              │ Hair    6/6  │ Lisa Wischofsky, CC0 1.0               │                    │
└──────────────┴──────────────┴────────────────────────────────────────┴────────────────────┘
   w-56            w-56 list         flex-1 stage                          w-80 inspector
```

Settings content area switches to full-bleed (no `max-w`, no padding) when `appSettingsTab === 'profile'`.
The display-name field + Save move into the command bar (Save = primary cobalt; dirty dot when unsaved).

## 4. Implementation steps

### Step 1 — Engine & data (pure TS, testable with `node --test`)
1. Add deps to `apps/desktop`: `@dicebear/core@^11.2.0`, `@dicebear/styles@^11.2.0`.
2. New `src/utils/avatar/styleRegistry.ts`: `STYLE_IDS`, `STYLE_CATEGORIES` (port of `styleCategories.ts`), lazy `loadStyle(id)` via `import('@dicebear/styles/<id>.json')` (Vite splits one chunk per style), memoised `Style` cache.
3. New `src/utils/avatar/entries.ts` — pure functions ported from `usePlaygroundEntries.ts`: `deriveComponents(descriptor, style)`, `deriveColors(descriptor)`, `deriveGeneralEntries(...)`, `keysOf(entry)`, `activeCount`, `colorCount`, `fingerprint`, `findActivePreset`.
4. New `src/utils/avatar/presets/*.json` — vendor upstream preset files (MIT, with header note) + `loadPresets(id)` via `import.meta.glob` lazy.
5. New `src/utils/avatar/render.ts`: `renderAvatar(styleId, options) → { svg, dataUri }` and `renderComponentThumb(style, component, variant)` (upstream uses a preview `toDataUri(component, variant)` helper — port it), `combinationCount(style, options)` (port `usePlaygroundCombinationCount.ts`).
6. New `src/utils/avatar/config.ts`: avatar **config** = `{ v: 1, style, options /* incl. seed */ }` serialiser/parser (port of `playgroundConfig.ts` validation: size cap, version check, style-name check).
7. **Back-compat** in `src/utils/dicebear.ts`: `parseAvatar()` keeps reading legacy `style:seed?query` and `api.dicebear.com/10.x` URLs, mapping `radius→borderRadius`, `scale%→scale`, `xVariant=foo→ xVariant: ['foo']`. New `parseAvatarConfig(raw)` returns the v11 config for both formats.
8. Delete `dicebearSchema.ts` and its hand-written variant lists once nothing imports them.

### Step 2 — State (Zustand slice, testable)
`src/store/avatarPlaygroundStore.ts` (local to the tab, not persisted globally):
- `styleId, seed, options, selectedEntry, recentStyles (persist to localStorage, max 5)`
- `setOption / resetOption / resetEntry / applyPreset (keeps seed) / setStyle (drops options the new descriptor doesn't know)`
- **History**: `past[] / future[]` snapshots of `{styleId, seed, options}`, coalesced for slider drags (commit on pointer-up), `undo / redo / resetAll`.
- `isDirty` vs the saved user avatar.

### Step 3 — UI components (`src/components/settings/avatar/`)
| Component | Upstream counterpart | Notes |
|---|---|---|
| `AvatarPlayground.tsx` | `PlaygroundApp.vue` | 3-column shell, keyboard: `Ctrl+Z / Ctrl+Shift+Z`, `R` = shuffle seed when stage focused. |
| `AvatarCommandBar.tsx` | `PlaygroundAppBar.vue` + `PlaygroundToolbar.vue` | Style trigger, undo/redo/reset, name field, Save. |
| `AvatarStylePicker.tsx` | `PlaygroundStylePicker.vue` | Reuse `FloatingPortal`; search, category chips with counts, Recent group, license column, ↑/↓/Enter navigation. Thumbnails rendered locally. No "upload a style". |
| `AvatarEntryList.tsx` | `PlaygroundEntries.vue` | General / Components (count + eye toggle) / Colors (count) groups; changed dot; flush rows, selected row = surface-raised + cobalt text (no yellow pill). |
| `AvatarStage.tsx` | `PlaygroundStage.vue` + `PlaygroundSeedField.vue` | Checkerboard, inline SVG via `dangerouslySetInnerHTML` (library output, sanitised by construction), seed input + shuffle, 6 alt-seed thumbs (seeded from current seed so they're stable). |
| `AvatarStatusBar.tsx` | `PlaygroundStatus.vue` + `PlaygroundLicenseText.vue` | Combination count (`Intl.NumberFormat`) + "Style by Creator, License" with links opened via `@tauri-apps/plugin-opener`. |
| `AvatarInspector.tsx` | `PlaygroundInspector.vue` | Title + reset-entry; routes to sections below; fixed footer with Copy SVG / Download SVG / Download PNG (canvas rasterise). |
| `sections/PresetSection.tsx` | `PlaygroundPresetSection.vue` | Default + style presets, thumbnail rendered with preset options + current seed. |
| `sections/ComponentSection.tsx` | `PlaygroundComponentSection.vue` | Probability slider (0–100), variant grid (All / None, multi-select toggles → `xVariant: string[]`). Weights tab: **out of scope v1**. |
| `sections/ColorSection.tsx` | `PlaygroundColorSection.vue` + `PlaygroundColorPicker.vue` | Swatch list from defaults, toggle on/off, add custom hex (`<input type=color>`), solid/gradient fill if `hasFill`. |
| `sections/CanvasSection.tsx` | `PlaygroundTransformSection.vue` + `PlaygroundFontSection.vue` | flip, rotate, scale, translateX/Y, borderRadius; font only if the style uses it (initials, etc.). |
| `sections/TagsSection.tsx` | `PlaygroundTagsSection.vue` | Allow / disallow per tag category. |

Out of scope (not useful for a profile picture): Simple & Editor modes, Animation, Output (size/title/idRandomization), batch download, import/export file, custom style upload.

### Step 4 — Wire into the app
- `SettingsView.tsx`: replace the profile form body with `<AvatarPlayground>`; full-bleed layout for that tab; save sends `avatar: serializeAvatarConfig(...)`.
- `common/Avatar.tsx` and `WorkspacesView.tsx` member stack: render locally via `renderAvatar()` (memoised per avatar string, `useMemo` + small LRU) instead of `getDiceBearUrl`. Keep HTTP URL builder only for "Copy URL" (now `11.x`, only when options are URL-expressible).
- `api-types`: `UserSummary.avatar` stays `string`.

### Step 5 — Server
- Migration `migrations/2026120500000_user_avatar_text.sql`: `ALTER TABLE users ALTER COLUMN avatar TYPE TEXT;`
- `apps/server/src/handlers/auth.rs` `update_profile`: reject avatar > 8 KB with `ApiError::BadRequest` (mirrors client `MAX_CONFIG_BYTES`, keeps rows small). Default stays `bottts:api-lab` (legacy format still parses).
- Rust test for the length guard.

### Step 6 — Licensing
- `THIRD_PARTY_NOTICES.md`: add `@dicebear/core` (MIT), `@dicebear/styles` (per-style licenses — CC0 / CC BY 4.0 / MIT…; CC BY requires attribution, which the status bar provides), vendored presets (MIT, DiceBear docs).

### Step 7 — Tests & verification
- `src/utils/avatar/*.test.ts` (node --test, no app launch): entries derivation on a real style JSON (lorelei → `beard 2`, `eyes 24`, `hair 48`), preset fingerprint/active detection, config round-trip + validation errors, legacy-string migration (`lorelei:Felix?hair=variant12&radius=20` → v11 options), history undo/redo/coalescing, `setStyle` option pruning.
- Update/replace `dicebear.test.ts` (drop the "61 styles" assertion → 69).
- `pnpm run test:ts`, `pnpm run test:rust`, `pnpm run lint:design`, `pnpm run build:desktop` (check per-style chunks are lazy, main bundle growth ≈ core only).
- Manual: run app, switch styles, presets, hide a component, undo/redo, save, reload → avatar identical in header/member stack.
- Version bump (client `tauri.conf.json` via `version:sync` + workspace `Cargo.toml`) in the commit, per AGENTS.md.

## 5. Decisions (recommended defaults in **bold**)
1. **Render locally with `@dicebear/core` 11** vs keep the HTTP API (upgrade to 11.x). Local = offline, instant thumbnails, real schema; cost = per-style lazy chunks (~10 MB total on disk, only loaded on demand).
2. **Store avatar as JSON config in a `TEXT` column** (with legacy parser) vs squeeze into the 255-char query string (would forbid multi-select variants, color lists, tags).
3. Scope: **Advanced mode only** (Presets / Canvas / Tags / Components / Colors) vs also Simple mode.
4. Visual language: **our DESIGN.md (dense, cobalt, hairlines)** vs a closer copy of DiceBear's rounded/yellow look.

## 6. Risks
- v11 option shapes differ from 10.x → legacy avatars must keep rendering (covered by migration tests).
- `dangerouslySetInnerHTML` on SVG: only ever library output from bundled style JSON; never user-uploaded styles (upload is out of scope).
- Large variant grids (hair 48): render thumbs lazily with `IntersectionObserver` + memo cache keyed by `style|component|variant`.

---

## 7. Phase 2: single pick and keyboard selection

Status: built on `feat/avatar-single-pick`. Phase 1 (above) is in `main` via PR #58.

### 7.1 Single pick for components and colors
DiceBear 11 can pin a part exactly, with no new storage format:

| Choice | Options written |
|---|---|
| Component → one variant | `xVariant: ["v"]`, `xProbability: 100` |
| Component → none | `xProbability: 0` (variant list cleared) |
| Component → seed decides | both keys removed (style defaults) |
| Color → one value | `xColor: ["hex"]`, fill/angle/stops/order removed |
| Background → none | `backgroundColor: []` |

- **Pick one is the default view** of every component and color entry. A two-way switch per entry, `Pick one | Seed picks`, brings back the Phase 1 controls (multi-select variants, probability slider, color list, gradient fill).
- In Pick one, while the seed still decides, the tile the seed drew is outlined (read from `Avatar.toJSON()`), with the hint "Chosen by the seed. Pick one to lock it."
- A component with a probability gets a **None** tile first in the grid.
- The view opens on `Seed picks` when the entry already holds a seed-mode customisation (several variants, a probability between 1 and 99, or several colors), so presets aren't silently rewritten.
- The option list shows the pick: `Variant 12` / `None` for pinned components, the count `a/b` otherwise.

### 7.2 Keyboard selection
- **Option list:** ↑/↓ move between entries (General, Components, Colors), Home/End jump to the ends. The list is one tab stop; the selected row holds focus.
- **Pick one grids** (variants, color swatches): a radio group with one tab stop. ←/→/↑/↓ move by one tile or one row (4 columns), Home/End jump to the ends, and moving selects, as radio groups do. In the color row ↑/↓ move like ←/→.
- **Seed picks grid:** arrows move focus only; Space/Enter toggles the focused variant.
- Pure helpers, `gridMove(index, key, count, columns)` and `listMove(index, key, count)`, are unit-tested.
