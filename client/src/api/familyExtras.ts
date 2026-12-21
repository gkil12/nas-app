import type { HttpMethod } from './http';
import type { NasClient } from './client';

/** 家庭相册补充接口的展示模型。没有视觉模型：people / map 全部来自手工标注。 */
export interface ExtraPhoto {
  path: string;
  name: string;
  takenAt: number | null;
  type: 'image' | 'video';
  size: number | null;
}

export interface OnThisDayGroup { year: number; count: number; items: ExtraPhoto[] }
export interface OnThisDayResult { date: string; groups: OnThisDayGroup[] }

export interface PhotoEvent {
  id: string; title: string; start: number; end: number; count: number;
  cover: ExtraPhoto | null; items: ExtraPhoto[];
}

export interface BestResult { month: string; count: number; items: ExtraPhoto[] }

export interface SimilarGroup {
  key: string; reason: string; count: number;
  items: Array<{ path: string; name: string; size: number; takenAt: number | null }>;
}
export interface SimilarResult { groups: SimilarGroup[]; scanned: number; truncated: boolean }

export interface MapPoint { path: string; name: string; place: string; lat: number; lon: number; count: number }
export interface MapPlace { name: string; lat: number; lon: number; count: number; items: MapPoint[] }
export interface PhotoMapResult { points: MapPoint[]; places: MapPlace[] }

export interface PeopleGroup {
  name: string; count: number; cover: { path: string; name: string } | null;
  items: Array<{ path: string; name: string }>;
}

