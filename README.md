<p align="center">
  <img src="apps/desktop/public/api-lab-logo.png" alt="API Lab logo" width="90" height="90">
</p>

<h1 align="center">API Lab</h1>

<p align="center">
  <b>A fast, lightweight, Rust-native API client for HTTP/REST, gRPC and FIX.</b><br>
  Open-source, self-hosted alternative to Postman, Insomnia, Bruno and Hoppscotch, with a 10.4 MB Windows installer.
</p>

<p align="center">
  <a href="https://github.com/RobbyAJM/api-lab/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/RobbyAJM/api-lab?style=for-the-badge&color=000&label=download"></a>
  <a href="LICENSE"><img alt="License MIT or Apache 2.0" src="https://img.shields.io/badge/license-MIT%20/%20Apache--2.0-000?style=for-the-badge"></a>
  <img alt="Built with Rust" src="https://img.shields.io/badge/Rust-native-000?style=for-the-badge&logo=rust&logoColor=white">
  <img alt="Tauri v2" src="https://img.shields.io/badge/Tauri-v2-000?style=for-the-badge&logo=tauri&logoColor=white">
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20|%20macOS%20|%20Linux-000?style=for-the-badge">
  <a href="https://rustyard.store/apps/api-lab/"><img alt="Listed on Rustyard" src="https://rustyard.store/badge.svg"></a>
</p>

<p align="center">
  <a href="https://github.com/RobbyAJM/api-lab/releases/latest">Download</a> ·
  <a href="#api-lab-vs-postman-insomnia-bruno-and-hoppscotch">Compare</a> ·
  <a href="docs/performance.md">Performance</a> ·
  <a href="docs/self-hosting.md">Self-host</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="docs/assets/screenshot.png" alt="API Lab desktop API client: collection sidebar with gRPC and HTTP requests, a gRPC SayHello call with its JSON message, and the response viewer in a dark high-density layout" width="850">
</p>

**API Lab** is a free, open-source desktop API client and API testing workbench written in Rust with Tauri v2. It sends HTTP/REST, gRPC and FIX 4.2/4.4 traffic from native Rust networking code rather than from a bundled browser engine. gRPC covers server reflection and all four streaming modes. You can write Postman-style `pm.*` test scripts, chain requests across protocols in a visual workflow builder, and sync workspaces in real time through a server you host yourself. It runs on Windows, macOS and Linux.

## Why API Lab: fast, lightweight, Rust-native

### Small download, no bundled browser

API Lab uses the operating system's built-in WebView (WebView2 on Windows, WebKit on macOS and Linux) instead of shipping Chromium and Node.js like Electron apps do. The whole app downloads in seconds:

| API client (latest release) | Built with | Windows installer | macOS installer | Linux `.deb` |
|---|---|---|---|---|
| **API Lab 0.1.274** | **Rust + Tauri v2** | **10.4 MB** (`.exe`) · 13.7 MB (`.msi`) | **31.7 MB** (universal `.dmg`) | **16.2 MB** |
| Hoppscotch Desktop 26.11.1 | Tauri | 45.4 MB (`.msi`) | 46.7 MB (Apple silicon `.dmg`) | 47.4 MB |
| Bruno 4.4.0 | Electron | 143.0 MB (`.exe`) · 150.5 MB (`.msi`) | 174.8 MB (Apple silicon `.dmg`) | 134.1 MB |
| Insomnia 13.5.0 | Electron | 548.8 MB (NSIS `.exe`) | 386.9 MB (`.dmg`) | 463.6 MB |

<sub>Sizes as shown on each project's GitHub Releases page, December 2026. Postman does not publish installers on GitHub. Method and memory measurements: [docs/performance.md](docs/performance.md).</sub>

### Rust from the socket to the server

