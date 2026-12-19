import { formatBytes } from './human';

/**
 * 照片页的派生视图：相册、日期分组、预览翻页窗口。
 *
 * 为什么全在这里、而不是写在页面里：这三个视图都是**纯函数**，
 * 相册按「目录 + 拍摄时间」聚合（design-system §5.2：不新增服务端接口），
 * 日期分组与翻页窗口只是对同一份 media 数组的重新切片。
 * 放进 `shared/` 才能被 node:test 直接覆盖 —— 页面里再算一遍，
 * 就等于把「跨年相册的日期区间」这种早晚出错的逻辑埋在测试摸不到的地方。
 */

export interface PhotoLike {
  name: string;
  /**
   * 绝对虚拟路径（如 `/chunchu/照片/日常照/2026/10/a.jpg`）。
   *
   * 相册用 `deep=1` 递归取图后，**同一个相册里的图可能落在不同子目录**，
   * 于是「相册目录 + 文件名」不再等于真实路径 —— 拼出来就是 404 缩略图。
   * 有 `path` 就一律用它，没有才回退到拼接（老数据/测试夹具没有这个字段）。
   */
  path?: string;
  type?: string;
  size?: number | null;
  takenAt?: number | null;
  width?: number | null;
  height?: number | null;
}

export interface AlbumSummary {
  name: string;
  path: string;
  /** 只数照片：视频由「视频」分段单独承接，混进来会让张数对不上 */
  count: number;
  from: number | null;
  to: number | null;
  /** 封面用的那张（最早或最晚都行，这里取最新一张，与列表首张一致）。优先给**绝对路径** */
  cover: string;
}

export interface DateGroup<T> {
  key: string;
  title: string;
  count: number;
  items: T[];
}

export interface WindowCell<T> {
  item: T;
  /** 在**整份列表**里的绝对下标 —— 胶片条与计数器都按它算 */
  index: number;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const pad = (n: number): string => String(n).padStart(2, '0');

/** 照片与视频分开数：相册的「张」只指照片 */
export function photoOnly<T extends { type?: string }>(list: readonly T[]): T[] {
  return list.filter((m) => m.type !== 'video' && m.type !== 'audio');
}

export function albumSummary(name: string, path: string, media: readonly PhotoLike[]): AlbumSummary {
  let count = 0;
  let newest: PhotoLike | undefined;
  let from: number | null = null;
  let to: number | null = null;
  for (const item of media) {
    if (item.type === 'video' || item.type === 'audio') continue;
    count++;
    newest ??= item;
    const t = item.takenAt ?? null;
    if (!t) continue;
    if (from === null || t < from) from = t;
    if (to === null || t > to) {
      to = t;
      newest = item;
    }
  }
  // 封面取最新一张：与「照片」网格首张一致，避免卡片封面和点进去的第一屏不是同一张。
  // 递归取图后 `name` 不足以定位（多个子目录里可能同名），所以有绝对路径就给绝对路径
  return {
    name,
    path,
    count,
    from,
    to,
    cover: newest?.path ?? newest?.name ?? '',
  };
}

/** 卡片副标题：`2026 年 · 6 月 12–20 日`。区间跨年时写两个年份 */
export function rangeLabel(from: number | null, to: number | null): string {
  if (!from && !to) return '日期未知';
  const a = new Date(from ?? (to as number));
  const b = new Date(to ?? (from as number));
  const sameDay = a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay) return `${a.getMonth() + 1} 月 ${a.getDate()} 日`;
  if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()) {
    return `${a.getMonth() + 1} 月 ${a.getDate()}–${b.getDate()} 日`;
  }
  if (a.getFullYear() === b.getFullYear()) {
    return `${a.getMonth() + 1} 月 ${a.getDate()} 日–${b.getMonth() + 1} 月 ${b.getDate()} 日`;
  }
  return `${a.getFullYear()} 年 ${a.getMonth() + 1} 月–${b.getFullYear()} 年 ${b.getMonth() + 1} 月`;
}

/** 相册集卡片要的最小信息：`count` 空着表示还没读到（或者读失败） */
export interface AlbumCardLike {
  name: string;
  path: string;
  count: number | null;
}

export interface AlbumBuckets<C extends AlbumCardLike> {
  /** 有照片：按张数从多到少，同数按名字 */
  withPhotos: C[];
  /** 读到了但是 0 张：默认收起，免得一串 git/objects 把相册挤下去 */
  empty: C[];
  /** 还没读到或读失败：留在原位，用户能看见进度与重试 */
  pending: C[];
}

/**
 * 相册集分桶。
 *
 * NAS 的根目录常常是「照片 + 代码仓库 + 下载目录」混在一起，`deep=0` 的目录全都会
 * 变成 0 张的卡片。实测那台 NAS 的 /chunchu 下有 21 个目录，其中 15 个里连一张照片
 * 都没有——按张数排序并把 0 张的折起来，第一屏才是真的有内容的那几个。
 *
 * 不修改入参，也不吞掉 pending：`null` 表示「还不知道」，和「确实 0 张」是两件事。
 */
