import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  albumSubtitle,
  albumSummary,
  albumOrder,
  albumWindow,
  bucketAlbums,
  dateGroups,
  photoOnly,
  rangeLabel,
  shotLabel,
  stepIndex,
  viewerMeta,
  windowAround,
} from '../src/shared/photoSets.ts';

test('large albums keep a 60-item grid aligned with the full preview order', () => {
  const input = Array.from({ length: 10003 }, (_, i) => ({ name: String(i), takenAt: i % 7 ? (i % 45 + 1) * 86400000 : null }));
  const ordered = albumOrder(input);
  assert.equal(ordered.length, input.length);
  assert.equal(ordered.at(-1).takenAt, null);
  assert.equal(new Set(ordered).size, input.length);
  for (let offset = 0; offset < ordered.length; offset += 60) {
    const groups = albumWindow(ordered, offset, 60);
    assert.deepEqual(groups.flatMap(g => g.items), ordered.slice(offset, offset + 60));
    for (const g of groups) g.items.forEach((item, i) => assert.equal(item, ordered[g.start + i]));
  }
});

/** 2026-06-15 18:47 本地时间：断言都用本地时区构造，避免跑在别的机器上换时区就红 */
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();

const shot = (name, takenAt = null, extra = {}) => ({ name, takenAt, type: 'image', ...extra });

test('photoOnly keeps images and drops videos and audio', () => {
  const list = [shot('a.jpg'), { name: 'b.mp4', type: 'video' }, { name: 'c.mp3', type: 'audio' }, { name: 'd.jpg' }];
  assert.deepEqual(photoOnly(list).map((m) => m.name), ['a.jpg', 'd.jpg']);
});

test('albumSummary counts photos only and spans the shot dates', () => {
  const summary = albumSummary('婚礼', '/photo/婚礼', [
    shot('1.jpg', at(2026, 6, 12, 9)),
    shot('2.jpg', at(2026, 6, 20, 17)),
    shot('3.jpg'),
    { name: 'clip.mp4', type: 'video', takenAt: at(2026, 6, 30) },
  ]);
  assert.equal(summary.count, 3);
  assert.equal(summary.from, at(2026, 6, 12, 9));
  assert.equal(summary.to, at(2026, 6, 20, 17));
  // 封面取最新一张，且跳过没有拍摄时间的
  assert.equal(summary.cover, '2.jpg');
});

test('albumSummary survives a directory without any date', () => {
  const summary = albumSummary('未知', '/photo/x', [shot('a.jpg'), shot('b.jpg')]);
  assert.equal(summary.from, null);
  assert.equal(summary.to, null);
  assert.equal(summary.cover, 'a.jpg', '没有日期时退回第一张，不留空封面');
});

test('albumSummary prefers the absolute path for its cover', () => {
  // 递归取图后同一相册里的图可能来自不同子目录：封面必须是能直接取图的绝对路径，
  // 否则「相册目录 + 文件名」会拼出 404（平板真机上整屏都是占位图）
  const summary = albumSummary('日常照', '/photo/日常照', [
    { name: 'a.jpg', path: '/photo/日常照/2026/09/a.jpg', takenAt: at(2026, 9, 30) },
    { name: 'b.jpg', path: '/photo/日常照/2026/10/b.jpg', takenAt: at(2026, 10, 12) },
  ]);
  assert.equal(summary.cover, '/photo/日常照/2026/10/b.jpg');
  assert.equal(summary.count, 2);
});

test('rangeLabel writes one span inside a month and two months across', () => {
  assert.equal(rangeLabel(at(2026, 6, 12), at(2026, 6, 20)), '6 月 12–20 日');
  assert.equal(rangeLabel(at(2026, 6, 30), at(2026, 7, 2)), '6 月 30 日–7 月 2 日');
  assert.equal(rangeLabel(at(2025, 12, 30), at(2026, 1, 2)), '2025 年 12 月–2026 年 1 月');
  assert.equal(rangeLabel(at(2026, 6, 12), at(2026, 6, 12)), '6 月 12 日');
  assert.equal(rangeLabel(null, null), '日期未知');
});

test('albumSubtitle leads with the year, then count, then range', () => {
  assert.equal(
    albumSubtitle({ count: 128, from: at(2026, 6, 12), to: at(2026, 6, 20) }),
    '2026 年 · 128 张 · 6 月 12–20 日',
  );
  assert.equal(albumSubtitle({ count: 0, from: null, to: null }), '0 张 · 日期未知');
});

