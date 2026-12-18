import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * 路径安全层 —— 这是整个服务端唯一真正意义上的攻击面，务必严格。
 *
 * 客户端传的是 NAS 虚拟路径（/volume1/photo/2026），服务端映射到磁盘。
 * 三道闸：① 语法层拒绝 .. 与 NUL；② 必须落在某个白名单根内；
 *         ③ 真实路径（realpath）校验，防符号链接逃逸。
 */

export class PathError extends Error {
  constructor(message, status = 400, code = 'BAD_PATH') {
    super(message);
    this.name = 'PathError';
    this.status = status;
    this.code = code;
  }
}

const caseFold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

/** 归一化并做语法校验，返回虚拟路径（posix 风格，无尾斜杠） */
export function normalizeVirtual(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new PathError('path 不能为空');
  if (input.includes('\0')) throw new PathError('path 含非法字符 NUL');
  if (!input.startsWith('/')) throw new PathError('path 必须是绝对路径');
  const norm = path.posix.normalize(input);
  if (norm.split('/').includes('..')) throw new PathError('path 不允许包含 ..');
  return norm === '/' ? '/' : norm.replace(/\/+$/, '');
}

/** 把虚拟路径映射成磁盘绝对路径，并强制命中白名单根 */
export function resolveSafe(input, roots) {
  const virtual = normalizeVirtual(input);
  const map = roots.find((r) => virtual === r.virtual || virtual.startsWith(r.virtual + '/'));
  if (!map) {
    throw new PathError(`path 不在允许的根目录范围内：${virtual}`, 403, 'OUT_OF_ROOT');
  }
  const rel = path.posix.relative(map.virtual, virtual);
  const abs = rel ? path.join(map.disk, ...rel.split('/')) : map.disk;
  return { virtual, abs, map };
}

/**
 * 真实路径校验：目标可能存在也可能不存在（新建场景）。
 * 逐级向上找到最近的已存在祖先，realpath 后必须仍在根内 —— 这样
 * 「软链接指向根外」和「祖先目录是软链接」两种逃逸都会被拦住。
 */
export async function assertNoEscape(abs, diskRoot) {
  const realRoot = await fsp.realpath(diskRoot).catch(() => diskRoot);
  let probe = abs;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      const a = caseFold(real);
      const b = caseFold(realRoot);
      if (a !== b && !a.startsWith(b + path.sep)) {
        throw new PathError('路径经符号链接逃逸出根目录', 403, 'SYMLINK_ESCAPE');
      }
      return;
    } catch (e) {
      if (e instanceof PathError) throw e;
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }
}

/**
 * 根目录可见性：配置里的 disk 必须在容器内真实存在。
 *
 * 这是「幽灵目录」的兜底防线。群晖上 Docker 会把不存在的宿主路径静默建成空目录，
 * 于是容器里一切正常、文件却落在 DSM 看不见的地方。服务端只能看到自己这一侧，
 * 所以策略是：**根不存在就等于挂载没配对，一切读写直接拒绝**，
 * 绝不用 mkdir 去「帮忙」把它补出来 —— 那只会把故障埋得更深。
 */
export async function assertRootVisible(map) {
  const st = await fsp.stat(map.disk).catch(() => null);
  if (!st) {
    throw new PathError(
      `根目录在服务端不可见：${map.disk}（virtual ${map.virtual}）— ` +
        '检查 docker-compose 的 volumes 是否挂载了这个路径，改完重启容器',
      500,
      'ROOT_NOT_MOUNTED',
    );
  }
  return st;
}

/** 一站式：解析 → 根可见性 → 真实路径校验。所有接口都应该走这里，别绕过。 */
export async function safeResolve(input, roots) {
  const r = resolveSafe(input, roots);
  await assertRootVisible(r.map);
  await assertNoEscape(r.abs, r.map.disk);
  return r;
}

/**
 * 文件名净化。
 * 先取末段（'../../sneak.bin' → 'sneak.bin'），再剔除控制字符、折叠连续点。
 * 客户端本不该传带分隔符的名字，但服务端不能指望这件事。
 *
 * 另外过滤 Windows 侧的危险字符与保留名：NAS 通常通过 SMB 被 Windows 访问，
 * `<>:"|?*`、结尾的点/空格、CON/PRN/AUX/NUL/COM1-9/LPT1-9 这些名字在 Windows 上
 * 无法正确访问或会被静默改写 —— 与其存下一批「Windows 里打不开」的文件，
 * 不如在上传入口就规整掉。
 */
const WINDOWS_INVALID = /[<>:"|?*]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeName(name) {
  if (typeof name !== 'string') throw new PathError('文件名必须是字符串');
  const last = name.split(/[/\\]/).filter((s) => s !== '').pop() ?? '';
  let cleaned = last
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(WINDOWS_INVALID, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim()
    // 结尾的点/空格：Windows 会静默丢弃，导致同名歧义
    .replace(/[. ]+$/, '');
  if (!cleaned) throw new PathError('文件名无效');
  // Windows 保留设备名（不含扩展名的主干命中即视为保留名）
  if (WINDOWS_RESERVED.test(cleaned.split('.')[0])) cleaned = '_' + cleaned;
  if (cleaned.length > 200) throw new PathError('文件名过长');
  return cleaned;
}

/** 在目标目录下生成不冲突的路径：a.jpg → a (1).jpg → a (2).jpg */
export async function uniquePath(absPath, exists = fsp.stat) {
  const dir = path.dirname(absPath);
  const ext = path.extname(absPath);
  const base = path.basename(absPath, ext);
  let candidate = absPath;
  for (let i = 1; i < 1000; i++) {
    try {
      await exists(candidate);
      candidate = path.join(dir, `${base} (${i})${ext}`);
    } catch {
      return candidate;
    }
  }
  throw new PathError('同名文件过多，无法生成唯一路径', 409, 'NAME_EXHAUSTED');
}
