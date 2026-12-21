import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { HttpError, json, readJson } from '../http.js';
import { issueLink, contentTypeOf, resolveReadable } from '../media-link.js';
import { settings } from '../db.js';
import {
  createZipBuffer,
  collectZipEntries,
  ZipLimitError,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_BYTES,
} from '../zip-export.js';
import { createNotificationStore, postWebhook, WEBHOOK_URL_KEY } from '../notifications.js';
import { buildDeviceDescription } from '../dlna.js';

/**
 * 补位功能路由：打包下载 / DLNA 只读浏览 / 通知中心。
 * 全部是新文件，由 lead 在 index.js 里 `extrasInfraRoutes.register(router)` 挂载。
 */

export const PACK_MAX_PATHS = 200;

const notifications = createNotificationStore(settings);

/* ------------------------------------------------------------------ */
/* 打包下载                                                             */
/* ------------------------------------------------------------------ */

/** `preferName` → 安全的 ZIP 下载文件名（保留 .zip 扩展名，防头注入） */
export function zipDownloadName(preferName) {
  let raw = typeof preferName === 'string' ? preferName.trim() : '';
  raw = raw.replace(/\\/g, '/').split('/').pop() || '';
  raw = raw.replace(/[\u0000-\u001f\u007f"<>:|?*]/g, '_').replace(/[. ]+$/g, '').trim();
  raw = raw.replace(/^\.+/, '');
  if (!raw) raw = 'files';
  if (!/\.zip$/i.test(raw)) raw += '.zip';
  if (raw.length > 120) raw = raw.slice(0, 116) + '.zip';
  return raw;
}

/** RFC 5987 的 Content-Disposition：filename* 带 UTF-8 原名，filename 是 ASCII 回退 */
export function contentDispositionHeader(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const starred = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${starred}`;
}

/** POST /api/v1/files/pack-download 的 body 校验 → 去重后的 paths */
export function validatePackPaths(input) {
  const raw = input && typeof input === 'object' ? input.paths : undefined;
  if (!Array.isArray(raw) || raw.length < 1) throw new HttpError(400, '缺少 paths', 'MISSING_PATHS');
  if (raw.length > PACK_MAX_PATHS) throw new HttpError(400, `一次最多打包 ${PACK_MAX_PATHS} 个路径`, 'TOO_MANY_PATHS');
  if (raw.some((x) => typeof x !== 'string' || !x.trim())) throw new HttpError(400, 'paths 中含无效路径', 'BAD_PATH');
  const seen = new Set();
  const out = [];
  for (const x of raw) {
    const v = x.trim();
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* DLNA                                                                 */
/* ------------------------------------------------------------------ */

const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv', '3gp', 'ts']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus', 'wma']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'avif', 'bmp']);

export function classifyMedia(name) {
  const ext = path.extname(String(name)).slice(1).toLowerCase();
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (IMAGE_EXT.has(ext)) return 'image';
  return null;
}

/** 读环境变量（每次现读，测试可以改 env 不必重载模块）。 */
export function dlnaConfigFromEnv(env = process.env) {
  const portOf = (v, fb) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : fb;
  };
  const flag = String(env.NAS_DLNA_ENABLED ?? '').trim().toLowerCase();
  const enabled =
    ['1', 'true', 'yes', 'on'].includes(flag) ||
    (flag === '' && env.NAS_DLNA_PORT != null && String(env.NAS_DLNA_PORT).trim() !== '');
  const deviceName = env.NAS_DLNA_NAME || env.NAS_DEVICE_NAME || 'NAS Media Server';
  const ssdpPort = portOf(env.NAS_DLNA_PORT, 1900);
  const httpPort = portOf(env.NAS_DLNA_HTTP_PORT, config.port);
  const hint = enabled
    ? `DLNA 已启用：在电视/手机上搜索「${deviceName}」（SSDP ${ssdpPort}，HTTP ${httpPort}）`
    : 'DLNA 未启用：设置环境变量 NAS_DLNA_ENABLED=1 后重启服务，即可在电视上发现';
  return { enabled, deviceName, ssdpPort, httpPort, hint };
}

/** 只认单段 Range；无效（超范围等）返回 {invalid:true}，没有 Range 返回 null */
function parseRangeHeader(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;
  let start;
  let end;
  if (rawStart === '') {
    const tail = Number(rawEnd);
    if (!Number.isFinite(tail) || tail <= 0) return { invalid: true };
    start = Math.max(0, size - tail);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { invalid: true };
  if (start > end || start >= size) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

async function sendDlnaFile(req, res, abs) {
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, '找不到这个文件', 'NOT_FOUND');
  const size = st.size;
  const base = { 'content-type': contentTypeOf(abs), 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=60' };
  const range = parseRangeHeader(req.headers?.range, size);
  if (range?.invalid) {
    res.writeHead(416, { 'content-range': `bytes */${size}` });
    return res.end();
  }
  if (range) {
    res.writeHead(206, {
      ...base,
      'content-range': `bytes ${range.start}-${range.end}/${size}`,
      'content-length': String(range.end - range.start + 1),
    });
  } else {
    res.writeHead(200, { ...base, 'content-length': String(size) });
  }
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(abs, range ? { start: range.start, end: range.end } : undefined);
  res.on('close', () => stream.destroy());
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  });
  stream.pipe(res);
}

/** 列出 resolved 路径下（文件或目录递归）的媒体条目（不含 url 签名）。 */
async function listMediaFiles(resolved, limit) {
  const items = [];
  let truncated = false;
  const st = await fsp.stat(resolved.abs).catch(() => null);
  if (!st) throw new HttpError(404, '找不到这个路径', 'NOT_FOUND');

  const push = (abs, virtual, s) => {
    const type = classifyMedia(abs);
    if (!type) return;
    items.push({
      name: path.posix.basename(virtual),
      path: virtual,
      type,
      mime: contentTypeOf(abs),
      size: s.size,
      mtime: s.mtimeMs ?? null,
    });
  };

  if (st.isFile()) {
    push(resolved.abs, resolved.virtual, st);
    return { items, truncated };
  }
  if (!st.isDirectory()) throw new HttpError(400, '路径不是文件或目录', 'NOT_FILE');

  const queue = [{ abs: resolved.abs, virtual: resolved.virtual }];
  while (queue.length && !truncated) {
    const dir = queue.shift();
    let ents;
    try {
      ents = await fsp.readdir(dir.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of ents) {
      if (items.length >= limit) {
        truncated = true;
        break;
      }
      if (d.isSymbolicLink()) continue;
      const abs = path.join(dir.abs, d.name);
      const v = path.posix.join(dir.virtual, d.name);
      if (d.isDirectory()) {
        queue.push({ abs, virtual: v });
        continue;
      }
      if (!d.isFile()) continue;
      const s = await fsp.stat(abs).catch(() => null);
      if (s) push(abs, v, s);
    }
  }
  return { items, truncated };
}

/* ------------------------------------------------------------------ */
/* register                                                             */
/* ------------------------------------------------------------------ */

export function register(router) {
  /* ---- 打包下载 ---------------------------------------------------- */

  router.add('GET', '/api/v1/files/pack-download/status', async (_req, res) => {
    json(res, 200, {
      ok: true,
      maxPaths: PACK_MAX_PATHS,
      maxEntries: ZIP_MAX_ENTRIES,
      maxBytes: ZIP_MAX_BYTES,
      contentType: 'application/zip',
    });
  });

  router.add('POST', '/api/v1/files/pack-download', async (req, res, _p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const paths = validatePackPaths(body);

    const inputs = [];
    for (const p of paths) {
      // 与「媒体播放直链」共用同一道读权限闸：成员目录白名单 + 根目录 + 符号链接防逃逸。
      const resolved = await resolveReadable(ctx.principal, p);
      const st = await fsp.stat(resolved.abs).catch(() => null);
      if (!st) throw new HttpError(404, `找不到这个路径：${resolved.virtual}`, 'NOT_FOUND');
      if (!st.isFile() && !st.isDirectory()) throw new HttpError(400, '只能打包普通文件或目录', 'NOT_FILE');
      inputs.push({ abs: resolved.abs, name: path.posix.basename(resolved.virtual) || 'files' });
    }

    let collected;
    try {
      collected = await collectZipEntries(inputs, { maxEntries: ZIP_MAX_ENTRIES, maxBytes: ZIP_MAX_BYTES });
    } catch (e) {
      if (e instanceof ZipLimitError) throw new HttpError(413, e.message, e.code);
      throw e;
    }
    const buf = createZipBuffer(collected.entries);
    const name = zipDownloadName(body.preferName);

    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': String(buf.length),
      'content-disposition': contentDispositionHeader(name),
      'cache-control': 'no-store',
    });
    res.end(buf);
  });

  /* ---- DLNA -------------------------------------------------------- */

  router.add('GET', '/api/v1/dlna/status', async (_req, res) => {
    const s = dlnaConfigFromEnv(process.env);
    json(res, 200, { ok: true, ...s, descriptionUrl: '/api/v1/dlna/description' });
  });

  router.add('GET', '/api/v1/dlna/description', async (req, res) => {
    const s = dlnaConfigFromEnv(process.env);
    const host = req?.headers?.host || `127.0.0.1:${config.port}`;
    const xml = buildDeviceDescription(`http://${host}`, { deviceName: s.deviceName });
    res.writeHead(200, {
      'content-type': 'text/xml; charset=utf-8',
      'content-length': String(Buffer.byteLength(xml)),
      'cache-control': 'no-store',
    });
    res.end(xml);
  });

  router.add('GET', '/api/v1/dlna/playlist', async (_req, res, _p, ctx) => {
    const virtual = ctx.query.get('path');
    if (virtual == null || !String(virtual).trim()) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    const resolved = await resolveReadable(ctx.principal, String(virtual));
    const lim = Number(ctx.query.get('limit') || 500);
    const limit = Number.isFinite(lim) && lim > 0 ? Math.min(Math.floor(lim), 2000) : 500;
    const { items, truncated } = await listMediaFiles(resolved, limit);
    const out = items.map((it) => {
      const link = issueLink(ctx.principal, it.path);
      return {
        ...it,
        url: `/api/v1/media/open?${link.query}`,
        streamUrl: `/api/v1/dlna/media?path=${encodeURIComponent(it.path)}`,
        expiresAt: link.expiresAt,
      };
    });
    json(res, 200, { ok: true, path: resolved.virtual, count: out.length, items: out, truncated });
  });

  const dlnaMediaHandler = async (_req, res, _p, ctx) => {
    const virtual = ctx.query.get('path');
    if (virtual == null || !String(virtual).trim()) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    const resolved = await resolveReadable(ctx.principal, String(virtual));
    await sendDlnaFile(_req, res, resolved.abs);
  };
  router.add('GET', '/api/v1/dlna/media', dlnaMediaHandler);
  router.add('HEAD', '/api/v1/dlna/media', dlnaMediaHandler);

  /* ---- 通知中心 ---------------------------------------------------- */

  router.add('GET', '/api/v1/notifications', async (_req, res, _p, ctx) => {
    const result = notifications.list({
      since: ctx.query.get('since'),
      limit: ctx.query.get('limit'),
    });
    json(res, 200, result);
  });

  router.add('POST', '/api/v1/notifications/read', async (req, res) => {
    const body = await readJson(req, config.maxBodyBytes);
    const result = notifications.markRead(body);
    json(res, 200, { ok: true, ...result });
  });

  router.add('POST', '/api/v1/notifications/subscribe', async (req, res) => {
    const body = await readJson(req, config.maxBodyBytes);
    const { subscription, created } = notifications.subscribe(body);
    json(res, 200, { ok: true, subscription, created });
  });

  router.add('GET', '/api/v1/notifications/subscriptions', async (_req, res) => {
    const subscriptions = notifications.listSubscriptions();
    json(res, 200, { ok: true, subscriptions, items: subscriptions, count: subscriptions.length });
  });

  router.add('POST', '/api/v1/notifications/send', async (req, res) => {
    const body = await readJson(req, config.maxBodyBytes);
    const item = notifications.add(body);
    const webhookUrl = settings.get(WEBHOOK_URL_KEY, '');
    let delivery = null;
    if (webhookUrl) {
      delivery = await postWebhook(webhookUrl, item);
      notifications.recordDelivery(item.id, delivery);
    }
    json(res, 200, { ok: true, item, ...(delivery ? { delivery } : {}) });
  });
}
