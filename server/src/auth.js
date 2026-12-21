import crypto from 'node:crypto';
import { config } from './config.js';
import { HttpError } from './http.js';
import { devices, tokens, users, parseDirs, DEFAULT_USER_ID } from './db.js';
import { createFailureLimiter } from './ratelimit.js';

/**
 * 访问控制：两种凭据，一个入口。
 *
 * ① **主令牌**（`config.token`，来自 NAS_TOKEN 环境变量或 data/token.txt）
 *    永远有效，且不受设备表影响。这是刻意保留的**逃生通道**：
 *    万一你把所有设备令牌都吊销了、或者把唯一那台手机的令牌弄丢了，
 *    还能用它进管理接口重新签发。管理接口只认它。
 *
 * ② **设备令牌**（存在 device_tokens 表里）
 *    一机一token，可单独吊销、轮换。这是日常用的那把 ——
 *    手机丢了只吊销那一台，其余设备不受影响。
 *
 * 比对一律走 sha256 + timingSafeEqual：直接对两个不同长度的字符串做
 * 定长比较会抛错，而先做 sha256 既统一了长度，也顺手避免了长度侧信道。
 * 令牌在数据库里同样只存 sha256，明文永不落盘。
 */
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha(a), sha(b));
}

export const tokenHash = (t) => sha(t).toString('hex');
export const tokenPrefix = (t) => String(t).slice(0, 8);

/** 生成一把新令牌。48 字节 base64url —— 够长，且能安全地放进 URL/请求头 */
export const newToken = () => crypto.randomBytes(48).toString('base64url');

/**
 * 认证失败限速（设计说明见 ratelimit.js）。
 *
 * 模块级、进程内共享：它要跨请求累积状态，按请求各建一个就毫无意义。
 * 阈值全部来自配置，所以运维能按自己的暴露面调整（内网可以很宽，公网要收紧）。
 */
export const authLimiter = createFailureLimiter({
  maxFailures: config.authFailLimit,
  windowMs: config.authFailWindowMs,
  lockMs: config.authLockMs,
});

/**
 * 设备令牌的 last_seen_at / last_ip 是「最近一次活动」的展示字段，不需要逐请求落库。
 * 每次认证都做一次 UPDATE 会让一个高频轮询的客户端把 SQLite 写锁占满；
 * 这里把 60 秒内的访问合并成一次写入，并把合并掉的数量一起补进 use_count
 * （逐次 use_count 的精度让位于把写次数从每请求 1 次降到每分钟至多 1 次）。
 */
const TOKEN_TOUCH_INTERVAL_MS = 60_000;
const pendingTouches = new Map();

function touchToken(rec, ip) {
  const last = Number(rec.last_seen_at) || 0;
  if (!last || Date.now() - last >= TOKEN_TOUCH_INTERVAL_MS) {
    const pending = pendingTouches.get(rec.id) || 0;
    pendingTouches.delete(rec.id);
    tokens.touch(rec.id, ip, pending + 1);
  } else {
    pendingTouches.set(rec.id, (pendingTouches.get(rec.id) || 0) + 1);
  }
}

