import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_ENTRIES,
  OFFLINE_CACHE_KEY,
  OFFLINE_CACHE_LIMIT_KEY,
  createMemoryStorage,
  createOfflineCache,
  defaultOfflineCache,
  isOfflineCacheable,
} from '../src/core/offlineCache.ts';

function makeStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function makeCache(options = {}) {
  let clock = 1000;
  const storage = makeStorage();
  const cache = createOfflineCache(storage, {
    maxBytes: 300,
    maxEntries: 10,
    now: () => clock,
    ...options,
  });
  return {
    cache,
    storage,
    tick(n = 1) {
      clock += n;
      return clock;
    },
    at(value) {
      clock = value;
      return clock;
    },
  };
}

test('离线缓存索引：超过 maxBytes 时按 lastAccess 淘汰最久没用的条目', () => {
  const { cache, tick, at } = makeCache({ maxBytes: 300 });

  cache.add({ path: '/photos/a.jpg', name: 'a.jpg', size: 100 });
  tick();
  cache.add({ path: '/photos/b.jpg', name: 'b.jpg', size: 100 });
  tick();
  cache.add({ path: '/photos/c.jpg', name: 'c.jpg', size: 100 });
  assert.equal(cache.totalBytes(), 300);
  assert.equal(cache.list().length, 3);

  // 访问 a 让它变成最近使用：接下来应该淘汰 b，而不是 a。
  at(2000);
  const hit = cache.get('/photos/a.jpg');
  assert.ok(hit);
  assert.equal(hit.lastAccess, 2000);

  tick();
  cache.add({ path: '/photos/d.jpg', name: 'd.jpg', size: 100 });

  assert.equal(cache.get('/photos/b.jpg'), undefined);
  assert.deepEqual(cache.keys(), ['/photos/d.jpg', '/photos/a.jpg', '/photos/c.jpg']);
  assert.equal(cache.totalBytes(), 300);
  assert.equal(cache.list().length, 3);
});

test('离线缓存索引：touch 会把条目标成最近使用，maxEntries 也会淘汰', () => {
  const { cache, tick, at } = makeCache({ maxBytes: 1000, maxEntries: 2 });

  cache.add({ path: '/a.jpg', size: 10 });
  tick();
  cache.add({ path: '/b.jpg', size: 10 });
  at(5000);
  assert.equal(cache.touch('/a.jpg'), true);
  assert.equal(cache.touch('/missing.jpg'), false);

  tick();
  cache.add({ path: '/c.jpg', size: 10 });
  assert.equal(cache.list().length, 2);
  assert.deepEqual(cache.keys(), ['/c.jpg', '/a.jpg']);
  assert.equal(cache.get('/b.jpg'), undefined);
});

test('离线缓存索引：单条超过 maxBytes 的不收，重复 add 同一 path 不会翻倍计费', () => {
  const { cache } = makeCache({ maxBytes: 100 });

  assert.equal(cache.add({ path: '/huge.bin', size: 101 }), null);
  assert.equal(cache.list().length, 0);

  cache.add({ path: '/a.jpg', size: 60 });
  cache.add({ path: '/a.jpg', size: 70 });
  assert.equal(cache.list().length, 1);
  assert.equal(cache.totalBytes(), 70);
  assert.equal(cache.get('/a.jpg').size, 70);
});

test('离线缓存索引：JSON 持久化到 nas-offline-cache-v1，可由新实例重新载入', () => {
  const storage = makeStorage();
  let clock = 10;
  const first = createOfflineCache(storage, { maxBytes: 1000, maxEntries: 100, now: () => (clock += 1) });

  first.add({ path: '/pics/a.jpg', name: 'a.jpg', size: 120, url: 'http://nas/a.jpg' });
  first.add({ path: '/pics/b.mp4', name: 'b.mp4', size: 300 });

  const raw = storage.getItem(OFFLINE_CACHE_KEY);
  assert.ok(raw, '索引应写入 nas-offline-cache-v1');
  const rows = JSON.parse(raw);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.path === '/pics/a.jpg' && row.name === 'a.jpg' && row.url === 'http://nas/a.jpg'));

  const second = createOfflineCache(storage, { maxBytes: 1000, maxEntries: 100 });
  assert.equal(second.list().length, 2);
  assert.equal(second.totalBytes(), 420);
  const restored = second.get('/pics/a.jpg');
  assert.equal(restored.name, 'a.jpg');
  assert.equal(restored.size, 120);
  assert.equal(restored.url, 'http://nas/a.jpg');

  // 损坏的索引不能抛错，当作空缓存。
  const broken = makeStorage();
  broken.setItem(OFFLINE_CACHE_KEY, '{oops');
  assert.equal(createOfflineCache(broken, { maxBytes: 100 }).list().length, 0);
});

