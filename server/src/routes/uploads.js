import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { config } from '../config.js';
import { HttpError, json, readJson, pipeToFile, int } from '../http.js';
import { safeResolve, sanitizeName, uniquePath, PathError } from '../safe-path.js';
import { assertWritePath } from '../paths.js';
import { files, uploads, targets, trash, audit, users, quotaUsage } from '../db.js';
import { conflictPolicyOf, dedupModeOf } from '../policy.js';
import { touchDevice, clientIp, ownerOf } from '../auth.js';

/**
 * 上传接口 —— 本产品最核心的一段。
 *
 * 三条链路：
 * ① 秒传：init 带 sha256，服务端已有同内容 → 硬链接（同卷 O(1)）或本地复制，
 *         手机零流量。跨卷 link 失败自动回退 copy，用户仍然无感。
 * ② 断点续传：每个分片落盘后登记位图，init 时返回已收分片索引，
 *         客户端只补缺的。杀进程 / 重启 / 切网都靠这个原地恢复。
 * ③ 完整性：complete 时边合并边算 sha256，与客户端声明值不符则拒绝入库。
 */

const wrap = (e) => {
  if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
  throw e;
};

function resolveTarget(remotePath, parent, name) {
  const raw = remotePath || path.posix.join(parent || config.defaultTarget, sanitizeName(name));
  try {
    const dir = path.posix.dirname(raw);
    const base = sanitizeName(path.posix.basename(raw));
    if (!dir || dir === '.') throw new PathError('缺少目标目录');
    const virtual = path.posix.join(dir, base);
    return { virtual, name: base };
  } catch (e) {
    wrap(e);
  }
}

const partPath = (id, idx) => path.join(config.tmpDir, id, `${idx}.part`);
const uploadDir = (id) => path.join(config.tmpDir, id);

/**
 * 取上传任务并校验归属。多用户隔离的一道闸：
 * 设备令牌只能操作**自己这个成员**发起的任务；越权统一报 404（与「不存在」同义，
 * 不向别的成员泄露「这个 uploadId 是否真的存在」）。
 */
function ownUpload(ctx, id) {
  const u = uploads.get(id);
  if (!u) throw new HttpError(404, '上传任务不存在', 'NO_UPLOAD');
  const owner = ownerOf(ctx);
  if (owner != null && u.owner_id !== owner) throw new HttpError(404, '上传任务不存在', 'NO_UPLOAD');
  return u;
}

/**
 * 配额闸门。返回「还差多少字节」，够用则返回 null。
 *
 * 为什么在 init 和 complete 各查一次：
 *   init 查 —— 让用户在点下「备份」的下一秒就知道超了，而不是传完 4 GB 再说；
 *   complete 查 —— init 到 complete 之间可能又并发了十几个任务，
 *                只靠 init 那道闸，20 个任务会同时挤过同一个「还剩 1 MB」。
 *
 * 秒传 / 去重 / 空文件走的是「不新增占用」的路径，不经过这里。
 */
function quotaGap(incomingBytes, excludeUploadId = null) {
  if (!config.quotaBytes) return null;
  // 已归档 + 分片暂存 + 回收站。只算归档会低估真实占用：
  // 一个正在传的大文件，分片躺在 tmp 里、还没进 files 表 —— 不算它，配额等于没限。
  // 回收站同理：它占着盘，只是「用户还能捞回来」。
  // complete 阶段要排除当前任务自己的分片，否则同一份字节被算两遍（见调用处）。
  // 注意：这里是**全局配额**，files.stats() 刻意不传 owner —— 配额是整块盘的物理上限，
  // 不是「每个成员一块」，按 owner 过滤会严重低估真实占用。
  const used = quotaUsage(null, excludeUploadId);
  const after = used + incomingBytes;
  if (after <= config.quotaBytes) return null;
  return {
    used,
    limit: config.quotaBytes,
    incoming: incomingBytes,
    overflow: after - config.quotaBytes,
  };
}

/**
 * 成员配额闸门（与全局 quotaGap 独立，两个都要过）。
 * NULL / 0 = 没给这位成员单独设限。只算该成员自己的归档 + 分片 + 回收站；
 * 不把别家成员的占用算进来 —— 这正是「成员配额」和「全局配额」的区别。
 */
