#!/usr/bin/env node
/**
 * Builds the `api-lab-mcp` stdio sidecar (packages/mcp-stdio-bridge) and copies it to
 * apps/desktop/src-tauri/binaries/api-lab-mcp-<target-triple>[.exe], where Tauri's
 * `bundle.externalBin` expects it. Tauri then ships it next to the app executable.
 *
 * Usage: node scripts/build-mcp-sidecar.mjs [--target <triple>]
 *   Without --target: the host triple. `universal-apple-darwin` builds both macOS
 *   architectures, copies each as api-lab-mcp-<arch>-apple-darwin, and joins them with
 *   `lipo` into api-lab-mcp-universal-apple-darwin (Tauri needs all three).
 *
 * Only release builds need it (see tauri.sidecar.conf.json); `tauri dev` and `cargo test` do not.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE = 'mcp-stdio-bridge';
export const BINARY = 'api-lab-mcp';
export const UNIVERSAL_MAC = 'universal-apple-darwin';
const MAC_ARCHES = ['x86_64-apple-darwin', 'aarch64-apple-darwin'];

/** `host: x86_64-pc-windows-msvc` line of `rustc -vV`. */
export function parseHostTriple(rustcVersionOutput) {
  const match = /^host:\s*(\S+)\s*$/m.exec(rustcVersionOutput ?? '');
  return match ? match[1] : null;
}

export function isWindowsTriple(triple) {
  return triple.includes('windows');
}

/** File name Tauri looks for in `binaries/`. */
export function sidecarFileName(triple) {
  return `${BINARY}-${triple}${isWindowsTriple(triple) ? '.exe' : ''}`;
}

/** Built binary for one concrete triple. Without an explicit --target cargo uses target/release. */
export function builtBinaryPath(root, triple, explicitTarget) {
  const exe = `${BINARY}${isWindowsTriple(triple) ? '.exe' : ''}`;
  return explicitTarget
    ? path.join(root, 'target', triple, 'release', exe)
    : path.join(root, 'target', 'release', exe);
}

export function cargoBuildArgs(triple, explicitTarget) {
  const args = ['build', '-p', PACKAGE, '--release'];
  if (explicitTarget) args.push('--target', triple);
  return args;
}

/** Concrete triples to compile for the requested one. */
export function buildTriples(triple) {
  return triple === UNIVERSAL_MAC ? MAC_ARCHES : [triple];
}

export function parseArgs(argv) {
  const index = argv.indexOf('--target');
  return { target: index >= 0 ? argv[index + 1] ?? null : null };
}

export function buildSidecar({ root, target, exec = execFileSync, log = console.log }) {
  const explicit = Boolean(target);
  const triple = target ?? parseHostTriple(exec('rustc', ['-vV'], { encoding: 'utf8' }));
  if (!triple) throw new Error('could not determine the Rust host triple (rustc -vV)');

  const triples = buildTriples(triple);
  for (const t of triples) {
    log(`building ${BINARY} for ${t}`);
    exec('cargo', cargoBuildArgs(t, explicit || triples.length > 1), { cwd: root, stdio: 'inherit' });
  }

  const outDir = path.join(root, 'apps', 'desktop', 'src-tauri', 'binaries');
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, sidecarFileName(triple));
  if (triple === UNIVERSAL_MAC) {
    // `tauri build --target universal-apple-darwin` compiles each architecture on its own,
    // and each of those builds checks `externalBin` for its own triple, so the per-arch
    // binaries must sit in `binaries/` too. Only the final bundle uses the universal file.
    const inputs = MAC_ARCHES.map((t) => builtBinaryPath(root, t, true));
    MAC_ARCHES.forEach((t, i) => {
      const archDest = path.join(outDir, sidecarFileName(t));
      fs.copyFileSync(inputs[i], archDest);
      fs.chmodSync(archDest, 0o755);
      log(`wrote ${path.relative(root, archDest)}`);
    });
    exec('lipo', ['-create', '-output', dest, ...inputs], { stdio: 'inherit' });
  } else {
    fs.copyFileSync(builtBinaryPath(root, triple, explicit), dest);
  }
  if (!isWindowsTriple(triple)) fs.chmodSync(dest, 0o755);
  log(`wrote ${path.relative(root, dest)}`);
  return dest;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    buildSidecar({ root, target: parseArgs(process.argv.slice(2)).target });
  } catch (error) {
    console.error(`build-mcp-sidecar: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
