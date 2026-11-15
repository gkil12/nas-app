import path from 'node:path';
import fsp from 'node:fs/promises';
import { PathError, normalizeVirtual, resolveSafe } from './safe-path.js';

/**
 * 成员存储目录白名单（安全边界）。
 *
 * 模型（见 docs/MODE-REFACTOR-PLAN.md 3.6）：**根节点只有一个**，
 * 管理员分配给成员的是「根下的相对目录」，成员只能写在被分配的目录里。
 *
 *   唯一根：/chunchu
 *   成员「爸爸」：["爸爸", "共享/爸爸"]   → /chunchu/爸爸、/chunchu/共享/爸爸
 *   主令牌 / 管理员会话：根内全量
 *
 * 三道闸，**顺序固定**：
 *   ① 是否落在唯一根内
 *   ② 是否落在该令牌被分配的目录内
 *   ③ 命中的那个分配目录**必须已存在**（创建权只在管理员）
 *
 * 顺序不能反：只查第②道的话，把目录填成 `../` 就能越到根外面去。
 *
 * 这里必须是**服务端强制**。客户端只做提示 —— 「副只能写在该路径下」
 * 如果只靠客户端拦，等于没拦。
 */

/** 归一化内部路径（服务端自己拼出来的值，不做抛错式语法校验） */
const norm = (p) => {
  const s = path.posix.normalize(String(p ?? '/'));
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
};

/**
 * 按**路径段**判断 candidate 是否落在 base 之内（含相等）。
 *
 * 刻意不用字符串前缀：
 *   within('/chunchu/孩子2', '/chunchu/孩子') 必须是 false。
 * 用 `startsWith(base + '/')` 的话这里会返回 false —— 正确；
 * 但用 `startsWith(base)` 就会返回 true，把「孩子2」错当成「孩子」的子目录，
 * 隔离当场失效，且不报任何错。所以统一走「相等 或 base + '/' 打头」。
 */
export function within(candidate, base) {
  const c = typeof candidate === 'string' && candidate.startsWith('/') ? norm(candidate) : null;
  if (!c) return false;
  const b = norm(base);
  if (b === '/') return c.startsWith('/');
  return c === b || c.startsWith(b + '/');
}

/**
 * 规范化「根下相对目录」。
 * 空串 / '.' / '/' 都表示**根目录本身**（升级前老成员就是这个语义）。
 * 拒绝绝对路径与任何 `..` 段 —— 否则一个手滑的 `../` 就能把白名单指到根外面。
 */
export function normalizeRelDir(input) {
  const raw = String(input ?? '').trim().replace(/\\/g, '/');
  if (raw === '' || raw === '.' || raw === '/') return '';
  if (raw.startsWith('/')) {
    throw new PathError('分配目录必须是根节点下的相对路径，不能以 / 开头', 400, 'BAD_DIR');
  }
  if (raw.split('/').includes('..')) {
    throw new PathError('分配目录不允许包含 ..', 400, 'BAD_DIR');
  }
  const n = path.posix.normalize(raw);
  if (n === '.' || n === '' || n === '/') return '';
  return n.replace(/\/+$/, '');
}

/** 虚拟路径 = 唯一根 + 相对目录。相对目录为空 → 就是根本身 */
export function dirVirtual(rootVirtual, relDir) {
  const rel = normalizeRelDir(relDir);
  return rel ? path.posix.join(norm(rootVirtual), rel) : norm(rootVirtual);
}

/** 相对目录（describeDirs 回显用） */
const relOf = (rootVirtual, virtual) => path.posix.relative(norm(rootVirtual), norm(virtual));

/**
 * 该令牌**有权写**的目录列表（虚拟路径，有序，第一个是默认目录）。
 *
 * - 主令牌 / 管理员会话 → 唯一根本身（根内全量）
 * - 设备令牌 → 其成员被分配的目录
 * - **未分配 → 空集**（宁拒绝不放行）
 */
