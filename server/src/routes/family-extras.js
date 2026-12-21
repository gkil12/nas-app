import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, json, readJson } from '../http.js';
import { config } from '../config.js';
import { photos } from '../photos.js';
import { settings } from '../db.js';
import { ownerOf } from '../auth.js';
import { resolveSafe } from '../safe-path.js';

/**
 * 家庭照片的补充能力：那年今日 / 事件聚合 / 月度精选 / 相似照片 /
 * 手工的地图与人物标注 / 多人协作相册。
 *
 * 所有接口都挂在现有鉴权之后（index.js 的统一 requireAuth），这里不自行解析令牌。
 * 「地图 / 人物」没有视觉模型做识别 —— 数据完全来自家人用 POST /photos/meta
 * 手工写的标签（place / lat / lon / people / favorite），不是 AI 推断的结果。
 */

/** 上海没有夏令时，固定 UTC+8；用加法取「本地」日期，不依赖服务器时区。 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const EVENT_GAP_MS = 2 * 60 * 60 * 1000;
const SCAN_LIMIT = 500;
const MAX_BEST = 12;
const SCAN_CACHE_TTL_MS = 15_000;

/**
 * 这四个照片补充接口每次都全量走一遍 photos.search。照片没变时连续点
 * 「那年今日 → 事件 → 本月最佳 → 相似照片」会把整棵树 readdir+stat 四遍。
 * 15 秒内复用同一个 owner 的扫描结果（按 owner 隔离；管理员 '*' 单独一份）。
 * 代价：新照片最多晚 15 秒出现在这些补充视图里。
 */
let scanCache = new Map();

async function cachedScan(ctx) {
  const key = ownerOf(ctx) ?? '*';
  const hit = scanCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.result;
  if (hit && hit.pending) return hit.pending;
  const pending = photos.search(ctx.principal, { limit: SCAN_LIMIT }).then((result) => {
    scanCache.set(key, { expiresAt: Date.now() + SCAN_CACHE_TTL_MS, result });
    return result;
  }).catch((e) => {
    if (scanCache.get(key)?.pending === pending) scanCache.delete(key);
    throw e;
  });
  scanCache.set(key, { pending });
  return pending;
}

function clearScanCache() { scanCache.clear(); }

const pad2 = (n) => String(n).padStart(2, '0');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function sizeValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 把毫秒时间戳按 Asia/Shanghai 的墙上时钟拆成 {year, month, day}。 */
function shanghaiParts(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n + SHANGHAI_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return null;
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

const dateKeyOf = (ts) => {
  const p = shanghaiParts(ts);
  return p ? `${p.year}-${pad2(p.month)}-${pad2(p.day)}` : null;
};
const monthDayOf = (ts) => {
  const p = shanghaiParts(ts);
  return p ? `${pad2(p.month)}-${pad2(p.day)}` : null;
};
const monthKeyOf = (ts) => {
  const p = shanghaiParts(ts);
  return p ? `${p.year}-${pad2(p.month)}` : null;
};

// 2 月按 29 天放行：闰年的 02-29 是真日期，交给实际数据决定有没有命中。
const MAX_DAY = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** 解析 ?date=MM-DD；不合法直接 400，不静默变成「今天」。 */
function parseMonthDay(value) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(value ?? '').trim());
  if (!m) throw new HttpError(400, 'date 必须是 MM-DD 格式', 'BAD_DATE');
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > MAX_DAY[month - 1]) {
    throw new HttpError(400, 'date 不是有效的月日', 'BAD_DATE');
  }
  return `${pad2(month)}-${pad2(day)}`;
}

/** 解析 ?month=YYYY-MM。 */
function parseMonth(value) {
  const s = String(value ?? '').trim();
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  if (!m) throw new HttpError(400, 'month 必须是 YYYY-MM 格式', 'BAD_MONTH');
  const month = Number(m[2]);
  if (month < 1 || month > 12) throw new HttpError(400, 'month 不是有效月份', 'BAD_MONTH');
  return s;
}

