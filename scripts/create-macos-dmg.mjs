#!/usr/bin/env node
/**
 * Packs a macOS app bundle into a compressed disk image.
 *
 * Usage: node scripts/create-macos-dmg.mjs <path/to/App.app> <output.dmg>
 *
 * `hdiutil` first copies the app into a temporary image. Two things go wrong with it on CI:
 *   - It picks the size of that image itself, and can stop with "No space left on device"
 *     although the disk has plenty. The size is set here; unused space is compressed away.
 *   - Now and then it stops with "Resource busy", and works when tried again.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ATTEMPTS = 5;
const MB = 1024 * 1024;

/** Bytes of all files below `dir`. Links are not followed. */
export function directoryBytes(dir) {
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    bytes += entry.isDirectory() ? directoryBytes(full) : fs.lstatSync(full).size;
  }
  return bytes;
}

/** Size of the temporary image: twice the app, and room for the file system itself. */
export function imageMegabytes(appBytes) {
  return Math.ceil(appBytes / MB) * 2 + 64;
}

export function hdiutilArgs(app, dmg, megabytes) {
  return [
    'create',
    '-volname', path.basename(app, '.app'),
    '-srcfolder', app,
    '-size', `${megabytes}m`,
    '-ov',
    '-format', 'UDZO',
    '-imagekey', 'zlib-level=9',
    dmg,
  ];
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function createDmg({ app, dmg, exec = execFileSync, wait = pause, log = console.log }) {
  if (!fs.existsSync(app)) throw new Error(`app not found: ${app}`);
  const bytes = directoryBytes(app);
  const megabytes = imageMegabytes(bytes);
  log(`app: ${Math.ceil(bytes / MB)} MB, temporary image: ${megabytes} MB`);
  fs.mkdirSync(path.dirname(dmg), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      exec('hdiutil', hdiutilArgs(app, dmg, megabytes), { stdio: 'inherit' });
      return;
    } catch (error) {
      if (attempt === ATTEMPTS) throw new Error(`hdiutil failed ${ATTEMPTS} times: ${error.message}`);
      log(`hdiutil failed (attempt ${attempt} of ${ATTEMPTS}), trying again`);
      wait(attempt * 3000);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [app, dmg] = process.argv.slice(2);
  try {
    if (!app || !dmg) throw new Error('usage: create-macos-dmg.mjs <App.app> <output.dmg>');
    createDmg({ app, dmg });
  } catch (error) {
    console.error(`create-macos-dmg: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
