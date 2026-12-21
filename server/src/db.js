import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { allExtensions, extensionsOf } from './filetype.js';

/**
 * 元数据层 —— 用 Node 内置的 node:sqlite，零第三方依赖。
 * 只存索引与状态，文件本体始终躺在白名单根的磁盘上。
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256      TEXT    NOT NULL,
  path        TEXT    NOT NULL UNIQUE,   -- 虚拟路径，一个落点只对应一个文件
  size        INTEGER NOT NULL,
  mtime       INTEGER,
  taken_at    INTEGER,                            -- 拍摄时间（客户端上报）。与 mtime 分开存，见 docs 6.4
  device_id   TEXT,
  uploaded_at INTEGER NOT NULL,
  owner_id    TEXT    NOT NULL DEFAULT 'family'  -- 归属用户。家庭成员各自的数据空间隔离
);
CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256);

CREATE TABLE IF NOT EXISTS uploads (
  id           TEXT    PRIMARY KEY,
  sha256       TEXT,
  size         INTEGER NOT NULL,
  chunk_size   INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  virtual_path TEXT    NOT NULL,          -- 入队时解析好的最终落点
  name         TEXT    NOT NULL,
  device_id    TEXT,
  taken_at     INTEGER,                   -- 拍摄时间，随任务带到 complete 才算数
  status       TEXT    NOT NULL DEFAULT 'open',   -- open | done | aborted
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  owner_id     TEXT    NOT NULL DEFAULT 'family'  -- 发起上传的用户，续传/查状态按它隔离
);
CREATE INDEX IF NOT EXISTS idx_uploads_resume ON uploads(sha256, size, virtual_path, status);
CREATE INDEX IF NOT EXISTS idx_uploads_status ON uploads(status, updated_at);

CREATE TABLE IF NOT EXISTS chunks (
  upload_id TEXT    NOT NULL,
  idx       INTEGER NOT NULL,
  size      INTEGER NOT NULL,
  at        INTEGER NOT NULL,
  PRIMARY KEY (upload_id, idx)
);

CREATE TABLE IF NOT EXISTS trash (
  id          TEXT    PRIMARY KEY,
  virtual     TEXT    NOT NULL,          -- 删之前的位置，恢复时回到这里（被占用则让路）
  disk_path   TEXT    NOT NULL,
  size        INTEGER NOT NULL,
  sha256      TEXT,
  device_id   TEXT,                      -- 与 files 表同义，恢复时原样写回
  uploaded_at INTEGER,                   -- 原始上传时刻，恢复后不该被改写成「恢复时间」
  deleted_at  INTEGER NOT NULL,
  purge_at    INTEGER NOT NULL,
  owner_id    TEXT    NOT NULL DEFAULT 'family'  -- 删除前归属谁，恢复/清空按它隔离
);
CREATE INDEX IF NOT EXISTS idx_files_owner_time ON files(owner_id, uploaded_at);
CREATE INDEX IF NOT EXISTS idx_files_owner_size ON files(owner_id, size);
CREATE INDEX IF NOT EXISTS idx_files_device ON files(device_id);
CREATE INDEX IF NOT EXISTS idx_trash_purge ON trash(purge_at);
CREATE INDEX IF NOT EXISTS idx_trash_owner ON trash(owner_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_trash_owner_size ON trash(owner_id, size);

-- 客户端自报的设备（用于「单设备占用排行」等统计）。
-- id 由客户端生成并持久化，同一台手机重装前保持不变；它**不是**凭据。
CREATE TABLE IF NOT EXISTS devices (
  id           TEXT PRIMARY KEY,
  name         TEXT,
  platform     TEXT,
  last_seen_at INTEGER
);

-- 签发给设备的令牌。与上面的 devices 表刻意分开：
--   devices 是「谁在用」，是统计；
--   device_tokens 是「谁能进」，是权限。
-- 混成一张表的代价是：吊销一台设备会顺手抹掉它的历史用量统计。
--
-- token 明文只在签发那一刻返回一次，库里只存 sha256 —— 备份数据库不等于泄露凭据。
CREATE TABLE IF NOT EXISTS device_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  platform     TEXT,
  token_hash   TEXT NOT NULL,
  token_prefix TEXT NOT NULL,   -- 前 8 位，列表里认出是哪一把，不足以复原
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_ip      TEXT,
  use_count    INTEGER NOT NULL DEFAULT 0,
  revoked_at   INTEGER,           -- 非空即已吊销；保留行以便审计
  scope        TEXT    NOT NULL DEFAULT 'full',  -- read | upload | full
  user_id      TEXT    NOT NULL DEFAULT 'family', -- 令牌归属的用户，决定它能看到谁的数据
  -- device = 一机一令牌；admin = 管理员密码换来的**短期会话令牌**（见 MODE-REFACTOR-PLAN 2.3）。
  -- 刻意不给 App 主令牌：主令牌是「最终逃生通道」，不该落到任何本地存储里。
  kind         TEXT    NOT NULL DEFAULT 'device',
  expires_at   INTEGER            -- 非空即会过期（目前只有管理员会话用）
);
CREATE INDEX IF NOT EXISTS idx_tokens_hash ON device_tokens(token_hash);

-- 审计日志：谁在何时做了什么。只追加、不删改 ——
-- 安全事件发生后才补的「日志」是最容易让人事后诸葛的东西，所以写操作现场就落一条。
CREATE TABLE IF NOT EXISTS audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  actor  TEXT,            -- 主令牌 / 设备令牌名
  action TEXT NOT NULL,   -- upload | delete | restore | token-issue | token-revoke | ...
  target TEXT,            -- 虚拟路径或令牌名
  ip     TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);

CREATE TABLE IF NOT EXISTS recent_targets (
  virtual  TEXT PRIMARY KEY,
  used_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 家庭成员。一个实例 = 一个家庭，成员各自有一块数据空间。
-- 「family」是内置默认成员：升级前所有数据与令牌都归它，行为向后兼容。
-- dirs：该成员被分配的「唯一根下的相对目录」列表（JSON 数组，有序，第一个是默认目录）。
-- 空串 '' 表示根目录本身 = 根内全量 —— 升级前的老成员就是这个语义，行为不变。
-- 这是「副只能写在该路径下」的判据来源，见 server/src/paths.js。
CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  dirs       TEXT NOT NULL DEFAULT '[""]'
);

-- 一次性邀请码。
--
-- 与 device_tokens 的分工：device_tokens 是「已经换出去的凭据」，
-- invites 是「还没换出去的那一张票」。它被兑换的那一刻就作废。
--
-- 为什么单开一张表而不是给 device_tokens 加列：邀请码与令牌的**生命周期完全不同**
-- （码是一次性的、有有效期、明文不发给持有者之外的人），
-- 混进同一张表之后，「这台设备还存在吗」这个查询会开始把废弃的邀请也算进来。
--
-- 三条纪律：
--   ① 明文码只存 sha256 —— 与令牌一样：拷走 meta.db 也拿不到能用的码。
--   ② user_id 必填 —— 邀请必须指明「这是给哪位成员的」，否则扫码的人
--      会落成一把归属不明的令牌（那是权限事故，不是小毛病）。
--   ③ used_at / revoked_at / expires_at 三条判据在**兑换时**用一条
--      UPDATE 的 WHERE 一起判，不做「先查后写」（见 invites.redeem 的注释）。
CREATE TABLE IF NOT EXISTS invites (
  id          TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL,
  code_prefix TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT 'full',
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  used_by     TEXT,
  revoked_at  INTEGER,
  created_by  TEXT
);
CREATE INDEX IF NOT EXISTS idx_invites_hash ON invites(code_hash);
`;

export const raw = new DatabaseSync(config.dbFile);
raw.exec('PRAGMA journal_mode = WAL');
raw.exec('PRAGMA synchronous = NORMAL');
raw.exec(SCHEMA);

// 老库补列：CREATE TABLE IF NOT EXISTS 对已存在的表不会补字段，
// 升级上来的容器里 trash 表还是旧结构，恢复功能会取不到 device_id/uploaded_at。
for (const [col, decl] of [
  ['device_id', 'TEXT'],
  ['uploaded_at', 'INTEGER'],
]) {
  const cols = raw.prepare('PRAGMA table_info(trash)').all().map((c) => c.name);
  if (!cols.includes(col)) raw.exec(`ALTER TABLE trash ADD COLUMN ${col} ${decl}`);
}

// 同上：老库的 device_tokens 没有 scope 列，默认补成 full（向后兼容，不改变既有权限）
{
  const cols = raw.prepare('PRAGMA table_info(device_tokens)').all().map((c) => c.name);
  if (!cols.includes('scope')) raw.exec(`ALTER TABLE device_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'`);
}

// —— 多用户迁移 ——
// 老库的 files/uploads/trash/device_tokens 没有 owner 维度。补列用 DEFAULT 'family'：
// ALTER TABLE ADD COLUMN 带 NOT NULL DEFAULT 会给旧行填上默认值，于是升级前的
// 全部数据与令牌自动归到「家庭」这个内置成员，行为与单用户时代完全一致 ——
// 多用户隔离只对「之后新建的成员」生效，不打断正在用的家庭。
export const DEFAULT_USER_ID = 'family';

function ensureColumn(table, col, decl) {
  const cols = raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) raw.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
}
for (const [table, col] of [
  ['files', 'owner_id'],
  ['uploads', 'owner_id'],
  ['trash', 'owner_id'],
]) {
  ensureColumn(table, col, `TEXT NOT NULL DEFAULT '${DEFAULT_USER_ID}'`);
}
ensureColumn('device_tokens', 'user_id', `TEXT NOT NULL DEFAULT '${DEFAULT_USER_ID}'`);

// —— 主副模式地基（见 docs/MODE-REFACTOR-PLAN.md 阶段 1）——
//
// 三处补列，全部向后兼容：老库补上之后行为与升级前**完全一致**。
// 靠的都是 SQLite「ALTER TABLE ADD COLUMN 自带默认值会填到旧行」这条性质。

// ① 管理员会话令牌。老令牌 kind 补成 'device'，语义不变。
ensureColumn('device_tokens', 'kind', `TEXT NOT NULL DEFAULT 'device'`);
ensureColumn('device_tokens', 'expires_at', 'INTEGER');

// ② 拍摄时间。老数据留 NULL ——「不知道」必须与「1970 年」区分开，
//    客户端据此决定是显示日期还是回落到文件时间。
ensureColumn('files', 'taken_at', 'INTEGER');
ensureColumn('uploads', 'taken_at', 'INTEGER');

// ③ 成员存储目录。老成员（含内置「家庭」）回填 [""] = 根目录本身 = 根内全量，
//    于是升级前后能写的地方一模一样；隔离只对「之后新分配的成员」生效。
ensureColumn('users', 'dirs', `TEXT NOT NULL DEFAULT '[""]'`);

// ④ 照片引擎（PiGallery2）账号凭据。见 docs/PHOTO-MANAGER-PLAN.md §3.6。
//
//    这里是**全项目唯一一处明文口令**，必须写清楚为什么，免得后来者「顺手」改成哈希：
//    登录引擎要用明文口令重放，哈希在客户端侧只能验不能换会话 —— 存哈希等于存废值。
//    两条纪律兜住它：
//      ① 任何接口都不得回显 —— `shapeUser` 是显式挑字段的，不会带上（photo 路由也不回显）；
//      ② 它与 meta.db 同寿，而它的权限**只有该成员被分配的目录**（引擎侧 permissions
//         由我们按 users.dirs 生成），所以「备份 data 目录」带来的暴露面等于「那个成员自己的照片」。
//    老库补成 NULL = 还没建号，第一次访问画廊时按 §4.2 懒建。
ensureColumn('users', 'engine_user', 'TEXT');
ensureColumn('users', 'engine_password', 'TEXT');

// ⑤ 成员配额（字节）。NULL = 不单独限量，沿用全局 NAS_QUOTA（或全局不限）。
//    只影响该成员自己的归档 + 分片暂存 + 回收站；全局配额仍然对所有人生效。
ensureColumn('users', 'quota_bytes', 'INTEGER');

// 内置默认成员。INSERT 幂等：表里已经有「family」就不动（升级多次也安全）
{
  const exists = raw.prepare('SELECT id FROM users WHERE id = ?').get(DEFAULT_USER_ID);
  if (!exists) {
    raw.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').run(DEFAULT_USER_ID, '家庭', Date.now());
  }
}

// node:sqlite 只接受 null / number / bigint / string / Uint8Array，
// boolean 与 undefined 必须在绑定前归一化，否则直接抛错。
const bind = (args) => args.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

const cache = new Map();
function stmt(sql) {
  let s = cache.get(sql);
  if (!s) {
    s = raw.prepare(sql);
    cache.set(sql, s);
  }
  return s;
}
const run = (sql, ...a) => stmt(sql).run(...bind(a));
const get = (sql, ...a) => stmt(sql).get(...bind(a)) ?? null;
const all = (sql, ...a) => stmt(sql).all(...bind(a));

export function tx(fn) {
  raw.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    raw.exec('COMMIT');
    return out;
  } catch (e) {
    try {
      raw.exec('ROLLBACK');
    } catch {}
    throw e;
  }
}

export const now = () => Date.now();

/**
 * 多用户隔离的唯一闸门：按 owner 过滤。
 *
 * `owner` 为 null/undefined 时**不过滤**（主令牌 = 管理员，看全量）；
 * 否则只留 `owner_id = owner` 的行。所有按用户隔离的查询都从这里拼 WHERE 片段，
 * 避免「改漏一处查询就泄露一个家庭成员的数据」。
 *
 * 列名由调用方传入常量，不是用户输入，不存在注入面。
 */
