import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { ThumbCache, thumbDataUrl } from '../shared/thumbcache';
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
  const entries = ref<MediaEntry[]>([]);

  // LRU 缓存只存「字节」；data URL 单独放一份响应式表，供模板直接绑定
  const cache = new ThumbCache(50 * 1024 * 1024);
  const urls = ref<Record<string, string>>({});
  const inflight = new Set<string>();

  let bridge: NativeMediaBridge | null = null;
  const bridgeOf = (): NativeMediaBridge => (bridge = bridge ?? selectMediaBridge());

  const canThumb = computed(() => bridgeOf().capabilities().assets === true);

  function setEntries(list: MediaEntry[]): void {
    entries.value = list;
    urls.value = {};
    inflight.clear();
    cache.clear();
  }

  const keyOf = (e: MediaEntry): string => `${e.isVideo ? 'v' : 'i'}:${e.id}`;

  /**
   * 取一张缩略图的 data URL。命中的返回字符串，没命中触发后台加载并返回空串
   * （模板显示占位，加载完成后由响应式表刷新）。
   */
  function thumbUrl(e: MediaEntry): string {
    return urls.value[keyOf(e)] ?? '';
  }

  /** 后台加载缩略图。返回 data URL，失败/拿不到返回空串 */
  async function loadThumb(e: MediaEntry, maxPx = 512): Promise<string> {
    const key = keyOf(e);
    const hit = urls.value[key];
    if (hit) return hit;

    const cached = cache.get(key);
    if (cached) {
      const url = thumbDataUrl(cached);
      urls.value[key] = url;
      return url;
    }
    if (inflight.has(key)) return '';
    inflight.add(key);
    try {
      const got = await bridgeOf().getThumbnail(e.id, maxPx, e.isVideo);
      if (!got || !got.bytes.length) return '';
      cache.set(key, got);
      const url = thumbDataUrl(got);
      urls.value[key] = url;
      return url;
    } catch {
      return '';
    } finally {
      inflight.delete(key);
    }
  }

  /** 按「月」分组的扁平段，网格页吸顶标题用 */
  const sections = computed(() => monthSections(entries.value));

  const totalCount = computed(() => entries.value.length);

  return { entries, setEntries, thumbUrl, loadThumb, sections, totalCount, canThumb };
});