function memberQuotaGap(owner, incomingBytes, excludeUploadId = null) {
  if (!owner) return null;
  const quota = users.quotaOf(owner);
  if (quota == null || quota <= 0) return null;
  const used = quotaUsage(owner, excludeUploadId);
  const after = used + incomingBytes;
  if (after <= quota) return null;
  return {
    scope: 'member',
    ownerId: owner,
    ownerName: users.get(owner)?.name ?? owner,
    used,
    limit: quota,
    incoming: incomingBytes,
    overflow: after - quota,
  };
}

function throwQuota(gap) {
  const gb = (n) => (n / 1024 ** 3).toFixed(2);
  if (gap.scope === 'member') {
    throw new HttpError(
      507,
      `超出成员存储配额（${gap.ownerName}）：上限 ${gb(gap.limit)} GB，已用 ${gb(gap.used)} GB，` +
        `本次需要 ${gb(gap.incoming)} GB，还差 ${gb(gap.overflow)} GB。` +
        `请清理该成员的文件，或请管理员在成员设置里调高配额。`,
      'QUOTA_EXCEEDED',
    );
  }
  throw new HttpError(
    507,
    `超出存储配额：上限 ${gb(gap.limit)} GB，已用 ${gb(gap.used)} GB，` +
      `本次需要 ${gb(gap.incoming)} GB，还差 ${gb(gap.overflow)} GB。` +
      `请清理 NAS 上的文件，或调高 NAS_QUOTA（设为 0 表示不限）。`,
    'QUOTA_EXCEEDED',
  );
}

/** 空文件的 sha256，用于把 0 字节上传也纳入哈希索引 */
const EMPTY_SHA256 = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');

/**
 * 「内容全空」探测：只看开头这么多个字节。
 *
 * 真实文件无论什么格式，头几个字节必有结构 —— JPEG 是 FF D8 FF、PNG 是
 * 89 50 4E 47、PDF 是 %PDF、zip/docx 是 PK\x03\x04。一个都不带非零字节
 * 的媒体或文档是不存在的，所以这个判据不会误伤。
 */
const ZERO_PROBE_BYTES = 16;

/** 小于这个体积的文件不判 —— 几百字节的空占位文件是合法的 */
const ZERO_FILL_MIN_SIZE = 4096;

/** 纯函数，便于直接断言 */
function isZeroFill(head) {
  if (!head || head.length < ZERO_PROBE_BYTES) return false;
  for (let i = 0; i < ZERO_PROBE_BYTES; i++) if (head[i] !== 0) return false;
  return true;
}

/** 拍摄时间的可信下限：1990-01-01。早于它的值只可能是单位错误或脏数据 */
const MIN_TAKEN_AT = Date.UTC(1990, 0, 1);

/**
 * 校验客户端上报的拍摄时间。
 *
 * 只在「像个人类时间」时才采信。这条闸门有实际用处：
 * MediaStore 的 `date_taken` 是**毫秒**，而 `date_added` / `date_modified` 是**秒**，
 * 混用差 1000 倍 —— 秒当成毫秒用，整批照片会落到 1970 年，且不报任何错。
 * 宁可这里判成 null 回落到文件时间，也不要把垃圾写进索引。
 */
function validTakenAt(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < MIN_TAKEN_AT) return null;
  if (n > Date.now() + 86400_000) return null;   // 未来一天以内算合理（时区/设备时钟偏差）
  return Math.round(n);
}

/**
 * 把拍摄时间落到磁盘的 mtime 上。
 *
 * files 表里存了 taken_at，但 DSM File Station 看的是文件系统的 mtime ——
 * 不设的话，所有照片在 NAS 上显示的「修改时间」都是上传那一刻，按时间排序全乱。
 * atime 用当前时间：拍摄时间描述的是「内容何时产生」，不是「最后一次被读」。
 *
 * 失败只忽略：某些文件系统/权限组合下 utimes 会被拒，而它只是一条「更好」的元数据，
 * 不该让一次成功的上传因此报错。
 */
