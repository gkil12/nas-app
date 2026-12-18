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

async function archiveCollection(ctx, token, collectionId, storagePath) {
  return api(ctx.base, `/api/admin/collections/${collectionId}/archive`, {
    method: 'POST',
    token,
    body: { storagePath },
  });
}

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

test('整理归档：整个收件目录搬到新位置，文件内容与记录保持一致', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '宝宝照片', storagePath: '宝宝照片' }, token);
  const guest = await guestToken(ctx, collection.slug);

  const photo = crypto.randomBytes(4096);
  const note = crypto.randomBytes(120);
  await uploadWhole(ctx, guest, { name: 'IMG_0001.jpg', relativePath: '2026/IMG_0001.jpg', data: photo });
  await uploadWhole(ctx, guest, { name: '说明.txt', data: note });

  const moved = await archiveCollection(ctx, token, collection.id, '家庭/宝宝照片');
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.collection.storagePath, '家庭/宝宝照片');
  assert.equal(moved.json.collection.fileCount, 2);

  const newRoot = path.join(ctx.root, 'files', '家庭', '宝宝照片');
  assert.deepEqual(await fsp.readFile(path.join(newRoot, '2026', 'IMG_0001.jpg')), photo);
  assert.deepEqual(await fsp.readFile(path.join(newRoot, '说明.txt')), note);
  assert.equal(await exists(path.join(ctx.root, 'files', '宝宝照片')), false, '旧目录应已搬走并回收');

  const files = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token });
  assert.equal(files.status, 200);
  assert.deepEqual(files.json.files.map((f) => f.storedName).sort(), ['IMG_0001.jpg', '说明.txt'].sort());
  assert.ok(files.json.files.every((f) => f.status === 'complete'));
});

test('整理归档后继续收件，新文件写入新目录', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '旅行记录', storagePath: '旅行记录' }, token);
  const guest = await guestToken(ctx, collection.slug);
  await uploadWhole(ctx, guest, { name: 'first.txt', data: Buffer.from('first') });

  const moved = await archiveCollection(ctx, token, collection.id, '归档/2026/旅行');
  assert.equal(moved.status, 200, moved.text);

  const second = crypto.randomBytes(256);
  await uploadWhole(ctx, guest, { name: 'second.txt', data: second });
  assert.deepEqual(await fsp.readFile(path.join(ctx.root, 'files', '归档', '2026', '旅行', 'second.txt')), second);
  assert.equal(await exists(path.join(ctx.root, 'files', '归档', '2026', '旅行', 'first.txt')), true);
});

test('整理归档支持未完成的上传：续传与完成都落到新目录', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '项目资料', storagePath: '项目资料' }, token);
  const guest = await guestToken(ctx, collection.slug);

  const data = crypto.randomBytes(5000);
  const upload = await createUpload(ctx, guest, {
    name: 'report.bin',
    relativePath: '交付/report.bin',
    size: data.length,
    lastModified: 1700000000000,
    fingerprint: sha256(data),
  });
  const firstHalf = await patchChunk(ctx, guest, upload.id, 0, data.subarray(0, 2000));
  assert.equal(firstHalf.status, 200, firstHalf.text);

  const moved = await archiveCollection(ctx, token, collection.id, '项目/2026');
  assert.equal(moved.status, 200, moved.text);

  const rest = await patchChunk(ctx, guest, upload.id, 2000, data.subarray(2000));
  assert.equal(rest.status, 200, rest.text);
  const completed = await completeUpload(ctx, guest, upload.id);
  assert.equal(completed.status, 200, completed.text);

  const saved = path.join(ctx.root, 'files', '项目', '2026', '交付', 'report.bin');
  assert.deepEqual(await fsp.readFile(saved), data);
  assert.equal(await exists(path.join(ctx.root, 'files', '项目资料')), false);
});

