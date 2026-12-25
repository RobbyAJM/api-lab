/**
 * Reads Conventional Commits (https://www.conventionalcommits.org/) and says how much each one
 * raises the version. The rules are in CONTRIBUTING.md, "Versioning".
 *
 * Usage: node scripts/conventional-commits.mjs title
 *   Checks the pull request title in $PR_TITLE.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Commit type → the part of the version it raises; null goes out with the next release. */
export const TYPES = {
  feat: 'minor',
  fix: 'patch',
  perf: 'patch',
  revert: 'patch',
  build: null,
  chore: null,
  ci: null,
  docs: null,
  refactor: null,
  style: null,
  test: null,
};

export const BUMPS = ['patch', 'minor', 'major'];

/** `feat(grpc)!: text` as its parts, or null when it is not a known Conventional Commit. */
export function parseHeader(header) {
  const match = /^([a-z]+)(?:\(([^()]+)\))?(!)?: (\S.*)$/.exec(header ?? '');
  if (!match || !Object.hasOwn(TYPES, match[1])) return null;
  return { type: match[1], scope: match[2] ?? null, breaking: Boolean(match[3]), text: match[4] };
}

/**
 * One commit as `{ header, type, scope, breaking, text, bump }`. GitHub puts the pull request title
 * in the body of a merge commit, so that title is what counts there. Other merges give null; a
 * message that follows no rule gives only its `header`.
 */
export function readCommit({ subject, body = '' }) {
  let header = subject;
  if (/^Merge pull request #\d+ /.test(subject)) {
    header = body.trim().split(/\r?\n/)[0];
    if (!header) return null;
  } else if (/^Merge /.test(subject)) {
    return null;
  }
  const parsed = parseHeader(header);
  const breaking = Boolean(parsed?.breaking) || /^BREAKING[ -]CHANGE: /m.test(body);
  if (!parsed) return { header, breaking, bump: breaking ? 'major' : undefined };
  return { header, ...parsed, breaking, bump: breaking ? 'major' : TYPES[parsed.type] };
}

/** Reads `git log --format=%s%x1f%b%x1e`, newest first, without repeating the same header. */
export function readLog(output) {
  const byHeader = new Map();
  for (const record of output.split('\x1e')) {
    const [subject, body] = record.replace(/^\s+/, '').split('\x1f');
    if (!subject) continue;
    const commit = readCommit({ subject, body });
    if (!commit) continue;
    // A pull request with one commit repeats its header in the merge; keep the breaking one.
    if (!byHeader.has(commit.header) || commit.breaking) byHeader.set(commit.header, commit);
  }
  return [...byHeader.values()];
}

/** The largest bump among the commits, or null when none of them needs a release. */
export function suggestBump(commits) {
  const highest = Math.max(-1, ...commits.map((commit) => BUMPS.indexOf(commit.bump)));
  return BUMPS[highest] ?? null;
}

export function titleError(title) {
  if (parseHeader(title)) return null;
  return (
    `"${title}" is not a Conventional Commit title. Use "type: text" or "type(scope): text", ` +
    `with "!" before the colon for a breaking change. Types: ${Object.keys(TYPES).join(', ')}.`
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const error =
    process.argv[2] === 'title'
      ? titleError(process.env.PR_TITLE ?? '')
      : 'Usage: PR_TITLE="…" node scripts/conventional-commits.mjs title';
  if (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error}`);
    process.exit(1);
  }
}
