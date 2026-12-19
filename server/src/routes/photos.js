import { HttpError, json } from '../http.js';
import { requireRoot } from '../auth.js';
import { photos } from '../photos.js';

/**
 * 照片代理接口（App → 我们 → PiGallery2）。见 docs/PHOTO-MANAGER-PLAN.md §3.2 / §4.6。
 *
 * 为什么必须有这一层（§3.2）：
 *   - 引擎凭据不能落客户端 —— 一把能读全量的凭据放手机里，等于把隔离闸门交出去；
 *   - 复用既有鉴权与限速：App 仍只认设备令牌 / 管理员会话令牌，token bucket 与
 *     「连错 5 次封禁」照旧生效；
 *   - CSRF 与会话只能在服务端处理，客户端不该碰；
 *   - **第二层隔离在我们手里**：转发前先按 `users.dirs` 过一道。
 *
 * ── 一处刻意与方案字面不同的写法 ────────────────────────────────────
 * §4.6 把搜索写成 `POST /photos/search`。这里改成 **GET**，理由是把「读」写成 POST
 * 会掉进 `auth.js` 的 `enforceScope` 陷阱：设备令牌若是 `read` 级（邀请时可选），
 * POST 一律被拒 —— 于是一把正当的只读令牌**搜不了照片**，而报错是
 * 「这把令牌只有只读权限，不能上传、删除或修改」，与「搜索」毫无关系，排查起来极费时。
 * 搜索本身是幂等的读，用 GET 既避开这个坑，语义也更准。
 * 请求体里的日期区间改走 query（`from` / `to`）。
 */

/** 缩略图尺寸白名单。**不直接拼进上游 URL**：`size` 最终会落进路径段里 */
const SIZES = new Set(['small', 'medium', 'large']);
const DEFAULT_SIZE = 'small';

const cleanSize = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return SIZES.has(s) ? s : DEFAULT_SIZE;
};

/**
 * 把上游的图片流直接转给 App。
 *
 * 三件事一件都不能省：
 *   ① `writeHead` 之后不能再走 `json()` —— 响应头已经发出去了；
 *   ② 上游流出错必须 `res.destroy()`，否则 App 会收到一个「半张图」，
 *      而图片解码器对半张图的表现是「花屏」或「空白」，看不出是网络问题；
 *   ③ 缩略图给缓存头。同路径的缩略图是**不可变的**（我们的写入路径从不覆盖同名文件，
 *      `safe-path.js` 的 uniquePath 会改名），所以缓存是安全的 ——
 *      浏览器/WebView 重复取同一张不再打一遍 NAS。
 */
function pipeMedia(res, media, { cacheSeconds = 0 } = {}) {
  const headers = { 'content-type': media.contentType };
  if (media.contentLength) headers['content-length'] = media.contentLength;
  headers['cache-control'] = cacheSeconds > 0 ? `private, max-age=${cacheSeconds}` : 'no-store';
  res.writeHead(200, headers);
  media.stream.on('error', () => {
    try {
      res.destroy();
    } catch {}
  });
  res.on('close', () => media.stream.destroy?.());
  media.stream.pipe(res);
}

export function register(router) {
  /**
   * 接入状态。**任意有效令牌可读**，且刻意只回一个布尔 ——
   * 副模式据此决定要不要显示「NAS 归档」入口；引擎地址与凭据都与设备端无关。
   */
  router.add('GET', '/api/v1/photos/status', async (req, res) => {
    json(res, 200, { ok: true, ...photos.info() });
  });

  /**
   * 列目录 / 相册。不传 path = 「我的默认目录」，副模式画廊第一次进来走这条。
   *
   * `deep=1`：连子目录一起数。相册卡要说「这个相册有几张」，而备份默认按「年/月」
   * 分层（`resolveSubdir` 的 date 规则），只数一层永远是 0 张 —— 平板真机上撞到过。
   * 引擎模式没有这个开关，多传的参数会被忽略（两套实现共用同一份契约，见 photos.js）。
   */
  router.add('GET', '/api/v1/photos/dir', async (req, res, p, ctx) => {
    const deep = ['1', 'true', 'yes'].includes(String(ctx.query.get('deep') ?? '').toLowerCase());
    json(res, 200, {
      ok: true,
      ...(await photos.listDir(ctx.principal, ctx.query.get('path'), { deep })),
    });
  });

  /** 缩略图。原头号缺口（服务端零依赖 = 无图像解码），由引擎补上（§4.6） */
  router.add('GET', '/api/v1/photos/thumb', async (req, res, p, ctx) => {
    const path = ctx.query.get('path');
    if (!path) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    const media = await photos.openMedia(ctx.principal, path, { size: cleanSize(ctx.query.get('size')) });
    pipeMedia(res, media, { cacheSeconds: 86400 });
  });

  /** 原图。给全屏预览与下载；同样流式，不进内存 */
  router.add('GET', '/api/v1/photos/original', async (req, res, p, ctx) => {
    const path = ctx.query.get('path');
    if (!path) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    const media = await photos.openMedia(ctx.principal, path, {});
    pipeMedia(res, media, { cacheSeconds: 0 });
  });

  /** 搜索 / 时间线分页（§4.7）。`from`/`to` 是毫秒时间戳 */
  router.add('GET', '/api/v1/photos/search', async (req, res, p, ctx) => {
    const q = ctx.query;
    const num = (k) => (q.get(k) === null || q.get(k) === '' ? undefined : Number(q.get(k)));
    const from = num('from');
    const to = num('to');
    json(res, 200, {
      ok: true,
      ...(await photos.search(ctx.principal, {
        text: q.get('text') || '',
        path: q.get('path') || undefined,
        from: Number.isFinite(from) ? from : undefined,
        to: Number.isFinite(to) ? to : undefined,
        limit: q.get('limit') ?? undefined,
        offset: q.get('offset') ?? undefined,
      })),
    });
  });

  /** 搜索联想 */
  router.add('GET', '/api/v1/photos/autocomplete', async (req, res, p, ctx) => {
    json(res, 200, { ok: true, ...(await photos.autocomplete(ctx.principal, ctx.query.get('text'))) });
  });

  /**
   * 引擎对账（管理员）。
   *
   * 这是「成员漏配引擎账号」这个**不报错的断链**的探针（§4.2 / §7）：
   * 漏配时那位成员上传的照片永远不进引擎、画廊里永远看不见，界面上毫无异常。
   * 这个接口把它变成一张可读的清单：谁没建号、引擎里有没有我们认不出的账号、引擎通不通。
   */
  router.add('GET', '/api/v1/photos/engine', async (req, res, p, ctx) => {
    requireRoot(ctx);
    json(res, 200, { ok: true, ...(await photos.reconcile()) });
  });
}
