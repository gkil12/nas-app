import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  ADMIN_PASSWORD,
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

test('演示模式自动种子 inbox-demo，公开字段严格符合契约', async (t) => {
  const ctx = await startApp({ demo: true, seedDemo: true });
  t.after(() => ctx.stop());

  const health = await api(ctx.base, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, storage: { available: true }, demo: true });

  const res = await api(ctx.base, '/api/public/collections/inbox-demo');
  assert.equal(res.status, 200);
  const collection = res.json.collection;
  assert.equal(collection.slug, 'inbox-demo');
  assert.equal(collection.title, '文件就位，安心交付');
  assert.equal(collection.subtitle, '我的私人收件箱');
  assert.equal(collection.description, '请上传照片、视频、文档或整个文件夹，原始文件与目录结构会完整保留。');
  assert.equal(collection.recipientName, '收件人');
  assert.equal(collection.category, 'other');
  assert.equal(collection.theme, 'minimal');
  assert.equal(collection.maxTotalBytes, 500 * 1024 ** 3);
  assert.equal(collection.maxFileBytes, 50 * 1024 ** 3);
  assert.equal(collection.expiresAt, null);
  assert.equal(collection.requiresCode, false);
  assert.equal(collection.status, 'open');
  assert.equal(collection.allowFolders, true);
  assert.ok(Array.isArray(collection.acceptedExtensions));
  assert.equal('storagePath' in collection, false);
  assert.deepEqual(
    Object.keys(collection).sort(),
    [
      'acceptedExtensions', 'allowFolders', 'category', 'description', 'expiresAt',
      'id', 'maxFileBytes', 'maxFiles', 'maxTotalBytes', 'recipientName', 'requiresCode',
      'slug', 'status', 'subtitle', 'theme', 'title',
    ].sort(),
  );
});

test('分片上传：哈希校验、偏移冲突、指定 NAS 子目录、完成幂等与冲突改名', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const token = await adminToken(ctx);
  const collection = await createCollection(ctx, {
    title: '陈先生婚礼原片',
    storagePath: 'events/2026-chen',
    maxTotalBytes: 10 * 1024 ** 3,
    maxFileBytes: 2 * 1024 ** 3,
  }, token);
  assert.equal(collection.storagePath, 'events/2026-chen');
  assert.equal(collection.fileCount, 0);
  assert.equal(collection.totalBytes, 0);
  assert.equal(collection.uploadingCount, 0);
  assert.ok(collection.createdAt);

  const guest = await guestToken(ctx, collection.slug);
  const data = crypto.randomBytes(3000);
  const upload = await createUpload(ctx, guest, {
    name: 'a.jpg',
    relativePath: 'raw/day1/a.jpg',
    size: data.length,
    lastModified: 1700000000000,
    fingerprint: sha256(data),
  });
  assert.equal(upload.offset, 0);
  assert.equal(upload.status, 'uploading');
  assert.equal(upload.relativePath, 'raw/day1/a.jpg');

  const meta = await api(ctx.base, `/api/uploads/${upload.id}`, { token: guest });
  assert.equal(meta.status, 200);
  assert.equal(meta.json.chunkSize, 8 * 1024 * 1024);

  // 错误分片哈希：不推进 offset，临时文件被清理。
  const badHash = await patchChunk(ctx, guest, upload.id, 0, data, '0'.repeat(64));
  assert.equal(badHash.status, 400);
  assert.equal(badHash.json.code, 'CHECKSUM_MISMATCH');
  const afterBad = await api(ctx.base, `/api/uploads/${upload.id}`, { token: guest });
  assert.equal(afterBad.json.upload.offset, 0);

  // 偏移不匹配：返回服务端实际 offset 供前端对账。
  const wrongOffset = await patchChunk(ctx, guest, upload.id, 5, data);
  assert.equal(wrongOffset.status, 409);
  assert.equal(wrongOffset.json.code, 'OFFSET_MISMATCH');
  assert.equal(wrongOffset.json.offset, 0);

  const first = await patchChunk(ctx, guest, upload.id, 0, data);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.upload.offset, data.length);
  assert.equal(first.json.upload.status, 'ready');
  assert.equal(first.json.chunkSize, 8 * 1024 * 1024);

  const repeat = await patchChunk(ctx, guest, upload.id, 0, data);
  assert.equal(repeat.status, 409);
  assert.equal(repeat.json.code, 'ALREADY_COMPLETE');
  assert.equal(repeat.json.offset, data.length);

  const completed = await completeUpload(ctx, guest, upload.id);
  assert.equal(completed.status, 200, completed.text);
  assert.equal(completed.json.upload.status, 'complete');
  assert.equal(completed.json.upload.storedName, 'a.jpg');
  assert.ok(completed.json.upload.completedAt);

  const completedAgain = await completeUpload(ctx, guest, upload.id);
  assert.equal(completedAgain.status, 200);
  assert.equal(completedAgain.json.upload.storedName, 'a.jpg');

  const expected = path.join(ctx.root, 'files', 'events', '2026-chen', 'raw', 'day1', 'a.jpg');
  assert.deepEqual(await fsp.readFile(expected), data);

  // 管理员能看到 storagePath 与统计；公开接口绝不泄露。
  const adminList = await api(ctx.base, '/api/admin/collections', { token });
  assert.equal(adminList.status, 200);
  const listed = adminList.json.collections.find((c) => c.id === collection.id);
  assert.equal(listed.storagePath, 'events/2026-chen');
  assert.equal(listed.fileCount, 1);
  assert.equal(listed.totalBytes, data.length);
  assert.equal(listed.uploadingCount, 0);

  const publicRes = await api(ctx.base, `/api/public/collections/${collection.slug}`);
  assert.equal(publicRes.status, 200);
  assert.equal('storagePath' in publicRes.json.collection, false);
  assert.equal('fileCount' in publicRes.json.collection, false);

  const files = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token });
  assert.equal(files.status, 200);
  assert.equal(files.json.files.length, 1);
  assert.equal(files.json.files[0].relativePath, 'raw/day1/a.jpg');
  assert.equal(files.json.files[0].storedName, 'a.jpg');
  assert.equal('absolutePath' in files.json.files[0], false);

  // 同名文件不同内容：完成时自动改名，绝不覆盖。
  const secondData = crypto.randomBytes(1200);
  const second = await createUpload(ctx, guest, {
    name: 'a.jpg',
    relativePath: 'raw/day1/a.jpg',
    size: secondData.length,
    lastModified: 1700000001000,
    fingerprint: sha256(secondData),
  });
  const secondChunk = await patchChunk(ctx, guest, second.id, 0, secondData);
  assert.equal(secondChunk.status, 200, secondChunk.text);
  const secondDone = await completeUpload(ctx, guest, second.id);
  assert.equal(secondDone.status, 200, secondDone.text);
  assert.equal(secondDone.json.upload.storedName, 'a (1).jpg');
  assert.deepEqual(await fsp.readFile(expected), data);
  assert.deepEqual(
    await fsp.readFile(path.join(ctx.root, 'files', 'events', '2026-chen', 'raw', 'day1', 'a (1).jpg')),
    secondData,
  );

  // 管理端可见实际落盘名，便于同名冲突时定位文件。
  const filesAfterCollision = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, { token });
  const collisionFile = filesAfterCollision.json.files.find((f) => f.id === second.id);
  assert.equal(collisionFile.storedName, 'a (1).jpg');
});

