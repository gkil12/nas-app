import { createWriteStream } from 'node:fs';

/** 统一的业务错误：带 HTTP 状态码 + 机器可读 code，客户端据此分类重试 */
export class HttpError extends Error {
  constructor(status, message, code = 'ERROR') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

/** 读 JSON 请求体，超过上限直接拒绝，避免被大 body 打爆内存 */
export async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, `请求体超过 ${limit} 字节上限`, 'BODY_TOO_LARGE');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON', 'BAD_JSON');
  }
}

/**
 * 把请求流直接落到文件，边写边计数。
 * 分片可能有几百 MB，不能整块缓进内存，所以走流式。
 * 返回实际写入字节数；超限则中断并抛错。
 */
export function pipeToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(destPath);
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      out.destroy();
      reject(err);
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) fail(new HttpError(413, `分片超过 ${maxBytes} 字节上限`, 'CHUNK_TOO_LARGE'));
    });
    req.on('aborted', () => fail(new HttpError(400, '客户端中断了上传', 'CLIENT_ABORTED')));
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (done) return;
      done = true;
      resolve(size);
    });
    req.pipe(out);
  });
}

/** 极简路由：/api/v1/uploads/:id/chunks/:n → 正则 + 参数表 */
export function compile(pattern) {
  const names = [];
  const source = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 参数名允许数字（:sha256 这种），否则会把尾部数字当字面量拼进正则导致静默失配
    .replace(/\\?:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
      names.push(name);
      return '([^/]+)';
    });
  return { re: new RegExp('^' + source + '$'), names };
}

export function createRouter() {
  const routes = [];
  const byMethod = new Map();
  const exact = new Map();

  const add = (method, pattern, handler) => {
    const route = { method, ...compile(pattern), handler, pattern };
    routes.push(route);
    let bucket = byMethod.get(method);
    if (!bucket) byMethod.set(method, (bucket = []));
    route.index = bucket.length;
    bucket.push(route);
    // 无参数的路由可以直接按「方法+原样路径」查表，避免每个请求遍历全部路由并跑正则。
    // 只记录最早的静态路由；同 (method,path) 重复注册时保持旧的「先注册先赢」语义。
    if (route.names.length === 0) {
      const key = method + '\0' + pattern;
      if (!exact.has(key)) exact.set(key, route);
    }
  };

  return {
    add,
    match(method, pathname) {
      // 静态路由 O(1) 命中。为了保持原先「按注册顺序第一条匹配」的语义，先检查
      // 这条静态路由之前注册的参数路由（通常没有）；之后才直接返回静态路由。
      const hit = exact.get(method + '\0' + pathname);
      if (hit) {
        const bucket = byMethod.get(method);
        for (let i = 0; i < hit.index; i++) {
          const r = bucket[i];
          if (r.names.length === 0) continue;
          const m = r.re.exec(pathname);
          if (!m) continue;
          const params = {};
          r.names.forEach((n, j) => (params[n] = decodeURIComponent(m[j + 1])));
          return { handler: r.handler, params };
        }
        return { handler: hit.handler, params: {} };
      }
      const bucket = byMethod.get(method);
      if (!bucket) return null;
      for (const r of bucket) {
        if (r.names.length === 0) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = {};
        r.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
        return { handler: r.handler, params };
      }
      return null;
    },
    allowed(pathname) {
      return routes.filter((r) => r.re.test(pathname)).map((r) => r.method);
    },
  };
}

export const int = (v, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${name} 必须是非负整数`, 'BAD_PARAM');
  return n;
};
