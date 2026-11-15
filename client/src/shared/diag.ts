/**
 * 运行环境诊断。
 *
 * 存在的理由：App 端（uni-app 的逻辑层）缺失的全局对象不止一个 ——
 * 已经踩过的就有 `AbortController`、`crypto.subtle`（`file://` 下不存在）。
 * 这类缺失的共同点是：
 *   · 报错点离症状很远（`new AbortController()` 失败，症状却是「进度 0% 不动」）；
 *   · 真机上没有任何查看渠道 —— release 包没有控制台，用户能提供的只有截图。
 *
 * 所以这里做两件事：
 *   ① 把最近几次未捕获异常留在内存里，诊断页直接看得到；
 *   ② 把「这个环境到底有什么能力」列出来，而不是靠猜。
 *
 * 刻意不落盘：这些是「本次会话的运行环境」，重启后重新采集即可，
 * 写进 storage 只会多一份需要维护的陈旧数据。
 */

import { hadNativeAbortControllerAtBoot, isAbortControllerPolyfilled } from './abort';

export interface DiagError {
  at: number;
  /** 从哪儿捕获的：window.onerror / unhandledrejection */
  source: string;
  message: string;
}

const MAX_KEPT = 5;
const errors: DiagError[] = [];

/** 记一条未捕获异常。同一条反复出现时只保留一份，不刷屏 */
export function recordDiagError(source: string, thrown: unknown): void {
  const message =
    thrown instanceof Error
      ? `${thrown.name}: ${thrown.message}`.trim()
      : String(thrown ?? '(空)').trim();
  const text = message.slice(0, 300) || '(空)';
  if (errors.some((e) => e.source === source && e.message === text)) return;
  errors.unshift({ at: Date.now(), source, message: text });
  if (errors.length > MAX_KEPT) errors.length = MAX_KEPT;
}

/**
 * 只读出快照。
 *
 * 返回副本而不是内部数组：调用方（页面）拿到之后会塞进自己的 ref 再渲染，
 * 直接把可变数组递出去，页面上的「清空」按钮就变成了对诊断模块的远程写操作。
 */
export function diagErrors(): DiagError[] {
  return errors.slice();
}

export function clearDiagErrors(): void {
  errors.length = 0;
}

let installed = false;

/**
 * 挂上全局异常钩子。幂等 —— 多调几次不会重复注册。
 *
 * 用 `globalThis.addEventListener` 而不是 uni API：H5 与 App 端都有 window，
 * 而这里要抓的恰恰是「框架自己都没接住」的那一类异常，链路越短越好。
 */
export function installDiagHooks(): void {
  if (installed) return;
  installed = true;
  const w = globalThis as {
    addEventListener?: (type: string, fn: (event: unknown) => void) => void;
  };
  if (typeof w.addEventListener !== 'function') return;

  w.addEventListener('error', (event) => {
    const e = event as { error?: unknown; message?: string } | undefined;
    recordDiagError('window.onerror', e?.error ?? e?.message ?? event);
  });
  w.addEventListener('unhandledrejection', (event) => {
    const e = event as { reason?: unknown } | undefined;
    recordDiagError('未处理的 Promise 拒绝', e?.reason ?? event);
  });
}

export interface EnvProbe {
  /**
   * **开机时**原生 AbortController 是否存在。
   *
   * 这里刻意不用 `typeof AbortController === 'function'` 现算：启动时我们会给
   * App 端补一个兜底，现算的话界面会从「❌ 没有」翻成「✅ 有」，
   * 把「真机到底是什么环境」这条唯一线索自己抹掉。
   */
  abortController: boolean;
  /** 本次运行是否由我们补上了全局 AbortController */
  abortPolyfilled: boolean;
  /** crypto.getRandomValues：开启加密的前提 */
  randomValues: boolean;
  /** crypto.subtle：只在安全上下文里有，App 端 file:// 下通常为 false */
  subtle: boolean;
  /** 用户代理。它一句话说明了 JS 环境是什么（WebView 内核版本） */
  userAgent: string;
}

const UA_LIMIT = 180;

export function probeEnv(): EnvProbe {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return {
    abortController: hadNativeAbortControllerAtBoot(),
    abortPolyfilled: isAbortControllerPolyfilled(),
    randomValues: typeof c?.getRandomValues === 'function',
    subtle: typeof c?.subtle !== 'undefined',
    userAgent: (nav?.userAgent ?? '未知').slice(0, UA_LIMIT),
  };
}
