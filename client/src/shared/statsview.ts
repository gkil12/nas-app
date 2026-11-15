/**
 * 统计数据的展示层聚合 —— 纯函数，零平台依赖。
 *
 * 服务端已经把「类型分布 / 设备排行 / 趋势」算好了（见 server/src/routes/system.js），
 * 这里只做服务端不该管的事：**怎么把它画出来**。
 * 分开的好处是这部分能被 Node 直接单测 —— 而它恰恰是最容易算出
 * 「百分比加起来 99.9%」或「空数据时除以零」的地方。
 */

export interface TypeBucket {
  type: string;
  count: number;
  bytes: number;
}

export interface TypeSlice extends TypeBucket {
  /** 0~100，四舍五入到一位小数。全为 0 时给 0 而不是 NaN */
  percent: number;
  /** 占比小到画不出可见扇区（< 0.5%）。UI 上合并成「其它」用 */
  negligible: boolean;
}

export interface TrendPoint {
  date: string;
  count: number;
  bytes: number;
}

export interface DeviceBucket {
  deviceId: string | null;
  name: string;
  platform: string | null;
  count: number;
  bytes: number;
}

/**
 * 按字节数算占比。
 *
 * 分母用**字节**而不是条数：一个 4 GB 的视频和一张 3 MB 的照片在「条数」上等价，
 * 但那显然不是用户想知道的「我的 NAS 都被什么占满了」。
 */
export function typeSlices(byType: readonly TypeBucket[]): TypeSlice[] {
  const total = byType.reduce((a, t) => a + (t.bytes || 0), 0);
  return byType.map((t) => {
    const bytes = t.bytes || 0;
    const percent = total > 0 ? Math.round((bytes / total) * 1000) / 10 : 0;
    return {
      type: t.type,
      count: t.count || 0,
      bytes,
      percent,
      // 「有内容但占比不到 0.5%」才算可忽略；真的 0 字节要单独区分开
      negligible: bytes > 0 && percent < 0.5,
    };
  });
}

/** 有内容的类型（count 或 bytes 大于 0）。空类型不必占一行 */
export function nonEmptySlices(slices: readonly TypeSlice[]): TypeSlice[] {
  return slices.filter((s) => s.count > 0 || s.bytes > 0);
}

export interface TrendSummary {
  totalCount: number;
  totalBytes: number;
  /** 后半段相对于前半段的变化。前半段为 0 时返回 null，而不是伪造 +100% */
  deltaPercent: number | null;
  /** 有上传的天数 */
  activeDays: number;
  peak: TrendPoint | null;
}

export function summarizeTrend(points: readonly TrendPoint[]): TrendSummary {
  const totalCount = points.reduce((a, p) => a + p.count, 0);
  const totalBytes = points.reduce((a, p) => a + p.bytes, 0);

  const half = Math.floor(points.length / 2);
  const first = points.slice(0, half).reduce((a, p) => a + p.count, 0);
  const second = points.slice(half).reduce((a, p) => a + p.count, 0);

  let peak: TrendPoint | null = null;
  for (const p of points) if (!peak || p.count > peak.count) peak = p;

  return {
    totalCount,
    totalBytes,
    // 前期为 0 时不报「+100%」——那是「从无到有」，和「翻了一倍」不是一回事，
    // 混在一起的百分比会让用户对趋势产生错误判断
    deltaPercent: first > 0 ? Math.round(((second - first) / first) * 1000) / 10 : null,
    activeDays: points.filter((p) => p.count > 0).length,
    peak: peak && peak.count > 0 ? peak : null,
  };
}

/**
 * 趋势归一化到 0~1，供画折线用。
 *
 * 全 0 时返回全 0 而不是 NaN —— 新装的应用会经历这一段，
 * 而 `Math.max(...[])` 返回 `-Infinity`，除下去整条线会变成 NaN 而画不出来。
 */
export function normalizeTrend(points: readonly TrendPoint[]): number[] {
  const max = points.reduce((a, p) => Math.max(a, p.count), 0);
  if (max <= 0) return points.map(() => 0);
  return points.map((p) => p.count / max);
}

/**
 * 把归一化后的序列转成 SVG 折线的 points 属性。
 * 放在这里而不是组件里，是因为「点怎么落」很值得单测：
 * 单点、全 0、宽度极小时都很容易产生 NaN 或越界坐标。
 */
export function sparklinePoints(values: readonly number[], width: number, height: number): string {
  if (!values.length || width <= 0 || height <= 0) return '';
  if (values.length === 1) {
    const y = height - values[0] * height;
    return `0,${round(y)} ${round(width)},${round(y)}`;
  }
  const step = width / (values.length - 1);
  return values
    .map((v, i) => `${round(i * step)},${round(height - v * height)}`)
    .join(' ');
}

const round = (n: number): number => Math.round(n * 100) / 100;

/** 环形图/条形图用的「剩余」段。空数据时不画一个 100% 的灰色圈 */
export function remainderOf(slices: readonly TypeSlice[]): number {
  const used = slices.reduce((a, s) => a + s.percent, 0);
  return Math.max(0, Math.round((100 - used) * 10) / 10);
}

/**
 * 相对上次的变化文案。
 * 单位用「翻了几倍 / 降了几成」这类人话，而不是一律 +1234%——
 * 后者在「从 1 个变成 13 个文件」时毫无信息量，还会误导。
 */
export function describeDelta(percent: number | null): string {
  if (percent === null) return '暂无对比';
  if (percent === 0) return '与上期持平';
  const abs = Math.abs(percent);
  const up = percent > 0;
  if (abs < 10) return up ? '略多于上期' : '略少于上期';
  if (abs < 100) return `${up ? '增加' : '减少'} ${Math.round(abs)}%`;
  if (abs < 300) return up ? '约为上期的两倍以上' : '不足上期的一半';
  return up ? '远多于上期' : '远少于上期';
}
