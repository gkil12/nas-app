import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createPinia, setActivePinia } from 'pinia';
import { androidThumbnail } from '../src/platform/thumbnail.ts';

let bridge;
mock.module('../src/platform/native-media.ts', { namedExports: { selectMediaBridge: () => bridge } });
const { useGalleryStore } = await import('../src/stores/gallery.ts');
function setup(overrides) {
  bridge = { capabilities: () => ({ assets: true }), ...overrides };
  setActivePinia(createPinia());
  return useGalleryStore();
}
const photo = id => ({ id: String(id), isVideo: false, mtime: 1, size: 5 });

test('photos use native file URLs while videos retain frame extraction', async () => {
  const calls = [];
  const store = setup({
      getThumbnailUrl: async (id) => { calls.push(['photo', id]); return '_doc/thumb.jpg'; },
      getThumbnail: async (id, size, video) => {
        calls.push(['frame', id, size, video]);
        return { bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' };
      },
  });
  assert.equal(await store.loadThumb({ id: 'photo1', isVideo: false, mtime: 1, size: 5 }, 256), '_doc/thumb.jpg');
  assert.match(await store.loadThumb({ id: 'video1', isVideo: true, mtime: 1, size: 5 }, 256), /^data:image\/jpeg;base64,/);
  assert.deepEqual(calls, [['photo', 'photo1'], ['frame', 'video1', 256, true]]);
});

test('thumbnail URLs evict least recently used entries by count and byte budget', async () => {
  const store = setup({ getThumbnailUrl: async id => `url:${id}` });
  for (let i = 0; i < 2048; i++) await store.loadThumb(photo(i));
  assert.equal(store.thumbUrl(photo(0)), 'url:0');
  await store.loadThumb(photo(2048));
  assert.equal(store.thumbUrl(photo(1)), '');
  assert.equal(store.thumbUrl(photo(0)), 'url:0');
  const big = 'x'.repeat(1024 * 1024);
  const large = setup({ getThumbnailUrl: async id => id + big });
  for (let i = 0; i < 25; i++) await large.loadThumb(photo(i));
  assert.equal(large.thumbUrl(photo(0)), '');
  assert.ok(large.thumbUrl(photo(24)));
});

test('rescan rejects stale work without dropping new callers and edits invalidate hits', async () => {
  const jobs = [];
  const store = setup({ getThumbnailUrl: () => new Promise(resolve => jobs.push(resolve)) });
  const first = store.loadThumb(photo(1));
  store.setEntries([]);
  const second = store.loadThumb(photo(1));
  jobs[0]('stale');
  assert.equal(await first, '');
  assert.equal(store.thumbUrl(photo(1)), '');
  const third = store.loadThumb(photo(1));
  assert.equal(jobs.length, 2);
  jobs[1]('new');
  assert.deepEqual(await Promise.all([second, third]), ['new', 'new']);
  assert.equal(store.thumbUrl({ ...photo(1), mtime: 2 }), '');
  assert.equal(store.thumbUrl({ id: '1', isVideo: false }), 'new');
});

test('native decoding is bounded and queued requests stop after rescan', async () => {
  const calls = [];
  const store = setup({ getThumbnailUrl: async id => { calls.push(id); return id; } });
  const pending = Array.from({ length: 20 }, (_, i) => store.loadThumb(photo(i)));
  assert.equal(calls.length, 3);
  store.setEntries([]);
  assert.deepEqual(await Promise.all(pending), Array(20).fill(''));
  assert.equal(calls.length, 3);
  assert.equal(await store.loadThumb(photo(4)), '4');
});

test('Android never reads video bytes as an image when frame extraction fails', async () => {
  const calls = [];
  const android = {
    importClass: name => name, newObject: () => ({}),
    invoke: (_, method) => { calls.push(method); return null; },
  };
  const result = await androidThumbnail(android, {}, uri => uri, '9', 256, true, '/9.mp4', async () => {
    calls.push('readWhole');
    return { bytes: new Uint8Array([1]), mime: 'video/mp4' };
  });
  assert.equal(result, null);
  assert.deepEqual(calls, ['getThumbnail', 'loadThumbnail']);
});