test('整理归档拒绝自身、子目录、上级、同名与被占用的目标', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '照片归档', storagePath: '相册/2026' }, token);
  const guest = await guestToken(ctx, collection.slug);
  await uploadWhole(ctx, guest, { name: 'a.jpg', data: Buffer.from('aaa') });

  const same = await archiveCollection(ctx, token, collection.id, '相册/2026');
  assert.equal(same.status, 422);
  assert.equal(same.json.code, 'INVALID_STORAGE_PATH');

  const child = await archiveCollection(ctx, token, collection.id, '相册/2026/备份');
  assert.equal(child.status, 422);
  assert.equal(child.json.code, 'INVALID_STORAGE_PATH');

  const parent = await archiveCollection(ctx, token, collection.id, '相册');
  assert.equal(parent.status, 422);
  assert.equal(parent.json.code, 'INVALID_STORAGE_PATH');

  const reserved = await archiveCollection(ctx, token, collection.id, '.shiguang-parts/嵌套');
  assert.equal(reserved.status, 422);
  assert.ok(['INVALID_PATH', 'INVALID_STORAGE_PATH'].includes(reserved.json.code), reserved.text);

  const empty = await archiveCollection(ctx, token, collection.id, '   ');
  assert.equal(empty.status, 422);
  assert.equal(empty.json.code, 'INVALID_STORAGE_PATH');

  const other = await createCollection(ctx, { title: '另一份邀请', storagePath: '相册/其他' }, token);
  const taken = await archiveCollection(ctx, token, collection.id, other.storagePath);
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'STORAGE_PATH_IN_USE');

  await fsp.mkdir(path.join(ctx.root, 'files', '已有文件'), { recursive: true });
  await fsp.writeFile(path.join(ctx.root, 'files', '已有文件', '外部文件.txt'), 'keep');
  const notEmpty = await archiveCollection(ctx, token, collection.id, '已有文件');
  assert.equal(notEmpty.status, 409);
  assert.equal(notEmpty.json.code, 'STORAGE_TARGET_NOT_EMPTY');
  assert.equal(await fsp.readFile(path.join(ctx.root, 'files', '已有文件', '外部文件.txt'), 'utf8'), 'keep');

  // 失败的操作不能留下半截状态：原目录与记录都还在原位。
  assert.deepEqual(await fsp.readFile(path.join(ctx.root, 'files', '相册', '2026', 'a.jpg')), Buffer.from('aaa'));
  const list = await api(ctx.base, '/api/admin/collections', { token });
  const stored = list.json.collections.find((item) => item.id === collection.id);
  assert.equal(stored.storagePath, '相册/2026');
});

test('目录搬走后断电：重启时按归档标记自动完成迁移', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '断电测试', storagePath: '待归档' }, token);
  const guest = await guestToken(ctx, collection.slug);
  const payload = crypto.randomBytes(512);
  await uploadWhole(ctx, guest, { name: 'keep.bin', data: payload });

  // 模拟“标记已落盘、rename 还没执行”的窗口。
  const record = ctx.app.store.getCollectionById(collection.id);
  record.archiving = { from: '待归档', to: '已归档/2026', startedAt: new Date().toISOString() };
  await ctx.app.store.persist();
  await ctx.restart();

  const moved = await fsp.readFile(path.join(ctx.root, 'files', '已归档', '2026', 'keep.bin'));
  assert.deepEqual(moved, payload);
  assert.equal(await exists(path.join(ctx.root, 'files', '待归档')), false);
  const after = ctx.app.store.getCollectionById(collection.id);
  assert.equal(after.storagePath, '已归档/2026');
  assert.equal(after.archiving, undefined);

  // 重启后仍可正常收件。
  const refreshed = await guestToken(ctx, collection.slug);
  const extra = crypto.randomBytes(64);
  await uploadWhole(ctx, refreshed, { name: 'after.bin', data: extra });
  assert.deepEqual(await fsp.readFile(path.join(ctx.root, 'files', '已归档', '2026', 'after.bin')), extra);
});

test('整理归档只允许管理员调用，并且不改动文件权限与大小', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '权限测试', storagePath: '权限源' }, token);
  const guest = await guestToken(ctx, collection.slug);
  const data = crypto.randomBytes(1024);
  await uploadWhole(ctx, guest, { name: 'doc.pdf', data });

  const anonymous = await api(ctx.base, `/api/admin/collections/${collection.id}/archive`, {
    method: 'POST',
    body: { storagePath: '权限目标' },
  });
  assert.equal(anonymous.status, 401);
  const asGuest = await api(ctx.base, `/api/admin/collections/${collection.id}/archive`, {
    method: 'POST',
    token: guest,
    body: { storagePath: '权限目标' },
  });
  assert.equal(asGuest.status, 401);
  assert.equal(await exists(path.join(ctx.root, 'files', '权限目标')), false);

  const before = await fsp.stat(path.join(ctx.root, 'files', '权限源', 'doc.pdf'));
  const moved = await archiveCollection(ctx, token, collection.id, '权限目标');
  assert.equal(moved.status, 200, moved.text);
  const after = await fsp.stat(path.join(ctx.root, 'files', '权限目标', 'doc.pdf'));
  assert.equal(after.size, before.size);
  assert.equal(after.mode, before.mode);
  assert.equal(after.ino, before.ino, '同卷归档应保持同一 inode，不做复制');
});
