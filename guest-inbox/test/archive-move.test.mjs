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

function inboxPath(ctx, ...segments) {
  return path.join(ctx.root, 'files', ...segments);
}

function archivePath(ctx, ...segments) {
  return path.join(ctx.archiveDir, ...segments);
}

test('整理归档（归档区模式）：完成后文件移出收件区，原目录与记录保留', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '宝宝照片', storagePath: '宝宝照片' }, token);
  const guest = await guestToken(ctx, collection.slug);

  const photo = crypto.randomBytes(4096);
  const note = crypto.randomBytes(120);
  await uploadWhole(ctx, guest, { name: 'IMG_0001.jpg', relativePath: '2026/IMG_0001.jpg', data: photo });
  await uploadWhole(ctx, guest, { name: '说明.txt', data: note });

  const result = await archiveCollection(ctx, token, collection.id, '宝宝照片/2026');
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.moved, 2);
  assert.equal(result.json.collection.archivePath, '宝宝照片/2026');
  assert.equal(result.json.collection.archivedCount, 2);
  assert.equal(result.json.collection.archivedBytes, photo.length + note.length);
  assert.equal(result.json.collection.fileCount, 0, '移出后不再占用收件配额');

  // 归档区保留原始目录结构，内容逐字节一致。
  assert.deepEqual(await fsp.readFile(archivePath(ctx, '宝宝照片', '2026', '2026', 'IMG_0001.jpg')), photo);
  assert.deepEqual(await fsp.readFile(archivePath(ctx, '宝宝照片', '2026', '说明.txt')), note);

  // 收件区副本被删除，但收件目录本身仍在（storagePath 不变，继续收件）。
  assert.equal(await exists(inboxPath(ctx, '宝宝照片', '2026', 'IMG_0001.jpg')), false);
  assert.equal(await exists(inboxPath(ctx, '宝宝照片', '说明.txt')), false);
  assert.equal(await exists(inboxPath(ctx, '宝宝照片')), true);

  const list = await api(ctx.base, '/api/admin/collections', { token });
  const stored = list.json.collections.find((item) => item.id === collection.id);
  assert.equal(stored.storagePath, '宝宝照片', '归档不改收件目录');

  const files = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token });
  assert.equal(files.status, 200);
  assert.ok(files.json.files.every((file) => file.archivedAt && file.archivedPath), '记录带归档位置');
  assert.deepEqual(
    files.json.files.map((file) => file.archivedPath).sort(),
    ['宝宝照片/2026/2026/IMG_0001.jpg', '宝宝照片/2026/说明.txt'].sort(),
  );
});

test('整理归档（档区模式）：释放配额后可以继续收件，新文件仍进收件区', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(
    ctx,
    { title: '限额收件', storagePath: '限额收件', maxTotalBytes: 1000, maxFileBytes: 1000 },
    token,
  );
  const guest = await guestToken(ctx, collection.slug);
  const first = crypto.randomBytes(600);
  await uploadWhole(ctx, guest, { name: 'first.bin', data: first });

  const blocked = await createUpload(ctx, guest, {
    name: 'second.bin', relativePath: 'second.bin', size: 600, lastModified: 1700000000000, fingerprint: sha256(Buffer.alloc(600)),
  }).then(() => null).catch((error) => error);
  assert.ok(blocked, '配额用满时新的上传应被拒绝');

  const moved = await archiveCollection(ctx, token, collection.id, '归档/2026');
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.moved, 1);
  assert.equal(moved.json.collection.totalBytes, 0);

  const second = crypto.randomBytes(600);
  await uploadWhole(ctx, guest, { name: 'second.bin', data: second });
  assert.deepEqual(await fsp.readFile(inboxPath(ctx, '限额收件', 'second.bin')), second);
  assert.equal(await exists(inboxPath(ctx, '限额收件', 'first.bin')), false);
});

test('整理归档（归档区模式）：未完成的上传继续写入收件区，不被打断', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '项目资料', storagePath: '项目资料' }, token);
  const guest = await guestToken(ctx, collection.slug);

  const done = crypto.randomBytes(256);
  await uploadWhole(ctx, guest, { name: 'done.bin', data: done });

  const data = crypto.randomBytes(5000);
  const pending = await createUpload(ctx, guest, {
    name: 'report.bin', relativePath: '交付/report.bin', size: data.length, lastModified: 1700000000000, fingerprint: sha256(data),
  });
  const half = await patchChunk(ctx, guest, pending.id, 0, data.subarray(0, 2000));
  assert.equal(half.status, 200, half.text);

  const moved = await archiveCollection(ctx, token, collection.id, '项目/2026');
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.moved, 1, '只移出已完成文件');

  const rest = await patchChunk(ctx, guest, pending.id, 2000, data.subarray(2000));
  assert.equal(rest.status, 200, rest.text);
  const completed = await completeUpload(ctx, guest, pending.id);
  assert.equal(completed.status, 200, completed.text);
  assert.deepEqual(await fsp.readFile(inboxPath(ctx, '项目资料', '交付', 'report.bin')), data);
  assert.equal(await exists(archivePath(ctx, '项目', '2026', '交付', 'report.bin')), false);
});

