import fsp from 'node:fs/promises';
import path from 'node:path';
import fs from 'node:fs';
import { config } from '../config.js';
import { HttpError, json, readJson } from '../http.js';
import { safeResolve, sanitizeName, PathError } from '../safe-path.js';
import { allowedDirsOf, gateway, within } from '../paths.js';
import { requireRoot } from '../auth.js';
import { targets } from '../db.js';

import { moveFile } from '../file-move.js';

/** 与客户端共享的错误分类：可写性 / 空间 / 类型 */

async function volumeSpace(abs) {
  try {
    const s = await fsp.statfs(abs);
    const total = s.bsize * s.blocks;
    const free = s.bsize * s.bavail;
    return { total, free, used: total - free };
  } catch {
    return { total: null, free: null, used: null };
  }
}

const writable = async (p) => fsp.access(p, fs.constants.W_OK).then(() => true, () => false);

/**
 * 向上找到最近的已存在目录。
 * 建目录 / 落点预检时必须用它：目标的多级父目录可能都还不存在，
 * 直接检查父目录会误判成「不可写」，把首次使用的人堵在门外。
 */
async function nearestExisting(p) {
  let probe = p;
  for (;;) {
    const st = await fsp.stat(probe).catch(() => null);
    if (st) return probe;
    const parent = path.dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
}

/** 把 PathError 统一转成 HTTP 错误 */
const wrap = (e) => {
  if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
  throw e;
};

export function register(router) {
  /**
   * 列一层目录。这是 M4 目录选择器的数据源。
   * 关键：所有路径都经过白名单 + 真实路径校验，越权直接 403。
   */
  router.add('GET', '/api/v1/fs/list', async (req, res, p, ctx) => {
    // 只列「这个令牌有权写」的范围 —— 副模式不该看到别人的目录树，
    // 也不该看到自己无权写入的位置。老成员（dirs = [""]，即根内全量）
    // 拿到的仍是整根，与升级前完全一致。
    const allowed = allowedDirsOf(ctx.principal, config.roots[0].virtual);
    if (!allowed.length) {
      throw new HttpError(403, '这个成员还没有被分配存储位置，请联系管理员', 'NO_DIR_ASSIGNED');
    }
    const q = ctx.query.get('path') || allowed[0];
    let target;
    try {
      target = await safeResolve(q, config.roots);
    } catch (e) {
      wrap(e);
    }
    if (!allowed.some((d) => within(target.virtual, d))) {
      throw new HttpError(403, `没有权限浏览该位置：${target.virtual}`, 'OUT_OF_MEMBER_DIR');
    }

    const st = await fsp.stat(target.abs).catch(() => null);
    if (!st) {
      // 请求的就是根本身却看不到 → 挂载没配对，别含糊成普通的 404
      const isRoot = target.abs === target.map.disk;
      throw new HttpError(
        isRoot ? 500 : 404,
        isRoot
          ? `根目录在服务端不可见：${target.map.disk}（virtual ${target.map.virtual}）— 检查 docker-compose 的 volumes 是否挂载了这个路径`
          : `目录不存在：${target.virtual}`,
        isRoot ? 'ROOT_NOT_MOUNTED' : 'NOT_FOUND',
      );
    }
    if (!st.isDirectory()) throw new HttpError(400, `不是一个目录：${target.virtual}`, 'NOT_A_DIR');

    const dirents = await fsp.readdir(target.abs, { withFileTypes: true });
    const entries = [];
    for (const d of dirents) {
      const child = path.join(target.abs, d.name);
      const cst = await fsp.lstat(child).catch(() => null);
      if (!cst) continue;
      const isSymlink = cst.isSymbolicLink();
      const type = cst.isDirectory() ? 'dir' : 'file';
      entries.push({
        name: d.name,
        type,
        isSymlink,
        size: type === 'file' ? cst.size : null,
        mtime: cst.mtimeMs,
        writable: type === 'dir' ? await writable(child) : false,
      });
    }
    // 目录优先，然后按名字自然序
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh') : a.type === 'dir' ? -1 : 1));

    json(res, 200, {
      path: target.virtual,
      parent: target.virtual === target.map.virtual ? null : path.posix.dirname(target.virtual),
      writable: await writable(target.abs),
      isRoot: target.virtual === target.map.virtual,
      space: await volumeSpace(target.abs),
      entries,
    });
  });

  /**
   * 在 NAS 上直接建目录，省得切回 DSM。
   *
   * **只有管理员能建**（主令牌 / 管理员会话）。这是「创建权只在管理员」那条口径的
   * 落点：副模式不能自己把自己的存放位置建出来 —— 那等于隔离由被隔离者自己说了算。
   * 管理员给成员分配完文件夹后，正是用这个接口点「创建并分配」。
   *
   * 这里只过前两道闸（唯一根 → 成员目录），**刻意不查「目录是否已存在」**：
   * 建目录本来就是它的用途。而上传路径上的第三道闸（3.6.1）才要求分配目录已存在 —
   * 否则会变成「要先有目录才能建目录」。
   */
  router.add('POST', '/api/v1/fs/mkdir', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const body = await readJson(req, config.maxBodyBytes);
    let name;
    try {
      name = sanitizeName(body.name);
    } catch (e) {
      wrap(e);
    }
    const parent = body.parent || config.defaultTarget;
    const wanted = path.posix.join(parent, name);
    let target;
    try {
      target = await safeResolve(wanted, config.roots);
    } catch (e) {
      wrap(e);
    }
    try {
      gateway(target.virtual, ctx.principal, config.roots);
    } catch (e) {
      wrap(e);
    }

    const st = await fsp.stat(target.abs).catch(() => null);
    if (st) throw new HttpError(409, `${target.virtual} 已存在`, 'ALREADY_EXISTS');
    const near = await nearestExisting(path.dirname(target.abs));
    if (!near || !(await writable(near))) {
      throw new HttpError(403, `父目录不可写：${near || path.posix.dirname(target.virtual)}`, 'NOT_WRITABLE');
    }
    await fsp.mkdir(target.abs, { recursive: true });
    targets.touch(target.virtual);
    json(res, 201, { ok: true, path: target.virtual });
  });

  /** Move an existing ordinary file to an existing directory, keeping its name. */
  router.add('POST', '/api/v1/fs/move', async (req, res, p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const result = await moveFile(body, ctx);
    json(res, 200, result);
  });

  /** 提交前的预检：可写性 + 卷剩余空间 + 是否软链接 */
  router.add('GET', '/api/v1/fs/stat', async (req, res, p, ctx) => {
    const q = ctx.query.get('path');
    if (!q) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    let target;
    try {
      target = await safeResolve(q, config.roots);
    } catch (e) {
      wrap(e);
    }
    // 与 list 同一口径：无权写入的位置，连「存不存在、可不可写」都不该被探测出来
    const allowed = allowedDirsOf(ctx.principal, config.roots[0].virtual);
    if (!allowed.length) {
      throw new HttpError(403, '这个成员还没有被分配存储位置，请联系管理员', 'NO_DIR_ASSIGNED');
    }
    if (!allowed.some((d) => within(target.virtual, d))) {
      throw new HttpError(403, `没有权限查看该位置：${target.virtual}`, 'OUT_OF_MEMBER_DIR');
    }
    const st = await fsp.lstat(target.abs).catch(() => null);
    const space = await volumeSpace(st?.isDirectory() ? target.abs : path.dirname(target.abs));
    const near = st ? target.abs : await nearestExisting(path.dirname(target.abs));

    json(res, 200, {
      path: target.virtual,
      exists: Boolean(st),
      type: st ? (st.isDirectory() ? 'dir' : 'file') : null,
      isSymlink: st ? st.isSymbolicLink() : false,
      size: st && st.isFile() ? st.size : null,
      mtime: st ? st.mtimeMs : null,
      writable: await writable(near || target.abs),
      space,
    });
  });
}
