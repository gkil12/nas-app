import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// config.js 在 import 时读 NAS_DATA_DIR，所以先指到临时目录，再动态 import。
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'family-extras-test-'));
process.env.NAS_DATA_DIR = tmpData;
process.env.NAS_TOKEN = 'family-extras-test-token';

const { register, familyExtrasInternals: I } = await import('../src/routes/family-extras.js');

const routes = [];
const handlers = new Map();
register({
  add(method, route, handler) {
    routes.push(`${method} ${route}`);
    handlers.set(`${method} ${route}`, handler);
  },
});

const DAY = 24 * 60 * 60 * 1000;
const AT = (s) => Date.parse(s);

test('family extras registers every expected endpoint', () => {
  assert.deepEqual(routes, [
    'GET /api/v1/photos/on-this-day',
    'GET /api/v1/photos/events',
    'GET /api/v1/photos/best',
    'GET /api/v1/photos/similar',
    'GET /api/v1/photos/meta',
    'POST /api/v1/photos/meta',
    'GET /api/v1/photos/map',
    'GET /api/v1/photos/people',
    'GET /api/v1/collab/albums',
    'POST /api/v1/collab/albums',
    'GET /api/v1/collab/albums/:id',
    'POST /api/v1/collab/albums/:id/items',
    'POST /api/v1/collab/albums/:id/comments',
    'POST /api/v1/collab/albums/:id/likes',
    'GET /api/v1/photos/tags',
  ]);
  for (const h of handlers.values()) assert.equal(typeof h, 'function');
});

test('dates are bucketed in Asia/Shanghai, not UTC', () => {
  const midnight = AT('2025-08-01T00:30:00+08:00'); // UTC 仍是 2025-07-31
  assert.equal(I.dateKeyOf(midnight), '2025-08-01');
  assert.equal(I.monthDayOf(midnight), '08-01');
  assert.equal(I.monthKeyOf(midnight), '2025-08');
  assert.deepEqual(I.shanghaiParts(midnight), { year: 2025, month: 8, day: 1 });
  assert.equal(I.dateKeyOf(null), null);
  assert.equal(I.dateKeyOf('not-a-time'), null);
});

test('month-day and month params validate strictly', () => {
  assert.equal(I.parseMonthDay('8-1'), '08-01');
  assert.equal(I.parseMonthDay('02-29'), '02-29');
  assert.throws(() => I.parseMonthDay('2025-08-01'), { status: 400, code: 'BAD_DATE' });
  assert.throws(() => I.parseMonthDay('02-30'), { status: 400, code: 'BAD_DATE' });
  assert.throws(() => I.parseMonthDay('13-01'), { status: 400, code: 'BAD_DATE' });
  assert.equal(I.parseMonth('2025-08'), '2025-08');
  assert.throws(() => I.parseMonth('2025-13'), { status: 400, code: 'BAD_MONTH' });
  assert.equal(I.limitParam(null, 50, 200), 50);
  assert.equal(I.limitParam('25', 50, 200), 25);
  assert.throws(() => I.limitParam('0', 50, 200), { status: 400, code: 'BAD_LIMIT' });
  assert.throws(() => I.limitParam('201', 50, 200), { status: 400, code: 'BAD_LIMIT' });
});

test('on-this-day groups the same Shanghai month-day by year descending', () => {
  const media = [
    { path: '/p/2025-a.jpg', name: '2025-a.jpg', takenAt: AT('2025-08-01T10:00:00+08:00'), type: 'photo' },
    { path: '/p/2025-b.jpg', name: '2025-b.jpg', takenAt: AT('2025-08-01T00:10:00+08:00'), type: 'video' },
    { path: '/p/2024.jpg', name: '2024.jpg', takenAt: AT('2024-08-01T20:00:00+08:00'), type: 'photo' },
    { path: '/p/2025-07-31.jpg', name: 'x', takenAt: AT('2025-07-31T23:50:00+08:00'), type: 'photo' },
    { path: '/p/no-date.jpg', name: 'x', takenAt: null, type: 'photo' },
  ];
  const groups = I.buildOnThisDay(media, '08-01');
  assert.deepEqual(groups.map((g) => g.year), [2025, 2024]);
  assert.equal(groups[0].count, 2);
  assert.deepEqual(groups[0].items.map((i) => i.name), ['2025-a.jpg', '2025-b.jpg']);
  for (const item of groups[0].items) {
    for (const k of ['path', 'name', 'takenAt', 'type']) assert.ok(k in item, k);
  }
  assert.equal(groups[0].items[1].type, 'video');
  assert.equal(I.buildOnThisDay(media, '01-01').length, 0);
});

