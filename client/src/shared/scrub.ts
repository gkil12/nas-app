/**
 * 迷你条拖动 seek 的换算 —— 纯函数，不碰 DOM、不碰 uni。
 *
 * 为什么不用 `createSelectorQuery().boundingClientRect()` 量进度条：
 * 那个 API 在「节点还没渲染完」时会走失败分支（本项目里已经踩过一次
 * `No nodes found`），而拖动是每一帧都在算的，失败一次就跳回 0。
 * 进度条的几何其实是**我们自己写死的**：迷你条左右各 14px、条子再内缩 22px，
 * 于是「离屏幕左边多远」就能直接换算，不依赖测量。
 */

/** 迷你条外边距 14 + 进度条内缩 22：进度条左端离屏幕左边缘的距离 */
export const SCRUB_INSET = 14 + 22;

/** 屏幕宽度（或窗口宽度）下的进度条矩形 */
export function trackOf(width: number): { left: number; width: number } {
  const span = Math.max(0, width - SCRUB_INSET * 2);
  return { left: SCRUB_INSET, width: span };
}

export function clamp01(value: number): number {
  // NaN 与任何数比较都是 false，会一路滑到 `return value` 变成 NaN —— 先单独挡掉。
  // ±Infinity 交给下面两行夹住（+∞ → 1、−∞ → 0），别一起当成「无效」丢掉。
  if (Number.isNaN(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * 手指的横坐标 → 0..1 的比例。超出两端就夹住，不让它变成负数或 >100%。
 *
 * NaN 返回 0。调用方本来就该在坐标无效时不要调用（组件里用 `Number.isFinite` 守过一次），
 * 这里只是保证纯函数永远不吐 NaN —— 一个 NaN 进到 `width: NaN%` 会让整条进度条消失。
 */
export function ratioFromX(clientX: number, track: { left: number; width: number }): number {
  if (!(track.width > 0)) return 0;
  const x = Number.isNaN(clientX) ? 0 : clientX;
  return clamp01((x - track.left) / track.width);
}

/**
 * 比例 → 秒。
 *
 * `duration` 未知（还没拿到元数据）时返回 0：宁可不动，也不要按一个
 * 猜出来的长度跳 —— 那会把「还不知道多长」变成「跳到某个随机位置」。
 */
export function secondsFromRatio(ratio: number, duration: number): number {
  if (!(duration > 0)) return 0;
  return clamp01(ratio) * duration;
}
