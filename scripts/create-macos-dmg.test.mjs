import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPTS, createDmg, directoryBytes, hdiutilArgs, imageMegabytes } from './create-macos-dmg.mjs';

function fakeApp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'API Lab.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), Buffer.alloc(100));
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'bin'), Buffer.alloc(3 * 1024 * 1024));
  return { app, dmg: path.join(root, 'out', 'app.dmg') };
}

function run(files, failures) {
  const calls = [];
  const waits = [];
  const exec = (cmd, args) => {
    calls.push([cmd, args]);
    if (calls.length <= failures) throw new Error('Resource busy');
  };
  const go = () => createDmg({ ...files, exec, wait: (ms) => waits.push(ms), log: () => {} });
  return { go, calls, waits };
}

test('the image size follows the size of every file in the app', (t) => {
  const files = fakeApp(t);
  assert.equal(directoryBytes(files.app), 3 * 1024 * 1024 + 100);
  assert.equal(imageMegabytes(3 * 1024 * 1024 + 100), 72);
  const { go, calls } = run(files, 0);
  go();
  assert.deepEqual(calls, [['hdiutil', hdiutilArgs(files.app, files.dmg, 72)]]);
  assert.ok(fs.existsSync(path.dirname(files.dmg)));
});

test('the volume is named after the app and the size is passed on', () => {
  const args = hdiutilArgs(path.join('x', 'API Lab.app'), 'a.dmg', 214);
  assert.equal(args[args.indexOf('-volname') + 1], 'API Lab');
  assert.equal(args[args.indexOf('-size') + 1], '214m');
  assert.equal(args.at(-1), 'a.dmg');
});

test('a failure is tried again, with longer pauses', (t) => {
  const { go, calls, waits } = run(fakeApp(t), 2);
  go();
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [3000, 6000]);
});

test('it gives up after the last attempt', (t) => {
  const { go, calls } = run(fakeApp(t), Infinity);
  assert.throws(go, /failed 5 times: Resource busy/);
  assert.equal(calls.length, ATTEMPTS);
});

test('a missing app is reported before hdiutil runs', () => {
  const { go, calls } = run({ app: 'nowhere/X.app', dmg: 'x.dmg' }, 0);
  assert.throws(go, /app not found/);
  assert.equal(calls.length, 0);
});