const todayMonthDay = (now = Date.now()) => monthDayOf(now) ?? '01-01';
const currentMonth = (now = Date.now()) => monthKeyOf(now) ?? '1970-01';

function limitParam(value, fallback = 50, max = 200) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new HttpError(400, 'limit 参数无效', 'BAD_LIMIT');
  return n;
}

/** 对外统一的照片条目形状：保证 path / name / takenAt / type 四个字段一定在。 */
function shapeItem(m) {
  const takenAt = Number(m?.takenAt ?? m?.taken_at ?? m?.taken);
  const p = m?.path ?? null;
  const size = sizeValue(m?.size);
  return {
    path: p,
    name: m?.name ?? (p ? path.posix.basename(String(p).replaceAll('\\', '/')) : ''),
    takenAt: Number.isFinite(takenAt) ? takenAt : null,
    type: m?.type === 'video' ? 'video' : 'image',
    size,
  };
}

/* ─────────────────────── 1. 那年今日 ─────────────────────── */

/**
 * 按 Asia/Shanghai 的「月-日」筛，命中后按年份从新到旧分组。
 * 注意：这里用的是 takenAt 在**上海本地时间**的日期，不是 UTC 的 slice(0, 10)。
 */
function buildOnThisDay(media, date) {
  const byYear = new Map();
  for (const m of Array.isArray(media) ? media : []) {
    const ts = Number(m?.takenAt ?? m?.taken_at);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (monthDayOf(ts) !== date) continue;
    const year = shanghaiParts(ts).year;
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push(shapeItem(m));
  }
  return [...byYear.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([year, items]) => {
      items.sort((a, b) => (b.takenAt ?? 0) - (a.takenAt ?? 0) || String(a.path).localeCompare(String(b.path)));
      return { year, count: items.length, items };
    });
}

/* ─────────────────────── 2. 事件聚合 ─────────────────────── */

/**
 * 贪心分段：按 takenAt 升序走，同一上海日且与上一张的间隔 <= 2 小时归为同一事件。
 * 日期变了（跨午夜）或空档 > 2 小时就开新事件。id/title 都由数据决定，重复请求同结果。
 */
function buildEvents(media) {
  const rows = [];
  for (const m of Array.isArray(media) ? media : []) {
    const ts = Number(m?.takenAt ?? m?.taken_at);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    rows.push({ ts, item: shapeItem(m) });
  }
  rows.sort((a, b) => a.ts - b.ts || String(a.item.path).localeCompare(String(b.item.path)));

  const chunks = [];
  let cur = null;
  for (const row of rows) {
    if (cur && dateKeyOf(cur.end) === dateKeyOf(row.ts) && row.ts - cur.end <= EVENT_GAP_MS) {
      cur.items.push(row.item);
      cur.end = row.ts;
    } else {
      cur = { start: row.ts, end: row.ts, items: [row.item] };
      chunks.push(cur);
    }
  }

  return chunks
    .map((c) => {
      const items = [...c.items].sort(
        (a, b) => (b.takenAt ?? 0) - (a.takenAt ?? 0) || String(a.path).localeCompare(String(b.path)),
      );
      return {
        id: `evt-${c.start}-${c.end}`,
        title: `${dateKeyOf(c.start)} 的回忆`,
        start: c.start,
        end: c.end,
        count: items.length,
        cover: items[0] ?? null,
        items,
      };
    })
    .sort((a, b) => b.start - a.start || String(a.id).localeCompare(String(b.id)));
}

/* ─────────────────────── 3. 月度精选 ─────────────────────── */

/**
 * 本地启发式（不是 AI）：在指定月份里，每天只留文件最大的一张，再按文件大小取前 12 张。
 * 只看 size 与「每天至多一张」的多样性，不读画面内容，不调用任何模型。
 */