const ownerWhere = (owner, col = 'owner_id') =>
  owner == null ? { sql: '', args: [] } : { sql: `${col} = ?`, args: [owner] };

/* ---------------- files ---------------- */

/**
 * 把虚拟路径前缀转成 LIKE 模式。
 * 必须转义 \ % _：客户端能传任意落点，`/chunchu/100%_备份` 里的通配符
 * 会让「列这个目录」静默多出无关文件——不是 SQL 注入，但结果同样是错的。
 * 与之配套的 SQL 都带 `ESCAPE '\'`。
 */
const likePrefix = (p) => String(p).replace(/[\\%_]/g, (m) => '\\' + m) + '%';

/** 包含匹配（搜索用）。同样必须转义，否则用户搜「50%」会命中一切 */
const likeContains = (q) => '%' + String(q).replace(/[\\%_]/g, (m) => '\\' + m) + '%';

/**
 * 把 { q, type, device } 折叠成 WHERE 子句 + 参数。
 * 类型匹配按「扩展名集合」展开成 OR 的 `lower(path) LIKE '%.ext'`；
 * 「其他」则是对全部已知扩展名的取反。
 */
function fileFilterClauses(filter) {
  const clauses = [];
  const args = [];
  if (filter.q) {
    clauses.push(`lower(path) LIKE ? ESCAPE '\\'`);
    args.push(likeContains(String(filter.q).toLowerCase()));
  }
  if (filter.type) {
    const exts = filter.type === '其他' ? allExtensions() : extensionsOf(filter.type);
    if (exts.length) {
      const ors = exts.map(() => `lower(path) LIKE ?`).join(' OR ');
      clauses.push(filter.type === '其他' ? `NOT (${ors})` : `(${ors})`);
      exts.forEach((e) => args.push(`%.${e}`));
    } else {
      // 未知类型：永不匹配（合法类型已由路由层校验，这里只是兜底）
      clauses.push('0 = 1');
    }
  }
  if (filter.device) {
    clauses.push(`device_id = ?`);
    args.push(filter.device);
  }
  // 拍摄时间范围：老文件可能没有 taken_at，退回 mtime、uploaded_at，避免整类照片搜不到。
  if (filter.from != null) {
    clauses.push(`COALESCE(taken_at, mtime, uploaded_at) >= ?`);
    args.push(filter.from);
  }
  if (filter.to != null) {
    clauses.push(`COALESCE(taken_at, mtime, uploaded_at) <= ?`);
    args.push(filter.to);
  }
  if (filter.owner != null) {
    clauses.push(`owner_id = ?`);
    args.push(filter.owner);
  }
  return { clauses, args };
}