/** 真正校验凭据。401 会原样抛出，由调用方决定「要不要计一次失败」 */
function authenticate(req) {
  const header = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) throw new HttpError(401, '缺少 Authorization: Bearer <token>', 'NO_TOKEN');
  const presented = m[1].trim();

  // 主令牌优先：即便同名设备令牌被吊销，它也不受影响
  if (safeEqual(presented, config.token)) return { kind: 'root', id: 'root', name: '主令牌', scope: 'full', userId: null };

  const rec = tokens.byHash(tokenHash(presented));
  if (!rec) throw new HttpError(401, '令牌无效', 'BAD_TOKEN');
  if (rec.revoked_at) {
    // 明确区分「无效」与「已吊销」：前者提示用户核对，后者提示去重新签发。
    // 合成一个错误的话，用户会反复检查一个其实没错的令牌。
    throw new HttpError(401, `令牌已吊销：${rec.name}`, 'TOKEN_REVOKED');
  }
  // 会话过期必须在**每次请求**判定，不能只靠巡检收尾：
  // 否则一个刚过期的管理员会话，在下一轮巡检之前仍然能改配置。
  if (rec.expires_at && rec.expires_at <= Date.now()) {
    throw new HttpError(401, '管理员会话已过期，请重新输入管理员密码', 'SESSION_EXPIRED');
  }
  touchToken(rec, clientIp(req));

  const kind = rec.kind === 'admin' ? 'admin' : 'device';
  const userId = rec.user_id || DEFAULT_USER_ID;
  const member = kind === 'device' ? users.get(userId) : null;
  return {
    kind,
    id: rec.id,
    name: rec.name,
    scope: rec.scope || 'full',
    userId,
    /**
     * 该成员被分配的存储目录（`server/src/paths.js` 的白名单来源）。
     *
     * 挂在这里而不是每个路由各查一次库：路径闸是**安全边界**，
     * 判据只该有一个来源，散开写迟早会有一处用了旧值或者忘了查。
     *
     * 成员行已经不在了（被删过）→ 空集 = 一律拒绝。
     * 这一格不能回落到 `['']`：那是「根内全量」，等于给一把指向幽灵成员的令牌
     * 发了一张全根通行证。
     */
    dirs: kind === 'device' ? (member ? parseDirs(member.dirs) : []) : null,
  };
}

/**
 * 鉴权。返回「这次请求是谁」：
 *   { kind: 'root' }                        主令牌
 *   { kind: 'device', id, name }            设备令牌
 *
 * 调用方拿到 kind 后决定权限。目前只有令牌管理接口要求 root ——
 * 一台普通设备不该能签发或吊销别的设备。
 *
 * **限速挂在这里**，因为这是全项目唯一的凭据校验点：散在别处就会漏。
 * 只有 401（凭据不对）才计入失败；403（权限不够）不计 —— 那需要先有一把
 * 有效令牌，不是暴力破解的路径。
 */
export function requireAuth(req) {
  const ip = clientIp(req) || 'unknown';
  const wait = authLimiter.blockedFor(ip, Date.now());
  if (wait > 0) {
    const e = new HttpError(
      429,
      `认证失败次数过多，请 ${Math.ceil(wait / 1000)} 秒后再试`,
      'RATE_LIMITED',
    );
    e.retryAfter = Math.ceil(wait / 1000);
    throw e;
  }
  try {
    const who = authenticate(req);
    authLimiter.succeed(ip);   // 对上了就是本人，之前的笔误作废
    return who;
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) authLimiter.fail(ip, Date.now());
    throw e;
  }
}

/**
 * 要求主令牌**或管理员会话**。令牌管理、全局设置、成员与目录分配都走这里。
 *
 * 管理员会话是「一把会过期的、可单独吊销的管理凭据」（见 MODE-REFACTOR-PLAN 2.3），
 * 它有意取代了「把主令牌填进 App」的做法：主令牌是最终逃生通道，
 * 落到任何本地存储里都等于把它交出去。
 *
 * 传的是 `ctx`（`index.js` 已经把鉴权结果放进 `ctx.principal`），**不自己解析请求头**：
 * 再解析一次会重复查库，更要紧的是会让「哪个接口需要什么权限」散落在两个文件里 ——
 * 那种分散正是权限漏洞的温床（`POST /settings` 曾经就是漏网的那一个）。
 *
 * 唯一实现放在这里、由路由 import，避免各路由各写一份之后悄悄长歪。
 */
export function requireRoot(ctx) {
  const who = ctx?.principal;
  if (who?.kind === 'root' || who?.kind === 'admin') return who;
  throw new HttpError(
    403,
    '该接口只接受主令牌或管理员会话。设备令牌不能签发/吊销其他设备，也不能改全局设置；' +
      '在「切换管理员」里用管理员密码登一次即可。',
    'ROOT_ONLY',
  );
}

/** 合法的令牌权限分级。read 只读 / upload 可上传 / full 全权（默认，兼容旧令牌） */
export const TOKEN_SCOPES = ['read', 'upload', 'full'];

