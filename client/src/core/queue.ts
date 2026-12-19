import { NasError } from '../api/errors';
import { MAX_AUTO_RETRY, backoffDelay } from '../shared/retry';
import { createAborter } from '../shared/abort';
import { recordDiagError } from '../shared/diag';
import { uploadFile, type UploadDeps, type UploadOutcome, type UploadPhase } from './uploader';
import type { SourceFile } from './source';

/**
 * 传输队列 —— 并发调度 + 退避重试 + 暂停恢复。
 *
 * 四个设计取舍：
 *
 * ① **并发上限默认 2，不是 5**。手机端瓶颈通常在 NAS 侧的磁盘随机写和
 *    WebView 的内存，并发开大反而更慢，还会让单文件速率显示得很难看
 *    （总带宽被摊薄）。2 是「批量小文件提速、大文件不排挤」的平衡点。
 *
 * ② **重试靠重新走 uploadFile，而不是在内部续上**。因为 init 会拿回服务端位图，
 *    天然从断点续传。代价是多一次 init 往返，换来的是「冷启动恢复」
 *    和「网络抖动重试」共用同一条代码路径——少一条分支就少一类真机 bug。
 *
 * ③ **通知是事件式的，不是快照式的**。
 *    最初每有一点进度就重建整个任务数组通知 UI 一次。两万个待备份文件时，
 *    这是每秒数百次、每次两万个元素的数组分配——典型的「功能对但卡」。
 *    现在区分两类事件：结构性变化走 bulk（重新读取列表），
 *    单任务进度走 task（UI 只替换那一行）。热路径回到 O(1)。
 *
 * ④ **队列自己不做持久化**。它只暴露 snapshot / 还原入口，
 *    落盘交给上层（App 切后台时调用）。这样队列在测试里可以裸跑。
 */

export type TaskState =
  | 'pending'
  | 'running'
  | 'done'
  /** 本地判定已在目标位置，连请求都没发 */
  | 'skipped'
  | 'failed'
  /** 用户主动取消 */
  | 'canceled';

export interface TaskItem {
  id: string;
  file: SourceFile;
  /** 目标 NAS 虚拟路径，入队时就固定 */
  remotePath: string;
  /** 落点来源标识（相册分组 / 目录），队列页按它分组 */
  sourceId: string;
  state: TaskState;
  /** 已完成字节 */
  done: number;
  total: number;
  /** 真正发到网络的字节 */
  sent: number;
  phase: UploadPhase;
  phaseDone: number;
  /** 当前阶段自身的总字节数（哈希阶段与上传阶段含义不同，见 uploader） */
  phaseTotal: number;
  /** 服务端已收分片索引。详情页的分片网格直接读它 */
  received: readonly number[];
  /** 总分片数。上传开始前为 0——此时还不知道服务端会用什么分片大小 */
  chunksTotal: number;
  attempts: number;
  /** 服务端任务号。取消时用它通知服务端回收分片暂存 */
  uploadId?: string;
  error?: string;
  errorCode?: string;
  /** 错误是否可自动重试。失败列表里据此决定显示「重试」还是「去修配置」 */
  retryable?: boolean;
  outcome?: UploadOutcome;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** 退避后重新可跑的时刻 */
  nextAttemptAt?: number;
  /**
   * 最近一次收到进度事件的时刻。
   *
   * 没有它，界面只能表达「在跑」与「不在跑」，表达不了「**跑了很久但一点没动**」——
   * 而后者才是用户真正会截图来问的那个状态。原生回调丢失会让任务永久停在
   * 0%，有了这个时间戳，界面才能把它说出来（见 stalledMsOf）。
   */
  progressAt?: number;
  /**
   * 此刻正在做的那件具体的事（「读取第 3 / 8 片」「读取首尾 64 KB 算快指纹」）。
   *
   * `phase` 的粒度不够定位问题：卡在 checking 既可能是 stat 也可能是读指纹，
   * 而这两件的排查方向完全不同。有了它，界面能直接说出停在哪一步。
   */
  step?: string;
  /** step 的写入时刻。停滞判定用它，比 progressAt 更贴切 */
  stepAt?: number;
}

