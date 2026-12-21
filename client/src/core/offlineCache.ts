/**
 * 离线缓存索引（纯逻辑，不依赖 uni）。
 *
 * 这里只记录「哪些照片 / 视频已经存在本机」以及最近使用时间，不负责真正的
 * 文件下载与落盘 —— 调用方把 storage 注入进来，模块自己只读写一份 JSON 索引。
 *
 * LRU：超过 maxBytes 或 maxEntries 时，淘汰 lastAccess 最旧的条目
 * （lastAccess 相同时先淘汰 savedAt 更早的）。单条 size 超过 maxBytes 的不收：
 * 放进去也会立刻被自己挤掉。
 */

export const OFFLINE_CACHE_KEY = 'nas-offline-cache-v1';
export const OFFLINE_CACHE_LIMIT_KEY = 'nas-offline-cache-limit-mb';
export const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_ENTRIES = 200;

export interface OfflineCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OfflineCacheEntry {
  path: string;
  name?: string;
  size: number;
  savedAt: number;
  lastAccess: number;
  url?: string;
}

/** add() 的入参：size 也可以作为第二个参数传（bytes 优先于这里）。 */
export interface OfflineCacheInput {
  path: string;
  name?: string;
  size?: number;
  savedAt?: number;
  lastAccess?: number;
  url?: string;
}

export interface OfflineCacheLimits {
  maxBytes?: number;
  maxEntries?: number;
}

export interface OfflineCacheOptions extends OfflineCacheLimits {
  /** 注入时钟，测试里固定 lastAccess 用；缺省 Date.now。 */
  now?: () => number;
}

export interface OfflineCache {
  readonly maxBytes: number;
  readonly maxEntries: number;
  add(entry: OfflineCacheInput, bytes?: number): OfflineCacheEntry | null;
  get(path: string): OfflineCacheEntry | undefined;
  touch(path: string): boolean;
  remove(path: string): boolean;
  list(): OfflineCacheEntry[];
  totalBytes(): number;
  prune(): number;
  clear(): void;
  keys(): string[];
  /** 改容量上限（页面「最大 MB」输入框用），立即按新上限裁剪；返回裁掉的条数。 */
  setLimits(options: OfflineCacheLimits): number;
}

function numberOf(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function cleanEntry(raw: unknown): OfflineCacheEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !r.path) return null;
  if (typeof r.size !== 'number' || !Number.isFinite(r.size) || r.size < 0) return null;
  const savedAt = numberOf(r.savedAt, 0);
  const lastAccess = numberOf(r.lastAccess, savedAt);
  const entry: OfflineCacheEntry = { path: r.path, size: r.size, savedAt, lastAccess };
  if (typeof r.name === 'string' && r.name) entry.name = r.name;
  if (typeof r.url === 'string' && r.url) entry.url = r.url;
  return entry;
}

function readEntries(storage: OfflineCacheStorage): OfflineCacheEntry[] {
  let raw: string | null = null;
  try {
    raw = storage.getItem(OFFLINE_CACHE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 索引损坏不能拖垮页面：当作空缓存，重新缓存即可。
    return [];
  }
  let rows: unknown[] = [];
  if (Array.isArray(parsed)) rows = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries)) {
    rows = (parsed as { entries: unknown[] }).entries;
  }
  const out: OfflineCacheEntry[] = [];
  for (const row of rows) {
    const entry = cleanEntry(row);
    if (entry) out.push(entry);
  }
  return out;
}