test('dateGroups keeps new days first and unknown dates last', () => {
  const groups = dateGroups([
    shot('a.jpg', at(2026, 6, 14, 8)),
    shot('b.jpg', at(2026, 6, 16, 9)),
    shot('c.jpg', at(2026, 6, 16, 20)),
    shot('d.jpg'),
  ]);
  assert.deepEqual(groups.map((g) => g.key), ['2026-06-16', '2026-06-14', 'unknown']);
  assert.equal(groups[0].count, 2);
  assert.match(groups[0].title, /^6 月 16 日 · 周/);
  // 未标注日期的不会被当成「很旧」混进最早那天
  assert.deepEqual(groups[2].items.map((i) => i.name), ['d.jpg']);
});

test('windowAround slides over a long list but keeps absolute indices', () => {
  const list = Array.from({ length: 500 }, (_, i) => shot(`${i}.jpg`));
  const head = windowAround(list, 0, 60);
  assert.deepEqual([head.start, head.cells.length, head.cells[0].index], [0, 60, 0]);

  const middle = windowAround(list, 250, 60);
  assert.equal(middle.cells.length, 60);
  assert.equal(middle.start, 220);
  assert.equal(middle.cells[0].index, 220);
  assert.equal(middle.cells[30].item.name, '250.jpg', '当前项落在窗口正中');

  const tail = windowAround(list, 499, 60);
  assert.equal(tail.start, 440);
  assert.equal(tail.cells[59].index, 499, '末尾不越界');

  assert.deepEqual(windowAround(list, 3, 60).cells.length, 60);
  assert.deepEqual(windowAround([], 0, 60), { cells: [], start: 0 }, '空相册不排窗口');
  // 相册比窗口还短时整份铺满，不补空位
  assert.equal(windowAround(list.slice(0, 7), 3, 60).cells.length, 7);
});

test('stepIndex wraps at both ends instead of stopping', () => {
  assert.equal(stepIndex(4, 1, 5), 0);
  assert.equal(stepIndex(0, -1, 5), 4);
  assert.equal(stepIndex(2, 1, 5), 3);
  assert.equal(stepIndex(0, 0, 0), 0, '空列表不产生 NaN');
});

test('viewerMeta omits what the engine did not report', () => {
  assert.equal(
    viewerMeta({ name: 'a.jpg', takenAt: at(2026, 6, 15, 18, 47), size: 4_404_019, width: 4032, height: 3024 }),
    '2026 年 6 月 15 日 18:47 · 4.2 MB · 4032 × 3024',
  );
  assert.equal(viewerMeta({ name: 'b.jpg' }), '日期未知');
  assert.equal(viewerMeta({ name: 'c.jpg', width: 800 }), '日期未知', '只有宽度不算尺寸');
  assert.equal(viewerMeta(undefined), '');
});

test('shotLabel states the day and minute, or says it does not know', () => {
  assert.equal(shotLabel(at(2026, 6, 16, 6, 12)), '6 月 16 日 06:12');
  assert.equal(shotLabel(null), '日期未知');
  assert.equal(shotLabel(0), '日期未知');
});

const card = (name, count) => ({ name, path: `/chunchu/${name}`, count });

test('bucketAlbums puts the fullest album first', () => {
  const { withPhotos } = bucketAlbums([card('照片', 4), card('2026', 21), card('刘玲', 7)]);
  assert.deepEqual(withPhotos.map((c) => c.name), ['2026', '刘玲', '照片']);
});

test('bucketAlbums separates empty and unknown counts', () => {
  const buckets = bucketAlbums([card('照片', 4), card('git', 0), card('objects', null)]);
  assert.deepEqual(buckets.withPhotos.map((c) => c.name), ['照片']);
  assert.deepEqual(buckets.empty.map((c) => c.name), ['git']);
  assert.deepEqual(buckets.pending.map((c) => c.name), ['objects'], 'null 是「还不知道」，不是 0 张');
});

test('bucketAlbums breaks ties by name and leaves the input alone', () => {
  const input = [card('b', 3), card('a', 3), card('c', 9)];
  const snapshot = input.map((c) => c.name);
  const { withPhotos } = bucketAlbums(input);
  assert.deepEqual(withPhotos.map((c) => c.name), ['c', 'a', 'b']);
  assert.deepEqual(input.map((c) => c.name), snapshot, '不改入参');
});

test('bucketAlbums treats a broken count as unknown', () => {
  const buckets = bucketAlbums([card('x', Number.NaN), card('y', 2)]);
  assert.deepEqual(buckets.pending.map((c) => c.name), ['x']);
  assert.deepEqual(buckets.empty, []);
});