/**
 * 超过这个时长没有任何进度事件，界面就该把这件事实说出来。
 *
 * 45 秒是刻意取的偏大值：进度事件只在**分片边界**产生，一个 4 MB 分片在
 * 2 G 网络或 NAS 磁盘繁忙时要几十秒才确认完，阈值取小了会把正常传输
 * 报成卡住——误报会直接消耗用户对这个界面的信任。
 * 所以这里只陈述「多久没变化」，不断言「坏了」。
 */
export const STALL_ALERT_MS = 30_000;

/**
 * 距离最近一次进度事件过了多久。只在运行时才有意义，所以 `now` 由调用方传
 * （页面的 tick 每秒推一次，纯函数才好单测）。
 *
 * 优先用 `stepAt`：步骤的粒度和推进频率都比字节进度细，
 * 它才是「最近一次确认它还在动」的准确时间点。
 */
export function stalledMsOf(task: TaskItem, now: number): number {
  if (task.state !== 'running') return 0;
  const at = task.stepAt ?? task.progressAt ?? task.startedAt ?? task.createdAt;
  return Math.max(0, now - at);
}

export type QueueEvent =
  /** 列表结构变化（入队、清理、批量重试），UI 应重新读取列表 */
  | { kind: 'bulk' }
  /** 单个任务变化，UI 只需替换这一条 */
  | { kind: 'task'; task: TaskItem };

export type QueueListener = (event: QueueEvent) => void;

export interface QueueOptions {
  concurrency?: number;
  /** 退避参数，测试里可以调小以免等待 */
  backoffBaseMs?: number;
  maxAttempts?: number;
}

export interface QueueStats {
  pending: number;
  running: number;
  done: number;
  failed: number;
  skipped: number;
  canceled: number;
  bytesTotal: number;
  bytesDone: number;
  bytesSent: number;
  /** 秒传与跳过省下的流量 */
  instantSaved: number;
  /**
   * 其中属于「同内容已在 NAS 上、本次不重复保存」的文件数与字节数。
   *
   * 与 instantSaved 是**包含**关系，不是并列：dedup 也算零流量，
   * 但它额外说明了一件事 —— 这些内容 NAS 上连第二份都没有。
   * 概览页要分开说，因为「省了流量」和「没重复存」是两个不同的好处。
   */
  dedupFiles: number;
  dedupBytes: number;
  failedRetryable: number;
}

export type QueueDeps = Omit<UploadDeps, 'signal' | 'onProgress'> & {
  onProgress?: (task: TaskItem) => void;
};

export class TransferQueue {
  private readonly items = new Map<string, TaskItem>();
  private readonly order: string[] = [];
  /** 只跳过已结束的连续前缀。暂停、退避和在途任务仍留在查找范围。 */
  private firstUnfinished = 0;
  private readonly listeners = new Set<QueueListener>();
  private readonly concurrency: number;
  private readonly backoffBaseMs: number;
  private readonly maxAttempts: number;
  /** 上传依赖。显式字段而非参数属性——后者是不可擦除语法，Node 剥离类型时会报错 */
  private readonly deps: QueueDeps;

  private running = 0;
  private pausedFlag = false;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private aborters = new Map<string, AbortController>();
  /** 用户主动取消的文件，重入时不应再被自动跑起来 */
  private canceled = new Set<string>();
  /**
   * 是否已经至少通知过一次。
   * 入队两万个文件时，前几千条的新增都用 bulk 合并成一次通知，
   * 否则「导入相册」这一步会自己把自己卡住。
   */
  private coalescing = false;

