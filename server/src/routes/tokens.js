import { config } from '../config.js';
import { HttpError, json, readJson } from '../http.js';
import { tokens, devices, audit, users, parseDirs, DEFAULT_USER_ID } from '../db.js';
import { newToken, tokenHash, tokenPrefix, requireRoot, clientIp, TOKEN_SCOPES } from '../auth.js';
import { sanitizeName, PathError } from '../safe-path.js';
import { allowedDirsOf, describeAllowed, describeDirs, dirVirtual, normalizeRelDir, overlaps } from '../paths.js';
import { engine } from '../engine.js';
import crypto from 'node:crypto';

/** PathError → HttpError。目录参数是用户输入，语法错误该是 400 而不是 500 */
const wrap = (e) => {
  if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
  throw e;
};

/**
 * 设备令牌管理（M7）。
 *
 * 全部要求**主令牌**：一台普通设备不该能给自己或别人签发凭据 ——
 * 那等于把「手机丢了怎么办」这个问题从「吊销一台」变成「全部重来」。
 *
 * 明文令牌只在 `POST` 与 `rotate` 的响应里出现一次，之后库里只有 sha256。
 * 这不是洁癖：本项目的备份方式就是「把 data 目录整个拷走」，
 * 明文入库等于备份介质一旦泄露，所有设备凭据一起泄露。
 */

const MAX_TOKENS = 50;
const MAX_NAME = 60;

/** IP 打码：设备列表里不该把完整来源 IP 摆出来（可识别信息，防肩窥/防截图） */
function maskIp(ip) {
  const s = String(ip ?? '');
  if (!s) return null;
  if (s.includes(':')) {
    const parts = s.split(':');
    return parts.slice(0, 2).join(':') + '::*';
  }
  const p = s.split('.');
  return p.length === 4 ? `${p[0]}.${p[1]}.*.*` : s;
}

const shape = (t) => ({
  id: t.id,
  name: t.name,
  platform: t.platform,
  /** 只给前缀。列表里要能认出「这两把哪把是旧手机」，又不泄露凭据 */
  tokenPrefix: t.token_prefix,
  createdAt: t.created_at,
  lastSeenAt: t.last_seen_at,
  lastIp: maskIp(t.last_ip),
  useCount: t.use_count,
  scope: t.scope || 'full',
  userId: t.user_id || DEFAULT_USER_ID,
  kind: t.kind || 'device',
  expiresAt: t.expires_at ?? null,
  revoked: Boolean(t.revoked_at),
  revokedAt: t.revoked_at,
});

/**
 * 成员对外形状。builtin 标记「家庭」这个升级迁移锚点成员 —— 客户端据此置灰不可删/改名。
 * `dirs` 是**根下相对目录**（'' 表示根目录本身），与 `GET /users/:id/dirs` 的分工是：
 * 这里给列表页一个概览，那里给分配界面带 `exists` 的完整形状。
 */
const shapeUser = (u) => ({
  id: u.id,
  name: u.name,
  createdAt: u.created_at,
  builtin: u.id === DEFAULT_USER_ID,
  dirs: parseDirs(u.dirs),
  /** 成员配额（字节）。null = 没单独设限 */
  quotaBytes: u.quota_bytes ?? null,
});

function cleanQuota(v) {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new HttpError(400, 'quotaBytes 必须是非负整数（字节），或 null 表示不设限', 'BAD_QUOTA');
  }
  return n;
}

function cleanName(v) {
  const s = String(v ?? '').trim();
  if (!s) throw new HttpError(400, 'name 不能为空', 'MISSING_NAME');
  if (s.length > MAX_NAME) throw new HttpError(400, `name 最长 ${MAX_NAME} 个字符`, 'NAME_TOO_LONG');
  return s;
}

function cleanScope(v) {
  const s = v === undefined || v === null ? 'full' : String(v).trim();
  if (!TOKEN_SCOPES.includes(s)) {
    throw new HttpError(400, `scope 只能是 ${TOKEN_SCOPES.join(' / ')}`, 'BAD_SCOPE');
  }
  return s;
}

