import fsp from 'node:fs/promises';
import { config } from '../config.js';
import { HttpError, json } from '../http.js';
import { files, uploads, targets, trash, audit } from '../db.js';
import { requireRoot, ownerOf } from '../auth.js';
import { TYPE_ORDER, classifyExtension } from '../filetype.js';
import { buildAccessInfo } from '../link-layer.js';
import { renderMetrics } from '../metrics.js';

export const VERSION = '0.2.0';

async function volumeSpace(abs) {
  try {
    const s = await fsp.statfs(abs);
    const total = s.bsize * s.blocks;
    const free = s.bsize * s.bavail;
    return { total, free, used: total - free };
  } catch {
    return { total: null, free: null, used: null };   // 某些文件系统不支持 statfs
  }
}

/**
 * 把「按扩展名聚合」的结果折叠成「按类型聚合」。行数从几十降到 6
 */
function foldByType(rows) {
  const acc = new Map(TYPE_ORDER.map((t) => [t, { type: t, count: 0, bytes: 0 }]));
  for (const r of rows) {
    const t = classifyExtension(r.ext);
    const slot = acc.get(t);
    slot.count += Number(r.count) || 0;
    slot.bytes += Number(r.bytes) || 0;
  }
  // 「其他」为空时也保留 —— 客户端画图时顺序稳定，不必为「这周没有视频」准备分支
  return TYPE_ORDER.map((t) => acc.get(t));
}

/** 保留最近 N 天，缺失的日期补 0：趋势图需要等距的点，不能把空白天跳过 */
function fillTrend(rows, days, nowMs) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(nowMs - i * 86400_000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const hit = byDay.get(key);
    out.push({ date: key, count: hit ? Number(hit.count) : 0, bytes: hit ? Number(hit.bytes) : 0 });
  }
  return out;
}

