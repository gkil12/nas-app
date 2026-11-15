import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { HttpError } from './http.js';
import { users } from './db.js';
import { normalizeVirtual } from './safe-path.js';
import { allowedDirsOf, within, normalizeRelDir } from './paths.js';

/**
 * 照片引擎代理（PiGallery2）。见 docs/PHOTO-MANAGER-PLAN.md §3.6 / §4.6。
 *
 * 一句话：**引擎只做索引与检索，我们做隔离与写操作。** App 永远不直连引擎 ——
 * 引擎凭据落在手机里等于把隔离闸门交出去（§3.2），所以这条链路是
 * `App → 我们的服务端（本文件）→ 引擎 API`。
 *
 * ── 两处必须理解清楚的设计 ──────────────────────────────────────────
 *
 * ① **双层隔离（§3.6）。** 不是「拿一把全量凭据读完再由我们过滤」：
 *    代理层用**该成员自己的引擎账号**转发请求，引擎自己按 `permissions`
 *    白名单放行或 403（第一层）；同时我们在转发前又按 `users.dirs` 过一遍（第二层）。
 *    两层都要有 —— 引擎侧的账号与权限是**我们拼出来的**，拼错了必须在这里就拦住，
 *    不能指望「引擎会兜住」。
 *
 * ② **引擎的形状全部集中在本文件顶部。** PiGallery2 没有官方 API 文档（§九），
 *    下面每一条路径、字段名都是「照社区整理的源码接口表」写的**假设**。
 *    真机第一次接入时逐条核对，**只改这一处** —— 这正是「引擎可插拔」能成立的前提：
 *    哪天要换成 Immich，改的是这份适配器，App、隔离模型、上传链路一行不用动。
 *
 * ── 未接入时的行为 ────────────────────────────────────────────────
 * `config.engine === null` 时本模块**整体不存在**：所有导出要么如实回
 * 「未接入」，要么是空操作。不部署引擎的老部署行为一个字节都不变。
 */

/**
 * ★ 引擎侧的「图片根」怎么写。
 *
 * PiGallery2 是目录优先，它的目录参数用 `*` 表示图片根（源码里的 DirectoryPath 根常量）。
 * **未核实** —— 真机接入时这里改一个字符即可，全项目只此一处。
 * 单测里断言了「我们的根 → 这个常量」，所以改它会立刻被测试看见。
 */
const ENGINE_ROOT = '*';

/**
 * ★ 引擎 API 形状（**全部未核实**，集中在此）。
 *
 * 会话怎么带：PiGallery2 认 `x-session-id` 头（也认同名 cookie），
 * 以及除登录外**所有已认证接口都要带** `CSRF-Token` 头（该 token 在登录响应里下发）。
 * 这两条是本文件里最容易随版本变的东西，所以提到常量里。
 */
const HDR_SESSION = 'x-session-id';
const HDR_CSRF = 'CSRF-Token';

const B = config.engine ? `${config.engine.url}${config.engine.apiPath}` : null;

/** 把引擎侧路径逐段编码后拼进 URL（中文目录名必须编码，但 `/` 不能） */
const encodeSegs = (p) => String(p).split('/').map(encodeURIComponent).join('/');

const api = {
  login: () => `${B}/api/user/login`,
  me: () => `${B}/api/user/me`,
  /** ★ 建用户。形状未核实：按引擎自身 UserDTO（name / password / role / permissions） */
  createUser: () => `${B}/api/user`,
  /** ★ 改 / 删某个用户。同样未核实 */
  user: (name) => `${B}/api/user/${encodeURIComponent(name)}`,
  users: () => `${B}/api/user/list`,
  /** 列目录 / 取文件：`content/{路径}`，带 size 时取缩略图或预览 */
  content: (enginePath, size) =>
    `${B}/api/gallery/content${encodePath(enginePath)}${size ? `/${encodeURIComponent(size)}` : ''}`,
  /** 搜索：DTO 是 JSON 编码后塞进路径（§2.4） */
  search: (dto) => `${B}/api/search/${encodeURIComponent(JSON.stringify(dto))}`,
  autocomplete: (text) => `${B}/api/autocomplete/${encodeURIComponent(text)}`,
  /** ★ 重索引。形状未核实；§九 的兜底是引擎自己按 cachedFolderTimeout 自动重扫 */
  reindex: () => `${B}/api/gallery/reindex`,
};