/** 校验用户 id：不传默认归「家庭」，传了必须真实存在（否则数据会落到一个幽灵成员） */
function cleanUserId(v) {
  const s = v === undefined || v === null ? DEFAULT_USER_ID : String(v).trim();
  if (!users.get(s)) throw new HttpError(400, `用户不存在：${s}`, 'NO_SUCH_USER');
  return s;
}

/** 把相对目录展开成虚拟路径，跳过坏值 —— 库里的值可能被手改过，不该让接口 500 */
const safeVirtuals = (dirs, rootV) => {
  const out = [];
  for (const d of dirs) {
    try {
      out.push(dirVirtual(rootV, d));
    } catch {}
  }
  return out;
};

/**
 * 成员默认目录名：跟成员同名（D7）。
 *
 * 只**给名字，不创建目录** —— 创建权留在管理员（3.6.1）。
 * 名字要过一遍 `sanitizeName`：成员名是自由文本，可能带 `/`、`:`、结尾的点，
 * 那些在 NAS 上要么建不出来、要么被 Windows 客户端静默改写。
 * 净化后为空（比如名字全是特殊字符）就退回一个稳定占位名，绝不退回空串 ——
 * 空串是「根目录本身」= 根内全量，那是权限扩大，不能作为兜底。
 */
function defaultDirName(id, name) {
  try {
    return sanitizeName(name);
  } catch {
    return `member-${String(id).slice(0, 8)}`;
  }
}

/**
 * 目录分配的校验。三条，缺一不可：
 *
 * ① 非内置成员不得分配「根目录本身」（空串）—— 那等于没有任何隔离。
 * ② 不得与其他成员的目录互相包含 —— 把 `爸爸` 和 `爸爸/照片` 分给两个人，
 *    在 NAS 上就是一个人的目录在另一个人里面，隔离当场失效。
 *    内置「家庭」的 `[""]`（根内全量）**排除在这条之外**：它是升级前的历史归属，
 *    否则任何新分配都会与它冲突，等于功能不可用。
 * ③ 同一成员内部也不得自嵌套 —— `["爸爸","爸爸/照片"]` 会让「默认目录是哪个」变含糊。
 *
 * 刻意**不做存在性校验**：目录允许暂时不存在，由管理员点「创建并分配」，
 * 或首次上传时在它**之下**建子目录（3.6.1）。在这里加一条「必须已存在」
 * 会把「开箱即用」变成「先手动建目录」，正是要避免的。
 */
function assertDirsAssignable(target, dirs) {
  const rootV = config.roots[0].virtual;
  if (target.id !== DEFAULT_USER_ID && dirs.some((d) => d === '')) {
    throw new HttpError(
      400,
      '不能把「根目录下全部」分配给成员 —— 那等于没有任何隔离。请指定一个具体的文件夹。',
      'ROOT_DIR_NOT_ASSIGNABLE',
    );
  }

  const mine = safeVirtuals(dirs, rootV).filter((v) => v !== rootV);
  for (const u of users.list()) {
    if (u.id === target.id) continue;
    for (const other of safeVirtuals(parseDirs(u.dirs), rootV)) {
      if (other === rootV) continue; // 内置「家庭」的根内全量，不代表占用
      for (const m of mine) {
        if (overlaps(m, other)) {
          throw new HttpError(
            409,
            `「${u.name}」已经用着 ${other}，它和 ${m} 互相包含 —— 那样一个成员能写到另一个成员的目录里。请换一个不重叠的文件夹。`,
            'DIR_CONFLICT',
          );
        }
      }
    }
  }
  for (let i = 0; i < mine.length; i++) {
    for (let j = i + 1; j < mine.length; j++) {
      if (overlaps(mine[i], mine[j])) {
        throw new HttpError(409, `同一个成员的两个文件夹互相包含：${mine[i]} / ${mine[j]}`, 'DIR_CONFLICT');
      }
    }
  }
}

