import type { MediaEntry } from './mediascan';

/**
 * 本机照片的搜索、分类与排序（纯函数，可在 Node 里直接测）。
 *
 * 拍照手机一次可能给到几万条 MediaEntry。筛选全部走这里算好的结果：
 * 页面只拿 `visiblePhotos` 去铺网格，别在模板里反复 filter/sort。
 */
export type PhotoKindFilter = 'all' | 'photo' | 'video';
export type PhotoSort = 'newest' | 'oldest' | 'name';

export interface PhotoFilterState {
  query: string;
  kind: PhotoKindFilter;
  /** YYYY-MM，空串 = 全部月份 */
  month: string;
  /** 相册名，空串 = 全部相册 */
  album: string;
  sort: PhotoSort;
}

export const EMPTY_PHOTO_FILTER: PhotoFilterState = {
  query: '',
  kind: 'all',
  month: '',
  album: '',
  sort: 'newest',
};

export interface PhotoFacet {
  value: string;
  label: string;
  count: number;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地时区的月份键。不用 toISOString（那是 UTC，月初月末会跑偏）。 */
export function monthKeyOf(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function monthLabelOf(key: string): string {
  if (!key) return '全部月份';
  const [y, m] = key.split('-');
  return `${y}年${Number(m)}月`;
}

export function facetMonths(entries: readonly MediaEntry[]): PhotoFacet[] {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const k = monthKeyOf(e.takenAt || e.mtime || 0);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([value, count]) => ({ value, label: monthLabelOf(value), count }));
}

export function facetAlbums(entries: readonly MediaEntry[]): PhotoFacet[] {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const k = e.album || '未分类';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([value, count]) => ({ value, label: value, count }));
}

export interface PhotoKindCounts {
  all: number;
  photo: number;
  video: number;
}

export function kindCountsOf(entries: readonly MediaEntry[]): PhotoKindCounts {
  let video = 0;
  for (const e of entries) if (e.isVideo) video++;
  return { all: entries.length, photo: entries.length - video, video };
}

function timeOf(e: MediaEntry): number {
  return e.takenAt || e.mtime || 0;
}

/** 先过滤再排序；不修改传入的数组。 */
export function filterPhotos(entries: readonly MediaEntry[], state: PhotoFilterState): MediaEntry[] {
  const q = state.query.trim().toLowerCase();
  const out: MediaEntry[] = [];
  for (const e of entries) {
    if (state.kind === 'photo' && e.isVideo) continue;
    if (state.kind === 'video' && !e.isVideo) continue;
    if (state.month && monthKeyOf(timeOf(e)) !== state.month) continue;
    if (state.album && (e.album || '未分类') !== state.album) continue;
    if (q && !e.name.toLowerCase().includes(q)) continue;
    out.push(e);
  }
  if (state.sort === 'newest') out.sort((a, b) => timeOf(b) - timeOf(a));
  else if (state.sort === 'oldest') out.sort((a, b) => timeOf(a) - timeOf(b));
  else out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return out;
}

/** 生效的筛选条件条数（不是选中的条数），给筛选入口上的小圆点用。 */
export function activeFilterCount(state: PhotoFilterState): number {
  let n = 0;
  if (state.query.trim()) n++;
  if (state.kind !== 'all') n++;
  if (state.month) n++;
  if (state.album) n++;
  if (state.sort !== 'newest') n++;
  return n;
}

export function isFiltered(state: PhotoFilterState): boolean {
  return activeFilterCount(state) > 0;
}