  constructor(deps: QueueDeps, options: QueueOptions = {}) {
    this.deps = deps;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.backoffBaseMs = options.backoffBaseMs ?? 800;
    this.maxAttempts = options.maxAttempts ?? MAX_AUTO_RETRY;
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  get size(): number {
    return this.items.size;
  }

  subscribe(fn: QueueListener): () => void {
    this.listeners.add(fn);
    fn({ kind: 'bulk' });
    return () => this.listeners.delete(fn);
  }

  /** Map 按入队顺序迭代。同步读取期间不要增删任务。 */
  values(): IterableIterator<TaskItem> {
    return this.items.values();
  }

  /** 稳定快照，按入队顺序。只在结构性变化后调用 */
  snapshot(): TaskItem[] {
    return Array.from(this.values());
  }

  /**
   * 通知监听器。**单个监听器抛错不能影响其它监听器，也不能冒泡出去。**
   *
   * notifyTask 会在 run() 的 try 之外被调用（任务起跑那一帧），
   * 监听器一旦抛错，就会复刻「任务永久卡在 running」那类故障 ——
   * 症状离原因极远。这里记一条诊断后继续，让问题可见但不扩散。
   */
  private notifyBulk(): void {
    if (this.coalescing) return;
    for (const fn of this.listeners) {
      try {
        fn({ kind: 'bulk' });
      } catch (e) {
        recordDiagError('队列通知', e);
      }
    }
  }

  private notifyTask(task: TaskItem): void {
    if (this.coalescing) return;
    for (const fn of this.listeners) {
      try {
        fn({ kind: 'task', task });
      } catch (e) {
        recordDiagError('队列通知', e);
      }
    }
  }

  static taskId(sourceId: string, key: string): string {
    return `${sourceId}::${key}`;
  }

  /**
   * 入队。同一 (sourceId, file.key) 重复入队只会更新落点，不会产生第二条任务——
   * 否则用户多点几次「开始同步」就会出现同文件并排传三遍。
   */
  enqueue(sourceId: string, file: SourceFile, remotePath: string): TaskItem {
    const id = TransferQueue.taskId(sourceId, file.key);
    const existing = this.items.get(id);

    if (existing) {
      if (existing.state === 'done' || existing.state === 'skipped') return existing;
      // 落点变了要重新来：服务端按 remotePath 记账，改了就必须重新 init
      if (existing.remotePath !== remotePath) {
        this.firstUnfinished = 0;
        existing.remotePath = remotePath;
        existing.state = 'pending';
        existing.done = 0;
        existing.sent = 0;
        existing.attempts = 0;
        existing.nextAttemptAt = undefined;
      }
      this.canceled.delete(id);
      this.notifyTask(existing);
      return existing;
    }

    const task: TaskItem = {
      id,
      file,
      remotePath,
      sourceId,
      state: 'pending',
      done: 0,
      total: file.size,
      sent: 0,
      phase: 'checking',
      phaseDone: 0,
      phaseTotal: file.size,
      step: '已入队，等待开始',
      received: [],
      chunksTotal: 0,
      attempts: 0,
      createdAt: Date.now(),
    };
    this.items.set(id, task);
    this.order.push(id);
    this.notifyBulk();
    return task;
  }

  /** 批量入队，只发一次变更通知 */
  enqueueMany(entries: { sourceId: string; file: SourceFile; remotePath: string }[]): number {
    const before = this.items.size;
    this.coalescing = true;
    try {
      for (const e of entries) this.enqueue(e.sourceId, e.file, e.remotePath);
    } finally {
      this.coalescing = false;
    }
    const added = this.items.size - before;
    if (added) this.notifyBulk();
    return added;
  }

  /** 开始 / 继续 */
  start(): void {
    if (!this.pausedFlag) {
      void this.pump();
      return;
    }
    this.pausedFlag = false;
    this.notifyBulk();
    void this.pump();
  }

  pause(): void {
    this.pausedFlag = true;
    // 中断在传的：分片已落盘的不会丢，服务端位图记着，下次从缺口继续
    for (const [id, ac] of this.aborters) {
      ac.abort();
      // 保留句柄直到 run 的 finally，快速点继续时不能让同一个文件并发跑两次。
      const task = this.items.get(id);
      if (task && task.state === 'running') task.state = 'pending';
    }
    this.clearWake();
    this.notifyBulk();
  }

  /** 取消单个任务。不同于暂停，它不会在下次 start 时被自动捡起来 */
  cancel(id: string): void {
    const task = this.items.get(id);
    if (!task) return;
    this.canceled.add(id);
    const ac = this.aborters.get(id);
    if (ac) {
      ac.abort();
    }
    this.attemptAbortRemote(task);
    task.state = 'canceled';
    task.finishedAt = Date.now();
    task.nextAttemptAt = undefined;
    this.notifyTask(task);
  }

  /**
   * 通知服务端放弃任务，回收分片暂存空间。
   *
   * 失败不重试也不报错：本地已经标成取消，用户的目的达到了。
   * 服务端有自己的过期清理，没必要为一个后台回收动作弹错误提示。
   */
  private attemptAbortRemote(task: TaskItem): void {
    const uploadId = task.uploadId;
    if (!uploadId) return;
    void this.deps.client.abortUpload(uploadId).catch(() => undefined);
  }

  /** 手动重试一条失败任务，重置退避 */
  retry(id: string): boolean {
    const task = this.items.get(id);
    if (!task || task.state === 'running' || task.state === 'done') return false;
    this.canceled.delete(id);
    this.firstUnfinished = 0;
    task.state = 'pending';
    task.attempts = 0;
    task.error = undefined;
    task.errorCode = undefined;
    task.retryable = undefined;
    task.nextAttemptAt = undefined;
    this.notifyTask(task);
    void this.pump();
    return true;
  }

  /** 重试所有失败任务 */
  retryAllFailed(): number {
    let n = 0;
    for (const task of this.items.values()) {
      if (task.state !== 'failed') continue;
      this.canceled.delete(task.id);
      task.state = 'pending';
      task.attempts = 0;
      task.error = undefined;
      task.errorCode = undefined;
      task.retryable = undefined;
      task.nextAttemptAt = undefined;
      n += 1;
    }
    if (n) {
      this.firstUnfinished = 0;
      this.notifyBulk();
      void this.pump();
    }
    return n;
  }

  /** 清掉已完成/已跳过/已取消的，让列表回到「只有待办」的状态 */
  clearFinished(): number {
    let keep = 0;
    for (const id of this.order) {
      const state = this.items.get(id)?.state;
      if (state === 'done' || state === 'skipped' || state === 'canceled') {
        this.items.delete(id);
        this.canceled.delete(id);
      } else this.order[keep++] = id;
    }
    const removed = this.order.length - keep;
    if (!removed) return 0;
    this.order.length = keep;
    this.firstUnfinished = 0;
    this.notifyBulk();
    return removed;
  }

  dispose(): void {
    this.pause();
    this.listeners.clear();
    this.clearWake();
  }

  private clearWake(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  /** 挑下一个可跑的：pending 且退避时间已到 */
  private nextRunnable(now: number): TaskItem | null {
    for (let i = this.firstUnfinished; i < this.order.length; i += 1) {
      const id = this.order[i];
      const task = this.items.get(id);
      if (i === this.firstUnfinished && task?.state !== 'pending' && task?.state !== 'running') {
        this.firstUnfinished += 1;
      }
      if (!task || task.state !== 'pending') continue;
      if (this.canceled.has(id) || this.aborters.has(id)) continue;
      if (task.nextAttemptAt && task.nextAttemptAt > now) continue;
      return task;
    }
    return null;
  }

  /** 最早的一次退避到期时间，用来安排唤醒 */
  private earliestWake(now: number): number | null {
    let best: number | null = null;
    for (const task of this.items.values()) {
      if (task.state !== 'pending' || !task.nextAttemptAt) continue;
      if (task.nextAttemptAt <= now) continue;
      if (best === null || task.nextAttemptAt < best) best = task.nextAttemptAt;
    }
    return best;
  }

  private scheduleWake(): void {
    if (this.wakeTimer || this.pausedFlag) return;
    const at = this.earliestWake(Date.now());
    if (at === null) return;
    const delay = Math.max(20, at - Date.now());
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.pump();
    }, delay);
  }