test('上传任务按指纹+相对路径幂等', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const collection = await createCollection(ctx);
  const guest = await guestToken(ctx, collection.slug);
  const data = Buffer.from('hello-idempotent');
  const fields = {
    name: 'note.txt',
    relativePath: 'note.txt',
    size: data.length,
    lastModified: 1,
    fingerprint: sha256(data),
  };
  const first = await createUpload(ctx, guest, fields);
  const res = await api(ctx.base, '/api/uploads', { method: 'POST', token: guest, body: fields });
  assert.equal(res.status, 200);
  assert.equal(res.json.upload.id, first.id);

  // 同一指纹但不同路径应视为另一个文件。
  const other = await createUpload(ctx, guest, { ...fields, name: 'copy.txt', relativePath: 'copy.txt' });
  assert.notEqual(other.id, first.id);
});

test('合集配额硬预留、取消释放与单文件上限', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const collection = await createCollection(ctx, {
    title: '小配额合集',
    maxTotalBytes: 1000,
    maxFileBytes: 800,
  });
  const guest = await guestToken(ctx, collection.slug);

  const tooBig = await api(ctx.base, '/api/uploads', {
    method: 'POST',
    token: guest,
    body: { name: 'big.bin', relativePath: 'big.bin', size: 900, lastModified: 1, fingerprint: 'fp-big' },
  });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.code, 'FILE_TOO_LARGE');

  const first = await createUpload(ctx, guest, {
    name: 'one.bin', relativePath: 'one.bin', size: 600, lastModified: 1, fingerprint: 'fp-one',
  });
  const overQuota = await api(ctx.base, '/api/uploads', {
    method: 'POST',
    token: guest,
    body: { name: 'two.bin', relativePath: 'two.bin', size: 600, lastModified: 1, fingerprint: 'fp-two' },
  });
  assert.equal(overQuota.status, 507);
  assert.equal(overQuota.json.code, 'QUOTA_EXCEEDED');

  const canceled = await api(ctx.base, `/api/uploads/${first.id}`, { method: 'DELETE', token: guest });
  assert.equal(canceled.status, 200);
  assert.deepEqual(canceled.json, { ok: true });

  const retry = await createUpload(ctx, guest, {
    name: 'two.bin', relativePath: 'two.bin', size: 600, lastModified: 1, fingerprint: 'fp-two',
  });
  assert.equal(retry.size, 600);

  // 管理员不能把总容量降到已预留空间以下。
  const admin = await adminToken(ctx);
  const shrink = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH',
    token: admin,
    body: { maxTotalBytes: 500, maxFileBytes: 500 },
  });
  assert.equal(shrink.status, 409);
  assert.equal(shrink.json.code, 'QUOTA_BELOW_USAGE');
});

test('上传允许类型与文件夹开关生效', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const collection = await createCollection(ctx, {
    title: '仅照片',
    acceptedExtensions: ['.JPG', 'png'],
    allowFolders: false,
  });
  const guest = await guestToken(ctx, collection.slug);

  const badExt = await api(ctx.base, '/api/uploads', {
    method: 'POST',
    token: guest,
    body: { name: 'x.exe', relativePath: 'x.exe', size: 1, lastModified: 1, fingerprint: 'f1' },
  });
  assert.equal(badExt.status, 422);
  assert.equal(badExt.json.code, 'EXTENSION_NOT_ALLOWED');

  const folder = await api(ctx.base, '/api/uploads', {
    method: 'POST',
    token: guest,
    body: { name: 'x.jpg', relativePath: 'sub/x.jpg', size: 1, lastModified: 1, fingerprint: 'f2' },
  });
  assert.equal(folder.status, 403);
  assert.equal(folder.json.code, 'FOLDERS_NOT_ALLOWED');

  const ok = await api(ctx.base, '/api/uploads', {
    method: 'POST',
    token: guest,
    body: { name: 'x.JPG', relativePath: 'x.JPG', size: 1, lastModified: 1, fingerprint: 'f3' },
  });
  assert.equal(ok.status, 201);
});