/** 引擎路径 → URL 片段。`*`（根）与 `/` 都要能落到 `content/` 上 */
function encodePath(enginePath) {
  const p = String(enginePath ?? ENGINE_ROOT);
  if (p === ENGINE_ROOT) return `/${ENGINE_ROOT}`;
  return p.startsWith('/') ? encodeSegs(p) : `/${encodeSegs(p)}`;
}

/* ─────────────────────── 会话缓存 ─────────────────────── */

/**
 * 会话缓存：identityKey → `{ sessionId, csrfToken, expiresAt }`。
 *
 * 为什么按身份缓存而不是每次请求登一次：登录是一次 PBKDF 校验（引擎侧要算），
 * 而画廊一屏就要拉几十张缩略图 —— 每张图登一次，NAS 上直接被打满。
 *
 * 为什么 TTL 由我们定（`sessionTtlMs`，默认 6h）而不是跟着引擎的 7 天：
 * 我们无法可靠地知道引擎何时把会话作废，所以**自己先换**，
 * 并且把「引擎回 401」当成正常路径处理（掉缓存重登一次，见 withSession）。
 */
const sessions = new Map();

/**
 * 建号去重：同一个成员并发开三个请求时，不能建出三个引擎账号。
 *
 * 这不是理论问题：画廊列表页一屏会并发拉多个目录 + 多张缩略图，
 * 而成员第一次访问恰好就在那一刻。没有这张表，第一次打开相册会长出 N 个孤儿账号，
 * 而其中一个才是我们记下来的那个 —— 其余的在引擎里永远没人管。
 */
const inflight = new Map();

const sessionKeyOf = (memberId) => `member:${memberId}`;
const ADMIN_KEY = 'admin';

/**
 * 登录去重。与建号去重同一个理由，但更常撞上：
 * 画廊首屏会**并发**拉一屏缩略图，而它们共享同一个还没建立的会话。
 * 不去重的话，第一次打开相册会连发几十次登录 —— 每次登录引擎侧都要做一次口令校验，
 * NAS 上直接被打满，而表现只是「第一次打开相册很慢」，没人会想到是登录打满。
 */
const sessionInflight = new Map();

/** 作废某个身份的缓存会话（改权限 / 删成员后必须调，否则引擎可能还在用旧权限） */
export const dropSession = (key) => {
  sessions.delete(key);
  sessionInflight.delete(key);
};
/** 清空全部缓存。仅测试与「引擎重启了」这类排查场景用 */
export const resetSessions = () => {
  sessions.clear();
  sessionInflight.clear();
};

/* ─────────────────────── 一次引擎调用 ─────────────────────── */

/**
 * 超时用 AbortController。
 *
 * 没有超时的话，引擎卡住会把我们的请求一起挂死；而我们的服务是**单进程**，
 * 挂住的请求会一直占着连接与内存不放。超时换成一句明确的 502，
 * 客户端至少知道「引擎那边不对」，而不是看着转圈。
 */
async function call(method, url, { body, session, raw = false } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.engine.timeoutMs);
  const headers = {};
  if (session) {
    headers[HDR_SESSION] = session.sessionId;
    if (session.csrfToken) headers[HDR_CSRF] = session.csrfToken;
  }
  if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';

  let r;
  try {
    r = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
      redirect: 'manual',
    });
  } catch (e) {
    const aborted = e?.name === 'AbortError';
    throw new HttpError(
      502,
      aborted
        ? `照片引擎 ${config.engine.timeoutMs} ms 内没有响应 —— 它可能正在建索引或已经卡住`
        : `连不上照片引擎（${e.message}）—— 检查 ENGINE_URL 与引擎容器是否在跑`,
      aborted ? 'ENGINE_TIMEOUT' : 'ENGINE_UNREACHABLE',
    );
  } finally {
    clearTimeout(timer);
  }
  if (raw) return r;

  const text = await r.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {}
  }
  return { status: r.status, json };
}

/** 把上游响应体丢掉。**必须做**：不 drain 会一直占着那条连接 */
const drain = (r) => r.body?.cancel?.().catch(() => {});