  /**
   * 调度循环。**永不拒绝** —— 它被 `void` 调用（fire-and-forget）的地方有六处，
   * 漏掉任何一处都会变成 unhandledrejection，而这类异常在真机上完全看不见。
   * 出问题就记一条诊断，让「我的 → 诊断」里能看见，而不是静默。
   */
  private async pump(): Promise<void> {
    try {
      if (this.pausedFlag) return;

      for (;;) {
        if (this.running >= this.concurrency) return;
        const task = this.nextRunnable(Date.now());
        if (!task) {
          this.scheduleWake();
          return;
        }
        this.running += 1;
        // 不 await：让循环继续填满并发位。收尾时再触发下一轮
        void this.run(task)
          // run() 内部已经把业务失败都翻译成 task 状态了；能拒绝到这里，
          // 说明是 run 之外的故障（监听器抛错之类）。接住它，别让它变成
          // unhandledrejection，也别因此让并发位泄漏。
          .catch((e: unknown) => {
            recordDiagError('队列调度', e);
          })
          .finally(() => {
            this.running -= 1;
            void this.pump();
          });
      }
    } catch (e) {
      recordDiagError('队列调度', e);
    }
  }

  private async run(task: TaskItem): Promise<void> {
    if (this.pausedFlag || this.canceled.has(task.id)) return;

    // ⚠️ 这一整段（到 try 为止）**只允许放不可能抛的东西**：纯赋值 + 已加护栏的通知。
    // 原因是这里抛出的异常没人接 —— 它会一路逃到 pump() 的 finally，
    // 而任务还停在上面刚写下的那一帧：running + 「准备开始」，0%、
    // 不报错、不失败、也永远不动。真机上没有任何查看渠道。
    //
    // 这不是假想。App 端（uni-app 的逻辑层）没有 AbortController，
    // 而这里原本在 try **外面** `new` 了一个 —— 症状就是上面描述的那样，
    // 排查时看着像网络问题，实际是 ReferenceError。
    // 现在两件事都做了：句柄创建挪进 try，通知本身也加了护栏。
    // 于是「任务静止且无解释」这个状态在结构上不再可能出现。
    task.state = 'running';
    task.attempts += 1;
    task.startedAt = task.startedAt ?? Date.now();
    // 起跑就算一次「有动静」：否则读第一片慢的时候，界面会立刻喊卡住
    task.progressAt = Date.now();
    task.stepAt = Date.now();
    task.step = '准备开始';
    task.error = undefined;
    task.errorCode = undefined;
    this.notifyTask(task);

    try {
      /**
       * 用 createAborter()，不用 `new AbortController()`。
       * 有原生用原生，没有退最小替身，**永不抛**（见 shared/abort.ts）。
       */
      const ac = createAborter();
      this.aborters.set(task.id, ac);

      const outcome = await uploadFile(task.file, task.remotePath, {
        ...this.deps,
        signal: ac.signal,
        onProgress: (p) => {
          if (ac.signal.aborted) return;
          task.phase = p.phase;
          task.step = p.step;
          task.stepAt = Date.now();
          task.done = p.done;
          task.total = p.total;
          task.sent = p.sent;
          task.phaseDone = p.phaseDone;
          task.phaseTotal = p.phaseTotal;
          task.received = p.received;
          task.chunksTotal = p.chunksTotal;
          if (p.uploadId) task.uploadId = p.uploadId;
          task.progressAt = Date.now();
          this.deps.onProgress?.(task);
          this.notifyTask(task);
        },
      });

      task.outcome = outcome;
      task.done = outcome.size;
      task.total = outcome.size;
      task.sent = outcome.sent;
      task.phase = 'done';
      // dedup 与 skipped 在界面上都表现为「跳过了」——一个字节没发、
      // 目标位置也没多出文件。区别在原因，由 outcome.reason 与 existingPath 表达。
      task.state = outcome.kind === 'skipped' || outcome.kind === 'dedup' ? 'skipped' : 'done';
      task.finishedAt = Date.now();
      task.remotePath = outcome.remotePath;
      // 冲突改名或哈希不符都要让用户知道，不能静默
      if (outcome.hashMismatch) {
        task.state = 'failed';
        task.error = '服务端回算的内容哈希与本地不一致，归档可能已损坏';
        task.errorCode = 'HASH_MISMATCH_LOCAL';
        task.retryable = true;
      }
    } catch (e) {
      const isNas = e instanceof NasError;
      task.error = e instanceof Error ? e.message : String(e);
      task.errorCode = isNas ? e.code : 'LOCAL_ERROR';
      task.retryable = isNas ? e.retryable : true;

      // pause() 也会触发 AbortSignal。暂停后的读取返回时，它仍是待续传任务。
      if (this.canceled.has(task.id)) {
        task.state = 'canceled';
        task.finishedAt = Date.now();
      } else if (this.pausedFlag || this.aborters.get(task.id)?.signal.aborted) {
        task.state = 'pending';
        task.error = undefined;
        task.errorCode = undefined;
        task.attempts = Math.max(0, task.attempts - 1);
      } else if (isNas && e.kind === 'canceled') {
        task.state = 'canceled';
        task.finishedAt = Date.now();
      } else if (task.retryable && task.attempts < (isNas ? e.retryBudget : this.maxAttempts)) {
        task.state = 'pending';
        task.nextAttemptAt = Date.now() + backoffDelay(task.attempts, { baseMs: this.backoffBaseMs });
      } else {
        task.state = 'failed';
        task.finishedAt = Date.now();
      }
      // 落点越界这类配置错误，重试一百次也没用，直接给结论
      if (isNas && (e.kind === 'config' || e.kind === 'auth' || e.kind === 'storage')) {
        task.retryable = false;
        if (task.state === 'pending') task.state = 'failed';
      }
    } finally {
      this.aborters.delete(task.id);
      // 取消后可能已清理、甚至以同一 id 重新入队。旧请求不能覆盖新任务行。
      if (this.items.get(task.id) === task) this.notifyTask(task);
    }
  }

