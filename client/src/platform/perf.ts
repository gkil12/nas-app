import { ScrollPerfGate, SCROLL_IDLE_MS, type DeviceSignals } from '../shared/perf';

/**
 * 视觉降级的施加点。
 *
 * 类挂在 `document.body` 上。tokens.css 把降级写成「覆盖 --blur / --glass 这几个变量」，
 * 而自定义属性是会继承的 —— 挂在 body 上就等于对所有页面生效，
 * 不必在 13 个页面里各写一次 `:class="{ 'perf-simple': ... }"`（那种写法一定会漏掉几页，
 * 而且漏掉的那页只会在用户手机上表现为「就这一页还是糊的」）。
 *
 * 小程序端没有 document：所有入口判空后静默返回。
 * 降级是纯视觉优化，拿不到 DOM 就不做，绝不能因此抛错影响业务。
 */

/** 滚动中临时降级。定义在 styles/tokens.css */
const SCROLL_CLASS = 'perf-low';
/** 常驻简化（手选或低端设备自动）。同上 */
const SIMPLE_CLASS = 'perf-simple';

interface ClassListLike {
  toggle(name: string, force?: boolean): void;
}
interface DocumentLike {
  addEventListener?: (type: string, fn: () => void, capture?: boolean) => void;
  body?: { classList?: ClassListLike };
}

function docOf(): DocumentLike | null {
  const d = (globalThis as { document?: DocumentLike }).document;
  return d ?? null;
}

function toggle(cls: string, on: boolean): void {
  try {
    docOf()?.body?.classList?.toggle(cls, on);
  } catch {
    // 样式降级失败不该影响任何业务
  }
}

/** 常驻简化：由外观设置驱动 */
export function applySimpleVisual(on: boolean): void {
  toggle(SIMPLE_CLASS, on);
}

/**
 * 读设备信号。拿不到就返回空信号 ——
 * decideSimplified 对空信号会保守地保持完整效果，不会瞎降级。
 */
export function deviceSignals(): DeviceSignals {
  try {
    const s = uni.getSystemInfoSync() as {
      platform?: string;
      system?: string;
      deviceMemory?: number;
    };
    const ram = s.deviceMemory;
    return {
      platform: String(s.platform ?? ''),
      system: typeof s.system === 'string' ? s.system : undefined,
      ramGB: typeof ram === 'number' && ram > 0 ? ram : undefined,
    };
  } catch {
    return { platform: '' };
  }
}

let wired = false;
let gate: ScrollPerfGate | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * 长列表滚动期间临时摘掉 blur，停稳 120ms 后恢复。
 *
 * 监听挂在 **document 的捕获阶段**：scroll 事件不冒泡，但在捕获阶段会经过 document，
 * 所以这一处监听同时覆盖「文档自己在滚」和「某个 scroll-view 在滚」两种情形，
 * 不必在每个页面里各写一次 onPageScroll。
 */
export function startScrollDegrade(): void {
  if (wired) return;
  const doc = docOf();
  if (!doc?.addEventListener) return; // 小程序端
  wired = true;

  const g = new ScrollPerfGate();
  gate = g;

  doc.addEventListener(
    'scroll',
    () => {
      if (gate !== g) return; // 已被重新初始化（理论上不会发生，防御一下）
      if (g.onScroll(Date.now()) === 'degrade') toggle(SCROLL_CLASS, true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (g.tick(Date.now()) === 'restore') toggle(SCROLL_CLASS, false);
      }, SCROLL_IDLE_MS);
    },
    true,
  );
}

/** 仅测试用：把「是否已经挂过监听」的状态复位 */
export function __resetScrollDegradeForTest(): void {
  wired = false;
  gate = null;
  if (timer) clearTimeout(timer);
  timer = null;
}
