import fsp from 'node:fs/promises';
import { config } from '../config.js';
import { json } from '../http.js';
import { files, uploads, trash, tokens, audit, users, devices } from '../db.js';
import { requireRoot } from '../auth.js';
import { VERSION } from './system.js';

const DAY = 86400_000;
const MB = 1024 * 1024;

export async function disk() {
  try {
    const s = await fsp.statfs(config.dataDir);
    const total = Number(s.bsize) * Number(s.blocks), free = Number(s.bsize) * Number(s.bavail);
    return { total, free, used: total - free, usedPercent: total ? Math.round((total - free) / total * 1000) / 10 : null };
  } catch { return { total: null, free: null, used: null, usedPercent: null }; }
}

/** 每个成员的「已用」= 已归档 + 正在上传的分片 + 回收站，与配额闸门的算法完全一致。 */
export function memberRows() {
  return users.list().map((u) => {
    const f = files.stats(u.id);
    const tr = trash.list(u.id);
    const fileBytes = Number(f.bytes) || 0;
    const tempBytes = Number(uploads.tmpBytesByOwner(u.id)) || 0;
    const trashBytes = tr.reduce((n, x) => n + Number(x.size || 0), 0);
    const usedBytes = fileBytes + tempBytes + trashBytes;
    const quotaBytes = u.quota_bytes ?? null;
    const limited = quotaBytes != null && quotaBytes > 0;
    return {
      id: u.id, name: u.name, builtin: u.id === 'family', createdAt: u.created_at,
      quotaBytes: quotaBytes, quotaConfigured: limited,
      files: Number(f.count) || 0, fileBytes, tempBytes, trashCount: tr.length, trashBytes,
      usedBytes, freeBytes: limited ? Math.max(0, quotaBytes - usedBytes) : null,
      usedPercent: limited ? Math.round(usedBytes / quotaBytes * 1000) / 10 : null,
      overQuota: limited ? usedBytes > quotaBytes : false,
    };
  });
}

function report() {
  const f = files.stats();
  const u = uploads.stats();
  const tr = trash.list();
  const allTokens = tokens.list();
  const expired = allTokens.filter((t) => t.expires_at && t.expires_at <= Date.now());
  const active = allTokens.filter((t) => !t.revoked_at && !(t.expires_at && t.expires_at <= Date.now()));
  const stale = active.filter((t) => t.last_seen_at && Number(t.last_seen_at) < Date.now() - 90 * DAY);
  const neverUsed = active.filter((t) => !t.last_seen_at && Number(t.created_at) < Date.now() - 7 * DAY);
  return {
    // 客户端老字段：files/bytes 是数字（总数/总字节）
    files: Number(f.count), bytes: Number(f.bytes),
    fileCount: Number(f.count), fileBytes: Number(f.bytes),
    uploads: { open: Number(u.count), tempBytes: Number(uploads.tmpBytes()), },
    trash: { count: tr.length, bytes: tr.reduce((n, x) => n + Number(x.size || 0), 0) },
    tokens: {
      total: allTokens.length, active: Number(tokens.activeCount()),
      revoked: allTokens.filter((t) => t.revoked_at).length, expired: expired.length,
      stale: stale.length, neverUsed: neverUsed.length,
      lastUsedAt: active.reduce((max, t) => Math.max(max, Number(t.last_seen_at || 0)), 0) || null,
    },
    audit: { recent: audit.recent(20).map((a) => ({ at: a.at, actor: a.actor, action: a.action, target: a.target })) },
    members: memberRows(),
    byDevice: files.byDevice(10).map((d) => ({ deviceId: d.device_id, name: d.name, platform: d.platform, count: Number(d.count), bytes: Number(d.bytes) })),
    topExtensions: files.byExtension().slice(0, 10).map((e) => ({ ext: e.ext || '(无扩展名)', count: Number(e.count), bytes: Number(e.bytes) })),
    devices: devices.list().slice(0, 20).map((d) => ({ id: d.id, name: d.name, platform: d.platform, lastSeenAt: d.last_seen_at })),
  };
}