async function applyTakenAt(abs, takenAt) {
  if (!takenAt) return;
  await fsp.utimes(abs, new Date(), new Date(takenAt)).catch(() => {});
}

async function writeChunk(out, buf) {
  if (!out.write(buf)) await once(out, 'drain');
}

async function cleanupTmp(id) {
  await fsp.rm(uploadDir(id), { recursive: true, force: true }).catch(() => {});
}

export function register(router) {
  /**
   * 入队：决定这个文件「传还是不传、从哪一片开始传」。
   * 客户端拿到 instant=true 就直接标记完成，一个字节都不用发。
   */
  router.add('POST', '/api/v1/uploads/init', async (req, res, p, ctx) => {
    const b = await readJson(req, config.maxBodyBytes);
    const owner = ownerOf(ctx);
    const size = int(b.size, 'size');
    const { virtual, name } = resolveTarget(b.remotePath, b.parent, b.name);
    const takenAt = validTakenAt(b.takenAt);

    let target;
    try {
      target = await safeResolve(virtual, config.roots);
    } catch (e) {
      wrap(e);
    }

    // —— 三道闸（唯一根 → 成员被分配的目录 → 该目录已存在）——
    // 在这里就拦掉，不等到分片传完才拒绝：越权者拿不到任何「传了一半」的状态。
    // 判据必须在服务端；客户端只是提示。
    try {
      await assertWritePath(virtual, ctx.principal, config.roots);
    } catch (e) {
      wrap(e);
    }

    touchDevice(b.deviceId, { name: b.deviceName, platform: b.platform });
    targets.touch(path.posix.dirname(virtual));

    const policy = conflictPolicyOf();
    const dedupMode = dedupModeOf();
    const st = await fsp.stat(target.abs).catch(() => null);
    // sha256 统一小写，并**校验格式**。
    // 小写是因为 byHashAt / byHash 都是精确匹配 —— 大小写差一个字母就等于「查无此内容」。
    // 校验格式是因为：不校验的话，一个 20 字符的垃圾串会被当成哈希一路写进 uploads 表，
    // 到 complete 阶段才必然 HASH_MISMATCH —— 报错点离病根太远，排查要绕一大圈。
    // （`GET /files/hash/:sha256` 那边一直有这道校验，init 这里原先漏了。）
    const sha = b.sha256 ? String(b.sha256).toLowerCase() : null;
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) {
      throw new HttpError(400, 'sha256 必须是 64 位十六进制字符串', 'BAD_HASH');
    }

    // 空文件没必要走分片：直接落盘，省一次往返
    if (size === 0) {
      await fsp.mkdir(path.dirname(target.abs), { recursive: true });
      let finalVirtual = virtual;
      /** 本次真的写了字节的那个磁盘路径。为 null 表示「文件本来就在那儿」，不该去动它的时间戳 */
      let wroteAbs = null;
      if (!st) {
        await fsp.writeFile(target.abs, Buffer.alloc(0));
        wroteAbs = target.abs;
      } else if (st.isFile() && st.size === 0) {
        // 目标位置已经是个 0 字节文件 —— 内容必然完全相同（都是空），
        // 没必要再落一份 a (1).txt。0 字节没有「内容」可去重，但「重复」
        // 这件事依然成立，用户看到两个空文件只会觉得程序没脑子
        finalVirtual = virtual;
      } else if (policy === 'keep-both') {
        const alt = await uniquePath(target.abs);
        await fsp.writeFile(alt, Buffer.alloc(0));
        wroteAbs = alt;
        finalVirtual = path.posix.join(path.posix.dirname(virtual), path.basename(alt));
      }
      if (wroteAbs) await applyTakenAt(wroteAbs, takenAt);
      files.insert({ sha256: EMPTY_SHA256, path: finalVirtual, size: 0, mtime: b.mtime, takenAt, deviceId: b.deviceId, ownerId: owner });
      return json(res, 200, { instant: true, reason: 'empty', path: finalVirtual, size: 0 });
    }

    // —— ① 目标位置已经有东西了 ——
    if (st) {
      // 1a. 库里就有这个落点、哈希也对 —— 最便宜的一条，先试它
      if (sha) {
        const known = files.byHashAt(sha, virtual, owner);
        if (known && known.size === size) {
          return json(res, 200, { instant: true, reason: 'same-path', path: virtual, size });
        }
      }

      // 1b. 库里查不到 —— 但这**不代表不重复**（这就是原先漏掉的那一格）。
      //     files 表不一定知道磁盘上有什么：用户手动拷进来的文件、数据库被重建过、
      //     从旧版本迁上来的归档，都没有记录。原先到这里就直接按 conflictPolicy
      //     走了，于是「目标位置明明有一份一模一样的文件」被当成新文件，
      //     老老实实传完每一片，最后 keep-both 再给出一份 x (1).jpg。
      //     实算一次目标文件的哈希，把这一格补上。
      if (sha && st.isFile() && st.size === size) {
        const real = await hashFile(target.abs);
        if (real === sha) {
          // 顺手补一条记录：这个文件已经在 NAS 上了，下次走 1a，不必再算
          files.insert({ sha256: sha, path: virtual, size, mtime: Math.round(st.mtimeMs), takenAt, deviceId: b.deviceId, ownerId: owner });
          return json(res, 200, { instant: true, reason: 'same-path', path: virtual, size, verified: true });
        }
      }

      if (policy === 'skip') {
        return json(res, 200, { instant: true, reason: 'skipped-by-policy', path: virtual, size });
      }
      // overwrite / keep-both 都继续往下走。新的内容是什么要等传完才知道，
      // 落点的最终裁决（覆盖、改名、还是不要）放在 complete —— 那里有服务端自己算的哈希。
    }

    // —— ② 别处已经有同内容 ——
    //
    // 位置很要紧：这一整段原先写在 `!st` 里面，于是「目标位置有同名但内容不同的文件」
    // 时它根本不执行，同内容副本会被再复制/硬链接一份进去。现在按策略分开：
    //   content → 什么都不建，直接告诉客户端「NAS 上已经有了，在 /xxx」
    //   link    → 变一份到目标位置（保路径、零额外占用），目标被占用时自然让位
    if (sha && !st) {
      if (dedupMode === 'content') {
        const existing = await findContentCopy(sha, size, virtual, owner);
        if (existing) {
          // path 必须是**已有那份的真实位置**，不能写本次的目标路径 ——
          // 本次什么都没落盘，谎报落点会让客户端账本记下一个空目录，
          // 而且下次同步还会白跑一次往返。
          return json(res, 200, {
            instant: true, reason: 'dedup-skip',
            path: existing, existingPath: existing, size,
          });
        }
      } else if (dedupMode === 'link') {
        const dedup = await tryDedup(sha, size, target.abs, virtual, owner);
        if (dedup) {
          files.insert({ sha256: sha, path: dedup.path, size, mtime: b.mtime, takenAt, deviceId: b.deviceId, ownerId: owner });
          return json(res, 200, { instant: true, reason: dedup.reason, path: dedup.path, size });
        }
      }
      // off：不做任何内容级判定，直接往下走
    }

    // —— 断点续传：同内容 + 同落点的未完成任务直接复用 ——
    // 用归一化后的 sha（不是 b.sha256）：上传方可能发大写，直接拿去比对会漏掉续传
    const existing = uploads.findResumable(sha, size, virtual, owner);
    if (existing) {
      const idxs = uploads.chunkIndexes(existing.id);
      const bytes = uploads.receivedBytes(existing.id);
      uploads.touch(existing.id);
      return json(res, 200, {
        instant: false,
        resumed: true,
        uploadId: existing.id,
        chunkSize: existing.chunk_size,
        totalChunks: existing.total_chunks,
        received: idxs,
        receivedBytes: bytes,
        path: virtual,
        size,
      });
    }

    // —— 全新任务 ——
    // 走到这里说明前面所有「不新增占用」的分支都没命中（秒传、去重、空文件、
    // 同路径已存在、策略跳过），这次是真的要往 NAS 上写新字节，所以过配额闸门。
    const gap = quotaGap(size) || memberQuotaGap(owner, size);
    if (gap) throwQuota(gap);

    const chunkSize = Math.min(Number(b.chunkSize) || config.chunkSize, config.chunkSize);
    const totalChunks = Math.max(1, Math.ceil(size / chunkSize));
    const id = crypto.randomUUID();
    await fsp.mkdir(uploadDir(id), { recursive: true });
    uploads.create({
      id, sha256: sha, size, chunkSize, totalChunks,
      virtualPath: virtual, name, deviceId: b.deviceId, ownerId: owner, takenAt,
    });

    json(res, 200, {
      instant: false, resumed: false,
      uploadId: id, chunkSize, totalChunks, received: [], receivedBytes: 0,
      path: virtual, size,
    });
  });

  /** 收分片。幂等：同一片重传就是覆盖写，不会把进度搞坏。 */
  router.add('PUT', '/api/v1/uploads/:id/chunks/:n', async (req, res, p, ctx) => {
    const u = ownUpload(ctx, p.id);
    if (u.status !== 'open') throw new HttpError(409, `任务已 ${u.status}`, 'NOT_OPEN');

    const idx = int(p.n, 'chunk index');
    if (idx >= u.total_chunks) {
      throw new HttpError(400, `分片序号越界：${idx} / ${u.total_chunks}`, 'CHUNK_RANGE');
    }

    const offset = idx * u.chunk_size;
    const expected = Math.min(u.chunk_size, u.size - offset);
    const tmp = partPath(p.id, idx) + '.tmp';
    await fsp.mkdir(uploadDir(p.id), { recursive: true });

    const written = await pipeToFile(req, tmp, expected);
    if (written !== expected) {
      await fsp.unlink(tmp).catch(() => {});
      throw new HttpError(400, `分片长度不符：期望 ${expected}，实际 ${written}`, 'CHUNK_SIZE_MISMATCH');
    }
    await fsp.rename(tmp, partPath(p.id, idx));   // 原子落盘，不会留半片
    uploads.addChunk(p.id, idx, written);
    uploads.touch(p.id);

    json(res, 200, {
      ok: true, idx, bytes: written,
      receivedCount: uploads.chunkCount(p.id),
      receivedBytes: uploads.receivedBytes(p.id),
    });
  });

  /** 查询任务状态，App 冷启动恢复队列时用 */
  router.add('GET', '/api/v1/uploads/:id', async (req, res, p, ctx) => {
    const u = ownUpload(ctx, p.id);
    json(res, 200, {
      uploadId: u.id,
      status: u.status,
      path: u.virtual_path,
      size: u.size,
      chunkSize: u.chunk_size,
      totalChunks: u.total_chunks,
      received: u.status === 'open' ? uploads.chunkIndexes(u.id) : [],
      receivedBytes: u.status === 'open' ? uploads.receivedBytes(u.id) : u.size,
    });
  });

  /** 合并成文件并入库。缺片直接 409 把缺口告诉客户端。 */
  router.add('POST', '/api/v1/uploads/:id/complete', async (req, res, p, ctx) => {
    const u = ownUpload(ctx, p.id);

    if (u.status === 'done') {
      return json(res, 200, { ok: true, alreadyDone: true, path: u.virtual_path, size: u.size });
    }
    if (u.status !== 'open') throw new HttpError(409, `任务已 ${u.status}`, 'NOT_OPEN');

    const have = new Set(uploads.chunkIndexes(u.id));
    const missing = [];
    for (let i = 0; i < u.total_chunks; i++) if (!have.has(i)) missing.push(i);
    if (missing.length) {
      throw new HttpError(409, `还缺 ${missing.length} 个分片`, 'MISSING_CHUNKS');
    }

    let target;
    try {
      target = await safeResolve(u.virtual_path, config.roots);
    } catch (e) {
      wrap(e);
    }

    // 落点再过一次三道闸。init 到 complete 之间管理员可能改了分配
    // （把这位成员的目录收回、或删掉了那个目录），此时必须拒绝并入队，
    // 而不是把一份已经传完的文件悄悄落到一个已经不该写的地方。
    try {
      await assertWritePath(u.virtual_path, ctx.principal, config.roots);
    } catch (e) {
      wrap(e);
    }

    // —— 合并 + 边算 sha256 ——
    // 合并产物放在**目标根同卷**（目标文件所在目录），而不是 tmp 目录：
    // tmp 卷与归档卷往往不是同一块盘，放 tmp 里最后 rename 会 EXDEV 退化成 copy，
    // 等于「先写满 tmp 卷、再整份复制到归档卷」的双倍 IO。直接写目标卷，rename 同卷 O(1)。
    await fsp.mkdir(path.dirname(target.abs), { recursive: true });
    const merged = path.join(path.dirname(target.abs), `.nas-merge-${u.id}.tmp`);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(merged);
    // 边合并边留一份「开头 16 字节」，供下面的空内容判定用
    let headProbe = Buffer.alloc(0);
    try {
      for (let i = 0; i < u.total_chunks; i++) {
        const rd = fs.createReadStream(partPath(u.id, i));
        for await (const c of rd) {
          if (headProbe.length < ZERO_PROBE_BYTES) {
            headProbe = Buffer.concat([headProbe, c.subarray(0, ZERO_PROBE_BYTES - headProbe.length)]);
          }
          hash.update(c);
          await writeChunk(out, c);
        }
      }
      out.end();
      await once(out, 'finish');
    } catch (e) {
      out.destroy();
      await fsp.unlink(merged).catch(() => {});
      throw new HttpError(500, `合并分片失败：${e.message}`, 'MERGE_FAILED');
    }

    const actual = hash.digest('hex');
    if (u.sha256 && u.sha256.toLowerCase() !== actual) {
      // 校验不过：清位图逼客户端整份重传，避免把坏文件写进归档
      uploads.clearChunks(u.id);
      await fsp.unlink(merged).catch(() => {});
      throw new HttpError(422, `内容校验失败：声明 ${u.sha256.slice(0, 12)}… 实收 ${actual.slice(0, 12)}…`, 'HASH_MISMATCH');
    }

    const finalSize = (await fsp.stat(merged)).size;

    // 哈希对得上，但内容本身是空的 —— 唯一能穿过完整性校验的损坏。
    //
    // 客户端从源读到一大段 0x00 时，它算出的、声明的、以及服务端回算的 sha256
    // 全都是「全零的哈希」，三方一致，闸门放行，于是 NAS 上落一个大小正确却
    // 打不开的文件，而界面上写的是「上传成功」。真机出过一次（客户端原生读字节
    // 的那条通路把数据写进了跨语言传参时复制出来的副本，见
    // client/src/platform/native-file-read.ts 的 readChannelRange）。那边已修，
    // 这里是最后一道：宁可让用户看到一次明确的失败，也不要存下一份假备份。
    if (finalSize >= ZERO_FILL_MIN_SIZE && isZeroFill(headProbe)) {
      uploads.clearChunks(u.id);
      await fsp.unlink(merged).catch(() => {});
      throw new HttpError(
        422,
        '内容为空（开头 16 字节全是 0x00）：源文件可能没有被正确读出，请重试',
        'ZERO_FILL',
      );
    }

    const policy = conflictPolicyOf();
    const dedupMode = dedupModeOf();

    // —— 落点裁决 ——
    //
    // 刻意排在配额闸门**之前**：这次到底有没有新增占用，取决于裁决的结论，
    // 先把它判出来，配额闸门才有正确的输入。
    await fsp.mkdir(path.dirname(target.abs), { recursive: true });
    const existingAtTarget = await fsp.stat(target.abs).catch(() => null);
    let finalAbs = target.abs;
    let finalVirtual = u.virtual_path;
    let skipped = false;
    /** 「别处已有同内容」时那份内容的真实位置。非空表示本次一个字节都没落盘 */
    let dedupAt = null;

    if (existingAtTarget) {
      const known = files.byHashAt(actual, u.virtual_path, u.owner_id);
      let sameContent = Boolean(known && known.size === finalSize);
      // 库里没有这条记录就实算一次目标文件。与 init 里 1b 是同一个道理：
      // 走到这一步内容已经传完、流量省不回来了，但至少不要再留第二份。
      // 尺寸对不上就不必读 —— 省下这一次 IO。
      if (!sameContent && existingAtTarget.isFile() && existingAtTarget.size === finalSize) {
        sameContent = (await hashFile(target.abs)) === actual;
      }
      if (sameContent || policy === 'skip') {
        skipped = true;
      } else if (policy === 'keep-both') {
        finalAbs = await uniquePath(target.abs);
        finalVirtual = path.posix.join(path.posix.dirname(u.virtual_path), path.basename(finalAbs));
      }
    }

    // 目标位置本来是空的，但别处已经有一份同内容 —— 内容级去重的最后一道。
    // 客户端没给哈希、或者 init 到 complete 之间别处又落了一份，都靠这里兜住。
    if (!skipped && !existingAtTarget && dedupMode === 'content') {
      dedupAt = await findContentCopy(actual, finalSize, u.virtual_path, u.owner_id);
      if (dedupAt) skipped = true;
    }

    // 合并完成、真正落盘前再查一次：init 到 complete 之间可能又并发进来了若干任务，
    // 每个都在 init 时看到「还有空间」。这次以**当前**用量为准。
    // 被跳过的情况不占新空间，不必查。
    if (!skipped) {
      const gap = quotaGap(finalSize, u.id) || memberQuotaGap(u.owner_id, finalSize, u.id);
      if (gap) {
        uploads.clearChunks(u.id);
        await fsp.unlink(merged).catch(() => {});
        throwQuota(gap);
      }
    }

    if (!skipped) {
      try {
        await fsp.rename(merged, finalAbs);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsp.copyFile(merged, finalAbs);
        await fsp.unlink(merged).catch(() => {});
      }
      await fsp.chmod(finalAbs, 0o644).catch(() => {});
      // 拍摄时间落到磁盘 mtime —— DSM 里看到的「修改时间」才是拍摄时间，
      // 而不是「上传时间」。放在 chmod 之后、入库之前：入的是自己的账，盘上是别人的视图。
      await applyTakenAt(finalAbs, u.taken_at);
      files.insert({
        sha256: actual, path: finalVirtual, size: finalSize,
        mtime: Date.now(), takenAt: u.taken_at, deviceId: u.device_id, ownerId: u.owner_id,
      });
    } else if (dedupAt) {
      // 别处已有同内容：本次不落盘，**也不写记录** ——
      // 写了就是一条指向不存在文件的幽灵行，它会污染「已备份」列表，
      // 还会让下一次去重查询把一个空目录当成「已有副本」。
      await fsp.unlink(merged).catch(() => {});
      finalVirtual = dedupAt;
    } else {
      // 目标位置本身就有同内容：文件本来就在那儿，补一条记录即可
      // （缺了才补 —— insert 是 upsert，重复调用无害）。
      // 不调 utimes：那份文件不是这次写的，它的时间戳不该被这次上传改写。
      await fsp.unlink(merged).catch(() => {});
      files.insert({
        sha256: actual, path: finalVirtual, size: finalSize,
        mtime: Date.now(), takenAt: u.taken_at, deviceId: u.device_id, ownerId: u.owner_id,
      });
    }

    uploads.setStatus(u.id, 'done');
    await cleanupTmp(u.id);

    // 审计：谁在何时把什么传上来了。只记不删，是「出了事说得清」的底牌。
    audit.add({
      actor: req.principal?.name ?? null,
      action: skipped ? 'upload-dedup' : 'upload',
      target: finalVirtual,
      ip: clientIp(req),
      detail: `size=${finalSize} sha256=${actual}`,
    });

    json(res, 200, {
      ok: true, path: finalVirtual, size: finalSize,
      sha256: actual, skipped,
      // 只有真的因冲突改名落盘才算 renamed。去重命中时 finalVirtual 也是
      // 「≠ 本次目标」，但那不是改名，混在一起会让详情页对用户胡说
      renamed: !skipped && finalVirtual !== u.virtual_path,
      existingPath: dedupAt ?? undefined,
    });
  });

  /** 放弃任务，清掉分片占的空间 */
  router.add('DELETE', '/api/v1/uploads/:id', async (req, res, p, ctx) => {
    const u = ownUpload(ctx, p.id);
    uploads.setStatus(u.id, 'aborted');
    uploads.clearChunks(u.id);
    await cleanupTmp(u.id);
    json(res, 200, { ok: true, aborted: u.id });
  });
}

