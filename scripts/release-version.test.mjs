import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  check,
  isMainPush,
  parseRemoteTags,
  parseVersion,
  planRelease,
  minServerVersion,
  readWorkspaceVersion,
  releaseNotes,
  workspaceVersion,
} from './release-version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_PUSH = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'new' };
const REMOTE = [
  'obj1\trefs/tags/v0.1.298',
  'old\trefs/tags/v0.1.298^{}',
  'light\trefs/tags/v0.1.0',
  'obj2\trefs/tags/v0.1.99',
  'older\trefs/tags/v0.1.99^{}',
  '',
].join('\n');

const plan = (version, overrides = {}) =>
  planRelease({ version, tags: parseRemoteTags(REMOTE), commit: 'new', isMainPush: true, ...overrides });

test('only MAJOR.MINOR.PATCH is a version', () => {
  assert.deepEqual(parseVersion('1.20.3'), [1, 20, 3]);
  for (const bad of ['1.0', 'v1.0.0', '1.0.0-rc.1', '1.0.0+abc', '01.0.0', ' 1.0.0', '', undefined]) {
    assert.equal(parseVersion(bad), null, String(bad));
  }
});

test('the version is read from [workspace.package] only', () => {
  const toml = [
    '[package]',
    'version = "9.9.9"',
    '[workspace.package]',
    'edition = "2021"',
    'version = "1.2.3" # released by the release PR',
    '[workspace.dependencies]',
    'version = "8.8.8"',
  ];
  assert.equal(readWorkspaceVersion(toml.join('\n')), '1.2.3');
  assert.equal(readWorkspaceVersion(toml.join('\r\n')), '1.2.3');
  assert.throws(() => readWorkspaceVersion('[package]\nversion = "1.0.0"\n'), /workspace\.package/);
});

test('remote tags map to commits, not to tag objects', () => {
  assert.deepEqual(
    [...parseRemoteTags(REMOTE)],
    [['v0.1.298', 'old'], ['v0.1.0', 'light'], ['v0.1.99', 'older']]
  );
  assert.equal(parseRemoteTags('').size, 0);
});

test('a merge that keeps the released version publishes nothing', () => {
  assert.deepEqual(plan('0.1.298'), { version: '0.1.298', tag: 'v0.1.298', release: false });
});

test('a push to main with a new version is a release', () => {
  assert.deepEqual(plan('1.0.0'), { version: '1.0.0', tag: 'v1.0.0', release: true });
  assert.equal(plan('0.1.0', { tags: new Map() }).release, true);
});

test('pull requests and manual runs never publish', () => {
  assert.equal(plan('1.0.0', { isMainPush: false }).release, false);
  assert.equal(plan('0.1.298', { isMainPush: false, commit: 'old' }).release, false);
  assert.equal(isMainPush(MAIN_PUSH), true);
  assert.equal(isMainPush({ ...MAIN_PUSH, GITHUB_EVENT_NAME: 'workflow_dispatch' }), false);
  assert.equal(isMainPush({ ...MAIN_PUSH, GITHUB_REF: 'refs/heads/feat/x' }), false);
});

test('re-running a release that failed after tagging finishes it', () => {
  assert.equal(plan('0.1.298', { commit: 'old' }).release, true);
});

test('a version below the newest tag is refused, compared as numbers', () => {
  assert.throws(() => plan('0.1.297'), /lower than the released 0\.1\.298/);
  assert.throws(() => plan('0.1.100'), /lower than/);
  assert.throws(() => plan('1.0.0-rc.1'), /MAJOR\.MINOR\.PATCH/);
});

const cargoToml = (version, minimum) =>
  `[workspace.package]\nversion = "${version}"\n\n[workspace.metadata.api-lab]\nmin-server-version = "${minimum}"\n`;

test('the oldest supported server is a version that exists', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'min-server-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = (text) => {
    fs.writeFileSync(path.join(root, 'Cargo.toml'), text);
    return minServerVersion(root);
  };
  assert.equal(read(cargoToml('1.4.0', '0.1.298')), '0.1.298');
  assert.equal(read(cargoToml('2.0.0', '2.0.0')), '2.0.0');
  assert.throws(() => read(cargoToml('1.4.0', '1.5.0')), /higher than the version/);
  assert.throws(() => read(cargoToml('1.4.0', '1.4')), /not MAJOR\.MINOR\.PATCH/);
  assert.throws(() => read('[workspace.package]\nversion = "1.0.0"\n'), /no \[workspace\.metadata\.api-lab\]/);
  assert.match(minServerVersion(), /^\d+\.\d+\.\d+$/);
});

test('check writes the decision for the workflow, and needs notes for a new version', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-version-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), cargoToml('1.0.0', '0.1.298'));
  const output = path.join(root, 'output');
  const env = { ...MAIN_PUSH, GITHUB_OUTPUT: output };
  const changelog = path.join(root, 'CHANGELOG.md');

  fs.writeFileSync(changelog, '# Changelog\n');
  assert.throws(() => check({ root, env, exec: () => REMOTE, log: () => {} }), /no notes for 1\.0\.0/);
  assert.throws(() => releaseNotes(root), /no notes for 1\.0\.0/);
  assert.equal(fs.existsSync(output), false);

  fs.writeFileSync(changelog, '# Changelog\n\n## 1.0.0 - 2026-12-25\n\n### Upgrading\n\nNothing.\n');
  assert.equal(releaseNotes(root), '### Upgrading\n\nNothing.');
  check({ root, env, exec: () => REMOTE, log: () => {} });
  assert.equal(fs.readFileSync(output, 'utf8'), 'version=1.0.0\ntag=v1.0.0\nrelease=true\n');

  const offline = () => {
    throw new Error('could not read from remote');
  };
  assert.throws(() => check({ root, env, exec: offline, log: () => {} }), /remote/);
});

test('the repository has one version, in Cargo.toml', () => {
  assert.ok(parseVersion(workspaceVersion(ROOT)));
  const tauriDir = path.join(ROOT, 'apps', 'desktop', 'src-tauri');
  for (const name of fs.readdirSync(tauriDir).filter((file) => /^tauri.*\.conf\.json$/.test(file))) {
    const config = JSON.parse(fs.readFileSync(path.join(tauriDir, name), 'utf8'));
    assert.equal(config.version, undefined, `${name} must not set a version; Tauri uses Cargo.toml`);
  }
  const lock = fs.readFileSync(path.join(ROOT, 'Cargo.lock'), 'utf8');
  assert.match(lock, new RegExp(`name = "api-lab-desktop"\\r?\\nversion = "${workspaceVersion(ROOT)}"`));
});
