import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { HttpError } from './http.js';
import { safeResolve, sanitizeName, PathError } from './safe-path.js';
import { gateway, assertWritePath } from './paths.js';
import { classifyExtension } from './filetype.js';
import { files, tokens } from './db.js';
import { openBackupDb, tx } from './backup-db.js';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: false, wifiNames: [], requireCharging: true, requireWifi: true, windowStartMinute: null,
  windowEndMinute: null, daysOfWeek: null, includeVideos: true, includeImages: true,
  includeScreenshots: true, maxFileBytes: null, targetDir: '', lastRunAt: null, lastResult: null,
});
const DEFAULT_TARGET = '/phone-backup';
const MAX_LIST = 5000, MAX_PATH = 1024, MAX_ID = 128, MAX_FAILURES = 1000;
const BOOLEANS = ['enabled', 'requireCharging', 'requireWifi', 'includeVideos', 'includeImages', 'includeScreenshots'];
const WRITABLE = [...BOOLEANS, 'wifiNames', 'windowStartMinute', 'windowEndMinute', 'daysOfWeek', 'maxFileBytes', 'targetDir'];
const SHOT = /(^|\/)(screenshots?|screen[ _-]?shots?)(\/|$)|^(screenshot|screen[ _-]?shot)/i;
const bad = (message, code = 'INVALID_BACKUP') => { throw new HttpError(400, message, code); };
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validText = (s, max = MAX_PATH) => typeof s === 'string' && s.length > 0 && s.length <= max && s.trim() === s && !/[\u0000-\u001f\u007f]/.test(s);
const pathFail = (e) => { if (e instanceof PathError) throw new HttpError(e.status || 400, e.message, e.code || 'BAD_PATH'); throw e; };
const defaultData = () => ({ ...DEFAULT_CONFIG, wifiNames: [] });
const nonneg = (v, label, safe = true) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 2 ** 53 || (safe && !Number.isSafeInteger(v))) bad(`${label} 必须是非负${safe ? '安全整数' : '有限数'}`);
  return v;
};
const join = (dir, name) => (dir === '/' ? '' : dir) + '/' + name;
const samePath = (a, b) => process.platform === 'win32' ? path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase() : a === b;
function targetOption(s) {
  if (typeof s !== 'string' || s.length > MAX_PATH || !validText(s) || (s !== '/' && (!s.startsWith('/') || s.endsWith('/')))) bad('targetDir 必须是规范的虚拟目录路径');
  let normalized;
  try { normalized = s.split('/').filter(Boolean).map((p) => sanitizeName(p)).join('/'); } catch { bad('targetDir 必须是规范的虚拟目录路径'); }
  if (s !== '/' && !samePath(s, '/' + normalized)) bad('targetDir 必须是规范且不与目标名称冲突的虚拟目录路径');
  return s === DEFAULT_TARGET || s === '' ? '' : s;
}
function optionPatch(body, old = defaultData()) {
  if (!obj(body)) bad('备份配置必须是 JSON 对象');
  const out = {};
  const extra = Object.keys(body).find((k) => !WRITABLE.includes(k) && !['lastRunAt', 'lastResult', 'encryptedDirs'].includes(k));
  if (extra) bad(`未知配置字段：${extra}`, 'UNKNOWN_SETTING');
  for (const k of ['lastRunAt', 'lastResult']) if (body[k] !== undefined && JSON.stringify(body[k]) !== JSON.stringify(old[k])) bad(`${k} 由服务端维护`, 'READ_ONLY_SETTING');
  if (Object.keys(body).length === 1 && body.encryptedDirs !== undefined) { /* compatibility: server-owned, ignored */ }
  for (const k of BOOLEANS) if (body[k] !== undefined) {
    if (typeof body[k] !== 'boolean') bad(`${k} 必须是布尔值`);
    out[k] = body[k];
  }
  if (body.wifiNames !== undefined) {
    if (!Array.isArray(body.wifiNames) || body.wifiNames.length > 64 || body.wifiNames.some((s) => typeof s !== 'string' || !validText(s, 128))) bad('wifiNames 必须是最多 64 个 1..128 字符的 SSID');
    out.wifiNames = [...new Set(body.wifiNames)];
  }
  for (const k of ['windowStartMinute', 'windowEndMinute']) if (body[k] !== undefined) {
    const v = body[k];
    if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1439)) bad(`${k} 必须是 0..1439 整数或 null`);
    out[k] = v;
  }
  if (body.daysOfWeek !== undefined) {
    const d = body.daysOfWeek;
    if (d !== null && (!Array.isArray(d) || d.length < 1 || d.length > 7 || new Set(d).size !== d.length || d.some((x) => typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 6))) bad('daysOfWeek 必须是 null 或最多 7 个不重复的 0..6 整数');
    out.daysOfWeek = d === null ? null : [...d].sort((a, b) => a - b);
  }
  if (body.maxFileBytes !== undefined) {
    if (body.maxFileBytes !== null) nonneg(body.maxFileBytes, 'maxFileBytes');
    if (body.maxFileBytes === 0) bad('maxFileBytes 必须为 null 或正数');
    out.maxFileBytes = body.maxFileBytes;
  }
  if (body.targetDir !== undefined) out.targetDir = targetOption(body.targetDir);
  return out;
}
function checkResult(rep, runs) {
  const failures = JSON.parse(rep.failed);
  return { source: 'report', runId: rep.run_id, status: !failures.length ? 'completed' : (rep.uploaded + rep.skipped + rep.bytes === 0 ? 'failed' : 'partial'),
    runKnown: Boolean(runs), uploaded: rep.uploaded, skipped: rep.skipped, bytes: rep.bytes, failures, reportedAt: rep.reported_at };
}

