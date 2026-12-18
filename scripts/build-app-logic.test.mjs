import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  bindgenArgs,
  builtWasmPath,
  cargoBuildArgs,
  lockedWasmBindgenVersion,
  parseCliVersion,
} from './build-app-logic.mjs';

test('reads the locked wasm-bindgen crate version, not its helper crates', () => {
  const lock = [
    '[[package]]',
    'name = "wasm-bindgen-macro"',
    'version = "0.2.130"',
    '',
    '[[package]]',
    'name = "wasm-bindgen"',
    'version = "0.2.129"',
  ].join('\n');
  assert.equal(lockedWasmBindgenVersion(lock), '0.2.129');
  assert.equal(lockedWasmBindgenVersion(''), null);
});

test('parses the CLI version', () => {
  assert.equal(parseCliVersion('wasm-bindgen 0.2.130\n'), '0.2.130');
  assert.equal(parseCliVersion('command not found'), null);
});

test('builds the library for the wasm target', () => {
  assert.deepEqual(cargoBuildArgs(true), ['build', '-p', 'app-logic', '--lib', '--target', 'wasm32-unknown-unknown', '--release']);
  assert.deepEqual(cargoBuildArgs(false), ['build', '-p', 'app-logic', '--lib', '--target', 'wasm32-unknown-unknown']);
  assert.equal(builtWasmPath('/r', true), path.join('/r', 'target', 'wasm32-unknown-unknown', 'release', 'app_logic.wasm'));
  assert.equal(builtWasmPath('/r', false), path.join('/r', 'target', 'wasm32-unknown-unknown', 'debug', 'app_logic.wasm'));
});

test('generates web bindings named app_logic', () => {
  const args = bindgenArgs('in.wasm', 'out');
  assert.deepEqual(args.slice(0, 2), ['--target', 'web']);
  assert.ok(args.includes('--omit-default-module-path'));
  assert.equal(args.at(-1), 'in.wasm');
});
