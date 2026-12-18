import { defineStore } from 'pinia';
import { computed, ref, shallowRef, toRaw } from 'vue';
import { TransferQueue, type QueueStats, type TaskItem } from '../core/queue';
import type { SourceAdapter, SourceFile } from '../core/source';
import { createUniSource, HandleRegistry, isBlobKey, type UniHandle } from '../platform/uni-source';
import {
  createEncryptingSource,
  encryptedFileNameOf,
  encryptedSize,
  type EncryptionPlan,
} from '../shared/crypto';
import {
  createMediaSource,
  isAndroid,
  isMediaKey,
  selectMediaBridge,
  type NativeMediaBridge,
} from '../platform/native-media';
import {
  createDirectorySource,
  selectDirectoryBridge,
  type DirectoryBridge,
  type DirHandle,
} from '../platform/native-dir';
import type { SourceStat } from '../core/source';
import { DIR_KEY_PREFIX, dirKeyOf, isDirKey, parseDirKey } from '../shared/dirkey';
import { matchTaskId } from '../shared/taskid';
import { createRateLimiter } from '../shared/throttle';

// 从 shared/dirkey 里再导出一次：页面与其它 store 一直都从 tasks 里引这几个符号，
// 换实现位置不该连带改一圈 import
export { DIR_KEY_PREFIX, dirKeyOf, isDirKey, parseDirKey };
import { resolveRemotePath, type TargetSpec } from '../shared/plan';
import { useConnectionStore } from './connection';
import { useSettingsStore } from './settings';
import { loadDirHandles, saveDirHandles, type PersistedTask } from '../platform/storage';

const EMPTY_STATS: QueueStats = {
  pending: 0,
  running: 0,
  done: 0,
  failed: 0,
  skipped: 0,
  canceled: 0,
  bytesTotal: 0,
  bytesDone: 0,
  bytesSent: 0,
  instantSaved: 0,
  dedupFiles: 0,
  dedupBytes: 0,
  failedRetryable: 0,
};

/**
 * 传输队列的 UI 侧封装。
 *
 * 三个关键点：
 *
 * ① **事件式更新，不是全量刷新**。队列发 `task` 事件时只更新该行变动的字段，
 *    发 `bulk` 时才重建整个数组。两万个待备份文件时这是「能用」与「卡死」的差别。
 *
 * ② **统计数值节流到 4 Hz**。queue.stats() 是 O(n) 的，进度每变一次算一遍没有必要，
 *    而界面上的「已传 / 剩余」本来也看不出 250 ms 的差别。
 *
 * ③ **速度在 store 里算，不在页面里算**。页面切换时组件会被销毁重建，
 *    速度状态放页面里就会归零、重新爬升，用户看到的是「切个标签速度变 0」。
 */