/**
 * 引擎统一响应体是 `{ result, error: { code, message, details } }`（§2.4）。
 * 把 error 翻成我们的 HttpError —— 让客户端看到的错误分类与其它接口一致。
 *
 * 403 如实透传：那是引擎侧路径权限拦下的，也就是**第一层隔离正在生效**。
 * 把它包成 502 会让「越权」看起来像「引擎坏了」，排查方向就全错了。
 *
 * 401 单独给一个 code：它意味着**重登之后引擎还是不认**（账号被停用、口令被改），
 * 与「引擎坏了」完全是两回事 —— 前者要管理员去看引擎的账号，后者去看容器。
 */
function unwrap(r, what) {
  if (r.status >= 200 && r.status < 300) return r.json?.result ?? null;
  const e = r.json?.error;
  const msg = e?.message || e?.code || `HTTP ${r.status}`;
  if (r.status === 403) throw new HttpError(403, `照片引擎拒绝了「${what}」：${msg}`, 'ENGINE_FORBIDDEN');
  if (r.status === 404) throw new HttpError(404, `照片引擎里没有「${what}」：${msg}`, 'ENGINE_NOT_FOUND');
  if (r.status === 401) {
    throw new HttpError(
      502,
      `照片引擎不认我们的账号（重登一次后仍被拒）：${msg} —— ` +
        '检查引擎里这个账号是否被停用、或口令是否被改过',
      'ENGINE_SESSION_FAILED',
    );
  }
  throw new HttpError(502, `照片引擎拒绝了「${what}」：${msg}`, 'ENGINE_ERROR');
}

/* ─────────────────────── 登录与凭据 ─────────────────────── */

async function engineLogin(username, password) {
  const r = await call('POST', api.login(), {
    body: { loginCredential: { username, password, rememberMe: true } },
  });
  const result = r.status >= 200 && r.status < 300 ? r.json?.result : null;
  if (!result?.sessionId) {
    const e = r.json?.error;
    throw new HttpError(
      502,
      `登录照片引擎失败（${r.status}${e?.message ? ` ${e.message}` : ''}）—— ` +
        '核对 ENGINE_ADMIN_USER / ENGINE_ADMIN_PASSWORD 是否为引擎里的有效账号',
      'ENGINE_LOGIN_FAILED',
    );
  }
  return { sessionId: result.sessionId, csrfToken: result.csrfToken ?? null };
}

/** 这个令牌在引擎侧要用哪把账号 */
function identityOf(principal) {
  if (!config.engine) {
    throw new HttpError(503, '照片引擎还没有接入 —— 管理员需要在服务端配置 ENGINE_URL 后重启', 'ENGINE_NOT_CONFIGURED');
  }
  if (principal?.kind === 'root' || principal?.kind === 'admin') {
    // 家庭管理员看全量，与引擎管理员账号对齐（`allowedDirsOf` 对这两种身份也返回根内全量）
    return { key: ADMIN_KEY, admin: true };
  }
  if (principal?.kind !== 'device' || !principal.userId) {
    throw new HttpError(403, '这个身份不能浏览照片引擎', 'NO_ENGINE_IDENTITY');
  }
  return { key: sessionKeyOf(principal.userId), memberId: principal.userId };
}

/**
 * 建号所需的路径权限模式（§2.3）。
 *
 *   members.dirs = ['爸爸', '共享/爸爸']  →  ['/爸爸*', '/共享/爸爸*']
 *   members.dirs = ['']（内置「家庭」）  →  ['/*']        ← 根内全量，升级前的老语义
 *   members.dirs = []                    →  []            ← 冻结这位成员：引擎侧也什么都看不到
 *
 * 末尾的 `*` 很关键：PiGallery2 里 `/爸爸` 只含该目录本身，`/爸爸*` 才含**其所有子目录**（§2.3）。
 * 漏掉这个星号，成员能看自己那一层却看不到里面的照片 —— 一个不报错的、彻底说不通的界面。
 */
export function permissionPatternsOf(dirs) {
  const out = [];
  for (const d of dirs) {
    let rel;
    try {
      rel = normalizeRelDir(d);
    } catch {
      continue; // 坏值只跳过它自己：不给权限（fail-closed），不让整批请求变成 500
    }
    out.push(rel ? `/${rel}*` : '/*');
  }
  return [...new Set(out)];
}