export function register(router) {
  /** 列出已签发令牌。主令牌不在其中 —— 它由环境变量/文件管理，不在库里 */
  router.add('GET', '/api/v1/tokens', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const all = tokens.list();
    json(res, 200, {
      count: all.length,
      active: tokens.activeCount(),
      max: MAX_TOKENS,
      tokens: all.map(shape),
    });
  });

  /** 签发一把新令牌。响应里的 token 是**唯一一次**能看到明文的机会 */
  router.add('POST', '/api/v1/tokens', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const b = await readJson(req, config.maxBodyBytes);
    const name = cleanName(b.name);
    const all = tokens.list();
    if (all.length >= MAX_TOKENS) {
      throw new HttpError(409, `最多 ${MAX_TOKENS} 把令牌，请先删掉不用的`, 'TOO_MANY_TOKENS');
    }

    const t = newToken();
    const id = crypto.randomUUID();
    const scope = cleanScope(b.scope);
    const userId = cleanUserId(b.userId);
    tokens.create({ id, name, platform: b.platform, hash: tokenHash(t), prefix: tokenPrefix(t), scope, userId });
    audit.add({ actor: ctx.principal?.name ?? null, action: 'token-issue', target: name, ip: clientIp(req), detail: `scope=${scope} user=${userId}` });

    json(res, 201, {
      ok: true,
      id,
      name,
      scope,
      userId,
      /** ⚠️ 只此一次。客户端必须立刻存进安全存储，服务端无法再取回 */
      token: t,
      tokenPrefix: tokenPrefix(t),
      warning: '这个令牌只会显示这一次，请立刻保存。服务端只存了它的哈希，丢了只能重新签发。',
    });
  });

  /** 改名 / 改权限。纯展示用途，不影响鉴权 */
  router.add('PATCH', '/api/v1/tokens/:id', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = tokens.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这把令牌：${p.id}`, 'NOT_FOUND');
    const b = await readJson(req, config.maxBodyBytes);
    if (b.name !== undefined) tokens.rename(rec.id, cleanName(b.name));
    if (b.scope !== undefined) tokens.setScope(rec.id, cleanScope(b.scope));
    if (b.userId !== undefined) tokens.setUser(rec.id, cleanUserId(b.userId));
    json(res, 200, { ok: true, token: shape(tokens.get(rec.id)) });
  });

  /**
   * 轮换：保留这条记录（名字、创建时间、用量都留着），换一把新凭据。
   * 用于「怀疑泄露但不想丢掉这台设备的历史」的场景。
   */
  router.add('POST', '/api/v1/tokens/:id/rotate', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = tokens.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这把令牌：${p.id}`, 'NOT_FOUND');
    const t = newToken();
    tokens.rotate(rec.id, tokenHash(t), tokenPrefix(t));
    audit.add({ actor: ctx.principal?.name ?? null, action: 'token-rotate', target: rec.name, ip: clientIp(req) });
    json(res, 200, {
      ok: true,
      id: rec.id,
      name: rec.name,
      token: t,
      tokenPrefix: tokenPrefix(t),
      warning: '旧令牌立即失效。这个新令牌只会显示这一次。',
    });
  });

  /**
   * 吊销（默认）或彻底删除。
   *
   * 吊销是软操作：行还在，`revoked_at` 有值，列表里能看到「这台曾经配过」。
   * 对安全事件来说，**知道有哪台设备曾经连过**比省一行数据重要得多，
   * 所以彻底删除需要显式 `?purge=1`。
   */
  router.add('DELETE', '/api/v1/tokens/:id', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = tokens.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这把令牌：${p.id}`, 'NOT_FOUND');

    if (ctx.query.get('purge') === '1') {
      tokens.remove(rec.id);
      return json(res, 200, { ok: true, purged: true, id: rec.id, name: rec.name });
    }
    if (rec.revoked_at) {
      // 幂等：重复吊销不报错，省得客户端要处理「已经吊销了」这种状态
      return json(res, 200, { ok: true, revoked: true, already: true, id: rec.id, name: rec.name });
    }
    tokens.revoke(rec.id);
    audit.add({ actor: ctx.principal?.name ?? null, action: 'token-revoke', target: rec.name, ip: clientIp(req) });
    json(res, 200, { ok: true, revoked: true, id: rec.id, name: rec.name });
  });

  /** 解除吊销。误操作后的回退口 */
  router.add('POST', '/api/v1/tokens/:id/restore', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = tokens.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这把令牌：${p.id}`, 'NOT_FOUND');
    if (!rec.revoked_at) return json(res, 200, { ok: true, restored: true, already: true });
    // 直接清 revoked_at。token_hash 没动，所以原凭据又生效了
    tokens.rotate(rec.id, rec.token_hash, rec.token_prefix);
    json(res, 200, { ok: true, restored: true, id: rec.id, name: rec.name });
  });

  /**
   * 已配对的设备（客户端自报，含用量）。
   * 与上面的令牌列表是一对互补的视图：
   *   令牌列表回答「谁能进」，设备列表回答「谁在用、用了多少」。
   */
  router.add('GET', '/api/v1/devices', async (req, res, p, ctx) => {
    requireRoot(ctx);
    json(res, 200, {
      devices: devices.list().map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        lastSeenAt: d.last_seen_at,
      })),
    });
  });

  /**
   * 家庭成员管理（多用户）。root-only —— 创建成员、把设备令牌归到成员，
   * 都是「管理员」的动作，一台普通设备不该能给自己开一个新的数据空间。
   * 内置「家庭」成员不可删、不可改名（它是升级前的数据归属，动了等于丢历史）。
   */
  router.add('GET', '/api/v1/users', async (req, res, p, ctx) => {
    requireRoot(ctx);
    json(res, 200, { users: users.list().map(shapeUser) });
  });

  router.add('POST', '/api/v1/users', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const b = await readJson(req, config.maxBodyBytes);
    const name = cleanName(b.name);
    const id = crypto.randomUUID();
    // 默认给一个同名文件夹但**不创建**：开箱即隔离，又不用管理员先想目录结构。
    // 在管理员点「创建并分配」之前，这位成员的存放位置还不存在 ——
    // 上传会明确报 MEMBER_DIR_MISSING，而不是悄悄把目录建出来。
    users.create({ id, name, dirs: [defaultDirName(id, name)] });
    audit.add({ actor: ctx.principal?.name ?? null, action: 'user-create', target: name, ip: clientIp(req) });
    /**
     * 串上引擎建号（§4.2）。**它失败不让建成员失败** ——
     * 成员是本地概念（数据归属），引擎账号只决定「能不能看画廊」。
     * 因为引擎没起来就建不了成员，等于把一个可选能力的故障升级成核心功能不可用。
     * 但**也不能静默**：结果如实回在响应里，管理员在「照片引擎」对账页也能再看到。
     */
    const engineStatus = await engine.ensureMember(id);
    json(res, 201, { ok: true, user: shapeUser(users.get(id)), engine: engineStatus });
  });

  router.add('PATCH', '/api/v1/users/:id', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = users.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这个成员：${p.id}`, 'NOT_FOUND');
    const b = await readJson(req, config.maxBodyBytes);
    let changed = false;
    if (b.name !== undefined) {
      if (rec.id === DEFAULT_USER_ID) throw new HttpError(400, '内置「家庭」成员不可改名', 'BUILTIN_USER');
      users.rename(rec.id, cleanName(b.name));
      changed = true;
    }
    if (b.quotaBytes !== undefined) {
      const quota = cleanQuota(b.quotaBytes);
      users.setQuota(rec.id, quota);
      audit.add({
        actor: ctx.principal?.name ?? null,
        action: 'user-quota',
        target: rec.name,
        ip: clientIp(req),
        detail: quota === null ? '不限' : String(quota),
      });
      changed = true;
    }
    if (!changed) throw new HttpError(400, '没有可更新的字段（name / quotaBytes）', 'NOTHING_TO_UPDATE');
    json(res, 200, { ok: true, user: shapeUser(users.get(rec.id)) });
  });

  router.add('DELETE', '/api/v1/users/:id', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = users.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这个成员：${p.id}`, 'NOT_FOUND');
    if (rec.id === DEFAULT_USER_ID) throw new HttpError(400, '内置「家庭」成员不可删除', 'BUILTIN_USER');
    /**
     * **先回收引擎账号，再删本地行。** 顺序不能反：`engine.removeMember` 要回 users 表
     * 读凭据，本地行一删就读不到了 —— 映射一丢，引擎里就只剩一个谁也认不出来的孤儿账号，
     * 而它带着这位成员原来的路径权限。
     */
    const engineStatus = await engine.removeMember(rec.id);
    users.remove(rec.id);
    audit.add({ actor: ctx.principal?.name ?? null, action: 'user-delete', target: rec.name, ip: clientIp(req) });
    json(res, 200, { ok: true, deleted: rec.id, name: rec.name, engine: engineStatus });
  });

  /* ---------------- 成员存储文件夹（3.6） ---------------- */

  /**
   * 我能写在哪儿。任意有效令牌。
   *
   * 副模式用它在上传前**预检**：只要 `dirs` 里没有一项 `exists: true`，
   * 就该在备份页顶部说「家里的存放位置还没准备好，请联系管理员」，
   * 而不是等用户点下备份才失败。
   */
  router.add('GET', '/api/v1/dirs', async (req, res, p, ctx) => {
    const dirs = await describeAllowed(ctx.principal, config.roots);
    json(res, 200, {
      ok: true,
      root: config.roots[0].virtual,
      /** 默认落点所用的那个目录（第一个）。副模式不显示它，主模式的落点预览用它 */
      default: dirs[0]?.virtual ?? null,
      /** 未分配 = 空集 = 一律拒绝。客户端据此显示「请联系管理员分配存储位置」 */
      assigned: allowedDirsOf(ctx.principal, config.roots[0].virtual).length > 0,
      dirs,
    });
  });

  /** 看某成员被分配的文件夹（管理员） */
  router.add('GET', '/api/v1/users/:id/dirs', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = users.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这个成员：${p.id}`, 'NOT_FOUND');
    const rootV = config.roots[0].virtual;
    const list = safeVirtuals(parseDirs(rec.dirs), rootV);
    json(res, 200, {
      ok: true,
      id: rec.id,
      name: rec.name,
      builtin: rec.id === DEFAULT_USER_ID,
      root: rootV,
      dirs: await describeDirs(list, config.roots),
    });
  });

  /**
   * 改分配。**只改白名单，不碰磁盘** —— 不给成员建目录，也不因为有旧目录就拦着。
   * `dirs` 为空数组是一个合法状态（「冻结这位成员」），此时一律拒绝写入。
   */
  router.add('PUT', '/api/v1/users/:id/dirs', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const rec = users.get(String(p.id));
    if (!rec) throw new HttpError(404, `没有这个成员：${p.id}`, 'NOT_FOUND');
    const b = await readJson(req, config.maxBodyBytes);
    if (!Array.isArray(b.dirs)) throw new HttpError(400, 'dirs 必须是数组', 'BAD_DIRS');
    if (b.dirs.length > 20) throw new HttpError(400, '一个成员最多 20 个文件夹', 'TOO_MANY_DIRS');

    // 去重后校验：重复项会让「默认目录」变含糊，也会让冲突检查自相矛盾
    let dirs;
    try {
      dirs = [...new Set(b.dirs.map((d) => normalizeRelDir(d)))];
      assertDirsAssignable(rec, dirs);
    } catch (e) {
      wrap(e);
    }

    users.setDirs(rec.id, dirs);
    const rootV = config.roots[0].virtual;
    /**
     * 改完分配必须同步引擎侧路径权限、并作废该成员的缓存会话（见 engine.syncPermissions）。
     * 不同步的后果是**静默的**：界面显示已改、家人却还看得到旧目录 ——
     * 引擎侧仍拿着登录时算出的旧 permissions。这正是本项目最忌讳的「改了但没生效」。
     */
    const engineStatus = await engine.syncPermissions(rec.id);
    audit.add({
      actor: ctx.principal?.name ?? null,
      action: 'user-dirs',
      target: rec.name,
      ip: clientIp(req),
      detail: dirs.join(',') || '(空)',
    });
    json(res, 200, {
      ok: true,
      id: rec.id,
      name: rec.name,
      root: rootV,
      dirs: await describeDirs(safeVirtuals(dirs, rootV), config.roots),
      engine: engineStatus,
    });
  });
}
