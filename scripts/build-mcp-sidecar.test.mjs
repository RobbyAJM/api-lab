import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSidecar,
  buildTriples,
  builtBinaryPath,
  cargoBuildArgs,
  parseArgs,
  parseHostTriple,
  sidecarFileName,
} from './build-mcp-sidecar.mjs';

describe('build-mcp-sidecar', () => {
  it('parses the host triple from rustc -vV', () => {
    const out = 'rustc 1.99.1 (58cf8f9c3 2026-10-13)\nbinary: rustc\nhost: x86_64-pc-windows-msvc\nrelease: 1.99.1\n';
    assert.equal(parseHostTriple(out), 'x86_64-pc-windows-msvc');
    assert.equal(parseHostTriple('nothing'), null);
  });

  it('names files the way Tauri externalBin expects', () => {
    assert.equal(sidecarFileName('x86_64-pc-windows-msvc'), 'api-lab-mcp-x86_64-pc-windows-msvc.exe');
    assert.equal(sidecarFileName('x86_64-unknown-linux-gnu'), 'api-lab-mcp-x86_64-unknown-linux-gnu');
    assert.equal(sidecarFileName('universal-apple-darwin'), 'api-lab-mcp-universal-apple-darwin');
  });

  it('builds both architectures for universal macOS', () => {
    assert.deepEqual(buildTriples('universal-apple-darwin'), ['x86_64-apple-darwin', 'aarch64-apple-darwin']);
    assert.deepEqual(buildTriples('x86_64-unknown-linux-gnu'), ['x86_64-unknown-linux-gnu']);
  });

  it('cargo args and output paths follow --target', () => {
    assert.deepEqual(cargoBuildArgs('x', false), ['build', '-p', 'mcp-stdio-bridge', '--release']);
    assert.deepEqual(cargoBuildArgs('x', true), ['build', '-p', 'mcp-stdio-bridge', '--release', '--target', 'x']);
    assert.equal(builtBinaryPath('/r', 'x86_64-unknown-linux-gnu', false), path.join('/r', 'target', 'release', 'api-lab-mcp'));
    assert.equal(
      builtBinaryPath('/r', 'x86_64-pc-windows-msvc', true),
      path.join('/r', 'target', 'x86_64-pc-windows-msvc', 'release', 'api-lab-mcp.exe')
    );
  });

  it('parses --target', () => {
    assert.deepEqual(parseArgs(['--target', 'aarch64-apple-darwin']), { target: 'aarch64-apple-darwin' });
    assert.deepEqual(parseArgs([]), { target: null });
  });

  it('copies the host build into binaries/', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const built = path.join(root, 'target', 'release', 'api-lab-mcp');
    fs.mkdirSync(path.dirname(built), { recursive: true });
    fs.writeFileSync(built, 'bin');
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      return cmd === 'rustc' ? 'host: x86_64-unknown-linux-gnu\n' : '';
    };
    const dest = buildSidecar({ root, target: null, exec, log: () => {} });
    assert.equal(dest, path.join(root, 'apps', 'desktop', 'src-tauri', 'binaries', 'api-lab-mcp-x86_64-unknown-linux-gnu'));
    assert.equal(fs.readFileSync(dest, 'utf8'), 'bin');
    assert.deepEqual(calls, ['rustc -vV', 'cargo build -p mcp-stdio-bridge --release']);
  });

  it('joins macOS architectures with lipo and keeps per-arch copies for tauri', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-mac-'));
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'cargo') {
        const triple = args[args.indexOf('--target') + 1];
        const built = builtBinaryPath(root, triple, true);
        fs.mkdirSync(path.dirname(built), { recursive: true });
        fs.writeFileSync(built, triple);
      }
      if (cmd === 'lipo') fs.writeFileSync(args[2], 'fat');
      return '';
    };
    const dest = buildSidecar({ root, target: 'universal-apple-darwin', exec, log: () => {} });
    assert.equal(calls.length, 3);
    assert.match(calls[0], /--target x86_64-apple-darwin$/);
    assert.match(calls[1], /--target aarch64-apple-darwin$/);
    assert.match(calls[2], /^lipo -create -output .*api-lab-mcp-universal-apple-darwin /);

    const binaries = path.join(root, 'apps', 'desktop', 'src-tauri', 'binaries');
    assert.equal(dest, path.join(binaries, 'api-lab-mcp-universal-apple-darwin'));
    assert.equal(fs.readFileSync(dest, 'utf8'), 'fat');
    // Each per-arch `tauri build` step resolves externalBin with its own triple.
    for (const triple of ['x86_64-apple-darwin', 'aarch64-apple-darwin']) {
      assert.equal(fs.readFileSync(path.join(binaries, `api-lab-mcp-${triple}`), 'utf8'), triple);
    }
  });
});
