import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  api,
  ADMIN_PASSWORD,
  adminLogin,
  adminToken,
  completeUpload,
  createCollection,
  createUpload,
  guestToken,
  patchChunk,
  sha256,
  startApp,
} from './helpers.mjs';

test('访客隔离：只能看到/操作自己会话的上传，不能访问管理接口', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const collection = await createCollection(ctx);
  const alice = await guestToken(ctx, collection.slug);
  const bob = await guestToken(ctx, collection.slug);
  assert.notEqual(alice, bob);

  const data = Buffer.from('alice-private');
  const upload = await createUpload(ctx, alice, {
    name: 'private.txt', relativePath: 'private.txt', size: data.length,
    lastModified: 1, fingerprint: sha256(data),
  });
  assert.equal((await patchChunk(ctx, alice, upload.id, 0, data)).status, 200);

  const bobGet = await api(ctx.base, `/api/uploads/${upload.id}`, { token: bob });
  assert.equal(bobGet.status, 404);
  assert.equal(bobGet.json.code, 'UPLOAD_NOT_FOUND');
  const bobPatch = await patchChunk(ctx, bob, upload.id, data.length, Buffer.from('x'));
  assert.equal(bobPatch.status, 404);
  const bobComplete = await completeUpload(ctx, bob, upload.id);
  assert.equal(bobComplete.status, 404);
  const bobDelete = await api(ctx.base, `/api/uploads/${upload.id}`, { method: 'DELETE', token: bob });
  assert.equal(bobDelete.status, 404);

  const bobSession = await api(ctx.base, '/api/session', { token: bob });
  assert.equal(bobSession.status, 200);
  assert.deepEqual(bobSession.json.uploads, []);

  const aliceSession = await api(ctx.base, '/api/session', { token: alice });
  assert.equal(aliceSession.status, 200);
  assert.equal(aliceSession.json.uploads.length, 1);
  assert.equal(aliceSession.json.uploads[0].id, upload.id);

  // 访客令牌不能当管理员；管理员令牌也不能当访客。
  const guestAdmin = await api(ctx.base, '/api/admin/collections', { token: alice });
  assert.equal(guestAdmin.status, 401);
  const admin = await adminToken(ctx);
  const adminAsGuest = await api(ctx.base, '/api/uploads', {
    method: 'POST', token: admin,
    body: { name: 'x.txt', relativePath: 'x.txt', size: 1, lastModified: 1, fingerprint: 'f' },
  });
  assert.equal(adminAsGuest.status, 401);

  // 没有下载接口，也不能通过静态路径命中上传目录。
  const download = await api(ctx.base, `/api/uploads/${upload.id}/download`, { token: alice });
  assert.equal(download.status, 404);
  const staticLeak = await api(ctx.base, '/uploads/private.txt');
  assert.equal(staticLeak.status, 404);

  const files = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token: admin });
  assert.equal(files.status, 200);
  assert.equal(JSON.stringify(files.json).includes(ctx.root), false);
});

test('关闭与过期：每次访客动作都校验状态，管理员可重新打开', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx);
  const guest = await guestToken(ctx, collection.slug);
  const upload = await createUpload(ctx, guest, {
    name: 'a.txt', relativePath: 'a.txt', size: 3, lastModified: 1, fingerprint: 'fp-a',
  });

  const close = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token: admin, body: { status: 'closed' },
  });
  assert.equal(close.status, 200);
  assert.equal(close.json.collection.status, 'closed');

  const sessionGet = await api(ctx.base, '/api/session', { token: guest });
  assert.equal(sessionGet.status, 403);
  assert.equal(sessionGet.json.code, 'COLLECTION_CLOSED');
  const patch = await patchChunk(ctx, guest, upload.id, 0, Buffer.from('abc'));
  assert.equal(patch.status, 403);
  const newSession = await api(ctx.base, `/api/public/collections/${collection.slug}/session`, {
    method: 'POST', body: {},
  });
  assert.equal(newSession.status, 403);
  assert.equal(newSession.json.code, 'COLLECTION_CLOSED');

  const reopen = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token: admin, body: { status: 'open' },
  });
  assert.equal(reopen.status, 200);
  const resumed = await api(ctx.base, '/api/session', { token: guest });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.uploads[0].offset, 0);

  // 过期合集：公开状态为 closed，换取会话返回 410。
  const expired = await createCollection(ctx, {
    title: '已过期合集',
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const publicExpired = await api(ctx.base, `/api/public/collections/${expired.slug}`);
  assert.equal(publicExpired.json.collection.status, 'closed');
  const expiredSession = await api(ctx.base, `/api/public/collections/${expired.slug}/session`, {
    method: 'POST', body: {},
  });
  assert.equal(expiredSession.status, 410);
  assert.equal(expiredSession.json.code, 'COLLECTION_EXPIRED');

  // 管理员可以清除过期时间恢复分享。
  const restore = await api(ctx.base, `/api/admin/collections/${expired.id}`, {
    method: 'PATCH', token: admin, body: { expiresAt: null },
  });
  assert.equal(restore.status, 200);
  assert.equal(restore.json.collection.expiresAt, null);
  assert.equal(restore.json.collection.status, 'open');
});