export const useTasksStore = defineStore('tasks', () => {
  const connection = useConnectionStore();
  const settings = useSettingsStore();

  /**
   * 加密计划。
   *
   * `masterKey` 用 getter 而不是每次入队时同步一次值：
   * 解锁/锁定可能发生在任何时刻，而队列是懒创建的、会一直活着。
   * 挂在 getter 上，「现在到底加不加密」永远等于「此刻的设置」，
   * 不会出现「设置里已经关了，队列还在按旧状态加密」这种半截状态。
   */
  const encryption: EncryptionPlan = {
    get masterKey(): Uint8Array | null {
      return settings.cryptoEnabled ? settings.masterKey : null;
    },
    plainSizes: new Map<string, number>(),
  };

  const plainSource = createUniSource();

  /**
   * 原生来源**懒创建**。
   *
   * `selectMediaBridge()` 要读 `plus.os.name`，而 plus 在 App 里是异步注入的——
   * 在 store 初始化那一刻调它，多半拿不到 plus，于是选出一个「不可用」的桥并
   * 永久缓存下来。症状是「功能明明实现了却永远说平台不支持」，而且极难查。
   * 所以桥一定要等**第一次真正要读字节**时再选。
   */
  let mediaBridge: NativeMediaBridge | null = null;
  let mediaSource: SourceAdapter | null = null;
  let dirBridge: DirectoryBridge | null = null;
  /** 已授权的目录句柄，按 handleId 索引。点一次目录选择器就登记一个 */
  const dirHandles = new Map<string, DirHandle>();
  // 冷启动先把上次授权过的目录捞回来：队列里的 `dir:` 任务要靠它才能读字节
  for (const h of loadDirHandles()) dirHandles.set(h.id, { ...h });

  function sourceForMedia(): SourceAdapter {
    if (!mediaSource) {
      mediaBridge = mediaBridge ?? selectMediaBridge();
      mediaSource = createMediaSource(mediaBridge);
    }
    return mediaSource;
  }

  function registerDirHandle(handleId: string, handle: DirHandle): void {
    dirHandles.set(handleId, handle);
    saveDirHandles(dirHandles.values());
  }

  function unregisterDirHandle(handleId: string): void {
    dirHandles.delete(handleId);
    saveDirHandles(dirHandles.values());
  }

  /**
   * 建一个「指向某一个已授权文件」的来源。
   *
   * 这里必须把**完整的 file 传进去**，不能只传 key。
   * SAF 对一部分 provider（网盘类）不给文件大小，`statFile` 会拿不到值；
   * 这时唯一的兜底就是入队时从目录列表读到的 size/mtime。
   * 早先这里传的是 `size: 0, mtime: 0`，兜底等于没有 —— 那些文件会被
   * 报成「源文件已不存在」。
   */
  function sourceForDir(file: SourceFile): SourceAdapter | null {
    const parsed = parseDirKey(file.key);
    if (!parsed) return null;
    const handle = dirHandles.get(parsed.handleId);
    if (!handle) return null;
    dirBridge = dirBridge ?? selectDirectoryBridge();
    return createDirectorySource(dirBridge, handle, [{ file, documentId: parsed.documentId }]);
  }

  function routeFor(file: SourceFile): SourceAdapter {
    if (isMediaKey(file.key)) return sourceForMedia();
    if (isDirKey(file.key)) {
      const s = sourceForDir(file);
      if (s) return s;
    }
    return plainSource;
  }

  /**
   * 按键前缀分发的来源。
   *
   * 上传队列刻意只有**一个** source（这样断点续传、秒传、退避逻辑只写一遍），
   * 而字节可能来自三个完全不同的地方：H5 的 Blob、App 沙盒、系统相册/SAF。
   * 前缀就是那条分界线：`media:` → MediaStore，`dir:` → SAF/文档选择器，其余 → uni。
   */
  const router: SourceAdapter = {
    name: 'router',
    readRange(file: SourceFile, range): Promise<Uint8Array> {
      return routeFor(file).readRange(file, range);
    },
    stat(file: SourceFile): Promise<SourceStat | null> {
      return routeFor(file).stat(file);
    },
  };

  const source = shallowRef<SourceAdapter & { registry: HandleRegistry }>(
    // 加密包在**最外层**：于是相册、目录、普通文件走的是同一条加密路径，
    // 不会有「照片加密了但通讯录没加密」这种漏口
    createEncryptingSource({ ...router, registry: plainSource.registry }, encryption),
  );
  const queue = shallowRef<TransferQueue | null>(null);

  const tasks = ref<TaskItem[]>([]);
  const stats = ref<QueueStats>({ ...EMPTY_STATS });
  const speeds = ref<Record<string, number>>({});
  const active = ref(false);

  const indexById = new Map<string, number>();
  /** 上一次采样点：{ 字节数, 时间戳 }，用于算瞬时速率 */
  const lastSample = new Map<string, { bytes: number; at: number }>();
  let statsTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 「最近见过的任务」墓碑。
   *
   * 详情页是**独立页面**，它的 id 从 URL 里来；而队列页的列表随时可能被清空 /
   * 重建。两者只要错开一帧，详情页就会翻出一句「找不到这条任务」——
   * 而那条任务明明就在用户刚刚点过的列表里。这是最难解释的一类故障：
   * 不是没数据，是数据在另一个时间点。
   *
   * 所以留一份**进程内**的最近任务引用（不落盘、有上限）。存的是队列内部对象，
   * 会被原地改写，所以永远是新鲜的而不是一份冻结的快照。
   */
  const tombstones = new Map<string, TaskItem>();
  const TOMBSTONE_MAX = 200;

  function remember(task: TaskItem): void {
    // Map 的插入顺序就是写入先后，删最旧的那个即可
    if (tombstones.has(task.id)) tombstones.delete(task.id);
    tombstones.set(task.id, task);
    if (tombstones.size > TOMBSTONE_MAX) {
      const oldest = tombstones.keys().next().value;
      if (oldest !== undefined) tombstones.delete(oldest);
    }
  }

  const runningTasks = computed(() => tasks.value.filter((t) => t.state === 'running'));
  const pendingTasks = computed(() => tasks.value.filter((t) => t.state === 'pending'));
  const failedTasks = computed(() => tasks.value.filter((t) => t.state === 'failed'));
  const finishedTasks = computed(
    () => tasks.value.filter((t) => t.state === 'done' || t.state === 'skipped'),
  );

  const overallPercent = computed(() => {
    const s = stats.value;
    if (s.bytesTotal <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((s.bytesDone / s.bytesTotal) * 100)));
  });

  /** 总速率：所有在传任务的瞬时速率之和 */
  const totalSpeed = computed(() => Object.values(speeds.value).reduce((a, b) => a + b, 0));

  const etaSeconds = computed(() => {
    const remaining = stats.value.bytesTotal - stats.value.bytesDone;
    const speed = totalSpeed.value;
    if (speed <= 0 || remaining <= 0) return 0;
    return remaining / speed;
  });

  // 首页只显示五行。按结束时间降序，同毫秒沿用入队顺序。
  const recentIndices = shallowRef<number[]>([]);
  function insertRecent(top: number[], rows: TaskItem[], i: number): void {
    const time = rows[i].finishedAt;
    if (!time) return;
    let pos = 0;
    while (pos < top.length) {
      const j = top[pos];
      const other = rows[j].finishedAt ?? 0;
      if (time > other || (time === other && i < j)) break;
      pos++;
    }
    if (pos >= 5) return;
    top.splice(pos, 0, i);
    if (top.length > 5) top.pop();
  }

  function scanRecent(rows: TaskItem[]): number[] {
    const top: number[] = [];
    for (let i = 0; i < rows.length; i++) insertRecent(top, rows, i);
    return top;
  }

  const recentTasks = computed(() => recentIndices.value.map(i => tasks.value[i]));

  // 按状态变化失效，避免 Vue 为整队每一项建立 state 依赖。
  const stateRevision = ref(0);
  function queuePage(limit: number) {
    void stateRevision.value;
    const rows = tasks.value;
    const raw = toRaw(rows);
    const counts = { active: 0, failed: 0, done: 0 };
    const active: TaskItem[] = [], failed: TaskItem[] = [], done: TaskItem[] = [], running: TaskItem[] = [];
    let canceled = 0;
    for (let i = 0; i < raw.length; i++) {
      const state = raw[i].state;
      if (state === 'pending' || state === 'running') {
        counts.active++;
        if (active.length < limit) active.push(rows[i]);
        if (state === 'running') running.push(rows[i]);
      } else if (state === 'failed') {
        counts.failed++;
        if (failed.length < limit) failed.push(rows[i]);
      } else {
        counts.done++;
        if (done.length < limit) done.push(rows[i]);
        if (state === 'canceled') canceled++;
      }
    }
    return { counts, active, failed, done, running, canceled };
  }

  function rebuildTasks(q: TransferQueue): void {
    indexById.clear();
    const rows: TaskItem[] = [];
    for (const task of q.values()) {
      indexById.set(task.id, rows.length);
      rows.push({ ...task });
    }
    tasks.value = rows;
    recentIndices.value = scanRecent(rows);
  }

  function scheduleStats(): void {
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = null;
      if (queue.value) {
        const next = queue.value.stats();
        stats.value = next;
        // `active` means the scheduler is still working. Clear it once every task
        // is terminal so the queue page does not keep showing a running/paused
        // state after a successful backup has finished.
        if (next.running === 0 && next.pending === 0) active.value = false;
      }
    }, 250);
  }

  function sampleSpeed(task: TaskItem): void {
    if (task.state !== 'running') {
      if (task.id in speeds.value) {
        const next = { ...speeds.value };
        delete next[task.id];
        speeds.value = next;
      }
      lastSample.delete(task.id);
      return;
    }
    const now = Date.now();
    const prev = lastSample.get(task.id);
    if (!prev) {
      lastSample.set(task.id, { bytes: task.sent, at: now });
      return;
    }
    const dt = now - prev.at;
    // 至少要 300 ms 的窗口，否则单个分片到达会造成速率尖刺
    if (dt < 300) return;
    const instant = ((task.sent - prev.bytes) * 1000) / dt;
    lastSample.set(task.id, { bytes: task.sent, at: now });

    // 指数平滑：新值占 35%。瞬时值抖动大，直接展示会让数字跳得没法看
    const old = speeds.value[task.id] ?? instant;
    speeds.value = { ...speeds.value, [task.id]: old * 0.65 + Math.max(0, instant) * 0.35 };
  }

  /** 懒创建队列：必须已有可用 client，否则上传无从谈起 */
  function ensureQueue(): TransferQueue | null {
    if (queue.value) return queue.value;
    const client = connection.client;
    if (!client) return null;

    // 全局带宽限速：kbps → 字节/秒。0 = 不限速。
    const limitKbps = Number(settings.policy.uploadLimitKbps) || 0;
    const rateLimit = limitKbps > 0 ? createRateLimiter(Math.round((limitKbps * 1000) / 8)) : undefined;

    // Android 只跑一个文件、一次原生读取，最多两片在途以覆盖网络等待。
    const android = isAndroid();
    const q = new TransferQueue({
      client,
      source: source.value,
      ledger: settings.ledger,
      deviceId: settings.deviceId,
      deviceName: `${settings.isApp ? '手机' : 'H5'}-${settings.deviceId.slice(-4)}`,
      platform: settings.platformName,
      preferredChunkSize: connection.serverChunkSize,
      chunkConcurrency: android ? 2 : 3,
      serialChunkReads: android,
      rateLimit,
      onProgress: (task) => sampleSpeed(task),
    }, android ? { concurrency: 1 } : {});

    // 原生读取会在一个分片内多次上报。只合并 UI 更新，队列内部保留每个进度点。
    const published = new Map<string, { at: number; phase: TaskItem['phase'] }>();
    q.subscribe((event) => {
      if (event.kind === 'bulk') {
        published.clear();
        rebuildTasks(q);
        scheduleStats();
        return;
      }
      const task = event.task;
      if (task.state === 'running') {
        const now = Date.now();
        const last = published.get(task.id);
        if (last && last.phase === task.phase && now - last.at < 180) return;
        published.set(task.id, { at: now, phase: task.phase });
      } else {
        published.delete(task.id);
        sampleSpeed(task);
      }
      const i = indexById.get(event.task.id);
      if (i === undefined) {
        // 事件先于 bulk 到达（新增任务的首次状态变更），退化为重建
        rebuildTasks(q);
      } else {
        // 保持行引用稳定，纯进度变化无需重新分组全部任务或重排首页最近记录。
        const row = tasks.value[i];
        const before = row.finishedAt;
        const oldState = row.state;
        Object.assign(row, task);
        if (oldState !== row.state) stateRevision.value++;
        if (before !== task.finishedAt) {
          const rows = toRaw(tasks.value);
          const top = recentIndices.value;
          if (before && top.includes(i) && (!task.finishedAt || task.finishedAt < before)) {
            recentIndices.value = scanRecent(rows);
          } else if (task.finishedAt) {
            const next = top.filter(j => j !== i);
            insertRecent(next, rows, i);
            if (next.includes(i)) recentIndices.value = next;
          }
        }
      }
      // 顺带登记墓碑。这里存的是**队列内部那个对象**（会被原地改写），
      // 所以详情页即使晚几步打开，看到的也是最新状态而不是一份冻结的快照。
      remember(event.task);
      scheduleStats();
    });

    queue.value = q;
    stats.value = q.stats();
    return q;
  }

  /**
   * 批量入队。落点在入队时解析并写死——
   * 之后用户改设置不影响已排队任务，避免同一批文件散到两个目录。
   * 这是 PRD 里明确的产品决定，不是实现偷懒。
   */
  function enqueueFiles(sourceId: string, files: SourceFile[], spec: TargetSpec): number {
    const q = ensureQueue();
    if (!q) return 0;
    const prepared = prepareForEncryption(files);
    const entries = prepared.map((file) => ({
      sourceId,
      file,
      remotePath: resolveRemotePath(spec, {
        fileName: file.name,
        albumName: file.albumName ?? sourceId,
        deviceName: `${settings.isApp ? '手机' : 'H5'}-${settings.deviceId.slice(-4)}`,
        takenAt: file.takenAt ?? file.mtime,
      }),
    }));
    const added = q.enqueueMany(entries);
    persistPending();
    return added;
  }

  /**
   * 入队前把「加密」这件事落实到文件名与大小上。
   *
   * 两处都要改，缺一不可：
   *   · **文件名**要加 `.nsn`。NAS 上得能一眼看出哪些是密文，
   *     否则用户会在三年后打开一个 .jpg 然后发现是乱码。
   *   · **大小**要换成密文长度。服务端按它分片、按它校验，
   *     而写入 `plainSizes` 是给读取层对账用的。
   *
   * 明文大小单独存一份，而不是从密文长度反推：反推的公式一旦哪次改了分片大小
   * 就会静默失准，症状是「上传成功但解密失败」，定位成本极高。
   */
  function prepareForEncryption(files: SourceFile[]): SourceFile[] {
    if (!settings.cryptoEnabled || !settings.masterKey) return files;
    return files.map((f) => {
      encryption.plainSizes.set(f.key, f.size);
      return { ...f, name: encryptedFileNameOf(f.name), size: encryptedSize(f.size) };
    });
  }

  function start(): boolean {
    const q = ensureQueue();
    if (!q) return false;
    active.value = true;
    q.start();
    scheduleStats();
    return true;
  }

  function pause(): void {
    queue.value?.pause();
    active.value = false;
    void settings.flush();
  }

  function cancel(id: string): void {
    queue.value?.cancel(id);
    persistPending();
  }

  function retry(id: string): void {
    queue.value?.retry(id);
  }

  function retryAllFailed(): number {
    return queue.value?.retryAllFailed() ?? 0;
  }

  function clearFinished(): number {
    const q = queue.value;
    if (!q) return 0;
    const before = toRaw(tasks.value);
    const n = q.clearFinished();
    if (n && (plainSource.registry.size || encryption.plainSizes.size)) {
      // 同一个文件可在多个来源中排队。仅释放已移除且没有其它任务使用的键。
      const removed = new Set<string>();
      for (const task of before) {
        if (!indexById.has(task.id)) removed.add(task.file.key);
      }
      for (const task of q.values()) removed.delete(task.file.key);
      for (const key of removed) {
        plainSource.registry.delete(key);
        encryption.plainSizes.delete(key);
      }
    }
    persistPending();
    return n;
  }

  /** 上传完成后落账本。批量上传时攒着一起写，别每张照片都写一次 storage */
  async function commit(): Promise<void> {
    await settings.commitLedger();
  }

  /** 把待处理的落盘，冷启动后能接着传 */
  function persistPending(): void {
    const q = queue.value;
    if (!q) return;
    const pending: PersistedTask[] = [];
    for (const { state, sourceId, file, remotePath } of q.values()) {
      if ((state !== 'pending' && state !== 'running') || isBlobKey(file.key)) continue;
      const { key, name, size, mtime, albumName, takenAt } = file;
      pending.push({ sourceId, key, name, size, mtime, albumName, takenAt, remotePath });
    }
    settings.persistQueue(pending);
  }

  /** 冷启动恢复：服务端位图记着已收分片，所以重新入队就等于续传 */
  function restorePending(): number {
    const pending = settings.restoreQueue();
    if (!pending.length) return 0;
    const q = ensureQueue();
    if (!q) return 0;
    // H5 的 Blob 句柄无法跨进程恢复。其余待办一次入队，只建一次索引。
    return q.enqueueMany(pending.filter(p => !isBlobKey(p.key)).map(p => ({
      sourceId: p.sourceId,
      file: { key: p.key, name: p.name, size: p.size, mtime: p.mtime, albumName: p.albumName, takenAt: p.takenAt },
      remotePath: p.remotePath,
    })));
  }

  /** H5 端把 File 对象登记进来，因为 File 无法序列化进 SourceFile.key */
  function registerHandle(key: string, handle: UniHandle): void {
    source.value.registry.register(key, handle);
  }

  /**
   * 宽松查表。
   *
   * `onLoad` 拿到的 query 在 App / 小程序端可能是**未解码**的（H5 由浏览器自动解码），
   * 于是同一个 id 到了这里有两种长相。匹配规则本身是纯函数，放在
   * shared/taskid.ts —— 这段逻辑一旦错就错得毫无声息，必须有断言钉着。
   */
  function taskById(rawId: string): TaskItem | undefined {
    const hit = matchTaskId(tasks.value, rawId);
    if (hit) {
      remember(hit);
      return hit;
    }
    // 队列里已经没有了（被清理，或冷启动还没恢复），退回「最近见过的」
    return matchTaskId([...tombstones.values()], rawId) ?? undefined;
  }

  /** 给失败任务生成一句能指导行动的话 */
  function explain(task: TaskItem): string {
    if (!task.error) return '';
    return task.retryable ? task.error : `${task.error}（这类错误重试无用，请检查配置）`;
  }

  return {
    source,
    queue,
    tasks,
    recentTasks,
    queuePage,
    stats,
    speeds,
    active,
    runningTasks,
    pendingTasks,
    failedTasks,
    finishedTasks,
    overallPercent,
    totalSpeed,
    etaSeconds,
    ensureQueue,
    enqueueFiles,
    start,
    pause,
    cancel,
    retry,
    retryAllFailed,
    clearFinished,
    commit,
    persistPending,
    restorePending,
    registerHandle,
    registerDirHandle,
    unregisterDirHandle,
    mediaBridgeOf: () => (mediaBridge = mediaBridge ?? selectMediaBridge()),
    dirBridgeOf: () => (dirBridge = dirBridge ?? selectDirectoryBridge()),
    taskById,
    explain,
  };
});
