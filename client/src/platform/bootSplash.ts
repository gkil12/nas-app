/**
 * 启动动画。
 *
 * 三件事，按重要性排：
 *
 * 1. **别挡住能干活的人**。它只是个"正在准备"的幕布：门一开就走，最长 2.8 秒，
 *    不管后面连没连上。启动序列本身有 12 秒上限（见 `core/ready.ts`），如果照着
 *    那个上限等，用户会盯着一个动画看十二秒 —— 而页面早就有自己的骨架屏了。
 * 2. **和原生启动图无缝**。原生启动图（`tools/gen-app-assets.py` 生成）是
 *    「暖纸底 + 圆角图标 + 衬线标题 + 一行说明」，这里的构图、颜色、字号全部对齐：
 *    纸底同色、图标同一张、标题同一套字距。差别只是这里会动 —— 所以从启动图
 *    切进来的那一下不跳色、不跳位。
 * 3. **不进 Vue 树**。挂载点必须是 `document.body` 而不是某个页面：冷启动可能落在
 *    H5 的任意路由上（相册预览、成员列表……），任何一个页面级的遮罩都盖不住全部。
 *    不做成组件还顺带省掉了「组件卸载导致动画被打断」这一类问题。
 */

import { READY_TIMEOUT_MS, startupGate } from '../core/ready';

/** 至少露脸这么久。低于这个数，快机器上就是闪一下白 —— 比不放还难看 */
const MIN_VISIBLE_MS = 850;

/** 上限。启动链卡住时宁可让它淡出、把「正在读取…」交给页面，也不让动画陪着一起卡 */
const MAX_VISIBLE_MS = 2800;

/** 淡出时长，必须和 `styles/boot-splash.css` 的 `[data-leaving]` 对上 */
const LEAVE_MS = 300;

const NODE_ID = 'boot-splash';

/** 冷启动一次就够；H5 每次刷新是一个新的文档，所以模块级变量天然按「文档」生效 */
let mounted = false;

/** v4「拾光」品牌徽章：圆环 + 星芒 + 一道弧线，纯内联 SVG，不发额外请求。 */
const GLYPH_SVG =
  '<svg class="boot-glyph" viewBox="0 0 80 80" fill="none" aria-hidden="true">' +
  '<circle cx="40" cy="40" r="20.5" stroke="rgba(255,255,255,.35)" stroke-width="3.2"/>' +
  '<path d="M40 12c2.1 14.1 8.6 22.4 22.8 27.8C48.6 45.1 42.1 53.4 40 67.5 37.9 53.4 31.4 45.1 17.2 39.8 31.4 34.4 37.9 26.1 40 12Z" fill="#fff"/>' +
  '<path d="M24 58c13 8 32 3 38-9" stroke="#fff" stroke-opacity=".58" stroke-width="3.2" stroke-linecap="round"/>' +
  '</svg>';

function markup(): string {
  // 结构与原型 boot 屏对应：徽章 + 层叠弧环 → 拾光 → 拼音 → 三色下划线 → tagline → 三点。
  return (
    '<div class="boot-stage">' +
    '<div class="boot-orbit" aria-hidden="true">' +
    '<span class="boot-ring"></span><span class="boot-ring"></span>' +
    '<span class="boot-ring"></span><span class="boot-ring"></span>' +
    '<span class="boot-spark"></span><span class="boot-spark"></span><span class="boot-spark"></span>' +
    '<span class="boot-card">' + GLYPH_SVG + '</span>' +
    '</div>' +
    '<p class="boot-title">拾光</p>' +
    '<p class="boot-phonetic" aria-hidden="true">S H I G U A N G</p>' +
    '<span class="boot-rule" aria-hidden="true"></span>' +
    '<p class="boot-hint">把值得记住的，留在家里</p>' +
    '<span class="boot-dots" aria-hidden="true"><i></i><i></i><i></i></span>' +
    '</div>'
  );
}