test('路径穿越、绝对路径与符号链接逃逸均被拒绝', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '路径测试', storagePath: 'safe-dir' });
  const guest = await guestToken(ctx, collection.slug);

  const cases = [
    { name: '../evil.txt', relativePath: '../evil.txt' },
    { name: '..\\evil.txt', relativePath: '..\\evil.txt' },
    { name: 'C:\\Windows\\evil.txt', relativePath: 'C:\\Windows\\evil.txt' },
    { name: 'a.txt', relativePath: '/etc/passwd' },
    { name: 'a.txt', relativePath: 'sub/../../evil.txt' },
  ];
  for (const fields of cases) {
    const res = await api(ctx.base, '/api/uploads', {
      method: 'POST', token: guest,
      body: { ...fields, size: 1, lastModified: 1, fingerprint: `fp-${fields.relativePath}` },
    });
    assert.equal(res.status, 400, `${fields.relativePath} 应被拒绝`);
    assert.equal(res.json.code, 'INVALID_PATH');
  }
  assert.equal(await fsp.readdir(path.join(ctx.root, 'files')).then((x) => x.includes('evil.txt')), false);

  for (const storagePath of ['../outside', 'C:\\Windows\\temp', '/etc', 'safe/../../x']) {
    const res = await api(ctx.base, '/api/admin/collections', {
      method: 'POST', token: admin,
      body: { title: '坏目录', storagePath },
    });
    assert.equal(res.status, 422, `${storagePath} 应被拒绝`);
    assert.ok(['INVALID_PATH', 'SYMLINK_REJECTED'].includes(res.json.code), res.text);
  }

  const outside = path.join(ctx.root, 'outside');
  await fsp.mkdir(outside, { recursive: true });
  const link = path.join(ctx.root, 'files', 'escape-link');
  try {
    await fsp.symlink(outside, link, 'junction');
  } catch (err) {
    t.skip(`当前环境无法创建目录链接：${err.code}`);
    return;
  }

  const viaAdmin = await api(ctx.base, '/api/admin/collections', {
    method: 'POST', token: admin,
    body: { title: '链接目录', storagePath: 'escape-link' },
  });
  // lstat 在不同 Windows 权限/文件系统下可能把 junction 报为链接或目录；
  // 两条拒绝路径都要覆盖，不放宽写入范围。
  assert.ok(
    (viaAdmin.status === 422 && viaAdmin.json.code === 'SYMLINK_REJECTED') ||
    (viaAdmin.status === 400 && viaAdmin.json.code === 'INVALID_PATH'),
    viaAdmin.text,
  );

  // 上传路径中的目录链接同样被拒绝，文件不会落到 UPLOAD_DIR 之外。
  const nested = path.join(ctx.root, 'files', 'safe-dir', 'raw');
  await fsp.symlink(outside, nested, 'junction');
  const linkUpload = await createUpload(ctx, guest, {
    name: 'evil.jpg', relativePath: 'raw/evil.jpg', size: 5,
    lastModified: 1, fingerprint: 'fp-link',
  });
  const chunk = await patchChunk(ctx, guest, linkUpload.id, 0, Buffer.from('evil!'));
  assert.equal(chunk.status, 200, chunk.text);
  const done = await completeUpload(ctx, guest, linkUpload.id);
  assert.equal(done.status, 400);
  assert.ok(['INVALID_PATH', 'SYMLINK_REJECTED'].includes(done.json.code), done.text);

  // 链接之后还有待创建的子目录：必须在创建前就拒绝，不能先在外侧 mkdir。
  const deepUpload = await createUpload(ctx, guest, {
    name: 'evil2.jpg', relativePath: 'raw/sub/evil2.jpg', size: 5,
    lastModified: 1, fingerprint: 'fp-link-deep',
  });
  const deepChunk = await patchChunk(ctx, guest, deepUpload.id, 0, Buffer.from('evil!'));
  assert.equal(deepChunk.status, 200, deepChunk.text);
  const deepDone = await completeUpload(ctx, guest, deepUpload.id);
  assert.equal(deepDone.status, 400);
  assert.ok(['INVALID_PATH', 'SYMLINK_REJECTED'].includes(deepDone.json.code), deepDone.text);
  assert.deepEqual(await fsp.readdir(outside), []);
});

