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

## Moving from Bruno

In API Lab, open **Import** next to *New Collection*, click **Choose folder** and pick the folder of the collection, or drop it on the dialog. Before anything is created you see what will be imported and what needs your attention. A collection saved as one OpenCollection YAML file can be added with **Choose files**.

The collection must use `.yml` files, the default since Bruno 3.1. Older `.bru` collections are not read: open them in Bruno and choose **Migrate to YML** first.

| Bruno | In API Lab |
|---|---|
| Folders, HTTP, GraphQL and gRPC requests, order, examples | The same. GraphQL is sent as a JSON body. The first example becomes the saved response. WebSocket requests are left out |
| `{{name}}` | The same. Properties of an object variable (`{{user.name}}`) become variables with that name. `{{?Prompt}}` and `{{process.env.NAME}}` are listed |
| Environments, `extends` | One environment each, with the inherited values and the collection's variables added. Folder variables join them |
| Secrets | Sensitive variables without a value: Bruno does not store secrets in its files, so you enter them again |
| Bearer, Basic, API key | The same. OAuth 2.0 becomes an empty Bearer token. Digest, NTLM, OAuth 1.0, AWS and WSSE are not supported |
| Assertions, post-response variables | `pm.test` and `pm.environment.set`, for simple expressions such as `res.body.id`. Others are listed |
| Scripts and tests | Imported as comments, and listed: `bru`, `req` and `res` work differently from `pm.*`, so you rewrite them |
| Collection proxy, certificates, tags | Not imported, and listed |

The rules for secrets, limits and names are those of the [Postman import](../migrating-from-postman.md#bring-your-requests-over).

## FAQ

**Bruno is already open source and offline. Why switch?** Switch if download size, a native Rust core, live team collaboration, FIX support or a visual workflow builder matter more to you than Git-stored files.

**Does API Lab store collections in Git?** No. Collections are stored on your own API Lab sync server and pushed to teammates in real time.