/**
 * 流式算一个**本地**文件的 sha256。
 *
 * 存在的理由：去重判定原先完全依赖 files 表，而这张表并不一定知道磁盘上有什么 ——
 * 用户手动拷进 NAS 的文件、数据库被重建过、从旧版本迁上来的归档，
 * 都会让「目标位置明明有一份一模一样的文件」变成「查不到记录 → 当成新文件 → 再传一遍」。
 *
 * 实算一次的成本是一次本地顺序读（没有网络往返），拿它换掉一次 4 GB 的重复上传
 * 是毫无疑问划算的。只在「目标位置已有文件 + 尺寸也对得上」这两条同时成立时才调用。
 */
function hashFile(abs) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(abs);
    s.on('error', reject);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 在库里找一个「同内容的活副本」，**只看不动**。
 *
 * 与下面的 tryDedup 是一对，区别在副作用：tryDedup 会把副本变到目标位置，
 * 这个函数什么都不建。内容级去重（dedupMode=content）用的是它 ——
 * 结论是「这份内容 NAS 上已经有一份了」，于是跳过，不产生第二份。
 *
 * `excludeVirtual` 必须传本次的目标路径：不排掉它的话，
 * 「目标位置自己就是那份内容」会被报成「别处已有」，
 * 客户端于是提示用户「已在 /x/y.jpg」——而那就是他刚选的地方，等于什么都没说。
 */