export function allowedDirsOf(principal, rootVirtual) {
  const root = norm(rootVirtual);
  const kind = principal?.kind;
  if (kind === 'root' || kind === 'admin') return [root];
  const list = Array.isArray(principal?.dirs) ? principal.dirs : [];
  const out = [];
  for (const d of list) {
    // 单个坏值**只跳过它自己**，不让整批请求变成 500。
    // 跳过 = 不授予任何权限（fail-closed），不是放宽 —— 这与 normalizeRelDir 在
    // 写入路径上直接报错是配套的：那里要告诉管理员「你填错了」，这里只需安静地不给权限。
    try {
      out.push(dirVirtual(root, d));
    } catch {}
  }
  return out;
}

/** 两个目录是否互相嵌套（把 `爸爸` 与 `爸爸/照片` 分给两个人 → 隔离失效） */
export const overlaps = (a, b) => within(a, b) || within(b, a);

/**
 * 三道闸。通过则返回 `{ virtual, dir }`（dir = 命中的那个分配目录）。
 *
 * 越权统一 403 / 404 语义：不暴露「这个路径存在但不属于你」。
 */
export function gateway(virtual, principal, roots) {
  const root = roots?.[0];
  if (!root) throw new PathError('服务端没有配置任何可写根目录', 500, 'NO_ROOTS');

  const v = normalizeVirtual(virtual);

  // ① 唯一根内
  if (!within(v, root.virtual)) {
    throw new PathError(`落点不在允许的根目录范围内：${v}`, 403, 'OUT_OF_ROOT');
  }

  const allowed = allowedDirsOf(principal, root.virtual);
  // 未分配任何目录 → 一律拒绝。空集不是「不限」，是「什么都没给」
  if (!allowed.length) {
    throw new PathError(
      '这个成员还没有被分配存储位置，请联系管理员在「成员」里分配后重试',
      403,
      'NO_DIR_ASSIGNED',
    );
  }

  // ② 成员目录内。取**最长匹配**：同时命中 `共享` 与 `共享/爸爸` 时应按更具体的那个算
  let hit = null;
  for (const d of allowed) {
    if (within(v, d) && (hit === null || d.length > hit.length)) hit = d;
  }
  if (hit === null) {
    throw new PathError(`没有权限写入该位置：${v}`, 403, 'OUT_OF_MEMBER_DIR');
  }

  return { virtual: v, dir: hit };
}

/**
 * 完整的三道闸（含第③道，需要磁盘）。
 *
 * 第③道是「创建权只在管理员」的落点：
 * 分配目录必须已经存在。子目录仍由上传时 `mkdir -p` 建出来 ——
 * 如果连子目录都要管理员预建，「按日期分目录」这类规则永远建不出明年的文件夹，
 * 等于把落点规则废掉。而**分配目录本身**由管理员用 `POST /fs/mkdir` 显式创建。
 *
 * 注意：这里**故意不做**「目录不存在就帮忙建出来」。
 * 成员第一次上传就把自己的目录建出来 = 副模式自主创建，正是要禁的行为。
 */
export async function assertWritePath(virtual, principal, roots) {
  const g = gateway(virtual, principal, roots);
  const abs = resolveSafe(g.dir, roots).abs;
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new PathError(
      `管理员还没有创建存放位置：${g.dir}（在「成员 → 存储文件夹」里点「创建并分配」）`,
      409,
      'MEMBER_DIR_MISSING',
    );
  }
  return g;
}

/**
 * 列出一组目录的对外形状：`{ dir, virtual, exists }`。
 *
 * `exists` 单独给出来，是为了让**两侧都能如实说明**：
 * 副模式据此在备份前预检并提示「家里的存放位置还没准备好」，
 * 主模式据此显示「还没有内容 · 首次备份时自动创建」，而不是红字报错。
 */
export async function describeDirs(virtuals, roots) {
  const out = [];
  for (const v of virtuals) {
    let abs;
    try {
      abs = resolveSafe(v, roots).abs;
    } catch {
      continue; // 落到白名单外（老配置）—— 不列出来
    }
    const st = await fsp.stat(abs).catch(() => null);
    out.push({ dir: relOf(roots[0].virtual, v), virtual: v, exists: Boolean(st?.isDirectory()) });
  }
  return out;
}

/** 便捷：把「成员被分配的目录」描述出来（`GET /dirs`、`GET /users/:id/dirs` 共用） */
export const describeAllowed = (principal, roots) =>
  describeDirs(allowedDirsOf(principal, roots[0].virtual), roots);
