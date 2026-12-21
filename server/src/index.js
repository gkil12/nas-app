import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { config, hardenDb } from './config.js';
import { createRouter, json, HttpError } from './http.js';
import { requireAuth, requireRoot, clientIp, tokenPrefix, enforceScope } from './auth.js';
import { checkRoots, renderReport } from './selfcheck.js';
import { probeEngine } from './engine.js';
import { uploads, trash, tokens, raw, now } from './db.js';
import { VERSION } from './routes/system.js';
import { createGuestInbox } from './guest-inbox.js';
import { verifyLink } from './media-link.js';
import { listenInfo, startRelayAgent, relayPublicUrl, createRendezvousServer } from './link-layer.js';
import { requestStarted, requestFinished } from './metrics.js';

import * as systemRoutes from './routes/system.js';
import * as fsRoutes from './routes/fs.js';
import * as uploadRoutes from './routes/uploads.js';
import * as fileRoutes from './routes/files.js';
import * as tokenRoutes from './routes/tokens.js';
import * as familyRoutes from './routes/family.js';
import * as photoRoutes from './routes/photos.js';
import * as mediaRoutes from './routes/media.js';
import * as backupRoutes from './routes/backup.js';
import * as photoTimelineRoutes from './routes/photos-timeline.js';
import * as opsRoutes from './routes/ops.js';
import * as snapshotRoutes from './routes/snapshots.js';
import * as documentRoutes from './documents.js';
import * as fileBatchRoutes from './files-batch.js';
import * as familyExtrasRoutes from './routes/family-extras.js';
import * as extrasInfraRoutes from './routes/extras-infra.js';
import * as backupWindowRoutes from './routes/backup-window.js';
import { createSharesFeature } from './features-shares.js';
import { BackupService } from './backup-service.js';
import { startScheduler, stopScheduler, closeScheduler } from './backup-scheduler.js';

const router = createRouter();
let guestInbox = null;
const backupService = new BackupService();
const sharesFeature = createSharesFeature({ dbFile: path.join(config.dataDir, 'shares.db'), roots: config.roots, adminGuard: (ctx) => ['root', 'admin'].includes(ctx?.principal?.kind) });
systemRoutes.register(router);
fsRoutes.register(router);
uploadRoutes.register(router);
fileRoutes.register(router);
tokenRoutes.register(router);
familyRoutes.register(router);
photoRoutes.register(router);
mediaRoutes.register(router);
backupRoutes.register(router, backupService);
photoTimelineRoutes.register(router);
opsRoutes.register(router);
snapshotRoutes.register(router);
documentRoutes.register(router);
fileBatchRoutes.register(router);
sharesFeature.register(router);
familyExtrasRoutes.register(router);
extrasInfraRoutes.register(router);
backupWindowRoutes.register(router, backupService);

/**
 * 免鉴权的接口。
 *
 * 只有四个，且都必须自己把风险兜住：
 *   - `GET /ping`：连通性探测，不返回任何用户数据；
 *   - `GET /api/v1/health`：运维探活，只回服务名/版本/uptime，不读任何业务数据；
 *   - `POST /admin/login`：只用密码换会话，所以它内部必须自带失败限速
 *     （6 位数字 PIN 只有一百万种，不限速几秒就能穷举完）。
 *   - `POST /family/invite/redeem`：家人的手机上还没配地址、也没有令牌，
 *     扫码那一刻只能免鉴权 —— 这正是邀请码存在的意义。它同样自带失败限速，
 *     且码本身是一次性、有有效期、明文不落库的。
 *
 * 新增免鉴权接口时，请把「它自己怎么兜住风险」写在这里 ——
 * 这个集合是审计时唯一能一眼看全「公网可打哪些口」的地方。
 *
 * **不在这张表里、但同样不要 Authorization 的还有一条**：
 * `GET /api/v1/media/open?t=…&s=…`（媒体播放直链）。它不写进 PUBLIC，
 * 因为它的凭据来自查询串，而不是「无需凭据」——判定在 `media-link.js`：
 * 签名绑定签发者身份、5 分钟过期、open 时重新查成员目录、一条链接只对一条路径有效。
 * 审计清点「公网能打哪些口」时，这一条必须一起算进去。
 *
 * 分享同样免鉴权：`/api/v1/share/:token*`（JSON）与 `GET /s/:token`（浏览器 HTML 分享页）。
 * 凭据是分享 token 本身（可选访问码），由 features-shares.js 自行校验有效期、次数与权限。
 */
