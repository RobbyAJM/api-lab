{
  lib,
  fetchPnpmDeps,
  pnpm_10,
  pnpmConfigHook,
  nodejs,
  rustPlatform,
  cargo-tauri,
  pkg-config,
  wrapGAppsHook3,
  # Runtime GTK/WebKit stack used by the Tauri webview.
  glib,
  glib-networking,
  gtk3,
  gdk-pixbuf,
  cairo,
  pango,
  harfbuzz,
  libsoup_3,
  webkitgtk_4_1,
  libappindicator-gtk3,
  librsvg,
  openssl,
  dbus,
  at-spi2-atk,
  libdrm,
  mesa,
  udev,
  wayland,
  libx11,
  libxcursor,
  libxi,
  libxrandr,
  libxext,
  libxcb,
  # Source tree; the flake passes `self` so builds always match the checkout.
  src,
}:

let
  pname = "api-lab";
  # Keep in sync with the newest `v*` git tag (see scripts/sync-version.mjs).
  version = "0.1.183";
in
rustPlatform.buildRustPackage {
  inherit pname version src;

  cargoLock.lockFile = "${src}/Cargo.lock";

  # `tauri::generate_context!` embeds `apps/desktop/dist`, so the Vite frontend
  # must be built before cargo runs. Building the .deb bundle lets
  # cargo-tauri.hook install the binary, icons and desktop entry for us.
  buildAndTestSubdir = "apps/desktop/src-tauri";

  pnpmDeps = fetchPnpmDeps {
    inherit pname version src;
    pnpm = pnpm_10;
    fetcherVersion = 3;
    hash = "sha256-Cq6K0LOarte+04/oUTdGNQwBZwTVlVr/fOhysL0QIBw=";
  };

  nativeBuildInputs = [
    cargo-tauri.hook
    nodejs
    pnpm_10
    pnpmConfigHook
    pkg-config
    wrapGAppsHook3
  ];

  buildInputs = [
    glib
    # Provides the GIO TLS backend (libgiognutls.so). Without it wrapGAppsHook3
    # never adds it to GIO_EXTRA_MODULES and every https:// fetch inside the
    # webview fails with the opaque "Load failed" error.
    glib-networking
    gtk3
    gdk-pixbuf
    cairo
    pango
    harfbuzz
    libsoup_3
    webkitgtk_4_1
    libappindicator-gtk3
    librsvg
    openssl
    dbus
    at-spi2-atk
    libdrm
    mesa
    udev
    wayland
    libx11
    libxcursor
    libxi
    libxrandr
    libxext
    libxcb
  ];

  # The tarball has no `.git`, so scripts/sync-version.mjs cannot read a tag;
  # set the version explicitly to keep the About dialog in sync with the build.
  preBuild = ''
    sed -i 's/"version": "[^"]*"/"version": "${version}"/' \
      apps/desktop/src-tauri/tauri.conf.json

    pnpm --filter @api-lab/desktop build
  '';

  postInstall = ''
    substituteInPlace "$out/share/applications/API Lab.desktop" \
      --replace-fail "Exec=api-lab-desktop" "Exec=$out/bin/api-lab-desktop" \
      --replace-fail "Categories=" "Categories=Development;"
  '';

  meta = {
    description = "High-density, keyboard-driven HTTP REST, gRPC and FIX workbench";
    homepage = "https://github.com/RobbyAJM/api-lab";
    changelog = "https://github.com/RobbyAJM/api-lab/releases";
    license = with lib.licenses; [
      mit
      asl20
    ];
    mainProgram = "api-lab-desktop";
    platforms = lib.platforms.linux;
    sourceProvenance = with lib.sourceTypes; [ fromSource ];
  };
}
