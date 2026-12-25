/**
 * Prepares a release: picks the next version from the commits since the last one, then updates
 * Cargo.toml, Cargo.lock and CHANGELOG.md. It never commits or pushes.
 *
 * Usage: pnpm release:prepare [major|minor|patch]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUMPS, readLog, suggestBump } from './conventional-commits.mjs';
import { TODO, compareParsed, newestVersion, parseRemoteTags, parseVersion, readWorkspaceVersion } from './release-version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['Cargo.toml', 'Cargo.lock', 'CHANGELOG.md'];

export function nextVersion(version, bump) {
  const [major, minor, patch] = parseVersion(version);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** Cargo.toml with a new `[workspace.package] version`; everything else stays as it is. */
export function setWorkspaceVersion(cargoToml, version) {
  const current = readWorkspaceVersion(cargoToml);
  const section = cargoToml.search(/^\s*\[workspace\.package\]/m);
  const head = cargoToml.slice(0, section);
  const updated = cargoToml
    .slice(section)
    .replace(/^(\s*version\s*=\s*")[^"]*"/m, (_, before) => `${before}${version}"`);
  if (readWorkspaceVersion(head + updated) !== version) {
    throw new Error(`Could not change the version ${current} in Cargo.toml.`);
  }
  return head + updated;
}

/** A first version of the changelog section, for a person to edit. */
export function draftSection({ version, date, bump, commits }) {
  const line = ({ scope, text, header }) => `- ${text ? `${scope ? `${scope}: ` : ''}${text}` : header}`;
  const group = (title, items) => (items.length ? ['', `### ${title}`, '', ...items.map(line)] : []);
  const rest = commits.filter((commit) => !commit.breaking);
  return [
    `## ${version} - ${date}`,
    ...(bump === 'major'
      ? ['', '### Upgrading', '', `${TODO}: what stops working, and what to do about it.`]
      : []),
    ...group('Breaking changes', commits.filter((commit) => commit.breaking)),
    ...group('New', rest.filter((commit) => commit.type === 'feat')),
    ...group('Fixed', rest.filter((commit) => commit.bump === 'patch')),
    '',
  ].join('\n');
}

/** Puts a section above the newest one, or at the end when there is none yet. */
export function insertSection(changelog, section) {
  const eol = changelog.includes('\r\n') ? '\r\n' : '\n';
  const text = changelog.replace(/\r\n/g, '\n');
  const first = text.search(/^## /m);
  const at = first < 0 ? text.length : first;
  const updated = `${text.slice(0, at).trimEnd()}\n\n${section.trimEnd()}\n${first < 0 ? '' : `\n${text.slice(at)}`}`;
  return updated.replace(/\n/g, eol);
}

/** The bump to use and what to tell the person about it. */
export function chooseBump({ requested, commits }) {
  if (requested !== undefined && !BUMPS.includes(requested)) {
    throw new Error(`Unknown bump "${requested}". Use major, minor or patch.`);
  }
  const suggested = suggestBump(commits);
  const bump = requested ?? suggested;
  if (!bump) {
    throw new Error('No feature or fix since the last release. To release anyway, run: pnpm release:prepare patch');
  }
  const messages = [];
  const causes = commits.filter((commit) => commit.bump === suggested);
  if (suggested) messages.push(`The commits ask for a ${suggested} release:`, ...causes.map((c) => `  ${c.header}`));
  if (suggested && BUMPS.indexOf(bump) < BUMPS.indexOf(suggested)) {
    messages.push(`Warning: you chose ${bump}, which is less than the commits ask for.`);
  }
  const unclassified = commits.filter((commit) => !commit.type);
  if (unclassified.length) {
    messages.push('Not a Conventional Commit, so check these yourself:', ...unclassified.map((c) => `  ${c.header}`));
  }
  return { bump, messages };
}

export function prepare({
  root = ROOT,
  requested,
  date = new Date().toISOString().slice(0, 10),
  exec = execFileSync,
  log = console.log,
} = {}) {
  const git = (...args) => exec('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const file = (name) => path.join(root, name);

  if (git('status', '--porcelain', '--', ...FILES).trim()) {
    throw new Error(`${FILES.join(', ')} must have no uncommitted changes.`);
  }
  git('fetch', '--quiet', '--tags', 'origin', 'main');
  if (git('rev-list', '--count', 'HEAD..origin/main').trim() !== '0') {
    throw new Error('This branch is behind origin/main. Start the release branch from the latest main.');
  }

  const cargoToml = fs.readFileSync(file('Cargo.toml'), 'utf8');
  const current = readWorkspaceVersion(cargoToml);
  const newest = newestVersion(parseRemoteTags(git('ls-remote', '--tags', 'origin')));
  if (!newest || !parseVersion(current) || compareParsed(parseVersion(current), newest) !== 0) {
    throw new Error(
      `Cargo.toml has ${current}, but the last release is ${newest?.join('.') ?? 'missing'}. ` +
        'Finish or undo that release first.'
    );
  }

  const commits = readLog(git('log', '--format=%s%x1f%b%x1e', `v${current}..HEAD`));
  const { bump, messages } = chooseBump({ requested, commits });
  const version = nextVersion(current, bump);

  const changelog = fs.readFileSync(file('CHANGELOG.md'), 'utf8');
  fs.writeFileSync(file('Cargo.toml'), setWorkspaceVersion(cargoToml, version));
  fs.writeFileSync(file('CHANGELOG.md'), insertSection(changelog, draftSection({ version, date, bump, commits })));
  exec('cargo', ['update', '--workspace', '--quiet'], { cwd: root, stdio: 'inherit' });

  messages.forEach((message) => log(message));
  log(`\nPrepared ${current} -> ${version}. Next:`);
  log(`  1. Edit the ${version} section in CHANGELOG.md: write it for users, drop what they won't notice.`);
  log(`  2. Commit and open a pull request titled "chore(release): v${version}".`);
  return { version, bump };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    prepare({ requested: process.argv[2] });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