test('events split by day boundary or a gap over two hours, deterministically', () => {
  const t = AT('2025-08-01T10:00:00+08:00');
  const media = [
    { path: '/p/a.jpg', takenAt: t, type: 'photo' },
    { path: '/p/b.jpg', takenAt: t + 60 * 60 * 1000, type: 'photo' },
    { path: '/p/c.jpg', takenAt: t + 4 * 60 * 60 * 1000, type: 'photo' },
    { path: '/p/d.jpg', takenAt: t + 4.5 * 60 * 60 * 1000, type: 'photo' },
    { path: '/p/e.jpg', takenAt: AT('2025-08-02T00:10:00+08:00'), type: 'photo' },
    { path: '/p/f.jpg', takenAt: AT('2025-08-02T00:30:00+08:00'), type: 'photo' },
  ];
  const events = I.buildEvents(media);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((e) => e.count), [2, 2, 2]);
  assert.equal(events[0].title, '2025-08-02 的回忆');
  assert.equal(events[0].start, AT('2025-08-02T00:10:00+08:00'));
  assert.equal(events[0].cover.path, '/p/f.jpg');
  assert.ok(events[0].id.length > 0);
  assert.deepEqual(I.buildEvents(media), events);

  // 只差 20 分钟但跨了上海午夜，仍要拆成两个事件。
  const midnight = I.buildEvents([
    { path: '/p/x.jpg', takenAt: AT('2025-08-01T23:50:00+08:00'), type: 'photo' },
    { path: '/p/y.jpg', takenAt: AT('2025-08-02T00:10:00+08:00'), type: 'photo' },
  ]);
  assert.equal(midnight.length, 2);
  assert.deepEqual(midnight.map((e) => e.title), ['2025-08-02 的回忆', '2025-08-01 的回忆']);
});

test('monthly best is a deterministic size/day-diversity heuristic with at most 12', () => {
  const mk = (day, size, suffix = '') => ({
    path: `/p/m-${day}-${size}${suffix}.jpg`,
    takenAt: AT(`2025-08-${String(day).padStart(2, '0')}T12:00:00+08:00`),
    size,
    type: 'photo',
  });
  const media = [
    mk(1, 100), mk(1, 300),
    mk(2, 200), mk(2, 150),
    mk(3, 50),
    { ...mk(4, 999), takenAt: AT('2025-07-31T12:00:00+08:00') },
  ];
  assert.deepEqual(I.buildBest(media, '2025-08').map((i) => i.size), [300, 200, 50]);
  assert.equal(new Set(I.buildBest(media, '2025-08').map((i) => I.dateKeyOf(i.takenAt))).size, 3);

  const many = [];
  for (let d = 1; d <= 20; d++) many.push(mk(d, d * 1000));
  const best = I.buildBest(many, '2025-08');
  assert.equal(best.length, 12);
  assert.deepEqual(best.map((i) => i.size), [20000, 19000, 18000, 17000, 16000, 15000, 14000, 13000, 12000, 11000, 10000, 9000]);
});

test('similar groups use same extension and a 1% size band, and skip small/singletons', () => {
  const media = [
    { path: '/p/a.jpg', size: 10000, takenAt: 1, type: 'photo' },
    { path: '/p/b.jpg', size: 10050, takenAt: 2, type: 'photo' },
    { path: '/p/c.png', size: 5000, takenAt: 3, type: 'photo' },
    { path: '/p/d.png', size: 5049, takenAt: 4, type: 'photo' },
    { path: '/p/small.jpg', size: 100, takenAt: 5, type: 'photo' },
    { path: '/p/small2.jpg', size: 100, takenAt: 6, type: 'photo' },
    { path: '/p/alone.jpg', size: 90000, takenAt: 7, type: 'photo' },
  ];
  const groups = I.buildSimilarGroups(media);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].reason, 'same-size-and-type');
  assert.equal(groups[0].count, 2);
  const flat = groups.flatMap((g) => g.items.map((i) => i.path));
  assert.ok(flat.includes('/p/a.jpg') && flat.includes('/p/b.jpg'));
  assert.ok(flat.includes('/p/c.png') && flat.includes('/p/d.png'));
  assert.ok(!flat.includes('/p/small.jpg') && !flat.includes('/p/alone.jpg'));
  for (const i of groups[0].items) assert.deepEqual(Object.keys(i).sort(), ['name', 'path', 'size', 'takenAt']);
});

