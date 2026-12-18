import crypto from 'node:crypto';
import { config } from '../config.js';
import { HttpError, json, readJson } from '../http.js';
import { settings, users, tokens, invites, audit, DEFAULT_USER_ID, now, tx } from '../db.js';
import { requireRoot, newToken, tokenHash, tokenPrefix, authLimiter, clientIp, TOKEN_SCOPES } from '../auth.js';
import { hashPassword, verifyPassword, checkPasswordStrength } from '../password.js';
import { describeAllowed } from '../paths.js';

/**
 * 家庭配置与管理员会话（主副模式的地基，见 docs/MODE-REFACTOR-PLAN.md 阶段 1）。
 *
 * 两件事刻意放在同一个模块里，因为它们共享同一个前提：
 * **配置的唯一真相在服务端**，客户端只做缓存与展示。
 *
 *   - 家庭配置（落点 / 策略 / 来源开关 / 加密开关）—— 副模式读，主模式写
 *   - 管理员密码与**会话令牌** —— 副模式内隐藏入口 + 密码换短期凭据
 *
 * 为什么用「会话令牌」而不是把主令牌交给 App：
 * 主令牌是**最终逃生通道**（设备令牌全吊销了、唯一那台手机丢了，还靠它进来重签发）。
 * 它落到任何本地存储里，等于把逃生通道交给任何一个能翻到那个文件的人。
 * 会话令牌可以单独吊销、12 小时自动过期，风险面小一个量级。
 */

const FAMILY_CONFIG_KEY = 'family.config';
const FAMILY_NAME_KEY = 'family.name';
const ADMIN_PWD_KEY = 'admin.pwd';

/** 管理员会话有效期。默认 12 小时，可由 NAS_ADMIN_SESSION_TTL_MS 调整（见 config.js） */
export const ADMIN_SESSION_TTL_MS = config.adminSessionTtlMs;

/** 家庭配置体积上限。它是「一份整体快照」，不该长成一个能塞东西的仓库 */
/* ─────────── 邀请家人：一次性邀请码 ─────────── */

/**
 * 邀请码字母表（Crockford base32）：`0-9` + 去掉 `I / L / O / U` 的 22 个字母。
 *
 * **长度正好 32 是硬要求**，不是审美：生成时是「随机字节 % 32」，
 * 只有长度整除 256 时每一位才均匀。写成一个 31 字符的字母表
 * （比如「去掉 0/O/1/I/L」那种更直觉的写法）看起来差不多，
 * 实际会让前 8 个字符的出现概率高一倍 —— 那是**静默的熵损失**，
 * 没有任何报错，只是码比你以为的更好猜。
 *
 * 去掉那四个的理由：
 *   - `O` 与 `0`、`I`/`L` 与 `1` 形近，手抄必错。每组**只留一个**（留的是数字），
 *     所以不存在「到底是哪个」的歧义 —— 这也是为什么 0 和 1 反而保留着。
 *   - `U`：Crockford 原始设计里为了避免随机拼出不雅词而剔除，
 *     而我们的码是要念给家人听的，同样适用。
 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/**
 * 每字节取低 5 位 → 一个字符。`randomBytes(16)` 就是 16 个字符 / 80 bit。
 *
 * ⚠️ 这里容易写错的是「10 字节 = 80 bit，所以取 10 字节」——
 * 那算的是 base32 的**信息量**（10×8/5 = 16 字符），而不是「一个字节出几个字符」。
 * 每字节只出一个字符时，字符数就等于字节数，而 `% 32` 抹掉的高 3 位不会
 * 变成熵 —— 10 字节只有 50 bit，远不够这个免鉴权端点用。
 * 因此取 16 字节：256 能被 32 整除，`% 32` 无偏，有效熵正好 80 bit。
 */
const CODE_BYTES = 16;
/** 16 字符，与 CODE_BYTES 相等（每字节一字符） */
const CODE_LEN = CODE_BYTES;

const INVITE_TTL_DEFAULT_MS = 30 * 60_000;
const INVITE_TTL_MIN_MS = 5 * 60_000;
const INVITE_TTL_MAX_MS = 7 * 24 * 3600_000;

