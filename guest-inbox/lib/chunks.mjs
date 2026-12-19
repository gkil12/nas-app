import crypto from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { bad, conflict, insufficientStorage, tooLarge } from './errors.mjs';
import { uniqueFileName } from './paths.mjs';

const linkFallbackCodes = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'EMLINK', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP']);

/** 流式计算完整文件 SHA-256，用于完成日志的强身份校验。 */
export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function statOrNull(file) {
  try {
    return await fsp.stat(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * 将请求体流式写入临时文件并计算 SHA-256。
 * 只有长度、哈希都符合预期才返回；任何失败都不会触碰正式 part 文件。
 */
export async function receiveChunk(req, tempPath, { maxBytes, declaredLength, expectedSha }) {
  const handle = await fsp.open(tempPath, 'wx');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let aborted = false;
  try {
    for await (const chunk of req) {
      if (bytes + chunk.length > maxBytes) {
        throw tooLarge('CHUNK_TOO_LARGE', '分片超过允许的大小');
      }
      bytes += chunk.length;
      hash.update(chunk);
      // writeFile 会处理短写，确保落盘数据与参与哈希的内容一致。
      await handle.writeFile(chunk);
    }
    await handle.sync();
  } catch (err) {
    if (err.code === 'ECONNRESET' || err.name === 'AbortError' || req.destroyed) aborted = true;
    if (err instanceof Error && err.status) throw err;
    if (aborted) throw bad('INCOMPLETE_BODY', '上传连接中断，本分片未保存');
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
  if (declaredLength !== null && bytes !== declaredLength) {
    throw bad('INCOMPLETE_BODY', '分片长度与 Content-Length 不一致，本分片未保存');
  }
  if (bytes === 0) throw bad('EMPTY_CHUNK', '分片内容为空');
  const digest = hash.digest('hex');
  if (digest !== expectedSha) {
    throw bad('CHECKSUM_MISMATCH', '分片 SHA-256 校验失败，本分片未保存');
  }
  return { bytes, digest };
}

/**
 * 校验临时分片后追加到 part 文件并 fsync。追加失败会尝试回退到原长度，
 * 保证 offset 不前进。返回新的 part 长度。
 */
export async function appendChunk(partPath, tempPath, expectedOffset, bytes) {
  const st = await statOrNull(partPath);
  const actual = st ? st.size : 0;
  if (!st && expectedOffset !== 0) {
    throw conflict('OFFSET_MISMATCH', '服务器分片状态异常，请重新查询上传状态', { offset: 0 });
  }
  if (actual !== expectedOffset) {
    throw conflict('OFFSET_MISMATCH', '服务器分片长度与记录不一致，请重新查询上传状态', { offset: actual });
  }

  // 首片与 part 在同一临时目录。复用已 fsync 的文件，调用方仍会清理临时名。
  if (!st) {
    const staged = await fsp.stat(tempPath);
    if (staged.size !== bytes) throw new Error(`分片写入长度异常：期望 ${bytes}，实际 ${staged.size}`);
    try {
      await fsp.link(tempPath, partPath);
      return bytes;
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw conflict('OFFSET_MISMATCH', '服务器分片状态已改变，请重新查询上传状态', { offset: await partSize(partPath) });
      }
      if (err.code === 'ENOSPC') throw insufficientStorage('DISK_FULL', '存储空间不足，无法写入分片');
      if (!linkFallbackCodes.has(err.code)) throw err;
    }
  }

  try {
    await pipeline(createReadStream(tempPath), createWriteStream(partPath, { flags: st ? 'a' : 'wx' }));
  } catch (err) {
    if (!st && err.code === 'EEXIST') {
      throw conflict('OFFSET_MISMATCH', '服务器分片状态已改变，请重新查询上传状态', { offset: await partSize(partPath) });
    }
    await fsp.truncate(partPath, expectedOffset).catch(() => {});
    if (err.code === 'ENOSPC') throw insufficientStorage('DISK_FULL', '存储空间不足，无法写入分片');
    throw err;
  }

  const after = await fsp.stat(partPath);
  if (after.size !== expectedOffset + bytes) {
    await fsp.truncate(partPath, expectedOffset).catch(() => {});
    throw new Error(`分片写入长度异常：期望 ${expectedOffset + bytes}，实际 ${after.size}`);
  }
  const fh = await fsp.open(partPath, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
  return after.size;
}

async function copyDurable(source, destination) {
  await pipeline(createReadStream(source), createWriteStream(destination, { flags: 'wx' }));
  const fh = await fsp.open(destination, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function ensureFreeSpace(dir, neededBytes, message) {
  try {
    const stat = await fsp.statfs(dir);
    const free = Number(stat.bsize) * Number(stat.bavail);
    if (Number.isFinite(free) && free < neededBytes) {
      throw insufficientStorage('DISK_FULL', message);
    }
  } catch (err) {
    if (err.status) throw err;
    // 无法读取容量时不阻断，实际写入仍由 ENOSPC 兜底。
  }
}

/**
 * 把完成的 part 文件放入目标目录中的唯一文件名，但**不删除 part**。
 * 调用方必须先持久化 finalizing 日志；链接成功后再持久化 complete 元数据，
 * 最后才允许删除 part。这样链接与元数据之间崩溃时仍可从目标文件安全恢复。
 *
 * onPlan 会在每次尝试链接前调用，调用方必须把 candidate 写入 finalizing 日志。
 * tempName 用于跨盘复制时目标目录内的临时名（由调用方生成并写入日志）。
 * 返回 { storedName, filePath }。
 */
export async function commitPart({ partPath, destDir, fileName, tempName, onPlan, withPublication = async (publish) => publish() }) {
  const size = (await fsp.stat(partPath)).size;
  let lastError = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = await uniqueFileName(destDir, fileName);
    const filePath = path.join(destDir, candidate);
    await onPlan?.({ storedName: candidate });
    let linkFailure;
    try {
      await withPublication(async () => {
        try { await fsp.link(partPath, filePath); }
        catch (err) { linkFailure = err; throw err; }
      }, candidate);
      return { storedName: candidate, filePath };
    } catch (err) {
      if (err !== linkFailure) throw err;
      if (err.code === 'EEXIST') {
        lastError = err;
        continue; // 另一个完成请求抢先占用了该名字
      }
      if (linkFallbackCodes.has(err.code)) {
        const tmpDest = path.join(destDir, tempName);
        try {
          await fsp.rm(tmpDest, { force: true });
          await ensureFreeSpace(destDir, size, '存储空间不足，无法复制完成文件');
          await copyDurable(partPath, tmpDest);
          // 先复制到目标目录内的临时名，再用“不覆盖”的硬链接占位；
          // 这样并发完成同名文件时不会像 rename 那样静默覆盖对方。
          let publishFailure;
          try {
            await withPublication(async () => {
              try { await fsp.link(tmpDest, filePath); }
              catch (err) { publishFailure = err; throw err; }
            }, candidate);
          } catch (linkErr) {
            if (linkErr !== publishFailure) throw linkErr;
            if (linkErr.code === 'EEXIST') {
              await fsp.rm(tmpDest, { force: true }).catch(() => {});
              lastError = linkErr;
              continue;
            }
            if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(linkErr.code)) {
              throw linkErr;
            }
            // 极少数不支持硬链接的文件系统：退化为独占创建，绝不覆盖已有文件。
            // 此时 tmpDest 与最终文件会短暂同时存在，再确认一次目标盘空间。
            await ensureFreeSpace(destDir, size, '存储空间不足，无法复制完成文件');
            await withPublication(async () => {
              await fsp.copyFile(tmpDest, filePath, fsConstants.COPYFILE_EXCL);
              const fh = await fsp.open(filePath, 'r+');
              try {
                await fh.sync();
              } finally {
                await fh.close();
              }
            }, candidate);
          }
          await fsp.rm(tmpDest, { force: true }).catch(() => {});
          return { storedName: candidate, filePath };
        } catch (copyErr) {
          await fsp.rm(tmpDest, { force: true }).catch(() => {});
          if (copyErr.code === 'ENOSPC') {
            throw insufficientStorage('DISK_FULL', '存储空间不足，无法完成文件写入');
          }
          throw copyErr;
        }
      }
      throw err;
    }
  }
  throw conflict('NAME_COLLISION', '同名文件过多，无法完成写入', { lastError: lastError?.code });
}

/** 判断 part 文件是否完整；返回真实大小。 */
export async function partSize(partPath) {
  const st = await statOrNull(partPath);
  return st ? st.size : 0;
}
