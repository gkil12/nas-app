import { HttpError, json } from '../http.js';
import { photos } from '../photos.js';

const MAX_LIMIT = 200;
const int = (value, fallback, min, max) => {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(400, '分页参数无效', 'BAD_PAGINATION');
  return n;
};
const timestamp = (value, key) => {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `${key} 必须是非负毫秒时间戳`, 'BAD_DATE');
  return n;
};
const getPage = (principal, q, text = '') => photos.search(principal, {
  text,
  path: q.get('path') || undefined,
  from: timestamp(q.get('from'), 'from'),
  to: timestamp(q.get('to'), 'to'),
  limit: int(q.get('limit'), 100, 1, MAX_LIMIT),
  offset: int(q.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER),
});
const dayOf = (item) => {
  const t = Number(item.takenAt ?? item.taken_at);
  return Number.isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : 'unknown';
};
const hasPlace = (m) => typeof (m.place ?? m.location) === 'string' && (m.place ?? m.location).trim();

/** Register supplementary family-photo APIs. Mount alongside routes/photos.js. */
export function register(router) {
  router.add('GET', '/api/v1/photos/timeline', async (_req, res, _p, ctx) => {
    const result = await getPage(ctx.principal, ctx.query);
    const items = (result.media ?? []).map((m) => ({ ...m, id: m.path, type: m.type === 'video' ? 'video' : 'image', mtime: m.takenAt }));
    const grouped = new Map();
    for (const item of items) { const key = dayOf(item); if (!grouped.has(key)) grouped.set(key, []); grouped.get(key).push(item); }
    json(res, 200, { ok: true, items, total: result.count ?? items.length,
      nextCursor: result.offset + result.limit < result.count ? result.offset + result.limit : null,
      groups: [...grouped].map(([key, rows]) => ({ key, label: key, count: rows.length, cover: rows[0] })) });
  });

  router.add('GET', '/api/v1/photos/facets', async (_req, res, _p, ctx) => {
    // Facets are derived only from the same scoped, date/path-filtered result page.
    const result = await getPage(ctx.principal, ctx.query, '');
    const months = new Map();
    let photosCount = 0;
    for (const item of result.media ?? []) {
      const day = dayOf(item);
      if (day !== 'unknown') months.set(day.slice(0, 7), (months.get(day.slice(0, 7)) ?? 0) + 1);
      photosCount++;
    }
    const facets = (field) => {
      const values = new Map();
      for (const m of result.media ?? []) { const v = m[field]; if (typeof v === 'string' && v.trim()) values.set(v, (values.get(v) ?? 0) + 1); }
      return [...values].map(([name, count]) => ({ id: name, name, count }));
    };
    json(res, 200, { ok: true, count: result.count ?? photosCount, sampled: photosCount, members: facets('member'), devices: facets('device'), albums: facets('album'),
      types: { image: photosCount, video: 0 }, months: [...months].sort((a, b) => b[0].localeCompare(a[0])).map(([key, count]) => ({ key, count })) });
  });

  router.add('GET', '/api/v1/photos/groups', async (_req, res, _p, ctx) => {
    const result = await getPage(ctx.principal, ctx.query);
    const groups = new Map();
    for (const item of result.media ?? []) {
      const key = dayOf(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    json(res, 200, { ok: true, groups: [...groups].map(([date, items]) => ({ key: date, date, count: items.length, items, media: items, cover: items[0] })) });
  });

  router.add('GET', '/api/v1/photos/places', async (_req, res, _p, ctx) => {
    const result = await getPage(ctx.principal, ctx.query);
    const places = new Map();
    for (const item of result.media ?? []) {
      if (!hasPlace(item)) continue;
      const name = String(item.place ?? item.location).trim();
      if (!places.has(name)) places.set(name, []);
      places.get(name).push(item);
    }
    json(res, 200, { ok: true, places: [...places].map(([name, items]) => ({ name, count: items.length, items, media: items })) });
  });

  router.add('GET', '/api/v1/photos/ai-search', async (_req, res, _p, ctx) => {
    const text = String(ctx.query.get('q') ?? ctx.query.get('text') ?? '').trim();
    if (!text) throw new HttpError(400, '缺少 text 参数', 'MISSING_TEXT');
    if (text.length > 200) throw new HttpError(400, 'text 不能超过 200 个字符', 'TEXT_TOO_LONG');
    // Search backend is filename/date indexed; do not claim semantic AI inference.
    const result = await getPage(ctx.principal, ctx.query, text);
    json(res, 200, { ok: true, engine: 'local', mode: 'indexed-text', items: result.media ?? [], total: result.count ?? 0 });
  });
}

export const photosTimelineInternals = { dayOf, int, timestamp };
