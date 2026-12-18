import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { commitPart } from '../lib/chunks.mjs';
import { createNasServer } from '../server.mjs';
import {
  ADMIN_PASSWORD,
  api,
  adminToken,
  completeUpload,
  createCollection,
  createUpload,
  exists,
  guestToken,
  makeRoot,
  patchChunk,
  sha256,
  startApp,
} from './helpers.mjs';

async function prepareReadyUpload(ctx, data, name = 'crash.jpg') {
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: `崩溃测试 ${name}` }, admin);
  const guest = await guestToken(ctx, collection.slug);
  const upload = await createUpload(ctx, guest, {
    name,
    relativePath: name,
    size: data.length,
    lastModified: 1,
    fingerprint: sha256(data),
  });
  const patched = await patchChunk(ctx, guest, upload.id, 0, data);
  assert.equal(patched.status, 200, patched.text);
  return { admin, collection, guest, upload, token: guest };
}

test('commitPart 在链接前调用 onPlan，成功后保留 part 交由调用方持久化后删除', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }).catch(() => {}));
  const destDir = path.join(root, 'dest');
  await fsp.mkdir(destDir, { recursive: true });
  const partPath = path.join(root, 'part-data');
  const data = Buffer.from('commit-part-order');
  await fsp.writeFile(partPath, data);

  let destAtPlan = null;
  const result = await commitPart({
    partPath,
    destDir,
    fileName: 'ordered.bin',
    tempName: '.shiguang-incoming-order.tmp',
    onPlan: async () => {
      destAtPlan = await exists(path.join(destDir, 'ordered.bin'));
    },
  });

  assert.equal(destAtPlan, false, 'onPlan 必须在链接目标之前执行');
  assert.equal(result.storedName, 'ordered.bin');
  assert.equal(await exists(partPath), true, 'commitPart 不能提前删除 part');
  assert.deepEqual(await fsp.readFile(path.join(destDir, 'ordered.bin')), data);
});

test('完成崩溃窗口：目标已链接但 complete 未落盘，重启从目标文件收敛', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const data = Buffer.from('linked-before-metadata');
  const { collection, upload, guest } = await prepareReadyUpload(ctx, data, 'linked.jpg');

  const store = ctx.app.store;
  const pending = store.getUpload(upload.id);
  const storedName = 'linked.jpg';
  const destDir = path.join(ctx.root, 'files', ...collection.storagePath.split('/'));
  await fsp.mkdir(destDir, { recursive: true });

  // 精确模拟 commitPart 的顺序：finalizing 日志先持久化，随后目标链接完成，进程崩溃。
  pending.status = 'finalizing';
  pending.finalizing = {
    destDir: collection.storagePath,
    storedName,
    contentSha256: sha256(data),
    tempName: `.shiguang-incoming-${upload.id}-crashtest.tmp`,
  };
  pending.updatedAt = new Date().toISOString();
  await store.persist();
  await fsp.link(store.partPath(upload.id), path.join(destDir, storedName));

  await ctx.restart();

  const after = ctx.app.store.getUpload(upload.id);
  assert.equal(after.status, 'complete');
  assert.equal(after.offset, data.length);
  assert.equal(after.storedName, storedName);
  assert.equal(after.finalizing, null);
  assert.deepEqual(await fsp.readFile(path.join(destDir, storedName)), data);
  assert.equal(await exists(ctx.app.store.partPath(upload.id)), false, 'complete 后 part 应清理');

  const again = await completeUpload(ctx, guest, upload.id);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.upload.storedName, storedName);

  const files = await api(ctx.base, `/api/admin/collections/${collection.id}/files`, {
    token: await adminToken(ctx),
  });
  assert.equal(files.json.files[0].storedName, storedName);
});

