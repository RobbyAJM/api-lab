import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GITHUB_RELEASES_URL,
  calculateDownloadPercent,
  checkForAppUpdate,
  cleanReleaseNotes,
  compareVersions,
  fetchReleaseChangelog,
  formatBytes,
  mergeLatestIntoChangelog,
  selectChangelogEntries,
  type GitHubReleaseSummary,
  getReleaseTagUrl,
  installAppUpdate,
  normalizeUpdaterError,
  openExternalUrl,
  relaunchApp,
  type NativeUpdateHandle,
  type UpdateDownloadProgress,
} from './appUpdater.ts';

test('getReleaseTagUrl builds tagged GitHub Release URL with fallback', () => {
  assert.equal(getReleaseTagUrl('0.1.176'), `${GITHUB_RELEASES_URL}/tag/v0.1.176`);
  assert.equal(getReleaseTagUrl('v0.1.176'), `${GITHUB_RELEASES_URL}/tag/v0.1.176`);
  assert.equal(getReleaseTagUrl(''), GITHUB_RELEASES_URL);
  assert.equal(getReleaseTagUrl(null), GITHUB_RELEASES_URL);
});

test('formatBytes formats byte sizes cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-10), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(14.2 * 1024 * 1024), '14.2 MB');
  assert.equal(formatBytes(120 * 1024 * 1024), '120 MB');
});

test('calculateDownloadPercent clamps ratios and handles unknown total', () => {
  assert.equal(calculateDownloadPercent(500, null), null);
  assert.equal(calculateDownloadPercent(500, 0), null);
  assert.equal(calculateDownloadPercent(0, 1000), 0);
  assert.equal(calculateDownloadPercent(250, 1000), 25);
  assert.equal(calculateDownloadPercent(1500, 1000), 100);
});

test('normalizeUpdaterError translates common Tauri updater errors', () => {
  assert.match(
    normalizeUpdaterError(new Error('invalid base64 public key')),
    /signing key is not configured/i
  );
  assert.match(
    normalizeUpdaterError(new Error('Command plugin:updater|check not found')),
    /signing key is not configured/i
  );
  assert.match(
    normalizeUpdaterError(new Error('signature verification failed')),
    /signature verification failed/i
  );
  assert.match(
    normalizeUpdaterError(new Error('HTTP 404 Not Found for latest.json')),
    /latest\.json/i
  );
  assert.match(
    normalizeUpdaterError(new Error('error sending request for url: dns error')),
    /Unable to reach GitHub Releases/i
  );
  assert.match(
    normalizeUpdaterError(new Error('Access is denied (os error 5)')),
    /Permission denied/i
  );
});

test('checkForAppUpdate returns unsupported outside Tauri runtime', async () => {
  let called = false;
  const res = await checkForAppUpdate({
    isTauri: false,
    checkNative: async () => {
      called = true;
      return null;
    },
  });
  assert.equal(called, false);
  assert.deepEqual(res, { status: 'unsupported' });
});

