/**
 * 分片计算 —— 断点续传的地基。
 *
 * 这里全部是纯函数：给「文件大小 + 分片大小 + 服务端已收索引」，算出该传什么。
 * 之所以独立成模块，是因为分片边界差一个字节，最终合并出来的文件就哈希不符，
 * 而这种错在真机日志里极难定位。所以宁可让它在 Node 里被单测钉死。
 */

export interface Chunk {
  /** 分片序号，从 0 开始 */
  index: number;
  /** 在源文件中的起始偏移 */
  start: number;
  /** 该片的字节长度（末片通常小于 chunkSize） */
  length: number;
}

export function chunkCount(size: number, chunkSize: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    throw new Error(`分片大小非法：${chunkSize}`);
  }
  return Math.ceil(size / chunkSize);
}

/** 全量分片表。索引 → (偏移, 长度) 的唯一真相来源 */
export function planChunks(size: number, chunkSize: number): Chunk[] {
  const total = chunkCount(size, chunkSize);
  const chunks: Chunk[] = [];
  for (let index = 0; index < total; index += 1) {
    const start = index * chunkSize;
    chunks.push({ index, start, length: Math.min(chunkSize, size - start) });
  }
  return chunks;
}

/**
 * 服务端已收索引 → 还缺哪些。
 * 对脏数据是宽容的：重复索引去重、越界索引丢弃。
 * 服务端位图若因异常写脏，这里不会把客户端带进「永远传不完」的死循环。
 */
export function missingChunks(total: number, received: readonly number[]): number[] {
  const have = new Set<number>();
  for (const i of received) {
    if (Number.isInteger(i) && i >= 0 && i < total) have.add(i);
  }
  const missing: number[] = [];
  for (let i = 0; i < total; i += 1) {
    if (!have.has(i)) missing.push(i);
  }
  return missing;
}

/**
 * 已落盘字节数。
 * 不能用 `索引数 × chunkSize`——末片可能短于 chunkSize，那样会虚报进度，
 * 概览页的百分比就会超过 100%。
 */
export function bytesOfChunks(
  total: number,
  indexes: readonly number[],
  chunkSize: number,
  size: number,
): number {
  let sum = 0;
  for (const i of new Set(indexes)) {
    if (!Number.isInteger(i) || i < 0 || i >= total) continue;
    const start = i * chunkSize;
    sum += Math.min(chunkSize, size - start);
  }
  return sum;
}

/**
 * 分片大小协商：把客户端偏好夹到服务端能力之内。
 * 服务端 `ping` 会报它容忍的上限（默认 4 MB），客户端不得越界，
 * 否则服务端会以 CHUNK_TOO_LARGE 拒收。
 */
export function negotiateChunkSize(preferred: number, serverMax: number): number {
  const floor = 256 * 1024; // 再小就纯属浪费往返
  const cap = Number.isFinite(serverMax) && serverMax > 0 ? serverMax : 4 * 1024 * 1024;
  if (!Number.isFinite(preferred) || preferred <= 0) return cap;
  return Math.max(floor, Math.min(preferred, cap));
}

/** 第一个缺口的位置。全部收齐时返回 total。队列用它决定从哪一片开始补 */
export function firstMissingFrom(total: number, received: readonly number[]): number {
  const have = new Set(received.filter((i) => Number.isInteger(i) && i >= 0 && i < total));
  for (let i = 0; i < total; i += 1) {
    if (!have.has(i)) return i;
  }
  return total;
}