export function bucketAlbums<C extends AlbumCardLike>(cards: readonly C[]): AlbumBuckets<C> {
  const withPhotos: C[] = [];
  const empty: C[] = [];
  const pending: C[] = [];
  for (const card of cards) {
    if (card.count === null || !Number.isFinite(card.count)) pending.push(card);
    else if (card.count > 0) withPhotos.push(card);
    else empty.push(card);
  }
  withPhotos.sort((a, b) => (b.count as number) - (a.count as number)
    || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return { withPhotos, empty, pending };
}

/** 相册内页副标题：`2026 年 · 128 张 · 6 月 12–20 日` */
export function albumSubtitle(summary: Pick<AlbumSummary, 'count' | 'from' | 'to'>): string {
  const head: string[] = [];
  const from = summary.from;
  const to = summary.to;
  if (from || to) {
    const a = new Date(from ?? (to as number));
    const b = new Date(to ?? (from as number));
    head.push(a.getFullYear() === b.getFullYear()
      ? `${a.getFullYear()} 年`
      : `${a.getFullYear()}–${b.getFullYear()} 年`);
  }
  head.push(`${summary.count} 张`);
  head.push(rangeLabel(from, to));
  return head.join(' · ');
}

/** 拍摄时间格式化：`6 月 16 日 06:12`。没有拍摄时间就如实说不知道 */
export function shotLabel(ts: number | null | undefined): string {
  if (!ts) return '日期未知';
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 相册内页的日期分组，新的在前。
 *
 * 没有拍摄时间的单独成一组放最后 —— 排序时拿 0 当「很旧」会把这些照片
 * 混进最早的一天里，看起来像引擎读错了日期。
 */
export function dateGroups<T extends { takenAt?: number | null }>(list: readonly T[]): Array<DateGroup<T>> {
  const groups = new Map<string, { sort: number; title: string; items: T[] }>();
  const unknown: T[] = [];
  for (const item of list) {
    const ts = item.takenAt ?? null;
    if (!ts) {
      unknown.push(item);
      continue;
    }
    const d = new Date(ts);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        sort: ts,
        title: `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${WEEKDAYS[d.getDay()]}`,
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  const out: Array<DateGroup<T>> = [...groups.entries()]
    .sort((a, b) => b[1].sort - a[1].sort)
    .map(([key, group]) => ({ key, title: group.title, count: group.items.length, items: group.items }));
  if (unknown.length) out.push({ key: 'unknown', title: '日期未标注', count: unknown.length, items: unknown });
  return out;
}

/** 先确定整册预览顺序。换页只切当前窗口，不对全册重复分组。 */
export function albumOrder<T extends PhotoLike>(items: readonly T[]): T[] {
  return dateGroups(items).flatMap(group => group.items);
}

export function albumWindow<T extends PhotoLike>(items: readonly T[], offset: number, size: number) {
  let start = offset;
  return dateGroups(items.slice(offset, offset + size)).map(group => {
    const result = { ...group, start };
    start += group.items.length;
    return result;
  });
}

/** 底部信息行：`6 月 15 日 18:47 · 4.2 MB · 4032 × 3024` */
export function viewerMeta(item: PhotoLike | undefined): string {
  if (!item) return '';
  const parts: string[] = [];
  const ts = item.takenAt ?? null;
  if (ts) {
    const d = new Date(ts);
    parts.push(`${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`);
  } else {
    parts.push('日期未知');
  }
  if (item.size) parts.push(formatBytes(item.size));
  if (item.width && item.height) parts.push(`${item.width} × ${item.height}`);
  return parts.join(' · ');
}

/**
 * 胶片条窗口：只渲染当前项附近的 `size` 项。
 *
 * 为什么不是整条：一页 60 张照片就是 60 个 40×40，若把整份相册（可能上千张）
 * 都铺进 DOM，预览一打开就要为看不见的缩略图排一次版。窗口滑动、绝对下标不变，
 * 计数器与翻页仍按整份列表算。
 */
export function windowAround<T>(list: readonly T[], index: number, size = 60): { cells: Array<WindowCell<T>>; start: number } {
  if (!list.length) return { cells: [], start: 0 };
  const width = Math.max(1, Math.min(size, list.length));
  const target = Math.min(Math.max(index, 0), list.length - 1);
  const start = Math.min(Math.max(target - Math.floor(width / 2), 0), list.length - width);
  const cells: Array<WindowCell<T>> = [];
  for (let i = start; i < start + width; i += 1) cells.push({ item: list[i], index: i });
  return { cells, start };
}

/** 首尾循环：从最后一张按「下一张」回到第一张（§5.2 明确要循环，不是停在尽头） */
export function stepIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return ((index + delta) % length + length) % length;
}