- **Requests run in Rust, not in the UI.** HTTP uses `reqwest` with `rustls`, gRPC uses `tonic` with `prost-reflect`, and FIX uses a dedicated Rust session engine (`packages/fix-client`), all on the `tokio` async runtime. No JavaScript sits in the request path, and no browser CORS rules, proxy or browser extension apply.
- **The UI's logic is Rust too.** cURL import and export, OpenAPI parsing and spec sync, FIX message parsing and building, workflow run history and variables, editor autocomplete, script chaining and the response viewer's formatting live in `packages/app-logic`, a Rust crate the UI loads as WebAssembly and calls synchronously. React components stay in TypeScript; the logic behind them is tested natively with `cargo test`.
- **Small native core.** The Rust host process uses about 13 MB of private memory on Windows 11. The UI renders in a separate system WebView; see [performance](docs/performance.md) for full numbers.
- **The server is Rust too.** Workspace sync is one Axum + SQLx binary in front of PostgreSQL. It needs no Node.js, Java or container orchestration.
- **Keyboard-first.** `Ctrl+Enter` sends, `Ctrl+S` saves, `Ctrl+K` searches endpoints, `Ctrl+P` opens the command palette, `Ctrl+E` switches environments and `Ctrl+B` toggles the sidebar. The flat, high-density layout keeps payloads on screen instead of padding.

### Things other API clients don't do

- **FIX protocol sessions** (FIX 4.2/4.4) next to HTTP and gRPC, with stunnel TLS transport. None of Postman, Insomnia, Bruno or Hoppscotch speaks FIX.
- **Reflection and OpenAPI folders that stay in sync.** A gRPC reflection folder or a Swagger/OpenAPI folder mirrors the service's schema, shows a diff of changed endpoints and payloads, and reconciles them on demand.
- **One workflow, three protocols.** A single visual workflow can log on to a FIX session, call a gRPC stream and assert on an HTTP response.

## Features

### HTTP / REST client
GET, POST, PUT, PATCH, DELETE, HEAD and OPTIONS. Path variables (`:id`), a query editor that stays in sync with the URL, and JSON, text, form-urlencoded, multipart and binary bodies. Auth can be Bearer, Basic, a custom header (API key), or inherited from the folder or collection. Paste a cURL command to create a request. Responses compressed with gzip, deflate, Brotli or Zstandard are decoded, images are previewed, and any body can be saved to a file.

### gRPC client with server reflection
Discovers services through gRPC Server Reflection (`grpc.reflection.v1alpha`), with no `.proto` files to manage. Supports unary, server-streaming, client-streaming and bidirectional calls, dynamic Protobuf ↔ JSON transcoding, metadata, deadlines and TLS detection. Sample payloads understand well-known types and enums. More: [docs/grpc-client.md](docs/grpc-client.md).

### FIX protocol client (FIX 4.2 / 4.4)
Runs an initiator session with Logon, Heartbeat, Test Request, Logout and sequence validation. A dictionary-backed message builder and raw editor sit alongside a grouped transcript with clickable tag and enum references. Connects over direct TCP or through a managed or external stunnel. More: [docs/fix-protocol-client.md](docs/fix-protocol-client.md).

### OpenAPI / Swagger sync
Point a folder at an OpenAPI 3.x or Swagger 2.0 JSON spec to generate endpoints with sample payloads. Re-sync to see a diff of changes. Field and enum autofill comes from the spec while you type JSON or multipart bodies.

### Visual API workflows
A canvas for chaining requests across protocols. Nodes include HTTP request, gRPC unary, gRPC stream, FIX session, FIX send, evaluate (script), condition, transform, assert, loop, file and display. Runs are recorded with a step-by-step console, and teammates can edit the same canvas live.

### Postman-style scripting and tests
Pre-request, Before Response and post-response JavaScript with the familiar `pm.test`, `pm.expect`, `pm.environment`, `pm.variables`, `pm.request` and `pm.response` API, for both HTTP and gRPC. Pre-request scripts can override the method, URL, query (`pm.request.url.query`), body and headers for the current send (`pm.request.body.update(...)`, `pm.request.headers.upsert(...)`), share values between phases with `pm.context`, and use WebCrypto (for example to encrypt payloads end to end); Before Response scripts can rewrite the response body and headers before it is shown and tested, with a Raw toggle to see the original. Collections and folders have scripts too: they chain with the request's own script by priority (higher first, negatives allowed), in the request editors and in workflows, where each node can switch individual inherited scripts off. Supported calls are listed in [docs/migrating-from-postman.md](docs/migrating-from-postman.md).

### Environments and secrets
Workspace environments with Shared values plus per-user Local values. Sensitive values are masked in the UI and encrypted at rest on the server with AES-256-GCM. Variables are highlighted and resolved inline, including in gRPC addresses and spec base URLs.

