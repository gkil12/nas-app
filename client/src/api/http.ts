/**
 * HTTP 适配层 —— 让传输内核与平台解耦。
 *
 * 客户端有两种运行环境，网络 API 完全不同：
 *   H5 / 开发调试 → 用标准 fetch
 *   App（iOS/Android）→ 只能用 uni.request，fetch 不可用
 *
 * 所以这里只定义接口，实现放在 src/platform/。
 * 好处是 src/api 与 src/core 可以完全不 import 任何 uni API，
 * 从而能在 Node 里直接对着真服务端跑端到端验收——这是本项目的验证策略。
 *
 * 另一个必须抽象掉的东西是「二进制请求体」：分片上传要发 4 MB 的原始字节，
 * fetch 用 body，uni.request 用 data + ArrayBuffer，两者写法不兼容。
 */

import { createAborter } from '../shared/abort';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** 二进制请求体。分片上传专用 */
export type BinaryBody = ArrayBuffer | Uint8Array;

export interface HttpRequest {
  method: HttpMethod;
  /** 完整 URL，已含 baseUrl 与 query */
  url: string;
  headers?: Record<string, string>;
  /** JSON 请求体（字符串）。与 binary 互斥 */
  body?: string;
  /** 原始字节请求体。与 body 互斥 */
  binary?: BinaryBody;
  timeoutMs?: number;
  /** 图片等媒体响应使用二进制，避免文本解码损坏内容 */
  responseType?: 'text' | 'arraybuffer';
  /** 主动取消（用户按「取消」或切换网络时用） */
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  /** 响应头，双地址探测时会读 server 头做诊断 */
  headers: Record<string, string>;
  /** 响应文本。uni.request 在 App 上已经把 body 解析好了，这里做适配 */
  text: string;
  binary?: ArrayBuffer;
}

export interface HttpAdapter {
  /** 适配器名字，出现在诊断日志里 */
  readonly name: string;
  send(req: HttpRequest): Promise<HttpResponse>;
}

/** 拼接 query，跳过 undefined */
export function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * 用户没写协议时补哪个。
 *
 * 判断依据是「这条地址最可能长什么样」，不是「哪个更安全」：
 * - 局域网 IP / localhost / .local：NAS 出厂就是明文 8686，补 http 才能连上；
 * - 域名：公网那侧几乎都挂在 443/8443 的反向代理上，补 http 会被 301 到 https
 *   （App 里 fetch 跟随重定向没问题，但证书与 HSTS 的语义会乱），补 https 才正常；
 * - 显式写了非标端口（如 `nas.example.com:8686`）：多半是直连明文服务，补 http。
 *
 * 这条规则只影响「用户偷懒不写协议」的情况；写了 `https://` 就永远尊重用户。
 */
export function inferScheme(input: string): 'http' | 'https' {
  const raw = String(input ?? '').trim();
  if (!raw) return 'http';
  const match = /^([^/:?#]+)(?::(\d+))?/.exec(raw);
  const host = match?.[1] ?? '';
  const port = match?.[2] ? Number(match[2]) : null;
  if (!host) return 'http';
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[') || /^localhost$/i.test(host);
  if (isIp || /\.local$/i.test(host)) return 'http';
  if (port === null || port === 443 || port === 8443) return 'https';
  return 'http';
}

/** 去掉末尾斜杠，避免拼出 `//api/v1/ping`；没写协议时按 {@link inferScheme} 推断 */
export function normalizeBaseUrl(input: string): string {
  let url = String(input ?? '').trim();
  if (!url) throw new Error('地址不能为空');
  if (!/^https?:\/\//i.test(url)) url = `${inferScheme(url)}://${url}`;
  return url.replace(/\/+$/, '');
}

/**
 * H5 与 Node 环境的 fetch 适配器。
 * 这个适配器让「同一套传输内核」既能在浏览器里跑，也能在测试里直接对服务端跑。
 */
export function createFetchAdapter(fetchImpl: typeof fetch = globalThis.fetch): HttpAdapter {
  return {
    name: 'fetch',
    async send(req) {
      // 不用 new AbortController()：App 端没有这个全局对象（见 shared/abort.ts）。
      // fetch 适配器只在 H5 / Node 用，那时原生一定在，但这里保持与内核一致的写法，
      // 免得「同一个坑在两处各修一遍、改一处漏一处」。
      const controller = createAborter();
      const timer =
        req.timeoutMs && req.timeoutMs > 0
          ? setTimeout(() => controller.abort(new Error(`请求超时（${req.timeoutMs}ms）`)), req.timeoutMs)
          : null;

      // 外部取消要能传导到 fetch，否则用户点了取消还继续跑
      const onAbort = () => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        const headers: Record<string, string> = { ...(req.headers ?? {}) };
        let body: BodyInit | undefined;

        if (req.binary) {
          // Uint8Array 的 buffer 可能比视图大（slice 出来的子视图），
          // 直接发 .buffer 会把多余字节一起发出去，服务端按长度校验就会拒收。
          // 所以先裁成「底层缓冲恰好只包含这段数据」的形式。
          const raw = req.binary;
          const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          const exact =
            view.byteOffset === 0 && view.byteLength === view.buffer.byteLength ? view : view.slice();
          body = exact.buffer as ArrayBuffer;
          if (!headers['content-type'] && !headers['Content-Type']) {
            headers['content-type'] = 'application/octet-stream';
          }
        } else if (req.body !== undefined) {
          body = req.body;
          if (!headers['content-type'] && !headers['Content-Type']) {
            headers['content-type'] = 'application/json; charset=utf-8';
          }
        }

        const res = await fetchImpl(req.url, {
          method: req.method,
          headers,
          body,
          signal: controller.signal,
        });

        const outHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          outHeaders[k.toLowerCase()] = v;
        });

        if (req.responseType === 'arraybuffer') {
          return { status: res.status, headers: outHeaders, text: '', binary: await res.arrayBuffer() };
        }
        return { status: res.status, headers: outHeaders, text: await res.text() };
      } finally {
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
