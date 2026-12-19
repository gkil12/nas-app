import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { HttpError } from './http.js';
import { safeResolve, PathError } from './safe-path.js';
import { assertWritePath } from './paths.js';
import { ownerOf } from './auth.js';
import { files, audit, tx } from './db.js';

// Serialize this route's moves, including source/destination chains and Windows
// case aliases. This is process-local; it is not a lock on SMB or another process.
let pending = Promise.resolve();

const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
const fold = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
const missing = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';
const changed = () => new HttpError(409, '文件或索引已改变，请刷新后重试', 'FILE_CHANGED');

function inputPath(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `缺少 ${name} 参数`, name === 'path' ? 'MISSING_PATH' : 'MISSING_PARENT');
  }
  // Reject before posix.normalize can erase a traversal. Backslashes/ADS have
  // filesystem meaning on Windows even though the API paths are POSIX paths.
  if (value.includes('\\') || value.includes(':') || value.split('/').includes('..')) {
    throw new HttpError(400, `${name} 不允许包含路径穿越或磁盘路径`, 'BAD_PATH');
  }
  return value;
}

async function lstatOrNull(abs) {
  try { return await fsp.lstat(abs); } catch (e) { if (missing(e)) return null; throw e; }
}

async function resolveWrite(virtual, principal) {
  try {
    const result = await safeResolve(virtual, config.roots);
    await assertWritePath(result.virtual, principal, config.roots);
    return result;
  } catch (e) {
    if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
    throw e;
  }
}

// A root-internal alias could enter another member's directory without escaping
// the root. Reject aliases along either path instead of authorizing their text.
async function noSymlinks(resolved) {
  const rel = path.relative(resolved.map.disk, resolved.abs);
  let current = resolved.map.disk;
  for (const part of ['', ...rel.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const st = await lstatOrNull(current);
    if (!st) throw new HttpError(404, `位置不存在：${resolved.virtual}`, 'NOT_FOUND');
    if (st.isSymbolicLink()) {
      throw new HttpError(403, '移动不允许使用符号链接或目录别名', 'SYMLINK_ESCAPE');
    }
  }
}

function failure(error) {
  if (error instanceof HttpError) return error;
  if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') {
    return new HttpError(409, '目标位置已存在同名条目，未覆盖', 'ALREADY_EXISTS');
  }
  if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS') {
    return new HttpError(403, '文件或目标目录不可写，移动未完成', 'NOT_WRITABLE');
  }
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
    return new HttpError(507, '目标磁盘空间不足，移动未完成', 'INSUFFICIENT_SPACE');
  }
  if (missing(error)) return new HttpError(404, '文件或目标目录已不存在', 'NOT_FOUND');
  return new HttpError(500, `移动失败：${error.message}`, 'MOVE_FAILED');
}

/** Copy from the open, verified source, never by following its path again. */
async function copyComplete(source, output, st) {
  const dest = await fsp.open(output, 'wx', st.mode & 0o777);
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      let written = 0;
      while (written < bytesRead) {
        const next = await dest.write(buffer, written, bytesRead - written, position + written);
        if (!next.bytesWritten) throw new Error('复制未能继续写入');
        written += next.bytesWritten;
      }
      position += bytesRead;
    }
    if (position !== st.size || !unchanged(st, await source.stat())) throw changed();
    await dest.utimes(st.atime, st.mtime);
    await dest.sync();
  } finally {
    await dest.close();
  }
}

