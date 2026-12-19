import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../lib/config.mjs';
import {
  api,
  adminToken,
  createCollection,
  createUpload,
  guestToken,
  sha256,
  startApp,
} from './helpers.mjs';

test('生产环境强制 ADMIN_PASSWORD 且拒绝弱口令；生产不自动开演示', () => {
  assert.throws(
    () => loadConfig({ production: true, env: {}, adminPassword: '' }),
    /ADMIN_PASSWORD/,
  );
  for (const weak of ['password123', '1234567890123', 'admin123456', 'aaaaaaaaaa', 'shiguang-demo']) {
    assert.throws(
      () => loadConfig({ production: true, env: {}, adminPassword: weak }),
      /ADMIN_PASSWORD/,
      `弱口令 ${weak} 应被拒绝`,
    );
  }
  const config = loadConfig({
    production: true,
    env: {},
    adminPassword: 'Correct-Horse-9-Battery',
    dataDir: path.join(import.meta.dirname, '.tmp', 'config-only'),
  });
  assert.equal(config.production, true);
  assert.equal(config.demo, false);
  assert.equal(config.seedDemo, false);
  assert.equal(loadConfig({ production: true, seedDemo: true, env: {}, adminPassword: 'Correct-Horse-9-Battery' }).seedDemo, false);
  assert.equal(config.usingDefaultPassword, false);
  assert.throws(
    () => loadConfig({ production: true, env: {}, adminPassword: 'Correct-Horse-9-Battery', demo: true }),
    /演示/,
  );
});

test('默认生成 storagePath、唯一性与上传后锁定', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);

  const first = await createCollection(ctx, {
    title: 'Chen Wedding 2026',
    storagePath: 'custom/chen',
  }, admin);
  assert.equal(first.storagePath, 'custom/chen');
  assert.equal(await fsp.stat(path.join(ctx.root, 'files', 'custom', 'chen')).then((s) => s.isDirectory()), true);

  const duplicate = await api(ctx.base, '/api/admin/collections', {
    method: 'POST', token: admin,
    body: { title: '重复目录', storagePath: 'CUSTOM/CHEN' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.code, 'STORAGE_PATH_IN_USE');

  const generated = await createCollection(ctx, { title: 'Chen Wedding 2026' }, admin);
  assert.equal(generated.storagePath, 'chen-wedding-2026');

  // 没有上传记录前允许修改 storagePath。
  const changed = await api(ctx.base, `/api/admin/collections/${first.id}`, {
    method: 'PATCH', token: admin, body: { storagePath: 'renamed/dir' },
  });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(changed.json.collection.storagePath, 'renamed/dir');
  assert.equal(await fsp.stat(path.join(ctx.root, 'files', 'renamed', 'dir')).then((s) => s.isDirectory()), true);

  const guest = await guestToken(ctx, first.slug);
  await createUpload(ctx, guest, {
    name: 'a.jpg', relativePath: 'a.jpg', size: 1, lastModified: 1, fingerprint: sha256(Buffer.from('a')),
  });

  const locked = await api(ctx.base, `/api/admin/collections/${first.id}`, {
    method: 'PATCH', token: admin, body: { storagePath: 'another/dir' },
  });
  assert.equal(locked.status, 409);
  assert.equal(locked.json.code, 'STORAGE_PATH_LOCKED');

  // 配额不能被降到正在上传文件大小以下。
  const pending = await createUpload(ctx, guest, {
    name: 'b.jpg', relativePath: 'b.jpg', size: 500, lastModified: 1, fingerprint: 'fp-b',
  });
  const shrinkFile = await api(ctx.base, `/api/admin/collections/${first.id}`, {
    method: 'PATCH', token: admin, body: { maxFileBytes: 100 },
  });
  assert.equal(shrinkFile.status, 409);
  assert.equal(shrinkFile.json.code, 'QUOTA_BELOW_USAGE');
  assert.equal(pending.size, 500);
});

test('管理端保留开关状态，有效期到期只影响公开 effectiveStatus', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  const collection = await createCollection(ctx, { title: '已过期但未关闭', expiresAt: expiredAt }, admin);

  // 管理端 status 是底层开关，不能被“到期自动关闭”覆盖；公开端才是 effectiveStatus。
  assert.equal(collection.status, 'open');
  const publicRes = await api(ctx.base, `/api/public/collections/${collection.slug}`);
  assert.equal(publicRes.status, 200);
  assert.equal(publicRes.json.collection.status, 'closed');

  // 过期后管理员仍可显式关闭/重新打开，UI 用 expiresAt 单独显示有效期。
  const closed = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token: admin, body: { status: 'closed' },
  });
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.json.collection.status, 'closed');

  const reopened = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token: admin, body: { status: 'open' },
  });
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.json.collection.status, 'open');
  const stillClosed = await api(ctx.base, `/api/public/collections/${collection.slug}`);
  assert.equal(stillClosed.json.collection.status, 'closed');
});

test('访问码可设置/重置，管理端存储统计准确', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '带码合集', accessCode: 'first-code' }, admin);
  assert.equal(collection.requiresCode, true);

  const bad = await api(ctx.base, `/api/public/collections/${collection.slug}/session`, {
    method: 'POST', body: { code: 'first-code-x' },
  });
  assert.equal(bad.status, 401);

  const good = await api(ctx.base, `/api/public/collections/${collection.slug}/session`, {
    method: 'POST', body: { code: 'first-code' },
  });
  assert.equal(good.status, 200);
  assert.ok(good.json.token);

  const reset = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token: admin, body: { accessCode: null },
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.collection.requiresCode, false);
  const noCode = await api(ctx.base, `/api/public/collections/${collection.slug}/session`, {
    method: 'POST', body: {},
  });
  assert.equal(noCode.status, 200);

  const guest = await guestToken(ctx, collection.slug);
  const data = Buffer.from('storage-stats');
  const upload = await createUpload(ctx, guest, {
    name: 's.txt', relativePath: 's.txt', size: data.length,
    lastModified: 1, fingerprint: sha256(data),
  });
  const pendingUpload = await createUpload(ctx, guest, {
    name: 'p.txt', relativePath: 'p.txt', size: 10, lastModified: 1, fingerprint: 'fp-p',
  });
  assert.ok(pendingUpload.id);

  const stats = await api(ctx.base, '/api/admin/storage', { token: admin });
  assert.equal(stats.status, 200);
  assert.equal(typeof stats.json.storage.available, 'boolean');
  assert.equal(stats.json.summary.collectionCount, 1);
  assert.equal(stats.json.summary.fileCount, 0);
  assert.equal(stats.json.summary.uploadingCount, 2);
  assert.equal(stats.json.summary.totalBytes, 0);
  assert.equal(upload.offset, 0);
});