test('checkForAppUpdate returns up-to-date or normalized available info in Tauri', async () => {
  const upToDate = await checkForAppUpdate({
    isTauri: true,
    checkNative: async () => null,
  });
  assert.deepEqual(upToDate, { status: 'up-to-date' });

  const mockHandle: NativeUpdateHandle = {
    version: 'v0.1.176',
    currentVersion: '0.1.175',
    date: '2026-12-02T03:00:00Z',
    body: '  Added auto updater  ',
    rawJson: { version: 'v0.1.176', min_server_version: '0.1.170' },
    downloadAndInstall: async () => {},
    close: async () => {},
  };

  const available = await checkForAppUpdate({
    isTauri: true,
    checkNative: async () => mockHandle,
    fetchChangelog: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(available.status, 'available');
  if (available.status === 'available') {
    assert.deepEqual(available.info, {
      version: '0.1.176',
      currentVersion: '0.1.175',
      date: '2026-12-02T03:00:00Z',
      notes: 'Added auto updater',
      minServerVersion: '0.1.170',
      releases: [
        { version: '0.1.176', date: '2026-12-02T03:00:00Z', notes: 'Added auto updater' },
      ],
    });
    assert.equal(available.handle, mockHandle);
  }
});

test('installAppUpdate aggregates Started, Progress, and Finished events', async () => {
  const snapshots: UpdateDownloadProgress[] = [];
  const handle: NativeUpdateHandle = {
    version: '0.1.176',
    currentVersion: '0.1.175',
    downloadAndInstall: async (onEvent) => {
      onEvent?.({ event: 'Started', data: { contentLength: 1000 } });
      onEvent?.({ event: 'Progress', data: { chunkLength: 300 } });
      onEvent?.({ event: 'Progress', data: { chunkLength: 500 } });
      onEvent?.({ event: 'Finished' });
    },
    close: async () => {},
  };

  await installAppUpdate(handle, (progress) => snapshots.push({ ...progress }));
  assert.deepEqual(snapshots, [
    { downloadedBytes: 0, totalBytes: 1000, percent: 0 },
    { downloadedBytes: 300, totalBytes: 1000, percent: 30 },
    { downloadedBytes: 800, totalBytes: 1000, percent: 80 },
    { downloadedBytes: 1000, totalBytes: 1000, percent: 100 },
  ]);
});

test('relaunchApp and openExternalUrl delegate appropriately by runtime', async () => {
  let relaunched = false;
  await relaunchApp({ isTauri: false, relaunchNative: async () => { relaunched = true; } });
  assert.equal(relaunched, false);

  await relaunchApp({ isTauri: true, relaunchNative: async () => { relaunched = true; } });
  assert.equal(relaunched, true);

  let nativeOpened: string | null = null;
  let browserOpened: string | null = null;
  await openExternalUrl('https://github.com/RobbyAJM/api-lab/releases', {
    isTauri: true,
    openNativeUrl: async (u) => { nativeOpened = u; },
    openBrowserUrl: (u) => { browserOpened = u; },
  });
  assert.equal(nativeOpened, 'https://github.com/RobbyAJM/api-lab/releases');
  assert.equal(browserOpened, null);

  await openExternalUrl('https://github.com/RobbyAJM/api-lab/releases', {
    isTauri: false,
    openNativeUrl: async (u) => { nativeOpened = u; },
    openBrowserUrl: (u) => { browserOpened = u; },
  });
  assert.equal(browserOpened, 'https://github.com/RobbyAJM/api-lab/releases');
});

const release = (
  tag: string,
  body: string,
  extra: Partial<GitHubReleaseSummary> = {}
): GitHubReleaseSummary => ({
  tag_name: tag,
  body,
  draft: false,
  prerelease: false,
  published_at: `2026-12-0${tag.slice(-1)}T00:00:00Z`,
  ...extra,
});

test('compareVersions orders dotted versions numerically and pre-releases first', () => {
  assert.ok(compareVersions('0.1.10', '0.1.9') > 0);
  assert.ok(compareVersions('v1.0.0', '1.0.1') < 0);
  assert.equal(compareVersions('v1.0', '1.0.0'), 0);
  assert.ok(compareVersions('1.0.0-rc.1', '1.0.0') < 0);
  assert.ok(compareVersions('1.0.0-rc.10', '1.0.0-rc.2') > 0);
});

test('cleanReleaseNotes strips GitHub generated heading and compare link', () => {
  const body =
    "## What's Changed\r\n* feat: thing by @dev in #1\r\n\r\n\r\n**Full Changelog**: https://x/compare/v1...v2";
  assert.equal(cleanReleaseNotes(body), '* feat: thing by @dev in #1');
  assert.equal(cleanReleaseNotes("## What's Changed\n"), undefined);
  assert.equal(cleanReleaseNotes(null), undefined);
});

test('selectChangelogEntries keeps every release between current and latest, newest first', () => {
  const entries = selectChangelogEntries(
    [
      release('v1.0.2', 'two'),
      release('v1.0.4', 'future'),
      release('v1.0.0', 'current'),
      release('v1.0.3', 'three'),
      release('v1.0.1', 'one'),
      release('v1.0.3', 'dupe'),
      release('v1.0.2', 'draft', { draft: true }),
    ],
    '1.0.0',
    '1.0.3'
  );
  assert.deepEqual(
    entries.map((e) => [e.version, e.notes]),
    [
      ['1.0.3', 'three'],
      ['1.0.2', 'two'],
      ['1.0.1', 'one'],
    ]
  );
});

test('selectChangelogEntries skips intermediate pre-releases but keeps an offered one', () => {
  const list = [release('v1.0.1-rc.1', 'rc', { prerelease: true }), release('v1.0.1', 'one')];
  assert.deepEqual(
    selectChangelogEntries(list, '1.0.0', '1.0.1').map((e) => e.version),
    ['1.0.1']
  );
  assert.deepEqual(
    selectChangelogEntries(list, '1.0.0', '1.0.1-rc.1').map((e) => e.version),
    ['1.0.1-rc.1']
  );
});

test('mergeLatestIntoChangelog falls back to manifest notes for a missing latest release', () => {
  const merged = mergeLatestIntoChangelog([{ version: '1.0.1', notes: 'one' }], {
    version: '1.0.2',
    date: 'd',
    notes: 'manifest',
  });
  assert.deepEqual(merged, [
    { version: '1.0.2', date: 'd', notes: 'manifest' },
    { version: '1.0.1', notes: 'one' },
  ]);
  const present = mergeLatestIntoChangelog([{ version: '1.0.2', date: 'gh', notes: 'github' }], {
    version: '1.0.2',
    notes: 'manifest',
  });
  assert.deepEqual(present, [{ version: '1.0.2', date: 'gh', notes: 'github' }]);
});

test('fetchReleaseChangelog pages until it reaches the current version', async () => {
  const pageOne = Array.from({ length: 100 }, (_, i) => release(`v2.0.${200 - i}`, `n${200 - i}`));
  const pageTwo = [release('v2.0.100', 'n100'), release('v2.0.99', 'current')];
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    const page = new URL(url).searchParams.get('page');
    const data = page === '1' ? pageOne : page === '2' ? pageTwo : [];
    return new Response(JSON.stringify(data), { status: 200 });
  }) as unknown as typeof fetch;

  const entries = await fetchReleaseChangelog(
    { currentVersion: '2.0.99', latestVersion: '2.0.200' },
    { fetchImpl }
  );
  assert.equal(urls.length, 2);
  assert.equal(entries.length, 101);
  assert.equal(entries[0].version, '2.0.200');
  assert.equal(entries[100].version, '2.0.100');
});

