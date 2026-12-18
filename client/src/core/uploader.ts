import type { NasClient } from '../api/client';
import { NasError, describeThrown } from '../api/errors';
import { bytesOfChunks, missingChunks } from '../shared/chunker';
import { decideScan, type Ledger } from '../shared/ledger';
import { hashForUpload, computeQuickFingerprint, verifyHash } from './hashing';
import type { SourceAdapter, SourceFile } from './source';
import type { RateLimiter } from '../shared/throttle';
import { createYielder } from '../shared/yield';

/**
 * 单文件上传状态机 —— 秒传、断点续传、进度上报全在这里收敛。
 *
 * 五个阶段，每个阶段都能被取消：
 *   checking  → 读快指纹、查账本，决定「要不要传、要不要重算哈希」
 *   hashing   → 只有账本没命中才走这里
 *   uploading → 按服务端返回的位图，只补缺口
 *   verifying → 服务端合并并回算哈希，与声明值比对
 *   done
 *
 * 一个关键设计：本函数自己**不做重试**。
 * 失败直接抛给队列，队列重新调一次——重入时 init 会拿回服务端位图，
 * 于是自然从断点续传，不需要在函数内部维护重试状态。
 * 这样「杀进程 → 冷启动 → 继续传」和「网络抖动 → 重试」走的是同一条代码路径，
 * 少一条分支就少一类只在真机上才暴露的 bug。
 */

export type UploadPhase = 'checking' | 'hashing' | 'uploading' | 'verifying' | 'done';

export interface UploadProgress {
  key: string;
  phase: UploadPhase;
  /**
   * 此刻正在做的那一件具体的事，例如「读取首尾 64 KB 算快指纹」。
   *
   * 为什么 phase 之外还要它：进度只在**分片边界**产生，而真正会卡住的地方
   * （打开相册资源、读首尾 64 KB、等原生回调）全都发生在一个分片**内部**。
   * 只有 phase 的话，卡在「checking」既可能是 stat 也可能是读指纹，
   * 从界面完全分不出来。
   */
  step: string;
  /** 已完成字节（含服务端本次返回的已收分片） */
  done: number;
  total: number;
  /** 本轮真正发到网络上的字节。秒传时为 0——这是概览页最想强调的数字 */
  sent: number;
  chunksDone: number;
  chunksTotal: number;
  /**
   * 当前阶段自身的进度。
   * 哈希阶段是「已读字节 / 文件大小」——它和 done 不是一回事：
   * 读取字节不等于完成传输，混用会让进度条出现「算哈希时就冲到 100%」的假象。
   */
  phaseDone: number;
  phaseTotal: number;
  /** 阶段内已耗时（毫秒），用于 UI 估速 */
  elapsedMs: number;
  /** 服务端已收分片索引（含本次新传的）。详情页的分片网格靠它逐格变绿 */
  received: readonly number[];
  /**
   * 服务端任务号。上传开始后才有。
   * 队列靠它做「取消时通知服务端回收分片暂存」——不带这个字段的话，
   * 用户在传 4 GB 视频时点取消，NAS 上那堆分片要等到服务的清理周期才会回收。
   */
  uploadId?: string;
}

export type UploadOutcomeKind =
  /** 真的传上去了 */
  | 'uploaded'
  /** 秒传命中：同内容已在 NAS 上，零流量 */
  | 'instant'
  /**
   * 同内容已在 NAS 上，本次**一个字节都没落盘**。
   *
   * 与 instant 的区别不是流量（两者都是 0），而是**空间与结果**：
   * instant 会硬链接/复制一份到目标位置，目标目录里是看得见这个文件的；
   * dedup 什么都不建 —— NAS 上仍然只有那一份，目标目录里没有它。
   * 界面上必须把这件事说清楚，否则用户会以为文件丢了。
   */
  | 'dedup'
  /** 本地判定已在目标位置，连请求都没发 */
  | 'skipped';

export interface UploadOutcome {
  kind: UploadOutcomeKind;
  /** 秒传/跳过的具体原因，展示在队列详情里 */
  reason?: string;
  /** 服务端最终落盘路径（可能因冲突策略被改名） */
  remotePath: string;
  /**
   * 只在 kind='dedup' 时有值：那份**已有内容**的位置。
   *
   * 此时 remotePath 与它相同，且都**不是**本次的目标路径 —— 因为什么都没落盘。
   * 界面要拿它说「同内容已在 /x/y.jpg，未重复保存」。
   */
  existingPath?: string;
  size: number;
  sha256: string;
  /** 实际发送的字节数 */
  sent: number;
  chunksUploaded: number;
  /** 服务端因同名冲突改过名 */
  renamed: boolean;
  /** 最终哈希与服务端实算不一致——归档可能损坏，必须让用户看见 */
  hashMismatch: boolean;
}

