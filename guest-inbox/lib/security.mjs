import fsp from 'node:fs/promises';
import path from 'node:path';
import { SerialLock } from './locks.mjs';
import { conflict, insufficientStorage, rateLimited } from './errors.mjs';

export const DEFAULT_MAX_FILES = 10_000;
export const MAX_FILES = 100_000;

/** Single-process admission control. Every pending task reserves its FULL declared size. */
export class Security {
  constructor({ config, store, locks, stateLock, rateLimiter }) {
    Object.assign(this, { config, store, locks, stateLock, rateLimiter });
    this.diskLock = new SerialLock();
    this.leases = new Map();
    this.lastCleanup = null;
  }

  usage() {
    let completeBytes = 0, reservedBytes = 0, remainingBytes = 0;
    let completeCount = 0, pendingCount = 0;
    for (const u of this.store.state.uploads) {
      if (u.status === 'complete') { completeBytes += u.size; completeCount++; }
      else { reservedBytes += u.size; remainingBytes += Math.max(0, u.size - u.offset); pendingCount++; }
    }
    return { completeBytes, reservedBytes, remainingBytes, usedBytes: completeBytes + reservedBytes,
      completeCount, pendingCount, recordCount: completeCount + pendingCount };
  }

  checkRate(kind, reqIp, collectionId) {
    const limits = this.config.rateLimits;
    for (const [key, limit] of [[`${kind}:ip:${reqIp}`, limits[`${kind}PerIp`]],
      [`${kind}:collection:${collectionId}`, limits[`${kind}PerCollection`]]]) {
      const result = this.rateLimiter.check(key, limit, 60_000);
      if (!result.ok) throw rateLimited(result.retryAfter);
    }
  }

  assertAdmission(collection, size) {
    // Count archived and pending records too, without sorting a file listing.
    let records = 0;
    for (const upload of this.store.state.uploads) {
      if (upload.collectionId === collection.id) records++;
    }
    if (records >= (collection.maxFiles ?? DEFAULT_MAX_FILES)) {
      throw insufficientStorage('FILE_COUNT_EXCEEDED', '该分享已达到文件数量上限');
    }
    const usage = this.usage();
    if (usage.recordCount >= this.config.maxUploadRecords) {
      throw insufficientStorage('GLOBAL_FILE_COUNT_EXCEEDED', '收件任务数量已达到上限，请联系收件人');
    }
    if (size > this.config.maxTotalUploadBytes - usage.usedBytes) {
      throw insufficientStorage('GLOBAL_QUOTA_EXCEEDED', '收件总容量已达到上限，请联系收件人');
    }
  }

  async assertDisk(additionalSize = 0, extraTmp = 0, extraTarget = 0) {
    const [disk, tmp, same] = await Promise.all([this.store.storageInfo(), this.store.tempStorageInfo(), this.store.isSameVolume()]);
    const usage = this.usage();
    // Already-written partial bytes are reflected by statfs; do not reserve them a second time.
    let tmpNeed = usage.remainingBytes + additionalSize + extraTmp;
    let targetNeed = usage.reservedBytes + additionalSize + extraTarget;
    for (const lease of this.leases.values()) { tmpNeed += lease.tmp; targetNeed += lease.target; }
    const check = (info, need) => {
      if (!info.available || !Number.isFinite(info.freeBytes)) {
        if (this.config.minFreeBytes > 0) throw insufficientStorage('DISK_STATUS_UNKNOWN', '暂时无法确认存储容量，请稍后重试');
        return;
      }
      if (info.freeBytes - this.config.minFreeBytes < need) {
        throw insufficientStorage('DISK_RESERVE', '可用空间不足，需要保留安全余量，请联系收件人');
      }
    };
    if (same) {
      let extras = extraTmp + extraTarget;
      for (const lease of this.leases.values()) extras += lease.tmp + lease.target;
      check(disk, usage.remainingBytes + additionalSize + extras);
      check(tmp, usage.remainingBytes + additionalSize + extras);
    } else { check(disk, targetNeed); check(tmp, tmpNeed); }
  }

  async admitDisk(size, reserve = () => {}) {
    return this.diskLock.run(async () => {
      await this.assertDisk(size);
      return reserve();
    });
  }

  async acquireWrite(collectionId, { tmp = 0, target = 0 } = {}) {
    return this.diskLock.run(async () => {
      if (this.leases.size >= this.config.maxConcurrentWrites
        || [...this.leases.values()].filter(x => x.collectionId === collectionId).length >= this.config.maxCollectionWrites) {
        throw rateLimited(2);
      }
      await this.assertDisk(0, tmp, target);
      const key = Symbol('write');
      this.leases.set(key, { collectionId, tmp, target });
      return () => this.leases.delete(key);
    });
  }

  candidate(u, now) {
    if (u.status === 'complete' || u.status === 'finalizing' || u.finalizing) return false;
    if (!/^u_[a-f0-9]{12}$/.test(u.id) || this.locks.isHeld(`upload:${u.id}`)) return false;
    const last = Date.parse(u.updatedAt || u.createdAt);
    return Number.isFinite(last) && now - last >= this.config.incompleteUploadTtlMs;
  }