function validMaxBytes(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

function validMaxEntries(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;
}

/** 先按 lastAccess 从旧到新排；lastAccess 相同再按 savedAt，最后按路径保证稳定。 */
function byOldest(a: OfflineCacheEntry, b: OfflineCacheEntry): number {
  return a.lastAccess - b.lastAccess || a.savedAt - b.savedAt || a.path.localeCompare(b.path);
}

export function createOfflineCache(
  storage: OfflineCacheStorage,
  options: OfflineCacheOptions = {},
): OfflineCache {
  let maxBytes = validMaxBytes(options.maxBytes, DEFAULT_MAX_BYTES);
  let maxEntries = validMaxEntries(options.maxEntries, DEFAULT_MAX_ENTRIES);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const map = new Map<string, OfflineCacheEntry>();

  for (const entry of readEntries(storage)) map.set(entry.path, entry);

  function totalBytes(): number {
    let total = 0;
    for (const entry of map.values()) total += entry.size;
    return total;
  }

  function persist(): void {
    try {
      storage.setItem(OFFLINE_CACHE_KEY, JSON.stringify(list()));
    } catch {
      // 存储满或不可用时索引仍留在内存里，不让页面直接崩掉。
    }
  }

  function list(): OfflineCacheEntry[] {
    return [...map.values()].sort((a, b) => b.lastAccess - a.lastAccess || b.savedAt - a.savedAt).map((e) => ({ ...e }));
  }

  function prune(): number {
    let removed = 0;
    while (map.size > maxEntries || totalBytes() > maxBytes) {
      let victim: OfflineCacheEntry | undefined;
      for (const entry of map.values()) {
        if (!victim || byOldest(entry, victim) < 0) victim = entry;
      }
      if (!victim) break;
      map.delete(victim.path);
      removed += 1;
    }
    if (removed) persist();
    return removed;
  }

  function add(entry: OfflineCacheInput, bytes?: number): OfflineCacheEntry | null {
    if (!entry || typeof entry.path !== 'string' || !entry.path) return null;
    const rawSize = typeof bytes === 'number' ? bytes : entry.size;
    const size = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0;
    if (size > maxBytes) return null;
    if (maxEntries < 1) return null;

    const lastAccess = numberOf(entry.lastAccess, now());
    const savedAt = numberOf(entry.savedAt, lastAccess);
    const next: OfflineCacheEntry = { path: entry.path, size, savedAt, lastAccess };
    if (typeof entry.name === 'string' && entry.name) next.name = entry.name;
    if (typeof entry.url === 'string' && entry.url) next.url = entry.url;

    map.delete(entry.path);
    while (map.size >= maxEntries || totalBytes() + size > maxBytes) {
      let victim: OfflineCacheEntry | undefined;
      for (const item of map.values()) {
        if (!victim || byOldest(item, victim) < 0) victim = item;
      }
      if (!victim) break;
      map.delete(victim.path);
    }
    map.set(next.path, next);
    persist();
    return { ...next };
  }

  function touch(path: string): boolean {
    const hit = map.get(path);
    if (!hit) return false;
    hit.lastAccess = now();
    persist();
    return true;
  }

  function get(path: string): OfflineCacheEntry | undefined {
    const hit = map.get(path);
    if (!hit) return undefined;
    // 命中即「最近使用」，跟 ThumbCache 的 LRU 语义保持一致。
    hit.lastAccess = now();
    persist();
    return { ...hit };
  }

  function remove(path: string): boolean {
    if (!map.delete(path)) return false;
    persist();
    return true;
  }

  function clear(): void {
    map.clear();
    try {
      storage.removeItem(OFFLINE_CACHE_KEY);
    } catch {
      /* ignore */
    }
  }

  function keys(): string[] {
    return list().map((entry) => entry.path);
  }

  function setLimits(next: OfflineCacheLimits): number {
    if (next) {
      if (typeof next.maxBytes === 'number' && Number.isFinite(next.maxBytes) && next.maxBytes >= 0) {
        maxBytes = Math.floor(next.maxBytes);
      }
      if (typeof next.maxEntries === 'number' && Number.isFinite(next.maxEntries) && next.maxEntries >= 1) {
        maxEntries = Math.floor(next.maxEntries);
      }
    }
    return prune();
  }

  const cache: OfflineCache = {
    get maxBytes() {
      return maxBytes;
    },
    get maxEntries() {
      return maxEntries;
    },
    add,
    get,
    touch,
    remove,
    list,
    totalBytes,
    prune,
    clear,
    keys,
    setLimits,
  };

  // 载入的旧索引也要服从当前容量上限。
  prune();
  return cache;
}

/** 是否值得离线缓存：只收图片 / 视频，且单条不能超过容量上限。 */
export function isOfflineCacheable(
  item: { type?: string | null; size?: number | null },
  maxBytes: number,
): boolean {
  if (!item || (item.type !== 'image' && item.type !== 'video')) return false;
  const size = item.size;
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return false;
  return typeof maxBytes === 'number' && Number.isFinite(maxBytes) && size <= maxBytes;
}

export function createMemoryStorage(): OfflineCacheStorage {
  const map = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, String(value));
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

function browserStorage(): OfflineCacheStorage | null {
  try {
    const ls = (globalThis as { localStorage?: Partial<OfflineCacheStorage> }).localStorage;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function' && typeof ls.removeItem === 'function') {
      return ls as OfflineCacheStorage;
    }
  } catch {
    /* 某些 WebView 下访问 localStorage 本身就会抛错 */
  }
  return null;
}

let defaultCache: OfflineCache | null = null;
let defaultStorage: OfflineCacheStorage | null = null;

/** 全应用共用的那个实例：有 localStorage 就落 localStorage，没有就退回内存 Map。 */
export function defaultOfflineCache(): OfflineCache {
  const local = browserStorage();
  if (!defaultCache || (local && defaultStorage !== local)) {
    defaultStorage = local || createMemoryStorage();
    let maxBytes = DEFAULT_MAX_BYTES;
    try {
      const mb = Number(defaultStorage.getItem(OFFLINE_CACHE_LIMIT_KEY));
      if (Number.isFinite(mb) && mb >= 1) maxBytes = Math.floor(mb) * 1024 * 1024;
    } catch {
      /* 读不到就按默认上限 */
    }
    defaultCache = createOfflineCache(defaultStorage, { maxBytes });
  }
  return defaultCache;
}
