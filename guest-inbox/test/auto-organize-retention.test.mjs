import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  api,
  adminToken,
  completeUpload,
  createCollection,
  createUpload,
  exists,
  guestToken,
  patchChunk,
  sha256,
  startApp,
} from './helpers.mjs';

async function uploadWhole(ctx, guest, { name, relativePath, data }) {
  const upload = await createUpload(ctx, guest, {
    name,
    relativePath: relativePath || name,
    size: data.length,
    lastModified: 1700000000000,
    fingerprint: sha256(data),
  });
  const patched = await patchChunk(ctx, guest, upload.id, 0, data);
  assert.equal(patched.status, 200, patched.text);
  const completed = await completeUpload(ctx, guest, upload.id);
  assert.equal(completed.status, 200, completed.text);
  return completed.json.upload;
}

const cleanup = (ctx, admin, dryRun) => api(ctx.base, '/api/admin/maintenance/cleanup', {
  method: 'POST', token: admin, body: { dryRun },
});

test('自动整理：按扩展名归入分类目录并保留访客子目录', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, {
    title: '自动整理', storagePath: 'auto-organize', autoOrganize: true,
  }, token);
  assert.equal(collection.autoOrganize, true);
  const guest = await guestToken(ctx, collection.slug);

  const cases = [
    ['旅行/第一天/IMG_0001.JPG', '照片/旅行/第一天/IMG_0001.JPG'],
    ['clip.MP4', '视频/clip.MP4'],
    ['语音.m4a', '音频/语音.m4a'],
    ['报告.PDF', '文档/报告.PDF'],
    ['备份.zip', '压缩包/备份.zip'],
    ['未知.xyz', '其他/未知.xyz'],
  ];
  for (const [relativePath, expectedPath] of cases) {
    const data = crypto.randomBytes(32);
    const upload = await uploadWhole(ctx, guest, { name: path.posix.basename(relativePath), relativePath, data });
    assert.equal(upload.storedPath, expectedPath);
    assert.deepEqual(await fsp.readFile(path.join(ctx.app.config.uploadDir, 'auto-organize', ...expectedPath.split('/'))), data);
  }

  const files = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token });
  assert.equal(files.status, 200);
  assert.equal(files.json.files.length, cases.length);
  assert.equal(files.json.files.find((f) => f.name === 'IMG_0001.JPG').storedPath, '照片/旅行/第一天/IMG_0001.JPG');
});

test('关闭自动整理时保持原始子目录，配置重启后保留', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '原样保存', storagePath: 'plain', autoOrganize: false }, token);
  assert.equal(collection.autoOrganize, false);
  const guest = await guestToken(ctx, collection.slug);
  const upload = await uploadWhole(ctx, guest, { name: 'a.txt', relativePath: 'sub/a.txt', data: Buffer.from('ok') });
  assert.equal(upload.storedPath, 'sub/a.txt');
  assert.equal(await exists(path.join(ctx.app.config.uploadDir, 'plain', 'sub', 'a.txt')), true);
  await ctx.restart();
  const after = await api(ctx.base, '/api/admin/collections', { token: await adminToken(ctx) });
  assert.equal(after.status, 200);
  assert.equal(after.json.collections.find((c) => c.id === collection.id).autoOrganize, false);
});

test('自动整理与保留期参数会校验并在管理接口中回显', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const token = await adminToken(ctx);
  const created = await createCollection(ctx, { title: '带保留期', storagePath: 'retention', autoOrganize: true, retentionDays: 7 }, token);
  assert.equal(created.retentionDays, 7);
  assert.equal(created.autoOrganize, true);
  const bad = await api(ctx.base, '/api/admin/collections', {
    method: 'POST', token, body: { title: '坏值', storagePath: 'bad', retentionDays: 3651 },
  });
  assert.equal(bad.status, 422);
  const patched = await api(ctx.base, `/api/admin/collections/${created.id}`, {
    method: 'PATCH', token, body: { retentionDays: 0 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.collection.retentionDays, 0);
});

test('保留期到期后 cleanup 先预览再删除已完成收件并释放配额', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '保留期测试', storagePath: 'retention-clean', retentionDays: 1 }, token);
  const guest = await guestToken(ctx, collection.slug);
  const upload = await uploadWhole(ctx, guest, { name: 'old.txt', relativePath: 'old.txt', data: Buffer.from('expired') });
  const filePath = path.join(ctx.app.config.uploadDir, 'retention-clean', 'old.txt');
  assert.equal(await exists(filePath), true);

  let preview = await cleanup(ctx, token, true);
  assert.equal(preview.json.expiredCount, 0);
  ctx.app.store.getUpload(upload.id).completedAt = new Date(Date.now() - 2 * 86400000).toISOString();
  await ctx.app.store.persist();

  preview = await cleanup(ctx, token, true);
  assert.equal(preview.json.expiredCount, 1);
  assert.equal(preview.json.expiredBytes, 7);
  assert.equal(await exists(filePath), true, 'dryRun 不能删除文件');
  assert.ok(ctx.app.store.getUpload(upload.id));

  const applied = await cleanup(ctx, token, false);
  assert.equal(applied.json.expiredCount, 1);
  assert.equal(applied.json.expiredBytes, 7);
  assert.equal(await exists(filePath), false);
  assert.equal(ctx.app.store.getUpload(upload.id), null);
  const after = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token });
  assert.equal(after.json.files.length, 0);
});
