/**
 * 预览放大的算术。这里只有数字，没有 DOM —— 手势本身在页面里，
 * 「应该放大多少、能拖多远」这种容易算错的部分单独拿出来测。
 *
 * 坐标系：变换写成 `translate3d(x, y, 0) scale(s)`，原点在盒子中心。
 * 于是屏幕上的一点 p（相对中心）对应的画面点 u = (p - pan) / s。
 */

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 4;

/** 双击落在 2.5 倍：1 → 2.5 能看清细节；再高一层就开始糊，也更容易拖丢。 */
export const ZOOM_DOUBLE = 2.5;

/** 双击判定：两次点击的间隔与位移，超出一条就不是双击，是两次单击。 */
export const DOUBLE_TAP_MS = 320;
export const DOUBLE_TAP_SLOP = 26;

/** 原图比例下才调用。短距离抖动和斜向滚动不翻页。 */
export function swipeStep(dx: number, dy: number, width: number): -1 | 0 | 1 {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
  const threshold = Math.max(40, Math.min(80, width * 0.14));
  if (Math.abs(dx) < threshold || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return ZOOM_MIN;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale));
}

/** 双指：按两指间距的比例放大，结果夹在上下限里。间距为 0 时保持原样。 */
export function scaleFromPinch(startScale: number, startDistance: number, distance: number): number {
  if (!(startDistance > 0) || !(distance > 0)) return clampScale(startScale);
  return clampScale(startScale * (distance / startDistance));
}

/** 平移上限：图片按 aspectFit 铺满盒子，放大 s 倍后每边多出 (s-1)/2 个盒宽。 */
export function panLimit(scale: number, size: number): number {
  return Math.max(0, ((clampScale(scale) - 1) / 2) * Math.max(0, size));
}

export function clampPan(value: number, scale: number, size: number): number {
  if (!Number.isFinite(value)) return 0;
  const limit = panLimit(scale, size);
  return Math.min(limit, Math.max(-limit, value));
}

/**
 * 双指时让指头底下那一点不动：p 是焦点（相对盒子中心），
 * 算出新的 translate。缩放比例被夹住后仍然自洽 —— 夹住的是 s'，不是 u。
 */
export function focalPan(pan: number, fromScale: number, toScale: number, focal: number): number {
  if (!Number.isFinite(pan) || !Number.isFinite(focal)) return 0;
  const from = clampScale(fromScale);
  const to = clampScale(toScale);
  return focal - (to / from) * (focal - pan);
}

/** 双击放大到某一点：等价于「从 1 倍、无平移开始，以那一点为焦点」。 */
export function doubleTapPan(focal: number, scale: number): number {
  return focalPan(0, ZOOM_MIN, scale, focal);
}

/** 两指间距与中点。触点不足两个时返回 null，调用方据此退回单指逻辑。 */
export function pinchOf(
  points: Array<{ x: number; y: number }>,
): { distance: number; midX: number; midY: number } | null {
  if (points.length < 2) return null;
  const [a, b] = points;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return { distance: Math.hypot(dx, dy), midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
}

/** 两次点击够不够成一次双击。 */
export function isDoubleTap(
  previous: { at: number; x: number; y: number } | null,
  now: { at: number; x: number; y: number },
): boolean {
  if (!previous) return false;
  const gap = Math.abs(now.at - previous.at);
  if (!(gap >= 0) || gap > DOUBLE_TAP_MS) return false;
  return Math.hypot(now.x - previous.x, now.y - previous.y) <= DOUBLE_TAP_SLOP;
}

export function zoomStyle(scale: number, x: number, y: number): string {
  const s = clampScale(scale);
  return `transform: translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${s.toFixed(3)});`;
}