export const files = {
  byHash: (sha256, owner) => {
    const o = ownerWhere(owner);
    return all(`SELECT * FROM files WHERE sha256 = ?${o.sql ? ` AND ${o.sql}` : ''}`, sha256, ...o.args);
  },
  byHashAt: (sha256, virtual, owner) => {
    const o = ownerWhere(owner);
    return get(
      `SELECT * FROM files WHERE sha256 = ? AND path = ?${o.sql ? ` AND ${o.sql}` : ''}`,
      sha256, virtual, ...o.args,
    );
  },
  byPath: (virtual, owner) => {
    const o = ownerWhere(owner);
    return get(`SELECT * FROM files WHERE path = ?${o.sql ? ` AND ${o.sql}` : ''}`, virtual, ...o.args);
  },
  insert: (rec) =>
    run(
      `INSERT INTO files (sha256, path, size, mtime, taken_at, device_id, uploaded_at, owner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         sha256 = excluded.sha256, size = excluded.size, mtime = excluded.mtime,
         -- 拍摄时间是「知道就写、不知道别抹」：后续一次不带 takenAt 的 upsert
         -- （比如同路径秒传补记录）不该把已经记下的拍摄时间清成 NULL
         taken_at = COALESCE(excluded.taken_at, files.taken_at),
         device_id = excluded.device_id, uploaded_at = excluded.uploaded_at,
         owner_id = excluded.owner_id`,
      rec.sha256, rec.path, rec.size, rec.mtime ?? null, rec.takenAt ?? null, rec.deviceId ?? null,
      rec.uploadedAt ?? now(), rec.ownerId ?? DEFAULT_USER_ID,
    ),
  /** Compare-and-swap a path only; retain id/hash/device/owner/times and counts. */
  movePath: (rec, destination) => run(
    `UPDATE files SET path = ? WHERE id = ? AND path = ? AND sha256 = ? AND size = ?
     AND mtime IS ? AND taken_at IS ? AND device_id IS ? AND uploaded_at = ? AND owner_id = ?`,
    destination, rec.id, rec.path, rec.sha256, rec.size, rec.mtime, rec.taken_at,
    rec.device_id, rec.uploaded_at, rec.owner_id,
  ),
  remove: (virtual, owner) => {
    const o = ownerWhere(owner);
    return run(`DELETE FROM files WHERE path = ?${o.sql ? ` AND ${o.sql}` : ''}`, virtual, ...o.args);
  },
  listUnder: (prefix, owner) => {
    const o = ownerWhere(owner);
    return all(
      `SELECT * FROM files WHERE path LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''} ORDER BY path`,
      likePrefix(prefix), ...o.args,
    );
  },
  /** 分页版：归档上万条后不能一次全捞回来 */
  pageUnder: (prefix, limit, offset, owner) => {
    const o = ownerWhere(owner);
    return all(
      `SELECT * FROM files WHERE path LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''} ORDER BY path LIMIT ? OFFSET ?`,
      likePrefix(prefix), ...o.args, limit, offset,
    );
  },
  countUnder: (prefix, owner) => {
    const o = ownerWhere(owner);
    return get(
      `SELECT COUNT(*) AS n FROM files WHERE path LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''}`,
      likePrefix(prefix), ...o.args,
    )?.n ?? 0;
  },

  /** 目录内按文件名过滤（「已备份」页的搜索框） */
  pageSearch: (prefix, q, limit, offset, owner) => {
    const o = ownerWhere(owner);
    return all(
      `SELECT * FROM files
       WHERE path LIKE ? ESCAPE '\\' AND lower(path) LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''}
       ORDER BY path LIMIT ? OFFSET ?`,
      likePrefix(prefix), likeContains(String(q).toLowerCase()), ...o.args, limit, offset,
    );
  },
  countSearch: (prefix, q, owner) => {
    const o = ownerWhere(owner);
    return get(
      `SELECT COUNT(*) AS n FROM files
       WHERE path LIKE ? ESCAPE '\\' AND lower(path) LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''}`,
      likePrefix(prefix), likeContains(String(q).toLowerCase()), ...o.args,
    )?.n ?? 0;
  },

  /** 跨根全局搜索（不带前缀），按上传时间倒序，最近归档的排在前面 */
  searchAll: (q, limit, offset, owner) => {
    const o = ownerWhere(owner);
    return all(
      `SELECT * FROM files WHERE lower(path) LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''} ORDER BY uploaded_at DESC LIMIT ? OFFSET ?`,
      likeContains(String(q).toLowerCase()), ...o.args, limit, offset,
    );
  },
  countSearchAll: (q, owner) => {
    const o = ownerWhere(owner);
    return get(
      `SELECT COUNT(*) AS n FROM files WHERE lower(path) LIKE ? ESCAPE '\\'${o.sql ? ` AND ${o.sql}` : ''}`,
      likeContains(String(q).toLowerCase()), ...o.args,
    )?.n ?? 0;
  },

  /**
   * 跨根筛选：q（关键词，可选）+ type（类型，可选）+ device（设备 id，可选）+ owner（用户）。
   * 三者至少一个，由调用方保证。扩展名匹配用 `lower(path) LIKE '%.ext'`，
   * `.` 在 SQLite LIKE 里是字面量，只有 % 和 _ 是通配，所以能精确落在后缀上。
   */
  searchFiltered: (filter, limit, offset) => {
    const { clauses, args } = fileFilterClauses(filter);
    return all(
      `SELECT * FROM files WHERE ${clauses.join(' AND ')} ORDER BY uploaded_at DESC LIMIT ? OFFSET ?`,
      ...args, limit, offset,
    );
  },
  countSearchFiltered: (filter) => {
    const { clauses, args } = fileFilterClauses(filter);
    return get(`SELECT COUNT(*) AS n FROM files WHERE ${clauses.join(' AND ')}`, ...args)?.n ?? 0;
  },

  stats: (owner) => {
    const o = ownerWhere(owner);
    return get(
      `SELECT COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes FROM files${o.sql ? ` WHERE ${o.sql}` : ''}`,
      ...o.args,
    );
  },
  /** 全量列表（fsck 巡检用）。归档条目多时慎用 —— 这是 O(n) 全表读 */
  listAll: () => all('SELECT * FROM files ORDER BY path'),

  /**
   * 内容相同的文件组 —— sha256 相同且落了不止一条记录。
   *
   * 只看 sha256，不看文件名、时间、目录。同名不同内容是两回事（那是同名冲突，
   * 归 conflictPolicy 管）；**不同名同内容**才是重复 —— 而这恰恰是
   * 「同一张照片在相册里出现在两个月份分组」那种情况，靠文件名根本发现不了。
   *
   * HAVING 在 SQL 层过滤：归档几万条时，把全部分组捞回 Node 再筛是一张全表扫描。
   * limit 兜底，避免异常数据（比如几千个 0 字节文件共用一个哈希）把响应撑爆。
   */
  duplicateGroups: (limit = 200, owner) => {
    const o = ownerWhere(owner);
    return all(
      `SELECT sha256, COUNT(*) AS count, MIN(size) AS size, SUM(size) AS bytes
       FROM files
       WHERE sha256 IS NOT NULL AND sha256 <> ''${o.sql ? ` AND ${o.sql}` : ''}
       GROUP BY sha256
       HAVING COUNT(*) > 1
       ORDER BY bytes DESC
       LIMIT ?`,
      ...o.args, limit,
    );
  },

  /**
   * 按扩展名聚合，返回行数 = 不同扩展名的个数（通常几十行），不是文件数。
   *
   * 扩展名靠三段 SQL 取出来：`replace(p, '.', '')` 去掉所有点，
   * `rtrim(p, 上面那串)` 从右往左砍掉所有「不含点」的字符，于是停在最后一个点，
   * 再把这截前缀 replace 掉，剩下的就是点号之后的部分。
   *
   * 没有点的路径会算出「整个路径」当扩展名（此时 rtrim 的字符集就是路径本身，
   * 一路砍到底剩空串，replace 空串等于没变）。这类值必然含 `/`，
   * 所以下面用 instr 判定并归零 —— 否则每个无扩展名文件都会自成一组，行数炸开。
   */
  byExtension: (owner) => {
    const o = ownerWhere(owner);
    return all(
      `WITH raw AS (
         SELECT path, size, lower(replace(path, rtrim(path, replace(path, '.', '')), '')) AS e
         FROM files${o.sql ? ` WHERE ${o.sql}` : ''}
       )
       SELECT CASE WHEN instr(e, '/') > 0 THEN '' ELSE e END AS ext,
              COUNT(*) AS count,
              COALESCE(SUM(size), 0) AS bytes
       FROM raw
       GROUP BY ext
       ORDER BY bytes DESC`,
      ...o.args,
    );
  },

  /** 单设备占用排行。device_id 可能为空（早期无设备信息的上传），归到「未知」 */
  byDevice: (limit = 10, owner) => {
    const o = ownerWhere(owner, 'f.owner_id');
    return all(
      `SELECT f.device_id AS device_id,
              COALESCE(d.name, f.device_id) AS name,
              d.platform AS platform,
              COUNT(*) AS count,
              COALESCE(SUM(f.size), 0) AS bytes
       FROM files f
       LEFT JOIN devices d ON d.id = f.device_id
       ${o.sql ? `WHERE ${o.sql}` : ''}
       GROUP BY f.device_id
       ORDER BY bytes DESC
       LIMIT ?`,
      ...o.args, limit,
    );
  },

  /** 近 N 天每日上传量。localtime 修饰符按容器时区切天（compose 里设了 TZ） */
  trend: (sinceMs, owner) => {
    const o = ownerWhere(owner);
    return all(
      `SELECT date(uploaded_at / 1000, 'unixepoch', 'localtime') AS day,
              COUNT(*) AS count,
              COALESCE(SUM(size), 0) AS bytes
       FROM files
       WHERE uploaded_at >= ?${o.sql ? ` AND ${o.sql}` : ''}
       GROUP BY day
       ORDER BY day`,
      sinceMs, ...o.args,
    );
  },
};

