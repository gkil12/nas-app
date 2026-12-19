import { defineStore } from 'pinia';
import { computed, shallowReactive, shallowRef } from 'vue';
import { thumbDataUrl } from '../shared/thumbcache';
import type { MediaEntry } from '../shared/mediascan';
import { monthSections } from '../shared/timeline';
import { selectMediaBridge, type NativeMediaBridge } from '../platform/native-media';

/**
 * 相册可视化（时间轴 + 缩略图）的跨页状态。
 *
 * 缩略图缓存是 LRU（按字节 50 MB 上限），放这里而不是放页面里，
 * 是为了「从相册页扫完 → 进照片页看完 → 返回再进来」不重新取一遍缩略图。
 * 页面被系统回收后 store 还在，缓存就还在。
 */

export const useGalleryStore = defineStore('gallery', () => {
  const entries = shallowRef<MediaEntry[]>([]);

  // 只保存实际用于显示的 URL，不同时持有 JPEG 字节。只让对应格子订阅更新。
  const urls = shallowReactive(new Map<string, { url: string; revision: string }>());
  const order = new Map<string, number>();
  const inflight = new Map<string, { revision: string; result: Promise<string> }>();
  const maxBytes = 50 * 1024 * 1024;
  const maxCount = 2048;
  let bytes = 0;
  // 多个月份、快速滚动或观察器不可用时也不能同时发起大量原生解码。
  const waiting: Array<() => void> = [];
  let available = 3;
  let generation = 0;
  async function withDecoder(read: () => Promise<string>): Promise<string> {
    const started = generation;
    if (available) available--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return started === generation ? await read() : '';
    } finally {
      const next = waiting.shift();
      if (next) next();
      else available++;
    }
  }

  function remember(key: string, revision: string, url: string): void {
    const size = 2 * (key.length + revision.length + url.length);
    if (size > maxBytes) return;
    bytes += size - (order.get(key) ?? 0);
    order.delete(key);
    order.set(key, size);
    while (bytes > maxBytes || order.size > maxCount) {
      const oldest = order.keys().next().value!;
      bytes -= order.get(oldest)!;
      order.delete(oldest);
      urls.delete(oldest);
    }
    urls.set(key, { url, revision });
  }

  let bridge: NativeMediaBridge | null = null;
  const bridgeOf = (): NativeMediaBridge => (bridge = bridge ?? selectMediaBridge());

  const canThumb = computed(() => bridgeOf().capabilities().assets === true);

  function setEntries(list: MediaEntry[]): void {
    generation++;
    entries.value = list;
    urls.clear();
    inflight.clear();
    order.clear();
    bytes = 0;
  }

  type ThumbKey = Pick<MediaEntry, 'id' | 'isVideo'> & Partial<Pick<MediaEntry, 'mtime' | 'size'>>;
  const keyOf = (e: ThumbKey): string => `${e.isVideo ? 'v' : 'i'}:${e.id}`;
  const versionOf = (e: ThumbKey) => `${e.mtime}-${e.size}`;

  /**
   * 仅读缓存，不触发系统相册访问。传输记录和选片页共用已加载的图片。
   */
  function thumbUrl(e: ThumbKey): string {
    const key = keyOf(e);
    const hit = urls.get(key);
    if (!hit || (e.mtime !== undefined && hit.revision !== versionOf(e))) return '';
    const size = order.get(key)!;
    order.delete(key);
    order.set(key, size);
    return hit.url;
  }

  /** 后台加载缩略图。返回 data URL，失败/拿不到返回空串 */
  async function loadThumb(e: MediaEntry, maxPx = 512): Promise<string> {
    const key = keyOf(e);
    const hit = thumbUrl(e);
    if (hit) return hit;
    const revision = versionOf(e);
    const pending = inflight.get(key);
    if (pending?.revision === revision) return pending.result;
    const fetchUrl = async () => {
      const native = bridgeOf();
      // compressImage only accepts photos; video posters still use the native frame extractor.
      if (native.getThumbnailUrl && !e.isVideo) {
        return native.getThumbnailUrl(e.id, maxPx, revision);
      }
      const got = await native.getThumbnail(e.id, maxPx, e.isVideo);
      if (!got || !got.bytes.length) return '';
      return thumbDataUrl(got);
    };
    const result = withDecoder(fetchUrl).catch(() => '').then((url): string => {
      // 重新扫描或同一资源发生编辑后，旧结果不能写回或清掉新请求。
      if (inflight.get(key)?.result !== result) return '';
      inflight.delete(key);
      if (url) remember(key, revision, url);
      return url;
    });
    inflight.set(key, { revision, result });
    return result;
  }

  /** 按「月」分组的扁平段，网格页吸顶标题用 */
  const sections = computed(() => monthSections(entries.value));

  const totalCount = computed(() => entries.value.length);

  return { entries, setEntries, thumbUrl, loadThumb, sections, totalCount, canThumb };
});
