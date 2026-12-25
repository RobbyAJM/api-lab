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
- Use [Conventional Commits](https://www.conventionalcommits.org/) style for commit and pull request titles, e.g. `feat(grpc): …`, `fix(fix): …`, `docs: …`. Release notes are generated from pull request titles.

## Releasing

The version is `[workspace.package] version` in the root `Cargo.toml`. The desktop app and the server share it. Leave it alone in feature and fix pull requests: when `main` gets a version that has no tag yet, CI builds the installers and publishes the release.

1. Optional: test the packaging with a dry run, which publishes nothing: `gh workflow run ci-release.yml --ref <branch>`.
2. In a pull request of its own, raise the version (always `MAJOR.MINOR.PATCH`, higher than the last release) and run `cargo update --workspace`, which updates `Cargo.lock`.
3. Merge it. If the build fails there is no tag, so merging the fix tries the same version again. If only the last step, publishing, fails, re-run the workflow.

## Keeping the docs honest

When you add or change a user-visible feature, also update:

- the feature list and the comparison table in [README.md](README.md)
- [llms.txt](llms.txt), the summary AI assistants read
- any affected guide in [docs/](docs/README.md), including the "Not yet supported" notes

Numbers such as installer sizes and memory use must come from a real measurement. Update [docs/performance.md](docs/performance.md) with the method if you change them.

## License

By contributing you agree that your contributions are dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), the same as the project.