/**
 * 配额的「已占用字节数」：归档 files + 上传分片 chunks + 回收站 trash。
 *
 * 以前是 3 个独立 SELECT（成员配额还是 3 项各自的 owner 版本，外加 join）再加一遍，
 * 每次 init/complete 都要打 3~6 条 SQL。这里合成一条聚合语句，所有扫描一次做完：
 *   - owner == null → 全局配额（不过滤，全量）；
 *   - owner 给值 → 成员配额（只算该成员的 files / uploads / trash）；
 *   - excludeUploadId → complete 阶段排除当前任务自己的分片，避免同一份字节算两遍。
 * 该函数只读，不改变原先 quotaGap/memberQuotaGap 的语义（它们仍各自判断阈值）。
 */
export function quotaUsage(owner = null, excludeUploadId = null) {
  const args = [];
  const fileWhere = owner == null ? '' : ' WHERE owner_id = ?';
  if (owner != null) args.push(owner);
  const chunkConds = [];
  if (owner != null) { chunkConds.push('u.owner_id = ?'); args.push(owner); }
  if (excludeUploadId != null) { chunkConds.push('c.upload_id <> ?'); args.push(excludeUploadId); }
  const chunkWhere = chunkConds.length ? ` WHERE ${chunkConds.join(' AND ')}` : '';
  if (owner != null) args.push(owner);
  const row = get(
    `SELECT
       COALESCE((SELECT SUM(size) FROM files${fileWhere}), 0)
     + COALESCE((SELECT SUM(c.size) FROM chunks c JOIN uploads u ON u.id = c.upload_id${chunkWhere}), 0)
     + COALESCE((SELECT SUM(size) FROM trash${fileWhere}), 0) AS bytes`,
    ...args,
  );
  return Number(row?.bytes ?? 0);
}

