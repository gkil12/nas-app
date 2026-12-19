/**
 * 启动闸门：把「`App.vue` 的启动序列跑完了」做成一个显式信号。
 *
 * 起因是一个真事故：H5 刷新后页面永久停在「请先连接 NAS」，只能手点重试。
 * 冷启动时 `onLaunch` 是一串异步（读配置 → 恢复会话 → 恢复连接 → 探测 NAS
 * → 拉家庭配置），而页面的 `onShow` 几乎必然跑在这一串**前面**，那一刻
 * `session.authClient` 还是 null。
 *
 * 问题不在于「读到了 null」，而在于**这一眼就是终审**：页面不会在连接成功之后
 * 被叫回来重跑，于是那句「没连上」永远留在屏幕上 —— 它说的事情在下一次渲染时
 * 早就不成立了。
 *
 * 所以页面读 `authClient` 之前先等这道门。门开 = 启动序列已结束，此后
 * 「有没有客户端」才是可信的结论（没有就是真的没连上，该显示连接指引）。
 *
 * 为什么放在 `core/` 而不是写进 store：store 里大半字段依赖 Pinia 与平台存储，
 * 而这段状态机的所有分支（超时、幂等、多个等待者）都值得被单测直接打，
 * 不该为了测它去搭一整套 uni 环境。
 */

/**
 * 等待上限。
 *
 * 不是「多久连上算正常」，而是「多久之后不能再让用户干等」：探测本身每次
 * 4 秒超时（见 `core/linkLayer.ts` 的 `probeTimeoutMs`），加上一轮配置拉取，
 * 12 秒已经足够宽。真超过这个数，说明启动链自己卡住了 —— 那时让页面显示
 * 一句可重试的提示，比一个永远转不出来的「正在读取…」有价值。
 */
export const READY_TIMEOUT_MS = 12_000;

export type ReadyWait = 'open' | 'timeout';

export interface ReadyGate {
  /** 门开了没有（同步读，给模板与 `if` 用） */
  readonly isOpen: boolean;
  /** 放行。幂等：重复调用返回 false */
  open(): boolean;
  /** 在门最终打开时通知一次；已打开时排到微任务执行。返回取消订阅函数。 */
  onOpen(listener: () => void): () => void;
  /** 等放行。超时返回 'timeout'，不抛错 —— 超时是预期内的分支，不是异常 */
  wait(timeoutMs?: number): Promise<ReadyWait>;
}

export function createReadyGate(): ReadyGate {
  let isOpen = false;
  /**
   * 多个等待者支持到「不只有一个」就够了：切标签页用 `reLaunch`，同时只会有一个
   * 主页面活着；但启动期若有全局组件也在等，单变量会漏掉其中一个 —— 漏掉的那个
   * 就是下一个「转不出来的页面」。
   */
  const waiters = new Set<() => void>();
  const openListeners = new Set<() => void>();

  return {
    get isOpen() {
      return isOpen;
    },

    open() {
      if (isOpen) return false;
      isOpen = true;
      const pending = [...waiters];
      waiters.clear();
      for (const release of pending) release();
      const listeners = [...openListeners];
      openListeners.clear();
      for (const listener of listeners) listener();
      return true;
    },

    onOpen(listener) {
      if (isOpen) {
        let cancelled = false;
        // Promise 的微任务在旧 App WebView 上也可用，不额外依赖 queueMicrotask。
        void Promise.resolve().then(() => {
          if (!cancelled) listener();
        });
        return () => { cancelled = true; };
      }
      openListeners.add(listener);
      return () => openListeners.delete(listener);
    },

    async wait(timeoutMs = READY_TIMEOUT_MS) {
      if (isOpen) return 'open';
      // 0 / 负数 / NaN = 不等，直接按超时处理。让「不等待」有一个明确定义，
      // 免得调用方写 `wait(0)` 却意外挂到默认上限上
      if (!(timeoutMs > 0)) return 'timeout';

      let timer: ReturnType<typeof setTimeout> | null = null;
      // 用一个格子持有放行函数，是为了**超时后能把自己从等待者里摘掉**：
      // 不摘的话，每次超时都在 set 里留一个已经 settle 过的回调，
      // 门开时会把它们再跑一遍（无害但白做功），而且这个集合只增不减
      const slot: { release?: () => void } = {};
      try {
        const released = new Promise<ReadyWait>((resolve) => {
          slot.release = () => resolve('open');
          waiters.add(slot.release);
        });
        const expired = new Promise<ReadyWait>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        });
        return await Promise.race([released, expired]);
      } finally {
        if (timer) clearTimeout(timer);
        if (slot.release) waiters.delete(slot.release);
      }
    },
  };
}

/**
 * 全应用共用的那一道门。
 *
 * 放在模块顶层而不是塞进 store：开门的只有 `App.vue`，等门的是所有页面。
 * 两边若各自 `createReadyGate()`，会得到两个互不相干的门 —— 页面等的那个永远不开，
 * 故障看起来跟没修一样。单例是这个设计里唯一不能选错的一点。
 *
 * 测试需要一扇干净的门时用 `createReadyGate()` 另造一个，不要动这个实例。
 */
export const startupGate: ReadyGate = createReadyGate();