test('离线缓存索引：remove 删除单条并落盘', () => {
  const storage = makeStorage();
  const cache = createOfflineCache(storage, { maxBytes: 1000, now: () => 42 });

  cache.add({ path: '/a.jpg', size: 100 });
  cache.add({ path: '/b.jpg', size: 200 });
  assert.equal(cache.remove('/a.jpg'), true);
  assert.equal(cache.remove('/a.jpg'), false);
  assert.equal(cache.get('/a.jpg'), undefined);
  assert.equal(cache.totalBytes(), 200);
  assert.deepEqual(cache.keys(), ['/b.jpg']);

  const reloaded = createOfflineCache(storage, { maxBytes: 1000 });
  assert.deepEqual(reloaded.keys(), ['/b.jpg']);
});

test('离线缓存索引：clear 清空内存和持久化的索引', () => {
  const storage = makeStorage();
  const cache = createOfflineCache(storage, { maxBytes: 1000 });

  cache.add({ path: '/a.jpg', size: 100 });
  cache.add({ path: '/b.jpg', size: 200 });
  cache.clear();

  assert.equal(cache.list().length, 0);
  assert.equal(cache.totalBytes(), 0);
  assert.equal(cache.keys().length, 0);
  assert.equal(storage.getItem(OFFLINE_CACHE_KEY), null);
  assert.equal(createOfflineCache(storage, { maxBytes: 1000 }).list().length, 0);

  // 清空之后仍可继续使用。
  cache.add({ path: '/c.jpg', size: 50 });
  assert.deepEqual(cache.keys(), ['/c.jpg']);
});

test('离线缓存索引：setLimits 缩小上限会立即按 LRU 裁剪', () => {
  let clock = 0;
  const cache = createOfflineCache(makeStorage(), { maxBytes: 1000, now: () => ++clock });
  cache.add({ path: '/a.jpg', size: 300 });
  cache.add({ path: '/b.jpg', size: 300 });
  cache.add({ path: '/c.jpg', size: 300 });

  const removed = cache.setLimits({ maxBytes: 600 });
  assert.equal(removed, 1);
  assert.deepEqual(cache.keys(), ['/c.jpg', '/b.jpg']);
  assert.equal(cache.totalBytes(), 600);
});

test('isOfflineCacheable：只收图片/视频，且不能超过 maxBytes', () => {
  assert.equal(isOfflineCacheable({ type: 'image', size: 100 }, 100), true);
  assert.equal(isOfflineCacheable({ type: 'video', size: 100 }, 100), true);
  assert.equal(isOfflineCacheable({ type: 'audio', size: 100 }, 100), false);
  assert.equal(isOfflineCacheable({ type: 'image', size: 101 }, 100), false);
  assert.equal(isOfflineCacheable({ type: 'image', size: 0 }, 100), false);
  assert.equal(isOfflineCacheable({ type: 'video', size: -1 }, 100), false);
  assert.equal(isOfflineCacheable({ type: 'image', size: 100 }, 0), false);
  assert.equal(DEFAULT_MAX_BYTES, 200 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_ENTRIES, 200);
  assert.equal(OFFLINE_CACHE_LIMIT_KEY, 'nas-offline-cache-limit-mb');
});

test('defaultOfflineCache 与 createMemoryStorage：返回同一个默认实例并可用', () => {
  const storage = createMemoryStorage();
  storage.setItem('k', 'v');
  assert.equal(storage.getItem('k'), 'v');
  storage.removeItem('k');
  assert.equal(storage.getItem('k'), null);

  const first = defaultOfflineCache();
  const second = defaultOfflineCache();
  assert.equal(first, second);
  first.clear();
  first.add({ path: '/default.jpg', name: 'default.jpg', size: 1 });
  assert.ok(first.get('/default.jpg'));
  first.clear();
});
