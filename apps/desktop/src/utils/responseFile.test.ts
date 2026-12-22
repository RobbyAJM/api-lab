import test from 'node:test';
import assert from 'node:assert/strict';
import { imagePreviewUrl, responseBlob, responseFileName } from './responseFile.ts';

test('responseFileName reads headers in any case and falls back to the URL', () => {
  assert.equal(responseFileName({ 'Content-Disposition': 'attachment; filename="a.zip"' }, 'http://h/x'), 'a.zip');
  assert.equal(responseFileName({ 'content-type': 'image/png' }, 'http://h/avatars/42?s=1'), '42.png');
  assert.equal(responseFileName({}), 'response.bin');
});

test('responseBlob keeps binary bytes exactly and writes text as UTF-8', async () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const blob = responseBlob('lossy', Buffer.from(bytes).toString('base64'), 'image/png');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
  assert.equal(blob.type, 'image/png');
  assert.equal(await responseBlob('h\u00e9', undefined, undefined).text(), 'h\u00e9');
});

test('imagePreviewUrl only previews raster images that have their bytes', () => {
  assert.equal(imagePreviewUrl('AAAA', 'Image/PNG; q=1'), 'data:image/png;base64,AAAA');
  assert.equal(imagePreviewUrl('AAAA', 'application/pdf'), null);
  assert.equal(imagePreviewUrl('AAAA', 'image/svg+xml'), null);
  assert.equal(imagePreviewUrl(undefined, 'image/png'), null);
});
