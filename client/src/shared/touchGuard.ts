/**
 * 滑动防误触：一次 touch 的起点与终点位移超过阈值，就不把它当点击。
 *
 * 触摸屏的 click/tap 由系统在 touchend 后合成，网格里「手指滑一下停在哪就点在哪」
 * 的误选、误开大图都来自这里。做法是在 touchstart 记坐标，touchmove 超过阈值就
 * 标记，tap 处理器先问 `wasTap()` —— 被标记的那次点击直接丢掉。
 */
export const TAP_SLOP_PX = 10;

export interface PointLike {
  x: number;
  y: number;
}

export interface PressGuard {
  start(x: number, y: number): void;
  move(x: number, y: number): void;
  end(): void;
  cancel(): void;
  /** 刚结束的这一次触摸是否算「点」；调用后状态复位 */
  wasTap(): boolean;
  /** 正在滑（用于 longpress：滑到一半弹出来的长按不算） */
  isMoved(): boolean;
}

export function createPressGuard(slop = TAP_SLOP_PX): PressGuard {
  let sx = 0;
  let sy = 0;
  let active = false;
  let moved = false;
  return {
    start(x, y) {
      sx = x;
      sy = y;
      active = true;
      moved = false;
    },
    move(x, y) {
      if (!active) return;
      if (Math.abs(x - sx) > slop || Math.abs(y - sy) > slop) moved = true;
    },
    end() {
      active = false;
    },
    cancel() {
      active = false;
      moved = false;
    },
    wasTap() {
      const ok = !moved;
      moved = false;
      return ok;
    },
    isMoved() {
      return moved;
    },
  };
}

interface TouchLike {
  clientX?: number;
  clientY?: number;
  pageX?: number;
  pageY?: number;
}

interface TouchEventLike {
  touches?: TouchLike[];
  changedTouches?: TouchLike[];
}

/** 从 uni-app 的 touch 事件里取第一个触点（touchend 只有 changedTouches）。 */
export function pointOf(event: unknown): PointLike {
  const e = event as TouchEventLike | null | undefined;
  const t = e?.touches?.[0] ?? e?.changedTouches?.[0] ?? (e as unknown as TouchLike | undefined);
  return {
    x: Number(t?.clientX ?? t?.pageX ?? 0),
    y: Number(t?.clientY ?? t?.pageY ?? 0),
  };
}