test('fetchReleaseChangelog rejects on a non-OK response', async () => {
  const fetchImpl = (async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(
    fetchReleaseChangelog({ currentVersion: '1.0.0', latestVersion: '1.0.3' }, { fetchImpl }),
    /403/
  );
});

test('checkForAppUpdate lists notes for every release since the current version', async () => {
  const handle: NativeUpdateHandle = {
    version: '1.0.3',
    currentVersion: '1.0.0',
    date: '2026-12-03T00:00:00Z',
    body: 'manifest notes',
    downloadAndInstall: async () => {},
    close: async () => {},
  };
  let requested: { currentVersion: string; latestVersion: string } | null = null;
  const res = await checkForAppUpdate({
    isTauri: true,
    checkNative: async () => handle,
    fetchChangelog: async (range) => {
      requested = range;
      return [
        { version: '1.0.3', notes: 'three' },
        { version: '1.0.2', notes: 'two' },
        { version: '1.0.1', notes: 'one' },
      ];
    },
  });
  assert.deepEqual(requested, { currentVersion: '1.0.0', latestVersion: '1.0.3' });
  assert.equal(res.status, 'available');
  if (res.status === 'available') {
    assert.deepEqual(
      res.info.releases.map((e) => [e.version, e.notes]),
      [
        ['1.0.3', 'three'],
        ['1.0.2', 'two'],
        ['1.0.1', 'one'],
      ]
    );
  }
});
