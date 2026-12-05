# API Lab vs Bruno: a Rust-native alternative to Bruno

**In short:** Bruno and API Lab are both open-source, privacy-minded API clients. Bruno is an Electron app that stores collections as plain files in your Git repository. API Lab is a Rust + Tauri app, about 18× smaller to download (7.9 MB vs 143.0 MB on Windows), that syncs workspaces in real time through a server you host. API Lab adds FIX protocol sessions and a visual multi-protocol workflow builder. Bruno adds GraphQL, WebSocket, a CLI and Git-native files.

## When API Lab is the better fit

- **You want the lightest client.** Bruno 4.4.0 installers are 107–181 MB because Electron bundles Chromium and Node.js. API Lab's `.exe`, `.msi`, `.dmg`, `.deb` and `.rpm` installers are 7.9–23.0 MB. See [performance](../performance.md).
- **Your team wants live collaboration rather than Git merges.** API Lab shows who is online, lets you jump to a teammate's tab, edits workflows together in real time and resolves save conflicts with a diff.
- **You test FIX alongside HTTP and gRPC.** Bruno has no FIX support.
- **You chain requests visually.** API Lab's workflow canvas links HTTP, gRPC and FIX steps with loops, conditions, assertions and recorded runs.
- **You keep gRPC and OpenAPI collections in sync with live services.** Reflection and Swagger folders show diffs and reconcile changes.
- **Your scripts are written in Postman style.** API Lab runs `pm.test`, `pm.expect`, `pm.environment` and related calls directly.

## When to stay with Bruno

- You want collections as files in Git, reviewed in pull requests, with no server to run.
- You need GraphQL or WebSocket requests.
- You run collections in CI with the Bruno CLI. API Lab has no CLI runner yet.
- You want to work fully offline with no server process at all.

## Feature comparison

| | API Lab | Bruno |
|---|---|---|
| License | MIT / Apache-2.0 | MIT |
| Desktop runtime | Rust + Tauri v2 | Electron |
| Windows installer | 7.9 MB | 143.0 MB (4.4.0) |
| HTTP / REST | ✅ | ✅ |
| gRPC with server reflection | ✅ | ✅ |
| gRPC streaming | ✅ All four modes | ✅ All four modes |
| FIX protocol 4.2 / 4.4 | ✅ | ❌ |
| GraphQL / WebSocket | ❌ | ✅ |
| Storage | Self-hosted sync server (PostgreSQL) | Plain files in your filesystem or Git |
| Real-time collaboration | ✅ | Through Git |
| Visual workflow builder | ✅ | ❌ |
| Script API | Postman-style `pm.*` | Bruno scripting API |
| CLI runner | ❌ | ✅ |

<sub>Bruno details from Bruno's documentation and the Bruno 4.4.0 GitHub release, December 2026.</sub>

## FAQ

**Bruno is already open source and offline. Why switch?** Switch if download size, a native Rust core, live team collaboration, FIX support or a visual workflow builder matter more to you than Git-stored files.

**Does API Lab store collections in Git?** No. Collections are stored on your own API Lab sync server and pushed to teammates in real time.
