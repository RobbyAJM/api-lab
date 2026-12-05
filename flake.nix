{
  description = "API Lab — local-first HTTP REST, gRPC & FIX workbench";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs =
    {
      self,
      nixpkgs,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: rec {
        api-lab = pkgs.callPackage ./nix/package.nix { src = self; };
        default = api-lab;
      });

      overlays.default = final: _prev: {
        api-lab = final.callPackage ./nix/package.nix { src = self; };
      };

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ self.packages.${pkgs.stdenv.hostPlatform.system}.api-lab ];
          packages = [
            pkgs.cargo
            pkgs.rustc
            pkgs.nodejs
            pkgs.pnpm_10
            pkgs.cargo-tauri
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