export interface UploadDeps {
  client: NasClient;
  source: SourceAdapter;
  ledger: Ledger;
  deviceId: string;
  deviceName?: string;
  platform?: string;
  /** 客户端偏好分片大小。会被服务端上限夹住，实际值以服务端返回为准 */
  preferredChunkSize?: number;
  /** 单文件内的分片并发。默认 3——经验上高延迟链路的收益已经吃满 */
  chunkConcurrency?: number;
  /** Android 原生桥每次只读取一片，允许与上一片的网络发送重叠。 */
  serialChunkReads?: boolean;
  /** 全局带宽限速器。不传则不限速 */
  rateLimit?: RateLimiter;
  signal?: AbortSignal;
  onProgress?: (p: UploadProgress) => void;
}

const DEFAULT_CHUNK = 4 * 1024 * 1024;

/**
 * 空位图。所有「还没进入上传阶段」的进度都复用它，
 * 避免每次 emit 都分配一个空数组——这是热路径上的调用。
 */
const NO_CHUNKS: readonly number[] = Object.freeze([]);

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw NasError.local('CANCELED', '已取消');
}

/** 有界并发跑一批任务。任一失败立刻停止投递新的，并把错误抛出去 */
async function runLimited<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const size = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  let failure: unknown = null;

  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      if (failure) return;
      if (signal?.aborted) {
        failure = failure ?? NasError.local('CANCELED', '已取消');
        return;
      }
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index]);
      } catch (e) {
        failure = failure ?? e;
        return;
      }
    }
  });

  await Promise.all(runners);
  if (failure) throw failure;
}