/** Original-name, no-overwrite move. The index updates only its path column. */
async function performMove(body, ctx) {
  const from = await resolveWrite(inputPath(body?.path, 'path'), ctx.principal);
  const parent = await resolveWrite(inputPath(body?.parent, 'parent'), ctx.principal);
  await noSymlinks(from);
  await noSymlinks(parent);
  const sourceStat = await lstatOrNull(from.abs);
  if (!sourceStat?.isFile()) throw new HttpError(404, '找不到这个普通文件', 'NOT_FOUND');
  const parentStat = await lstatOrNull(parent.abs);
  if (!parentStat?.isDirectory()) throw new HttpError(400, '目标位置不是目录', 'NOT_A_DIR');
  const sourceParent = await fsp.realpath(path.dirname(from.abs));
  const targetParent = await fsp.realpath(parent.abs);
  if (fold(sourceParent) === fold(targetParent)) {
    throw new HttpError(409, '文件已经在这个目录中', 'SAME_DIRECTORY');
  }
  const wanted = path.posix.join(parent.virtual, path.posix.basename(from.virtual));
  const target = await resolveWrite(wanted, ctx.principal);
  const owner = ownerOf(ctx);
  const record = files.byPath(from.virtual, owner);
  if (owner != null && !record) throw new HttpError(404, '找不到这个文件', 'NOT_FOUND');
  // lstat sees empty directories and dangling symlinks; a stale index is also a
  // conflict, never something this operation may silently replace.
  if (await lstatOrNull(target.abs) || files.byPath(target.virtual)) {
    throw new HttpError(409, '目标位置已存在同名条目，未覆盖', 'ALREADY_EXISTS');
  }

  let source;
  let tempDir;
  let tempFile;
  let installed = null;
  let committed = false;
  let removed = false;
  const log = (action) => audit.add({ actor: ctx.principal?.name ?? null, action,
    target: target.virtual, ip: ctx.ip, detail: `from=${from.virtual}` });
  const cleanupTemp = async () => {
    if (tempFile) { await fsp.unlink(tempFile).catch((e) => { if (!missing(e)) throw e; }); tempFile = null; }
    if (tempDir) { await fsp.rmdir(tempDir); tempDir = null; }
  };
  try {
    source = await fsp.open(from.abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const held = await source.stat();
    if (!unchanged(sourceStat, held) || !held.isFile()) throw changed();
    try {
      // link is an exclusive directory-entry creation: EEXIST even for a broken
      // symlink, and unlike rename it cannot overwrite a concurrently arriving file.
      await fsp.link(from.abs, target.abs);
      installed = held;
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      tempDir = await fsp.mkdtemp(path.join(parent.abs, '.nas-move-'));
      tempFile = path.join(tempDir, 'complete');
      await copyComplete(source, tempFile, held);
      const complete = await fsp.lstat(tempFile);
      await fsp.link(tempFile, target.abs);
      installed = complete;
    }
    if (!unchanged(installed, await lstatOrNull(target.abs))
      || !unchanged(held, await lstatOrNull(from.abs)) || !unchanged(held, await source.stat())) throw changed();
    await cleanupTemp();
    // No SQLite transaction is held across an await. A compare-and-swap detects
    // changed source rows, while UNIQUE(path) rejects a concurrently indexed target.
    tx(() => {
      if (files.byPath(target.virtual)) throw new HttpError(409, '目标索引已存在', 'ALREADY_EXISTS');
      if (record) {
        if (files.movePath(record, target.virtual).changes !== 1) throw changed();
      } else if (files.byPath(from.virtual)) throw changed();
      log('move');
    });
    committed = true;
    // The source still exists if the DB transaction fails. If unlink fails,
    // reverse the index CAS before removing the fully installed destination.
    await fsp.unlink(from.abs);
    removed = true;
    return { ok: true, from: from.virtual, path: target.virtual, size: held.size };
  } catch (error) {
    const recoveryErrors = [];
    if (committed && !removed && record) {
      try {
        tx(() => {
          if (files.movePath({ ...record, path: target.virtual }, from.virtual).changes !== 1) throw changed();
          log('move-rollback');
        });
        committed = false;
      } catch (e) { recoveryErrors.push(e); }
    } else if (!record) committed = false;
    // Never erase the destination if its index could not be restored, or if
    // another writer has replaced the entry since this request published it.
    if (installed && !removed && !committed) {
      try {
        const current = await lstatOrNull(target.abs);
        if (current && !unchanged(installed, current)) throw changed();
        if (current) await fsp.unlink(target.abs);
      } catch (e) { recoveryErrors.push(e); }
    }
    try { await cleanupTemp(); } catch (e) { recoveryErrors.push(e); }
    if (recoveryErrors.length) {
      console.error('[move] compensation failed; retain complete copies', {
        from: from.abs, target: target.abs, tempDir, error, recoveryErrors,
      });
      throw new HttpError(500, '移动未完成且自动回退未完成；已保留完整文件，请管理员核对源与目标', 'MOVE_RECOVERY_REQUIRED');
    }
    throw failure(error);
  } finally {
    if (source) await source.close().catch((e) => console.error('[move] close source', e));
  }
}

/** There is no cross-process or filesystem/SQLite atomic transaction here. */
export function moveFile(body, ctx) {
  const task = pending.then(() => performMove(body, ctx));
  pending = task.catch(() => {});
  return task;
}
