import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { GIB } from './config.mjs';
import { sha256File } from './chunks.mjs';

const METADATA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeStorageKey(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
}

function canonicalPath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(parent, child) {
  const rel = path.relative(canonicalPath(parent), canonicalPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function pathsOverlap(a, b) {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

async function pathExists(target) {
  try {
    await fsp.lstat(target);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

/** 尽量把已写入的内容刷到磁盘；平台不支持时忽略。 */
async function syncFile(target) {
  try {
    const handle = await fsp.open(target, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* ignore */
  }
}

/**
 * 持久化状态仓库（单进程）。
 *
 * 设计：
 * - 全量元数据保存在内存，任何变更后调用 persist()，由串行队列做
 *   “写临时文件 -> fsync -> 备份旧文件 -> 原子 rename -> fsync 目录”。
 * - 上传分片数据落在 DATA_DIR/tmp/part-<uploadId>，元数据只记录 offset；
 *   启动时按 part 文件真实大小校正 offset（见 #recover）。
 * - 令牌只保存 SHA-256 摘要，明文只在签发响应中出现一次。
 */
export class Store {
  #saveTail = Promise.resolve();
  #tmpCounter = 0;

  constructor(config, log = () => {}) {
    this.config = config;
    this.log = log;
    this.state = {
      version: METADATA_VERSION,
      createdAt: nowIso(),
      collections: [],
      uploads: [],
      sessions: [],
    };
    this.uploadRootReal = null;
    this.tmpRootReal = null;
    this.dataRootReal = null;
    this.archiveRootReal = null;
    this.sameVolume = null;
  }

  async init() {
    await fsp.mkdir(this.config.dataDir, { recursive: true });
    await fsp.mkdir(this.config.tmpDir, { recursive: true });
    await fsp.mkdir(this.config.uploadDir, { recursive: true });
    // 允许 UPLOAD_DIR 本身是挂载点/符号链接（NAS 常见），但内部解析时使用真实路径。
    this.uploadRootReal = await fsp.realpath(this.config.uploadDir);
    this.tmpRootReal = await fsp.realpath(this.config.tmpDir);
    this.dataRootReal = await fsp.realpath(this.config.dataDir);
    if (this.config.archiveDir) {
      await fsp.mkdir(this.config.archiveDir, { recursive: true });
      this.archiveRootReal = await fsp.realpath(this.config.archiveDir);
      if (isSameOrInside(this.uploadRootReal, this.archiveRootReal) || isSameOrInside(this.archiveRootReal, this.uploadRootReal)) {
        throw new Error('归档目录与收件目录不能互相包含');
      }
    }
    await this.#load();
    this.#validateCollections();
    await this.#recover();
    await this.#resumeArchives();
    this.#purgeExpiredSessions();
    await this.persist();
    // complete 元数据已经 durable，此时才允许清理对应 part。
    await this.#removeCompleteParts();
  }

  async #removeCompleteParts() {
    for (const upload of this.state.uploads) {
      if (upload.status !== 'complete') continue;
      await fsp.rm(this.partPath(upload.id), { force: true }).catch(() => {});
    }
  }

  get metadataPath() {
    return this.config.metadataFile;
  }

  partPath(uploadId) {
    return path.join(this.config.tmpDir, `part-${uploadId}`);
  }

  chunkTempPath() {
    this.#tmpCounter += 1;
    return path.join(
      this.config.tmpDir,
      `chunk-${process.pid}-${Date.now()}-${this.#tmpCounter}-${crypto.randomBytes(4).toString('hex')}.tmp`,
    );
  }

  /** 该 storagePath 是否与服务端内部目录/数据目录重叠。 */
  isReservedStoragePath(storagePath) {
    const segments = String(storagePath || '').split('/').filter(Boolean);
    if (segments.length === 0) return false;
    if (segments.some((segment) => segment.toLowerCase() === '.shiguang-parts')) return true;
    if (!this.uploadRootReal) return true;

    const candidate = path.resolve(this.uploadRootReal, ...segments);
    if (!isSameOrInside(this.uploadRootReal, candidate)) return true;
    if (canonicalPath(candidate) === canonicalPath(this.uploadRootReal)) return true;

    const internals = [this.tmpRootReal, this.dataRootReal, this.config.publicDir];
    for (const internal of internals) {
      if (!internal) continue;
      // 内部目录本身就是 UPLOAD_DIR 时（例如 TMP_DIR=UPLOAD_DIR），内部文件在根上，
      // 合集子目录仍与它们隔离，不需要禁止所有 storagePath。
      if (canonicalPath(internal) === canonicalPath(this.uploadRootReal)) continue;
      if (!isSameOrInside(this.uploadRootReal, internal)) continue; // 内部目录在 UPLOAD_DIR 外
      if (pathsOverlap(candidate, internal)) return true;
    }
    return false;
  }

  #validateCollections() {
    for (const collection of this.state.collections) {
      if (collection.maxFiles === undefined) collection.maxFiles = 10_000;
      if (collection.autoOrganize === undefined) collection.autoOrganize = false;
      if (collection.retentionDays === undefined) collection.retentionDays = 0;
      const storagePath = String(collection.storagePath || '');
      if (!storagePath) {
        throw new Error(`合集 ${collection.id} 缺少 storagePath，拒绝启动`);
      }
      if (this.isReservedStoragePath(storagePath)) {
        throw new Error(
          `合集 ${collection.id} 的存储子目录“${storagePath}”与内部临时/数据目录冲突，拒绝启动`,
        );
      }
    }
  }

  async #load() {
    const main = this.config.metadataFile;
    const bak = `${main}.bak`;
    let source = null;
    let raw = null;
    try {
      raw = await fsp.readFile(main, 'utf8');
      source = main;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      try {
        raw = await fsp.readFile(bak, 'utf8');
        source = bak;
        this.log('warn', '元数据主文件缺失，已从备份恢复', { file: bak });
      } catch (bakErr) {
        if (bakErr.code !== 'ENOENT') throw bakErr;
        return; // 全新部署
      }
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      // 绝不静默重置，否则会丢失所有合集/上传记录。
      throw new Error(`元数据文件损坏，拒绝启动：${source}（${err.message}）`);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.collections)
      || !Array.isArray(parsed.uploads) || !Array.isArray(parsed.sessions)) {
      throw new Error(`元数据文件结构不合法：${source}`);
    }
    this.state = {
      version: METADATA_VERSION,
      createdAt: parsed.createdAt || nowIso(),
      collections: parsed.collections,
      uploads: parsed.uploads,
      sessions: parsed.sessions,
    };
  }

  async #finalizingDestination(upload) {
    const journal = upload.finalizing;
    if (!journal || typeof journal.destDir !== 'string' || typeof journal.storedName !== 'string') {
      return null;
    }
    if (!journal.storedName || journal.storedName !== path.basename(journal.storedName)) return null;
    if (journal.storedName === '.' || journal.storedName === '..') return null;
    if (journal.storedName.toLowerCase() === '.shiguang-parts') return null;
    const plannedDir = path.resolve(this.uploadRootReal, journal.destDir);
    if (!isSameOrInside(this.uploadRootReal, plannedDir)) return null;
    // 恢复时重新核实父目录真实路径，防止崩溃后父目录被换成指向外部的符号链接。
    let dir;
    try {
      dir = await fsp.realpath(plannedDir);
      const stat = await fsp.stat(dir);
      if (!stat.isDirectory()) return null;
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    }
    if (!isSameOrInside(this.uploadRootReal, dir)) return null;
    const dest = path.join(dir, journal.storedName);
    if (!isSameOrInside(this.uploadRootReal, dest)) return null;
    const relativePath = path.relative(this.uploadRootReal, dest).split(path.sep).join('/');
    return { dir, dest, relativePath };
  }

  /**
   * 对已写入 finalizing 日志的上传做幂等收敛：
   * - 目标文件存在且大小、SHA-256 匹配：视为已提交，补写 complete 元数据；
   * - 目标不存在/不匹配：回退为 ready/uploading，保留 part，允许重新 complete。
   * 绝不因为恢复而删除唯一一份完整 part 数据。
   */
  async reconcileFinalizing(upload) {
    const journal = upload.finalizing || {};
    const partPath = this.partPath(upload.id);
    let partStat = null;
    try {
      partStat = await fsp.lstat(partPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (partStat?.isSymbolicLink()) {
      await fsp.rm(partPath, { force: true });
      partStat = null;
    }

    const destination = await this.#finalizingDestination(upload);
    let destStat = null;
    if (destination) {
      try {
        destStat = await fsp.lstat(destination.dest);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }

    // 只按“完整目标路径”判定抢占，不能只看 basename：
    // folderA/photo.jpg 与 folderB/photo.jpg 是合法共存的。
    const journalKey = destination ? normalizeStorageKey(destination.relativePath) : '';
    const claimedByOther = Boolean(journalKey) && this.state.uploads.some((other) => {
      if (other.id === upload.id) return false;
      let otherKey = '';
      if (other.status === 'finalizing' && other.finalizing?.destDir && other.finalizing?.storedName) {
        otherKey = normalizeStorageKey(path.posix.join(other.finalizing.destDir.replaceAll('\\', '/'), other.finalizing.storedName));
      } else if (other.storedName) {
        const collection = this.state.collections.find((item) => item.id === other.collectionId);
        if (collection) {
          otherKey = normalizeStorageKey(path.posix.join(collection.storagePath, this.storedRelativePath(other)));
        }
      }
      return Boolean(otherKey) && otherKey === journalKey;
    });

    const expectedHash = typeof journal.contentSha256 === 'string'
      && /^[a-f0-9]{64}$/i.test(journal.contentSha256)
      ? journal.contentSha256.toLowerCase()
      : null;
    let destHash = null;
    if (destination && !claimedByOther && destStat?.isFile() && !destStat.isSymbolicLink()) {
      destHash = await sha256File(destination.dest).catch((err) => {
        this.log('warn', '恢复时无法读取目标文件以校验哈希', {
          uploadId: upload.id,
          destination: destination.dest,
          error: err.message,
        });
        return null;
      });
    }
    // 大小相同的外部文件不足以证明是我们的落盘文件；必须匹配 complete 前持久化的全文 SHA-256。
    const committed = Boolean(
      destination
      && !claimedByOther
      && expectedHash
      && destStat
      && destStat.isFile()
      && !destStat.isSymbolicLink()
      && destStat.size === upload.size
      && destHash === expectedHash,
    );

    if (committed) {
      upload.status = 'complete';
      upload.offset = upload.size;
      upload.storedName = journal.storedName;
      const collection = this.state.collections.find((item) => item.id === upload.collectionId);
      if (collection && destination) {
        const collectionDir = this.collectionDir(collection.storagePath);
        upload.storedPath = path.relative(collectionDir, destination.dest).split(path.sep).join('/');
      }
      upload.completedAt = upload.completedAt || nowIso();
      upload.finalizing = null;
      upload.updatedAt = nowIso();
      // 跨盘复制在目标目录留下了临时硬链接；认领成功后一并清理。
      if (destination && typeof journal.tempName === 'string'
        && journal.tempName === path.basename(journal.tempName)
        && journal.tempName.startsWith('.shiguang-incoming-')) {
        await fsp.rm(path.join(destination.dir, journal.tempName), { force: true }).catch(() => {});
      }
      // part 必须等调用方把 complete 元数据持久化之后再删；这里只收敛内存状态。
      return 'complete';
    }

    // 只清理自己命名空间内的临时文件，绝不按不可信元数据删除任意路径。
    if (destination && typeof journal.tempName === 'string'
      && journal.tempName === path.basename(journal.tempName)
      && journal.tempName.startsWith('.shiguang-incoming-')) {
      await fsp.rm(path.join(destination.dir, journal.tempName), { force: true }).catch(() => {});
    }

    const actual = partStat ? partStat.size : 0;
    upload.offset = Math.min(actual, upload.size);
    upload.status = upload.offset === upload.size ? 'ready' : 'uploading';
    upload.finalizing = null;
    upload.updatedAt = nowIso();
    if (actual < upload.size) {
      this.log('error', '完成中断且目标文件不可恢复，已回退到分片状态', {
        uploadId: upload.id,
        expected: upload.size,
        partSize: actual,
        destination: destination?.dest || null,
      });
    }
    return upload.status;
  }

  /** 启动恢复：清理半成品分片、按 part 实际大小校正 offset、回收孤儿文件。 */
  async #recover() {
    let changed = false;
    let entries = [];
    try {
      entries = await fsp.readdir(this.config.tmpDir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const validParts = new Set(this.state.uploads.map((u) => `part-${u.id}`));
    for (const entry of entries) {
      if (entry.startsWith('chunk-')) {
        await fsp.rm(path.join(this.config.tmpDir, entry), { force: true });
        changed = true;
      } else if (entry.startsWith('part-') && !validParts.has(entry)) {
        // Unknown part names are left for manual inspection; never delete unrelated files.
      }
    }

    for (const upload of this.state.uploads) {
      // finalizing 是“目标文件可能已链接、元数据尚未 complete”的崩溃窗口。
      // 必须先按日志收敛，不能走普通 offset 校正，否则会误删唯一完整的 part。
      if (upload.status === 'finalizing') {
        await this.reconcileFinalizing(upload);
        changed = true;
        continue;
      }

      const part = this.partPath(upload.id);
      let st = null;
      try {
        st = await fsp.lstat(part);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (upload.status === 'complete') {
        if (upload.finalizing) {
          upload.finalizing = null;
          changed = true;
        }
        // part 在 init persist 之后由 #removeCompleteParts 统一清理。
        continue;
      }
      if (st && st.isSymbolicLink()) {
        await fsp.rm(part, { force: true });
        st = null;
        changed = true;
      }
      let actual = st ? st.size : 0;
      if (upload.size === 0) actual = 0;
      if (actual > upload.offset) {
        // 分片已写入但元数据未持久化（崩溃窗口）：丢弃未确认字节。
        await fsp.truncate(part, upload.offset);
        actual = upload.offset;
        changed = true;
      } else if (actual < upload.offset) {
        this.log('warn', '恢复上传时发现分片文件偏小，已回退 offset', {
          uploadId: upload.id,
          offset: upload.offset,
          actual,
        });
        upload.offset = actual;
        changed = true;
      }
      if (upload.offset > upload.size) {
        upload.offset = 0;
        changed = true;
      }
      const desired = upload.offset === upload.size ? 'ready' : 'uploading';
      if (upload.status !== desired) {
        upload.status = desired;
        upload.updatedAt = nowIso();
        changed = true;
      }
    }
    return changed;
  }

  #purgeExpiredSessions() {
    const now = Date.now();
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((s) => !s.expiresAt || Date.parse(s.expiresAt) > now);
    return this.state.sessions.length !== before;
  }

  async #writeAtomic() {
    const data = JSON.stringify(this.state);
    const main = this.config.metadataFile;
    const bak = `${main}.bak`;
    this.#tmpCounter += 1;
    const tmp = `${main}.${process.pid}.${this.#tmpCounter}.tmp`;
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(data, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await fsp.rename(main, bak);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        await fsp.rm(tmp, { force: true });
        throw err;
      }
    }
    try {
      await fsp.rename(tmp, main);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
    // 尽力 fsync 目录（Windows 通常不支持，忽略错误）。
    try {
      const dir = await fsp.open(path.dirname(main), 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch {
      /* ignore */
    }
  }

  persist() {
    const run = this.#saveTail.catch(() => {}).then(() => this.#writeAtomic());
    this.#saveTail = run;
    return run;
  }

  // ---------------------------------------------------------------- 合集

  getCollectionById(id) {
    return this.state.collections.find((c) => c.id === id) || null;
  }

  getCollectionBySlug(slug) {
    const wanted = String(slug).toLowerCase();
    return this.state.collections.find((c) => c.slug.toLowerCase() === wanted) || null;
  }

  slugExists(slug) {
    return this.state.collections.some((c) => c.slug.toLowerCase() === String(slug).toLowerCase());
  }

  storagePathTaken(storagePath, exceptId = null) {
    const key = normalizeStorageKey(storagePath);
    return this.state.collections.some(
      (c) => c.id !== exceptId && normalizeStorageKey(c.storagePath) === key,
    );
  }

  listCollections() {
    return [...this.state.collections].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  /** 合集收件目录的绝对路径；storagePath 已逐级校验，这里只做分段拼接。 */
  collectionDir(storagePath) {
    return path.join(this.uploadRootReal, ...String(storagePath || '').split('/').filter(Boolean));
  }

  /**
   * 整理归档。
   *
   * 两种模式：
   * - 配置了归档目录（ARCHIVE_DIR）：把已完成文件逐份校验复制到归档目录，确认内容一致后
   *   删除收件区副本，记录标记 archivedAt/archivedPath 并从配额中释放；收件目录本身不动，
   *   之后的新上传仍进收件区。
   * - 未配置归档目录：保持旧的同卷 rename 行为，整体改收件目录名。
   *
   * 两种模式都先落盘 archiving 标记，任何一步断电重启后由 #resumeArchives 收敛。
   */
  async archiveCollection(collection, targetStoragePath) {
    if (collection.archiving) throw new Error('该合集正在归档');
    const mode = this.archiveRootReal ? 'move' : 'rename';
    const from = collection.storagePath;
    if (!targetStoragePath) throw new Error('归档目标不能为空');
    if (mode === 'rename' && targetStoragePath === from) throw new Error('归档目标与当前目录相同');
    collection.archiving = { from, to: targetStoragePath, mode, startedAt: nowIso() };
    await this.persist();
    try {
      await this.#applyArchive(collection);
    } catch (err) {
      delete collection.archiving;
      await this.persist().catch(() => {});
      throw err;
    }
    return collection;
  }

  async #applyArchive(collection) {
    const marker = collection.archiving;
    if (!marker) return;
    if (marker.mode === 'move') {
      await this.#moveCompletedToArchive(collection, marker);
      return;
    }
    const fromDir = this.collectionDir(marker.from);
    const toDir = this.collectionDir(marker.to);
    const fromExists = await pathExists(fromDir);
    const toExists = await pathExists(toDir);
    if (fromExists && toExists) {
      throw new Error(`归档目标已存在目录：${marker.to}`);
    }
    if (fromExists) {
      await fsp.mkdir(path.dirname(toDir), { recursive: true });
      await fsp.rename(fromDir, toDir);
    } else if (!toExists) {
      // 旧目录已被外部删除：仍要保证新位置可用，避免邀请无法再收件。
      await fsp.mkdir(toDir, { recursive: true });
    }
    collection.storagePath = marker.to;
    delete collection.archiving;
    await this.persist();
    await this.#pruneEmptyParents(path.dirname(fromDir));
  }

  /** 逐份复制 -> 校验 -> 删除收件区副本；同名不同内容一律拒绝，不覆盖。 */
  async #moveCompletedToArchive(collection, marker) {
    const fromDir = this.collectionDir(marker.from);
    const toRoot = path.join(this.archiveRootReal, ...String(marker.to).split('/').filter(Boolean));
    let moved = 0;
    for (const upload of this.state.uploads) {
      if (upload.collectionId !== collection.id) continue;
      if (upload.status !== 'complete' || upload.archivedAt) continue;
      const relative = this.storedRelativePath(upload);
      const source = path.join(fromDir, ...relative.split('/'));
      const target = path.join(toRoot, ...relative.split('/'));
      if (!(await pathExists(source))) {
        // 上次已复制但没来得及删：目标在就认领，两个都不在就是数据缺失。
        if (!(await pathExists(target))) throw new Error(`收件区文件缺失：${relative}`);
        await this.#markArchived(upload, marker.to, relative);
        moved += 1;
        continue;
      }
      const digest = await sha256File(source);
      if (await pathExists(target)) {
        if ((await sha256File(target)) !== digest) {
          throw new Error(`归档位置已有同名但内容不同文件：${relative}`);
        }
      } else {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.copyFile(source, target, fsp.constants.COPYFILE_EXCL);
        await syncFile(target);
        if ((await sha256File(target)) !== digest) {
          await fsp.rm(target, { force: true }).catch(() => {});
          throw new Error(`复制后校验不一致，已撤销：${relative}`);
        }
      }
      await fsp.unlink(source);
      await this.#markArchived(upload, marker.to, relative);
      moved += 1;
    }
    collection.archivePath = marker.to;
    collection.archivedAt = nowIso();
    delete collection.archiving;
    await this.persist();
    await this.#pruneEmptyParents(fromDir);
    return moved;
  }

  async #markArchived(upload, targetPath, relative) {
    upload.archivedAt = nowIso();
    upload.archivedPath = `${targetPath}/${relative}`;
    // 每份文件搬完就落盘，断电后重启只补做剩下的。
    await this.persist();
  }

  /** 只回收搬走后变空的父目录，非空目录一律保留。 */
  async #pruneEmptyParents(dir) {
    let current = dir;
    while (current && current !== this.uploadRootReal && isSameOrInside(this.uploadRootReal, current)) {
      try {
        await fsp.rmdir(current);
      } catch {
        return;
      }
      current = path.dirname(current);
    }
  }

  async #resumeArchives() {
    for (const collection of this.state.collections) {
      if (!collection.archiving) continue;
      const { to } = collection.archiving;
      try {
        await this.#applyArchive(collection);
        this.log('warn', '已恢复未完成的目录归档', { id: collection.id, storagePath: collection.storagePath });
      } catch (err) {
        this.log('error', '目录归档恢复失败，需要人工处理', {
          id: collection.id,
          target: to,
          error: err?.message,
        });
      }
    }
  }

  async createCollection(fields) {
    let id = randomId('c');
    while (this.getCollectionById(id)) id = randomId('c');
    const ts = nowIso();
    const collection = {
      id,
      slug: fields.slug,
      title: fields.title,
      subtitle: fields.subtitle || '',
      description: fields.description || '',
      recipientName: fields.recipientName || '',
      category: fields.category || 'other',
      theme: fields.theme || 'minimal',
      storagePath: fields.storagePath,
      accessCodeHash: fields.accessCodeHash || null,
      expiresAt: fields.expiresAt ?? null,
      maxTotalBytes: fields.maxTotalBytes,
      maxFileBytes: fields.maxFileBytes,
      maxFiles: fields.maxFiles ?? 10_000,
      archiveTemplate: fields.archiveTemplate || '',
      acceptedExtensions: fields.acceptedExtensions || [],
      allowFolders: fields.allowFolders !== false,
      autoOrganize: fields.autoOrganize === true,
      retentionDays: Number.isSafeInteger(fields.retentionDays) ? fields.retentionDays : 0,
      status: fields.status || 'open',
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.collections.push(collection);
    return collection;
  }

  async updateCollection(id, changes) {
    const collection = this.getCollectionById(id);
    if (!collection) return null;
    Object.assign(collection, changes, { updatedAt: nowIso() });
    return collection;
  }

  // ---------------------------------------------------------------- 上传

  getUpload(id) {
    return this.state.uploads.find((u) => u.id === id) || null;
  }

  listUploadsByCollection(collectionId) {
    return this.state.uploads
      .filter((u) => u.collectionId === collectionId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  listUploadsBySession(sessionId) {
    return this.state.uploads
      .filter((u) => u.sessionId === sessionId)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  findUploadByFingerprint(collectionId, sessionId, fingerprint, relativePath) {
    return this.state.uploads.find(
      (u) => u.collectionId === collectionId
        && u.sessionId === sessionId
        && u.fingerprint === fingerprint
        && u.relativePath === relativePath,
    ) || null;
  }

  async createUpload(fields) {
    let id = randomId('u');
    while (this.getUpload(id)) id = randomId('u');
    const ts = nowIso();
    const upload = {
      id,
      collectionId: fields.collectionId,
      sessionId: fields.sessionId,
      name: fields.name,
      relativePath: fields.relativePath,
      size: fields.size,
      lastModified: fields.lastModified ?? 0,
      fingerprint: fields.fingerprint,
      offset: 0,
      status: fields.size === 0 ? 'ready' : 'uploading',
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
      storedName: null,
    };
    this.state.uploads.push(upload);
    return upload;
  }

  async updateUpload(id, changes) {
    const upload = this.getUpload(id);
    if (!upload) return null;
    Object.assign(upload, changes, { updatedAt: nowIso() });
    return upload;
  }

  /** 已完成文件的落盘相对路径（相对合集 storagePath）：自动整理后可能与用户上传路径不同。 */
  storedRelativePath(upload) {
    if (upload.storedPath) return upload.storedPath;
    const dir = path.posix.dirname(upload.relativePath || upload.name);
    const name = upload.storedName || upload.name;
    return dir === '.' ? name : path.posix.join(dir, name);
  }

  async removeUpload(id) {
    const index = this.state.uploads.findIndex((u) => u.id === id);
    if (index === -1) return false;
    this.state.uploads.splice(index, 1);
    return true;
  }

  collectionUsage(collectionId) {
    let completeBytes = 0;
    let fileCount = 0;
    let uploadingCount = 0;
    let reservedBytes = 0;
    let archivedBytes = 0;
    let archivedCount = 0;
    for (const upload of this.state.uploads) {
      if (upload.collectionId !== collectionId) continue;
      if (upload.status === 'complete') {
        if (upload.archivedAt) {
          archivedBytes += upload.size;
          archivedCount += 1;
          continue;
        }
        completeBytes += upload.size;
        fileCount += 1;
      } else {
        uploadingCount += 1;
        reservedBytes += upload.size;
      }
    }
    return {
      completeBytes,
      fileCount,
      uploadingCount,
      reservedBytes,
      archivedBytes,
      archivedCount,
      usedBytes: completeBytes + reservedBytes,
    };
  }

  summary() {
    let fileCount = 0;
    let totalBytes = 0;
    let uploadingCount = 0;
    let archivedBytes = 0;
    for (const upload of this.state.uploads) {
      if (upload.status === 'complete') {
        if (upload.archivedAt) {
          archivedBytes += upload.size;
          continue;
        }
        fileCount += 1;
        totalBytes += upload.size;
      } else {
        uploadingCount += 1;
      }
    }
    return {
      collectionCount: this.state.collections.length,
      fileCount,
      totalBytes,
      uploadingCount,
      archivedBytes,
    };
  }

  // ---------------------------------------------------------------- 会话

  async createSession({ kind, collectionId = null, ttlMs }) {
    let id = randomId(kind === 'admin' ? 'a' : 'g');
    while (this.state.sessions.some((s) => s.id === id)) id = randomId(kind === 'admin' ? 'a' : 'g');
    const ts = nowIso();
    const session = {
      id,
      kind,
      collectionId,
      tokenHash: null,
      createdAt: ts,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      lastSeenAt: ts,
    };
    this.state.sessions.push(session);
    return session;
  }

  findSessionByTokenHash(tokenHash) {
    return this.state.sessions.find((s) => s.tokenHash === tokenHash) || null;
  }

  revokeGuestSessions(collectionId) {
    const collection = this.getCollectionById(collectionId);
    if (collection) collection.guestGeneration = (collection.guestGeneration || 0) + 1;
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter(s => s.kind !== 'guest' || s.collectionId !== collectionId);
    return before - this.state.sessions.length;
  }

  revokeAdminSessions() {
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((session) => session.kind !== 'admin');
    return before - this.state.sessions.length;
  }

  async deleteSession(id) {
    const index = this.state.sessions.findIndex((s) => s.id === id);
    if (index === -1) return false;
    this.state.sessions.splice(index, 1);
    return true;
  }

  purgeExpiredSessions() {
    return this.#purgeExpiredSessions();
  }

  // ---------------------------------------------------------------- 容量

  async storageInfoAt(dir) {
    try {
      const stat = await fsp.statfs(dir);
      const totalBytes = Number(stat.bsize) * Number(stat.blocks);
      const freeBytes = Number(stat.bsize) * Number(stat.bavail);
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
        return { available: false, totalBytes: null, freeBytes: null };
      }
      return {
        available: true,
        totalBytes,
        freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
      };
    } catch (err) {
      this.log('warn', '无法读取存储容量', { error: err.message });
      return { available: false, totalBytes: null, freeBytes: null };
    }
  }

  storageInfo() {
    return this.storageInfoAt(this.uploadRootReal);
  }

  tempStorageInfo() {
    return this.storageInfoAt(this.tmpRootReal);
  }

  /** TMP_DIR 与 UPLOAD_DIR 是否位于同一文件系统；同盘完成可硬链接，不额外占空间。 */
  async isSameVolume() {
    if (this.sameVolume !== null) return this.sameVolume;
    try {
      const [uploadStat, tmpStat] = await Promise.all([
        fsp.stat(this.uploadRootReal),
        fsp.stat(this.tmpRootReal),
      ]);
      this.sameVolume = String(uploadStat.dev) === String(tmpStat.dev);
    } catch {
      this.sameVolume = false;
    }
    return this.sameVolume;
  }

  /** 演示合集只在开发模式自动创建；固定 slug 与文案由接口契约规定。 */
  async ensureDemoCollection() {
    if (this.getCollectionBySlug('inbox-demo')) return false;
    let storagePath = 'inbox-demo';
    let n = 1;
    while (this.storagePathTaken(storagePath)) {
      n += 1;
      storagePath = `inbox-demo-${n}`;
    }
    await this.createCollection({
      slug: 'inbox-demo',
      title: '文件就位，安心交付',
      subtitle: '我的私人收件箱',
      description: '请上传照片、视频、文档或整个文件夹，原始文件与目录结构会完整保留。',
      recipientName: '收件人',
      category: 'other',
      theme: 'minimal',
      storagePath,
      accessCodeHash: null,
      expiresAt: null,
      maxTotalBytes: 500 * GIB,
      maxFileBytes: 50 * GIB,
      acceptedExtensions: [],
      allowFolders: true,
      status: 'open',
    });
    await this.persist();
    return true;
  }
}