/* ---------------- uploads ---------------- */

export const uploads = {
  create: (u) =>
    run(
      `INSERT INTO uploads (id, sha256, size, chunk_size, total_chunks, virtual_path, name, device_id, taken_at, status, created_at, updated_at, owner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      u.id, u.sha256 ?? null, u.size, u.chunkSize, u.totalChunks, u.virtualPath, u.name, u.deviceId ?? null,
      u.takenAt ?? null, u.createdAt ?? now(), now(), u.ownerId ?? DEFAULT_USER_ID,
    ),
  get: (id) => get('SELECT * FROM uploads WHERE id = ?', id),
  /** 续传入口：同内容 + 同落点 + 同用户 的未完成任务，直接复用（跨用户不得复用对方的分片） */
  findResumable: (sha256, size, virtualPath, owner) => {
    const o = ownerWhere(owner);
    return sha256
      ? get(
          `SELECT * FROM uploads
           WHERE sha256 = ? AND size = ? AND virtual_path = ? AND status = 'open'${o.sql ? ` AND ${o.sql}` : ''}
           ORDER BY updated_at DESC LIMIT 1`,
          sha256, size, virtualPath, ...o.args,
        )
      : null;
  },
  touch: (id) => run('UPDATE uploads SET updated_at = ? WHERE id = ?', now(), id),
  setStatus: (id, status) => run('UPDATE uploads SET status = ?, updated_at = ? WHERE id = ?', status, now(), id),
  addChunk: (id, idx, size) =>
    run('INSERT OR REPLACE INTO chunks (upload_id, idx, size, at) VALUES (?, ?, ?, ?)', id, idx, size, now()),
  chunkIndexes: (id) => all('SELECT idx FROM chunks WHERE upload_id = ? ORDER BY idx', id).map((r) => r.idx),
  chunkCount: (id) => get('SELECT COUNT(*) AS n FROM chunks WHERE upload_id = ?', id)?.n ?? 0,
  receivedBytes: (id) => get('SELECT COALESCE(SUM(size),0) AS bytes FROM chunks WHERE upload_id = ?', id)?.bytes ?? 0,
  clearChunks: (id) => run('DELETE FROM chunks WHERE upload_id = ?', id),
  listStale: (before) => all("SELECT * FROM uploads WHERE status = 'open' AND updated_at < ?", before),
  stats: (owner) => {
    const o = ownerWhere(owner);
    return get(`SELECT COUNT(*) AS count FROM uploads WHERE status = 'open'${o.sql ? ` AND ${o.sql}` : ''}`, ...o.args);
  },
  /** 所有未完成任务已收分片的字节总和 —— 配额必须把它算进去，否则「先传完再说」会撑爆磁盘。
   *  传 excludeId 可排除某个任务自己的分片：complete 阶段该任务的分片即将被合并落盘，
   *  若还算进「已占用」再叠加 incoming，等于把同一份字节数了两遍。 */
  tmpBytes: (excludeId = null) =>
    excludeId
      ? get('SELECT COALESCE(SUM(size),0) AS bytes FROM chunks WHERE upload_id <> ?', excludeId)?.bytes ?? 0
      : get('SELECT COALESCE(SUM(size),0) AS bytes FROM chunks')?.bytes ?? 0,
  /** 某位成员的未完成任务已收字节（成员配额用；全局配额仍用 tmpBytes）。 */
  tmpBytesByOwner: (owner, excludeId = null) => {
    const tail = excludeId ? ' AND c.upload_id <> ?' : '';
    const args = excludeId ? [owner, excludeId] : [owner];
    return get(
      `SELECT COALESCE(SUM(c.size),0) AS bytes FROM chunks c JOIN uploads u ON u.id = c.upload_id
       WHERE u.owner_id = ?${tail}`,
      ...args,
    )?.bytes ?? 0;
  },
};

/* ---------------- trash / devices / settings ---------------- */

export const trash = {
  add: (t) =>
    run(
      `INSERT OR REPLACE INTO trash (id, virtual, disk_path, size, sha256, device_id, uploaded_at, deleted_at, purge_at, owner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.id, t.virtual, t.diskPath, t.size, t.sha256 ?? null,
      t.deviceId ?? null, t.uploadedAt ?? null, t.deletedAt, t.purgeAt, t.ownerId ?? DEFAULT_USER_ID,
    ),
  get: (id) => get('SELECT * FROM trash WHERE id = ?', id),
  expired: (at) => all('SELECT * FROM trash WHERE purge_at <= ?', at),
  purgeOne: (id) => run('DELETE FROM trash WHERE id = ?', id),
  list: (owner) => {
    const o = ownerWhere(owner);
    return all(`SELECT * FROM trash${o.sql ? ` WHERE ${o.sql}` : ''} ORDER BY deleted_at DESC`, ...o.args);
  },
  totalBytes: () => get('SELECT COALESCE(SUM(size),0) AS bytes FROM trash')?.bytes ?? 0,
  count: () => get('SELECT COUNT(*) AS n FROM trash')?.n ?? 0,
  bytesOf: (owner) => {
    const o = ownerWhere(owner);
    return get(`SELECT COALESCE(SUM(size),0) AS bytes FROM trash${o.sql ? ` WHERE ${o.sql}` : ''}`, ...o.args)?.bytes ?? 0;
  },
};

export const devices = {
  upsert: (d) =>
    run(`INSERT INTO devices (id, name, platform, last_seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, platform = excluded.platform, last_seen_at = excluded.last_seen_at`,
      d.id, d.name ?? null, d.platform ?? null, d.lastSeenAt ?? now()),
  get: (id) => get('SELECT * FROM devices WHERE id = ?', id),
  list: () => all('SELECT * FROM devices ORDER BY last_seen_at DESC'),
};

/**
 * 已签发的访问令牌。
 *
 * 只存 sha256：令牌明文在签发响应里返回一次，之后再也拿不回来。
 * 这样即便有人拷走了 meta.db（备份、误传、容器数据目录被读），
 * 也拿不到能直接用的凭据 —— 对「备份 = 整目录拷贝」的设计来说这条尤其重要。
 */
export const tokens = {
  create: (t) =>
    run(
      `INSERT INTO device_tokens (id, name, platform, token_hash, token_prefix, created_at, last_seen_at, use_count, scope, user_id, kind, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?)`,
      t.id, t.name, t.platform ?? null, t.hash, t.prefix, t.createdAt ?? now(), t.scope ?? 'full',
      t.userId ?? DEFAULT_USER_ID, t.kind ?? 'device', t.expiresAt ?? null,
    ),
  byHash: (hash) => get('SELECT * FROM device_tokens WHERE token_hash = ?', hash),
  get: (id) => get('SELECT * FROM device_tokens WHERE id = ?', id),
  /**
   * 设备令牌列表。**不含管理员会话** ——
   * 会话是「现在有谁以管理员身份在线」，设备是「哪台机器长期配过」，
   * 混在一张列表里会让管理员以为多出一台设备，也会让「吊销这台设备」变得含义不清。
   */
  list: () => all("SELECT * FROM device_tokens WHERE kind <> 'admin' ORDER BY created_at DESC"),
  /** 管理员会话（管理员可在设备页单独看） */
  listSessions: () => all("SELECT * FROM device_tokens WHERE kind = 'admin' ORDER BY created_at DESC"),
  rename: (id, name) => run('UPDATE device_tokens SET name = ? WHERE id = ?', name, id),
  setScope: (id, scope) => run('UPDATE device_tokens SET scope = ? WHERE id = ?', scope, id),
  setUser: (id, userId) => run('UPDATE device_tokens SET user_id = ? WHERE id = ?', userId, id),
  /** 轮换令牌：换 hash，同时解除吊销（换了新凭据就该能用了） */
  rotate: (id, hash, prefix) =>
    run('UPDATE device_tokens SET token_hash = ?, token_prefix = ?, revoked_at = NULL WHERE id = ?', hash, prefix, id),
  revoke: (id) => run('UPDATE device_tokens SET revoked_at = ? WHERE id = ?', now(), id),
  remove: (id) => run('DELETE FROM device_tokens WHERE id = ?', id),
  touch: (id, ip, count = 1) =>
    run('UPDATE device_tokens SET last_seen_at = ?, last_ip = ?, use_count = use_count + ? WHERE id = ?', now(), ip ?? null, count, id),
  /**
   * 收掉已过期的会话。
   *
   * 过期判定在 `authenticate` 里**每次请求都做**（不能只靠这里，否则一个刚过期的
   * 会话在下次巡检之前仍然有效）。这里只是把它标成「已吊销」，
   * 让列表里能看到「这台会话已过期」而不是凭空少一行 —— 安全事件里「有过什么」比「省一行」重要。
   */
  revokeExpired: (at) =>
    run('UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?', at, at),
  activeCount: () =>
    get("SELECT COUNT(*) AS n FROM device_tokens WHERE revoked_at IS NULL AND kind <> 'admin'")?.n ?? 0,
};

/* ---------------- users ---------------- */

/**
 * 解析成员的 `dirs`。
 *
 * 两种「没有分配」的表述刻意分开：
 *   - `NULL`（列还没有 / 老行没写）→ `['']`，即根目录本身 = 根内全量。**向后兼容**。
 *   - JSON 坏掉 → `[]`，即空集 = 一律拒绝。**宁拒绝不放行**。
 * 反过来把坏值当成 `['']` 才是危险的：那是权限扩大，而且不报错。
 */
export function parseDirs(raw) {
  if (raw === null || raw === undefined) return [''];
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return v.map((x) => String(x ?? ''));
  } catch {}
  return [];
}

