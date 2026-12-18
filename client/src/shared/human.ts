/**
 * 人类可读格式化 —— 全站统一口径。
 *
 * 单独成模块的原因：概览、队列、详情、设置四个页面都要显示体积和速率，
 * 各写一份必然出现「1.0 GB」和「1 GB」混排。这里定死，别处只调不抄。
 */

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** 字节 → 「12.4 MB」。小于 1 KB 时不带小数，避免出现「0.3 KB」这种噪声 */
export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // 两位数以上再带小数就是噪声了：12.4 MB 有用，「124.7 MB」不如「125 MB」
  const fixed = value >= 100 ? 0 : digits;
  return `${value.toFixed(fixed)} ${SIZE_UNITS[unit]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 秒 → 「3 分 20 秒」。ETA 和耗时共用 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 1) return '不到 1 秒';
  if (seconds < 60) return `${Math.round(seconds)} 秒`;

  const totalMinutes = Math.floor(seconds / 60);
  const sec = Math.round(seconds % 60);
  if (totalMinutes < 60) return sec ? `${totalMinutes} 分 ${sec} 秒` : `${totalMinutes} 分`;

  const hours = Math.floor(totalMinutes / 60);
  const min = totalMinutes % 60;
  if (hours < 24) return min ? `${hours} 小时 ${min} 分` : `${hours} 小时`;

  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} 天 ${restHours} 小时` : `${days} 天`;
}

/**
 * 播放器时间轴：`3:07` / `1:02:45`。
 *
 * 刻意与 `formatDuration` 分开：那个是「这段视频有多长」的自然语言
 * （「4 分 12 秒」），而进度条两端要的是**等宽数字**，否则从 0:59 跳到 1:00
 * 时整行会抖一下。
 */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/** 剩余字节 + 当前速率 → ETA。速率未知时返回「—」而不是瞎猜 */
export function formatEta(remainingBytes: number, bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  if (remainingBytes <= 0) return '即将完成';
  return formatDuration(remainingBytes / bytesPerSecond);
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

export function formatDateTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 「刚刚 / 12 分钟前 / 昨天 14:30 / 2026-09-02」—— 最近同步列表用 */
export function formatRelative(ts: number, now: number = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '从未';
  const diff = now - ts;
  if (diff < 0) return formatDateTime(ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;

  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ts >= startOfToday) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (ts >= startOfToday - 86_400_000) {
    const d = new Date(ts);
    return `昨天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return formatDateTime(ts);
}

/** 百分比 → 整数，并夹在 0–100 之间。UI 里出现 103% 是硬伤 */
export function percent(done: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

/** 千分位：12,480 */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 上传阶段 → 用户能看懂的一句话。
 *
 * 集中在这里而不是两个页面各写一份：队列页与详情页都要显示阶段，
 * 文案一旦漂移，同一个内部状态在两个页面会有两种说法。
 * 键是 core/uploader 的 UploadPhase，这里刻意用 string 而不是 import
 * 那个联合类型 —— 展示层没必要为几个字去依赖传输内核。
 */
export const PHASE_LABEL: Record<string, string> = {
  checking: '核对本地记录',
  hashing: '计算内容指纹',
  uploading: '上传分片',
  verifying: '服务端合并并校验',
  done: '已完成',
};

/** 没登记的新阶段原样显示，总好过界面上出现空白 */
export function phaseLabel(phase: string): string {
  return PHASE_LABEL[phase] ?? phase;
}

/**
 * 一条任务现在的状态说明——比 formatBytes 拼出来的那串数字多告诉用户一件事：
 * **它到底在干什么**。
 *
 * 上传阶段要单独处理：`done / total` 在算指纹阶段恒为 0（读取字节不等于传完），
 * 只显示它的话，用户看到的是「0 B / 127 KB · —」一直不动 —— 明明在干活，
 * 看起来却像卡死了。
 */
export function describeRunning(input: {
  phase: string;
  /** 此刻正在做的具体一步。比 phase 细，能区分钟「卡在读指纹」还是「卡在登记任务」 */
  step?: string;
  done: number;
  total: number;
  phaseDone: number;
  phaseTotal: number;
  speedText: string;
  attempts: number;
}): string {
  const head = `${formatBytes(input.done)} / ${formatBytes(input.total)}`;
  const retry = input.attempts > 1 ? ` · 第 ${input.attempts} 次尝试` : '';
  if (input.phase === 'hashing') {
    const pct = percent(input.phaseDone, input.phaseTotal);
    return `${phaseLabel('hashing')} ${pct}%${retry}${input.speedText ? ` · ${input.speedText}` : ''}`;
  }
  if (input.phase === 'checking' || input.phase === 'verifying') {
    // 这两个阶段各自盖着好几件事（确认源 / 读首尾 64 KB / 等合并），
    // 只报阶段名的话，「核对本地记录」可以指代任何一步，等于没说。
    // 有具体步骤就报具体步骤。
    return `${input.step || phaseLabel(input.phase)}…${retry}`;
  }
  return `${head} · ${input.speedText}${retry}`;
}