export async function uploadFile(
  file: SourceFile,
  targetPath: string,
  deps: UploadDeps,
): Promise<UploadOutcome> {
  const { client, source, ledger, signal, onProgress } = deps;
  const startedAt = Date.now();
  let sent = 0;
  let phase: UploadPhase = 'checking';
  let chunksDone = 0;
  let chunksTotal = 0;
  let total = file.size;
  let phaseDone = 0;
  let phaseTotal = file.size;
  let uploadId: string | undefined;
  // 只在确认新片时更新快照，读取、发送及校验步骤复用同一个只读数组。
  let receivedList: readonly number[] = NO_CHUNKS;
  /** 最近一次上报的 done。stepTo 要在「还没读到字节」时也能把当前步推出去 */
  let lastDone = 0;
  /** 当前正在做的那件事。见 UploadProgress.step 的注释 */
  let step = '准备开始';

  const emit = (done: number): void => {
    lastDone = done;
    if (!onProgress) return;
    onProgress({
      key: file.key,
      phase,
      step,
      done: Math.min(done, total),
      total,
      sent,
      chunksDone,
      chunksTotal,
      received: receivedList,
      phaseDone: Math.min(phaseDone, phaseTotal),
      phaseTotal,
      elapsedMs: Date.now() - startedAt,
      uploadId,
    });
  };

  /**
   * 上报「现在正在做什么」。
   *
   * 存在的理由：进度只在**分片边界**产生，而真正会卡住的地方（打开相册资源、
   * 读首尾 64 KB、等原生回调）全都发生在一个分片**内部**。只报 done 的话，
   * 用户看到的是「0 B / 254 KB」一动不动，我们自己拿到的也只是一句
   * 「核对本地记录」——既不知道卡在读还是卡在网络，也不知道该往哪查。
   */
  const stepTo = (text: string): void => {
    step = text;
    emit(lastDone);
  };

  // —— 阶段 1：确认源仍然可读 ——
  //
  // 扫描和真正上传之间可能隔了几分钟（队列排队 + 前面的大文件），
  // 这期间用户完全可能把文件删了。不重新确认的话会在读字节时才炸，
  // 报出来的还是「读取字节数不符」，误导排查方向。
  stepTo('确认源文件还在');
  const stat = await source.stat(file);
  if (!stat) {
    throw NasError.local('SOURCE_GONE', `源文件已不存在：${file.name}`);
  }
  if (stat.size !== file.size) {
    throw NasError.local('SOURCE_CHANGED', `源文件大小已变化：${file.name}（${file.size} → ${stat.size}）`);
  }
  const current: SourceFile = { ...file, size: stat.size, mtime: stat.mtime };
  total = current.size;
  phaseTotal = current.size;
  emit(0);

  // —— 阶段 2：拿哈希。优先复用账本，避免重复读整个文件 ——
  checkAborted(signal);
  stepTo('读取首尾 64 KB 算快指纹');
  const previous = ledger.get(current.key);
  // 新文件及元数据变化的文件必定重算完整哈希，首尾样本随它一起取。
  let quick = previous?.sha256 && previous.size === current.size && previous.mtime === current.mtime
    ? await computeQuickFingerprint(source, current) : '';
  checkAborted(signal);
  const decision = decideScan(quick ? previous : undefined, { size: current.size, mtime: current.mtime, quick }, targetPath);

  if (decision.action === 'skip') {
    emit(total);
    return {
      kind: 'skipped',
      reason: decision.reason,
      remotePath: targetPath,
      size: current.size,
      sha256: decision.sha256 ?? '',
      sent: 0,
      chunksUploaded: 0,
      renamed: false,
      hashMismatch: false,
    };
  }

  let sha256 = decision.sha256;
  let prefix: Uint8Array | undefined;
  if (!sha256) {
    phase = 'hashing';
    phaseDone = 0;
    phaseTotal = current.size;
    emit(0);
    stepTo('计算完整哈希');
    const hashed = await hashForUpload(source, current, {
      signal,
      // 缓存适配器产出的字节（加密源只缓存密文），仅当前任务持有，重试重新查账本。
      cacheBytes: 8 * 1024 * 1024,
      onProgress: (read) => {
        phaseDone = read;
        emit(0); // 读取字节 ≠ 传输完成，done 保持 0，进度由 phaseDone 表达
      },
    });
    sha256 = hashed.sha256;
    quick = hashed.quick;
    prefix = hashed.prefix;
    // 先落账本：即便后面上传失败，下次也不必重算这几分钟的 IO
    ledger.rememberHash(current.key, { size: current.size, mtime: current.mtime, quick }, sha256);
  }

  // —— 阶段 3：入队。服务端在这里判定秒传 / 续传 / 新任务 ——
  checkAborted(signal);
  stepTo('向服务端登记任务');
  const init = await client.initUpload(
    {
      name: current.name,
      size: current.size,
      sha256,
      mtime: current.mtime,
      deviceId: deps.deviceId,
      deviceName: deps.deviceName,
      platform: deps.platform,
      remotePath: targetPath,
      chunkSize: deps.preferredChunkSize ?? DEFAULT_CHUNK,
    },
    signal,
  );

  if (init.instant) {
    // 去重跳过与普通秒传在「零流量」上一样，在「NAS 上发生了什么」上完全不同
    const deduped = init.reason === 'dedup-skip';
    const finalPath = init.path || targetPath;
    ledger.record({
      key: current.key,
      size: current.size,
      mtime: current.mtime,
      quick,
      sha256,
      // 账本记的是**真实落点**。去重命中时它是那份已有内容的位置，不是本次目标 ——
      // 记错了下次会去一个空目录里找。因为它与 targetPath 不等，
      // decideScan 的「已在这个落点」判定不会成立，也就不会误跳过。
      uploadedTo: finalPath,
      uploadedAt: Date.now(),
    });
    emit(total);
    return {
      kind: deduped ? 'dedup' : 'instant',
      reason: init.reason,
      remotePath: finalPath,
      existingPath: deduped ? init.existingPath || finalPath : undefined,
      size: init.size || current.size,
      sha256,
      sent: 0,
      chunksUploaded: 0,
      renamed: false,
      hashMismatch: false,
    };
  }

  const taskUploadId = init.uploadId;
  if (!taskUploadId) {
    throw NasError.local('BAD_RESPONSE', '服务端未返回 uploadId，无法继续上传');
  }
  uploadId = taskUploadId;

  // 分片尺寸以服务端返回为准。客户端偏好只是建议——
  // 服务端可能因配置不同、或既有任务用的是更小的分片，而返回另一个值。
  // 用错尺寸会让每一片都 CHUNK_SIZE_MISMATCH，所以这里不做二次协商。
  const chunkSize = init.chunkSize && init.chunkSize > 0 ? init.chunkSize : DEFAULT_CHUNK;
  chunksTotal = init.totalChunks && init.totalChunks > 0 ? init.totalChunks : Math.ceil(current.size / chunkSize);
  const already = init.received ?? [];
  chunksDone = already.length;
  // 位图是「断点续传」这个卖点的可视化依据，从服务端拿回来的那一刻就要交给 UI
  receivedList = [...already];

  // —— 阶段 4：补缺口 ——
  phase = 'uploading';
  const base = bytesOfChunks(chunksTotal, already, chunkSize, current.size);
  let done = base;
  phaseDone = base;
  phaseTotal = current.size;
  emit(done);

  const pending = missingChunks(chunksTotal, already);
  const bridgeYield = deps.serialChunkReads ? createYielder(12) : null;
  let readTail: Promise<void> = Promise.resolve();
  function readChunk(start: number, length: number): Promise<Uint8Array> {
    if (!bridgeYield) return source.readRange(current, { start, length });
    const read = readTail.then(async () => {
      await bridgeYield.maybeYield();
      checkAborted(signal);
      return source.readRange(current, { start, length });
    });
    // 不把网络请求串入读取链。失败交给 runLimited 处理。
    readTail = read.then(() => undefined, () => undefined);
    return read;
  }
  await runLimited(
    pending,
    bridgeYield && chunkSize > DEFAULT_CHUNK ? 1 : deps.chunkConcurrency ?? 3,
    async (index) => {
      checkAborted(signal);
      const start = index * chunkSize;
      const length = Math.min(chunkSize, current.size - start);
      stepTo(`读取第 ${index + 1} / ${chunksTotal || 1} 片`);
      // 按索引递增派发，先取本片可复用的部分，再释放后续分片用不到的前缀。
      const cached = prefix && start < prefix.length ? prefix.subarray(start, start + length) : undefined;
      if (prefix && start + length >= prefix.length) prefix = undefined;
      let buf: Uint8Array;
      if (cached?.length === length) {
        buf = cached;
      } else {
        const offset = cached?.length ?? 0;
        const rest = await readChunk(start + offset, length - offset);
        checkAborted(signal);
        if (rest.length !== length - offset) {
          throw NasError.local(
            'SHORT_READ',
            `读取分片 ${index} 字节数不符：期望 ${length}，实得 ${offset + rest.length}`,
          );
        }
        // 仅跨缓存边界的这一片需要拼接，先检查补读长度，避免零填充掩盖短读。
        if (cached) {
          buf = new Uint8Array(length);
          buf.set(cached);
          buf.set(rest, offset);
        } else {
          buf = rest;
        }
      }
      checkAborted(signal);
      stepTo(`上传第 ${index + 1} / ${chunksTotal || 1} 片`);
      // 全局带宽限速：把总上行速率压到设置上限，别挤占家人上网。
      // reserve 是同步的 token bucket，跨并发安全；等待只挡发送，不挡读取。
      const limiter = deps.rateLimit;
      if (limiter) {
        const wait = limiter.reserve(buf.length);
        if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
      }
      checkAborted(signal);
      await client.putChunk(taskUploadId, index, buf, signal);
      sent += length;
      done += length;
      phaseDone = done;
      chunksDone += 1;
      if (onProgress) receivedList = receivedList.concat(index);
      emit(done);
    },
    signal,
  );

  // —— 阶段 5：合并 + 校验 ——
  phase = 'verifying';
  phaseDone = done;
  emit(done);
  checkAborted(signal);

  stepTo('等待服务端合并与校验');
  const complete = await client.completeUpload(taskUploadId, signal);
  const finalPath = complete.path || targetPath;
  const sameHash = verifyHash(sha256, complete.sha256);
  /** 内容已在别处、本次没落盘。此时 finalPath 就是那份已有内容的位置 */
  const dedupPath = complete.existingPath;

  ledger.record({
    key: current.key,
    size: current.size,
    mtime: current.mtime,
    quick,
    // 服务端实算值更可信，优先回写它
    sha256: complete.sha256 ?? sha256,
    uploadedTo: finalPath,
    uploadedAt: Date.now(),
  });

  phase = 'done';
  emit(current.size);

  return {
    kind: dedupPath ? 'dedup' : 'uploaded',
    reason: dedupPath
      ? '同内容已在 NAS 上，本次没有重复保存'
      : complete.skipped
        ? '内容已在目标位置，服务端按策略跳过'
        : undefined,
    remotePath: finalPath,
    existingPath: dedupPath,
    size: complete.size || current.size,
    sha256: complete.sha256 ?? sha256,
    sent,
    chunksUploaded: pending.length,
    renamed: complete.renamed === true,
    hashMismatch: !sameHash,
  };
}

/** 把任意抛出物转成一句能给用户看的话，同时保留可重试判断所需的错误对象 */
export function toDisplayError(e: unknown): { message: string; error: NasError | null } {
  if (e instanceof NasError) {
    return { message: e.hint ? `${e.message}（${e.hint}）` : e.message, error: e };
  }
  return { message: describeThrown(e), error: null };
}
