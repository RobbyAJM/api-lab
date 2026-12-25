# Self-hosting the API Lab sync server

API Lab has no vendor cloud. Workspaces, collections, environments and workflows are stored on a sync server that you run: a single Rust (Axum + SQLx) binary backed by PostgreSQL. Run it on your own machine for solo use, or on a VM or team server to collaborate in real time.

```text
API Lab desktop ──HTTP + WebSocket──▶ api-lab-server (Rust) ──▶ PostgreSQL
       │
       └──── your API requests (HTTP, gRPC, FIX) go directly from the desktop app to your services
```

The sync server never proxies your API traffic. It only stores and syncs workspace data.

## Requirements

- Rust (stable) to build the server
- PostgreSQL 14 or newer, or Docker to run the bundled `docker-compose.yml`

## 1. Configure

```bash
git clone https://github.com/RobbyAJM/api-lab.git
cd api-lab
cp .env.example .env
```

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | HTTP and WebSocket port | `8080` |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://root:root@localhost:5432/api_lab?sslmode=disable` |
| `ENV_ENCRYPTION_KEY` | **Required.** 64 hex characters (32 bytes) used to encrypt sensitive environment values, invitation codes, and TOTP 2FA secrets at rest with AES-256-GCM | none |
| `API_LAB_ALLOW_INSECURE_DEV_KEY` | Local development only: `1` lets the server start with the public example key (and logs a warning) | unset |
| `API_LAB_2FA_ENABLED` | Enable authenticator-based (TOTP) two-factor authentication and workspace-level `require_2fa` policies (`true`/`1` to enable) | `false` |
| `API_LAB_2FA_REQUIRED` | Require every user on this server to enable 2FA before accessing workspace resources (requires `API_LAB_2FA_ENABLED=true`) | `false` |
| `RUST_LOG` | Log filter | `info,api_lab=debug` |

> [!IMPORTANT]
> The server refuses to start if `ENV_ENCRYPTION_KEY` is missing, malformed, or equal to the public example key. Keep the key safe: if it is lost, encrypted values can't be read.
>
> **Upgrading from a build that defaulted to the example key:** data encrypted with that key (sensitive environment values and invitation codes) can't be read under a new key. Set a new key, then re-enter sensitive values and re-issue invitation codes. Until then, `API_LAB_ALLOW_INSECURE_DEV_KEY=1` keeps the server starting with the old key; use that only if the data isn't sensitive.

Generate a key with either:

```bash
openssl rand -hex 32
```

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })
```

## 2. Start PostgreSQL

```bash
docker compose up -d
```

This starts PostgreSQL 16 on `127.0.0.1:5432` and applies the schema in `migrations/` when the database is first created. The schema has to exist before the server is compiled, because the server's SQL queries are checked against it at compile time.

If port 5432 is taken, set `POSTGRES_PORT` (for example `POSTGRES_PORT=5433 docker compose up -d`) and change the port in `DATABASE_URL`. To change the credentials, set `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` before the first start, and match `DATABASE_URL`.

**Using your own PostgreSQL instead:** create a database, then apply every file in `migrations/` in name order with `psql -v ON_ERROR_STOP=1 -f <file>` before building.

## 3. Build and run the server

```bash
cargo build --release -p api-lab-server
./target/release/api-lab-server        # on Windows: .\target\release\api-lab-server.exe
```

Run it from the repository root so it picks up `.env`, or provide the variables through your process manager (systemd, a Windows service, etc.). The server listens on `0.0.0.0:$PORT` and applies any pending migrations on startup. Its startup log shows the database host and name with the password redacted.

## 4. Connect the desktop app

1. Install API Lab from [GitHub Releases](https://github.com/RobbyAJM/api-lab/releases/latest).
2. On the sign-in screen, set the **server address**, for example `http://localhost:8080` or `https://api-lab.example.com`.
3. Create an account, then create a workspace and invite teammates with an invitation code.

## Running it for a team

- **Put TLS in front.** The server speaks plain HTTP. Use a reverse proxy that supports WebSockets. For example, with [Caddy](https://caddyserver.com/), which provisions HTTPS automatically:

  ```text
  api-lab.example.com {
      reverse_proxy 127.0.0.1:8080
  }
  ```

- **Keep PostgreSQL private.** The bundled compose file binds it to `127.0.0.1` only.
- **Back up** the database with `pg_dump`, and store `ENV_ENCRYPTION_KEY` separately from the backups.

## Upgrading

```bash
git pull
# Apply new migrations first; the build checks queries against the schema
docker compose exec db sh -c 'for f in /docker-entrypoint-initdb.d/*.sql; do psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f "$f"; done'
cargo build --release -p api-lab-server
# then restart api-lab-server
```

Re-applying migrations that already ran is safe. The command works the same in bash and PowerShell. Desktop apps update themselves from GitHub Releases.

The app and the server have the same version numbers. They don't have to be equal, but upgrade the server first when a release needs a newer one: the app says so in **Settings → Updates** before you install it, and shows **Server outdated** in the top bar when it is connected to a server that may be too old. These are warnings; nothing is blocked.