export interface CollabAlbum {
  id: string; name: string; description?: string; count?: number; cover?: string | null;
  items?: string[]; comments?: Array<Record<string, unknown>>; likes?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

export function normalizeExtraPhoto(raw: unknown): ExtraPhoto | null {
  const x = obj(raw);
  const path = str(x.path);
  const name = str(x.name) || path.replaceAll('\\', '/').split('/').filter(Boolean).pop() || '';
  if (!path && !name) return null;
  return { path: path || name, name, takenAt: num(x.takenAt), type: x.type === 'video' ? 'video' : 'image', size: num(x.size) };
}

function photos(v: unknown): ExtraPhoto[] {
  return arr(v).map(normalizeExtraPhoto).filter((x): x is ExtraPhoto => x !== null);
}

export function normalizeOnThisDay(raw: unknown): OnThisDayResult {
  const data = obj(raw);
  return {
    date: str(data.date),
    groups: arr(data.groups).map(obj).filter((g) => g.year !== undefined).map((g) => ({
      year: Number(g.year) || 0, count: num(g.count) ?? 0, items: photos(g.items),
    })),
  };
}

export function normalizeEvents(raw: unknown): PhotoEvent[] {
  return arr(obj(raw).events).map(obj).map((e) => ({
    id: str(e.id), title: str(e.title), start: num(e.start) ?? 0, end: num(e.end) ?? 0,
    count: num(e.count) ?? 0, cover: normalizeExtraPhoto(e.cover), items: photos(e.items),
  }));
}

export function normalizeBest(raw: unknown): BestResult {
  const data = obj(raw);
  const items = photos(data.items);
  return { month: str(data.month), count: num(data.count) ?? items.length, items };
}

export function normalizeSimilar(raw: unknown): SimilarResult {
  const data = obj(raw);
  return {
    scanned: num(data.scanned) ?? 0, truncated: data.truncated === true,
    groups: arr(data.groups).map(obj).map((g) => ({
      key: str(g.key), reason: str(g.reason), count: num(g.count) ?? 0,
      items: arr(g.items).map(obj).map((x) => ({ path: str(x.path), name: str(x.name), size: num(x.size) ?? 0, takenAt: num(x.takenAt) })),
    })),
  };
}

export function normalizePhotoMap(raw: unknown): PhotoMapResult {
  const data = obj(raw);
  return {
    points: arr(data.points).map(obj).map((p) => ({
      path: str(p.path), name: str(p.name), place: str(p.place),
      lat: num(p.lat) ?? 0, lon: num(p.lon) ?? 0, count: num(p.count) ?? 1,
    })),
    places: arr(data.places).map(obj).map((p) => ({
      name: str(p.name), lat: num(p.lat) ?? 0, lon: num(p.lon) ?? 0, count: num(p.count) ?? 0,
      items: arr(p.items).map(obj).map((x) => ({
        path: str(x.path), name: str(x.name), place: str(x.place), lat: num(x.lat) ?? 0, lon: num(x.lon) ?? 0, count: num(x.count) ?? 1,
      })),
    })),
  };
}

export function normalizePeople(raw: unknown): PeopleGroup[] {
  return arr(obj(raw).people).map(obj).map((p) => ({
    name: str(p.name), count: num(p.count) ?? 0,
    cover: p.cover ? { path: str(obj(p.cover).path), name: str(obj(p.cover).name) } : null,
    items: arr(p.items).map(obj).map((x) => ({ path: str(x.path), name: str(x.name) })),
  }));
}

export function normalizeAlbums(raw: unknown): CollabAlbum[] {
  return arr(obj(raw).albums).map(obj).map((a) => ({ ...a, id: str(a.id), name: str(a.name) }));
}

export interface FamilyExtrasApi {
  onThisDay(date?: string): Promise<OnThisDayResult>;
  events(limit?: number): Promise<PhotoEvent[]>;
  best(month?: string): Promise<BestResult>;
  similar(limit?: number): Promise<SimilarResult>;
  photoMap(): Promise<PhotoMapResult>;
  people(): Promise<PeopleGroup[]>;
  albums(): Promise<CollabAlbum[]>;
  createAlbum(name: string, description?: string): Promise<CollabAlbum>;
  addItem(id: string, path: string): Promise<CollabAlbum>;
  comment(id: string, text: string): Promise<CollabAlbum>;
  like(id: string, path: string): Promise<{ liked: boolean; count: number }>;
  getMeta(path: string): Promise<Record<string, unknown>>;
  saveMeta(path: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function createFamilyExtrasApi(client: NasClient): FamilyExtrasApi {
  const send = client as unknown as { request: <T>(method: HttpMethod, path: string, options?: { query?: Record<string, string | number | undefined | null>; body?: unknown; timeoutMs?: number }) => Promise<T> };
  const q = (raw: Record<string, unknown>): Record<string, string | number | undefined | null> => {
    const out: Record<string, string | number | undefined | null> = {};
    for (const [key, value] of Object.entries(raw)) if (value !== undefined && value !== null && value !== '') out[key] = String(value);
    return out;
  };
  return {
    async onThisDay(date) { return normalizeOnThisDay(await send.request<unknown>('GET', '/api/v1/photos/on-this-day', { query: q({ date }) })); },
    async events(limit = 50) { return normalizeEvents(await send.request<unknown>('GET', '/api/v1/photos/events', { query: q({ limit }) })); },
    async best(month) { return normalizeBest(await send.request<unknown>('GET', '/api/v1/photos/best', { query: q({ month }) })); },
    async similar(limit = 50) { return normalizeSimilar(await send.request<unknown>('GET', '/api/v1/photos/similar', { query: q({ limit }) })); },
    async photoMap() { return normalizePhotoMap(await send.request<unknown>('GET', '/api/v1/photos/map')); },
    async people() { return normalizePeople(await send.request<unknown>('GET', '/api/v1/photos/people')); },
    async albums() { return normalizeAlbums(await send.request<unknown>('GET', '/api/v1/collab/albums')); },
    async createAlbum(name, description) { const data = obj(await send.request<unknown>('POST', '/api/v1/collab/albums', { body: { name, description } })); return data.album as CollabAlbum; },
    async addItem(id, path) { const data = obj(await send.request<unknown>('POST', `/api/v1/collab/albums/${encodeURIComponent(id)}/items`, { body: { path } })); return data.album as CollabAlbum; },
    async comment(id, text) { const data = obj(await send.request<unknown>('POST', `/api/v1/collab/albums/${encodeURIComponent(id)}/comments`, { body: { text } })); return data.album as CollabAlbum; },
    async like(id, path) { const data = obj(await send.request<unknown>('POST', `/api/v1/collab/albums/${encodeURIComponent(id)}/likes`, { body: { path } })); return { liked: data.liked === true, count: num(data.count) ?? 0 }; },
    async getMeta(path) { const data = obj(await send.request<unknown>('GET', '/api/v1/photos/meta', { query: q({ path }) })); return obj(data.meta); },
    async saveMeta(path, patch) { const data = obj(await send.request<unknown>('POST', '/api/v1/photos/meta', { body: { path, ...patch } })); return obj(data.meta); },
  };
}
