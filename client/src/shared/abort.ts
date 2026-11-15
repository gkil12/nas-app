/**
 * AbortController 的可移植封装。
 *
 * **uni-app 的 App 端没有 `AbortController`。** 它的逻辑层不是普通浏览器线程，
 * 全局对象里既没有 `AbortController` 也没有 `AbortSignal` —— 这不是「旧版本不支持」，
 * 是运行时的既定事实（DCloud 官方 FAQ 给的解法就是引 polyfill）。
 *
 * 这个坑的杀伤力不在于「取消功能坏了」，而在于**它抛在 try 外面**：
 * 队列的 `run()` 在进入 try 之前就要拿到一个 AbortController，一旦抛错，
 * 任务会永久停在 `running` + `准备开始` —— 界面上是一个 0%、不报错、不失败、
 * 也永远不动的任务，真机上没有任何查看渠道，用户只能截图来问。
 *
 * 所以这里做三件事：
 *   ① 开机时先**记下**原生到底在不在（诊断页要能说真话，不能因为装了兜底就说有）；
 *   ② `createAborter()`：有原生用原生，没有退最小替身，**永不抛**；
 *   ③ `installAbortControllerPolyfill()`：给全局补一个 —— App 端不只我们的代码
 *      会 `new AbortController()`，第三方库同样会，而那种故障的报错点在别人库里。
 *
 * 说明边界：替身只实现我们与常见调用方真正用到的部分（`signal.aborted`、
 * `signal.reason`、`addEventListener('abort')`、`abort(reason)`）。
 * **不提供 `AbortSignal.timeout()` / `abort()` 静态方法** —— 与其实现得像而其实不一致，
 * 不如让它在缺失时明确报错。超时请走 `uni.request` 的 `timeout` 参数。
 */

export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface AbortLike {
  readonly signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

/** 当前环境有没有原生的 AbortController。注意：装了兜底之后这里会变 true */
export function hasNativeAbortController(): boolean {
  return typeof (globalThis as { AbortController?: unknown }).AbortController === 'function';
}

/**
 * 模块求值那一刻的事实，早于任何兜底安装。
 *
 * 诊断页必须显示**这个**值：如果显示 `hasNativeAbortController()`，
 * 一旦我们装了兜底，界面就会从「❌ 没有」翻成「✅ 有」，
 * 于是「真机到底是什么环境」这条唯一线索被自己抹掉了。
 */
const NATIVE_AT_BOOT = hasNativeAbortController();
let polyfilled = false;

/** 开机时（未装兜底前）是否有原生 AbortController */
export function hadNativeAbortControllerAtBoot(): boolean {
  return NATIVE_AT_BOOT;
}

/** 本次运行是否由我们补上了全局 AbortController */
export function isAbortControllerPolyfilled(): boolean {
  return polyfilled;
}

/**
 * 最小信号。用 class 而不是对象字面量，是因为它同时要能当
 * `globalThis.AbortController` 的返回值用（第三方库会 `new` 它）。
 */
export class MiniAbortSignal implements AbortSignalLike {
  private isAborted = false;
  private abortReason: unknown;
  private readonly listeners = new Set<() => void>();

  get aborted(): boolean {
    return this.isAborted;
  }

  get reason(): unknown {
    return this.abortReason;
  }

  addEventListener(_type: 'abort', listener: () => void, options?: { once?: boolean }): void {
    if (!options?.once) {
      this.listeners.add(listener);
      return;
    }
    // once 要自己实现：监听器必须在触发前先摘掉，否则一次 abort 通知多遍
    const once = (): void => {
      this.listeners.delete(once);
      listener();
    };
    this.listeners.add(once);
  }

  removeEventListener(_type: 'abort', listener: () => void): void {
    this.listeners.delete(listener);
  }

  /** 只应由 MiniAbortController 调用 */
  fire(reason?: unknown): void {
    if (this.isAborted) return;
    this.isAborted = true;
    this.abortReason = reason;
    // 先快照再清空：监听器里再注册新监听，不应该被这一次 abort 波及
    const snapshot = [...this.listeners];
    this.listeners.clear();
    for (const fn of snapshot) {
      try {
        fn();
      } catch {
        /* 某个监听器自己炸掉，不该让「取消」这件事整体失败 */
      }
    }
  }
}

/** 最小控制器。同时充当 `globalThis.AbortController` 的替身 */
export class MiniAbortController implements AbortLike {
  readonly signal: MiniAbortSignal;

  constructor() {
    this.signal = new MiniAbortSignal();
  }

  abort(reason?: unknown): void {
    this.signal.fire(reason);
  }
}

/**
 * 拿一个 AbortController，**永不抛**。
 *
 * 返回类型保持 `AbortController`：下游（fetch 适配器、api/client）用的就是这个类型。
 * 替身只会在 App 端被内核自己消费（uni.request 那条路），形状是兼容的。
 */
export function createAborter(): AbortController {
  const Native = (globalThis as { AbortController?: new () => AbortController }).AbortController;
  if (typeof Native === 'function') {
    try {
      return new Native();
    } catch {
      /* 构造失败也退回替身，绝不把异常抛给调用方 */
    }
  }
  return new MiniAbortController() as unknown as AbortController;
}

/**
 * 给全局补上 AbortController。
 *
 * 返回是否真的装了。已有原生实现时**绝不覆盖** —— 覆盖会让 H5 端也退到我们的替身，
 * 白白丢掉 `AbortSignal.timeout()` 之类的原生能力。
 */
export function installAbortControllerPolyfill(): boolean {
  if (hasNativeAbortController()) return false;
  polyfilled = true;
  (globalThis as { AbortController?: unknown }).AbortController = MiniAbortController;
  return true;
}