async function sessionFor(identity) {
  const hit = sessions.get(identity.key);
  if (hit && hit.expiresAt > Date.now()) return hit;

  const pending = sessionInflight.get(identity.key);
  if (pending) return pending; // 并发去重：见 sessionInflight 的注释

  const p = (async () => {
    // 等锁期间别人可能已经登好了（同一个 key 只会有一个 in-flight promise，
    // 但 cache 可能被 dropSession 清过，所以这里再确认一次）
    const again = sessions.get(identity.key);
    if (again && again.expiresAt > Date.now()) return again;
    const creds = identity.admin
      ? { user: config.engine.adminUser, password: config.engine.adminPassword }
      : await credentialsForMember(identity.memberId);
    const s = await engineLogin(creds.user, creds.password);
    const rec = { sessionId: s.sessionId, csrfToken: s.csrfToken, expiresAt: Date.now() + config.engine.sessionTtlMs };
    sessions.set(identity.key, rec);
    return rec;
  })();
  sessionInflight.set(identity.key, p);
  try {
    return await p;
  } finally {
    sessionInflight.delete(identity.key);
  }
}

/**
 * 成员的引擎凭据。库里没有就**懒建**。
 *
 * 为什么懒建而不是「接入引擎时一次性给所有老成员建号」：老部署里的成员
 * （包括升级迁移出来的内置「家庭」）在引擎接入之前就已经存在了，一次性迁移
 * 需要在启动路径上做网络调用 —— 引擎没起来服务就起不来，这个耦合不该存在。
 * 懒建把成本摊到「第一次真的要看画廊时」，而那条路径上本来就要调引擎。
 */
async function credentialsForMember(memberId) {
  const existing = users.engineCredsOf(memberId);
  if (existing) return existing;
  return provisionMember(memberId);
}

async function provisionMember(memberId) {
  const pending = inflight.get(memberId);
  if (pending) return pending; // 并发去重：等锁期间别人已经建好了
  const p = (async () => {
    const rec = users.get(memberId);
    if (!rec) throw new HttpError(404, `没有这个成员：${memberId}`, 'MEMBER_NOT_FOUND');
    const again = users.engineCredsOf(memberId); // 二次检查：等锁期间可能已被别的路径写好
    if (again) return again;

    const username = rec.id;
    const password = crypto.randomBytes(24).toString('base64url');
    const admin = await sessionFor({ key: ADMIN_KEY, admin: true });
    const r = await call('POST', api.createUser(), {
      session: admin,
      body: {
        newUser: {
          name: username,
          password,
          role: 'User',
          permissions: permissionPatternsOf(users.dirsOf(memberId)),
        },
      },
    });
    if (r.status < 200 || r.status >= 300) {
      const e = r.json?.error;
      throw new HttpError(
        502,
        `在照片引擎里给「${rec.name}」建账号失败（${r.status}${e?.message ? ` ${e.message}` : ''}）—— ` +
          '引擎的用户管理接口形状未核实（见 docs/PHOTO-MANAGER-PLAN.md §九）',
        'ENGINE_PROVISION_FAILED',
      );
    }
    users.setEngineCreds(memberId, username, password);
    return { user: username, password };
  })();
  inflight.set(memberId, p);
  try {
    return await p;
  } finally {
    inflight.delete(memberId);
  }
}

/**
 * 带会话的一次调用，处理「引擎把会话作废了」这种正常现象。
 *
 * 重登**只重试一次**：引擎持续回 401（比如账号被停用）时无限重试就是死循环，
 * 会把我们的单进程服务拖住。那比回一个 401 严重得多。
 */
async function withSession(identity, method, makeUrl, { body, raw = false } = {}, allowRetry = true) {
  const session = await sessionFor(identity);
  const r = await call(method, makeUrl(), { body, session, raw });
  if (r.status === 401 && allowRetry) {
    sessions.delete(identity.key);
    if (raw) await drain(r);
    return withSession(identity, method, makeUrl, { body, raw }, false);
  }
  return r;
}

/* ─────────────────────── 路径：第二层隔离 + 映射 ─────────────────────── */