/** 统一告警。全部来自真实状态，不用随机/假数据；message 可直接给运营看。 */
export function alertsFor(d, usage, at = Date.now()) {
  const out = [];
  if (d.usedPercent !== null && d.usedPercent >= 90) out.push({ code: 'DISK_NEAR_FULL', severity: 'critical', message: `存储盘已用 ${d.usedPercent}%（剩余 ${Math.round((d.free || 0) / MB)} MB）`, usedPercent: d.usedPercent });
  else if (d.usedPercent !== null && d.usedPercent >= 80) out.push({ code: 'DISK_USAGE_HIGH', severity: 'warn', message: `存储盘已用 ${d.usedPercent}%，建议提前清理`, usedPercent: d.usedPercent });
  if (usage.tokens.expired) out.push({ code: 'EXPIRED_TOKENS', severity: 'warn', message: `${usage.tokens.expired} 个令牌已过期但还没清理`, count: usage.tokens.expired });
  if (usage.tokens.stale) out.push({ code: 'TOKEN_STALE', severity: 'warn', message: `${usage.tokens.stale} 个令牌超过 90 天未使用`, count: usage.tokens.stale });
  if (usage.tokens.neverUsed) out.push({ code: 'TOKEN_NEVER_USED', severity: 'info', message: `${usage.tokens.neverUsed} 个令牌签发 7 天后从未使用`, count: usage.tokens.neverUsed });
  if (usage.uploads.open) out.push({ code: 'OPEN_UPLOADS', severity: 'info', message: `${usage.uploads.open} 个上传任务未完成（临时占用 ${Math.round(usage.uploads.tempBytes / MB)} MB）`, count: usage.uploads.open });
  const soon = trash.list().filter((x) => Number(x.purge_at) <= at + 3 * DAY);
  if (soon.length) out.push({ code: 'TRASH_EXPIRING', severity: 'warn', message: `${soon.length} 个回收站条目将在 3 天内永久删除`, count: soon.length, soonestAt: Math.min(...soon.map((x) => Number(x.purge_at))) });
  const near = (usage.members || []).filter((m) => m.quotaConfigured && (m.overQuota || m.usedPercent >= 90));
  if (near.length) out.push({ code: 'MEMBER_QUOTA_NEAR_FULL', severity: near.some((m) => m.overQuota) ? 'critical' : 'warn', message: `${near.length} 位成员的存储配额已用超过 90%`, members: near.map((m) => ({ id: m.id, name: m.name, usedPercent: m.usedPercent, overQuota: m.overQuota })) });
  return out;
}

function sinceStats(from, to) {
  const rows = files.listAll().filter((r) => Number(r.uploaded_at) >= from && Number(r.uploaded_at) < to);
  const bytes = rows.reduce((n, r) => n + Number(r.size || 0), 0);
  const owners = new Map();
  const devs = new Map();
  for (const r of rows) {
    const o = r.owner_id || 'family'; const a = owners.get(o) || { ownerId: o, count: 0, bytes: 0 }; a.count++; a.bytes += Number(r.size || 0); owners.set(o, a);
    const d = r.device_id || ''; const b = devs.get(d) || { deviceId: d || null, count: 0, bytes: 0 }; b.count++; b.bytes += Number(r.size || 0); devs.set(d, b);
  }
  return { count: rows.length, bytes, byOwner: [...owners.values()].sort((a, b) => b.bytes - a.bytes), byDevice: [...devs.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 10) };
}

function weekly(now = Date.now()) {
  const from = now - 7 * DAY, prevFrom = from - 7 * DAY;
  const cur = sinceStats(from, now), prev = sinceStats(prevFrom, from);
  const growthPct = prev.count ? Math.round((cur.count - prev.count) / prev.count * 1000) / 10 : null;
  const rows = audit.recent(1000).filter((a) => Number(a.at) >= from);
  const byAction = {};
  for (const a of rows) byAction[a.action] = (byAction[a.action] || 0) + 1;
  return {
    period: { from, to: now },
    stats: { ...cur, prevCount: prev.count, prevBytes: prev.bytes, countGrowthPct: growthPct, byOwner: cur.byOwner, byDevice: cur.byDevice },
    daily: files.trend(from).map((x) => ({ date: x.day, count: Number(x.count), bytes: Number(x.bytes) })),
    audit: { count: rows.length, byAction, items: rows.slice(0, 200) },
  };
}

export function register(router) {
  router.add('GET', '/api/v1/admin/usage', async (req, res, p, ctx) => {
    requireRoot({ principal: ctx?.principal });
    const usage = report();
    json(res, 200, { usage, members: usage.members, disk: await disk(), at: Date.now() });
  });
  router.add('GET', '/api/v1/ops/health', async (req, res, p, ctx) => {
    requireRoot({ principal: ctx?.principal });
    const d = await disk();
    const usage = report();
    const alerts = alertsFor(d, usage);
    json(res, 200, {
      ok: alerts.filter((a) => a.severity === 'critical').length === 0,
      status: alerts.some((a) => a.severity === 'critical') ? 'degraded' : alerts.length ? 'warning' : 'ok',
      service: 'nas-sync', version: VERSION, serverTime: Date.now(),
      at: Date.now(), uptimeSec: Math.floor(process.uptime()), disk: d, usage, alerts,
    });
  });
  router.add('GET', '/api/v1/ops/weekly-report', async (req, res, p, ctx) => {
    requireRoot({ principal: ctx?.principal });
    const now = Date.now();
    const w = weekly(now);
    const usage = report(), d = await disk();
    json(res, 200, { ...w, usage, disk: d, alerts: alertsFor(d, usage, now), generatedAt: now });
  });
}
