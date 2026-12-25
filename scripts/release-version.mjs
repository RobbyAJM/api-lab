/**
 * The version of API Lab lives in one place: `[workspace.package] version` in the root
 * Cargo.toml. The desktop app, the server, the web build and the release workflow read it there.
 *
 * No `#!` line: vite.config.ts imports this file, and Vite puts code in front of the first line.
 *
 * Usage: node scripts/release-version.mjs check
 *   Decides whether this CI run publishes a release: a push to `main` whose version has no tag
 *   yet. Prints the decision and writes `version`, `tag` and `release` to $GITHUB_OUTPUT. A new
 *   version must have finished notes in CHANGELOG.md, so a release PR fails here, before merging.
 *
 * Usage: node scripts/release-version.mjs notes
 *   Prints the CHANGELOG.md section of the current version, for the release and the updater.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Marks what a person still has to write in a changelog section made by release-prepare.mjs. */
export const TODO = 'TODO';

/** `1.2.3` as numbers, or null. Pre-releases are refused: the Windows MSI cannot carry `-rc.1`. */
export function parseVersion(raw) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(raw ?? '');
  return match ? match.slice(1).map(Number) : null;
}

/** Negative when `a < b`, positive when `a > b`. Both are results of `parseVersion`. */
export function compareParsed(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The string at `key` in `[section]`, from the text of the root Cargo.toml. */
function readCargoString(cargoToml, section, key) {
  let current = null;
  for (const line of cargoToml.split(/\r?\n/)) {
    current = /^\s*\[+([^\]]+)\]/.exec(line)?.[1].trim() ?? current;
    const match = current === section && /^\s*([\w-]+)\s*=\s*"([^"]*)"/.exec(line);
    if (match && match[1] === key) return match[2];
  }
  throw new Error(`Cargo.toml has no [${section}] ${key}.`);
}

/** `[workspace.package] version` from the text of the root Cargo.toml. */
export function readWorkspaceVersion(cargoToml) {
  return readCargoString(cargoToml, 'workspace.package', 'version');
}

export function workspaceVersion(root = ROOT) {
  return readWorkspaceVersion(fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8'));
}

/**
 * The oldest server this version of the app works with. The app compares its server with it, and
 * `latest.json` carries it so that installed apps can warn before they update.
 */
export function minServerVersion(root = ROOT) {
  const cargoToml = fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8');
  const minimum = readCargoString(cargoToml, 'workspace.metadata.api-lab', 'min-server-version');
  const parsed = parseVersion(minimum);
  if (!parsed) throw new Error(`Cargo.toml min-server-version "${minimum}" is not MAJOR.MINOR.PATCH.`);
  const version = parseVersion(readWorkspaceVersion(cargoToml));
  if (version && compareParsed(parsed, version) > 0) {
    throw new Error(`Cargo.toml min-server-version ${minimum} is higher than the version itself.`);
  }
  return minimum;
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

/** The highest `v1.2.3` tag as numbers; other tags are ignored. */
export function newestVersion(tags) {
  return [...tags.keys()]
    .map((name) => parseVersion(name.replace(/^v/, '')))
    .filter(Boolean)
    .sort(compareParsed)
    .at(-1);
}

/** The text under `## <version>` in CHANGELOG.md, without that heading, or null. */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `## ${version}` || line.startsWith(`## ${version} `));
  if (start < 0) return null;
  const length = lines.slice(start + 1).findIndex((line) => line.startsWith('## '));
  return lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join('\n').trim();
}

/** Why the changelog is not ready for a new version, or null. */
export function changelogError({ changelog, version, newest }) {
  const section = changelogSection(changelog, version);
  if (!section) return `CHANGELOG.md has no notes for ${version}. Run: pnpm release:prepare`;
  if (new RegExp(`\\b${TODO}\\b`).test(section)) return `CHANGELOG.md still has a ${TODO} in the notes for ${version}.`;
  const isMajor = newest && parseVersion(version)[0] > newest[0];
  if (isMajor && !/^### Upgrading$/m.test(section)) {
    return `${version} is a major version, so its notes need an "### Upgrading" part.`;
  }
  return null;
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

  const newest = newestVersion(tags);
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
  const tags = parseRemoteTags(remote);
  const plan = planRelease({
    version: workspaceVersion(root),
    tags,
    commit: env.GITHUB_SHA,
    isMainPush: isMainPush(env),
  });
  minServerVersion(root); // Throws when it is wrong, before anything is built.
  if (!tags.has(plan.tag)) {
    const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
    const error = changelogError({ changelog, version: plan.version, newest: newestVersion(tags) });
    if (error) throw new Error(error);
  }
  log(plan.release ? `Releasing ${plan.tag}.` : `Not releasing (version ${plan.version}).`);
  if (env.GITHUB_OUTPUT) {
    const lines = Object.entries(plan).map(([key, value]) => `${key}=${value}\n`);
    fs.appendFileSync(env.GITHUB_OUTPUT, lines.join(''));
  }
  return plan;
}

/** Notes of the current version. Throws when there are none, so a release never goes out empty. */
export function releaseNotes(root = ROOT) {
  const version = workspaceVersion(root);
  const section = changelogSection(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version);
  if (!section) throw new Error(`CHANGELOG.md has no notes for ${version}.`);
  return section;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const command = { check: () => check(), notes: () => console.log(releaseNotes()) }[process.argv[2]];
  if (!command) {
    console.error('Usage: node scripts/release-version.mjs check|notes');
    process.exit(2);
  }
  try {
    command();
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message}`);
    process.exit(1);
  }
}
