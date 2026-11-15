import { Sha256 } from '../shared/sha256';
import { createYielder } from '../shared/yield';
import { fingerprintRanges, quickFingerprint } from '../shared/fingerprint';
import { assertRange, type ByteRange, type SourceAdapter, type SourceFile } from './source';

/**
 * 两段式指纹的取数实现。
 *
 * 分工很明确：
 *   computeQuickFingerprint → 读 128 KB，判断文件变没变
 *   computeFullHash         → 读全文件，拿到秒传用的真实哈希
 *
 * 两者都走 SourceAdapter，所以平台差异被完全隔离在外。
 */

const EMPTY = new Uint8Array(0);

/** 读一段并立刻校验长度。少一个字节都会让最终哈希对不上，必须在源头炸掉 */
async function readExact(
  adapter: SourceAdapter,
  file: SourceFile,
  range: ByteRange,
): Promise<Uint8Array> {
  return assertRange(file, range, await adapter.readRange(file, range));
}

/** 快指纹：只读首尾各 64 KB，成本与文件大小无关 */
export async function computeQuickFingerprint(
  adapter: SourceAdapter,
  file: SourceFile,
): Promise<string> {
  const r = fingerprintRanges(file.size);
  if (r.headLength === 0) {
    // 空文件：没有内容可读，指纹只由 size + mtime 决定
    return quickFingerprint({ size: file.size, mtime: file.mtime, head: EMPTY, tail: EMPTY });
  }
  const head = await readExact(adapter, file, { start: r.headStart, length: r.headLength });
  const tail =
    r.tailLength > 0
      ? await readExact(adapter, file, { start: r.tailStart, length: r.tailLength })
      : EMPTY;
  return quickFingerprint({ size: file.size, mtime: file.mtime, head, tail });
}

export interface FullHashResult {
  sha256: string;
  /** 实际读取的字节数，用于诊断「读到的比声称的少」这类问题 */
  bytesRead: number;
}

/**
 * 完整 sha256。流式读取，内存占用恒定为 sliceSize 量级。
 *
 * 默认 1 MB 一片：比上传分片（4 MB）小，是为了让哈希过程本身也能被取消，
 * 不至于出现「用户点了取消还要等好几十秒」。
 */
export async function computeFullHash(
  adapter: SourceAdapter,
  file: SourceFile,
  options: {
    sliceSize?: number;
    signal?: AbortSignal;
    onProgress?: (bytesRead: number, total: number) => void;
  } = {},
): Promise<FullHashResult> {
  const sliceSize = options.sliceSize ?? 1024 * 1024;
  const hash = new Sha256();
  const yielder = createYielder();
  let offset = 0;

  while (offset < file.size) {
    if (options.signal?.aborted) throw new Error('已取消');
    const length = Math.min(sliceSize, file.size - offset);
    const buf = await readExact(adapter, file, { start: offset, length });
    hash.update(buf);
    offset += length;
    options.onProgress?.(offset, file.size);
    // 让出一次宏任务。App 端读整块是同步过桥、await 只让出微任务，而这一片的
    // 哈希又是纯同步计算 —— 不让出的话，整段哈希期间界面完全冻结（进度条不动、
    // 取消按钮点不动），文件越大冻得越久。详见 shared/yield.ts。
    await yielder.maybeYield();
  }

  return { sha256: hash.hex(), bytesRead: offset };
}

/**
 * 上传完成后服务端会回一个它自己算的 sha256。
 * 两者不一致说明中途有字节被篡改或拼接出错——这必须被当作硬错误，
 * 因为归档文件悄悄损坏比上传失败严重得多。
 */
export function verifyHash(declared: string | undefined, actual: string | undefined): boolean {
  if (!declared || !actual) return true; // 服务端没回就算了，不阻塞流程
  return declared.toLowerCase() === actual.toLowerCase();
}
