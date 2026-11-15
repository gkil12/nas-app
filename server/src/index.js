import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { config, hardenDb } from './config.js';
import { createRouter, json, HttpError } from './http.js';
import { requireAuth, clientIp, tokenPrefix, enforceScope } from './auth.js';
import { checkRoots, renderReport } from './selfcheck.js';
import { probeEngine } from './engine.js';
import { uploads, trash, tokens, raw, now } from './db.js';
import { VERSION } from './routes/system.js';

import * as systemRoutes from './routes/system.js';
import * as fsRoutes from './routes/fs.js';
import * as uploadRoutes from './routes/uploads.js';
import * as fileRoutes from './routes/files.js';
import * as tokenRoutes from './routes/tokens.js';
import * as familyRoutes from './routes/family.js';
import * as photoRoutes from './routes/photos.js';

const router = createRouter();
systemRoutes.register(router);
fsRoutes.register(router);
uploadRoutes.register(router);
fileRoutes.register(router);
tokenRoutes.register(router);
familyRoutes.register(router);
photoRoutes.register(router);

/**
 * 免鉴权的接口。
 *
 * 只有三个，且都必须自己把风险兜住：
 *   - `GET /ping`：连通性探测，不返回任何用户数据；
 *   - `POST /admin/login`：只用密码换会话，所以它内部必须自带失败限速
 *     （6 位数字 PIN 只有一百万种，不限速几秒就能穷举完）。
 *   - `POST /family/invite/redeem`：家人的手机上还没配地址、也没有令牌，
 *     扫码那一刻只能免鉴权 —— 这正是邀请码存在的意义。它同样自带失败限速，
 *     且码本身是一次性、有有效期、明文不落库的。
 *
 * 新增免鉴权接口时，请把「它自己怎么兜住风险」写在这里 ——
 * 这个集合是审计时唯一能一眼看全「公网可打哪些口」的地方。
 */
const PUBLIC = new Set([
  'GET /api/v1/ping',
  'POST /api/v1/admin/login',
  'POST /api/v1/family/invite/redeem',
]);

/**
 * CORS。
 *
 * 默认放通（`*`）—— 鉴权走 `Authorization: Bearer` 而非 Cookie，浏览器不会
 * 自动带上凭据，所以 `*` 不构成「打开一个网页就被盗数据」。但它是**可配置**的：
 * 设了 `NAS_CORS_ORIGIN=https://a.example,https://b.example` 之后，只有白名单里的
 * Origin 才拿到 `allow-origin`，其余请求浏览器侧直接拦掉。
 *
 * 注意区分「不给 ACAO 头」与「给错的头」：前者让浏览器拒绝，后者才是漏洞。
 */
function setCors(req, res) {
  const origins = config.corsOrigins;
  const origin = req.headers.origin;
  if (origins.includes('*')) {
    res.setHeader('access-control-allow-origin', '*');
  } else if (origin && origins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');   // 响应随 Origin 变化，避免缓存串味
  }
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-device-id');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('access-control-expose-headers', 'content-length');
  res.setHeader('access-control-max-age', '86400');
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname = url.pathname;
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/';

  try {
    setCors(req, res);
    res.setHeader('x-service', `nas-sync/${VERSION}`);
    // 只在真的跑 HTTPS 时下发 —— 明文 HTTP 上的 HSTS 头没有意义，还会误导排查
    if (config.tls) res.setHeader('strict-transport-security', 'max-age=15552000; includeSubDomains');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const hit = router.match(req.method, pathname);
    if (!hit) {
      const allowed = [...new Set(router.allowed(pathname))];
      if (allowed.length) {
        throw new HttpError(405, `方法不允许：${req.method}，该路径支持 ${allowed.join(' / ')}`, 'METHOD_NOT_ALLOWED');
      }
      throw new HttpError(404, `没有这个接口：${pathname}`, 'NO_ROUTE');
    }

    // 鉴权结果挂在 req 上，供路由区分「主令牌」与「设备令牌」。
    // 不在每个路由里各调一次：那既会重复查库，也容易在新增路由时漏调。
    req.principal = PUBLIC.has(`${req.method} ${pathname}`)
      ? { kind: 'public', id: 'public', name: '匿名' }
      : requireAuth(req);
    // 权限分级：read/upload/full。挂在路由分发之前，新增路由不会漏拦。
    enforceScope(req.principal, req.method, pathname);

    const ctx = { query: url.searchParams, url, ip: clientIp(req), principal: req.principal };
    await hit.handler(req, res, hit.params, ctx);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status >= 500) console.error(`[error] ${req.method} ${pathname}`, e);
    if (res.headersSent) return res.destroy();
    // 限速告诉客户端「什么时候可以再来」——不给这个头，客户端只能盲猜或死循环重试
    if (e && e.retryAfter) res.setHeader('retry-after', String(e.retryAfter));
    json(res, status, { ok: false, code: e.code || 'INTERNAL', message: e.message });
  }
}