export function register(router) {
  /** 连通性与能力协商：App 启动时第一个调它，不鉴权、不泄露数据 */
  router.add('GET', '/api/v1/ping', async (req, res, p, ctx) => {
    json(res, 200, {
      ok: true,
      service: 'nas-sync',
      version: VERSION,
      serverTime: Date.now(),
      chunkSize: config.chunkSize,
      roots: config.roots.map((r) => r.virtual),
      defaultTarget: config.defaultTarget,
      features: {
        instantUpload: true,        // sha256 秒传
        resumableChunks: true,      // 服务端分片位图
        hardlinkDedup: true,        // 同卷硬链接去重
        /**
         * 内容级去重（dedupMode）：同内容不重复保存。
         * 旧版本服务端不回这个字段——客户端据此决定设置页要不要露出那个选项，
         * 而不是让用户点了一个对面根本不认的开关。
         */
        contentDedup: true,
        /** /duplicates 查重 + /duplicates/resolve 清理 */
        duplicateFinder: true,
        trash: true,                // 删除进回收站
        trashRestore: true,         // 回收站可恢复（客户端据此决定要不要露出「恢复」按钮）
        filePaging: true,           // /files 支持 offset/limit，返回 total 与 hasMore
        fsBrowser: true,
        fileMove: true,            // POST /fs/move，原名移动且绝不覆盖
        search: true,               // /files?q= 与 /search
        stats: true,                // /stats 含类型分布与设备排行
        trend: true,                // /stats/trend
        deviceTokens: true,         // 可签发 / 吊销设备令牌
        quota: config.quotaBytes > 0,
        /** 服务端自身是否在跑 TLS。false 时客户端可能连的是反代，不能据此判断安全性 */
        tls: Boolean(config.tls),
      },
      /**
       * 接入方式协商：本次请求从哪来（scheme/host/地址族）、本机是否在听 IPv6、
       * 是否信任反代头，以及运维配置的接入端点数会目录（`NAS_ACCESS_ROUTES`）。
       * 全部是公开的「怎么找到我」信息，不含用户文件数据 —— 与 ping 其余字段同级。
       */
      access: buildAccessInfo(req, config, ctx?.ip ?? null),
    });
  });

  /**
   * 运维探活专用。比 ping 更轻：只看进程还活着，不读配置根目录、不查库、
   * 不返回任何可能随部署变化的字段，负载均衡/uptime 监控可直接打。
   */
  router.add('GET', '/api/v1/health', async (req, res) => {
    json(res, 200, {
      ok: true,
      service: 'nas-sync',
      version: VERSION,
      serverTime: Date.now(),
      uptimeSec: Math.floor(process.uptime()),
    });
  });

  /** 存储统计：概览页的硬数字 + 统计页的类型分布与设备排行 */
  router.add('GET', '/api/v1/stats', async (req, res, p, ctx) => {
    const owner = ownerOf(ctx);
    const f = files.stats(owner);
    const u = uploads.stats(owner);
    const space = await volumeSpace(config.roots[0].disk);

    const nowMs = Date.now();
    const byType = foldByType(files.byExtension(owner));
    const topDevices = files.byDevice(10, owner).map((d) => ({
      deviceId: d.device_id ?? null,
      name: d.name || '未知设备',
      platform: d.platform ?? null,
      count: Number(d.count),
      bytes: Number(d.bytes),
    }));
    const trendRows = files.trend(nowMs - 30 * 86400_000, owner);

    json(res, 200, {
      files: f.count,
      bytes: f.bytes,
      openUploads: u.count,
      space,
      roots: config.roots.map((r) => ({ virtual: r.virtual, label: r.label })),
      byType,
      topDevices,
      quota: config.quotaBytes > 0
        ? {
            unlimited: false,
            limitBytes: config.quotaBytes,
            // 与配额闸门同一口径：归档 + 分片暂存 + 回收站，否则概览显示的「已用」会虚低
            usedBytes: f.bytes + uploads.tmpBytes() + trash.totalBytes(),
            freeBytes: Math.max(0, config.quotaBytes - (f.bytes + uploads.tmpBytes() + trash.totalBytes())),
            usedPercent: Math.min(100, Math.round(((f.bytes + uploads.tmpBytes() + trash.totalBytes()) / config.quotaBytes) * 1000) / 10),
          }
        : { unlimited: true, limitBytes: 0, usedBytes: f.bytes, freeBytes: null, usedPercent: null },
      /** 概览页要显示「最后同步于」，比让客户端自己算省一次请求 */
      trend: fillTrend(trendRows, 7, nowMs),
    });
  });

  /** 近 N 天上传趋势。默认 30 天，上限 365 */
  router.add('GET', '/api/v1/stats/trend', async (req, res, p, ctx) => {
    const days = Math.min(Math.max(Number(ctx.query.get('days')) || 30, 1), 365);
    const nowMs = Date.now();
    const points = fillTrend(files.trend(nowMs - days * 86400_000, ownerOf(ctx)), days, nowMs);
    json(res, 200, {
      days,
      points,
      totalCount: points.reduce((a, x) => a + x.count, 0),
      totalBytes: points.reduce((a, x) => a + x.bytes, 0),
    });
  });

  /** 最近使用的落点，供目录选择器的「常用位置」 */
  router.add('GET', '/api/v1/fs/recent', async (req, res) => {
    if (!config.roots.length) throw new HttpError(500, '未配置任何根目录', 'NO_ROOTS');
    const entries = await fsp.readdir(config.roots[0].disk, { withFileTypes: true }).catch(() => []);
    json(res, 200, {
      recent: targets.recent(6),
      rootDirs: entries
        .filter((e) => e.isDirectory())
        .slice(0, 20)
        .map((e) => config.roots[0].virtual + '/' + e.name),
    });
  });

  /**
   * 审计日志（最近 N 条）。root-only —— 它是「谁在何时做了什么」的底牌，
   * 不该让任何一把设备令牌翻到。
   */
  router.add('GET', '/api/v1/audit', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const limit = Math.min(Math.max(Number(ctx.query.get('limit')) || 100, 1), 500);
    const offset = Math.max(0, Math.floor(Number(ctx.query.get('offset')) || 0));
    const parseTime = (name) => {
      const raw = ctx.query.get(name);
      if (raw === null || raw === '') return null;
      const ms = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new HttpError(400, `${name} 必须是毫秒时间戳或 ISO 时间`, 'BAD_TIME');
      }
      return ms;
    };
    const found = audit.query({
      action: ctx.query.get('action') || null,
      actor: ctx.query.get('actor') || null,
      since: parseTime('from'),
      until: parseTime('to'),
      limit,
      offset,
    });
    const rows = found.rows.map((a) => ({
      at: a.at,
      actor: a.actor,
      action: a.action,
      target: a.target,
      ip: a.ip,
      detail: a.detail,
    }));
    json(res, 200, { count: rows.length, total: found.total, items: rows });
  });

  /**
   * Prometheus 抓取端点（同时在根路径 /metrics，方便默认 scrape_config）。
   * 仅 root 可读：指标里有文件数量、磁盘余量和请求量，不该让任意设备令牌看到。
   * 输出是 Prometheus 文本 exposition v0.0.4，不是 JSON。
   */
  async function handleMetrics(req, res, p, ctx) {
    requireRoot(ctx);
    const f = files.stats(null);
    const up = uploads.stats(null);
    const space = config.roots.length ? await volumeSpace(config.roots[0].disk) : { total: null, free: null, used: null };
    const sizes = await Promise.all(
      ['', '-wal', '-shm'].map((sfx) => fsp.stat(config.dbFile + sfx).then((s) => s.size).catch(() => 0)),
    );
    const body = renderMetrics({
      version: VERSION,
      filesTotal: f.count,
      filesBytes: f.bytes,
      uploadsOpen: up.count,
      uploadTmpBytes: uploads.tmpBytes(),
      trashEntries: trash.count(),
      trashBytes: trash.totalBytes(),
      auditEntries: audit.count(),
      dbSizeBytes: sizes.reduce((a, b) => a + b, 0),
      diskUsedBytes: space.used,
      diskFreeBytes: space.free,
      diskTotalBytes: space.total,
    });
    const buf = Buffer.from(body);
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'content-length': buf.length,
      'cache-control': 'no-store',
    });
    res.end(buf);
  }
  router.add('GET', '/metrics', handleMetrics);
  router.add('GET', '/api/v1/metrics', handleMetrics);
}
