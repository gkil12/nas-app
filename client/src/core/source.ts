/**
 * 文件来源适配器 —— 把「从哪里读字节」抽象出来。
 *
 * 同一个传输内核要服务三种来源，平台 API 完全不同：
 *   H5        → File / Blob，用 blob.slice(start, end).arrayBuffer()
 *   App        → plus.io 的 FileReader + 文件路径
 *   测试       → node:fs 的 read(fd, buf, offset)
 *
 * 所以内核只认这个接口。代价是多一层间接，收益是内核能在 Node 里
 * 对着真实服务端完整跑通分片续传与秒传——这是本项目的验证策略。
 */

export interface ByteRange {
  /** 起始偏移 */
  start: number;
  /** 字节数 */
  length: number;
}

/** 一个待同步的文件。key 必须在设备内稳定，它是账本的索引 */
export interface SourceFile {
  /** 稳定标识：Android 用 content:// URI，iOS 用 PHAsset localIdentifier，H5 用路径 */
  key: string;
  /** 文件名，含扩展名 */
  name: string;
  size: number;
  /** 修改时间（毫秒）。iOS 上是 PHAsset.modificationDate */
  mtime: number;
  /** 所在相册名，落点规则选「按相册名」时用 */
  albumName?: string;
  /** 拍摄时间（毫秒），优先于 mtime 参与日期分层 */
  takenAt?: number;
}

export interface SourceStat {
  size: number;
  mtime: number;
}

export interface SourceAdapter {
  readonly name: string;
  /** 读一段字节。越界读取必须抛错，返回不足长度的数组是不可接受的 */
  readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array>;
  /** 重新确认文件还在、大小未变。null 表示源已消失（被删或权限丢了） */
  stat(file: SourceFile): Promise<SourceStat | null>;
}

/**
 * 校验读回的数据长度。
 * 单独抽出来是因为「读短了」是本层最危险的失败模式：
 * 少一字节就会让最终合并的哈希对不上，而错误信息只会说 HASH_MISMATCH，
 * 定位成本极高。宁可在这里立刻炸掉，把问题锁在源头。
 */
export function assertRange(
  file: SourceFile,
  range: ByteRange,
  got: Uint8Array,
): Uint8Array {
  if (got.length !== range.length) {
    throw new Error(
      `读取字节数不符：${file.name} 期望 ${range.length}（偏移 ${range.start}），实得 ${got.length}`,
    );
  }
  return got;
}
