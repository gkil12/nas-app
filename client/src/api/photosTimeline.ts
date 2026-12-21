import { buildQuery, type HttpMethod } from './http';
import type { NasClient } from './client';

/** 家庭时间线接口只返回 JSON；媒体由服务端给 thumbUrl 直链或另行取票据。 */
export type PhotoType = 'image' | 'video';
export interface TimelinePhoto {
  id: string;
  name: string;
  path: string;
  member?: string;
  device?: string;
  album?: string;
  size?: number;
  mtime?: number;
  takenAt?: number;
  type: PhotoType;
  thumbUrl?: string;
  url?: string;
  place?: string;
}
export interface TimelineGroupMeta {
  key: string;
  label?: string;
  count?: number;
  cover?: string | TimelinePhoto;
}
export interface TimelinePage {
  items: TimelinePhoto[];
  groups: TimelineGroupMeta[];
  nextCursor?: string | number | null;
  total?: number;
}
export interface PhotoFilters {
  from?: string;
  to?: string;
  member?: string;
  device?: string;
  type?: PhotoType | '';
  album?: string;
  place?: string;
  group?: string;
  cursor?: string | number;
  limit?: number;
}
export interface PhotoFacet {
  id: string;
  name: string;
  count?: number;
}
export interface PhotoFacets {
  members: PhotoFacet[];
  devices: PhotoFacet[];
  albums: PhotoFacet[];
  types: { image?: number; video?: number };
  months: Array<{ key: string; count?: number }>;
}
export interface PhotoBatchGroup {
  key: string;
  start?: number;
  end?: number;
  count: number;
  member?: string;
  device?: string;
  cover?: string | TimelinePhoto;
  items?: TimelinePhoto[];
}
export interface PhotoPlace {
  name: string;
  count: number;
  cover?: string | TimelinePhoto;
  items?: TimelinePhoto[];
}
export interface PhotoSearchResult {
  name: string;
  path?: string;
  thumbUrl?: string;
  mtime?: number;
  takenAt?: number;
  size?: number;
  type?: PhotoType;
}
export interface PhotoSearchResponse {
  engine: 'pigallery2' | 'local' | string;
  items: PhotoSearchResult[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** 时间戳既可能是 Unix 秒/毫秒，也可能是带时区的 ISO 字符串。 */
export function normalizeTimestamp(v: unknown): number | undefined {
  const n = typeof v === 'number' || typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  if (Number.isFinite(n)) return n <= 0 ? undefined : n < 100_000_000_000 ? n * 1000 : n;
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function resolveMediaUrl(baseUrl: string, raw: unknown): string | undefined {
  const url = str(raw).trim();
  if (!url) return undefined;
  if (/^(https?:|blob:|data:)/i.test(url)) return url;
  if (!baseUrl) return url;
  return `${baseUrl}${url.startsWith('/') ? '' : '/'}${url}`;
}

function resolveItem(baseUrl: string, raw: unknown, fallback: Partial<TimelinePhoto> = {}): TimelinePhoto | null {
  const x = obj(raw);
  const path = str(x.path);
  const id = str(x.id) || path;
  const name = str(x.name) || path.split(/[\\/]/).filter(Boolean).pop() || '';
  if (!id && !path && !name) return null;
  const t = x.type ?? x.kind;
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const type: PhotoType = t === 'video' || t === 'movie' || t === 'mp4'
    || fallback.type === 'video' || /^(mp4|mov|m4v|webm|mkv|avi|3gp|wmv|flv|ts|mts)$/.test(ext) ? 'video' : 'image';
  return {
    id: id || name,
    name,
    path: path || fallback.path || name,
    member: str(x.member) || str(x.memberName) || fallback.member || undefined,
    device: str(x.device) || str(x.deviceName) || fallback.device || undefined,
    album: str(x.album) || fallback.album || undefined,
    place: str(x.place) || fallback.place || undefined,
    size: num(x.size) ?? fallback.size,
    mtime: normalizeTimestamp(x.mtime ?? x.modified) ?? fallback.mtime,
    takenAt: normalizeTimestamp(x.takenAt ?? x.taken_at ?? x.taken_time ?? x.dateTaken) ?? normalizeTimestamp(x.mtime),
    type,
    thumbUrl: resolveMediaUrl(baseUrl, x.thumbUrl ?? x.thumb_url ?? x.thumbnailUrl ?? x.thumb) ?? fallback.thumbUrl,
    url: resolveMediaUrl(baseUrl, x.url ?? x.originalUrl ?? x.original_url ?? x.href) ?? fallback.url,
  };
}

function knownCover(baseUrl: string, raw: unknown): string | TimelinePhoto | undefined {
  if (typeof raw === 'string') return resolveMediaUrl(baseUrl, raw);
  const cover = obj(raw);
  const url = resolveMediaUrl(baseUrl, cover.thumbUrl ?? cover.thumb_url ?? cover.url);
  if (url) return url;
  return resolveItem(baseUrl, raw) ?? undefined;
}

/** 未能确定 ID 时用路径兜底；搜索结果是纯展示模型，无需伪造 ID。 */
function normalizeCursor(v: unknown): string | number | null {
  return typeof v === 'string' || typeof v === 'number' ? v : null;
}

export function normalizeTimelinePage(raw: unknown, baseUrl = ''): TimelinePage {
  const data = obj(raw);
  const items = arr(Array.isArray(raw) ? raw : data.items ?? data.photos)
    .map((x) => resolveItem(baseUrl, x)).filter((x): x is TimelinePhoto => x !== null);
  return {
    items,
    groups: arr(Array.isArray(raw) ? [] : data.groups).map(obj).filter((x) => str(x.key)).map((x) => ({
      key: str(x.key), label: str(x.label) || undefined, count: num(x.count),
      cover: knownCover(baseUrl, x.cover) as string | TimelinePhoto | undefined,
    })),
    nextCursor: normalizeCursor(data.nextCursor ?? data.next_cursor),
    total: num(data.total),
  };
}

export function normalizeFacets(raw: unknown): PhotoFacets {
  const data = obj(raw);
  const toFacet = (x: unknown): PhotoFacet | null => {
    if (typeof x === 'string') return { id: x, name: x };
    const y = obj(x);
    const id = str(y.id ?? y.key ?? y.name);
    if (!id) return null;
    return { id, name: str(y.name) || id, count: num(y.count) };
  };
  const facetList = (v: unknown): PhotoFacet[] => arr(v).map(toFacet).filter((x): x is PhotoFacet => x !== null);
  const types = obj(data.types);
  return {
    members: facetList(data.members), devices: facetList(data.devices), albums: facetList(data.albums),
    types: { image: num(types.image) ?? num(data.image), video: num(types.video) ?? num(data.video) },
    months: arr(data.months).map(obj).filter((x) => str(x.key)).map((x) => ({ key: str(x.key), count: num(x.count) })),
  };
}

export function normalizeGroups(raw: unknown, baseUrl = ''): PhotoBatchGroup[] {
  const data = obj(raw);
  const groups = arr(Array.isArray(raw) ? raw : data.groups ?? data.items ?? data.photos);
  return groups.map(obj).filter((x) => str(x.key) || arr(x.items).length > 0).map((x, idx) => {
    const items = arr(x.items).map((i) => resolveItem(baseUrl, i)).filter((i): i is TimelinePhoto => i !== null);
    return {
      key: str(x.key) || `group-${idx}`,
      start: normalizeTimestamp(x.start ?? x.startAt ?? x.from), end: normalizeTimestamp(x.end ?? x.endAt ?? x.to),
      count: num(x.count) ?? items.length,
      member: str(x.member) || undefined, device: str(x.device) || undefined,
      cover: knownCover(baseUrl, x.cover) ?? items[0]?.thumbUrl,
      items,
    };
  });
}

export function normalizePlaces(raw: unknown, baseUrl = ''): PhotoPlace[] {
  const data = obj(raw);
  return arr(Array.isArray(raw) ? raw : data.places ?? data.items).map(obj).filter((x) => str(x.name)).map((x) => ({
    name: str(x.name), count: num(x.count) ?? 0, cover: knownCover(baseUrl, x.cover),
    items: arr(x.items).map((i) => resolveItem(baseUrl, i, { place: str(x.name) })).filter((i): i is TimelinePhoto => i !== null),
  }));
}

export function normalizeSearch(raw: unknown, baseUrl = ''): PhotoSearchResponse {
  const data = obj(raw);
  return {
    engine: str(data.engine || data.source) || 'local',
    items: arr(Array.isArray(raw) ? raw : data.items ?? data.results).map(obj).filter((x) => str(x.name) || str(x.path ?? x.thumbUrl)).map((x) => {
      const p = resolveItem(baseUrl, x);
      return {
        name: str(x.name) || p?.name || '', path: str(x.path) || undefined,
        thumbUrl: resolveMediaUrl(baseUrl, x.thumbUrl ?? x.thumb_url ?? x.thumbnailUrl ?? x.thumb) ?? p?.thumbUrl,
        mtime: normalizeTimestamp(x.mtime) ?? p?.mtime, takenAt: normalizeTimestamp(x.takenAt ?? x.mtime) ?? p?.takenAt,
        size: num(x.size) ?? p?.size, type: p?.type,
      };
    }),
  };
}

/**
 * 独立于客户端内核的 photos API 适配层。
 * 队列请求复用 NasClient 内已协商的 baseUrl 与鉴权方式，不复制连接探测代码。
 */
export interface PhotosTimelineApi {
  timeline(filters?: PhotoFilters): Promise<TimelinePage>;
  facets(): Promise<PhotoFacets>;
  groups(gapMinutes?: number, limit?: number): Promise<PhotoBatchGroup[]>;
  places(): Promise<PhotoPlace[]>;
  aiSearch(q: string, tag?: string, limit?: number): Promise<PhotoSearchResponse>;
}

/** 日期筛选框给的是 YYYY-MM-DD（本地日）；服务端 from/to 是毫秒时间戳且含端点。 */
function dateBoundary(value: string | undefined, endOfDay: boolean): string | number | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const ms = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}`).getTime();
  return Number.isFinite(ms) ? ms : value;
}

export function createPhotosTimelineApi(client: NasClient): PhotosTimelineApi {
  // 这些接口目前不在只读 NasClient 的公开方法内；按既有私有请求协议复用。所有端点仍带设备/管理员令牌。
  const send = client as unknown as { request: <T>(method: HttpMethod, path: string, options?: { query?: Record<string,string | number | undefined | null>; timeoutMs?: number }) => Promise<T> };
  // baseUrl 随线路切换改变，查询和相对媒体地址不能使用创建时的旧值。
  const base = () => client.baseUrl.replace(/\/+$/, '');
  const query = (raw: Record<string, unknown>): Record<string, string | number | undefined | null> => {
    const out: Record<string, string | number | undefined | null> = {};
    for (const [key, value] of Object.entries(raw)) if (value !== undefined && value !== null && value !== '') out[key] = String(value);
    return out;
  };
  return {
    async timeline(filters = {}) {
      const raw = await send.request<unknown>('GET', '/api/v1/photos/timeline', {
        query: query({
          from: dateBoundary(filters.from, false), to: dateBoundary(filters.to, true), member: filters.member, device: filters.device,
          type: filters.type, album: filters.album, place: filters.place, group: filters.group,
          cursor: filters.cursor, limit: filters.limit ?? 60,
        }),
      });
      return normalizeTimelinePage(raw, base());
    },
    async facets() { return normalizeFacets(await send.request<unknown>('GET', '/api/v1/photos/facets')); },
    async groups(gapMinutes = 30, limit = 50) {
      return normalizeGroups(await send.request<unknown>('GET', '/api/v1/photos/groups', { query: query({ gapMinutes, limit }) }), base());
    },
    async places() { return normalizePlaces(await send.request<unknown>('GET', '/api/v1/photos/places'), base()); },
    async aiSearch(q, tag, limit = 30) {
      return normalizeSearch(await send.request<unknown>('GET', '/api/v1/photos/ai-search', { query: query({ q, tag, limit }) }), base());
    },
  };
}

/** 按拍摄时间（缺失取修改时间）将照片归为 YYYY-MM-DD，供 timeline 未提供 groups 时显示。 */
export function groupByDay(items: TimelinePhoto[]): Array<{ key: string; label: string; items: TimelinePhoto[] }> {
  const days = new Map<string, TimelinePhoto[]>();
  for (const photo of items) {
    const d = new Date(photo.takenAt ?? photo.mtime ?? 0);
    const key = Number.isNaN(d.getTime()) || d.getTime() <= 0
      ? 'unknown' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const list = days.get(key) ?? [];
    list.push(photo);
    days.set(key, list);
  }
  return [...days.entries()].sort(([a],[b]) => b.localeCompare(a)).map(([key,list]) => ({
    key, items: list,
    label: key === 'unknown' ? '时间未记录' : key,
  }));
}

export function isSafeLink(url: string): boolean {
  return /^(https?:|\/|\.\.?\/)/i.test(url);
}

export function appendQueryValue(path: string, key: string, value: string): string {
  const query = buildQuery({ [key]: value });
  return `${path}${path.includes('?') ? '&' : '?'}${query.startsWith('?') ? query.slice(1) : query}`;
}