  async cleanup({ dryRun = true } = {}) {
    const releaseMaintenance = this.locks.tryAcquire('maintenance:cleanup');
    if (!releaseMaintenance) throw conflict('CLEANUP_BUSY', '清理正在进行，请稍后重试');
    let eligibleCount = 0, eligibleBytes = 0, removedCount = 0, reclaimedBytes = 0;
    let expiredCount = 0, expiredBytes = 0;
    const limit = 500;
    try {
      const now = Date.now();
      // Bound each pass; no directory glob/removal and no recursion.
      const ids = this.store.state.uploads.filter(u => this.candidate(u, now)).slice(0, limit).map(u => u.id);
      for (const id of ids) {
        const release = this.locks.tryAcquire(`upload:${id}`);
        if (!release) continue;
        try {
          await this.stateLock.run(async () => {
            const u = this.store.getUpload(id);
            // The lock is ours now, re-evaluate time/status without the isHeld predicate.
            if (!u || u.status === 'complete' || u.status === 'finalizing' || u.finalizing
              || !Number.isFinite(Date.parse(u.updatedAt || u.createdAt))
              || now - Date.parse(u.updatedAt || u.createdAt) < this.config.incompleteUploadTtlMs) return;
            const part = this.store.partPath(id);
            // Only the exact known part within the configured temporary directory may be removed.
            if (path.dirname(path.resolve(part)) !== path.resolve(this.store.config.tmpDir)) return;
            const realParent = await fsp.realpath(path.dirname(part));
            if (realParent !== this.store.tmpRootReal) return;
            const stat = await fsp.lstat(part).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
            if (stat && (!stat.isFile() || stat.isSymbolicLink())) return;
            eligibleCount++; eligibleBytes += stat?.size || 0;
            if (dryRun) return;
            if (stat) await fsp.unlink(part);
            await this.store.removeUpload(id);
            await this.store.persist();
            removedCount++; reclaimedBytes += stat?.size || 0;
          });
        } finally { release(); }
      }
      // 保留期：只清理已完成且超过 retentionDays 的收件（归档区里的文件由归档机制负责）。
      const nowMs = Date.now();
      const retained = this.store.state.uploads
        .filter((u) => u.status === 'complete' && !u.archivedAt)
        .filter((u) => {
          const collection = this.store.getCollectionById(u.collectionId);
          return collection && Number(collection.retentionDays || 0) > 0 && u.completedAt
            && nowMs - Date.parse(u.completedAt) >= Number(collection.retentionDays) * 86_400_000;
        })
        .slice(0, limit);
      for (const upload of retained) {
        const release = this.locks.tryAcquire(`upload:${upload.id}`);
        if (!release) continue;
        try {
          await this.stateLock.run(async () => {
            const u = this.store.getUpload(upload.id);
            const collection = u && this.store.getCollectionById(u.collectionId);
            const days = Number(collection?.retentionDays || 0);
            if (!u || u.status !== 'complete' || u.archivedAt || !(days > 0) || !u.completedAt) return;
            if (nowMs - Date.parse(u.completedAt) < days * 86_400_000) return;
            const root = path.resolve(this.store.collectionDir(collection.storagePath));
            const candidate = path.resolve(root, ...this.store.storedRelativePath(u).split('/'));
            if (!candidate.startsWith(`${root}${path.sep}`)) return;
            const stat = await fsp.lstat(candidate).catch((err) => {
              if (err.code === 'ENOENT') return null;
              throw err;
            });
            if (stat && (!stat.isFile() || stat.isSymbolicLink())) return;
            expiredCount += 1;
            expiredBytes += stat?.size || 0;
            if (dryRun) return;
            if (stat) await fsp.unlink(candidate).catch((err) => { if (err.code !== 'ENOENT') throw err; });
            await this.store.removeUpload(u.id);
            await this.store.persist();
            let dir = path.dirname(candidate);
            while (dir !== root && dir.startsWith(`${root}${path.sep}`)) {
              try { await fsp.rmdir(dir); } catch { break; }
              dir = path.dirname(dir);
            }
          });
        } finally { release(); }
      }
      const result = { dryRun, eligibleCount, eligibleBytes, removedCount, reclaimedBytes,
        expiredCount, expiredBytes,
        checkedAt: new Date().toISOString(), batchLimit: limit, mayHaveMore: ids.length === limit };
      if (!dryRun) this.lastCleanup = result;
      return result;
    } finally { releaseMaintenance(); }
  }

  report() {
    const c = this.config;
    return { policy: { maxTotalUploadBytes: c.maxTotalUploadBytes, minFreeBytes: c.minFreeBytes,
      maxUploadRecords: c.maxUploadRecords, defaultMaxFiles: DEFAULT_MAX_FILES,
      incompleteUploadTtlHours: c.incompleteUploadTtlMs / 3_600_000,
      maxConcurrentWrites: c.maxConcurrentWrites, maxCollectionWrites: c.maxCollectionWrites,
      sessionsPerIpPerMinute: c.rateLimits.sessionPerIp, sessionsPerCollectionPerMinute: c.rateLimits.sessionPerCollection,
      uploadsPerIpPerMinute: c.rateLimits.uploadPerIp, uploadsPerCollectionPerMinute: c.rateLimits.uploadPerCollection },
    usage: this.usage(), activeWrites: this.leases.size, lastCleanup: this.lastCleanup };
  }
}