/**
 * 把 principal 转成 owner 过滤参数，供路由层按用户隔离数据。
 *
 * 主令牌（root）与管理员会话（admin）返回 null → 不过滤，看全量（家庭管理员）；
 * 设备令牌返回它绑定的 user_id → 只看到自己这个成员的数据。
 *
 * 这是多用户隔离在路由层的唯一入口：每个「按用户隔离」的接口都从这里拿
 * owner，再传给 db 层，避免「有的接口漏了 owner 过滤」这种逐处手写的遗漏。
 */
export function ownerOf(ctx) {
  const who = ctx?.principal;
  if (who?.kind === 'root' || who?.kind === 'admin') return null;
  return who?.userId ?? DEFAULT_USER_ID;
}

/** 上传写操作（upload 级放行），其余写操作一律要 full */
function isUploadWrite(method, pathname) {
  if (method === 'POST' && pathname === '/api/v1/uploads/init') return true;
  if (method === 'PUT' && /^\/api\/v1\/uploads\/[^/]+\/chunks\/\d+$/.test(pathname)) return true;
  if (method === 'POST' && /^\/api\/v1\/uploads\/[^/]+\/complete$/.test(pathname)) return true;
  if (method === 'DELETE' && /^\/api\/v1\/uploads\/[^/]+$/.test(pathname)) return true;
  return false;
}

/** 纯读取的 POST：打包下载只是用请求体传路径，不改变任何服务器状态。 */
function isReadOnlyPost(method, pathname) {
  return method === 'POST' && pathname === '/api/v1/files/pack-download';
}

/**
 * 按令牌 scope 拦写操作。挂在鉴权之后、路由之前 —— 这样新增路由也不会漏。
 * 读（GET/HEAD）对所有 scope 放行；写操作：
 *   read   → 一律拒
 *   upload → 只放行上传写操作，删/改策略/管令牌一律拒
 *   full   → 全放行
 */
export function enforceScope(principal, method, pathname) {
  if (!principal || principal.kind !== 'device') return;
  if (method === 'GET' || method === 'HEAD') return;
  const scope = principal.scope || 'full';
  if (scope === 'full') return;
  if (scope === 'read') {
    if (isReadOnlyPost(method, pathname)) return;
    throw new HttpError(403, '这把令牌只有只读权限，不能上传、删除或修改。', 'SCOPE_READ_ONLY');
  }
  if (scope === 'upload' && !isUploadWrite(method, pathname) && !isReadOnlyPost(method, pathname)) {
    throw new HttpError(403, '这把令牌只有上传权限，不能删除文件或修改设置。', 'SCOPE_UPLOAD_ONLY');
  }
}

/**
 * 取真实来源 IP。
 *
 * `trustProxy` 默认关（`config.trustProxy`）：**只有在服务面前确实有一层
 * 自己掌控的反代时才该打开**。默认打开的话，任何直连客户端都能伪造
 * `X-Forwarded-For` → `clientIp` 拿到假地址 → 按 IP 的限速与审计立刻失效。
 * 这就是「信任了一个客户端能自己写的头」的典型代价。
 *
 * trustProxy 打开时按 Cloudflare → 通用反代 → nginx 的优先级读：
 * CF-Connecting-IP 只有 Cloudflare 隧道会设（且会覆盖客户端自带的同名头）；
 * X-Forwarded-For 取第一段（原始客户端）；X-Real-IP 是 nginx 常用写法。
 * 一个都读不到就仍回 socket 的 remoteAddress，不会拼出空串。
 */
export function clientIp(req, trustProxy = config.trustProxy) {
  if (trustProxy) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return cf.split(',')[0].trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) {
      const first = xff.split(',')[0].trim();
      if (first) return first;
    }
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim();
  }
  return req.socket?.remoteAddress ?? null;
}

/** 顺手记录设备活跃时间，供「已配对设备」列表与审计使用 */
export function touchDevice(deviceId, meta = {}) {
  if (!deviceId) return;
  try {
    devices.upsert({ id: deviceId, ...meta });
  } catch (e) {
    console.error('[auth] 记录设备失败：', e.message);
  }
}