export const users = {
  get: (id) => get('SELECT * FROM users WHERE id = ?', id),
  list: () => all('SELECT * FROM users ORDER BY created_at'),
  create: (u) =>
    run(
      'INSERT INTO users (id, name, created_at, dirs) VALUES (?, ?, ?, ?)',
      u.id, u.name, u.createdAt ?? now(), JSON.stringify(u.dirs ?? ['']),
    ),
  rename: (id, name) => run('UPDATE users SET name = ? WHERE id = ?', name, id),
  remove: (id) => run('DELETE FROM users WHERE id = ?', id),
  dirsOf: (id) => parseDirs(get('SELECT dirs FROM users WHERE id = ?', id)?.dirs),
  setDirs: (id, dirs) => run('UPDATE users SET dirs = ? WHERE id = ?', JSON.stringify(dirs), id),
  /** 成员配额：NULL 表示未单独设限（不拦）；数值单位为字节。 */
  quotaOf: (id) => get('SELECT quota_bytes AS quota FROM users WHERE id = ?', id)?.quota ?? null,
  setQuota: (id, bytes) => run('UPDATE users SET quota_bytes = ? WHERE id = ?', bytes, id),

  /**
   * 引擎账号凭据。`null` = 还没建号（老成员、或引擎刚接入时「家庭」这个内置成员）。
   * 调用方据此决定「懒建」还是直接用 —— 见 server/src/engine.js 的 provisionMember。
   */
  engineCredsOf: (id) => {
    const r = get('SELECT engine_user, engine_password FROM users WHERE id = ?', id);
    return r?.engine_user && r?.engine_password
      ? { user: r.engine_user, password: r.engine_password }
      : null;
  },
  setEngineCreds: (id, user, password) =>
    run('UPDATE users SET engine_user = ?, engine_password = ? WHERE id = ?', user, password, id),
  /**
   * 清掉映射。**只在引擎侧账号确实删掉之后才调** ——
   * 删失败却先清了映射，就丢掉了唯一的线索，引擎里会留下一个谁也认不出来的孤儿账号。
   */
  clearEngineCreds: (id) =>
    run('UPDATE users SET engine_user = NULL, engine_password = NULL WHERE id = ?', id),
};

