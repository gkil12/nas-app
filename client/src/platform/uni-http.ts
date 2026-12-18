import type { HttpAdapter, HttpRequest, HttpResponse } from '../api/http';

/**
 * uni.request 的调用签名。
 *
 * 刻意不走 `uni.request` 的原生重载：它的 `method` 联合类型里没有 PATCH，
 * 而有 success/fail 回调时它返回 RequestTask、不带回调时返回 Promise，
 * 两个重载会让 TS 在「PATCH + 回调 + 要 abort」这个组合上直接报错。
 * 我们明确知道自己走的是「带回调、要 abort」那一条，所以自己声明形状。
 */
type UniRequestFn = (options: Record<string, unknown>) => { abort(): void };

/**
 * uni.request 适配器 —— App 平台唯一的网络出口。
 *
 * 为什么不能直接用 fetch：uni-app 的 App 端（iOS/Android）没有浏览器 fetch，
 * 网络能力由原生层提供，必须走 uni.request。
 * 而 H5 端 uni.request 内部也是 XHR，所以同一个适配器两端都能用。
 *
 * 两处必须小心的地方：
 *   ① **二进制体**。分片上传要发 1–4 MB 原始字节。uni.request 的 data
 *      传 ArrayBuffer 时，各平台对 content-type 的处理不一致，
 *      所以显式带上 application/octet-stream。
 *   ② **取消**。uni.request 返回 RequestTask 才有 abort()，
 *      必须把它接到 AbortSignal 上，否则用户点「取消」只能等它自己超时。
 */
export function createUniAdapter(): HttpAdapter {
  return {
    name: 'uni.request',
    send(req: HttpRequest): Promise<HttpResponse> {
      return new Promise<HttpResponse>((resolve, reject) => {
        const header: Record<string, string> = { ...(req.headers ?? {}) };
        let data: string | ArrayBuffer | undefined;

        if (req.binary) {
          const raw = req.binary;
          const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          // 同 fetch 适配器：裁成底层缓冲恰好只含这段数据，否则会把多余字节一起发出去
          data =
            view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
              ? (view.buffer as ArrayBuffer)
              : (view.slice().buffer as ArrayBuffer);
          if (!header['content-type'] && !header['Content-Type']) {
            header['content-type'] = 'application/octet-stream';
          }
        } else if (req.body !== undefined) {
          data = req.body;
          if (!header['content-type'] && !header['Content-Type']) {
            header['content-type'] = 'application/json; charset=utf-8';
          }
        }

        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          fn();
        };

        const request = (uni as unknown as { request: UniRequestFn }).request.bind(uni);
        const task = request({
          url: req.url,
          method: req.method,
          header,
          data,
          // 让 uni 不要把响应当 JSON 解析掉：错误响应体常常是 HTML，
          // 被自动解析成对象后就看不到原文了，而原文对排查反代问题至关重要
          dataType: req.responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
          responseType: req.responseType ?? 'text',
          timeout: req.timeoutMs && req.timeoutMs > 0 ? req.timeoutMs : 30_000,
          success: (res: { statusCode?: number; header?: Record<string, string>; data?: unknown }) => {
            const binary = req.responseType === 'arraybuffer' && res.data instanceof ArrayBuffer
              ? res.data
              : undefined;
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                headers: lowerKeys(res.header ?? {}),
                text: binary ? '' : typeof res.data === 'string' ? res.data : stringify(res.data),
                ...(binary ? { binary } : {}),
              }),
            );
          },
          fail: (err: { errMsg?: string }) => {
            const msg = err?.errMsg || '网络请求失败';
            finish(() =>
              reject(
                req.signal?.aborted
                  ? Object.assign(new Error('请求已取消'), { name: 'AbortError' })
                  : new Error(msg),
              ),
            );
          },
        });

        if (req.signal) {
          if (req.signal.aborted) {
            task.abort();
          } else {
            req.signal.addEventListener('abort', () => task.abort(), { once: true });
          }
        }
      });
    },
  };
}

function lowerKeys(input: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) out[k.toLowerCase()] = String(v);
  return out;
}

function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