### Real-time team collaboration, self-hosted
Shared workspaces with invitation codes, optional TOTP two-factor authentication (with recovery codes, server-wide toggle, and per-workspace enforcement), and live presence: you can see who is online and jump to the tab a teammate has open. Save conflicts are detected and resolved with a diff, and notifications are pushed over WebSocket. Everything is stored on a server you run. There is no API Lab cloud and no vendor account.

### Workbench
Tabs that persist across restarts, unsaved-change tracking, light and dark themes, UI zoom, and signed automatic updates from GitHub Releases.

## API Lab vs Postman, Insomnia, Bruno and Hoppscotch

| | **API Lab** | Postman | Insomnia | Bruno | Hoppscotch |
|---|---|---|---|---|---|
| License | **MIT / Apache-2.0** | Proprietary | Apache-2.0 | MIT | MIT |
| Desktop runtime | **Rust + Tauri v2** | Electron | Electron | Electron | Tauri |
| Windows installer | **10.4 MB** | n/a | 548.8 MB | 143.0 MB | 45.4 MB |
| HTTP / REST | ✅ | ✅ | ✅ | ✅ | ✅ |
| gRPC (incl. streaming) | ✅ | ✅ | ✅ | ✅ | ❌ |
| gRPC server reflection | ✅ | ✅ | ✅ | ✅ | ❌ |
| FIX protocol (4.2/4.4) | ✅ | ❌ | ❌ | ❌ | ❌ |
| Visual workflow builder | ✅ (HTTP + gRPC + FIX) | ✅ (Flows) | ❌ | ❌ | ❌ |
| GraphQL | ❌ | ✅ | ✅ | ✅ | ✅ |
| WebSocket requests | ❌ | ✅ | ✅ | ✅ | ✅ |
| Where your data lives | Your own server | Postman cloud (local only when signed out) | Local vault, Git or Kong cloud | Files in your Git repo | Browser or self-hosted instance |
| Team sync without a vendor cloud | ✅ Self-hosted server | ❌ | Git-based | Git-based | ✅ Self-hosted instance |

<sub>Competitor capabilities are taken from each vendor's documentation and GitHub releases as of December 2026. Spotted something outdated? Please [open an issue](https://github.com/RobbyAJM/api-lab/issues).</sub>

Detailed comparisons: [Postman](docs/comparisons/postman-alternative.md) · [Insomnia](docs/comparisons/insomnia-alternative.md) · [Bruno](docs/comparisons/bruno-alternative.md) · [Hoppscotch](docs/comparisons/hoppscotch-alternative.md)

## Install