function buildBest(media, month) {
  const byDay = new Map();
  for (const m of Array.isArray(media) ? media : []) {
    const ts = Number(m?.takenAt ?? m?.taken_at);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (monthKeyOf(ts) !== month) continue;
    const item = shapeItem(m);
    const day = dateKeyOf(ts);
    const prev = byDay.get(day);
    const better = !prev
      || (item.size ?? 0) > (prev.size ?? 0)
      || ((item.size ?? 0) === (prev.size ?? 0) && (item.takenAt ?? 0) > (prev.takenAt ?? 0))
      || ((item.size ?? 0) === (prev.size ?? 0) && (item.takenAt ?? 0) === (prev.takenAt ?? 0)
        && String(item.path).localeCompare(String(prev.path)) < 0);
    if (better) byDay.set(day, item);
  }
  return [...byDay.values()]
    .sort(
      (a, b) => (b.size ?? 0) - (a.size ?? 0)
        || (b.takenAt ?? 0) - (a.takenAt ?? 0)
        || String(a.path).localeCompare(String(b.path)),
    )
    .slice(0, MAX_BEST);
}

/* ─────────────────────── 4. 相似照片（只报告，不删除） ─────────────────────── */

function extOf(p) {
  const s = String(p ?? '').replaceAll('\\', '/');
  const base = s.slice(s.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i >= 0 ? base.slice(i + 1).toLowerCase() : '';
}

function baseNameOf(p) {
  return String(p ?? '').replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? '';
}

/**
 * 没有感知哈希（不做像素解码），只按「文件大小相差 <= 1% 且扩展名相同」找疑似近似图。
 * 这是启发式的候选分组，只报告、绝不删除任何文件。size < 1024 的过小文件不参与。
 */
function buildSimilarGroups(media) {
  const candidates = [];
  for (const m of Array.isArray(media) ? media : []) {
    const size = Number(m?.size);
    if (!Number.isFinite(size) || size < 1024) continue;
    const p = String(m?.path ?? '');
    if (!p) continue;
    const ta = Number(m?.takenAt ?? m?.taken_at);
    candidates.push({
      path: p,
      name: m?.name ?? baseNameOf(p),
      size,
      takenAt: Number.isFinite(ta) ? ta : null,
      ext: extOf(p),
    });
  }
  candidates.sort((a, b) => a.ext.localeCompare(b.ext) || a.size - b.size || a.path.localeCompare(b.path));

  const used = new Set();
  const groups = [];
  for (let i = 0; i < candidates.length; i++) {
    if (used.has(i)) continue;
    const seed = candidates[i];
    used.add(i);
    const members = [seed];
    const maxSize = seed.size * 1.01;
    for (let j = i + 1; j < candidates.length; j++) {
      const other = candidates[j];
      // candidates are sorted by ext then size, so stop once out of this ext/size window
      if (other.ext !== seed.ext || other.size > maxSize) break;
      if (!used.has(j) && Math.abs(other.size - seed.size) <= seed.size * 0.01) {
        used.add(j);
        members.push(other);
      }
    }
    if (members.length < 2) continue;
    const items = members.map((m) => ({ path: m.path, name: m.name, size: m.size, takenAt: m.takenAt }));
    groups.push({
      key: `${seed.ext || 'noext'}:${seed.size}`,
      reason: 'same-size-and-type',
      count: items.length,
      items,
    });
  }
  return groups.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** photos.search 基本都会带 size；没有的（某些引擎响应）再落回磁盘 stat 一次。 */
async function withSizes(media) {
  return Promise.all((Array.isArray(media) ? media : []).map(async (m) => {
    if (sizeValue(m?.size) !== null) return m;
    try {
      const { abs } = resolveSafe(m.path, config.roots);
      const st = await fsp.stat(abs);
      return { ...m, size: st.size };
    } catch {
      return m;
    }
  }));
}

/* ─────────────────────── 5. 照片元数据（手工标注） ─────────────────────── */

/**
 * 手工标注按 owner 隔离，键与 files-batch 的 file-tags 完全同款：
 *   device 令牌 -> photo-meta:<userId>（默认成员恰好是 photo-meta:family）
 *   root/admin  -> photo-meta:*（看全家）
 * 没有任何视觉模型，这里的 place / people 只是家人自己写的标签，不是识别结果。
 */
const META_PREFIX = 'photo-meta:';
const metaKeyFor = (ctx) => `${META_PREFIX}${ownerOf(ctx) ?? '*'}`;

function parseSettingJson(key, fallback) {
  try {
    const text = settings.get(key, null);
    if (text == null || text === '') return fallback;
    const v = JSON.parse(text);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function loadMeta(ctx) {
  const v = parseSettingJson(metaKeyFor(ctx), {});
  return isObject(v) ? v : {};
}

function toCoordinate(value, min, max, key) {
  if (value === null) return null;
  const n = typeof value === 'number' ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new HttpError(400, `${key} 必须是 ${min} 到 ${max} 之间的数字`, 'BAD_META');
  }
  return n;
}

function normalizePeople(value) {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'people 必须是字符串数组', 'BAD_META');
  if (value.length > 50) throw new HttpError(400, 'people 最多 50 个名字', 'BAD_META');
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw new HttpError(400, 'people 的每一项必须是字符串', 'BAD_META');
    const name = raw.trim();
    if (!name) continue;
    if (name.length > 80) throw new HttpError(400, 'people 的名字不能超过 80 个字符', 'BAD_META');
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  if (out.length > 50) throw new HttpError(400, 'people 最多 50 个名字', 'BAD_META');
  return out;
}

/** 校验 POST /photos/meta 的 body，返回 { path, patch }；只更新给了的字段。 */
function normalizeMetaPatch(body) {
  if (!isObject(body)) throw new HttpError(400, '请求体必须是 JSON 对象', 'BAD_BODY');
  if (typeof body.path !== 'string' || !body.path.trim()) {
    throw new HttpError(400, 'path 必须是非空字符串', 'BAD_PATH');
  }
  const pathValue = body.path.trim();
  if (pathValue.length > 1024) throw new HttpError(400, 'path 过长', 'BAD_PATH');

  const patch = {};
  if (Object.hasOwn(body, 'place')) {
    if (body.place === null) patch.place = null;
    else if (typeof body.place !== 'string') throw new HttpError(400, 'place 必须是字符串', 'BAD_META');
    else {
      const place = body.place.trim();
      if ([...place].length > 120) throw new HttpError(400, 'place 不能超过 120 个字符', 'BAD_META');
      patch.place = place || null;
    }
  }
  if (Object.hasOwn(body, 'lat')) patch.lat = toCoordinate(body.lat, -90, 90, 'lat');
  if (Object.hasOwn(body, 'lon')) patch.lon = toCoordinate(body.lon, -180, 180, 'lon');
  if (Object.hasOwn(body, 'people')) patch.people = normalizePeople(body.people);
  if (Object.hasOwn(body, 'favorite')) {
    if (typeof body.favorite !== 'boolean') throw new HttpError(400, 'favorite 必须是布尔值', 'BAD_META');
    patch.favorite = body.favorite;
  }
  return { path: pathValue, patch };
}

/** 从 meta 里挑出有有效经纬度的条目 -> points；同 place 名的合成 places。 */
function buildMap(meta) {
  const points = [];
  const byPlace = new Map();
  for (const [p, m] of Object.entries(isObject(meta) ? meta : {})) {
    if (!isObject(m)) continue;
    if (m.lat === null || m.lat === undefined || m.lat === '' || m.lon === null || m.lon === undefined || m.lon === '') continue;
    const lat = Number(m.lat);
    const lon = Number(m.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    const place = typeof m.place === 'string' ? m.place.trim() : '';
    const point = { path: p, name: baseNameOf(p), place, lat, lon, count: 1 };
    points.push(point);
    if (place) {
      if (!byPlace.has(place)) byPlace.set(place, []);
      byPlace.get(place).push(point);
    }
  }
  points.sort((a, b) => a.place.localeCompare(b.place) || a.path.localeCompare(b.path));
  const places = [...byPlace.entries()]
    .map(([name, items]) => ({ name, lat: items[0].lat, lon: items[0].lon, count: items.length, items }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { points, places };
}

/** 从 meta.people 聚合：一个人 -> 涉及的照片集合。 */
function buildPeople(meta) {
  const byName = new Map();
  const seenBy = new Map();
  for (const [p, m] of Object.entries(isObject(meta) ? meta : {})) {
    if (!isObject(m) || !Array.isArray(m.people)) continue;
    for (const raw of m.people) {
      if (typeof raw !== 'string') continue;
      const name = raw.trim();
      if (!name) continue;
      if (!byName.has(name)) { byName.set(name, { name, items: [] }); seenBy.set(name, new Set()); }
      const g = byName.get(name);
      const seen = seenBy.get(name);
      if (!seen.has(p)) { seen.add(p); g.items.push({ path: p, name: baseNameOf(p) }); }
    }
  }
  return [...byName.values()]
    .map((g) => ({ name: g.name, count: g.items.length, cover: g.items[0] ?? null, items: g.items }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/* ─────────────────────── 6. 多人协作相册 ─────────────────────── */

const ALBUMS_KEY = 'collab-albums-v1';

function loadAlbums() {
  const v = parseSettingJson(ALBUMS_KEY, []);
  if (!Array.isArray(v)) return [];
  return v.filter((a) => isObject(a) && typeof a.id === 'string').map((a) => ({
    ...a,
    items: Array.isArray(a.items) ? a.items.filter((x) => typeof x === 'string') : [],
    comments: Array.isArray(a.comments) ? a.comments.filter(isObject) : [],
    likes: Array.isArray(a.likes) ? a.likes.filter(isObject) : [],
  }));
}

const saveAlbums = (albums) => settings.set(ALBUMS_KEY, JSON.stringify(albums));

function getAlbum(albums, id) {
  const album = albums.find((a) => a.id === id);
  if (!album) throw new HttpError(404, '协作相册不存在', 'ALBUM_NOT_FOUND');
  return album;
}

const albumSummary = (a) => ({
  id: a.id,
  name: a.name,
  count: a.items.length,
  cover: a.items[0] ?? null,
  updatedAt: a.updatedAt ?? a.createdAt ?? 0,
});

const albumView = (a) => ({ ...a, count: a.items.length, cover: a.items[0] ?? null });

function validateAlbumName(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'name 必须是字符串', 'BAD_ALBUM_NAME');
  const name = value.trim();
  if (!name) throw new HttpError(400, 'name 不能为空', 'BAD_ALBUM_NAME');
  if ([...name].length > 60) throw new HttpError(400, 'name 不能超过 60 个字符', 'BAD_ALBUM_NAME');
  return name;
}

function validateCommentText(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'text 必须是字符串', 'BAD_COMMENT');
  const text = value.trim();
  if (!text) throw new HttpError(400, 'text 不能为空', 'BAD_COMMENT');
  if ([...text].length > 500) throw new HttpError(400, 'text 不能超过 500 个字符', 'BAD_COMMENT');
  return text;
}

function validateItemPath(value) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'path 必须是非空字符串', 'BAD_PATH');
  const p = value.trim();
  if (p.length > 1024) throw new HttpError(400, 'path 过长', 'BAD_PATH');
  return p;
}

const actorName = (ctx) => (ctx?.principal?.name ? String(ctx.principal.name) : '家人');

/** 老数据里 likes 可能没 by（只有 author）：读的时候回退成 author。 */
function likeByOf(like) {
  if (Array.isArray(like?.by)) return like.by.filter((x) => typeof x === 'string');
  if (typeof like?.by === 'string' && like.by) return [like.by];
  if (typeof like?.author === 'string' && like.author) return [like.author];
  return [];
}

/** 当前查看者对一个 path 的赞：有则删、无则加（toggle）。返回 {liked, like}。 */
function toggleAlbumLike(album, pathValue, viewer, at = Date.now()) {
  if (!Array.isArray(album.likes)) album.likes = [];
  let like = album.likes.find((l) => isObject(l) && l.path === pathValue);
  if (!like) {
    like = { path: pathValue, count: 0, by: [], at };
    album.likes.push(like);
  }
  const by = likeByOf(like);
  const i = by.indexOf(viewer);
  let liked;
  if (i >= 0) {
    by.splice(i, 1);
    liked = false;
  } else {
    by.push(viewer);
    liked = true;
  }
  like.by = by;
  like.count = by.length;
  like.at = at;
  if (by.length === 0) album.likes = album.likes.filter((l) => l !== like);
  return { liked, like: { path: pathValue, count: by.length, by: [...by], at } };
}

/* ─────────────────────── 注册 ─────────────────────── */

/** Register supplementary family-photo APIs. Mount alongside routes/photos.js. */
export function register(router) {
  router.add('GET', '/api/v1/photos/on-this-day', async (_req, res, _p, ctx) => {
    const raw = ctx.query.get('date');
    const date = raw === null || raw === '' ? todayMonthDay() : parseMonthDay(raw);
    const result = await cachedScan(ctx);
    json(res, 200, { ok: true, date, groups: buildOnThisDay(result?.media ?? [], date) });
  });

  router.add('GET', '/api/v1/photos/events', async (_req, res, _p, ctx) => {
    const limit = limitParam(ctx.query.get('limit'), 50, 200);
    const result = await cachedScan(ctx);
    const all = buildEvents(result?.media ?? []);
    json(res, 200, { ok: true, total: all.length, events: all.slice(0, limit) });
  });

  router.add('GET', '/api/v1/photos/best', async (_req, res, _p, ctx) => {
    const raw = ctx.query.get('month');
    const month = raw === null || raw === '' ? currentMonth() : parseMonth(raw);
    const result = await cachedScan(ctx);
    const items = buildBest(result?.media ?? [], month);
    json(res, 200, { ok: true, month, count: items.length, items });
  });

  router.add('GET', '/api/v1/photos/similar', async (_req, res, _p, ctx) => {
    const result = await cachedScan(ctx);
    const media = await withSizes(result?.media ?? []);
    let groups = buildSimilarGroups(media);
    const wanted = ctx.query.get('path');
    if (wanted) groups = groups.filter((g) => g.items.some((it) => it.path === wanted));
    json(res, 200, { ok: true, groups, scanned: media.length, truncated: Boolean(result?.truncated) });
  });

  router.add('GET', '/api/v1/photos/meta', async (_req, res, _p, ctx) => {
    const map = loadMeta(ctx);
    const wanted = ctx.query.get('path');
    if (wanted !== null && wanted !== '') {
      const entry = isObject(map[wanted]) ? map[wanted] : {};
      json(res, 200, { ok: true, path: wanted, meta: entry, ...entry });
    } else {
      json(res, 200, { ok: true, meta: map });
    }
  });

  router.add('POST', '/api/v1/photos/meta', async (req, res, _p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const { path: pathValue, patch } = normalizeMetaPatch(body);
    const map = loadMeta(ctx);
    const prev = isObject(map[pathValue]) ? map[pathValue] : {};
    const entry = { ...prev, ...patch, path: pathValue, updatedAt: Date.now() };
    map[pathValue] = entry;
    settings.set(metaKeyFor(ctx), JSON.stringify(map));
    json(res, 200, { ok: true, path: pathValue, meta: entry, ...entry });
  });

  router.add('GET', '/api/v1/photos/map', async (_req, res, _p, ctx) => {
    const { points, places } = buildMap(loadMeta(ctx));
    json(res, 200, { ok: true, points, places });
  });

  router.add('GET', '/api/v1/photos/people', async (_req, res, _p, ctx) => {
    json(res, 200, { ok: true, people: buildPeople(loadMeta(ctx)) });
  });

  router.add('GET', '/api/v1/collab/albums', async (_req, res, _p, _ctx) => {
    const albums = loadAlbums()
      .slice()
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0)
        || String(a.id).localeCompare(String(b.id)))
      .map(albumSummary);
    json(res, 200, { ok: true, albums });
  });

  router.add('POST', '/api/v1/collab/albums', async (req, res, _p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const name = validateAlbumName(body?.name);
    const at = Date.now();
    const album = {
      id: crypto.randomUUID(),
      name,
      createdBy: actorName(ctx),
      createdAt: at,
      updatedAt: at,
      items: [],
      comments: [],
      likes: [],
    };
    const albums = loadAlbums();
    albums.push(album);
    saveAlbums(albums);
    json(res, 200, { ok: true, album: albumView(album) });
  });

  router.add('GET', '/api/v1/collab/albums/:id', async (_req, res, p, _ctx) => {
    const album = getAlbum(loadAlbums(), p.id);
    json(res, 200, { ok: true, album: albumView(album) });
  });

  router.add('POST', '/api/v1/collab/albums/:id/items', async (req, res, p, _ctx) => {
    const albums = loadAlbums();
    const album = getAlbum(albums, p.id);
    const body = await readJson(req, config.maxBodyBytes);
    const pathValue = validateItemPath(body?.path);
    let added = false;
    if (!album.items.includes(pathValue)) {
      album.items.push(pathValue);
      album.updatedAt = Date.now();
      added = true;
      saveAlbums(albums);
    }
    json(res, 200, { ok: true, added, album: albumView(album) });
  });

  router.add('POST', '/api/v1/collab/albums/:id/comments', async (req, res, p, ctx) => {
    const albums = loadAlbums();
    const album = getAlbum(albums, p.id);
    const body = await readJson(req, config.maxBodyBytes);
    const text = validateCommentText(body?.text);
    let pathValue = null;
    if (isObject(body) && body.path !== undefined && body.path !== null && body.path !== '') {
      pathValue = validateItemPath(body.path);
    }
    const at = Date.now();
    const comment = { id: crypto.randomUUID(), path: pathValue, author: actorName(ctx), text, at };
    album.comments.push(comment);
    album.updatedAt = at;
    saveAlbums(albums);
    json(res, 200, { ok: true, comment, album: albumView(album) });
  });

  router.add('POST', '/api/v1/collab/albums/:id/likes', async (req, res, p, ctx) => {
    const albums = loadAlbums();
    const album = getAlbum(albums, p.id);
    const body = await readJson(req, config.maxBodyBytes);
    const pathValue = validateItemPath(body?.path);
    const at = Date.now();
    const result = toggleAlbumLike(album, pathValue, actorName(ctx), at);
    album.updatedAt = at;
    saveAlbums(albums);
    json(res, 200, { ok: true, liked: result.liked, like: result.like, count: result.like.count, by: result.like.by });
  });

  // 可选的只读别名：直接读 files-batch 写下的 file-tags:<owner> 映射。
  router.add('GET', '/api/v1/photos/tags', async (_req, res, _p, ctx) => {
    const owner = ownerOf(ctx);
    const map = parseSettingJson(`file-tags:${owner ?? '*'}`, {});
    const wanted = ctx.query.get('path');
    if (wanted !== null && wanted !== '') {
      json(res, 200, { ok: true, path: wanted, tags: Array.isArray(map[wanted]) ? map[wanted] : [] });
    } else {
      json(res, 200, { ok: true, tags: isObject(map) ? map : {} });
    }
  });
}

export const familyExtrasInternals = {
  shanghaiParts,
  dateKeyOf,
  monthDayOf,
  monthKeyOf,
  parseMonthDay,
  parseMonth,
  todayMonthDay,
  currentMonth,
  limitParam,
  shapeItem,
  buildOnThisDay,
  buildEvents,
  buildBest,
  buildSimilarGroups,
  normalizeMetaPatch,
  normalizePeople,
  buildMap,
  buildPeople,
  validateAlbumName,
  validateCommentText,
  validateItemPath,
  likeByOf,
  toggleAlbumLike,
  albumSummary,
  clearScanCache,
  SCAN_CACHE_TTL_MS,
};

/** 别名：与 routes/photos-timeline.js 的 `...Internals` 导出保持同一种用法。 */
export const internals = familyExtrasInternals;