test('完成崩溃窗口：只写了 finalizing 日志、未链接，重启保留 part 可重试完成', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const data = Buffer.from('journal-before-link');
  const { collection, upload, guest } = await prepareReadyUpload(ctx, data, 'retry.jpg');

  const store = ctx.app.store;
  const pending = store.getUpload(upload.id);
  const storedName = 'retry.jpg';
  pending.status = 'finalizing';
  pending.finalizing = {
    destDir: collection.storagePath,
    storedName,
    contentSha256: sha256(data),
    tempName: `.shiguang-incoming-${upload.id}-crashtest.tmp`,
  };
  pending.updatedAt = new Date().toISOString();
  await store.persist();
  const partBefore = await fsp.stat(store.partPath(upload.id));

  await ctx.restart();

  const after = ctx.app.store.getUpload(upload.id);
  assert.equal(after.status, 'ready');
  assert.equal(after.offset, data.length);
  assert.equal(after.finalizing, null);
  const partAfter = await fsp.stat(ctx.app.store.partPath(upload.id));
  assert.equal(partAfter.size, partBefore.size);
  assert.deepEqual(await fsp.readFile(ctx.app.store.partPath(upload.id)), data);

  const done = await completeUpload(ctx, guest, upload.id);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.upload.status, 'complete');
  const dest = path.join(ctx.root, 'files', ...collection.storagePath.split('/'), storedName);
  assert.deepEqual(await fsp.readFile(dest), data);
  assert.equal(await exists(ctx.app.store.partPath(upload.id)), false);
});

test('完成恢复按完整目标路径认领：不同子目录可合法同名', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '同名不同目录' }, admin);
  const guest = await guestToken(ctx, collection.slug);
  const dataA = Buffer.from('folder-a-content');
  const dataB = Buffer.from('folder-b-content');

  async function uploadTo(relativePath, data) {
    const upload = await createUpload(ctx, guest, {
      name: path.basename(relativePath),
      relativePath,
      size: data.length,
      lastModified: 1,
      fingerprint: sha256(data),
    });
    const patched = await patchChunk(ctx, guest, upload.id, 0, data);
    assert.equal(patched.status, 200, patched.text);
    return upload;
  }

  const uploadA = await uploadTo('folderA/photo.jpg', dataA);
  const uploadB = await uploadTo('folderB/photo.jpg', dataB);
  const doneB = await completeUpload(ctx, guest, uploadB.id);
  assert.equal(doneB.status, 200, doneB.text);
  assert.equal(doneB.json.upload.storedName, 'photo.jpg');

  const store = ctx.app.store;
  const pending = store.getUpload(uploadA.id);
  const destDir = path.join(ctx.root, 'files', ...collection.storagePath.split('/'), 'folderA');
  await fsp.mkdir(destDir, { recursive: true });
  pending.status = 'finalizing';
  pending.finalizing = {
    destDir: `${collection.storagePath}/folderA`,
    storedName: 'photo.jpg',
    contentSha256: sha256(dataA),
    tempName: `.shiguang-incoming-${uploadA.id}-samebase.tmp`,
  };
  pending.updatedAt = new Date().toISOString();
  await store.persist();
  await fsp.link(store.partPath(uploadA.id), path.join(destDir, 'photo.jpg'));

  await ctx.restart();

  const afterA = ctx.app.store.getUpload(uploadA.id);
  const afterB = ctx.app.store.getUpload(uploadB.id);
  assert.equal(afterA.status, 'complete', 'folderA 的同名文件不应被 folderB 抢占');
  assert.equal(afterA.storedName, 'photo.jpg');
  assert.equal(afterB.status, 'complete');
  assert.deepEqual(await fsp.readFile(path.join(destDir, 'photo.jpg')), dataA);
  const destB = path.join(ctx.root, 'files', ...collection.storagePath.split('/'), 'folderB', 'photo.jpg');
  assert.deepEqual(await fsp.readFile(destB), dataB);
});