export const targets = {
  touch: (virtual) => run('INSERT OR REPLACE INTO recent_targets (virtual, used_at) VALUES (?, ?)', virtual, now()),
  recent: (limit = 6) => all('SELECT virtual FROM recent_targets ORDER BY used_at DESC LIMIT ?', limit).map((r) => r.virtual),
};

/**
 * 一次性邀请码。
 *
 * `redeem` 是这里唯一有技术含量的一个：**把三条判据写进 UPDATE 的 WHERE**，
 * 靠 `changes` 判定成败。
 *
 * 为什么不「先 byHash 查一次，判完再更新」：那两次之间隔着一次 await
 * （上层要先读请求体、要 prepare），两个家人同时扫同一个码时会双双通过检查，
 * 各自领到一把令牌。而「一次性」是这个功能唯一的安全承诺 ——
 * 它一旦不成立，管理员「撤销某人的访问」就变成了猜谜。
 *
 * 顺带一个好处：过期判定也跟着 SQL 一起成立，不需要在业务层再写一遍
 * 「now < expires_at」，那种重复判据迟早会有一处写漏。
 */
export const invites = {
  create: (v) =>
    run(
      `INSERT INTO invites (id, code_hash, code_prefix, user_id, scope, created_at, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      v.id, v.hash, v.prefix, v.userId, v.scope ?? 'full',
      v.createdAt ?? now(), v.expiresAt, v.createdBy ?? null,
    ),
  byHash: (hash) => get('SELECT * FROM invites WHERE code_hash = ?', hash),
  get: (id) => get('SELECT * FROM invites WHERE id = ?', id),
  /** 撤回的列表：只给最近 100 条，邀请是短期物件，翻陈年账没有意义 */
  list: () => all('SELECT * FROM invites ORDER BY created_at DESC LIMIT 100'),
  /**
   * 兑换。返回 `{ changes }` —— 0 表示「已被别人用掉 / 已过期 / 已撤销」。
   * 调用方据此回 409，而不是回一句含糊的「失败」。
   */
  redeem: (id, at, deviceTokenId) =>
    run(
      `UPDATE invites SET used_at = ?, used_by = ?
       WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      at, deviceTokenId, id, at,
    ),
  /**
   * 撤销。只对**还没用掉**的码生效 —— 已兑换的码没有「撤销」可言，
   * 该做的是去设备页吊销那把令牌。加这个条件也让历史保持原貌：
   * 「这把码被谁用了」不会因为一次撤销而变成「被撤销了」。
   */
  revoke: (id) => run('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL', now(), id),
  activeCount: () =>
    get('SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?', now())?.n ?? 0,
};

