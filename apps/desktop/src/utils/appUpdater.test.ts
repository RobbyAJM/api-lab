import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GITHUB_RELEASES_URL,
  calculateDownloadPercent,
  checkForAppUpdate,
  formatBytes,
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
    downloadAndInstall: async () => {},
    close: async () => {},
  };

  const available = await checkForAppUpdate({
    isTauri: true,
    checkNative: async () => mockHandle,
  });
  assert.equal(available.status, 'available');
  if (available.status === 'available') {
    assert.deepEqual(available.info, {
      version: '0.1.176',
      currentVersion: '0.1.175',
      date: '2026-12-02T03:00:00Z',
      notes: 'Added auto updater',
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
