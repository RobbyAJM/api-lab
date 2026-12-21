#!/usr/bin/env node
/**
 * Builds packages/app-logic as WebAssembly and generates its JavaScript bindings in
 * apps/desktop/src/wasm/app-logic/ (git-ignored), which the desktop UI imports.
 *
 * Usage: node scripts/build-app-logic.mjs [--debug]
 *
 * Needs the `wasm32-unknown-unknown` Rust target and the `wasm-bindgen` CLI at exactly the
 * version of the `wasm-bindgen` crate in Cargo.lock:
 *   rustup target add wasm32-unknown-unknown
 *   cargo install wasm-bindgen-cli --version <version> --locked
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE = 'app-logic';
export const WASM_TARGET = 'wasm32-unknown-unknown';
export const OUT_DIR = path.join('apps', 'desktop', 'src', 'wasm', 'app-logic');

/** Version of the `wasm-bindgen` crate locked in Cargo.lock. */
export function lockedWasmBindgenVersion(cargoLock) {
  const match = /\[\[package\]\]\s*name = "wasm-bindgen"\s*version = "([^"]+)"/.exec(cargoLock ?? '');
  return match ? match[1] : null;
}

/** Version printed by `wasm-bindgen --version` (`wasm-bindgen 0.2.130`). */
export function parseCliVersion(output) {
  const match = /wasm-bindgen\s+(\d+\.\d+\.\d+)/.exec(output ?? '');
  return match ? match[1] : null;
}

export function cargoBuildArgs(release) {
  const args = ['build', '-p', PACKAGE, '--lib', '--target', WASM_TARGET];
  if (release) args.push('--release');
  return args;
}

/** `target_directory` from `cargo metadata` output, or null when it cannot be read. */
export function parseTargetDirectory(metadataJson) {
  try {
    const dir = JSON.parse(metadataJson ?? '').target_directory;
    return typeof dir === 'string' && dir ? dir : null;
  } catch {
    return null;
  }
}

/** Where Cargo writes the module: its target directory honours CARGO_TARGET_DIR and build.target-dir. */
export function builtWasmPath(targetDir, release) {
  return path.join(targetDir, WASM_TARGET, release ? 'release' : 'debug', 'app_logic.wasm');
}

function cargoTargetDirectory(root) {
  let metadata = null;
  try {
    metadata = execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    // Fall back to the default below.
  }
  return parseTargetDirectory(metadata) ?? path.join(root, 'target');
}

export function bindgenArgs(wasmPath, outDir) {
  return ['--target', 'web', '--out-dir', outDir, '--out-name', 'app_logic', '--omit-default-module-path', wasmPath];
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const release = !process.argv.includes('--debug');
  const expected = lockedWasmBindgenVersion(fs.readFileSync(path.join(root, 'Cargo.lock'), 'utf8'));

  let installed = null;
  try {
    installed = parseCliVersion(execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' }));
  } catch {
    // Reported below.
  }
  if (!expected || installed !== expected) {
    const version = expected ?? '<version in Cargo.lock>';
    console.error(
      `wasm-bindgen ${version} is required (found ${installed ?? 'none'}). Install it with:\n` +
        `  rustup target add ${WASM_TARGET}\n` +
        `  cargo install wasm-bindgen-cli --version ${version} --locked`
    );
    process.exit(1);
  }

  run('cargo', cargoBuildArgs(release), root);
  const outDir = path.join(root, OUT_DIR);
  fs.mkdirSync(outDir, { recursive: true });
  run('wasm-bindgen', bindgenArgs(builtWasmPath(cargoTargetDirectory(root), release), outDir), root);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
