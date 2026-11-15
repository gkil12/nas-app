/**
 * 视觉降级的判据（PRD「视觉与渲染」一节要求的那四件事）。
 *
 * 磨玻璃（backdrop-filter）在 Android WebView 上是大面积、每帧的合成开销，
 * 中低端机滚起来就是实打实的掉帧。所以「什么时候关掉它」必须有个能说清楚的判据，
 * 而不是靠感觉 —— 放在 shared 里是为了能在 Node 里断言，不必上真机。
 *
 * 三档语义：
 *   auto        按设备自动判定（默认）
 *   full        强制完整效果（用户手选，优先级最高）
 *   simplified  强制简化（用户手选；也是「同屏玻璃元素太多」时的兜底）
 */

export type PerfMode = 'auto' | 'full' | 'simplified';

export interface DeviceSignals {
  /** uni.getSystemInfoSync().platform：'android' | 'ios' | 'devtools' | ... */
  platform: string;
  /** uni.getSystemInfoSync().deviceMemory，单位 GB。部分平台/机型拿不到 */
  ramGB?: number;
  /** uni.getSystemInfoSync().system，如 'Android 11' / 'iOS 16.4' */
  system?: string;
}

export interface PerfDecision {
  simplified: boolean;
  /**
   * 给用户看的理由。
   * 自动降级必须说得出为什么 —— 否则用户只会觉得「页面怎么突然变丑了」，
   * 而唯一的解法（在设置里手动开回完整效果）根本不会被发现。
   */
  reason: string;
}

/** Android 10 以下的 WebView 大面积模糊几乎必然掉帧（PRD 给的阈值） */
export const MIN_ANDROID_MAJOR = 10;
/** 小于 4 GB 内存的机器按低端处理（PRD 给的阈值） */
export const MIN_RAM_GB = 4;

/** 从 'Android 11' / '11' / '10.0' 里取主版本号；取不到返回 null */
export function androidMajor(system?: string): number | null {
  if (!system) return null;
  const m = /(\d+)/.exec(system.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function decideSimplified(mode: PerfMode, sig: DeviceSignals): PerfDecision {
  // 手选优先，压过一切自动判定
  if (mode === 'full') return { simplified: false, reason: '你手动选了完整效果' };
  if (mode === 'simplified') return { simplified: true, reason: '你手动选了简化效果' };

  if (sig.platform === 'android') {
    const major = androidMajor(sig.system);
    if (major !== null && major < MIN_ANDROID_MAJOR) {
      return { simplified: true, reason: `Android ${major} 的浏览器内核跑不动大面积模糊` };
    }
  }
  // ramGB 拿不到（H5、部分机型）时不猜：宁可不降级，也不要无缘无故把界面变丑
  if (typeof sig.ramGB === 'number' && sig.ramGB > 0 && sig.ramGB < MIN_RAM_GB) {
    return { simplified: true, reason: `内存只有 ${sig.ramGB} GB，先保住流畅` };
  }
  return { simplified: false, reason: '设备够用，保持完整效果' };
}

/**
 * 滚动降级的判据与状态机。
 *
 * 拆成一个纯状态机、由调用方负责定时器，是为了让
 * 「连续滚动时不反复切换、停稳 120ms 后才恢复」这条规则能在 Node 里断言 ——
 * 否则它只能靠真机上肉眼看，而那种规则最容易在重构里悄悄失效。
 */
export const SCROLL_IDLE_MS = 120;

export type PerfAction = 'degrade' | 'restore' | null;

export class ScrollPerfGate {
  private lastScrollAt = Number.NEGATIVE_INFINITY;
  private degraded = false;
  private readonly idleMs: number;

  constructor(idleMs: number = SCROLL_IDLE_MS) {
    this.idleMs = idleMs;
  }

  get isDegraded(): boolean {
    return this.degraded;
  }

  /** 收到一次 scroll。第一次返回 'degrade'，之后返回 null（避免反复写 class） */
  onScroll(now: number): PerfAction {
    this.lastScrollAt = now;
    if (this.degraded) return null;
    this.degraded = true;
    return 'degrade';
  }

  /**
   * 定时器回调。停稳超过 idleMs 才允许恢复；
   * 期间又滚过（lastScrollAt 被刷新）就继续保持降级 ——
   * 少了这一句，连续快速滚动会变成「每 120ms 闪一次」。
   */
  tick(now: number): PerfAction {
    if (!this.degraded) return null;
    if (now - this.lastScrollAt < this.idleMs) return null;
    this.degraded = false;
    return 'restore';
  }
}
