# Contributing to API Lab

Thanks for helping make API Lab a fast, lightweight, Rust-native API client. Bug reports, feature requests, docs fixes and pull requests are all welcome.

## Reporting issues

- **Bugs:** include your OS, the API Lab version (Settings → Updates), steps to reproduce, and what you expected. Settings → Diagnostics shows where the log files are and can produce a diagnostics report. Check either one for secrets before attaching it.
- **Feature requests:** describe the workflow you're trying to do, not only the UI you have in mind.
- **Security issues:** don't open a public issue. Follow [SECURITY.md](SECURITY.md).

## Development setup

Follow [Build from source](README.md#build-from-source) in the README. In short: `docker compose up -d`, `pnpm install`, `cargo run -p api-lab-server`, then `pnpm --filter @api-lab/desktop tauri dev`.

Repository layout:

| Path | What lives there |
|---|---|
| `apps/desktop` | React 18 + TypeScript UI (Vite, Tailwind CSS, Zustand, TanStack Query) |
| `apps/desktop/src-tauri` | Tauri v2 Rust runner: HTTP, gRPC and FIX execution |
| `apps/server` | Axum + SQLx sync server |
| `packages/rust-core` | Shared Rust models, crypto and variable engine |
| `packages/grpc-client` | Tonic reflection gRPC client |
| `packages/fix-client` | FIX framing, session state, stunnel config |
| `packages/api-types` | Shared TypeScript types |
| `migrations` | PostgreSQL schema. New migrations must be safe to re-run (`IF NOT EXISTS`, etc.) |

## Before you open a pull request

```bash
pnpm run test:ts        # frontend unit tests
cargo test --workspace  # Rust tests (needs the database from docker compose)
pnpm run lint:design    # design-quality rules for the UI
```

- Keep logic in small, standalone functions with unit tests, so behaviour can be tested without launching the app.
- Rust: no `.unwrap()` in production paths, `thiserror` in packages and `anyhow` in apps, and never hold a lock across `.await`.
- UI: follow [DESIGN.md](DESIGN.md) and [PRODUCT.md](PRODUCT.md). The UI is dense and keyboard-first, with 1px hairlines, no nested cards, no decorative gradients and no thick side borders.
- Use [Conventional Commits](https://www.conventionalcommits.org/) style for commit and pull request titles, e.g. `feat(grpc): …`, `fix(fix): …`, `docs: …`. They decide the next version, and CI checks the title. Mark a [breaking change](#versioning) with `!`.

## Versioning

API Lab follows [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`. The desktop app and the server share one version, `[workspace.package] version` in the root `Cargo.toml`. Leave it alone in feature and fix pull requests.

What people rely on, and what breaks it:

| Area | Breaking (major) | Compatible (minor or patch) |
|---|---|---|
| Sending requests | A saved request that worked is now refused or sent differently | New options that are off by default |
| Scripts and workflows | A `pm.*` function, built-in variable or `{{…}}` expression is removed or changes meaning | New functions, variables or nodes |
| Server API and WebSocket | A route or field is removed or renamed, a new field is required, or the app stops working with a server it supported | New routes, new optional fields |
| Files | The app can no longer read an older export or a format it used to import | A new format, or a higher `format_version` that still reads the old ones |
| MCP | A tool or argument is removed or renamed | New tools, new optional arguments |
| Running a server | A new required variable, a removed variable, a higher minimum PostgreSQL version | New optional variables, new migrations |
| Desktop | An operating system is dropped, or the app identifier or data folder changes | Layout, shortcuts, themes |

Not covered, because nothing outside this repository uses them: the Rust crates, the WebAssembly module, `packages/api-types`, log text and the database schema. `/api/v1`, the export `format_version` and the migration timestamps keep their own numbers.

A fix that changes behaviour is a patch when the old behaviour was clearly wrong, and major when people could reasonably depend on it. If in doubt, choose major.

The app warns when its server is older than `min-server-version` in the root `Cargo.toml`, and before an update that needs a newer server. If the app starts to depend on a route or field that the server at that version doesn't have, and can't do without it, raise `min-server-version` to the version that adds it. That is a breaking change.

Commit messages decide the next version:

| Commit | Raises |
|---|---|
| `feat!: …`, `fix!: …`, any other type with `!`, or a `BREAKING CHANGE: …` footer | major |
| `feat: …` | minor |
| `fix: …`, `perf: …`, `revert: …` | patch |
| `docs`, `ci`, `chore`, `refactor`, `test`, `build`, `style` | nothing; they go out with the next release |

Put the `!` on the commit **and** on the pull request title. The title of a stacked pull request does not always reach `main`, and then only the commit counts.

## Releasing

When `main` gets a version that has no tag yet, CI builds the installers and publishes the release. Any other merge publishes nothing.

1. Start a branch from the latest `main` and run `pnpm release:prepare`. It picks the next version from the commits and shows which ones caused it, then updates `Cargo.toml`, `Cargo.lock` and `CHANGELOG.md`. To choose yourself, add `major`, `minor` or `patch`.
2. Edit the new section in `CHANGELOG.md`. It is what people read before they update, so write it for them. A major version needs an `### Upgrading` part; CI fails while a `TODO` is left.
3. Open a pull request titled `chore(release): v1.2.3`.
4. Optional, and worth it after a change to the packaging: build the installers without publishing them, with `gh workflow run ci-release.yml --ref <branch>`.
5. Merge it. If the build fails there is no tag, so merging the fix tries the same version again. If only the last step, publishing, fails, re-run the workflow.

## Keeping the docs honest

When you add or change a user-visible feature, also update:

- the feature list and the comparison table in [README.md](README.md)
- [llms.txt](llms.txt), the summary AI assistants read
- any affected guide in [docs/](docs/README.md), including the "Not yet supported" notes

Numbers such as installer sizes and memory use must come from a real measurement. Update [docs/performance.md](docs/performance.md) with the method if you change them.

## License

By contributing you agree that your contributions are dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), the same as the project.