/**
 * 把客户端给的位置收进「这个令牌有权看」的范围。**这是第二层隔离**（§3.6）。
 *
 * 与写路径的 `gateway()` 同一套判据（`allowedDirsOf` + `within`），但**不查第③道闸
 * （目录是否已存在）**：浏览是读，读一个还不存在的目录只该回 404，
 * 不该回「管理员还没创建存放位置」—— 那是写路径的语义，用在读上会误导。
 */
export function resolveView(principal, virtual, { required = false } = {}) {
  if (!config.engine) {
    throw new HttpError(503, '照片引擎还没有接入 —— 管理员需要在服务端配置 ENGINE_URL 后重启', 'ENGINE_NOT_CONFIGURED');
  }
  const root = config.roots[0].virtual;
  const allowed = allowedDirsOf(principal, root);
  if (!allowed.length) {
    throw new HttpError(403, '这个成员还没有被分配存储位置，请联系管理员', 'NO_DIR_ASSIGNED');
  }

  const given = virtual === undefined || virtual === null || virtual === '';
  if (given && required) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
  let v;
  if (given) {
    v = allowed[0]; // 不指定就是「我的默认目录」——副模式的画廊第一次进来走这条
  } else {
    try {
      v = normalizeVirtual(String(virtual));
    } catch (e) {
      throw new HttpError(400, e.message, e.code || 'BAD_PATH');
    }
  }

  if (!within(v, root)) throw new HttpError(403, `没有权限浏览该位置：${v}`, 'OUT_OF_ROOT');
  if (!allowed.some((d) => within(v, d))) {
    throw new HttpError(403, `没有权限浏览该位置：${v}`, 'OUT_OF_MEMBER_DIR');
  }
  return v;
}

/**
 * 我们的虚拟路径 → 引擎侧路径。
 *
 * 引擎把**我们的唯一根**以只读挂进 `/app/data/images`（§3.3 / §4.1），
 * 所以引擎眼里的 `/爸爸/照片` 就是我们眼里的 `/chunchu/爸爸/照片`。差的就是根前缀。
 *
 * 刻意「减前缀」而不是「replace 一遍字符串」：`within()` 已经按路径段判过归属，
 * 直接切掉 root.length 个字符在数学上就等于减去前缀，不会出现
 * 「/chunchu2 被当成 /chunchu 的子目录」那种前缀陷阱（`within` 的注释里记着这个坑）。
 */
export function toEnginePath(virtual) {
  const root = config.roots[0].virtual;
  const v = normalizeVirtual(virtual);
  if (!within(v, root)) {
    throw new HttpError(403, `位置不在引擎的只读挂载范围内：${v}`, 'OUT_OF_ROOT');
  }
  if (v === root) return ENGINE_ROOT;
  return v.slice(root.length);
}

/** 我们的根 → 引擎根。给「引擎里的路径」反查我们这边用（目录项拼接） */
const joinVirtual = (virtual, name) => path.posix.join(virtual, String(name));

/* ─────────────────────── 响应整形 ─────────────────────── */

/**
 * 把引擎的目录响应翻译成**我们自己的形状**。
 *
 * 为什么不直接把引擎 JSON 透传给 App：引擎 JSON 的形状随版本变（§九），
 * 而 App 是按我们的契约写的。翻译层放在这里，引擎升级时客户端零改动 ——
 * 这也是「日后换 Immich，App 一行不用改」（§0.4）能成立的前提。
 */
function shapeDir(virtual, enginePath, result) {
  const directories = Array.isArray(result?.directories) ? result.directories : [];
  const media = Array.isArray(result?.media) ? result.media : [];
  return {
    path: virtual,
    enginePath,
    directories: directories
      .map((d) => ({ name: d?.name ?? null, path: d?.name ? joinVirtual(virtual, d.name) : null }))
      .filter((d) => d.name && d.path),
    media: media.map(shapeMedia).filter((m) => m.name),
    count: { directories: directories.length, media: media.length },
  };
}

/**
 * ★ 单张媒体的字段名**未核实**（§九）。
 *
 * `takenAt` 刻意「按可能性依次取，取不到就 null」：宁可让 App 回落到文件时间，
 * 也不要编一个假的拍摄时间 —— 那是「看起来对的错数据」，比缺数据更难发现。
 */