test('photo meta validation enforces documented caps and types', () => {
  const { path: p, patch } = I.normalizeMetaPatch({
    path: ' /p/a.jpg ', place: ' 西湖 ', lat: 30.25, lon: 120.1,
    people: ['妈妈', '女儿', '妈妈'], favorite: true,
  });
  assert.equal(p, '/p/a.jpg');
  assert.deepEqual(patch, { place: '西湖', lat: 30.25, lon: 120.1, people: ['妈妈', '女儿'], favorite: true });
  assert.deepEqual(I.normalizeMetaPatch({ path: '/x', lat: null, lon: null, place: '   ' }).patch, {
    place: null, lat: null, lon: null,
  });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', lat: 91 }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', lon: -181 }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', people: '妈妈' }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', people: new Array(51).fill('x').map((_, i) => `n${i}`) }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', people: ['x'.repeat(81)] }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', place: 'x'.repeat(121) }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ path: '/x', favorite: 'yes' }), { status: 400 });
  assert.throws(() => I.normalizeMetaPatch({ place: 'a' }), { status: 400 });
});

test('map and people are derived from manual meta entries', () => {
  const meta = {
    '/p/a.jpg': { place: '西湖', lat: 30.25, lon: 120.1, people: ['妈妈', '女儿'] },
    '/p/b.jpg': { place: '西湖', lat: 30.26, lon: 120.11, people: ['妈妈'] },
    '/p/c.jpg': { place: '无坐标', people: ['女儿'] },
    '/p/d.jpg': { lat: 999, lon: 1 },
  };
  const map = I.buildMap(meta);
  assert.equal(map.points.length, 2);
  assert.deepEqual(map.points[0], { path: '/p/a.jpg', name: 'a.jpg', place: '西湖', lat: 30.25, lon: 120.1, count: 1 });
  assert.deepEqual(map.places.map((p) => [p.name, p.count]), [['西湖', 2]]);
  assert.deepEqual(map.places[0].items.map((i) => i.path), ['/p/a.jpg', '/p/b.jpg']);
  const people = I.buildPeople(meta);
  assert.deepEqual(people.map((p) => [p.name, p.count]), [['妈妈', 2], ['女儿', 2]]);
  assert.deepEqual(people[0].cover, { path: '/p/a.jpg', name: 'a.jpg' });
  assert.deepEqual(people[0].items.map((i) => i.path), ['/p/a.jpg', '/p/b.jpg']);
  assert.equal(I.buildMap({ '/p/e.jpg': { lat: null, lon: null } }).points.length, 0);
  assert.equal(I.shapeItem({ path: '/p/n.jpg', takenAt: 1, type: 'photo' }).size, null);
});

test('collab validation and like toggle (including legacy author-only likes)', () => {
  assert.equal(I.validateAlbumName('  周末  '), '周末');
  assert.throws(() => I.validateAlbumName('   '), { status: 400 });
  assert.throws(() => I.validateAlbumName('x'.repeat(61)), { status: 400 });
  assert.equal(I.validateCommentText(' 好看 '), '好看');
  assert.throws(() => I.validateCommentText(''), { status: 400 });
  assert.throws(() => I.validateCommentText('x'.repeat(501)), { status: 400 });
  assert.throws(() => I.validateItemPath(' '), { status: 400 });

  const album = { likes: [] };
  let r = I.toggleAlbumLike(album, '/p/a.jpg', '妈妈', 10);
  assert.equal(r.liked, true);
  assert.deepEqual(r.like, { path: '/p/a.jpg', count: 1, by: ['妈妈'], at: 10 });
  r = I.toggleAlbumLike(album, '/p/a.jpg', '妈妈', 20);
  assert.equal(r.liked, false);
  assert.equal(r.like.count, 0);
  assert.equal(album.likes.length, 0);

  const legacy = { likes: [{ path: '/p/x.jpg', count: 1, author: '爸爸' }] };
  r = I.toggleAlbumLike(legacy, '/p/x.jpg', '爸爸', 30);
  assert.equal(r.liked, false);
  assert.equal(legacy.likes.length, 0);
  const legacy2 = { likes: [{ path: '/p/x.jpg', count: 1, author: '爸爸' }] };
  r = I.toggleAlbumLike(legacy2, '/p/x.jpg', '妈妈', 31);
  assert.equal(r.liked, true);
  assert.equal(r.like.count, 2);
  assert.deepEqual(r.like.by, ['爸爸', '妈妈']);
});

/* ── Handler-level checks against the temp settings DB ── */

