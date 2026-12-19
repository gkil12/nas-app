import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, json } from '../http.js';
import { contentTypeOf, issueLink, verifyLink, resolveReadable } from '../media-link.js';

/**
 * 媒体播放直链（签名）。
 *
 * 两条路由，职责刻意分开：
 *   `GET /api/v1/media/ticket`  要令牌，签发一条 5 分钟有效的直链
 *   `GET /api/v1/media/open`    只认签名（`index.js` 在鉴权前就放行），流式吐文件
 *
 * 为什么 `ticket` 用 GET 而不是 POST：`enforceScope` 对 GET 一律放行、对
 * POST 会把 `read` 级令牌挡掉。签发一条只读链接是**读**（幂等、无副作用），
 * 写成 POST 会让「只读令牌的播放器」拿到一条与播放毫无关系的报错
 * （「这把令牌只有只读权限，不能上传、删除或修改」）。`photos.js` 的搜索接口
 * 为同一个原因改过 GET。
 *
 * 为什么 `open` 不从照片引擎取：引擎只索引照片与视频，音频不在它的库里；
 * 而且引擎转发不支持 Range，视频跳转与 iOS 播放都会因此失败。
 * 直接读磁盘 + 自己实现 Range，两类媒体一条路走通。
 */

/** Range 头解析。只认单段；多段请求按整文件返回（浏览器从不给媒体发多段） */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;

  let start;
  let end;
  if (rawStart === '') {
    // `bytes=-500` 是「最后 500 字节」，不是「从 0 到 500」
    const tail = Number(rawEnd);
    if (!Number.isFinite(tail) || tail <= 0) return { invalid: true };
    start = Math.max(0, size - tail);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { invalid: true };
  if (start > end || start >= size) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

/**
 * 下载时的文件名。
 *
 * 三件事必须同时做对，否则就是「看着能下、下下来是乱码」：
 *   ① 去掉 CR/LF、把 `"` `\` `;` 换成下划线 —— 文件名是用户起的，它会被原样
 *      拼进一个响应头，一个换行就能伪造出第二个头（头注入）；
 *   ② `filename*`（RFC 5987）承载 UTF-8 原名，中文名才不乱码；
 *   ③ 同时给 ASCII 的 `filename` 回退 —— 老 Android WebView 与部分下载管理器
 *      只认这个，没有它文件名会变成一整串百分号。
 *
 * ASCII 回退**保留扩展名**（`.` 本身是 ASCII），所以「项目合同.pdf」退化成
 * 「____.pdf」而不是「____」—— 下载器靠扩展名决定用什么打开，丢了就白下。
 */
function attachmentOf(abs) {
  const raw = path.basename(abs);
  const safe = raw.replace(/[\r\n]/g, '').replace(/["\\;]/g, '_') || 'download';
  // ext-value 里 `'` `(` `)` `*` 有特殊含义（是两个单引号分隔的三段式），必须转义
  const starred = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${starred}`;
}

/**
 * `download` 只换响应头，不换权限 —— 能播就能下。
 *
 * 之所以让下载复用播放直链而不是新开一条路由：两者要判的东西完全一样
 * （签名、身份、成员目录、路径穿越、Range）。第二份实现不会更安全，
 * 只会在下一次改判据时漏掉其中一份。
 *
 * **支持 HEAD**：只回头、不读盘。
 *
 * 这条是后来补的，补的过程记在这里，免得下一个人再踩一遍：
 * `router.match` 是精确比对的（HEAD 匹配不到 GET 路由），`index.js` 的签名例外
 * 原先也只认 `=== 'GET'` —— 要贯通得**同时**改三处（路由注册、签名例外、
 * 这里不读文件）。三处缺一处，表现都只是「401/405」这种看不出原因的失败。
 *
 * 用处：iOS 的 AVPlayer 在放远端媒体前常先发 HEAD 探长度与 Range 支持；
 * 客户端冷启动续听也用它确认「这个文件还在不在」，比拉一个字节便宜得多。
 */
/**
 * `If-Range` 判定：客户端续传时用来确认「还是不是同一个文件」。
 *
 * 没有它，断点续传有一个很难看懂的坏结局：下载到一半，文件在 NAS 上被同名替换，
 * 客户端接着从第 N 字节续 —— 前后两段来自不同的两代内容，拼出来的文件大小正确、
 * 打不开，而所有日志都显示 206。
 *
 * ETag 由「长度 + 修改时间」组成：**同名替换必然改变它**（内容变了 mtime 一定变），
 * 不需要读盘算哈希。日期形式的 `If-Range`（部分老下载器只发这个）按 `Last-Modified`
 * 比对，精确到秒 —— HTTP 的日期本来就只有秒。
 */
function ifRangeMatches(header, etag, st) {
  const value = String(header ?? '').trim();
  if (!value) return true; // 没发就是「不挑版本」，按普通 Range 处理
  if (value.startsWith('"') || value.startsWith('W/')) return value.replace(/^W\//, '') === etag;
  const when = Date.parse(value);
  if (!Number.isFinite(when)) return false;
  return Math.floor(st.mtimeMs / 1000) === Math.floor(when / 1000);
}

async function sendFile(req, res, abs, download = false) {
  const headOnly = req.method === 'HEAD';
  const st = await fsp.stat(abs).catch(() => null);
  // 目录也「存在」，但拿目录去 createReadStream 会抛 EISDIR，报错会变成 500。
  // 统一按 404 处理：对这个入口来说，非普通文件就等于不存在。
  if (!st || !st.isFile()) throw new HttpError(404, '找不到这个文件', 'NOT_FOUND');
  const size = st.size;
  const type = contentTypeOf(abs);
  const etag = `"${size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const lastModified = new Date(Math.floor(st.mtimeMs / 1000) * 1000).toUTCString();

  const base = {
    'content-type': type,
    'accept-ranges': 'bytes',
    // 短缓存：同一个 URL 只活 5 分钟，再长也没意义；但 60 秒内换页回来
    // 不必重新拉一遍首帧
    'cache-control': 'private, max-age=60',
    // 媒体内容不进任何共享缓存
    vary: 'authorization',
    // 续传要靠它判断「还是不是同一个文件」（见 ifRangeMatches）
    etag,
    'last-modified': lastModified,
    // 没有这一条，跨源点链接只会「导航到这个文件」，在浏览器地址栏里
    // 直接播放/显示，同时把整个 App 页面顶掉。attachment 才让浏览器
    // 走下载器、留在原地。
    ...(download ? { 'content-disposition': attachmentOf(abs) } : {}),
  };

  const parsedRange = parseRange(req.headers.range, size);
  if (parsedRange?.invalid) {
    res.writeHead(416, { ...base, 'content-range': `bytes */${size}` });
    return res.end();
  }
  // If-Range 不匹配 → 按整文件回 200（RFC 9110：忽略 Range，而不是回 416）。
  // 客户端拿到 200 会从头重下，这比拼出两代字节正确得多。
  const range = parsedRange && !ifRangeMatches(req.headers['if-range'], etag, st) ? null : parsedRange;

  if (!range) {
    res.writeHead(200, { ...base, 'content-length': String(size) });
    // HEAD 到这里就结束：长度已经写在头里，读流一个字节都不该开
    if (headOnly) return res.end();
    const stream = fs.createReadStream(abs);
    // 客户端提前断开（拖进度条、切走页面）必须把读流停掉，
    // 否则一个「看着已经关掉」的播放器还在后台读整部片子
    res.on('close', () => stream.destroy());
    stream.on('error', () => {
      try {
        res.destroy();
      } catch {}
    });
    return stream.pipe(res);
  }

  const { start, end } = range;
  res.writeHead(206, {
    ...base,
    'content-range': `bytes ${start}-${end}/${size}`,
    'content-length': String(end - start + 1),
  });
  if (headOnly) return res.end();
  const stream = fs.createReadStream(abs, { start, end });
  res.on('close', () => stream.destroy());
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {}
  });
  return stream.pipe(res);
}

export function register(router) {
  /**
   * 签发播放直链。
   *
   * 这里**先 stat 一次**，而不是把「文件存在吗」留到 open 再判：
   * 客户端要在点开播放器的瞬间就知道「这个文件放不了」，而不是等
   * `<video>` 拿到 404 之后显示一个黑框。
   */
  router.add('GET', '/api/v1/media/ticket', async (req, res, p, ctx) => {
    const virtual = ctx.query.get('path');
    if (!virtual) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    const resolved = await resolveReadable(ctx.principal, virtual);
    const st = await fsp.stat(resolved.abs).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, '找不到这个文件', 'NOT_FOUND');
    const link = issueLink(ctx.principal, resolved.virtual);
    json(res, 200, {
      ok: true,
      path: resolved.virtual,
      url: `/api/v1/media/open?${link.query}`,
      expiresAt: link.expiresAt,
      ttlMs: link.ttlMs,
      size: st.size,
      contentType: contentTypeOf(resolved.abs),
    });
  });

  /** 真正的字节流。只认签名 —— 不鉴权那一侧的判定在 index.js */
  const openHandler = async (req, res, p, ctx) => {
    const { path: virtual, principal } = verifyLink(ctx.query.get('t'), ctx.query.get('s'));
    const resolved = await resolveReadable(principal, virtual);
    // `dl` 是**响应头开关**，不是第二道权限：签名里已经绑定了路径与身份，
    // 这里只决定「浏览器内联显示」还是「交给下载器」。同一份凭据两种用法，
    // 可读范围一个字节都没有扩大。
    const download = /^(1|true|yes)$/i.test(String(ctx.query.get('dl') || ''));
    await sendFile(req, res, resolved.abs, download);
  };
  router.add('GET', '/api/v1/media/open', openHandler);
  // HEAD 必须单独注册：router 的匹配是「方法 + 路径」精确比对，
  // 不会把 HEAD 当 GET 处理。三处都要通（见 sendFile 上方注释）。
  router.add('HEAD', '/api/v1/media/open', openHandler);
}