/** 生成码（不带分隔符的原文）。分组只是给人看的，存库与校验一律用原文 */
function newInviteCode() {
  const buf = crypto.randomBytes(CODE_BYTES);
  let raw = '';
  for (const b of buf) raw += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return raw;
}

/**
 * 分组显示：16 字符 → 4 组 `XXXX-XXXX-XXXX-XXXX`。
 * 手抄按组抄比抄 16 个连着的字符可靠得多，出错时也容易看出是哪一组错。
 */
const groupCode = (raw) => (raw.match(/.{1,4}/g) ?? []).join('-');

/**
 * 归一化用户输入：去掉空格 / 横线 / 下划线，转大写。
 *
 * **不做「O→0」「I→1」之类的自动纠正**：字母表里 O/I/L/U 都不存在，
 * 所以用户输入了它们只说明**抄错了**，而猜成哪个字符都可能猜反 ——
 * 猜错的结果与「直接重抄一遍」完全一样，却多了一次静默的猜测。
 * 返回 null = 这串东西根本不是邀请码。
 */
function normalizeCode(v) {
  const t = String(v ?? '').replace(/[\s\-_]+/g, '').toUpperCase();
  if (t.length !== CODE_LEN) return null;
  for (const ch of t) if (!CODE_ALPHABET.includes(ch)) return null;
  return t;
}

function cleanInviteScope(v) {
  const t = v === undefined || v === null || v === '' ? 'full' : String(v).trim();
  if (!TOKEN_SCOPES.includes(t)) {
    throw new HttpError(400, `scope 只能是 ${TOKEN_SCOPES.join(' / ')}`, 'BAD_SCOPE');
  }
  // 纵深防御：`admin` 目前不在 TOKEN_SCOPES 里，所以上面已经拦住了。
  // 留着这一行是因为「以后有人往枚举里加了 admin」是个很容易发生的改动，
  // 而邀请码能签出管理凭据是这里最不该出现的后果。
  if (t === 'admin') throw new HttpError(400, '邀请码不能签发管理员权限', 'BAD_SCOPE');
  return t;
}

function clampTtl(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return INVITE_TTL_DEFAULT_MS;
  return Math.min(INVITE_TTL_MAX_MS, Math.max(INVITE_TTL_MIN_MS, Math.round(n)));
}

/**
 * 邀请的对外形状。**不含完整码** —— 服务端只存 sha256，本来也拿不出来。
 * `codePrefix` 是给人对号用的：「刚才那个 7K2M 开头的码」。
 *
 * `remainMs` 由服务端算：客户端拿 `expiresAt` 自己减本机时间，
 * 会在手机时钟不准时显示成负数或永远用不完。
 */
function shapeInvite(r, at) {
  const status = r.used_at
    ? 'used'
    : r.revoked_at
      ? 'revoked'
      : r.expires_at <= at
        ? 'expired'
        : 'active';
  const u = users.get(r.user_id);
  return {
    id: r.id,
    codePrefix: r.code_prefix,
    status,
    scope: r.scope || 'full',
    userId: r.user_id,
    memberName: u?.name ?? null,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at ?? null,
    revokedAt: r.revoked_at ?? null,
    createdBy: r.created_by ?? null,
    remainMs: Math.max(0, r.expires_at - at),
  };
}

const CONFIG_MAX_BYTES = 64 * 1024;

/** 不允许上传到服务端的字段：加密口令必须只留在手机本地（见方案 3.4） */
const CRYPTO_SECRET_KEYS = ['password', 'passphrase', 'pwd', 'key', 'secret', 'pin', 'salt'];

const EMPTY_CONFIG = {
  version: 0,
  updatedAt: null,
  targets: {},
  policy: {},
  sources: {},
  crypto: { enabled: false },
};

/**
 * 读家庭配置。
 *
 * 坏值**不静默回落成默认** —— 那会让「配置被写坏了」表现成「设置莫名其妙回到出厂」。
 * 而是原样报出 `broken: true`，让主模式能看到并重写一次修好它。
 * （同一条纪律见 config.js：半份配置比没有配置更危险。）
 */
