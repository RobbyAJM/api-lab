import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readLog } from './conventional-commits.mjs';
import { chooseBump, draftSection, insertSection, nextVersion, prepare, setWorkspaceVersion } from './release-prepare.mjs';
import { changelogError, changelogSection } from './release-version.mjs';

const commits = (...headers) => readLog(headers.map((h) => `${h}\x1f\x1e\n`).join(''));

test('the next version', () => {
  assert.equal(nextVersion('0.1.298', 'major'), '1.0.0');
  assert.equal(nextVersion('1.4.2', 'major'), '2.0.0');
  assert.equal(nextVersion('1.4.2', 'minor'), '1.5.0');
  assert.equal(nextVersion('1.4.9', 'patch'), '1.4.10');
});

test('only the workspace version changes in Cargo.toml', () => {
  const toml = (version) =>
    ['[workspace]', 'version = "9"', '', '[workspace.package]', 'edition = "2021"', `version = "${version}" # one place`, '', '[workspace.dependencies]', 'axum = { version = "0.8" }', ''];
  for (const eol of ['\n', '\r\n']) {
    assert.equal(setWorkspaceVersion(toml('1.0.0').join(eol), '1.1.0'), toml('1.1.0').join(eol));
  }
  assert.throws(() => setWorkspaceVersion('[package]\nversion = "1.0.0"\n', '1.1.0'));
});

test('without an argument the commits choose the bump, and the causes are shown', () => {
  const { bump, messages } = chooseBump({ commits: commits('fix: a', 'feat: b', 'docs: c', 'Odd title') });
  assert.equal(bump, 'minor');
  assert.match(messages.join('\n'), /minor release:\n {2}feat: b\nNot a Conventional Commit.*\n {2}Odd title/);
});

test('a person can choose the bump, with a warning when it is too small', () => {
  assert.equal(chooseBump({ requested: 'major', commits: commits('fix: a') }).bump, 'major');
  assert.match(chooseBump({ requested: 'patch', commits: commits('feat!: a') }).messages.join('\n'), /Warning: you chose patch/);
  assert.throws(() => chooseBump({ requested: '1.2.0', commits: [] }), /major, minor or patch/);
  assert.throws(() => chooseBump({ commits: commits('docs: a') }), /No feature or fix/);
  assert.equal(chooseBump({ requested: 'patch', commits: commits('docs: a') }).bump, 'patch');
});

test('the draft groups changes and leaves out what users do not see', () => {
  const section = draftSection({
    version: '2.0.0',
    date: '2026-12-25',
    bump: 'major',
    commits: commits('feat(import)!: drop v2.0 files', 'feat: tabs', 'fix(http): headers', 'ci: cache'),
  });
  assert.equal(
    section,
    [
      '## 2.0.0 - 2026-12-25',
      '',
      '### Upgrading',
      '',
      'TODO: what stops working, and what to do about it.',
      '',
      '### Breaking changes',
      '',
      '- import: drop v2.0 files',
      '',
      '### New',
      '',
      '- tabs',
      '',
      '### Fixed',
      '',
      '- http: headers',
      '',
    ].join('\n')
  );
});

test('new sections go on top and can be read back', () => {
  const first = insertSection('# Changelog\n\nIntro.\n', '## 1.0.0 - 2026-01-01\n\n- a\n');
  assert.equal(first, '# Changelog\n\nIntro.\n\n## 1.0.0 - 2026-01-01\n\n- a\n');
  const second = insertSection(first, '## 1.0.10 - 2026-01-02\n\n- b\n');
  assert.equal(second, '# Changelog\n\nIntro.\n\n## 1.0.10 - 2026-01-02\n\n- b\n\n## 1.0.0 - 2026-01-01\n\n- a\n');
  assert.equal(changelogSection(second, '1.0.10'), '- b');
  assert.equal(changelogSection(second, '1.0.0'), '- a');
  assert.equal(changelogSection(second, '1.0.1'), null);
  assert.equal(insertSection('# C\r\n', '## 1.0.0\n\n- a\n'), '# C\r\n\r\n## 1.0.0\r\n\r\n- a\r\n');
});