const PUBLIC = new Set([
  'GET /api/v1/ping',
  'GET /api/v1/health',
  'POST /api/v1/admin/login',
  'POST /api/v1/family/invite/redeem',
  'GET /api/v1/share/:token',
  'GET /api/v1/share/:token/list',
  'GET /api/v1/share/:token/download',
  'PUT /api/v1/share/:token',
  'POST /api/v1/share/:token',
  'GET /s/:token',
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
  const metricsStart = process.hrtime.bigint();
  requestStarted();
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

    const guestPrefix = '/api/v1/guest-inbox';
    const guestApi = pathname === guestPrefix || pathname.startsWith(guestPrefix + '/');
    const guestSharePage = pathname === '/admin' || pathname === '/admin/' || pathname.startsWith('/r/');
    const guestAsset = pathname.startsWith('/guest-inbox-assets/');
    if (guestApi || guestSharePage || guestAsset) {
      if (!guestInbox) throw new HttpError(503, '访客收件服务尚未就绪', 'GUEST_INBOX_UNAVAILABLE');
      if (guestApi) {
        const internalPath = '/api' + pathname.slice(guestPrefix.length);
        if (internalPath.startsWith('/api/admin/')) {
          req.principal = requireAuth(req);
          requireRoot({ principal: req.principal });
        } else {
          req.principal = { kind: 'guest-public', id: 'guest-public', name: '访客分享' };
        }
        req.url = internalPath + (url.search || '');
      } else if (guestSharePage) {
        req.url = pathname + (url.search || '');
      } else {
        req.url = pathname.slice('/guest-inbox-assets'.length) + (url.search || '');
      }
      await guestInbox.handle(req, res);
      return;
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
    //
    // **播放直链是唯一的例外**，且只在一条路径上生效：
    // `<video>`/`<audio>` 的 src 写不了 Authorization 头，所以凭据签进查询串，
    // 有效期 5 分钟、绑定签发者身份、open 时重新查成员目录（见 media-link.js）。
    // 顺序不能反：先验签名，签不出来才走正常鉴权 —— 反过来会让「链接过期」
    // 报成「缺少 Authorization」，用户永远查不到原因。
    const signed =
      (req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/v1/media/open'
        ? verifyLink(url.searchParams.get('t'), url.searchParams.get('s')).principal
        : null;

    const publicShare = (/^\/api\/v1\/share\/[^/]+(?:\/(?:list|download))?$/.test(pathname)
      && (req.method === 'GET' || req.method === 'PUT' || req.method === 'POST'))
      || (/^\/s\/[^/]+$/.test(pathname) && req.method === 'GET');
    req.principal = signed
      || ((PUBLIC.has(`${req.method} ${pathname}`) || publicShare)
        ? { kind: 'public', id: 'public', name: '匿名' }
        : requireAuth(req));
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
  } finally {
    requestFinished(req.method, res.statusCode, Number(process.hrtime.bigint() - metricsStart) / 1e6);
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

let relayAgent = null;
let p2pRendezvous = null;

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
  startScheduler(backupService);
  snapshotRoutes.startSnapshotScheduler();
  snapshotRoutes.captureSnapshots().then((r) => { if (r.alerts.length) console.warn('[snapshots]', JSON.stringify(r.alerts)); })
    .catch((e) => console.error('[snapshots]', e.message));
  guestInbox = await createGuestInbox({ logger: (level, message, meta) => {
    const target = level === 'error' ? console.error : console.log;
    target(JSON.stringify({ level, message, ...meta }));
  } });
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

  // 内建服务器中转：NAS 主动连 relay（outbound WebSocket），手机从 ping 的 access.routes
  // 拿到 relayPublicUrl 后直接走它 → 本机 http 服务。没有公网 IP、没有端口映射也能用。
  if (config.relay) {
    const loop = config.host === '0.0.0.0' || config.host === '::' || config.host === '[::]' ? '127.0.0.1' : config.host;
    const target = config.relay.targetUrl || `${config.tls ? 'https' : 'http'}://${loop.includes(':') ? `[${loop}]` : loop}:${config.port}`;
    relayAgent = startRelayAgent({
      relayUrl: config.relay.publicUrl,
      room: config.relay.room,
      token: config.relay.token,
      targetUrl: target,
    });
    console.log(`  内建中转  ${relayPublicUrl(config.relay.publicUrl, config.relay.room)}`);
  }
  // 内建 P2P rendezvous（UDP）：只在配置了 NAS_P2P_PORT 时起；仅是打洞信令，数据不经过它
  if (config.p2p.port) {
    p2pRendezvous = await createRendezvousServer({ port: config.p2p.port, token: config.p2p.token });
    console.log(`  P2P 信令  udp://0.0.0.0:${p2pRendezvous.port}`);
  }

  server.listen(config.port, config.host, () => {
    const scheme = config.tls ? 'https' : 'http';
    const li = listenInfo(config.host);
    const shownHost = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
    console.log('');
    console.log(`NAS 同步服务端 v${VERSION}`);
    console.log(`  监听   ${scheme}://${shownHost}:${config.port}${li.dualStack ? '  （IPv4 + IPv6 双栈）' : li.ipv6 ? '  （IPv6）' : ''}`);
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
    if (config.trustProxy) {
      console.log('  反代   已信任 X-Forwarded-For / CF-Connecting-IP / X-Real-IP');
    }
    if (config.accessRoutes.length) {
      console.log(`  接入线路 ${config.accessRoutes.length} 条（${[...new Set(config.accessRoutes.map((r) => r.kind))].join(' / ')}）`);
    }
    console.log('');
    console.log(`  App 端配置：地址填 ${scheme}://<NAS 的 IP>:${config.port}，`);
    console.log('             令牌在主机的容器里执行 node src/cli.js token 获取（刻意不打在日志里），');
    console.log('             先访问 /api/v1/ping 验证连通性');
    console.log('');
  });

  const shutdown = (sig) => {
    console.log(`\n收到 ${sig}，正在退出…`);
    relayAgent?.close();
    stopScheduler();
    snapshotRoutes.stopSnapshotScheduler();
    void p2pRendezvous?.close();
    server.close(() => {
      void guestInbox?.close();
      try {
        raw.close();
      } catch {}
      closeScheduler();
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