function callRoute(key, { query, body, params = {}, principal } = {}) {
  const handler = handlers.get(key);
  assert.ok(handler, `missing ${key}`);
  const p = principal ?? { kind: 'device', id: 'device-test', name: '测试家人', scope: 'full', userId: 'family', dirs: [] };
  let status = 0;
  let payload;
  const res = {
    writeHead(s) { status = s; },
    end(buf) { payload = JSON.parse(Buffer.from(buf).toString('utf8')); },
  };
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  const ctx = { query: new URLSearchParams(query ?? {}), principal: p, url: '/' };
  return Promise.resolve(handler(req, res, params, ctx)).then(() => ({ status, body: payload }));
}

test('collab album HTTP handlers: create/add/comment/like and 404/400', async () => {
  let r = await callRoute('POST /api/v1/collab/albums', { body: { name: '  周末春游 ' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.album.name, '周末春游');
  assert.equal(r.body.album.createdBy, '测试家人');
  assert.equal(r.body.album.count, 0);
  const id = r.body.album.id;

  r = await callRoute('GET /api/v1/collab/albums');
  assert.ok(r.body.albums.some((a) => a.id === id && a.count === 0 && a.cover === null));

  r = await callRoute('POST /api/v1/collab/albums/:id/items', { params: { id }, body: { path: '/p/a.jpg' } });
  assert.equal(r.body.added, true);
  assert.equal(r.body.album.count, 1);
  r = await callRoute('POST /api/v1/collab/albums/:id/items', { params: { id }, body: { path: '/p/a.jpg' } });
  assert.equal(r.body.added, false);
  assert.equal(r.body.album.items.length, 1);

  r = await callRoute('POST /api/v1/collab/albums/:id/comments', { params: { id }, body: { text: ' 好看 ', path: '/p/a.jpg' } });
  assert.equal(r.body.comment.text, '好看');
  assert.equal(r.body.comment.author, '测试家人');
  assert.equal(r.body.comment.path, '/p/a.jpg');

  r = await callRoute('POST /api/v1/collab/albums/:id/likes', { params: { id }, body: { path: '/p/a.jpg' } });
  assert.equal(r.body.liked, true);
  assert.equal(r.body.count, 1);
  assert.deepEqual(r.body.by, ['测试家人']);

  r = await callRoute('GET /api/v1/collab/albums/:id', { params: { id } });
  assert.equal(r.body.album.comments.length, 1);
  assert.equal(r.body.album.likes.length, 1);
  assert.equal(r.body.album.likes[0].count, 1);

  await assert.rejects(callRoute('GET /api/v1/collab/albums/:id', { params: { id: 'nope' } }), { status: 404, code: 'ALBUM_NOT_FOUND' });
  await assert.rejects(callRoute('POST /api/v1/collab/albums', { body: { name: '   ' } }), { status: 400 });
  await assert.rejects(callRoute('POST /api/v1/collab/albums/:id/comments', { params: { id }, body: { text: '' } }), { status: 400 });
});

test('photo meta HTTP handlers feed /meta, /map and /people', async () => {
  let r = await callRoute('POST /api/v1/photos/meta', {
    body: { path: '/p/a.jpg', place: '西湖', lat: 30.25, lon: 120.1, people: ['妈妈', '女儿'], favorite: true },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.meta.place, '西湖');

  r = await callRoute('GET /api/v1/photos/meta', { query: { path: '/p/a.jpg' } });
  assert.equal(r.body.place, '西湖');
  assert.deepEqual(r.body.people, ['妈妈', '女儿']);
  assert.equal(r.body.favorite, true);

  r = await callRoute('GET /api/v1/photos/meta', { query: { path: '/nope.jpg' } });
  assert.deepEqual(r.body.meta, {});

  r = await callRoute('GET /api/v1/photos/map');
  assert.equal(r.body.points.length, 1);
  assert.deepEqual(r.body.points[0], { path: '/p/a.jpg', name: 'a.jpg', place: '西湖', lat: 30.25, lon: 120.1, count: 1 });
  assert.equal(r.body.places[0].name, '西湖');
  assert.equal(r.body.places[0].count, 1);

  r = await callRoute('GET /api/v1/photos/people');
  assert.deepEqual(r.body.people.map((p) => p.name).sort(), ['女儿', '妈妈']);
  assert.equal(r.body.people.every((p) => p.count === 1), true);

  await assert.rejects(callRoute('POST /api/v1/photos/meta', { body: { path: '/p/a.jpg', lat: 91 } }), { status: 400 });
});

test.after(() => {
  try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* SQLite 还开着时留在系统临时目录即可 */ }
});
