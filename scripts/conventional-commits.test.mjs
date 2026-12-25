import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHeader, readCommit, readLog, suggestBump, titleError } from './conventional-commits.mjs';

const log = (...messages) => messages.map(([subject, body = '']) => `${subject}\x1f${body}\x1e\n`).join('');
const bumpOf = (...messages) => suggestBump(readLog(log(...messages)));

test('a header is split into type, scope, breaking mark and text', () => {
  assert.deepEqual(parseHeader('feat(grpc)!: drop v1alpha'), {
    type: 'feat',
    scope: 'grpc',
    breaking: true,
    text: 'drop v1alpha',
  });
  assert.equal(parseHeader('fix: a: b').text, 'a: b');
  for (const bad of ['Fix: x', 'fix x', 'fix:x', 'fix: ', 'feat/http', 'wip: x', 'constructor: x', '', undefined]) {
    assert.equal(parseHeader(bad), null, String(bad));
  }
});

test('the largest change decides the bump', () => {
  assert.equal(bumpOf(['fix: a'], ['docs: b']), 'patch');
  assert.equal(bumpOf(['perf: a']), 'patch');
  assert.equal(bumpOf(['fix: a'], ['feat(ui): b'], ['ci: c']), 'minor');
  assert.equal(bumpOf(['feat: a'], ['fix!: b']), 'major');
  assert.equal(bumpOf(['docs: a'], ['ci: b'], ['refactor: c']), null);
  assert.equal(bumpOf(), null);
});

test('a BREAKING CHANGE footer counts, a mention in the text does not', () => {
  assert.equal(bumpOf(['refactor: a', 'Why.\n\nBREAKING CHANGE: the route is gone']), 'major');
  assert.equal(bumpOf(['fix: a', 'This is not a BREAKING CHANGE: really']), 'patch');
});

test('a merged pull request counts by its title', () => {
  const merge = ['Merge pull request #7 from o/feat/x', 'feat!: remove the old format'];
  assert.equal(bumpOf(merge, ['feat: remove the old format']), 'major');
  assert.equal(readCommit({ subject: "Merge branch 'main' into x" }), null);
  assert.equal(readCommit({ subject: 'Merge pull request #8 from o/x', body: '' }), null);
});

test('a header that repeats is listed once, and stays breaking', () => {
  const commits = readLog(
    log(['Merge pull request #7 from o/x', 'feat: a'], ['feat: a', 'BREAKING CHANGE: b'], ['feat: a'])
  );
  assert.equal(commits.length, 1);
  assert.equal(commits[0].breaking, true);
});

test('messages that follow no rule are kept, so a person can look at them', () => {
  const [commit] = readLog(log(['Fix/workflow minimap overlap']));
  assert.deepEqual([commit.header, commit.type, commit.bump], ['Fix/workflow minimap overlap', undefined, undefined]);
  assert.equal(bumpOf(['Rework storage', 'BREAKING CHANGE: old files']), 'major');
});

test('the commits of v0.1.298 give minor as written, and major once the breaking one is marked', () => {
  const breaking = 'resolve variables the same way everywhere, with nested values and built-ins';
  const others = [
    ['Merge pull request #101 from RobbyAJM/ci/macos-dmg-size', 'ci: give the macOS disk image a fixed size and retry it'],
    ['ci: give the macOS disk image a fixed size and retry it'],
    ['feat(server): import collections and environments in one transaction'],
    ['fix(http): keep repeated headers, compressed and binary response bodies'],
  ];
  assert.equal(bumpOf(...others, [`feat: ${breaking}`]), 'minor');
  assert.equal(bumpOf(...others, [`feat!: ${breaking}`]), 'major');
});

test('a pull request title must be a Conventional Commit', () => {
  assert.equal(titleError('feat(import)!: drop Postman v2.0'), null);
  assert.equal(titleError('chore(release): v1.0.0'), null);
  assert.match(titleError('Open Environments as workbench tabs'), /type\(scope\): text.*feat, fix/s);
  assert.match(titleError(''), /not a Conventional Commit/);
});