/**
 * 有证书就起 https，没有就是 http。
 * 两者共用同一个请求处理函数 —— 协议对业务逻辑不可见，
 * 写两套 handler 只会让「本地 http 测过、线上 https 出问题」变得可能。
 */
export const server = config.tls
  ? https.createServer({ key: config.tls.key, cert: config.tls.cert, ca: config.tls.ca, ...config.tls.options }, handle)
  : http.createServer(handle);

/** 每小时清一次：过期回收站 + 僵尸上传任务（占着分片空间不干活）+ 过期的管理员会话 */
export async function housekeeping() {
  let purged = 0;
  for (const t of trash.expired(now())) {
    await fsp.rm(t.disk_path, { force: true }).catch(() => {});
    trash.purgeOne(t.id);
    purged++;
  }
  let reaped = 0;
  for (const u of uploads.listStale(now() - config.staleUploadMs)) {
    uploads.setStatus(u.id, 'aborted');
    uploads.clearChunks(u.id);
    await fsp.rm(path.join(config.tmpDir, u.id), { recursive: true, force: true }).catch(() => {});
    reaped++;
  }
  // 过期会话标成已吊销。这**不是**过期判定的唯一防线（authenticate 每次请求都会判），
  // 只是让设备列表里能看到「这台会话已过期」，而不是凭空少一行。
  tokens.revokeExpired(now());
  return { purged, reaped };
}

export async function start() {
  // SQLite 是懒创建的，配置加载时 meta.db 还不存在，所以在这里补一次权限收紧。
  // 库里是全部归档路径、哈希与设备元数据；WAL 模式的 -wal 里还有最近的明文写入。
  hardenDb(config.dbFile);

  const report = await checkRoots(config.roots, config.dataDir);
  console.log(renderReport(report));

  // 照片引擎自检。与根目录自检同一个理由：**引擎接了但没接对**的表现是
  // 「一切正常、画廊永远是空的」—— 那是最难查的一类故障，所以顶到启动第一屏。
  // 它只验「连得上」，不登录：自检不该把「凭据不对」和「引擎没起来」混成一句。
  {
    const probe = await probeEngine();
    const icon = probe.level === 'ok' ? '✓' : probe.level === 'skipped' ? '·' : '⚠';
    console.log(`  ${icon} 照片引擎  ${probe.note}`);
  }

  // 单根模型。多根部署下，成员隔离只作用于**第一个根** —— 这是有意的：
  // 与其让「成员白名单」在多根上产生一套没人验证过的语义，
  // 不如明确「成员只能写进第一个根」，其余根本只对主令牌/管理员开放。
  if (config.roots.length > 1) {
    console.warn(
      `[config] 检测到 ${config.roots.length} 个根目录。成员存储隔离只作用于第一个根 ` +
        `${config.roots[0].virtual} —— 其余根只有主令牌/管理员会话可写。`,
    );
  }

  await housekeeping();
  const timer = setInterval(() => {
    housekeeping().catch((e) => console.error('[housekeeping]', e.message));
  }, 3600_000);
  timer.unref();

  server.listen(config.port, config.host, () => {
    const scheme = config.tls ? 'https' : 'http';
    console.log('');
    console.log(`NAS 同步服务端 v${VERSION}`);
    console.log(`  监听   ${scheme}://${config.host}:${config.port}`);
    console.log(`  数据   ${config.dataDir}`);
    console.log(`  分片   ${(config.chunkSize / 1048576).toFixed(0)} MB`);
    // 只打前缀。
    // 这行以前直接把主令牌明文打出来，而它会落进 `docker logs`——
    // 任何能看到容器日志的人（同宿主机的其他容器、日志采集器、截图求助时的那张图）
    // 就等于拿到了全权凭据。日志是「会被复制、会被贴出去」的地方，凭据不属于这里。
    console.log(`  令牌   ${tokenPrefix(config.token)}************（已隐藏）`);
    console.log(`  默认落点 ${config.defaultTarget}`);
    console.log(`  配额   ${config.quotaBytes > 0 ? `${(config.quotaBytes / 1024 ** 3).toFixed(2)} GB` : '不限'}`);
    if (config.tls) {
      console.log(`  TLS    已启用（证书 ${config.tls.certPath}）`);
    } else {
      console.log('  TLS    未启用 —— 若要从公网访问，请用 DSM 反向代理加 HTTPS，');
      console.log('         或设置 NAS_TLS_KEY / NAS_TLS_CERT 让本服务直接监听 HTTPS');
    }
    console.log('');
    console.log(`  App 端配置：地址填 ${scheme}://<NAS 的 IP>:${config.port}，`);
    console.log('             令牌在主机的容器里执行 node src/cli.js token 获取（刻意不打在日志里），');
    console.log('             先访问 /api/v1/ping 验证连通性');
    console.log('');
  });

  const shutdown = (sig) => {
    console.log(`\n收到 ${sig}，正在退出…`);
    server.close(() => {
      try {
        raw.close();
      } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

export { router };

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (isMain || process.env.NAS_AUTOSTART === '1') start();
