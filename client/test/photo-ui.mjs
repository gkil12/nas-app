import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EMPTY_PHOTO_FILTER,
  activeFilterCount,
  facetAlbums,
  facetMonths,
  filterPhotos,
  isFiltered,
  kindCountsOf,
  monthKeyOf,
  monthLabelOf,
} from '../src/shared/photoFilter.ts';
import { TAP_SLOP_PX, createPressGuard, pointOf } from '../src/shared/touchGuard.ts';
import {
  connectionTargets,
  extraModeOf,
  hasConnectionTarget,
  normalizeRoutes,
} from '../src/core/linkLayer.ts';

const entries = [
  { id: 'a', name: '大海.jpg', album: '旅行', takenAt: new Date(2026, 11, 15).getTime(), mtime: 0, isVideo: false },
  { id: 'b', name: '海边.mp4', album: '旅行', takenAt: new Date(2026, 11, 1).getTime(), mtime: 0, isVideo: true },
  { id: 'c', name: '猫.jpg', album: '', takenAt: new Date(2026, 10, 2).getTime(), mtime: 0, isVideo: false },
  { id: 'd', name: '海边.jpg', album: '家人', takenAt: 0, mtime: new Date(2026, 9, 9).getTime(), isVideo: false },
];

test('photoFilter: month keys are local-time, not UTC', () => {
  assert.equal(monthKeyOf(new Date(2026, 11, 16, 0, 30).getTime()), '2026-12');
  assert.equal(monthLabelOf('2026-01'), '2026年1月');
  assert.equal(monthLabelOf(''), '全部月份');
  assert.equal(monthKeyOf(NaN), '');
  const months = facetMonths(entries);
  assert.deepEqual(months.map((m) => m.value), ['2026-12', '2026-11', '2026-10']);
  assert.equal(months[0].count, 2);
});

test('photoFilter: faces group empty albums and return both kinds', () => {
  assert.deepEqual(kindCountsOf(entries), { all: 4, photo: 3, video: 1 });
  const albums = facetAlbums(entries);
  assert.equal(albums.find((a) => a.value === '未分类')?.count, 1);
  assert.equal(albums.find((a) => a.value === '旅行')?.count, 2);
});

test('photoFilter: filtering + sort never mutates the input order', () => {
  const original = entries.map((e) => e.id).join('');
  assert.deepEqual(filterPhotos(entries, EMPTY_PHOTO_FILTER).map((e) => e.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(filterPhotos(entries, { ...EMPTY_PHOTO_FILTER, kind: 'video' }).map((e) => e.id), ['b']);
  assert.deepEqual(filterPhotos(entries, { ...EMPTY_PHOTO_FILTER, month: '2026-12', kind: 'photo' }).map((e) => e.id), ['a']);
  assert.deepEqual(filterPhotos(entries, { ...EMPTY_PHOTO_FILTER, album: '旅行', sort: 'oldest' }).map((e) => e.id), ['b', 'a']);
  assert.deepEqual(filterPhotos(entries, { ...EMPTY_PHOTO_FILTER, query: ' 海边 ' }).map((e) => e.id), ['b', 'd']);
  assert.deepEqual(filterPhotos(entries, { ...EMPTY_PHOTO_FILTER, query: '海', kind: 'photo', sort: 'name' }).map((e) => e.id), ['a', 'd']);
  assert.equal(entries.map((e) => e.id).join(''), original);
  assert.equal(activeFilterCount({ ...EMPTY_PHOTO_FILTER, query: '  ', kind: 'all' }), 0);
  assert.equal(activeFilterCount({ ...EMPTY_PHOTO_FILTER, query: '海', album: '旅行', sort: 'oldest' }), 3);
  assert.equal(isFiltered(EMPTY_PHOTO_FILTER), false);
});

test('touchGuard: a slide past TAP_SLOP_PX swallows the synthesized tap', () => {
  const g = createPressGuard();
  g.start(100, 100);
  g.move(103, 102);
  g.end();
  assert.equal(g.wasTap(), true); // small jitter stays a tap

  g.start(100, 100);
  g.move(100 + TAP_SLOP_PX + 1, 100);
  assert.equal(g.isMoved(), true);
  g.end();
  assert.equal(g.wasTap(), false); // a slide is not a tap

  g.start(50, 50);
  g.move(0, 0);
  g.cancel();
  assert.equal(g.wasTap(), true);
  assert.equal(g.isMoved(), false);
});

test('touchGuard: pointOf falls back to changedTouches and page coordinates', () => {
  assert.deepEqual(pointOf({ touches: [{ clientX: 12, clientY: 34 }] }), { x: 12, y: 34 });
  assert.deepEqual(pointOf({ changedTouches: [{ pageX: 56, pageY: 78 }] }), { x: 56, y: 78 });
  assert.deepEqual(pointOf(null), { x: 0, y: 0 });
});

test('connection routes: every mechanism joins one probe pool, dedupe, aliases', () => {
  const profile = {
    lanUrl: '192.168.1.5:8686',
    wanUrl: 'https://nas.example.com',
    routes: [
      { id: 'r1', kind: 'ipv6', url: 'http://[2408:1::1]:8686' },
      { id: 'r2', kind: 'p2p', url: 'http://p2p.example.com:8686' },
      { id: 'r3', kind: 'tailscale', url: 'http://100.1.2.3:8686' },
      { id: 'r4', kind: 'cloudflare', url: 'https://abc.trycloudflare.com' },
      { id: 'r5', kind: 'relay', url: 'https://relay.example.com/nas' },
      { id: 'r6', kind: 'relay', url: 'https://relay.example.com/nas' },
    ],
  };
  const targets = connectionTargets(profile);
  assert.deepEqual(targets.map((t) => t.mode), ['lan', 'wan', 'ipv6', 'p2p', 'tailscale', 'cloudflare', 'relay']);
  assert.equal(targets.length, 7);
  assert.equal(hasConnectionTarget(profile), true);
  assert.equal(hasConnectionTarget({ lanUrl: '', wanUrl: '', routes: [] }), false);
  assert.equal(hasConnectionTarget({ lanUrl: '', wanUrl: '', routes: [{ id: 'x', kind: 'relay', url: 'https://r' }] }), true);
});

test('connection route parsing normalizes kinds and drops junk', () => {
  assert.equal(extraModeOf('Tailcat'), 'tailscale');
  assert.equal(extraModeOf('IPv6'), 'ipv6');
  assert.equal(extraModeOf('cloud-flare'), 'cloudflare');
  assert.equal(extraModeOf('nope'), null);
  const routes = normalizeRoutes([
    { id: 'a', kind: 'IPV6', url: ' http://[::1]:8686 ' },
    { id: 'b', kind: 'nope', url: 'http://x' },
    null,
    { id: 'c', kind: 'p2p', url: '   ' },
  ]);
  assert.deepEqual(routes, [{ id: 'a', kind: 'ipv6', url: 'http://[::1]:8686' }]);
  assert.deepEqual(normalizeRoutes('bad'), []);
});
