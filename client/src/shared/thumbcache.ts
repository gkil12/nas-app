import { bytesToDataUrl } from './base64';

export interface ThumbEntry {
  /** 已编码的缩略图字节（如 JPEG） */
  bytes: Uint8Array;
  /** 对应 MIME，拼 data URL 用 */
  mime: string;
}

/**
 * 缩略图 LRU 缓存。
 *
 * 上限按**字节**算（PRD 约定 50 MB），不是按条数 —— 一张 1080px 的缩略图
 * 和一张 96px 的占的不是一回事。按条数只会让「几张大图挤掉一堆小图」，
 * 滚动时反复重取，观感就是缩略图一直在闪。
 *
 * 纯逻辑、`now` 可注入，Node 里单测直接钉住淘汰顺序。
 */
export class ThumbCache {
  private readonly map = new Map<string, { entry: ThumbEntry; last: number }>();
  private readonly maxBytes: number;
  private total = 0;
  private readonly clock: () => number;

  constructor(maxBytes = 50 * 1024 * 1024, clock: () => number = () => Date.now()) {
    this.maxBytes = maxBytes;
    this.clock = clock;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): ThumbEntry | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    // 命中即「最近使用」，重插到末尾维持 LRU 顺序
    hit.last = this.clock();
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.entry;
  }

  set(key: string, entry: ThumbEntry): void {
    const size = entry.bytes.length;
    // 单张就超预算的不缓存：存进去立刻被自己挤出来，没有意义
    if (size > this.maxBytes) return;
    const prev = this.map.get(key);
    if (prev) {
      this.total -= prev.entry.bytes.length;
      this.map.delete(key);
    }
    this.map.set(key, { entry, last: this.clock() });
    this.total += size;
    this.evict();
  }

  delete(key: string): void {
    const hit = this.map.get(key);
    if (hit) {
      this.total -= hit.entry.bytes.length;
      this.map.delete(key);
    }
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }

  private evict(): void {
    while (this.total > this.maxBytes && this.map.size > 0) {
      // Map 的插入顺序即 LRU 顺序，最旧的在最前
      const oldestKey = this.map.keys().next().value as string;
      const oldest = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.total -= oldest.entry.bytes.length;
    }
  }

  /** 当前占用字节数 */
  get bytes(): number {
    return this.total;
  }

  /** 当前缓存条数 */
  get size(): number {
    return this.map.size;
  }
}

/** ThumbEntry → data URL，供 `<image src>` 直接使用 */
export function thumbDataUrl(entry: ThumbEntry): string {
  return bytesToDataUrl(entry.bytes, entry.mime);
}
