import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createNasServer } from '../server.mjs';

const TEST_ROOT = path.join(import.meta.dirname, '.tmp');
// 前端测试会在同一进程替换 globalThis.fetch；测试辅助固定使用启动时的原生实现。
const nativeFetch = globalThis.fetch.bind(globalThis);
export const ADMIN_PASSWORD = 'test-admin-pass-123';

/** 在 test/.tmp 下创建一次性运行目录，避免污染项目数据。 */
export async function makeRoot() {
  await fsp.mkdir(TEST_ROOT, { recursive: true });
  return fsp.mkdtemp(path.join(TEST_ROOT, 'run-'));
}

/**
 * 启动一个监听随机端口的服务；ctx.restart() 会用同一数据目录重启，
 * 用于验证服务重启后会话与上传偏移可恢复。
 */
export async function startApp(overrides = {}) {
  const root = await makeRoot();
  // archiveDir:true 表示启用“独立归档区”模式，目录放在本次运行目录下。
  if (overrides.archiveDir === true) {
    overrides = { ...overrides, archiveDir: path.join(root, 'archive') };
  }
  const ctx = { root, overrides, archiveDir: overrides.archiveDir || null };

  async function boot() {
    const app = await createNasServer({
      dataDir: path.join(root, 'data'),
      uploadDir: path.join(root, 'files'),
      publicDir: path.join(import.meta.dirname, '..', 'public'),
      adminPassword: ADMIN_PASSWORD,
      demo: false,
      logger: () => {},
      ...overrides,
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = app.server.address();
    ctx.app = app;
    ctx.port = port;
    ctx.base = `http://127.0.0.1:${port}`;
  }

  await boot();
  ctx.restart = async () => {
    await ctx.app.close();
    await boot();
  };
  ctx.stop = async () => {
    await ctx.app.close().catch(() => {});
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  };
  return ctx;
}

/** 发起 API 请求；raw 用于原样发送分片字节。 */
export async function api(base, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body;
  if (options.raw !== undefined) {
    body = options.raw;
    if (!headers['content-type']) headers['content-type'] = 'application/octet-stream';
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await nativeFetch(base + pathname, {
    method: options.method || 'GET',
    headers,
    body,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 响应（静态文件/错误页）保留 text 供断言。
  }
  return { status: response.status, headers: response.headers, text, json };
}

export async function adminLogin(ctx, password = ADMIN_PASSWORD) {
  const res = await api(ctx.base, '/api/admin/login', {
    method: 'POST',
    body: { password },
  });
  return res;
}

export async function adminToken(ctx) {
  const res = await adminLogin(ctx);
  if (res.status !== 200) throw new Error(`管理员登录失败：${res.status} ${res.text}`);
  return res.json.token;
}

export async function createCollection(ctx, fields = {}, token) {
  const auth = token || (await adminToken(ctx));
  const res = await api(ctx.base, '/api/admin/collections', {
    method: 'POST',
    token: auth,
    body: { title: '测试合集', ...fields },
  });
  if (res.status !== 201) throw new Error(`创建合集失败：${res.status} ${res.text}`);
  return res.json.collection;
}

export async function guestToken(ctx, slug, body = {}) {
  const res = await api(ctx.base, `/api/public/collections/${encodeURIComponent(slug)}/session`, {
    method: 'POST',
    body,
  });
  if (res.status !== 200) throw new Error(`访客会话失败：${res.status} ${res.text}`);
  return res.json.token;
}

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function patchChunk(ctx, token, uploadId, offset, buffer, sha = sha256(buffer)) {
  return api(ctx.base, `/api/uploads/${uploadId}`, {
    method: 'PATCH',
    token,
    raw: buffer,
    headers: {
      'upload-offset': String(offset),
      'x-chunk-sha256': sha,
    },
  });
}

export async function createUpload(ctx, token, fields) {
  const res = await api(ctx.base, '/api/uploads', {
    method: 'POST',
    token,
    body: fields,
  });
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`创建上传失败：${res.status} ${res.text}`);
  }
  return res.json.upload;
}

export async function completeUpload(ctx, token, uploadId) {
  return api(ctx.base, `/api/uploads/${uploadId}/complete`, {
    method: 'POST',
    token,
  });
}

/**
 * 发送一个声明长度大于实际字节数的 PATCH 后暴力断开，用于模拟网络中断。
 * 返回时服务端通常已观察到 aborted。
 */
export function abortChunk(ctx, token, uploadId, offset, declaredLength, partial, sha) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: ctx.port,
      method: 'PATCH',
      path: `/api/uploads/${uploadId}`,
      headers: {
        authorization: `Bearer ${token}`,
        'upload-offset': String(offset),
        'x-chunk-sha256': sha,
        'content-type': 'application/octet-stream',
        'content-length': String(declaredLength),
      },
    });
    req.on('error', () => resolve());
    req.write(partial);
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 40);
  });
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function exists(filePath) {
  return fsp.access(filePath).then(() => true).catch(() => false);
}