test('a release needs finished notes, and a major one says how to upgrade', () => {
  const error = (body, version = '1.1.0') =>
    changelogError({ changelog: `# C\n\n## ${version} - 2026-01-01\n\n${body}\n`, version, newest: [1, 0, 0] });
  assert.equal(error('- a'), null);
  assert.match(error(''), /no notes for 1\.1\.0/);
  assert.match(changelogError({ changelog: '# C\n', version: '1.1.0', newest: [1, 0, 0] }), /release:prepare/);
  assert.match(error('### Upgrading\n\nTODO: x', '2.0.0'), /still has a TODO/);
  assert.match(error('- a', '2.0.0'), /Upgrading/);
  assert.equal(error('### Upgrading\n\nDo this.', '2.0.0'), null);
});

/** A repository with an `origin` whose last release is v1.0.0. */
function repository(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-prepare-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'work');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  fs.mkdirSync(root);
  execFileSync('git', ['init', '--quiet', '--bare', path.join(dir, 'origin.git')]);
  git('init', '--quiet', '-b', 'main');
  git('remote', 'add', 'origin', path.join(dir, 'origin.git'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[workspace.package]\nversion = "1.0.0"\n');
  fs.writeFileSync(path.join(root, 'Cargo.lock'), '');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# Changelog\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'chore(release): v1.0.0');
  git('tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
  git('push', '--quiet', '--tags', 'origin', 'main');

  const cargo = [];
  const exec = (command, args, options) =>
    command === 'cargo' ? void cargo.push(args) : execFileSync(command, args, { ...options, stdio: 'pipe' });
  const lines = [];
  const run = (requested) => prepare({ root, requested, date: '2026-12-25', exec, log: (line) => lines.push(line) });
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  return { root, git, run, read, cargo, lines };
}

test('prepare updates the three files and commits nothing', (t) => {
  const { git, run, read, cargo, lines } = repository(t);
  git('commit', '--quiet', '--allow-empty', '-m', 'feat: tabs', '-m', 'More text.');
  git('commit', '--quiet', '--allow-empty', '-m', 'fix: headers');
  const head = git('rev-parse', 'HEAD');

  assert.deepEqual(run(), { version: '1.1.0', bump: 'minor' });
  assert.match(read('Cargo.toml'), /version = "1\.1\.0"/);
  assert.equal(changelogSection(read('CHANGELOG.md'), '1.1.0'), '### New\n\n- tabs\n\n### Fixed\n\n- headers');
  assert.deepEqual(cargo, [['update', '--workspace', '--quiet']]);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.match(lines.join('\n'), /feat: tabs[\s\S]*1\.0\.0 -> 1\.1\.0[\s\S]*chore\(release\): v1\.1\.0/);
});

test('prepare refuses to start from the wrong place and then changes nothing', (t) => {
  const { git, root, run, read } = repository(t);
  assert.throws(() => run(), /No feature or fix/);
  assert.match(read('Cargo.toml'), /1\.0\.0/);

  git('commit', '--quiet', '--allow-empty', '-m', 'feat: newer');
  git('push', '--quiet', 'origin', 'main');
  git('reset', '--quiet', '--hard', 'v1.0.0');
  assert.throws(() => run('patch'), /behind origin\/main/);

  git('merge', '--quiet', '--ff-only', 'origin/main');
  fs.appendFileSync(path.join(root, 'CHANGELOG.md'), 'draft\n');
  assert.throws(() => run('patch'), /uncommitted/);

  git('checkout', '--quiet', '--', '.');
  run('patch');
  git('commit', '--quiet', '-am', 'chore(release): v1.0.1');
  assert.throws(() => run('patch'), /Cargo\.toml has 1\.0\.1, but the last release is 1\.0\.0/);
});
