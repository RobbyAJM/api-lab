# API Lab Nix flake

Builds the Tauri desktop app from source against nixpkgs' GTK 3 / WebKitGTK 4.1
stack. No prebuilt `.deb`/AppImage, no patchelf on a foreign binary.

## Usage

```bash
nix run github:RobbyAJM/api-lab          # run without installing
nix build github:RobbyAJM/api-lab        # ./result/bin/api-lab-desktop
nix profile install github:RobbyAJM/api-lab
nix develop                              # cargo + rustc + node + pnpm + cargo-tauri
```

As a flake input:

```nix
{
  inputs.api-lab.url = "github:RobbyAJM/api-lab";
  # ...
  environment.systemPackages = [ inputs.api-lab.packages.${system}.default ];
  # or: nixpkgs.overlays = [ inputs.api-lab.overlays.default ];
}
```

## How it works

- `nix/package.nix` is a `rustPlatform.buildRustPackage` pinned to `Cargo.lock`.
- `apps/desktop/src-tauri` is the `buildAndTestSubdir`, because the workspace root
  also contains the sync server.
- Frontend assets are built with pnpm **before** `cargo tauri build`, since
  `tauri::generate_context!` embeds `apps/desktop/dist` at compile time.
- `fetchPnpmDeps` (fetcher v3) vendors `node_modules`, so the pnpm install step
  runs offline inside the sandbox.
- `cargo-tauri.hook` produces the `.deb` bundle internally and installs
  `bin/api-lab-desktop`, the icons and the desktop entry into `$out`.

## Maintenance

When a new `v*` tag lands:

1. Bump `version` in `nix/package.nix` (or in `flake.nix` if refactored).
2. Run `nix build` — it reports the new hashes on mismatch:
   - source: rebuild with `lib.fakeHash` on `src`.
   - pnpm: `nix build .#api-lab.pnpmDeps` fails with the expected `got:` hash.

```bash
nix build .#api-lab 2>&1 | grep -E 'got|specified'
```

## Notes

- Linux only. macOS/Windows bundles are not covered by this derivation.
- The dev shell mirrors the build inputs, so `cargo tauri dev` works on NixOS
  without system packages.
