/**
 * 回调式 API 的超时围栏。
 *
 * ## 为什么必须有这一层
 *
 * 这个项目里读字节的入口几乎全是**回调式**的：
 *   · `plus.io.resolveLocalFileSystemURL(path, ok, fail)`
 *   · `FileReader.readAsArrayBuffer` 的 `onload` / `onerror`
 *   · `entry.getMetadata(ok, fail)`、`reader.readEntries(ok, fail)`
 *   · `plus.android` 反射出来的 `openInputStream` / `read`
 *
 * 它们的共同问题是：**成功有回调、失败有回调、但不保证任何一个会被调用**。
 * plus 的 File 是原生实现的伪 Blob，WebView 的 FileReader 对它支持并不总是完整；
 * 某些 ROM 上 `readAsArrayBuffer` 既不触发 `onload` 也不触发 `onerror`。
 *
 * 一旦某个回调不触发，包出来的 Promise 就**永久 pending**。到用户眼里，
 * 这就是「传输没反应」：进度条停在 0%、不报错、不失败、不重试，也没有任何提示。
 * 这类故障最难查，因为它连一条错误日志都不产生。
 *
 * 所以规则很简单：**凡是等外部回调的地方，一律套上超时**。
 * 超时不是「失败」，而是把「没有消息」翻译成「一条可行动的消息」——
 * 从「永远转圈」变成「20 秒后报错并自动重试」，从不可诊断变成可诊断。
 */

/**
 * 单次本地读取的超时预算。
 *
 * 20 秒是刻意选的：手机上读 4 MB 分片（SAF / MediaStore）正常在 1 秒内完成，
 * 慢的也在几秒。20 秒还没消息基本可以判定回调丢了。
 * 太长会让用户干等，太短会在低端机 + 大文件上误判。
 */
export const IO_TIMEOUT_MS = 20_000;

/** 列目录可能涉及几百个 entry 的元数据，给宽一点 */
export const BROWSE_TIMEOUT_MS = 40_000;

export class TimeoutError extends Error {
  /** 与 NasErrorCode 对齐的本地错误码，供 retry.ts 分类 */
  readonly code = 'IO_TIMEOUT';
  readonly what: string;
  readonly timeoutMs: number;

  constructor(what: string, timeoutMs: number) {
    super(`${what}超过 ${Math.round(timeoutMs / 1000)} 秒没有响应`);
    this.name = 'TimeoutError';
    this.what = what;
    this.timeoutMs = timeoutMs;
  }
}

export function isTimeoutError(e: unknown): e is TimeoutError {
  return e instanceof TimeoutError || (e as { code?: string } | null)?.code === 'IO_TIMEOUT';
}

export interface TimeoutOptions {
  /**
   * 超时的瞬间调用一次，用来释放原生资源（关闭流、abort 请求）。
   * 清理本身抛错不影响超时错误的抛出——用户需要知道的是「超时了」，
   * 而不是「清理也失败了」。
   */
  onTimeout?: () => void;
}

/**
 * 给一个 Promise 套上超时。
 *
 * 超时之后原 Promise 仍然可能后来才 settle，这里刻意丢弃它的结果：
 * 一个已经被判超时的读，晚到的字节没有意义，只会让状态机更难推理。
 */
export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  what: string,
  options: TimeoutOptions = {},
): Promise<T> {
  if (!(ms > 0)) return work;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        options.onTimeout?.();
      } catch {
        /* 清理失败不应盖掉超时本身 */
      }
      reject(new TimeoutError(what, ms));
    }, ms);

    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * 把「接受 (ok, fail) 两个回调」的 API 直接包成带超时的 Promise。
 *
 * 用回调形式而不是先包成 Promise 再套 withTimeout，是因为 plus.io 的很多接口
 * 只有在传了回调时才真正开始工作，多一层包装反而容易写出「既没传 fail 也没清理」的版本。
 */
export function callbackWithTimeout<T>(
  start: (ok: (value: T) => void, fail: (err: unknown) => void) => void,
  ms: number,
  what: string,
  options: TimeoutOptions = {},
): Promise<T> {
  let settled = false;
  const promise = new Promise<T>((resolve, reject) => {
    try {
      start(
        (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err instanceof Error ? err : new Error(describeCallbackError(err, what)));
        },
      );
    } catch (e) {
      if (settled) return;
      settled = true;
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
  // 超时后把 settled 置位，让随后姗姗来迟的回调变成空操作
  return withTimeout(promise, ms, what, {
    onTimeout: () => {
      settled = true;
      options.onTimeout?.();
    },
  });
}

/**
 * HTML5+ 的失败回调给的不是 Error，多半是 `{ code, message }` 或一个裸字符串。
 * 直接 String(err) 会得到 `[object Object]`，白白丢掉唯一有用的信息。
 */
export function describeCallbackError(err: unknown, what: string): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string' && err) return `${what}失败：${err}`;
  if (err && typeof err === 'object') {
    const o = err as { message?: unknown; code?: unknown };
    const msg = typeof o.message === 'string' ? o.message : '';
    const code = o.code === undefined ? '' : String(o.code);
    if (msg || code) return `${what}失败：${msg || '错误码 ' + code}`;
  }
  return `${what}失败`;
}