function prefersLessMotion(): boolean {
  try {
    return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * 挂上幕布。返回值只用于测试与排障（`window.__bootSplash`），业务代码不该调它。
 *
 * `?nosplash=1` 可以跳过：截图对比、自动化验收里经常需要「一进来就是最终界面」，
 * 靠 sleep 等它淡出既慢又不稳。
 */
export function mountBootSplash(): { dismiss: () => void; node: HTMLElement | null } {
  const noop = { dismiss: () => {}, node: null };
  if (mounted) return noop;
  if (typeof document === 'undefined' || !document.body || !document.createElement) return noop;
  try {
    if (/[?&]nosplash=1\b/.test(window.location.search)) return noop;
  } catch {
    /* location 读不到就继续挂，动画本身没有副作用 */
  }

  mounted = true;
  const startedAt = Date.now();

  const node = document.createElement('div');
  node.id = NODE_ID;
  node.className = 'boot-splash';
  // role=status 而不是 progressbar：没有可量化的进度，念百分比是假话
  node.setAttribute('role', 'status');
  node.setAttribute('aria-label', '正在启动');
  if (prefersLessMotion()) node.dataset.reduced = '1';
  node.innerHTML = markup();
  document.body.appendChild(node);

  let leaving = false;
  let faded = false;
  let holdTimer = 0;

  /** 真正开始淡出。淡出结束一定要摘掉：留一个全屏 fixed 层在 DOM 里，App 端会吃掉触摸 */
  const fadeNow = () => {
    if (faded) return;
    faded = true;
    node.dataset.leaving = '1';
    window.setTimeout(() => node.remove(), LEAVE_MS + 40);
  };

  /**
   * 正常收场：等门开（或兜底超时），但**至少留够** MIN_VISIBLE_MS。
   *
   * 留够的意义是不要「闪一下就没」——幕布只出现 100ms 反而像卡了一下。
   */
  const dismiss = () => {
    if (leaving) return;
    leaving = true;
    holdTimer = window.setTimeout(fadeNow, Math.max(0, MIN_VISIBLE_MS - (Date.now() - startedAt)));
  };

  // ① 门开了就走（正常路径，通常 1 秒内）
  const unsubscribe = startupGate.onOpen(dismiss);
  // ② 兜底：门没开（启动链抛错、或页面压根没等）也不能一直在
  const guard = window.setTimeout(dismiss, Math.min(MAX_VISIBLE_MS, READY_TIMEOUT_MS));

  /**
   * ③ 用户先动手了：立刻交棒，不再等 MIN_VISIBLE_MS 的剩余部分。
   *
   * 为什么需要这一条：门通常 200~400ms 就开了，`dismiss()` 随即把淡出排在 0.85 秒后；
   * 用户此刻点一下，反应其实已经在幕布底下发生了，屏幕上却没动 —— 他会以为没点上。
   *
   * 监听挂在 document 上而不是幕布上：幕布是 `pointer-events: none`（见 css），
   * 事件直接穿到下面的页面，挂在幕布身上永远收不到。
   */
  const handOver = () => {
    window.clearTimeout(holdTimer);
    leaving = true;
    fadeNow();
  };
  document.addEventListener('pointerdown', handOver, { capture: true, passive: true, once: true });
  document.addEventListener('touchstart', handOver, { capture: true, passive: true, once: true });

  const handle = {
    dismiss: () => {
      unsubscribe();
      window.clearTimeout(guard);
      document.removeEventListener('pointerdown', handOver, { capture: true } as EventListenerOptions);
      document.removeEventListener('touchstart', handOver, { capture: true } as EventListenerOptions);
      window.clearTimeout(holdTimer);
      fadeNow();
    },
    node,
  };
  // 排障入口：验收脚本据此断言「出现过、且真的消失了」
  (window as unknown as { __bootSplash?: typeof handle }).__bootSplash = handle;
  return handle;
}
