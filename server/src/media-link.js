import crypto from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import { HttpError } from './http.js';
import { normalizeVirtual, resolveSafe, assertNoEscape, PathError } from './safe-path.js';
import { allowedDirsOf, within } from './paths.js';
import { users, parseDirs, DEFAULT_USER_ID } from './db.js';

/**
 * 短时签名直链 —— 只为一件事存在：**`<video>` / `<audio>` 发不出请求头**。
 *
 * 背景（决定了这不是「顺手加个公开接口」）：
 *   我们的接口只认 `Authorization: Bearer`，而浏览器里媒体元素的
 *   `src` 只能是一个 URL，标签上没有地方写头。于是要么把令牌塞进查询串
 *   （等于把长期凭据撒进历史记录、日志、Referer），要么签一条短命链接。
 *   选后者。
 *
 * 三条设计取舍，都是刻意的：
 *
 * ① **签名绑定身份，不只绑定路径**。payload 里带 `u`（成员 id）或 `r`（管理员）。
 *    只签路径的话，管理员把一条链接发出去，任何拿到它的人都能读那份文件 ——
 *    等于把「分享」这个我们还没做的功能顺手做漏了。绑定身份后，
 *    open 时会**重新查一次成员目录**：链接签发后管理员收回了该成员的目录，
 *    链接立刻失效，而不是继续有效到过期。
 *
 * ② **不去签「可读全量」的宽泛令牌**，一条链接只对一条路径有效。
 *
 * ③ **有效期短（默认 5 分钟）且不续期**。播放器拿 403 就重新签。
 *    长有效期在「把 URL 粘到聊天窗口」这个最常见的泄露路径上毫无意义。
 *
 * 密钥来源：`config.token`（主令牌）经 HMAC 派生。
 * 不另存一个 secret 文件，是因为主令牌本来就是这台机器的根凭据 ——
 * 但**派生**过一道，签名值就不会成为主令牌的等价物（HMAC 输出不能反推密钥）。
 * 主令牌轮换 = 所有在途链接失效，对 5 分钟的东西来说是正确的副作用。
 */

const TTL_MS = config.mediaLinkTtlMs;
const KEY = crypto.createHmac('sha256', config.token).update('nas-media-link-v1').digest();

const b64uEncode = (s) => Buffer.from(s, 'utf8').toString('base64url');
const b64uDecode = (s) => Buffer.from(s, 'base64url').toString('utf8');

const signOf = (body) => crypto.createHmac('sha256', KEY).update(body).digest('base64url').slice(0, 43);

/** 两者都是 base64url，长度天然一致；仍然走 timingSafeEqual 免得留下长度/时序差 */
function signatureOk(body, got) {
  const want = signOf(body);
  if (typeof got !== 'string' || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
}

/**
 * 读权限这一道闸，单独实现而不是复用 `gateway()`：
 * `gateway` 的报错文案是「没有权限**写入**该位置」，用在播放入口上会把排查方向带偏
 * （用户会去找写权限，而问题在目录分配）。判据本身与 gateway 完全一致：
 * 先看成员目录白名单，再过白名单根 + 符号链接两道。
 */
export async function resolveReadable(principal, virtual) {
  let v;
  try {
    v = normalizeVirtual(String(virtual));
  } catch (e) {
    throw new HttpError(e.status || 400, e.message, e.code || 'BAD_PATH');
  }
  const root = config.roots[0];
  if (!root) throw new HttpError(500, '服务端没有配置任何根目录', 'NO_ROOTS');

  const allowed = allowedDirsOf(principal, root.virtual);
  if (!allowed.length) {
    throw new HttpError(403, '这个成员还没有被分配存储位置，请联系管理员', 'NO_DIR_ASSIGNED');
  }
  if (!within(v, root.virtual)) throw new HttpError(403, `没有权限读取该位置：${v}`, 'OUT_OF_ROOT');
  if (!allowed.some((d) => within(v, d))) {
    throw new HttpError(403, `没有权限读取该位置：${v}`, 'OUT_OF_MEMBER_DIR');
  }

  let resolved;
  try {
    resolved = resolveSafe(v, config.roots);
  } catch (e) {
    if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
    throw e;
  }
  try {
    await assertNoEscape(resolved.abs, root.disk);
  } catch (e) {
    if (e?.status) throw new HttpError(e.status, e.message, e.code || 'OUT_OF_ROOT');
    throw e;
  }
  return resolved;
}

/** 从认证结果造一条链接的查询参数。`t` = 载荷，`s` = 签名 */
export function issueLink(principal, virtual, ttlMs = TTL_MS) {
  const isRoot = principal?.kind === 'root' || principal?.kind === 'admin';
  const body = {
    p: virtual,
    r: isRoot ? 1 : 0,
    u: isRoot ? null : (principal?.userId || DEFAULT_USER_ID),
    e: Date.now() + ttlMs,
  };
  const t = b64uEncode(JSON.stringify(body));
  return {
    query: `t=${encodeURIComponent(t)}&s=${signOf(t)}`,
    expiresAt: body.e,
    // 客户端据此决定「播放器里要不要留重签的余地」，也方便测试断言
    ttlMs,
  };
}

/** 校验一条链接。成功返回 `{ path, principal }`；失败一律 403，不区分「过期」以外的细节 */
export function verifyLink(t, s, nowMs = Date.now()) {
  if (!t || !s) throw new HttpError(403, '缺少签名参数', 'LINK_MISSING');
  if (!signatureOk(String(t), String(s))) {
    throw new HttpError(403, '播放链接的签名不正确 —— 多半是被截断或改过', 'LINK_BAD_SIG');
  }
  let body;
  try {
    body = JSON.parse(b64uDecode(String(t)));
  } catch {
    throw new HttpError(403, '播放链接格式不正确', 'LINK_BAD_PAYLOAD');
  }
  if (!body || typeof body.p !== 'string') throw new HttpError(403, '播放链接格式不正确', 'LINK_BAD_PAYLOAD');
  if (!Number.isFinite(body.e)) throw new HttpError(403, '播放链接格式不正确', 'LINK_BAD_PAYLOAD');
  if (body.e <= nowMs) {
    throw new HttpError(403, `播放链接已过期（有效期 ${Math.round(TTL_MS / 60000)} 分钟），刷新后重试`, 'LINK_EXPIRED');
  }
  return { path: body.p, principal: principalOf(body) };
}

/**
 * 由载荷还原身份。**目录每次现查**，不看签发时的快照 ——
 * 这是「收回权限立即生效」的唯一落点。
 */
function principalOf(body) {
  if (body.r === 1) {
    return { kind: 'root', id: 'link', name: '签名直链', scope: 'read', userId: null, dirs: null };
  }
  const member = users.get(body.u);
  return {
    kind: 'device',
    id: 'link',
    name: '签名直链',
    scope: 'read',
    userId: body.u,
    // 成员已被删 → 空集 = 一律拒绝（与 auth.js 的注释同一条判据）
    dirs: member ? parseDirs(member.dirs) : [],
  };
}

/** 扩展名 → MIME。视频的 `content-type` 写错，iOS 直接不播，所以这张表不能省 */
const MIME = new Map(Object.entries({
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
  webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  ogv: 'video/ogg', '3gp': 'video/3gpp', ts: 'video/mp2t',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/opus', wma: 'audio/x-ms-wma',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', avif: 'image/avif',
  pdf: 'application/pdf',
}));

export const contentTypeOf = (file) => MIME.get(path.extname(file).slice(1).toLowerCase()) || 'application/octet-stream';