1. **Download the desktop app** from [GitHub Releases](https://github.com/RobbyAJM/api-lab/releases/latest):
   - **Windows:** `x64-setup.exe` or `.msi`
   - **macOS:** universal `.dmg` (Apple silicon and Intel)
   - **Linux:** `.deb`, `.rpm` or `.AppImage`

   After that, the app updates itself.
2. **Run the sync server** where you keep your data: a laptop, a VM or a team server. See [docs/self-hosting.md](docs/self-hosting.md).
3. **Sign in.** On the sign-in screen, set the server address (for example `http://localhost:8080`) and create an account on your server.

## FAQ

### Is API Lab a free alternative to Postman?
Yes. API Lab is free and open source under MIT or Apache-2.0. It covers the core Postman workflow of collections, environments, scripted tests, gRPC and request chaining. It adds FIX protocol support and stores your data on your own server instead of a vendor cloud.

### Why is API Lab so much smaller than Postman, Insomnia or Bruno?
Those apps are built on Electron, which bundles a full copy of Chromium and Node.js into every install. API Lab is built on Tauri with a Rust core. It uses the WebView already on your OS, and all networking is compiled Rust.

### Is API Lab faster?
Requests are sent by compiled Rust code on the `tokio` async runtime, not by JavaScript inside a browser engine, and nothing passes through a proxy or browser extension. The UI has no artificial loading screens, and every core action has a keyboard shortcut.

### Can I reuse my Postman test scripts?
Mostly. The common `pm.*` calls (`pm.test`, `pm.expect`, `pm.environment`, `pm.variables`, `pm.request`, `pm.response`) work in HTTP and gRPC scripts. See [what is supported](docs/migrating-from-postman.md).

### Can I get my collections out again?
Yes. **Export…** in the menu of a collection or folder, and **Export** on the environments page, save API Lab JSON (everything, for backups and git) or Postman v2.1 (HTTP requests). Secrets are left blank unless you include them, and Local values are never exported ([details](docs/migrating-from-postman.md#back-to-postman)).

### Can I import a Postman, Insomnia or Bruno collection?
Postman: yes. **Import** in the sidebar reads Postman collections (v2.1 and v2.0), environments and globals, and lists everything it could not carry over ([details](docs/migrating-from-postman.md#bring-your-requests-over)). Insomnia: yes, from v5 (`.yaml`) and v4 (JSON) exports ([details](docs/comparisons/insomnia-alternative.md#moving-from-insomnia)). Bruno: yes, choose the folder of a `.yml` collection ([details](docs/comparisons/bruno-alternative.md#moving-from-bruno)); older `.bru` collections have to be migrated to YML in Bruno first. You can also paste cURL commands, or generate a whole collection from an OpenAPI/Swagger spec or a gRPC reflection endpoint.

### Does API Lab work offline?
Your requests go straight from your machine to your APIs. Collections and environments are stored on the sync server, so the app needs that server to be reachable. It can run on `localhost` on the same machine.

### Does API Lab support gRPC server reflection and streaming?
Yes. It uses `grpc.reflection.v1alpha` to discover services and supports unary, server-streaming, client-streaming and bidirectional streaming calls.

### Can I test FIX sessions over TLS?
Yes. FIX sessions connect over direct TCP, through an stunnel process API Lab manages, or through an external stunnel listener you already run.

### Does it support GraphQL or WebSocket requests?
Not yet. API Lab focuses on HTTP/REST, gRPC and FIX.

## Build from source

Requires Rust (stable), Node.js with pnpm, and Docker (or PostgreSQL 14+). Most of the UI's logic (cURL, specs, FIX, workflows, editor autocomplete, script chains and the response viewer) is Rust compiled to WebAssembly (`packages/app-logic`), so add the wasm target and the `wasm-bindgen` CLI once:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
```

```bash
cp .env.example .env            # set ENV_ENCRYPTION_KEY=$(openssl rand -hex 32)
docker compose up -d            # PostgreSQL with the schema applied
pnpm install
cargo run -p api-lab-server     # sync server on :8080
pnpm --filter @api-lab/desktop tauri dev
```

The server refuses to start without its own `ENV_ENCRYPTION_KEY`; for a throwaway local setup, `API_LAB_ALLOW_INSECURE_DEV_KEY=1` uses a public example key instead. The server's SQL queries are checked at compile time, so the database must be running before `cargo` builds the server. See [docs/self-hosting.md](docs/self-hosting.md) for production setup and upgrades.

## Repository structure

```text
api-lab/
├── apps/
│   ├── desktop/                 # Tauri v2 frontend (React 18, Vite, Tailwind CSS)
│   │   └── src-tauri/           # Native request runner (HTTP, gRPC, FIX + stunnel lifecycle)
│   └── server/                  # Axum sync server + WebSocket rooms + PostgreSQL
├── packages/
│   ├── app-logic/               # UI logic in Rust, loaded as WebAssembly (cURL, specs, FIX, workflows, editor, scripts)
│   ├── rust-core/               # Shared Rust models, AES-256-GCM crypto, variable engine
│   ├── grpc-client/             # Tonic reflection gRPC caller
│   ├── fix-client/              # FIX framing, initiator session state, stunnel config
│   └── api-types/               # Generated TypeScript definitions
├── migrations/                  # PostgreSQL schema (applied automatically on server start)
└── docs/                        # Guides, comparisons and assets
```

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

<a href="https://github.com/RobbyAJM/api-lab/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=RobbyAJM/api-lab" alt="API Lab contributors" />
</a>

## Third-party notices

Bundled FIX 4.2 and FIX 4.4 dictionary data includes QuickFIX/FIX Repository structure and Apache-2.0 FIX Orchestra descriptions. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution and license details.

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE) at your option.
