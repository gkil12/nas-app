import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, bad, tooLarge } from './errors.mjs';

const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self' data:",
].join('; ');

/** 所有响应统一安全头；不设置任何 Access-Control-Allow-Origin。 */
export function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP);
}

export function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

export function sendError(res, err) {
  if (!(err instanceof HttpError)) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({ error: '服务器内部错误', code: 'INTERNAL_ERROR' }));
    return;
  }
  const payload = { error: err.message, code: err.code };
  if (err.extra && typeof err.extra === 'object') Object.assign(payload, err.extra);
  const headers = {};
  if (err.code === 'RATE_LIMITED' && err.extra?.retryAfter) {
    headers['Retry-After'] = String(err.extra.retryAfter);
  }
  sendJson(res, err.status, payload, headers);
}

export async function readJson(req, limit = 256 * 1024) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    throw tooLarge('BODY_TOO_LARGE', '请求体过大');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw tooLarge('BODY_TOO_LARGE', '请求体过大');
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw bad('INCOMPLETE_BODY', '请求体读取中断');
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw bad('INVALID_JSON', '请求体必须是 JSON 对象');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw bad('INVALID_JSON', '请求体不是合法的 JSON');
  }
}

export function getBearerToken(req) {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+([A-Za-z0-9_\-.~+/=]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

export function clientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * 同源校验：浏览器发起的写操作必须带 Origin，且与 Host 完全一致。
 * 无 Origin 的请求（curl、服务端调用）允许，便于测试与运维。
 */
export function assertSameOrigin(req, allowedOrigins = []) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (origin === 'null') throw new HttpError(403, 'ORIGIN_FORBIDDEN', '不允许跨站请求');
  if (allowedOrigins.includes(origin)) return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new HttpError(403, 'ORIGIN_FORBIDDEN', '非法的 Origin');
  }
  const host = req.headers.host;
  if (!host || parsed.host.toLowerCase() !== host.toLowerCase()) {
    throw new HttpError(403, 'ORIGIN_FORBIDDEN', '不允许跨站请求');
  }
}

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json'],
]);

const SPA_PATTERN = /^\/r\/[^/]+(?:\/[^/]+)*\/?$/;

function sendPlain(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

/**
 * 静态前端：/、/admin、/r/<slug> 都返回 public/index.html（SPA 路由），
 * 其余请求按 public 下的真实文件返回。public 由前端负责人构建。
 */
export async function serveStatic(req, res, urlPath, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendPlain(res, 405, 'Method Not Allowed');
    return;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    sendPlain(res, 400, 'Bad Request');
    return;
  }
  if (decoded.includes('\u0000') || decoded.includes('\\')) {
    sendPlain(res, 400, 'Bad Request');
    return;
  }

  const isSpa = decoded === '/' || decoded === '/admin' || decoded === '/admin/' || SPA_PATTERN.test(decoded);
  let relativeSegments = null;
  if (!isSpa) {
    const segments = decoded.split('/').filter(Boolean);
    if (segments.some((s) => s === '..' || s === '.')) {
      sendPlain(res, 404, 'Not Found');
      return;
    }
    relativeSegments = segments;
  }

  const rootReal = await fsp.realpath(publicDir).catch(() => null);
  if (!rootReal) {
    sendPlain(res, 404, '前端页面未构建', 'text/html; charset=utf-8');
    return;
  }

  let filePath;
  if (isSpa) {
    filePath = path.join(rootReal, 'index.html');
  } else {
    filePath = path.resolve(rootReal, ...relativeSegments);
    const rel = path.relative(rootReal, filePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      sendPlain(res, 404, 'Not Found');
      return;
    }
  }

  let st;
  try {
    st = await fsp.lstat(filePath);
  } catch {
    sendPlain(res, 404, 'Not Found');
    return;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    sendPlain(res, 404, 'Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME_TYPES.get(ext) || 'application/octet-stream';
  res.statusCode = 200;
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', st.size);
  res.setHeader(
    'Cache-Control',
    ext === '.html' ? 'no-store' : ['.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=3600',
  );
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await new Promise((resolve) => {
    const stream = createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendPlain(res, 500, 'Internal Server Error');
      } else {
        res.destroy();
      }
      resolve();
    });
    res.on('close', resolve);
    res.on('finish', resolve);
    stream.pipe(res);
  });
}
