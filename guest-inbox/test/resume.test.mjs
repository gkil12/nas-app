import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { appendChunk } from '../lib/chunks.mjs';
import {
  abortChunk,
  adminToken,
  api,
  completeUpload,
  createCollection,
  createUpload,
  delay,
  guestToken,
  patchChunk,
  sha256,
  startApp,
} from './helpers.mjs';

const CHUNK = 8 * 1024 * 1024;

test('首片复用已校验的临时文件，移除临时名后可继续追加', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const part = ctx.app.store.partPath('first');
  const temp = ctx.app.store.chunkTempPath();
  await fsp.writeFile(temp, 'abc');
  await assert.rejects(appendChunk(part, temp, 0, 4), /长度异常/);
  assert.equal(await appendChunk(part, temp, 0, 3), 3);
  assert.equal((await fsp.stat(temp)).nlink, 2);
  await fsp.unlink(temp);
  await fsp.writeFile(temp, 'def');
  assert.equal(await appendChunk(part, temp, 3, 3), 6);
  assert.equal(await fsp.readFile(part, 'utf8'), 'abcdef');
});

test('首片硬链接不可用时独占复制，遇到并发创建不覆盖目标', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const part = ctx.app.store.partPath('fallback');
  const temp = ctx.app.store.chunkTempPath();
  await fsp.writeFile(temp, 'abc');
  t.mock.method(fsp, 'link', async (_, target) => {
    if (target !== part) await fsp.writeFile(target, 'existing');
    throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
  });
  assert.equal(await appendChunk(part, temp, 0, 3), 3);
  assert.equal(await fsp.readFile(part, 'utf8'), 'abc');
  const raced = ctx.app.store.partPath('raced');
  await assert.rejects(appendChunk(raced, temp, 0, 3), { code: 'OFFSET_MISMATCH' });
  assert.equal(await fsp.readFile(raced, 'utf8'), 'existing');
});

test('服务重启后会话保留，已落盘分片可继续上传到完成', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());

  const collection = await createCollection(ctx, { title: '重启续传' });
  const guest = await guestToken(ctx, collection.slug);

  const data = Buffer.alloc(9 * 1024 * 1024);
  for (let i = 0; i < data.length; i += 4096) data[i] = i % 251;

  const upload = await createUpload(ctx, guest, {
    name: 'video.mov',
    relativePath: '原片/video.mov',
    size: data.length,
    lastModified: 1700000000000,
    fingerprint: sha256(data),
  });

  const first = await patchChunk(ctx, guest, upload.id, 0, data.subarray(0, CHUNK));
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.upload.offset, CHUNK);
  assert.equal(first.json.upload.status, 'uploading');

  await ctx.restart();

  // 访客令牌持久化，重启后仍能恢复上传列表与偏移。
  const session = await api(ctx.base, '/api/session', { token: guest });
  assert.equal(session.status, 200);
  assert.equal(session.json.uploads.length, 1);
  assert.equal(session.json.uploads[0].id, upload.id);
  assert.equal(session.json.uploads[0].offset, CHUNK);

  const admin = await adminToken(ctx);
  const listed = await api(ctx.base, '/api/admin/collections', { token: admin });
  const current = listed.json.collections.find((c) => c.id === collection.id);
  assert.equal(current.uploadingCount, 1);
  assert.equal(current.totalBytes, 0);

  const second = await patchChunk(ctx, guest, upload.id, CHUNK, data.subarray(CHUNK));
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.upload.offset, data.length);

  const done = await completeUpload(ctx, guest, upload.id);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.upload.status, 'complete');

  const final = path.join(ctx.root, 'files', ...collection.storagePath.split('/'), '原片', 'video.mov');
  assert.deepEqual(await fsp.readFile(final), data);
});

test('请求体中途断开：不推进 offset、不留下临时分片', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const collection = await createCollection(ctx, { title: '断点安全' });
  const guest = await guestToken(ctx, collection.slug);
  const data = Buffer.from('0123456789'.repeat(100));
  const upload = await createUpload(ctx, guest, {
    name: 'photo.jpg', relativePath: 'photo.jpg', size: data.length,
    lastModified: 1, fingerprint: sha256(data),
  });

  // 声明 500 字节，只发 10 字节后断开。
  await abortChunk(ctx, guest, upload.id, 0, 500, data.subarray(0, 10), sha256(data.subarray(0, 500)));
  await delay(250);

  const state = await api(ctx.base, `/api/uploads/${upload.id}`, { token: guest });
  assert.equal(state.status, 200);
  assert.equal(state.json.upload.offset, 0);

  const tmpEntries = await fsp.readdir(path.join(ctx.root, 'data', 'tmp'));
  assert.deepEqual(tmpEntries.filter((name) => name.startsWith('chunk-')), []);

  // 正常分片仍可从头开始。
  const good = await patchChunk(ctx, guest, upload.id, 0, data);
  assert.equal(good.status, 200, good.text);
  assert.equal(good.json.upload.offset, data.length);

  // 声明超过剩余长度时直接 413，不读入内存。
  const second = await createUpload(ctx, guest, {
    name: 'big.bin', relativePath: 'big.bin', size: CHUNK * 2,
    lastModified: 1, fingerprint: 'fp-big-chunk',
  });
  const tooLarge = await patchChunk(
    ctx, guest, second.id, 0, Buffer.alloc(CHUNK + 1),
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.json.code, 'CHUNK_TOO_LARGE');
  const after = await api(ctx.base, `/api/uploads/${second.id}`, { token: guest });
  assert.equal(after.json.upload.offset, 0);
});

test('重启时丢弃未确认分片并清理孤儿临时文件', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const collection = await createCollection(ctx, { title: '恢复测试' });
  const guest = await guestToken(ctx, collection.slug);
  const data = Buffer.from('abcdefghij');
  const upload = await createUpload(ctx, guest, {
    name: 'r.bin', relativePath: 'r.bin', size: 20,
    lastModified: 1, fingerprint: 'fp-recover',
  });

  // 模拟崩溃窗口：分片已写入 10 字节，但 offset 从未持久化（客户端也未收到确认）。
  // 重启后必须回退到已确认的 0，而不是相信未确认的磁盘字节。
  await fsp.writeFile(path.join(ctx.root, 'data', 'tmp', `part-${upload.id}`), data.subarray(0, 10));
  await fsp.writeFile(path.join(ctx.root, 'data', 'tmp', 'chunk-orphan.tmp'), 'orphan');

  await ctx.restart();

  const info = await api(ctx.base, `/api/uploads/${upload.id}`, { token: guest });
  assert.equal(info.status, 200);
  assert.equal(info.json.upload.offset, 0);
  const partSize = await fsp.stat(path.join(ctx.root, 'data', 'tmp', `part-${upload.id}`)).then((s) => s.size);
  assert.equal(partSize, 0);
  assert.equal(await fsp.readdir(path.join(ctx.root, 'data', 'tmp')).then(
    (names) => names.includes('chunk-orphan.tmp'),
  ), false);

  const second = await patchChunk(ctx, guest, upload.id, 0, data.subarray(0, 10));
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.upload.offset, 10);
});
