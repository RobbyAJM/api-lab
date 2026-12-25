# Plan: Move to Semantic Versioning

Goal: make API Lab's version number say what changed. Today it is a CI counter. After this plan,
`MAJOR.MINOR.PATCH` follows [SemVer 2.0.0](https://semver.org/), one file holds the version, a
release happens when we decide to make one, and the app warns when it and the server do not match.

Checked against `origin/main` at `24c5eb1` (v0.1.298) on 2026-12-25. Decided: the first SemVer
release is **1.0.0** (D1). Steps 1 to 3 are on `main`.

## 0. Requirements

1. Users can tell from the number whether an update can break their requests, scripts or server.
2. Installed apps keep updating themselves across the change of scheme.
3. The version is written in one place. Client, server and all crates share it.
4. Merging a PR no longer publishes a release by itself.
5. A desktop app and a server of different versions tell the user, instead of failing with a 404.

---

## 1. What we have today, and what is wrong with it

| Piece | Where | Today |
|---|---|---|
| Release number | `.github/workflows/ci-release.yml` (`RELEASE_TAG`) | `v0.1.${{ github.run_number }}`. PR runs use up numbers too, so releases jump: 0.1.283, then 0.1.298 |
| Desktop version | `apps/desktop/src-tauri/tauri.conf.json` | `0.1.297`, a guess committed by hand. CI overrides it with `--config` |
| Server version | `apps/server/build.rs` | Nearest git tag. A clone without tags reports `0.1.0` |
| Crates | root `Cargo.toml` | `0.1.0`, never changed |
| `version:sync` | `scripts/sync-version.mjs` | Copies the last tag into `tauri.conf.json`, so it is always at least one release behind |
| Agent rule | `AGENTS.md`, "Client / Server Versioning" | Every commit must change the version, so parallel branches all edit the same line |
| Release trigger | `build` and `publish` jobs | Every merge to `main`, documentation included |
| Compatibility | `GET /api/v1/version` | The app shows the server version but never compares it |

What this has already caused:

- **A breaking change shipped as a patch.** v0.1.298 made undefined variables stop a request
  (PR 93). Nothing in the number, the PR title or the commit said so; the warning was added to
  the release notes by hand.
- **The docs name a version that does not exist.** `docs/migrating-from-postman.md` asks for
  server "0.1.291 or later". No such release was made; the first one is 0.1.298.
- **A merge can cancel a release.** `cancel-in-progress: true` also applies to `main`. 4 of the
  last 60 `main` runs were cancelled.

---

## 2. Decisions

| # | Decision | Recommended | Why |
|---|---|---|---|
| D1 | First SemVer version | **1.0.0** | Below 1.0.0 a feature and a breaking change both raise the minor number, so the v0.1.298 problem would stay. SemVer's own advice is 1.0.0 once people depend on the software, and we have public releases, self-updating apps and self-hosted servers |
| D2 | When to release | **When a release PR is merged** | Features can be grouped, and docs or CI merges stop producing updates for users |
| D3 | Client and server numbers | **One shared version** | Same repository, same tag, already the rule |
| D4 | Pre-releases (`-rc.1`) | **Not supported for now** | The Windows MSI accepts only numeric pre-release parts. Dry-run builds cover the need |

**Limit on D1:** the first version must be higher than the last `0.1.N`. The updater installs a
release only if it is greater than the installed version, so going back to `0.1.0` would strand
every installed app.

---

## 3. The versioning rules

Since step 2 these are in `CONTRIBUTING.md`, which is the version to follow. `AGENTS.md` links to it.

### 3.1 What the version covers

SemVer needs a declared public interface. Ours is what users and self-hosters rely on:

| Area | Breaking (major) | Compatible (minor or patch) |
|---|---|---|
| Sending requests | A saved request that worked is now refused or sent differently | New options that are off by default |
| Scripts and workflows | A `pm.*` function, built-in variable or `{{…}}` expression is removed or changes meaning | New functions, variables or nodes |
| Server API and WebSocket | A route or field is removed or renamed, a new field is required, `MIN_SERVER_VERSION` is raised (section 5) | New routes, new optional fields |
| Files | The app can no longer read an older export or a format it used to import | A new format, a higher `format_version` that still reads the old ones |
| MCP | A tool or argument is removed or renamed | New tools, new optional arguments |
| Running a server | A new required variable, a removed variable, a higher minimum PostgreSQL version | New optional variables, new migrations |
| Desktop | An operating system is dropped, or the app identifier or data folder changes | Layout, shortcuts, themes |

**Not covered:** the Rust crates, the WebAssembly module, `packages/api-types`, log text and the
database schema. None of them is published for others to use.

A bug fix that changes behaviour is a patch when the old behaviour was clearly wrong, and major
when people could reasonably depend on it. If in doubt, choose major.

### 3.2 From commit to number

We already use Conventional Commits, so the bump follows from them:

| Commit | Bump |
|---|---|
| `feat!:`, `fix!:`, or a `BREAKING CHANGE:` footer | major |
| `feat:` | minor |
| `fix:`, `perf:` | patch |
| `docs:`, `ci:`, `chore:`, `refactor:`, `test:`, `build:`, `style:` | none; they go out with the next release |

A breaking change must carry the `!` **on the commit as well as the PR title**. Stacked PRs
(93–98, for example) reached `main` without merge commits, so their titles are not in git.

### 3.3 Numbers that stay separate

`/api/v1`, the export `format_version` and the migration timestamps keep their own numbering. App
2.0.0 can still speak `/api/v1`; a `/api/v2` is only needed if a server must offer both at once.

---

## 4. How a release works

### 4.1 One source: root `Cargo.toml`

`[workspace.package] version` becomes the only place.

- **Desktop:** delete `version` from `tauri.conf.json`. Tauri then uses the crate's version
  (`tauri-codegen` falls back to `CARGO_PKG_VERSION`). The updater, the MCP server and
  diagnostics already read it through Tauri.
- **Server:** `SERVER_VERSION` becomes `env!("CARGO_PKG_VERSION")`. `build.rs` keeps only the git
  commit, which tells apart servers built between two releases.
- **Web build:** `vite.config.ts` reads root `Cargo.toml` instead of `tauri.conf.json`.
- **Removed:** `scripts/sync-version.mjs` and its test, `version:sync`, the CI `--config` version
  override, and the `API_LAB_CLIENT_VERSION` / `API_LAB_SERVER_VERSION` overrides, which nothing in
  the repository sets.

### 4.2 Preparing a release

```bash
pnpm release:prepare          # suggests the bump and shows which commits caused it
pnpm release:prepare major    # or choose it yourself
```

`scripts/release-prepare.mjs` reads **every** commit since the last tag, then updates `Cargo.toml`,
`Cargo.lock` (`cargo update --workspace`) and a new `CHANGELOG.md` section. It lists commits it
could not classify, and never commits or pushes. You edit the changelog, then open a PR titled
`chore(release): v1.1.0`. A major release needs an **Upgrading** paragraph.

It is JavaScript because it only edits files and calls git, next to the other tested release
scripts, and CI can run it without compiling anything.

### 4.3 Publishing

A small `version` job runs first and answers one question: does the version in `Cargo.toml`
already have a tag?

| On `main` | Result |
|---|---|
| Tag exists (a normal merge) | Checks run. Nothing is built or published |
| No tag (a release PR was merged) | Build three platforms, then publish `v<version>` |
| Build fails | No tag is created. Merge the fix and the same number is tried again |

Workflow changes that go with it:

- `cancel-in-progress` only for pull requests, so a merge cannot cancel a release.
- Push the tag right before the GitHub release, after everything else has succeeded. It used to be
  pushed first. A tag on the commit being built still counts as unreleased, so re-running the
  workflow finishes a failed upload. (The release action could create the tag itself, but
  `github.token` may not be allowed to tag an older commit, and `main` can move on during a build.)
- An error while looking up the tag stops the job. It used to count as "no tag".
- Accept only `X.Y.Z` that is higher than the newest tag.
- The changelog section goes first in the release notes, above GitHub's list of PRs, and is what
  `latest.json` carries. A new version without finished notes fails the `version` job, so a release
  PR shows it before merging.
- `workflow_dispatch` builds all platforms without publishing. Normal merges no longer build the
  installers, so this is how to test packaging before a release.

---

## 5. Client and server compatibility

The app updates itself, but servers are upgraded by hand. A new app with an old server is
therefore the normal case, and a major release is where it breaks.

**Rule:** each app version knows the oldest server it works with, `MIN_SERVER_VERSION`. It is
`min-server-version` in `[workspace.metadata.api-lab]`, next to the version in `Cargo.toml`, and
starts at `0.1.298`. Raising it is a breaking change. The `version` job refuses a value that is
higher than the version itself.

| Situation | What the user sees |
|---|---|
| Server is at least `MIN_SERVER_VERSION`, same major or lower | Nothing |
| Server is older than that | "This server (0.1.283) may be too old for API Lab 1.0.0. Upgrade it to 0.1.298 or later." |
| Server has a higher major | "This server (2.0.0) is newer than your app (1.0.0). Update API Lab." |
| An update needs a newer server than the connected one | Settings → Updates: "Version 2.0.0 needs server 2.0.0 or later. Yours is 1.4.2. Upgrade the server first." |
| Server version unknown | Nothing, as today |

The two server warnings show as a button in the top bar ("Server outdated" or "App outdated") and
in Settings, where the button leads.

- **`0.1.0` counts as unknown.** Servers up to 0.1.298 reported it when they were built without
  git tags, whatever their age. The release v0.1.0 had no version endpoint, so nothing is missed.
- **Warnings only, never a block.** Servers built from source between tags report an older number
  than they are, and nobody should be locked out of their data.
- The update warning needs `min_server_version` in `latest.json`. The updater plugin already
  passes unknown fields to the app (`rawJson`).
- **This must ship no later than 1.0.0.** The warning about 2.0.0 is shown by the app that is
  already installed.
- The comparison is Rust: `packages/app-logic/src/version.rs`, using the `semver` crate that is
  already in `Cargo.lock`, with a thin wrapper in `apps/desktop/src/utils`.

---

## 6. Steps

Each step is one PR. After step 1, merging does not release anything until step 4.

| # | PR | Contents | Size |
|---|---|---|---|
| 1 | **One version, release on demand** | Sections 4.1 and 4.3. `Cargo.toml` and `Cargo.lock` set to the latest released version; the `AGENTS.md` rule and a short "Releasing" guide | M |
| 2 | **Rules and release command** | Section 3 in `CONTRIBUTING.md`; `release:prepare`; `CHANGELOG.md` and its use in the release notes; PR title check | M |
| 3 | **Compatibility warnings** | Section 5 | M |
| 4 | **Release 1.0.0** | Version, changelog, docs | S |

2 and 3 can run in parallel after 1.

### Notes on step 1

- Set `Cargo.toml` to the newest tag **at merge time** (`0.1.298` today). A number without a tag
  would be released immediately.
- `build.rs` watches `logs/HEAD` instead of the tags, so `git pull` still refreshes the commit that
  the server reports.
- Do sections 4.1 and 4.3 in the same PR. Apart, the old workflow would publish another `0.1.N`.
- Open branches that changed `version` in `tauri.conf.json` will conflict there. Resolve by
  deleting the line; a test fails if it comes back.
- PR 52 (Nix package, from an outside contributor) edits that line with `sed`. Tell them to read
  the version from `Cargo.toml` instead.

### Notes on step 2

- `AGENTS.md`: the agent determines major, minor, patch or none on every commit, records it in the
  commit type, and keeps the client and server on one version.
- The PR title check is its own small workflow, because it must also run when a title is edited.
  4 of the 97 merged PRs would have failed it.

### Notes on step 4

- Run `pnpm release:prepare major`. The commits since 0.1.298 ask for less, so without `major` it
  prepares 0.2.0.
- Correct "0.1.291 or later" in `docs/migrating-from-postman.md` to 0.1.298.
- `docs/self-hosting.md`: upgrade to a release tag (`git checkout v1.0.0`) instead of `git pull`,
  read **Upgrading** before a major version, and back up first. A server cannot go back to an
  older version once newer migrations have run.
- `SECURITY.md`: fixes go into the latest release only, as today.
- The changelog says that the numbering changed, lists anything that breaks since 0.1.298 (nothing
  so far; check again before the release), and repeats the undefined-variable change for people
  coming from an older version.
- Run the dry-run build on the release branch before merging.

---

## 7. Tests

| What | How |
|---|---|
| Reading and writing the version | `scripts/release-version.test.mjs`: keeps the rest of `Cargo.toml`, rejects `1.0`, `v1.0.0-rc.1` and anything not higher than the newest tag |
| Choosing the bump | `scripts/conventional-commits.test.mjs` and `scripts/release-prepare.test.mjs`: `feat!`, footer, `feat`, `fix`, docs only, unclassified. The real v0.1.283–v0.1.298 commits give minor as written, and major once PR 93 has its `!` |
| Release decision | Tag exists, tag missing, lookup failed |
| One source | `tauri.conf.json` has no `version` |
| Server | The existing `/api/v1/version` tests, plus: equals `CARGO_PKG_VERSION` |
| Compatibility | Rust tests for every row in section 5, including `0.1.298` and unparsable versions |
| Update across schemes | `compareVersions('1.0.0', '0.1.298') > 0`, and the changelog lists both kinds of version |
| Tauri fallback | Dry-run build: installer names and Settings show the `Cargo.toml` version |

After publishing 1.0.0, update an installed v0.1.298 on Windows (setup and MSI), macOS and Linux
(AppImage), and check that Settings shows 1.0.0 for the client.

---

## 8. Risks

| Risk | Answer |
|---|---|
| A breaking change goes out without `!` | The rule in `AGENTS.md`, the list in 3.1, and a review of the suggested bump in every release PR. No tool detects this reliably |
| Packaging breaks unnoticed between releases | Dry-run builds. The last failures on `main` before v0.1.298 included macOS packaging, so run one after any change to bundling |
| Fixes wait too long for a release | A patch release is one command and one PR |
| A bad release | Publish a higher patch. Until then, mark the previous GitHub release as latest so the app stops offering the bad one. Never move or reuse a tag |
| Major versions come quickly | That is the number doing its job. Group breaking changes where possible |

**Out of scope:** a beta channel, separate client and server versions, support for old major
versions, publishing crates, and renaming the existing 0.1.x releases.