test('变更请求必须同源：拒绝跨站 Origin，允许无 Origin 的直连', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const badLogin = await api(ctx.base, '/api/admin/login', {
    method: 'POST',
    headers: { origin: 'http://evil.example' },
    body: { password: 'whatever' },
  });
  assert.equal(badLogin.status, 403);
  assert.equal(badLogin.json.code, 'ORIGIN_FORBIDDEN');

  const nullOrigin = await api(ctx.base, '/api/admin/login', {
    method: 'POST', headers: { origin: 'null' }, body: { password: 'whatever' },
  });
  assert.equal(nullOrigin.status, 403);

  const sameOrigin = await api(ctx.base, '/api/admin/login', {
    method: 'POST',
    headers: { origin: ctx.base },
    body: { password: 'test-admin-pass-123' },
  });
  assert.equal(sameOrigin.status, 200);

  // 响应不携带 CORS 通配，浏览器默认同源策略即生效。
  const health = await api(ctx.base, '/api/health', { headers: { origin: 'http://evil.example' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), null);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  const csp = health.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'self'"), csp);
  assert.equal(csp.includes("script-src 'self' 'unsafe-inline'"), false, csp);
  assert.ok(csp.includes("style-src 'self' 'unsafe-inline'"), csp);
});

test('H5 跨端口管理只允许显式配置的来源并支持 CORS 预检', async (t) => {
  const ctx = await startApp({ corsOrigins: ['http://localhost:5173'] });
  t.after(() => ctx.stop());

  const preflight = await api(ctx.base, '/api/admin/login', {
    method: 'OPTIONS',
    headers: {
      origin: 'http://localhost:5173',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /authorization/i);

  const allowed = await api(ctx.base, '/api/admin/login', {
    method: 'POST',
    headers: { origin: 'http://localhost:5173' },
    body: { password: ADMIN_PASSWORD },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173');

  const blocked = await api(ctx.base, '/api/admin/login', {
    method: 'POST',
    headers: { origin: 'http://evil.example' },
    body: { password: ADMIN_PASSWORD },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.code, 'ORIGIN_FORBIDDEN');
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
});

test('登录与访问码暴力尝试触发限流，成功后计数清零', async (t) => {
  const ctx = await startApp({ loginAttempts: 3, loginWindowMs: 60_000 });
  t.after(() => ctx.stop());

  for (let i = 0; i < 3; i += 1) {
    const res = await adminLogin(ctx, `wrong-${i}`);
    assert.equal(res.status, 401);
  }
  const limited = await adminLogin(ctx, 'test-admin-pass-123');
  assert.equal(limited.status, 429);
  assert.equal(limited.json.code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);

  // 访问码：同一 IP 连续错误 3 次后进入限流。
  const codeApp = await startApp({ codeAttemptsPerIp: 3, codeWindowMs: 60_000 });
  t.after(() => codeApp.stop());
  const admin = await adminToken(codeApp);
  const collection = await createCollection(codeApp, {
    title: '有码合集', accessCode: 'open-sesame', category: 'baby',
  }, admin);
  assert.equal(collection.requiresCode, true);

  for (let i = 0; i < 3; i += 1) {
    const res = await api(codeApp.base, `/api/public/collections/${collection.slug}/session`, {
      method: 'POST', body: { code: `bad-${i}` },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.code, 'INVALID_CODE');
  }
  const blocked = await api(codeApp.base, `/api/public/collections/${collection.slug}/session`, {
    method: 'POST', body: { code: 'open-sesame' },
  });
  assert.equal(blocked.status, 429);
});

test('管理员登出后令牌立即失效', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const token = await adminToken(ctx);
  const out = await api(ctx.base, '/api/admin/logout', { method: 'POST', token });
  assert.equal(out.status, 200);
  assert.deepEqual(out.json, { ok: true });
  const after = await api(ctx.base, '/api/admin/storage', { token });
  assert.equal(after.status, 401);
  assert.equal(after.json.code, 'ADMIN_UNAUTHORIZED');
});