const shapeMedia = (m) => ({
  name: m?.name ?? null,
  type: m?.type ?? null, // 引擎用 'photo' / 'video'
  size: m?.size ?? null,
  takenAt: m?.creationDate ?? m?.creationDateMs ?? m?.metadata?.creationDate ?? null,
  width: m?.metadata?.size?.width ?? null,
  height: m?.metadata?.size?.height ?? null,
  keywords: Array.isArray(m?.metadata?.keywords) ? m.metadata.keywords : [],
});

/**
 * ★ 搜索 DTO **未核实**（§九）。§4.7 说明：PiGallery2 是目录优先，
 * **没有现成的「时间线分页」接口**，时间线要靠 search 按日期倒序分页再在客户端分组。
 * 所以这里是整条照片链上唯一一处真实多出来的工作，字段名以源码为准 —— 只改这一个函数。
 */
function buildSearchDto({ text, enginePath, from, to, limit, offset }) {
  const dto = {
    type: 'media',
    searchText: text || null,
    searchType: text ? 'any' : null,
    directory: enginePath,
    maxItems: limit,
    // 引擎按页翻，我们对外仍用 offset/limit（与文件接口一致），换算在这里
    page: Math.floor(offset / Math.max(1, limit)),
  };
  if (from !== undefined && from !== null) dto.minDate = from;
  if (to !== undefined && to !== null) dto.maxDate = to;
  // 时间线要的是「最近的先出现」，与文件列表的默认排序不同，所以显式给出
  dto.sorting = { by: 'date', order: 'DESC' };
  return dto;
}