function readConfig() {
  const raw = settings.get(FAMILY_CONFIG_KEY, null);
  if (!raw) return { ...EMPTY_CONFIG };
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object' && !Array.isArray(v)) return { ...EMPTY_CONFIG, ...v };
  } catch {}
  return { ...EMPTY_CONFIG, broken: true };
}

/**
 * 校验写入的家庭配置。
 *
 * 结构（targets 里每个落点的规则长什么样）留给客户端定义 ——
 * 服务端在这里只保证三件事：**是对象、不是加密口令、体积可控**。
 * 把业务结构也钉死在服务端，会让「加一个来源」变成服务端改动，
 * 而这份配置本来就是为了让主模式能自己改。
 */
function cleanPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是一个 JSON 对象', 'BAD_CONFIG');
  }
  const out = {};
  for (const key of ['targets', 'policy', 'sources', 'crypto']) {
    if (body[key] === undefined) continue;
    const v = body[key];
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new HttpError(400, `family.config.${key} 必须是对象`, 'BAD_CONFIG');
    }
    out[key] = v;
  }
  if (out.crypto && out.crypto.enabled !== undefined && typeof out.crypto.enabled !== 'boolean') {
    throw new HttpError(400, 'crypto.enabled 必须是布尔值', 'BAD_CONFIG');
  }
  // 加密口令绝不上移：上移了服务端就能解密，加密就白做了。
  // 与其靠「客户端别忘了别传」，不如在这里直接拒收 —— 一次误传就是一次永久泄露。
  if (out.crypto) {
    for (const k of CRYPTO_SECRET_KEYS) {
      if (out.crypto[k] !== undefined) {
        throw new HttpError(
          400,
          `crypto.${k} 不能上传到服务端：加密口令只留在手机本地，否则服务端能解密，加密失去意义`,
          'CRYPTO_SECRET_REJECTED',
        );
      }
    }
  }
  return out;
}

