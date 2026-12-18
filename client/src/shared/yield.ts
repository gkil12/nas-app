/**
 * 让出到「WebView 有机会渲染一帧」的粒度。
 *
 * 为什么需要它——本项目有两件事会让 JS 线程长时间独占，而且**都是静默的**：
 *
 *   ① **App 端读整块字节是同步过桥**。`plus.android.invoke` / `plus.io` 的调用
 *      在同一线程上同步返回（见 `platform/native-file-read.ts` 的 `readAndroid`），
 *      于是 `await source.readRange(...)` 里那个 await 只是把一个已就绪的值
 *      包成 Promise —— 它让出的是**微任务**，而微任务之间浏览器/WebView 不渲染。
 *
 *   ② **SHA-256 是纯 JS 实现**。`Sha256.update()` 对 1 MB 数据要跑约 1.6 万次
 *      块压缩，整段同步，中途没有任何 await 点。
 *
 * 两者叠加的后果：给一个 4 GB 视频算哈希，界面会**完全冻结**——进度条不动、
 * 取消按钮点不动、连返回手势都迟滞，而且持续到算完为止（按分钟计）。用户唯一
 * 能做的事是杀进程。H5 端因为 `Blob.arrayBuffer()` 是真异步，反而没这个问题；
 * 所以这是一个**只在 App 上出现、且只在大文件上出现**的缺陷。
 *
 * 修法不是在 core 里引 Worker —— uni-app 逻辑层的 Worker 支持不可依赖，而
 * `core/` 与 `shared/` 又不得 import 任何 uni API。可靠的做法是：在分片之间
 * **主动让出一次宏任务**。浏览器保证在宏任务之间处理渲染，所以只要让出，
 * 画面就有机会刷新。
 */

/**
 * 两次让出之间的最小间隔（毫秒）。
 *
 * 刻意不「每片都让」：`setTimeout` 有最小延迟（本机实测约 1~4 ms），
 * 4 GB 文件按 1 MB 分片是 4096 片，每片付一次就是**十几秒的净开销**——
 * 那比卡顿更不可接受。
 *
 * 取 50 ms：几片的小文件几乎不付代价；大文件大约每 1~2 片让出一次，
 * 单片造成的阻塞上限 ≈「读一片 + 算一片哈希」（几十毫秒），观感从
 * 「死住」变成「略掉帧」。
 */
export const YIELD_INTERVAL_MS = 50;

export interface Yielder {
  /**
   * 距上次让出达到间隔就让出一次宏任务并返回 true；否则立刻返回 false。
   *
   * `now` 可注入，是为了让「间隔判定」这段纯逻辑能在 Node 里被钉住，
   * 不必真的等 50 ms（同 `ScrollPerfGate` 的做法）。
   *
   * **永不抛、永不拒绝**：`setTimeout` 不会失败。这一点是硬要求——调用点
   * 在哈希热路径上，周围没有 try 接异常，抛出去会变成「任务静止且无解释」。
   */
  maybeYield(now?: number): Promise<boolean>;
}

export function createYielder(intervalMs: number = YIELD_INTERVAL_MS): Yielder {
  // 0 而不是 Date.now()：首次调用必定让出一次。
  // 大文件的第一片往往就是最重的（可能伴随原生读的初始化），先让一次更稳；
  // 代价只有一次 setTimeout。
  let last = 0;
  return {
    async maybeYield(now: number = Date.now()): Promise<boolean> {
      if (now - last < intervalMs) return false;
      last = now;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      return true;
    },
  };
}
