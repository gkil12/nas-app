import { Sha256 } from './sha256';
import { utf8Bytes } from './utf8';

/**
 * 快指纹 —— 判断「文件变了没有」，成本与文件大小无关。
 *
 * 为什么需要它：
 *   秒传依赖完整 sha256，而完整 sha256 必须把文件从头读到尾。
 *   一个 60 GB 的相册，全量算一次是几分钟的纯 IO。
 *   如果每次同步都重算，用户感受到的是「打开 App 就卡住」。
 *
 * 快指纹取 size + mtime + 首尾各 64 KB 的内嵌 sha256：
 *   · 首尾内容能抓到绝大多数「改了内容但 size 没变」的情况
 *     （视频剪辑、图片重新导出，改动几乎必然影响文件头或尾部索引）
 *   · mtime 变化则直接判定要重算，不需要读内容
 *
 * 命中快指纹时直接复用账本里的完整 sha256，**一个字节都不用读**。
 */

export const QUICK_FP_BYTES = 64 * 1024;

/** 版本前缀写进摘要输入，将来换算法时旧账本会自动全部失效，不会串味 */
const FP_VERSION = 'nasfp1';

export interface QuickFingerprintInput {
  size: number;
  mtime: number;
  /** 文件头部若干字节 */
  head: Uint8Array;
  /** 文件尾部若干字节。文件小于两倍窗口时允许与 head 重复 */
  tail: Uint8Array;
}

export function quickFingerprint(input: QuickFingerprintInput): string {
  const h = new Sha256();
  // 不用裸的 `new TextEncoder()`：App 端没有这个对象，而这里是**每一次上传**
  // 都会走到的路径。喂进去的是自造的 ASCII，走 shared/utf8 的兜底逐字节等价，
  // 所以账本里已有的快指纹不会因此失效。
  h.update(utf8Bytes(`${FP_VERSION}|${input.size}|${input.mtime}|`));
  h.update(input.head);
  // 小文件场景下 head 与 tail 常常是同一段，重复喂会削弱区分度，
  // 但也无害——size 与 mtime 已经在前面兜住了。
  h.update(input.tail);
  // 16 字节（32 hex）足够碰撞概率可忽略，同时账本体积减半
  return h.hex().slice(0, 32);
}

/**
 * 从文件大小和窗口大小算出「该读哪两段」。
 * 文件不超过两倍窗口时返回同一段，避免调用方写特殊分支。
 */
export function fingerprintRanges(
  size: number,
  window = QUICK_FP_BYTES,
): { headStart: number; headLength: number; tailStart: number; tailLength: number } {
  if (size <= 0) {
    return { headStart: 0, headLength: 0, tailStart: 0, tailLength: 0 };
  }
  if (size <= window * 2) {
    return { headStart: 0, headLength: size, tailStart: 0, tailLength: 0 };
  }
  return {
    headStart: 0,
    headLength: window,
    tailStart: size - window,
    tailLength: window,
  };
}