/** No background device access or uploads: the authenticated client evaluates its conditions locally, uploads, and reports the outcome. */
export class BackupService {
  constructor({ dbFile, clock } = {}) {
    this.db = openBackupDb(dbFile);
    this.clock = clock || (() => Date.now());
    this.timer = null;
  }
  now() { const n = this.clock(); if (!Number.isFinite(n)) throw new Error('invalid backup clock'); return Math.floor(n); }
  close() { this.stop(); this.db.close(); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  start(intervalMs) {
    this.stop();
    const ms = Number(intervalMs ?? process.env.NAS_BACKUP_TICK_MS ?? 60_000);
    if (!Number.isFinite(ms) || ms < 1000 || ms > 2147483647) throw new Error('NAS_BACKUP_TICK_MS 必须在 1000..2147483647');
    this.timer = setInterval(() => this.tick(), Math.floor(ms)).unref();
    return this.timer;
  }
  // Maintenance only; no lastRun is overwritten without a client check.
  tick() {
    if (!this.db.isOpen) return false;
    // Node's DatabaseSync can still have an unexecuted reset() statement until microtasks run.
    // Avoid destroying a prepared statement on close; checkpoint/release are also unnecessary when idle.
    return true;
  }
  auth(ctx, { write = false } = {}) {
    const who = ctx?.principal;
    if (!who || !['root', 'admin', 'device'].includes(who.kind)) throw new HttpError(401, '需要登录或有效令牌', 'AUTH_REQUIRED');
    if (who.kind !== 'root') {
      const t = tokens.get(who.id);
      if (!t || t.kind !== who.kind || t.revoked_at || (t.expires_at !== null && t.expires_at !== undefined && t.expires_at <= this.now())) throw new HttpError(401, '令牌已失效', 'TOKEN_REVOKED');
      const scopes = String(who.scope ?? t.scope ?? 'full').split(' ');
      if (write && (scopes.includes('read') || scopes.includes('upload')) && !scopes.includes('full')) throw new HttpError(403, '只读或上传令牌不能修改配置或计划报告', 'SCOPE_READ_ONLY');
      if (who.kind === 'device') {
        const owner = t.user_id || 'family';
        const dirs = this.memberDirs(owner);
        if (!dirs) throw new HttpError(503, '无法读取成员目录权限', 'MEMBER_LOOKUP_FAILED');
        return { owner, deviceId: t.id, key: `device:${t.id}:${owner}`, principal: { kind: 'device', id: t.id, dirs } };
      }
      return { owner: `admin:${who.id}`, deviceId: who.id, key: `admin:${who.id}`, principal: { kind: 'admin', id: who.id, dirs: null } };
    }
    return { owner: 'root', deviceId: 'root', key: 'root', principal: { kind: 'root', id: 'root', dirs: null, scope: 'full' } };
  }
  memberDirs(owner) {
    let meta;
    try {
      meta = new DatabaseSync(config.dbFile, { readOnly: true });
      const row = meta.prepare('SELECT dirs FROM users WHERE id=?').get(owner);
      if (!row) return [];
      const dirs = JSON.parse(row.dirs);
      return Array.isArray(dirs) ? dirs.map((s) => String(s)) : null;
    } catch { return null; } finally { try { meta?.close(); } catch {} }
  }
  latest(a) {
    const rep = this.db.prepare('SELECT * FROM backup_reports WHERE token_key=? ORDER BY reported_at DESC LIMIT 1').get(a.key);
    const check = this.db.prepare('SELECT * FROM backup_runs WHERE token_key=? ORDER BY checked_at DESC LIMIT 1').get(a.key);
    if (rep && (!check || rep.reported_at >= check.checked_at)) {
      const runs = Boolean(this.db.prepare('SELECT 1 FROM backup_runs WHERE id=? AND token_key=?').get(rep.run_id, a.key));
      return { lastRunAt: rep.reported_at, lastResult: checkResult(rep, runs) };
    }
    if (check) return { lastRunAt: check.checked_at, lastResult: { source: 'check', runId: check.id, status: check.status, counts: JSON.parse(check.counts), toUpload: check.listed - check.skipped, targetDir: check.target_dir } };
    return { lastRunAt: null, lastResult: null };
  }
  optionsOf(a) {
    const row = this.db.prepare('SELECT data FROM backup_configs WHERE token_key=?').get(a.key);
    if (!row) return defaultData();
    try {
      const parsed = JSON.parse(row.data);
      if (!obj(parsed)) throw Error('not an object');
      // Validate stored types on load, but keep lastRunAt/lastResult exclusively from run/report tables.
      const out = { ...defaultData(), ...optionPatch(parsed) };
      if (parsed.daysOfWeek === null) out.daysOfWeek = null;
      return out;
    } catch (e) { if (e instanceof HttpError) throw new HttpError(500, '备份配置损坏', 'BACKUP_CONFIG_CORRUPT'); throw new HttpError(500, '备份配置损坏', 'BACKUP_CONFIG_CORRUPT'); }
  }
  config(a) { return { ...this.optionsOf(a), ...this.latest(a), encryptedDirs: null }; }
  async resolveTarget(dir, principal) {
    try {
      await safeResolve(dir, config.roots);
      gateway(dir, principal, config.roots);
      await assertWritePath(dir, principal, config.roots);
    } catch (e) { pathFail(e); }
  }
  async putConfig(a, body) {
    const old = this.optionsOf(a);
    const patch = optionPatch(body, old);
    const merged = { ...old, ...patch };
    const target = merged.targetDir || DEFAULT_TARGET;
    try { mergeTargetSharedDataRejected(target); } catch (e) { pathFail(e); }
    await this.resolveTarget(target, a.principal);
    tx(this.db, () => this.db.prepare(`INSERT INTO backup_configs(token_key,owner_id,device_id,data,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(token_key) DO UPDATE SET owner_id=excluded.owner_id,device_id=excluded.device_id,data=excluded.data,updated_at=excluded.updated_at`).run(a.key, a.owner, a.deviceId, JSON.stringify(merged), this.now()));
    return this.config(a);
  }
  async check(a, body) {
    if (!obj(body) || !Array.isArray(body.files) || body.files.length < 1 || body.files.length > MAX_LIST) bad(`files 必须包含 1..${MAX_LIST} 项`);
    if (body.deviceId !== undefined && body.deviceId !== a.deviceId) bad('deviceId 必须与已认证设备一致，不能替其他设备检查', 'BAD_DEVICE_ID');
    const cfg = this.optionsOf(a), targetDir = cfg.targetDir || DEFAULT_TARGET;
    try { mergeTargetSharedDataRejected(targetDir); } catch (e) { pathFail(e); }
    const result = [];
    for (const [i, f] of body.files.entries()) {
      if (!obj(f)) bad(`files[${i}] 必须是对象`);
      if (typeof f.name !== 'string' || !validText(f.name) || safeNameOnly(f.name) !== f.name) bad(`files[${i}].name 必须是规范文件名`);
      nonneg(f.size, `files[${i}].size`); nonneg(f.mtime, `files[${i}].mtime`, false);
      if (f.localId !== undefined && !validText(f.localId, MAX_ID)) bad(`files[${i}].localId 不合法`);
      if (f.sha256 !== undefined && (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(f.sha256))) bad(`files[${i}].sha256 必须为 64 位十六进制`, 'BAD_HASH');
      if (f.type !== undefined && !['image', 'video', 'screenshot', 'other'].includes(f.type)) bad(`files[${i}].type 必须是 image、video、screenshot 或 other`);
      const relative = f.relativePath ?? '';
      if (relative !== '') {
        if (typeof relative !== 'string' || relative.startsWith('/') || relative.endsWith('/') || relative.includes('\\')) bad(`files[${i}].relativePath 必须是相对 POSIX 路径`);
        const parts = relative.split('/');
        if (parts.length > 32 || parts.some((s) => !validText(s) || safeNameOnly(s) !== s)) bad(`files[${i}].relativePath 不合法`);
        if (parts.at(-1) !== f.name) bad(`files[${i}].relativePath 末段应与 name 一致`);
      }
      const remote = join(targetDir, relative || f.name);
      if (remote.length > MAX_PATH) bad(`files[${i}] 的 remotePath 过长`);
      const abs = await this.resolveSource(a, remote, targetDir);
      const kind = classifyExtension(path.extname(f.name).slice(1));
      const shot = f.type === 'screenshot' || (f.type === undefined && (SHOT.test(f.name) || SHOT.test(relative)));
      const excluded = shot ? !cfg.includeScreenshots : kind === '视频' ? !cfg.includeVideos : kind === '图片' ? !cfg.includeImages : !cfg.includeImages && !cfg.includeVideos;
      result.push({ index: i, name: f.name, size: f.size, mtime: f.mtime, ...(f.localId !== undefined ? { localId: f.localId } : {}), sha256: f.sha256?.toLowerCase(), rel: relative || f.name, remote, abs, excluded });
    }
    const counts = { exists: 0, tooLarge: 0, excluded: 0, alreadyDone: 0 };
    for (const f of result) {
      if (f.excluded) { counts.excluded++; f.reason = 'excluded'; continue; }
      if (cfg.maxFileBytes !== null && f.size > cfg.maxFileBytes) { counts.tooLarge++; f.reason = 'tooLarge'; continue; }
      const stat = await fsp.stat(f.abs).catch((e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ELOOP') return null; throw e; });
      const byDigest = f.sha256 && files.byHashAt(f.sha256, f.remote, a.owner);
      const sameDigest = Boolean(byDigest && byDigest.size === f.size && stat?.isFile() && stat.size === f.size && await sha(f.abs) === f.sha256);
      // Uploads apply taken_at to disk but persist Date.now() in files.mtime.
      // A metadata match is only sufficient if the same ordinary disk file exists and matches the table size; when the client supplies a hash it must also equal the stored content.
      let sameSizeMtime = false;
      if (stat?.isFile() && stat.size === f.size) {
        const known = files.byPath(f.remote, a.owner);
        sameSizeMtime = Math.round(stat.mtimeMs) === Math.round(f.mtime) ||
          Boolean(known && known.size === f.size && known.mtime !== null && Math.round(known.mtime) === Math.round(f.mtime) &&
            (f.sha256 ? known.sha256 === f.sha256 && await sha(f.abs) === f.sha256 : await sha(f.abs) === known.sha256));
      }
      if (sameDigest || sameSizeMtime) { counts.exists++; f.reason = 'exists'; continue; }
    }
    const toUpload = result.filter((f) => !f.reason), now = this.now(), runId = crypto.randomUUID();
    tx(this.db, () => {
      this.db.prepare('INSERT INTO backup_runs(id,token_key,owner_id,device_id,checked_at,listed,skipped,counts,target_dir,status,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(runId, a.key, a.owner, a.deviceId, now, result.length, result.length - toUpload.length, JSON.stringify(counts), targetDir, 'checked', now);
      const ins = this.db.prepare('INSERT INTO backup_plans(run_id,entry_no,item,state) VALUES (?,?,?,?)');
      for (const f of result) if (!f.reason) ins.run(runId, f.index, JSON.stringify({ name: f.name, rel: f.rel, remote: f.remote, size: f.size, mtime: f.mtime, sha256: f.sha256 || null }), 'pending');
    });
    return { toUpload: toUpload.map(({ name, size, mtime, localId }) => ({ name, size, mtime, ...(localId !== undefined ? { localId } : {}) })),
      skipped: result.length - toUpload.length, reason: counts, targetDir, runId,
      ...(toUpload.length ? { resumeHint: '用 /api/v1/uploads/init 按 remotePath 入队，复用已收到的分片；完成后在 /api/v1/backup/report 报告 runId。' } : {}) };
  }
  async resolveSource(a, remote, targetDir) {
    let r;
    try { r = await safeResolve(remote, config.roots); } catch (e) { pathFail(e); }
    try { gateway(targetDir, a.principal, config.roots); } catch (e) { pathFail(e); }
    await assertWritePath(targetDir, a.principal, config.roots);
    return r.abs;
  }
  report(a, body) {
    if (!obj(body)) bad('请求体必须是 JSON 对象');
    if (!validText(body.runId, 128) || !/^[A-Za-z0-9._:-]+$/.test(body.runId)) bad('runId 必须是非空的安全字符串');
    const uploaded = nonneg(body.uploaded, 'uploaded'), skipped = nonneg(body.skipped, 'skipped'), bytes = nonneg(body.bytes, 'bytes', false);
    const failures = body.failed ?? [];
    if (!Array.isArray(failures) || failures.length > MAX_FAILURES) bad(`failed 必须是数组（最多 ${MAX_FAILURES} 项）`);
    const failList = failures.map((f, i) => {
      if (!obj(f) || typeof f.name !== 'string' || !f.name || f.name.length > MAX_PATH || !f.name.trim() || /[\u0000-\u001f\u007f]/.test(f.name) || typeof f.error !== 'string' || !f.error.trim() || f.error.length > 512 || /[\u0000-\u001f\u007f]/.test(f.error)) bad(`failed[${i}] 必须是 {name,error}`);
      return { name: f.name, error: f.error };
    });
    if (uploaded === 0 && bytes !== 0) bad('没有成功上传时 bytes 必须为 0');
    const now = this.now();
    const old = this.db.prepare('SELECT * FROM backup_reports WHERE run_id=?').get(body.runId);
    if (old) return this.reportOutput(a, old, uploaded, skipped, bytes, failList);
    const run = this.db.prepare('SELECT * FROM backup_runs WHERE id=?').get(body.runId);
    if (run && (run.token_key !== a.key || run.device_id !== a.deviceId)) throw new HttpError(409, 'runId 不属于此设备', 'RUN_CONFLICT');
    let plan = [];
    if (run) plan = this.db.prepare('SELECT * FROM backup_plans WHERE run_id=? ORDER BY entry_no').all(body.runId);
    if (run) {
      const pending = plan.filter((p) => p.state === 'pending');
      if (uploaded + failList.length !== pending.length) bad('报告须恰好解释本次 check 的全部待上传项', 'REPORT_COUNT_MISMATCH');
      const failed = failList.map((f) => {
        const matches = pending.filter((p) => { const item = JSON.parse(p.item); return [item.remote, item.rel, item.name].includes(f.name); });
        if (matches.length !== 1) bad('请按 relativePath 区分同名文件，失败项必须唯一对应本次 check 计划', 'REPORT_FILE_MISMATCH');
        return { item: JSON.parse(matches[0].item), error: f.error };
      });
      const estimated = pending.reduce((sum, p) => sum + JSON.parse(p.item).size, 0);
      if (bytes > estimated || (uploaded === 0 && bytes !== 0)) bad('bytes 超出本次 check 待上传文件大小', 'REPORT_BYTES_INVALID');
      tx(this.db, () => {
        for (const p of pending) {
          const item = JSON.parse(p.item);
          const f = failed.find((x) => x.item === item);
          this.db.prepare('UPDATE backup_plans SET state=?, error=? WHERE run_id=? AND entry_no=?').run(f ? 'failed' : 'uploaded', f?.error || null, body.runId, p.entry_no);
        }
        this.insertReport(a, body.runId, uploaded, skipped, bytes, failList, now);
      });
    } else {
      tx(this.db, () => this.insertReport(a, body.runId, uploaded, skipped, bytes, failList, now));
    }
    return this.reportOutput(a, this.db.prepare('SELECT * FROM backup_reports WHERE run_id=?').get(body.runId), uploaded, skipped, bytes, failList);
  }
  insertReport(a, id, uploaded, skipped, bytes, failed, at) {
    this.db.prepare('INSERT INTO backup_reports(run_id,token_key,owner_id,device_id,uploaded,skipped,bytes,failed,reported_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, a.key, a.owner, a.deviceId, uploaded, skipped, bytes, JSON.stringify(failed), at);
  }
  reportOutput(a, old, uploaded, skipped, bytes, failed) {
    const f = JSON.parse(old.failed);
    if (old.token_key !== a.key || old.device_id !== a.deviceId) throw new HttpError(409, 'runId 已由其他设备使用', 'RUN_CONFLICT');
    if (old.uploaded !== uploaded || old.skipped !== skipped || old.bytes !== bytes || JSON.stringify(f) !== JSON.stringify(failed)) throw new HttpError(409, '同一 runId 的重复报告不一致', 'RUN_CONFLICT');
    return { ok: true, ...checkResult(old, Boolean(this.db.prepare('SELECT 1 FROM backup_runs WHERE id=?').get(old.run_id))), runId: old.run_id };
  }
  runs(a, limit, days) {
    const history = [];
    const reported = new Map(this.db.prepare('SELECT r.*, CASE WHEN p.id IS NULL THEN 0 ELSE 1 END AS known FROM backup_reports r LEFT JOIN backup_runs p ON p.id=r.run_id WHERE r.token_key=? ORDER BY r.reported_at DESC LIMIT ?').all(a.key, limit).map((r) => [r.run_id, r]));
    for (const r of this.db.prepare('SELECT * FROM backup_runs WHERE token_key=? ORDER BY checked_at DESC LIMIT ?').all(a.key, limit)) {
      const rep = reported.get(r.id);
      history.push(rep ? { ...checkResult(rep, true), checkedAt: r.checked_at, listed: r.listed, counts: JSON.parse(r.counts), targetDir: r.target_dir }
        : { source: 'check', runId: r.id, status: r.status, at: r.checked_at, listed: r.listed, skipped: r.skipped, counts: JSON.parse(r.counts), targetDir: r.target_dir, uploaded: 0, bytes: 0, failures: [] });
    }
    const oldest = this.db.prepare('SELECT checked_at AS at FROM backup_runs WHERE token_key=? ORDER BY checked_at DESC LIMIT 1 OFFSET ?').get(a.key, limit - 1)?.at;
    for (const rep of reported.values()) if (!history.some((r) => r.runId === rep.run_id) && (oldest === undefined || rep.reported_at >= oldest)) history.push(checkResult(rep, Boolean(rep.known)));
    history.sort((a, b) => b.at - a.at);
    const since = this.now() - days * 86400_000;
    const devices = this.db.prepare('SELECT device_id AS deviceId, MAX(reported_at) AS lastRunAt, COALESCE(SUM(uploaded),0) AS uploadedFiles, COALESCE(SUM(bytes),0) AS uploadedBytes, COALESCE(SUM(json_array_length(failed)),0) AS failures FROM backup_reports WHERE token_key=? AND reported_at>=? GROUP BY device_id ORDER BY lastRunAt DESC').all(a.key, since);
    return { history: history.slice(0, limit), devices };
  }
}
function safeNameOnly(name) {
  try { const s = sanitizeName(name); if (name.includes('/') || name.includes('\\')) return null; return s; } catch { return null; }
}
function mergeTargetSharedDataRejected(dir) {
  const d = path.resolve(config.dataDir); const safe = (s) => process.platform === 'win32' ? path.join(s).toLowerCase() : path.join(s);
  for (const root of config.roots) {
    if (dir === root.virtual || dir.startsWith(root.virtual === '/' ? '/' : root.virtual + '/')) {
      const r = path.resolve(root.disk);
      if (safe(d) === safe(r) || safe(d).startsWith(safe(r) + path.sep)) throw new PathError('targetDir 不得覆盖根目录或服务端数据目录', 400, 'INTERNAL_TARGET');
    }
  }
}
async function sha(abs) {
  const h = crypto.createHash('sha256');
  for await (const chunk of (await import('node:fs')).createReadStream(abs)) h.update(chunk);
  return h.digest('hex');
}