export const settings = {
  get: (k, dflt = null) => get('SELECT v FROM settings WHERE k = ?', k)?.v ?? dflt,
  set: (k, v) => run('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)', k, v),
};

/**
 * 审计日志。只追加、不提供删除 —— 它是「出了事说得清」的那张底牌，
 * 任何能删改它的入口都会让这张底牌变得不可信。
 */
export const audit = {
  add: (a) =>
    run(
      'INSERT INTO audit (at, actor, action, target, ip, detail) VALUES (?, ?, ?, ?, ?, ?)',
      a.at ?? now(), a.actor ?? null, a.action, a.target ?? null, a.ip ?? null, a.detail ?? null,
    ),
  recent: (limit = 100) => all('SELECT * FROM audit ORDER BY at DESC LIMIT ?', limit),
  count: () => get('SELECT COUNT(*) AS n FROM audit')?.n ?? 0,
  /**
   * 带筛选的审计查询。action / actor 精确匹配（界面上的下拉框值，不做模糊搜索，
   * 避免 LIKE 的 % _ 被当成通配符）；since / until 是毫秒时间戳，闭区间。
   * 返回 total（筛选后总数）与 rows（当前页）。
   */
  query: ({ action = null, actor = null, since = null, until = null, limit = 100, offset = 0 } = {}) => {
    const where = [];
    const args = [];
    if (action) { where.push('action = ?'); args.push(action); }
    if (actor) { where.push('actor = ?'); args.push(actor); }
    if (since !== null) { where.push('at >= ?'); args.push(since); }
    if (until !== null) { where.push('at <= ?'); args.push(until); }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const total = get(`SELECT COUNT(*) AS n FROM audit${clause}`, ...args)?.n ?? 0;
    const rows = all(`SELECT * FROM audit${clause} ORDER BY at DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
    return { total, rows };
  },
};