for (const crossCollection of [false, true]) {
  test(`完成恢复不能认领其他上传的同路径文件：${crossCollection ? '嵌套邀请' : '同一邀请子目录'}`, async (t) => {
    const ctx = await startApp();
    t.after(() => ctx.stop());
    const collection = await createCollection(ctx, { title: '归档根目录', storagePath: 'shared-album' });
    const guest = await guestToken(ctx, collection.slug);
    const priorCollection = crossCollection
      ? await createCollection(ctx, { title: '嵌套归档', storagePath: 'shared-album/nested' })
      : collection;
    const priorGuest = crossCollection ? await guestToken(ctx, priorCollection.slug) : guest;
    const data = Buffer.from('same-content-separate-deliveries');
    const prior = await createUpload(ctx, priorGuest, {
      name: 'photo.jpg', relativePath: crossCollection ? 'photo.jpg' : 'nested/photo.jpg',
      size: data.length, lastModified: 1, fingerprint: sha256(data),
    });
    assert.equal((await patchChunk(ctx, priorGuest, prior.id, 0, data)).status, 200);
    assert.equal((await completeUpload(ctx, priorGuest, prior.id)).status, 200);
    const upload = await createUpload(ctx, guest, {
      name: 'photo.jpg', relativePath: 'nested/photo.jpg', size: data.length,
      lastModified: 2, fingerprint: sha256(Buffer.from('second-identity')),
    });
    assert.equal((await patchChunk(ctx, guest, upload.id, 0, data)).status, 200);
    const pending = ctx.app.store.getUpload(upload.id);
    pending.status = 'finalizing';
    pending.finalizing = {
      destDir: 'shared-album/nested', storedName: 'photo.jpg', contentSha256: sha256(data),
      tempName: `.shiguang-incoming-${upload.id}-occupied.tmp`,
    };
    await ctx.app.store.persist();
    await ctx.restart();
    assert.equal(ctx.app.store.getUpload(upload.id).status, 'ready', '已有其他上传归属，不能仅按相同内容认领');
    assert.equal(await exists(ctx.app.store.partPath(upload.id)), true);
    const done = await completeUpload(ctx, guest, upload.id);
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.upload.storedName, 'photo (1).jpg');
    const directory = path.join(ctx.root, 'files', 'shared-album', 'nested');
    assert.deepEqual(await fsp.readFile(path.join(directory, 'photo.jpg')), data);
    assert.deepEqual(await fsp.readFile(path.join(directory, 'photo (1).jpg')), data);
  });
}

test('恢复不认领外部同大小文件，也不删除它；重试完成自动改名', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const data = Buffer.from('our-complete-part');
  const { collection, upload, guest } = await prepareReadyUpload(ctx, data, 'external.jpg');
  const externalData = Buffer.from(data);
  externalData[0] ^= 0xff;
  assert.equal(externalData.length, data.length);

  const store = ctx.app.store;
  const pending = store.getUpload(upload.id);
  const destDir = path.join(ctx.root, 'files', ...collection.storagePath.split('/'));
  await fsp.mkdir(destDir, { recursive: true });
  const externalPath = path.join(destDir, 'external.jpg');
  await fsp.writeFile(externalPath, externalData);

  pending.status = 'finalizing';
  pending.finalizing = {
    destDir: collection.storagePath,
    storedName: 'external.jpg',
    contentSha256: sha256(data),
    tempName: `.shiguang-incoming-${upload.id}-external.tmp`,
  };
  pending.updatedAt = new Date().toISOString();
  await store.persist();

  await ctx.restart();

  const after = ctx.app.store.getUpload(upload.id);
  assert.equal(after.status, 'ready');
  assert.equal(after.finalizing, null);
  assert.deepEqual(await fsp.readFile(externalPath), externalData, '外部同名同大小文件不能被覆盖或删除');
  assert.deepEqual(await fsp.readFile(ctx.app.store.partPath(upload.id)), data);

  const done = await completeUpload(ctx, guest, upload.id);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.upload.storedName, 'external (1).jpg');
  assert.deepEqual(await fsp.readFile(path.join(destDir, 'external (1).jpg')), data);
  assert.deepEqual(await fsp.readFile(externalPath), externalData);
});

