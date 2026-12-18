import type { MediaEntry } from './mediascan';

/**
 * 时间轴分组（纯逻辑）。
 *
 * 把扫描到的媒体列表折叠成「年 → 月 → 日」三层。为什么单抽这一层：
 *   · 排序键是 `takenAt`（拍摄时间）而不是 `mtime`——从别处拷来的照片 mtime
 *     是拷贝时刻，一堆照片会挤在同一天，按 mtime 分层用户会觉得"全乱了"；
 *   · 用本地时区切年月日：照片的「哪天拍的」按用户本地算，不按 UTC；
 *   · 分组结果要能被单测钉死（跨年、跨月、同一时刻、0 时间戳这些边界）。
 */

export interface TimelineDay {
  /** '2026-10-12'，稳定排序键 */
  key: string;
  /** '10月12日' */
  label: string;
  /** 该组里最新一条的拍摄时间（毫秒），用于整组排序 */
  takenAt: number;
  entries: MediaEntry[];
}

export interface TimelineMonth {
  /** '2026-10' */
  key: string;
  /** '10月' */
  label: string;
  days: TimelineDay[];
}

export interface TimelineYear {
  /** '2026' */
  key: string;
  /** '2026年' */
  label: string;
  months: TimelineMonth[];
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** 毫秒 → 本地日期字段。NaN/0 一律归到 1970-01-01，绝不 throw */
function ymd(ms: number): { y: number; m: number; d: number } {
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return { y: 1970, m: 1, d: 1 };
  return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() };
}

/**
 * 年 → 月 → 日 三层时间轴。输入假定已按时间倒序（normalizeMedia 的产物），
 * 但这里仍会重排一遍，不依赖调用方的排序保证。
 */
export function buildTimeline(entries: readonly MediaEntry[]): TimelineYear[] {
  const sorted = [...entries].sort((a, b) => (b.takenAt || 0) - (a.takenAt || 0));

  const years = new Map<string, TimelineYear>();
  const months = new Map<string, TimelineMonth>();
  const days = new Map<string, TimelineDay>();

  for (const e of sorted) {
    const t = e.takenAt || e.mtime || 0;
    const { y, m, d } = ymd(t);
    const yk = String(y);
    const mk = `${y}-${pad(m)}`;
    const dk = `${y}-${pad(m)}-${pad(d)}`;

    let year = years.get(yk);
    if (!year) {
      year = { key: yk, label: `${y}年`, months: [] };
      years.set(yk, year);
    }
    let month = months.get(mk);
    if (!month) {
      month = { key: mk, label: `${m}月`, days: [] };
      months.set(mk, month);
      year.months.push(month);
    }
    let day = days.get(dk);
    if (!day) {
      day = { key: dk, label: `${m}月${d}日`, takenAt: t, entries: [] };
      days.set(dk, day);
      month.days.push(day);
    }
    day.entries.push(e);
  }

  return [...years.values()];
}

/** 渲染用的扁平「日」段。标题带上年份，跨年也不会分不清 */
export interface TimelineSection {
  key: string;
  /** '2026年10月12日' */
  title: string;
  takenAt: number;
  entries: MediaEntry[];
}

/** 三层结构压平成日级段落（每个段落 = 一天，网格按天排列） */
export function flattenTimeline(years: TimelineYear[]): TimelineSection[] {
  const out: TimelineSection[] = [];
  for (const y of years) {
    for (const m of y.months) {
      for (const d of m.days) {
        out.push({ key: d.key, title: `${y.key}年${d.label}`, takenAt: d.takenAt, entries: d.entries });
      }
    }
  }
  return out;
}

/** 渲染用的「月」段 —— 相册网格最常用的粒度（吸顶「2026年10月」，下面一张张铺开） */
export interface TimelineMonthSection {
  key: string;
  /** '2026年10月' */
  title: string;
  takenAt: number;
  entries: MediaEntry[];
}

/** 直接按「月」分组（跳过日），供网格页吸顶标题用 */
export function monthSections(entries: readonly MediaEntry[]): TimelineMonthSection[] {
  const years = buildTimeline(entries);
  const out: TimelineMonthSection[] = [];
  for (const y of years) {
    for (const m of y.months) {
      const all = m.days.flatMap((d) => d.entries);
      out.push({
        key: m.key,
        title: `${y.key}年${m.label}`,
        takenAt: m.days[0]?.takenAt ?? 0,
        entries: all,
      });
    }
  }
  return out;
}