async function findContentCopy(sha256, size, excludeVirtual, owner) {
  for (const rec of files.byHash(sha256, owner)) {
    if (rec.size !== size || rec.path === excludeVirtual) continue;
    let src;
    try {
      src = await safeResolve(rec.path, config.roots);
    } catch {
      continue;   // 老记录落在白名单之外，忽略
    }
    const st = await fsp.stat(src.abs).catch(() => null);
    if (st?.isFile()) return rec.path;
  }
  return null;
}

/**
 * 秒传探测：在别处找到同 sha256 的文件就把它「变」到目标位置。
 * 同卷 → 硬链接（O(1)，不额外占空间）；跨卷 → 本地复制（手机依然零流量）。
 *
 * 返回的 path 必须是**本次请求的目标虚拟路径**。
 * 这里曾经写成 `rec.path.replace(/[^/]+$/, basename(targetAbs))`——
 * 那是拿源记录的路径换掉文件名，只有「目标和源恰好在同一目录」时才成立。
 * 而秒传是全局按哈希搜副本，源记录可能在任何地方，于是：
 *   ① App 会显示「已归档到 /photo/2026/10/x.jpg」，而文件其实落在用户选的目录；
 *   ② 客户端账本记下错误落点，下次同步白跑一次往返；
 *   ③ files.insert 写入一条与已有行重名的记录，归档清单出现重影。
 * 三个症状同源，所以这里必须用目标路径，不能用源路径。
 */
async function tryDedup(sha256, size, targetAbs, targetVirtual, owner) {
  const candidates = files.byHash(sha256, owner).filter((r) => r.size === size);
  if (!candidates.length) return null;

  for (const rec of candidates) {
    let src;
    try {
      src = await safeResolve(rec.path, config.roots);
    } catch {
      continue;   // 老记录落在白名单之外，忽略
    }
    const ok = await fsp.stat(src.abs).then((s) => s.isFile(), () => false);
    if (!ok) continue;

    try {
      await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
      await fsp.link(src.abs, targetAbs);
      return { path: targetVirtual, reason: 'dedup-link' };
    } catch (e) {
      if (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'EMLINK') {
        try {
          await fsp.copyFile(src.abs, targetAbs);
          return { path: targetVirtual, reason: 'dedup-copy' };
        } catch (e2) {
          if (e2.code === 'EEXIST') continue;
          throw e2;
        }
      }
      if (e.code === 'EEXIST') continue;
      throw e;
    }
  }
  return null;
}
