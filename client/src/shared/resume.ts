/**
 * 续听点：把「听到哪儿了」变成一个可校验的纯数据。
 *
 * 为什么要单独一个文件、而不是直接写进播放器 store：
 * 这里的每条判断（多长才值得续、离末尾多近算听完、多久之后作废）
 * 都是**纯函数**，可以脱离 uni / Audio / DOM 单测。播放器一旦自己算这些，
 * 就只能靠真机点一遍才知道对不对；而这类阈值错了的表现是
 * 「迷你条停在 00:03」这种几乎无法复现的小毛病。
 */

export interface ResumePoint {
  path: string;
  name: string;
  kind: 'video' | 'audio';
  position: number;
  duration: number;
  updatedAt: number;
}

/** 短于 5 秒从头再放一遍也不费劲，存了反而多一条没人要的迷你条 */
export const RESUME_MIN_POSITION = 5;

/**
 * 离末尾不足 10 秒就当「听完了」。
 *
 * 不续的话用户点播放还能听个完整结尾；续了则一按就结束，
 * 看起来像「点了没反应」—— 那比不续更糟。
 */
export const RESUME_TAIL = 10;

/** 30 天前的位置没有意义：NAS 上的文件多半已经换过，续到别人身上更糟 */
export const RESUME_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 读回来的东西**一律不信任**：本地存储可能来自旧版本、被手改、或写到一半断电。
 * 任何一项不合格就整条丢掉 —— 半个续听点比没有更危险（会定位到别的文件上去）。
 */
export function normalizeResume(raw: unknown): ResumePoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const path = typeof row.path === 'string' ? row.path : '';
  if (!path) return null;
  const kind = row.kind === 'video' || row.kind === 'audio' ? row.kind : null;
  if (!kind) return null;
  const position = finite(row.position);
  const duration = finite(row.duration);
  const updatedAt = finite(row.updatedAt);
  if (position === null || duration === null || updatedAt === null) return null;
  if (position < 0 || duration <= 0 || position > duration) return null;
  return {
    path,
    name: typeof row.name === 'string' && row.name ? row.name : path.replace(/^.*\//, ''),
    kind,
    position,
    duration,
    updatedAt,
  };
}

/** 这条续听点现在还算不算数（时长够、没到结尾、没过期） */
export function canResume(point: ResumePoint, now: number): boolean {
  if (point.position < RESUME_MIN_POSITION) return false;
  if (point.duration - point.position < RESUME_TAIL) return false;
  if (now - point.updatedAt > RESUME_MAX_AGE) return false;
  if (now - point.updatedAt < 0) return false; // 时钟回拨：宁可当作废，也别信一个「未来」的位置
  return true;
}

/**
 * 用当前进度生成一条续听点；不值得续时返回 null，调用方据此**清掉旧记录**。
 *
 * 注意 null 与「不更新」是两件事：返回 null 时必须清，否则
 * 「听到 99% 关掉」会留下上一次的 30% 把用户拽回中间。
 */
export function makeResume(
  item: { path: string; name: string; kind: 'video' | 'audio' },
  position: number,
  duration: number,
  now: number,
): ResumePoint | null {
  const point = normalizeResume({ ...item, position, duration, updatedAt: now });
  if (!point) return null;
  return canResume(point, now) ? point : null;
}
