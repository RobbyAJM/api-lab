/**
 * The version of API Lab lives in one place: `[workspace.package] version` in the root
 * Cargo.toml. The desktop app, the server, the web build and the release workflow read it there.
 *
 * No `#!` line: vite.config.ts imports this file, and Vite puts code in front of the first line.
 *
 * Usage: node scripts/release-version.mjs check
 *   Decides whether this CI run publishes a release: a push to `main` whose version has no tag
 *   yet. Prints the decision and writes `version`, `tag` and `release` to $GITHUB_OUTPUT.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** `1.2.3` as numbers, or null. Pre-releases are refused: the Windows MSI cannot carry `-rc.1`. */
export function parseVersion(raw) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(raw ?? '');
  return match ? match.slice(1).map(Number) : null;
}

/** Negative when `a < b`, positive when `a > b`. Both are results of `parseVersion`. */
export function compareParsed(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** `[workspace.package] version` from the text of the root Cargo.toml. */
export function readWorkspaceVersion(cargoToml) {
  let inSection = false;
  for (const line of cargoToml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inSection = /^\s*\[workspace\.package\]/.test(line);
    const match = inSection && /^\s*version\s*=\s*"([^"]*)"/.exec(line);
    if (match) return match[1];
  }
  throw new Error('Cargo.toml has no [workspace.package] version.');
}

export function workspaceVersion(root = ROOT) {
  return readWorkspaceVersion(fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8'));
}

/**
 * Tag name → commit, from `git ls-remote --tags`. An annotated tag has two lines: the tag object,
 * then `^{}` with the commit it points to.
 */
export function parseRemoteTags(output) {
  const tags = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+refs\/tags\/(.+?)(\^\{\})?$/.exec(line);
    if (match && (match[3] || !tags.has(match[2]))) tags.set(match[2], match[1]);
  }
  return tags;
}

/**
 * Whether to publish `version`. A tag on `commit` itself does not count as released: re-running a
 * release that failed after tagging finishes it.
 */
export function planRelease({ version, tags, commit, isMainPush }) {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`Cargo.toml version "${version}" is not MAJOR.MINOR.PATCH.`);

  const tag = `v${version}`;
  if (tags.has(tag)) return { version, tag, release: isMainPush && tags.get(tag) === commit };

  const newest = [...tags.keys()]
    .map((name) => parseVersion(name.replace(/^v/, '')))
    .filter(Boolean)
    .sort(compareParsed)
    .at(-1);
  if (newest && compareParsed(parsed, newest) < 0) {
    throw new Error(
      `Cargo.toml version ${version} is lower than the released ${newest.join('.')}. ` +
        'Installed apps only update to a higher version.'
    );
  }
  return { version, tag, release: isMainPush };
}

export function isMainPush(env) {
  return env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main';
}

export function check({ root = ROOT, env = process.env, exec = execFileSync, log = console.log } = {}) {
  // Throws when the remote cannot be read, so a network error never looks like "no tag yet".
  const remote = exec('git', ['ls-remote', '--tags', 'origin'], { cwd: root, encoding: 'utf8' });
  const plan = planRelease({
    version: workspaceVersion(root),
    tags: parseRemoteTags(remote),
    commit: env.GITHUB_SHA,
    isMainPush: isMainPush(env),
  });
  log(plan.release ? `Releasing ${plan.tag}.` : `Not releasing (version ${plan.version}).`);
  if (env.GITHUB_OUTPUT) {
    const lines = Object.entries(plan).map(([key, value]) => `${key}=${value}\n`);
    fs.appendFileSync(env.GITHUB_OUTPUT, lines.join(''));
  }
  return plan;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  if (process.argv[2] !== 'check') {
    console.error('Usage: node scripts/release-version.mjs check');
    process.exit(2);
  }
  try {
    check();
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message}`);
    process.exit(1);
  }
}