test('整理归档（归档区模式）：目标已有同名不同内容时中止并保留收件区文件', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '冲突测试', storagePath: '冲突测试' }, token);
  const guest = await guestToken(ctx, collection.slug);
  const data = Buffer.from('original-content');
  await uploadWhole(ctx, guest, { name: 'note.txt', data });

  await fsp.mkdir(archivePath(ctx, '冲突', '2026'), { recursive: true });
  await fsp.writeFile(archivePath(ctx, '冲突', '2026', 'note.txt'), 'other-content');

  const failed = await archiveCollection(ctx, token, collection.id, '冲突/2026');
  assert.notEqual(failed.status, 200, '同名不同内容必须拒绝');
  assert.deepEqual(await fsp.readFile(inboxPath(ctx, '冲突测试', 'note.txt')), data, '收件区原文件保留');
  assert.equal(await fsp.readFile(archivePath(ctx, '冲突', '2026', 'note.txt'), 'utf8'), 'other-content', '不覆盖归档区文件');

  const after = ctx.app.store.getCollectionById(collection.id);
  assert.equal(after.archiving, undefined, '失败后清掉归档标记');

  await fsp.rm(archivePath(ctx, '冲突', '2026', 'note.txt'));
  const retried = await archiveCollection(ctx, token, collection.id, '冲突/2026');
  assert.equal(retried.status, 200, retried.text);
  assert.deepEqual(await fsp.readFile(archivePath(ctx, '冲突', '2026', 'note.txt')), data);
  assert.equal(await exists(inboxPath(ctx, '冲突测试', 'note.txt')), false);
});

test('整理归档（归档区模式）：可以分批追加到同一个归档目录', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '分批交付', storagePath: '分批交付' }, token);
  const guest = await guestToken(ctx, collection.slug);

  const first = crypto.randomBytes(128);
  await uploadWhole(ctx, guest, { name: 'batch1.txt', data: first });
  const one = await archiveCollection(ctx, token, collection.id, '批次/2026');
  assert.equal(one.status, 200, one.text);
  assert.equal(one.json.moved, 1);

  const second = crypto.randomBytes(256);
  await uploadWhole(ctx, guest, { name: 'batch2.txt', data: second });
  const two = await archiveCollection(ctx, token, collection.id, '批次/2026');
  assert.equal(two.status, 200, two.text);
  assert.equal(two.json.moved, 1, '第二批只搬新文件');
  assert.equal(two.json.collection.archivedCount, 2);

  assert.deepEqual(await fsp.readFile(archivePath(ctx, '批次', '2026', 'batch1.txt')), first);
  assert.deepEqual(await fsp.readFile(archivePath(ctx, '批次', '2026', 'batch2.txt')), second);
  assert.deepEqual((await fsp.readdir(archivePath(ctx, '批次', '2026'))).sort(), ['batch1.txt', 'batch2.txt']);
});

test('整理归档（归档区模式）：归档位置模板只保存在管理端，非法值被拒绝', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, {
    title: '模板测试',
    storagePath: '模板测试',
    archiveTemplate: '宝宝照片/{yyyy}-{MM}',
  }, token);
  assert.equal(collection.archiveTemplate, '宝宝照片/{yyyy}-{MM}');

  const publicOne = await api(ctx.base, `/api/public/collections/${collection.slug}`, {});
  assert.equal(publicOne.status, 200, publicOne.text);
  assert.equal(publicOne.json.collection.archiveTemplate, undefined, '公开接口不暴露模板');

  const patched = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token, body: { archiveTemplate: '家庭/{category}/{yyyy}' },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.collection.archiveTemplate, '家庭/{category}/{yyyy}');

  for (const bad of ['/绝对路径', '../越界', 'a/../../b', 'C:\\windows']) {
    const rejected = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
      method: 'PATCH', token, body: { archiveTemplate: bad },
    });
    assert.equal(rejected.status, 422, `${bad} -> ${rejected.text}`);
    assert.equal(rejected.json.code, 'INVALID_FIELD');
  }
  assert.equal(ctx.app.store.getCollectionById(collection.id).archiveTemplate, '家庭/{category}/{yyyy}', '非法值不写入');

  const cleared = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token, body: { archiveTemplate: '' },
  });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.collection.archiveTemplate, '');
});

test('整理归档（归档区模式）：断电后按标记补齐剩余文件', async (t) => {
  const ctx = await startApp({ archiveDir: true });
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '断电测试', storagePath: '断电测试' }, token);
  const guest = await guestToken(ctx, collection.slug);
  const payload = crypto.randomBytes(512);
  const upload = await uploadWhole(ctx, guest, { name: 'keep.bin', data: payload });

  // 模拟“复制完一份、删除前断电”：目标已存在，记录还没标记。
  const relative = path.posix.join(path.posix.dirname(upload.relativePath || upload.name), upload.storedName || upload.name);
  await fsp.mkdir(archivePath(ctx, '已归档', '2026', '断电测试'), { recursive: true });
  await fsp.copyFile(inboxPath(ctx, '断电测试', 'keep.bin'), archivePath(ctx, '已归档', '2026', '断电测试', 'keep.bin'));
  const record = ctx.app.store.getCollectionById(collection.id);
  record.archiving = { from: '断电测试', to: '已归档/2026', mode: 'move', startedAt: new Date().toISOString() };
  await ctx.app.store.persist();
  await ctx.restart();

  const after = ctx.app.store.getCollectionById(collection.id);
  assert.equal(after.archiving, undefined);
  assert.equal(after.archivePath, '已归档/2026');
  const stored = ctx.app.store.listUploadsByCollection(collection.id)[0];
  assert.ok(stored.archivedAt, '重启后记录标记为已移出');
  assert.deepEqual(await fsp.readFile(archivePath(ctx, '已归档', '2026', relative)), payload);
  assert.equal(await exists(inboxPath(ctx, '断电测试', 'keep.bin')), false);
});