export function register(router) {
  /* ---------------- 家庭配置 ---------------- */

  /** 读家庭配置。副模式在「连接成功后 + 每次进前台」调它 */
  router.add('GET', '/api/v1/family/config', async (req, res) => {
    const c = readConfig();
    json(res, 200, { ok: true, ...c });
  });

  /** 写家庭配置。主令牌或管理员会话；version 自增，客户端据此判断要不要覆盖本地缓存 */
  router.add('PUT', '/api/v1/family/config', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const patch = cleanPatch(await readJson(req, config.maxBodyBytes));
    const cur = readConfig();
    const next = { ...cur, ...patch };
    delete next.broken;
    next.version = Number(cur.version || 0) + 1;
    next.updatedAt = now();

    const text = JSON.stringify(next);
    if (Buffer.byteLength(text, 'utf8') > CONFIG_MAX_BYTES) {
      throw new HttpError(413, `家庭配置超过 ${CONFIG_MAX_BYTES} 字节上限`, 'CONFIG_TOO_LARGE');
    }
    settings.set(FAMILY_CONFIG_KEY, text);
    audit.add({
      actor: ctx.principal?.name ?? null,
      action: 'family-config',
      target: `v${next.version}`,
      ip: clientIp(req),
      detail: Object.keys(patch).join(',') || '(空)',
    });
    json(res, 200, { ok: true, version: next.version, updatedAt: next.updatedAt, ...next });
  });

  /* ---------------- 家庭信息 ---------------- */

  /**
   * 家庭名 / 成员数 / 「我是谁」。副模式的「我的」页只显示这三样（只读）。
   *
   * `storageReady` 是给副模式用的那一格：它的存放位置还没被管理员创建出来时，
   * 备份页要能提前说「家里的存放位置还没准备好，请联系管理员」，
   * 而不是等用户点下备份、传了几百 MB 才报错。
   */
  router.add('GET', '/api/v1/family/info', async (req, res, p, ctx) => {
    const who = ctx.principal;
    const isAdmin = who?.kind === 'root' || who?.kind === 'admin';
    const me = who?.kind === 'device' ? users.get(who.userId) : null;
    const dirs = await describeAllowed(who, config.roots);
    json(res, 200, {
      ok: true,
      name: settings.get(FAMILY_NAME_KEY, '我的家庭'),
      members: users.list().length,
      member: me ? { id: me.id, name: me.name } : null,
      mode: isAdmin ? 'admin' : 'guest',
      /** 有没有至少一个「已存在、可写」的存放位置。副模式据此提前提示 */
      storageReady: dirs.some((d) => d.exists),
      dirs: dirs.map((d) => d.virtual),
    });
  });

  /* ---------------- 管理员密码与会话 ---------------- */

  /** 是否已经设过管理员密码（客户端据此决定显示「设置」还是「输入」） */
  router.add('GET', '/api/v1/admin/status', async (req, res) => {
    json(res, 200, {
      ok: true,
      passwordSet: Boolean(settings.get(ADMIN_PWD_KEY, null)),
      sessions: tokens.listSessions().filter((s) => !s.revoked_at).length,
      ttlMs: ADMIN_SESSION_TTL_MS,
    });
  });

  /**
   * 首次设置 / 修改管理员密码。
   *
   * 两类调用者区别对待（这是刻意的，不是漏洞）：
   *   - 主令牌：**无条件可改**。它就是逃生通道 —— 忘了口令只能靠它，
   *     如果连它也要旧口令，忘了就彻底锁死，只能改库。
   *   - 管理员会话：必须带旧口令。否则任何一次「会话还开着」就能把口令换掉。
   */
  router.add('POST', '/api/v1/admin/password', async (req, res, p, ctx) => {
    const who = requireRoot(ctx);
    const body = await readJson(req, config.maxBodyBytes);
    const stored = settings.get(ADMIN_PWD_KEY, null);

    if (stored && who.kind === 'admin' && !verifyPassword(body.oldPassword, stored)) {
      throw new HttpError(401, '旧密码不对', 'BAD_OLD_PASSWORD');
    }
    const weak = checkPasswordStrength(body.password);
    if (weak) throw new HttpError(400, weak, 'WEAK_PASSWORD');

    settings.set(ADMIN_PWD_KEY, hashPassword(body.password));
    audit.add({
      actor: who.name ?? null,
      action: stored ? 'admin-password-change' : 'admin-password-init',
      ip: clientIp(req),
    });
    json(res, 200, { ok: true, changed: Boolean(stored) });
  });

  /**
   * 用管理员密码换一把**会话令牌**。这是全项目第二个免鉴权接口
   * （另一个是 `/ping`），所以它必须自己把限速兜住 ——
   * 6 位数字 PIN 只有一百万种，不限速的话几秒就能穷举完。
   */
  router.add('POST', '/api/v1/admin/login', async (req, res, p, ctx) => {
    const ip = ctx.ip || clientIp(req) || 'unknown';
    const wait = authLimiter.blockedFor(ip, now());
    if (wait > 0) {
      const e = new HttpError(429, `密码错误次数过多，请 ${Math.ceil(wait / 1000)} 秒后再试`, 'RATE_LIMITED');
      e.retryAfter = Math.ceil(wait / 1000);
      throw e;
    }
    const stored = settings.get(ADMIN_PWD_KEY, null);
    if (!stored) {
      throw new HttpError(
        409,
        '还没有设置管理员密码。先用主令牌连接，在「我的 → 管理员密码」里设置一次。',
        'ADMIN_PWD_NOT_SET',
      );
    }
    const body = await readJson(req, config.maxBodyBytes);
    if (!verifyPassword(body.password, stored)) {
      authLimiter.fail(ip, now());
      throw new HttpError(401, '管理员密码不对', 'BAD_PASSWORD');
    }
    authLimiter.succeed(ip);

    const t = newToken();
    const id = crypto.randomUUID();
    const expiresAt = now() + ADMIN_SESSION_TTL_MS;
    tokens.create({
      id,
      name: '管理员会话',
      hash: tokenHash(t),
      prefix: tokenPrefix(t),
      scope: 'full',
      kind: 'admin',
      expiresAt,
      userId: DEFAULT_USER_ID,
    });
    audit.add({ actor: '管理员会话', action: 'admin-login', target: id, ip, detail: `expiresAt=${expiresAt}` });

    json(res, 201, {
      ok: true,
      /** ⚠️ 只此一次。服务端只存哈希，丢了只能重新登一次 */
      token: t,
      tokenPrefix: tokenPrefix(t),
      kind: 'admin',
      scope: 'full',
      expiresAt,
      ttlMs: ADMIN_SESSION_TTL_MS,
      warning: '会话令牌只显示这一次，且会在到期后自动失效。',
    });
  });

  /** 登出：吊销当前会话令牌。主令牌不是会话，没有可吊销的东西 */
  router.add('POST', '/api/v1/admin/logout', async (req, res, p, ctx) => {
    const who = ctx.principal;
    if (who?.kind !== 'admin') {
      return json(res, 200, { ok: true, revoked: false, note: '主令牌本身不是会话，无需登出' });
    }
    tokens.revoke(who.id);
    audit.add({ actor: who.name ?? null, action: 'admin-logout', target: who.id, ip: clientIp(req) });
    json(res, 200, { ok: true, revoked: true, id: who.id });
  });

  /* ─────────── 邀请家人 ─────────── */

  /**
   * 签发一把一次性邀请码。**取代**了早先「把自己的设备令牌编进二维码」的做法：
   * 那样发出去的是**你自己的凭据**，家人手机拿着一把和你一样的令牌，
   * 出问题时你没法只收掉他那台。
   *
   * 现在每台设备各持一把、可单独吊销，而邀请码本身用过即废。
   */
  router.add('POST', '/api/v1/family/invite', async (req, res, p, ctx) => {
    const who = requireRoot(ctx);
    const body = await readJson(req, config.maxBodyBytes);

    const userId = String(body.userId ?? '').trim() || DEFAULT_USER_ID;
    const user = users.get(userId);
    if (!user) throw new HttpError(404, '没有这个成员。先在「家庭成员」里创建，再邀请。', 'MEMBER_NOT_FOUND');

    const scope = cleanInviteScope(body.scope);
    const ttlMs = clampTtl(body.ttlMs);
    const raw = newInviteCode();
    const id = crypto.randomUUID();
    const expiresAt = now() + ttlMs;

    invites.create({
      id,
      hash: tokenHash(raw),
      prefix: raw.slice(0, 4),
      userId,
      scope,
      expiresAt,
      createdBy: who.name ?? '主令牌',
    });
    audit.add({
      actor: who.name ?? null,
      action: 'invite-create',
      target: user.name,
      ip: clientIp(req),
      detail: `scope=${scope} ttlMs=${ttlMs}`,
    });

    json(res, 201, {
      ok: true,
      id,
      /** 给人看 / 手抄的形式（带分组） */
      code: groupCode(raw),
      /**
       * 给二维码用的原文（不带分隔符）。
       * 两者都给：分组是给眼睛的，原文是给编码器的 ——
       * 让客户端去做「去掉横线」这种转换，等于让每个端各写一遍归一化。
       */
      rawCode: raw,
      codePrefix: raw.slice(0, 4),
      userId,
      memberName: user.name,
      scope,
      expiresAt,
      ttlMs,
      warning: '这个码只能用一次，过期自动失效。再要一把就重新生成。',
    });
  });

  /**
   * 家人扫码 / 手输兑换。**全项目第三个免鉴权接口**
   * （前两个是 `GET /ping` 与 `POST /admin/login`）——
   * 扫码那一刻家人手机上还没有任何凭据，这正是邀请码存在的意义。
   * 所以限速必须自己兜住：码有 80 bit，但不限速就等于允许无限次地试。
   */
  router.add('POST', '/api/v1/family/invite/redeem', async (req, res, p, ctx) => {
    const ip = ctx.ip || clientIp(req) || 'unknown';
    const wait = authLimiter.blockedFor(ip, now());
    if (wait > 0) {
      const e = new HttpError(429, `邀请码错误次数过多，请 ${Math.ceil(wait / 1000)} 秒后再试`, 'RATE_LIMITED');
      e.retryAfter = Math.ceil(wait / 1000);
      throw e;
    }

    const body = await readJson(req, config.maxBodyBytes);
    const fail = (status, msg, code) => {
      authLimiter.fail(ip, now());
      throw new HttpError(status, msg, code);
    };

    const code = normalizeCode(body.code);
    if (!code) fail(400, `邀请码格式不对（应当是 ${CODE_LEN} 位字母或数字）`, 'BAD_CODE');

    const rec = invites.byHash(tokenHash(code));
    if (!rec) fail(404, '这个邀请码不对，请核对后重输，或让管理员重新生成', 'INVITE_NOT_FOUND');
    /**
     * 下面四种为什么不合并成一句「邀请码无效」：
     * 家人就在管理员旁边，扫不过去时「已经用过了」「已经过期了」
     * 能让人立刻知道该做什么。而 80 bit 的码不存在「靠错误文案枚举有效码」的风险
     * —— 那需要先猜中一个码，才有文案可看。已经用过/过期/被撤销的码
     * 也不会因为文案而泄露什么：它们本来就不可用了。
     */
    if (rec.revoked_at) fail(410, '这个邀请码已被管理员撤销，请让管理员重新生成', 'INVITE_REVOKED');
    if (rec.used_at) fail(409, '这个邀请码已经用过了。一个码只能用一次，请让管理员重新生成', 'INVITE_USED');
    if (rec.expires_at <= now()) fail(410, '这个邀请码已过期，请让管理员重新生成', 'INVITE_EXPIRED');

    const user = users.get(rec.user_id);
    if (!user) fail(409, '这把邀请码对应的成员已经被删除了，请让管理员重新生成', 'MEMBER_GONE');

    const raw = newToken();
    const deviceId = crypto.randomUUID();
    const deviceName = String(body.deviceName ?? '').trim().slice(0, 40) || `${user.name}的手机`;
    const platform = String(body.platform ?? '').trim().slice(0, 20) || null;

    /**
     * **先占位、再签发，整体包一个事务。**
     *
     * 顺序不能反：先签令牌再占位的话，中间那一刻令牌已经可用、而码还能被
     * 第二个人兑换 —— 那就等于一次邀请发出两把令牌。
     * 包事务是为了「占位成功但签发失败」时不留下一个被白白烧掉的码。
     */
    tx(() => {
      const r = invites.redeem(rec.id, now(), deviceId);
      if (!r || !r.changes) {
        throw new HttpError(409, '这个邀请码刚刚被用掉了，请让管理员重新生成', 'INVITE_USED');
      }
      tokens.create({
        id: deviceId,
        name: deviceName,
        platform,
        hash: tokenHash(raw),
        prefix: tokenPrefix(raw),
        scope: rec.scope || 'full',
        kind: 'device',
        userId: rec.user_id,
      });
    });

    // 码对上了 = 不是爆破，之前的失败记录作废（与 /admin/login 同一套处理）
    authLimiter.succeed(ip);
    audit.add({
      actor: deviceName,
      action: 'invite-redeem',
      target: user.name,
      ip,
      detail: `scope=${rec.scope || 'full'}`,
    });

    json(res, 201, {
      ok: true,
      /** ⚠️ 只此一次。服务端只存 sha256，丢了只能重新生成邀请码 */
      token: raw,
      tokenPrefix: tokenPrefix(raw),
      scope: rec.scope || 'full',
      userId: rec.user_id,
      memberName: user.name,
      deviceId,
      deviceName,
      warning: '这把令牌只显示这一次，已经存进你手机里了。',
    });
  });

  /** 邀请列表。给管理员看「哪些还没被用掉、哪些已经用过了」 */
  router.add('GET', '/api/v1/family/invites', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const at = now();
    const list = invites.list().map((r) => shapeInvite(r, at));
    json(res, 200, { invites: list, count: list.length, active: invites.activeCount() });
  });

  /** 撤销一把还没用掉的邀请码 */
  router.add('DELETE', '/api/v1/family/invites/:id', async (req, res, p, ctx) => {
    const who = requireRoot(ctx);
    const r = invites.revoke(p.id);
    if (!r || !r.changes) {
      throw new HttpError(
        404,
        '没有这把邀请码，或者它已经被用掉了 —— 已兑换的码要去「设备与令牌」里吊销对应的那把令牌。',
        'INVITE_NOT_FOUND',
      );
    }
    audit.add({ actor: who.name ?? null, action: 'invite-revoke', target: p.id, ip: clientIp(req) });
    json(res, 200, { ok: true, id: p.id });
  });
}
