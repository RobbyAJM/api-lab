# Security policy

## Supported versions

Security fixes go into the latest release. The desktop app updates itself from [GitHub Releases](https://github.com/RobbyAJM/api-lab/releases). Self-hosted servers should be upgraded by following [docs/self-hosting.md](docs/self-hosting.md#upgrading).

## Reporting a vulnerability

Please report vulnerabilities privately. Don't open a public issue.

1. Go to the repository's **Security** tab and choose **Report a vulnerability**. This opens a private advisory that only the maintainers can see.
2. If that option isn't available, open an issue that says only that you have a security report and need a private contact. Don't include any details.

Please include the affected component (desktop app, sync server or a package), the version, reproduction steps, and the impact you see. We aim to acknowledge reports within a few days and will credit you in the advisory unless you prefer otherwise.

## Scope notes for self-hosters

- **`ENV_ENCRYPTION_KEY`** encrypts sensitive environment values and invitation codes at rest with AES-256-GCM. The server refuses to start without a key of its own; `API_LAB_ALLOW_INSECURE_DEV_KEY=1` is for throwaway local setups only.
- The sync server speaks plain HTTP. Put it behind a TLS-terminating reverse proxy before exposing it beyond `localhost`.
- Keep PostgreSQL off the public network. The bundled `docker-compose.yml` binds it to `127.0.0.1`.