test('恢复时目标父目录被换成外部链接则不认领，也不删除外部文件', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const data = Buffer.from('parent-link-escape');
  const { collection, upload } = await prepareReadyUpload(ctx, data, 'link.jpg');

  const store = ctx.app.store;
  const pending = store.getUpload(upload.id);
  const baseDir = path.join(ctx.root, 'files', ...collection.storagePath.split('/'));
  const outside = path.join(ctx.root, 'outside-recovery');
  await fsp.mkdir(baseDir, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'link.jpg'), data);
  await fsp.symlink(outside, path.join(baseDir, 'linked'), 'junction');

  pending.status = 'finalizing';
  pending.finalizing = {
    destDir: `${collection.storagePath}/linked`,
    storedName: 'link.jpg',
    contentSha256: sha256(data),
    tempName: `.shiguang-incoming-${upload.id}-parentlink.tmp`,
  };
  pending.updatedAt = new Date().toISOString();
  await store.persist();

  await ctx.restart();

  const after = ctx.app.store.getUpload(upload.id);
  assert.equal(after.status, 'ready', '父目录真实路径在 UPLOAD_DIR 外，不能认领');
  assert.equal(after.finalizing, null);
  assert.deepEqual(await fsp.readFile(path.join(outside, 'link.jpg')), data);
});

test('TMP_DIR 可独立指向大容量卷，元数据仍固定在 DATA_DIR', async (t) => {
  const root = await makeRoot();
  const dataDir = path.join(root, 'data');
  const uploadDir = path.join(root, 'uploads');
  const parts = path.join(uploadDir, 'nas-parts');
  const app = await createNasServer({
    dataDir,
    uploadDir,
    publicDir: path.join(import.meta.dirname, '..', 'public'),
    adminPassword: ADMIN_PASSWORD,
    demo: false,
    logger: () => {},
    env: { TMP_DIR: parts },
  });
  t.after(async () => {
    await app.close().catch(() => {});
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  assert.equal(app.config.tmpDir, parts);
  assert.equal(app.config.metadataFile, path.join(dataDir, 'metadata.json'));
  assert.equal(await exists(parts), true);
  assert.equal(path.relative(parts, app.store.chunkTempPath()).startsWith('..'), false);
  // 即使 TMP_DIR 放在 UPLOAD_DIR 内，其目录名也不能被合集 storagePath 覆盖。
  assert.equal(app.store.isReservedStoragePath('nas-parts'), true);
  assert.equal(app.store.isReservedStoragePath('album'), false);
});

test('内部保留目录不可作为 storagePath 或访客路径，脏元数据拒绝启动', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);

  const reservedCreate = await api(ctx.base, '/api/admin/collections', {
    method: 'POST',
    token: admin,
    body: { title: '内部目录', storagePath: '.shiguang-parts' },
  });
  assert.equal(reservedCreate.status, 422);
  // 路径清洗器先于存储目录重叠检查拒绝内部保留名，统一归类为 INVALID_PATH。
  assert.equal(reservedCreate.json.code, 'INVALID_PATH');

  const collection = await createCollection(ctx, { title: '正常合集' }, admin);
  const guest = await guestToken(ctx, collection.slug);
  for (const relativePath of ['.shiguang-parts/evil.jpg', '.SHIGUANG-PARTS/evil.jpg']) {
    const bad = await api(ctx.base, '/api/uploads', {
      method: 'POST',
      token: guest,
      body: {
        name: 'evil.jpg',
        relativePath,
        size: 1,
        lastModified: 1,
        fingerprint: 'reserved-path',
      },
    });
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.code, 'INVALID_PATH');
  }

  const reservedUpdate = await api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH',
    token: admin,
    body: { storagePath: '.shiguang-parts' },
  });
  assert.equal(reservedUpdate.status, 422);
  assert.equal(reservedUpdate.json.code, 'INVALID_PATH');

  // 旧数据/手改元数据导致冲突时，启动必须失败而不是把内部目录当合集目录。
  const stored = ctx.app.store.getCollectionById(collection.id);
  stored.storagePath = '.shiguang-parts';
  await ctx.app.store.persist();
  await assert.rejects(() => ctx.restart(), /内部临时\/数据目录冲突/);
});
