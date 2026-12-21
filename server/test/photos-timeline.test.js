import test from 'node:test';
import assert from 'node:assert/strict';
import { register, photosTimelineInternals } from '../src/routes/photos-timeline.js';
import { photos } from '../src/photos.js';

test('timeline API registers all supplementary endpoints', () => {
  const routes = [];
  register({ add: (method, route, handler) => routes.push({ method, route, handler }) });
  assert.deepEqual(routes.map(({ method, route }) => `${method} ${route}`), [
    'GET /api/v1/photos/timeline',
    'GET /api/v1/photos/facets',
    'GET /api/v1/photos/groups',
    'GET /api/v1/photos/places',
    'GET /api/v1/photos/ai-search',
  ]);
});

test('pagination and timestamps validate strictly', () => {
  const { int, timestamp } = photosTimelineInternals;
  assert.equal(int(null, 100, 1, 200), 100);
  assert.equal(int('200', 100, 1, 200), 200);
  assert.throws(() => int('201', 100, 1, 200), { code: 'BAD_PAGINATION' });
  assert.throws(() => int('1.5', 100, 1, 200), { code: 'BAD_PAGINATION' });
  assert.equal(timestamp('1700000000000', 'from'), 1700000000000);
  assert.throws(() => timestamp('-1', 'from'), { code: 'BAD_DATE' });
  assert.throws(() => timestamp('NaN', 'to'), { code: 'BAD_DATE' });
});

test('date grouping handles unknown values and UTC day', () => {
  const { dayOf } = photosTimelineInternals;
  assert.equal(dayOf({ takenAt: Date.UTC(2024, 0, 2, 23, 59) }), '2024-01-02');
  assert.equal(dayOf({ takenAt: null }), 'unknown');
});

test('facets bucket months by YYYY-MM instead of year, newest first', async () => {
  const originalSearch = photos.search;
  photos.search = async () => ({
    media: [
      { path: 'a.jpg', takenAt: Date.UTC(2026, 11, 17, 12) },
      { path: 'b.jpg', takenAt: Date.UTC(2026, 11, 15, 12) },
      { path: 'c.jpg', takenAt: Date.UTC(2026, 10, 1, 12) },
      { path: 'd.jpg', takenAt: null },
    ],
    count: 4,
    offset: 0,
    limit: 100,
  });
  try {
    const routes = [];
    register({ add: (method, route, handler) => routes.push({ method, route, handler }) });
    const facets = routes.find((r) => r.route === '/api/v1/photos/facets').handler;
    const chunks = [];
    const res = { writeHead() {}, end(body) { chunks.push(body); } };
    await facets(null, res, null, { principal: {}, query: new URLSearchParams() });
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.deepEqual(body.months, [
      { key: '2026-12', count: 2 },
      { key: '2026-11', count: 1 },
    ]);
  } finally {
    photos.search = originalSearch;
  }
});