const intOr = (v, dflt, { min = 0, max = 100_000 } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

/* ─────────────────────── 对外能力 ─────────────────────── */

export const engine = {
  /** 这一层在不在。null 引擎时全部能力如实降级 */
  get enabled() {
    return Boolean(config.engine);
  },

  /** 给 App 看的接入状态。**不回显引擎地址与任何凭据** —— 设备端不需要知道引擎在哪 */
  info() {
    return config.engine
      ? { configured: true, mode: config.engine.mode }
      : { configured: false };
  },

  resolveView,
  toEnginePath,

  /** 列目录（引擎是「目录即相册」，这就是相册列表） */
  async listDir(principal, virtual) {
    const view = resolveView(principal, virtual);
    const enginePath = toEnginePath(view);
    const r = await withSession(identityOf(principal), 'GET', () => api.content(enginePath));
    return shapeDir(view, enginePath, unwrap(r, `列出 ${view}`));
  },

  /**
   * 取缩略图 / 原图。返回 `{ status, contentType, contentLength, stream }`，
   * 由路由层直接回给 App。
   *
   * **不把图片读进内存**：缩略图几百 KB、原图可能几十 MB，而 NAS 上是单进程服务。
   * 走流式：上游 → 我们 → App，全程不落缓冲区。
   */
  async openMedia(principal, virtual, { size } = {}) {
    const view = resolveView(principal, virtual, { required: true });
    const enginePath = toEnginePath(view);
    const r = await withSession(identityOf(principal), 'GET', () => api.content(enginePath, size), { raw: true });
    if (!r.ok) {
      // 上游的 body 必须收掉，否则这条连接一直挂着
      const text = await r.text().catch(() => '');
      await drain(r);
      let msg = text.slice(0, 200);
      try {
        msg = JSON.parse(text)?.error?.message || msg;
      } catch {}
      const code =
        r.status === 403 ? 'ENGINE_FORBIDDEN'
          : r.status === 404 ? 'ENGINE_NOT_FOUND'
            : r.status === 401 ? 'ENGINE_SESSION_FAILED'
              : 'ENGINE_MEDIA_FAILED';
      throw new HttpError(
        r.status === 403 || r.status === 404 ? r.status : 502,
        `照片引擎给不出这张图（${r.status}）${msg ? `：${msg}` : ''}`,
        code,
      );
    }
    return {
      status: 200,
      contentType: r.headers.get('content-type') || 'application/octet-stream',
      contentLength: r.headers.get('content-length'),
      stream: Readable.fromWeb(r.body),
    };
  },

  /** 搜索（文件名 / 日期）。时间线分页也走它（§4.7） */
  async search(principal, params = {}) {
    const view = resolveView(principal, params.path);
    const enginePath = toEnginePath(view);
    const limit = intOr(params.limit, 100, { min: 1, max: 500 });
    const offset = intOr(params.offset, 0);
    const dto = buildSearchDto({
      text: params.text ? String(params.text).slice(0, 200) : '',
      enginePath,
      from: params.from,
      to: params.to,
      limit,
      offset,
    });
    const r = await withSession(identityOf(principal), 'GET', () => api.search(dto));
    const result = unwrap(r, '搜索照片');
    const list = Array.isArray(result) ? result : Array.isArray(result?.media) ? result.media : [];
    return { path: view, limit, offset, media: list.map(shapeMedia).filter((m) => m.name), count: list.length };
  },

  async autocomplete(principal, text) {
    resolveView(principal, undefined); // 先过隔离：无权看照片的人也不该拿到联想词
    const q = String(text ?? '').slice(0, 100);
    if (!q) return { terms: [] };
    const r = await withSession(identityOf(principal), 'GET', () => api.autocomplete(q));
    const result = unwrap(r, '搜索联想');
    const terms = Array.isArray(result) ? result.map((t) => String(t)) : [];
    return { terms };
  },

  /**
   * 触发引擎重索引（「传到就能看见」的加速器，§4.3）。
   *
   * **失败只记日志、绝不抛。** 它不是正确性依赖：引擎自己有
   * `cachedFolderTimeout`（默认 1 小时）兜底，最迟一小时也会出现。
   * 让一次重索引失败把上传结果改写成失败，等于拿「快一点」换「上传白传了」。
   */
  async reindex(reason = '') {
    if (!config.engine) return { skipped: true, reason: 'not-configured' };
    try {
      const session = await sessionFor({ key: ADMIN_KEY, admin: true });
      const r = await call('GET', api.reindex(), { session });
      if (r.status >= 300) {
        console.warn(`[engine] 触发重索引返回 ${r.status}（${reason}）—— 等引擎按 cachedFolderTimeout 自动重扫`);
        return { ok: false, status: r.status };
      }
      return { ok: true };
    } catch (e) {
      console.warn(`[engine] 触发重索引失败（${reason}）：${e.message}`);
      return { ok: false, error: e.message };
    }
  },

  /* ── 成员 ↔ 引擎账号的同步。三处调用点都在 tokens.js 的成员接口上 ── */

  /**
   * 建号（或确认已建）。**不抛** —— 由调用方决定怎么把失败告诉管理员。
   *
   * 为什么建成员不该因为它失败而失败：成员是本地概念（数据归属），
   * 引擎账号只是「能不能看画廊」。因为引擎没起来就建不了成员，
   * 会把一个可选能力的故障升级成核心功能不可用。
   */
  async ensureMember(memberId) {
    if (!config.engine) return { skipped: true, reason: 'not-configured' };
    try {
      const c = await provisionMember(memberId);
      return { ok: true, engineUser: c.user };
    } catch (e) {
      console.warn(`[engine] 给成员 ${memberId} 建引擎账号失败：${e.message}`);
      return { ok: false, error: e.message };
    }
  },

  /**
   * 改分配之后同步引擎侧路径权限，并作废该成员的缓存会话。
   *
   * 不作废会话的话，引擎可能还在用它登录时算出来的旧权限 ——
   * 于是「管理员改了分配、界面也显示改了、但家人还能看到旧目录」，
   * 而这种不一致**不报任何错**。这正是本项目最忌讳的静默断链。
   */
  async syncPermissions(memberId) {
    if (!config.engine) return { skipped: true, reason: 'not-configured' };
    const rec = users.get(memberId);
    if (!rec) return { skipped: true, reason: 'member-gone' };
    try {
      const creds = users.engineCredsOf(memberId) ?? (await provisionMember(memberId));
      const admin = await sessionFor({ key: ADMIN_KEY, admin: true });
      const permissions = permissionPatternsOf(users.dirsOf(memberId));
      const r = await call('PUT', api.user(creds.user), { session: admin, body: { user: { permissions } } });
      if (r.status < 200 || r.status >= 300) {
        const e = r.json?.error;
        throw new Error(`HTTP ${r.status}${e?.message ? ` ${e.message}` : ''}`);
      }
      dropSession(sessionKeyOf(memberId));
      return { ok: true, permissions };
    } catch (e) {
      console.warn(`[engine] 同步成员 ${memberId} 的引擎权限失败：${e.message}`);
      return { ok: false, error: e.message };
    }
  },

  /**
   * 删成员时回收引擎账号。
   * **删失败就保留凭据**（不清 `engine_*`）：清了映射等于丢掉唯一线索，
   * 引擎里会留下一个谁也认不出来的孤儿账号。留着下一次还能重试。
   */
  async removeMember(memberId) {
    if (!config.engine) return { skipped: true, reason: 'not-configured' };
    const creds = users.engineCredsOf(memberId);
    dropSession(sessionKeyOf(memberId));
    if (!creds) return { skipped: true, reason: 'never-provisioned' };
    try {
      const admin = await sessionFor({ key: ADMIN_KEY, admin: true });
      const r = await call('DELETE', api.user(creds.user), { session: admin });
      // 404 = 引擎里本来就没有，同样算删干净了（幂等）
      if (r.status >= 300 && r.status !== 404) {
        const e = r.json?.error;
        throw new Error(`HTTP ${r.status}${e?.message ? ` ${e.message}` : ''}`);
      }
      users.clearEngineCreds(memberId);
      return { ok: true };
    } catch (e) {
      console.warn(`[engine] 回收成员 ${memberId} 的引擎账号失败：${e.message}（凭据已保留，可重试）`);
      return { ok: false, error: e.message };
    }
  },

  /**
   * 一致性对账：我们的成员 ↔ 引擎账号。
   *
   * 这是「静默断链」的**探针**（§4.2 / §7）：成员漏配引擎账号时，
   * 他上传的照片永远不进引擎、画廊里永远看不见，而**没有任何报错**。
   * 这个接口把这件不可见的事变成一张可读的清单。
   */
  async reconcile() {
    if (!config.engine) return { configured: false };
    const members = users.list().map((u) => {
      const creds = users.engineCredsOf(u.id);
      return {
        id: u.id,
        name: u.name,
        builtin: u.id === 'family',
        dirs: users.dirsOf(u.id),
        engineUser: creds ? creds.user : null,
        provisioned: Boolean(creds),
        expectedPermissions: permissionPatternsOf(users.dirsOf(u.id)),
      };
    });
    const out = {
      configured: true,
      mode: config.engine.mode,
      members,
      missing: members.filter((m) => !m.provisioned).map((m) => m.id),
      engineReachable: false,
      engineUsers: null,
      error: null,
    };
    try {
      const admin = await sessionFor({ key: ADMIN_KEY, admin: true });
      const r = await withSession({ key: ADMIN_KEY, admin: true }, 'GET', () => api.users());
      const result = unwrap(r, '列出引擎用户');
      const list = Array.isArray(result) ? result : Array.isArray(result?.users) ? result.users : [];
      out.engineReachable = true;
      out.engineUsers = list.map((u) => u?.name ?? null).filter(Boolean);
      const known = new Set(out.engineUsers);
      out.orphans = members
        .filter((m) => m.provisioned && !known.has(m.engineUser))
        .map((m) => m.engineUser);
    } catch (e) {
      out.error = e.message;
    }
    return out;
  },
};

/**
 * 启动自检用的一次性探针。**超时只有 2 秒**（不是 15 秒）：
 * 它挡在服务启动的路上，引擎没起来时不该让启动等一整个转发超时。
 */
export async function probeEngine() {
  if (!config.engine) return { level: 'skipped', note: '未接入（照片层不启用）' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2000);
  try {
    // 只验「连得上、认得出这是引擎」。不登录 —— 自检不该因为凭据暂时不对而报红，
    // 那会把「配置错了」和「引擎没起来」两件事混成一句。
    const r = await fetch(api.login(), { method: 'GET', signal: ac.signal });
    return r.status < 500
      ? { level: 'ok', note: `已接入（mode=${config.engine.mode}, ${config.engine.url}${config.engine.apiPath}）` }
      : { level: 'unreachable', note: `引擎回了 ${r.status} —— 检查 ENGINE_URL 是否指向 PiGallery2` };
  } catch (e) {
    return { level: 'unreachable', note: `连不上 ${config.engine.url}（${e.message}）` };
  } finally {
    clearTimeout(timer);
  }
}