  /**
   * 汇总统计，供概览页使用。
   *
   * 是 O(n) 的，而且调用方（store）会节流到 4 Hz 左右——
   * 两万个任务时每次约 0.1 ms，能接受；但每秒调用几十次就没必要了。
   */
  stats(): QueueStats {
    let pending = 0;
    let running = 0;
    let done = 0;
    let failed = 0;
    let skipped = 0;
    let canceled = 0;
    let bytesTotal = 0;
    let bytesDone = 0;
    let bytesSent = 0;
    let instantSaved = 0;
    let dedupFiles = 0;
    let dedupBytes = 0;
    let failedRetryable = 0;

    for (const t of this.items.values()) {
      bytesTotal += t.total;
      bytesDone += t.done;
      bytesSent += t.sent;
      // 秒传省下的流量：完成了但一个字节都没发出去
      if ((t.state === 'done' || t.state === 'skipped') && t.sent === 0) instantSaved += t.total;
      // 其中「同内容已在 NAS 上、本次不重复保存」的那一份单独记账。
      // 判据取自 outcome 而不是 sent===0 —— 本地记账跳过（skipped）也零流量，
      // 但它根本没跟服务端确认过内容是否重复，混进来会把数字算大。
      if (t.outcome?.kind === 'dedup') {
        dedupFiles += 1;
        dedupBytes += t.total;
      }
      switch (t.state) {
        case 'pending':
          pending += 1;
          break;
        case 'running':
          running += 1;
          break;
        case 'done':
          done += 1;
          break;
        case 'skipped':
          skipped += 1;
          break;
        case 'failed':
          failed += 1;
          if (t.retryable) failedRetryable += 1;
          break;
        case 'canceled':
          canceled += 1;
          break;
        default:
          break;
      }
    }

    return {
      pending, running, done, failed, skipped, canceled,
      bytesTotal, bytesDone, bytesSent,
      instantSaved, dedupFiles, dedupBytes, failedRetryable,
    };
  }
}
