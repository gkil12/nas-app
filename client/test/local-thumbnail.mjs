import test from 'node:test';
import assert from 'node:assert/strict';
import { localThumbnail } from '../src/platform/local-thumbnail.ts';

test('thumbnail generation stays native, deduplicates requests and reuses saved files', async () => {
  let calls = 0;
  const saved = new Set();
  globalThis.plus = {
    io: { resolveLocalFileSystemURL(path, ok, fail) {
      if (path === '_doc/') ok({ getDirectory(name, opts, cb) { cb({ toLocalURL: () => '_doc/nas-thumbnails-v1/' }); } });
      else if (saved.has(path)) ok({ toLocalURL: () => path });
      else fail(new Error('missing'));
    } },
    zip: { compressImage(opts, ok) {
      calls++;
      assert.equal(opts.width, '256px');
      assert.equal(opts.height, 'auto');
      assert.equal(opts.src, '/photos/a.jpg');
      queueMicrotask(() => { saved.add(opts.dst); ok({ target: opts.dst }); });
    } },
  };
  try {
    const [a, b] = await Promise.all([localThumbnail('/photos/a.jpg', '101-1234', 256), localThumbnail('/photos/a.jpg', '101-1234', 256)]);
    assert.equal(a, b);
    assert.match(a, /101-1234-256\.jpg$/);
    assert.equal(calls, 1);
    assert.equal(await localThumbnail('/photos/a.jpg', '101-1234', 256), a);
    assert.equal(calls, 1);
    assert.notEqual(await localThumbnail('/photos/a.jpg', '101-5678', 256), a);
    assert.equal(calls, 2);
  } finally { delete globalThis.plus; }
});
