import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, GIB } from '../lib/config.mjs';
import { Security } from '../lib/security.mjs';
import { api, adminToken, createCollection, createUpload, guestToken, patchChunk, completeUpload, sha256, startApp } from './helpers.mjs';

const file = (name, size = 0) => ({ name, size, relativePath: name, fingerprint: `fp-${name}`, lastModified: 1 });
const post = (ctx, token, body) => api(ctx.base, '/api/uploads', { method: 'POST', token, body });
const patch = (ctx, admin, c, body) => api(ctx.base, `/api/admin/collections/${c.id}`, { method: 'PATCH', token: admin, body });
const revoke = (ctx, admin, c) => api(ctx.base, `/api/admin/collections/${c.id}/revoke-sessions`, { method: 'POST', token: admin });
const cleanup = (ctx, admin, dryRun) => api(ctx.base, '/api/admin/maintenance/cleanup', { method: 'POST', token: admin, body: { dryRun } });

async function setup(t, overrides = {}, fields = {}) {
  const ctx = await startApp(overrides); t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const c = await createCollection(ctx, fields, admin);
  const guest = await guestToken(ctx, c.slug, fields.accessCode ? { code: fields.accessCode } : {});
  return { ctx, admin, c, guest };
}

test('admission counts archived and pending records without sorting a collection listing', () => {
  const uploads = [
    { collectionId: 'a', size: 0, status: 'complete', archivedAt: '2026-01-01' },
    { collectionId: 'a', size: 1, status: 'uploading', offset: 0 },
    { collectionId: 'b', size: 1, status: 'complete' },
  ];
  const security = new Security({ store: { state: { uploads } }, config: loadConfig({ env: {} }) });
  security.assertAdmission({ id: 'a', maxFiles: 3 }, 1);
  assert.throws(() => security.assertAdmission({ id: 'a', maxFiles: 2 }, 1), { code: 'FILE_COUNT_EXCEEDED' });
});

test('security config validates safe integers and enables conservative defaults', () => {
  const c = loadConfig({ env: {} });
  assert.equal(c.maxTotalUploadBytes, 500 * GIB);
  assert.equal(c.minFreeBytes, 20 * GIB);
  assert.equal(c.maxUploadRecords, 50000);
  assert.equal(c.incompleteUploadTtlMs, 7 * 24 * 3600000);
  assert.throws(() => loadConfig({ env: { MAX_TOTAL_UPLOAD_BYTES: '9007199254740992' } }));
  assert.throws(() => loadConfig({ env: { MIN_FREE_BYTES: '-1' } }));
  assert.throws(() => loadConfig({ env: { INCOMPLETE_UPLOAD_TTL_HOURS: '0' } }));
});

test('file count includes zero byte/completed tasks and cannot be reset by a new guest or restart', async t => {
  const { ctx, admin, c, guest } = await setup(t, {}, { maxFiles: 2 });
  const u = await createUpload(ctx, guest, file('zero.txt'));
  assert.equal((await completeUpload(ctx, guest, u.id)).status, 200);
  const guest2 = await guestToken(ctx, c.slug);
  const pending = await createUpload(ctx, guest2, file('pending.txt', 1));
  assert.equal((await post(ctx, guest2, file('extra.txt'))).json.code, 'FILE_COUNT_EXCEEDED');
  assert.equal((await patch(ctx, admin, c, { maxFiles: 1 })).status, 409);
  assert.equal((await patch(ctx, admin, c, { maxFiles: 100001 })).status, 422);
  await ctx.restart();
  assert.equal((await post(ctx, guest, file('after.txt'))).json.code, 'FILE_COUNT_EXCEEDED');
  assert.equal((await api(ctx.base, `/api/uploads/${pending.id}`, { method: 'DELETE', token: guest2 })).status, 200);
  assert.equal((await post(ctx, guest, file('replacement.txt'))).status, 201);
});

test('global declared size quota is atomic across concurrent invites and all unfinished tasks', async t => {
  const { ctx, admin, c, guest } = await setup(t, { maxTotalUploadBytes: 10 });
  const c2 = await createCollection(ctx, {}, admin);
  const g2 = await guestToken(ctx, c2.slug);
  const results = await Promise.all([post(ctx, guest, file('a.txt', 6)), post(ctx, g2, file('b.txt', 6))]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 507]);
  assert.equal(results.find(r => r.status === 507).json.code, 'GLOBAL_QUOTA_EXCEEDED');
  const report = await api(ctx.base, '/api/admin/security', { token: admin });
  assert.equal(report.json.usage.usedBytes, 6);
  assert.equal(report.json.usage.recordCount, 1);
  const winner = results[0].status === 201 ? guest : g2;
  const upload = results.find(r => r.status === 201).json.upload;
  assert.equal((await patchChunk(ctx, winner, upload.id, 0, Buffer.from('123456'))).status, 200);
  assert.equal((await completeUpload(ctx, winner, upload.id)).status, 200);
  assert.equal((await post(ctx, guest, file('too-big.txt', 5))).status, 507);
  assert.equal((await api(ctx.base, '/api/admin/security', { token: guest })).status, 401);
  assert.equal((await api(ctx.base, '/api/admin/security')).status, 401);
});

test('global task count includes zero size and lowered config keeps originals readable', async t => {
  const { ctx, admin, c, guest } = await setup(t, { maxUploadRecords: 1 });
  const first = await createUpload(ctx, guest, file('original.txt'));
  await completeUpload(ctx, guest, first.id);
  const other = await createCollection(ctx, {}, admin);
  const g2 = await guestToken(ctx, other.slug);
  assert.equal((await post(ctx, g2, file('other.txt'))).json.code, 'GLOBAL_FILE_COUNT_EXCEEDED');
  await ctx.restart();
  assert.equal((await api(ctx.base, `/api/uploads/${first.id}`, { token: guest })).json.upload.status, 'complete');
  assert.equal(await fsp.readFile(path.join(ctx.app.config.uploadDir, c.storagePath, 'original.txt'), 'utf8'), '');
});

test('concurrent duplicate creates share one record and one quota reservation', async t => {
  const { ctx, guest } = await setup(t, {}, { maxFiles: 1 });
  const results = await Promise.all([post(ctx, guest, file('same.txt', 4)), post(ctx, guest, file('same.txt', 4))]);
  assert.ok(results.every(r => r.status === 201 || r.status === 200));
  assert.equal(results[0].json.upload.id, results[1].json.upload.id);
  assert.equal(ctx.app.store.state.uploads.length, 1);
});

test('actual path basename must match name and its extension is checked again at completion', async t => {
  const { ctx, admin, c, guest } = await setup(t, {}, { acceptedExtensions: ['jpg'] });
  assert.equal((await post(ctx, guest, { ...file('safe.jpg'), relativePath: 'dir/evil.exe' })).json.code, 'FILE_NAME_MISMATCH');
  assert.equal((await post(ctx, guest, file('evil.exe'))).json.code, 'EXTENSION_NOT_ALLOWED');
  const u = await createUpload(ctx, guest, { ...file('photo.jpg'), relativePath: 'dir/photo.jpg' });
  await patch(ctx, admin, c, { acceptedExtensions: ['png'] });
  assert.equal((await completeUpload(ctx, guest, u.id)).json.code, 'EXTENSION_NOT_ALLOWED');
  assert.equal(ctx.app.store.getUpload(u.id).status, 'ready');
});

test('successful sessions and tasks do not reset abuse counters; XFF does not bypass socket IP', async t => {
  const { ctx, c, guest } = await setup(t, { sessionPerIp: 2, uploadPerIp: 2 });
  assert.equal((await api(ctx.base, `/api/public/collections/${c.slug}/session`, { method: 'POST', body: {} })).status, 200);
  const blocked = await api(ctx.base, `/api/public/collections/${c.slug}/session`, { method: 'POST', body: {}, headers: { 'x-forwarded-for': '1.2.3.4' } });
  assert.equal(blocked.status, 429); assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await post(ctx, guest, file('1.txt'))).status, 201);
  assert.equal((await post(ctx, guest, file('2.txt'))).status, 201);
  const tasks = await api(ctx.base, '/api/uploads', { method: 'POST', token: guest, body: file('3.txt'), headers: { 'x-forwarded-for': '9.8.7.6' } });
  assert.equal(tasks.status, 429); assert.ok(tasks.headers.get('retry-after'));
});

test('invitation rate and global live session bound apply independently of credentials', async t => {
  const { ctx, c, guest } = await setup(t, { sessionPerCollection: 1, uploadPerCollection: 1 });
  assert.equal((await api(ctx.base, `/api/public/collections/${c.slug}/session`, { method: 'POST', body: {} })).status, 429);
  assert.equal((await post(ctx, guest, file('one.txt'))).status, 201);
  assert.equal((await post(ctx, guest, file('two.txt'))).status, 429);
  const bounded = await startApp({ maxGuestSessions: 1 }); t.after(() => bounded.stop());
  const first = await createCollection(bounded); await guestToken(bounded, first.slug);
  const second = await createCollection(bounded);
  assert.equal((await api(bounded.base, `/api/public/collections/${second.slug}/session`, { method: 'POST', body: {} })).status, 429);
});

test('access code update and explicit revoke invalidate old tokens durably without deleting files', async t => {
  const { ctx, admin, c, guest } = await setup(t, {}, { accessCode: 'old-code' });
  const u = await createUpload(ctx, guest, file('keep.txt'));
  await completeUpload(ctx, guest, u.id);
  assert.equal((await patch(ctx, admin, c, { accessCode: 'new-code' })).status, 200);
  assert.equal((await api(ctx.base, '/api/session', { token: guest })).status, 401);
  await ctx.restart();
  assert.equal((await api(ctx.base, '/api/session', { token: guest })).status, 401);
  const fresh = await guestToken(ctx, c.slug, { code: 'new-code' });
  assert.equal((await revoke(ctx, admin, c)).json.revokedCount, 1);
  assert.equal((await post(ctx, fresh, file('rejected.txt'))).status, 401);
  assert.equal(await fsp.readFile(path.join(ctx.app.config.uploadDir, c.storagePath, 'keep.txt'), 'utf8'), '');
});

test('disk unknown fails closed, pending sizes reserve physical space and concurrent leases preserve reserve', async t => {
  const { ctx, guest } = await setup(t, { minFreeBytes: 100 });
  const store = ctx.app.store;
  store.storageInfo = store.tempStorageInfo = async () => ({ available: false, freeBytes: null });
  assert.equal((await post(ctx, guest, file('unknown.txt', 1))).json.code, 'DISK_STATUS_UNKNOWN');
  store.isSameVolume = async () => true;
  store.storageInfo = store.tempStorageInfo = async () => ({ available: true, freeBytes: 120 });
  assert.equal((await post(ctx, guest, file('reserved.txt', 15))).status, 201);
  assert.equal((await post(ctx, guest, file('overflow.txt', 6))).json.code, 'DISK_RESERVE');
  const release = await ctx.app.security.acquireWrite('lease', { tmp: 3 });
  await assert.rejects(ctx.app.security.acquireWrite('lease', { tmp: 3 }), { code: 'DISK_RESERVE' });
  release();
  const release2 = await ctx.app.security.acquireWrite('lease', { tmp: 3 }); release2();
});

test('bounded concurrent write leases are released and block real chunk admission', async t => {
  const { ctx, c, guest } = await setup(t, { maxConcurrentWrites: 2, maxCollectionWrites: 1 });
  const u = await createUpload(ctx, guest, file('chunk.txt', 1));
  const release = await ctx.app.security.acquireWrite(c.id);
  assert.equal((await patchChunk(ctx, guest, u.id, 0, Buffer.from('x'))).status, 429);
  assert.equal(ctx.app.locks.isHeld(`upload:${u.id}`), false);
  release();
  assert.equal((await patchChunk(ctx, guest, u.id, 0, Buffer.from('x'))).status, 200);
  assert.equal(ctx.app.security.leases.size, 0);
  const a = await ctx.app.security.acquireWrite('a'); const b = await ctx.app.security.acquireWrite('b');
  await assert.rejects(ctx.app.security.acquireWrite('c'), { status: 429 }); a(); b();
});

function slowChunk(ctx, guest, id, data) {
  let ready;
  const admitted = new Promise(resolve => ready = resolve);
  let end;
  const result = new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: ctx.port, path: `/api/uploads/${id}`, method: 'PATCH', headers: {
      authorization: `Bearer ${guest}`, 'content-length': data.length, 'upload-offset': '0', 'x-chunk-sha256': sha256(data),
    } }, res => { let body = ''; res.on('data', c => body += c); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) })); });
    req.on('error', reject); req.write(data.subarray(0, 1)); end = () => req.end(data.subarray(1));
    const check = () => { if (ctx.app.security.leases.size) ready(); else setTimeout(check, 2); }; check();
  });
  return { admitted, result, end: () => end() };
}

for (const action of ['revoke', 'close']) test(`${action} during streaming rejects the previously admitted chunk before append`, async t => {
  const { ctx, admin, c, guest } = await setup(t);
  const u = await createUpload(ctx, guest, file('slow.txt', 4));
  const request = slowChunk(ctx, guest, u.id, Buffer.from('test'));
  await request.admitted;
  if (action === 'revoke') await revoke(ctx, admin, c); else await patch(ctx, admin, c, { status: 'closed' });
  request.end();
  assert.equal((await request.result).status, action === 'revoke' ? 401 : 403);
  assert.equal(ctx.app.store.getUpload(u.id).offset, 0);
  assert.equal(ctx.app.security.leases.size, 0);
});

test('revocation between accepted completion and final write prevents completion', async t => {
  const { ctx, admin, c, guest } = await setup(t);
  const u = await createUpload(ctx, guest, file('before.txt'));
  let entered, resume; const atGate = new Promise(r => entered = r); const gate = new Promise(r => resume = r);
  const original = ctx.app.security.acquireWrite.bind(ctx.app.security);
  ctx.app.security.acquireWrite = async (...args) => { const release = await original(...args); entered(); await gate; return release; };
  const finish = completeUpload(ctx, guest, u.id);
  await atGate; await revoke(ctx, admin, c); resume();
  assert.equal((await finish).status, 401);
  assert.equal(ctx.app.store.getUpload(u.id).status, 'ready');
  assert.equal(ctx.app.security.leases.size, 0);
});

test('cleanup preview and execution only reclaim stale known unlocked unfinished parts', async t => {
  const { ctx, admin, c, guest } = await setup(t, { incompleteUploadTtlHours: 1 });
  const done = await createUpload(ctx, guest, file('complete.txt')); await completeUpload(ctx, guest, done.id);
  const stale = await createUpload(ctx, guest, file('stale.txt', 4)); await patchChunk(ctx, guest, stale.id, 0, Buffer.from('data'));
  const active = await createUpload(ctx, guest, file('active.txt', 2));
  const finalizing = await createUpload(ctx, guest, file('finalizing.txt', 2));
  for (const u of ctx.app.store.state.uploads) u.updatedAt = new Date(Date.now() - 2 * 3600000).toISOString();
  ctx.app.store.getUpload(finalizing.id).status = 'finalizing';
  ctx.app.store.getUpload(finalizing.id).finalizing = { protected: true };
  const release = ctx.app.locks.tryAcquire(`upload:${active.id}`);
  const unknown = path.join(ctx.app.config.tmpDir, 'part-unrelated'); await fsp.writeFile(unknown, 'leave alone');
  assert.equal((await cleanup(ctx, guest, false)).status, 401);
  const preview = await cleanup(ctx, admin, true);
  assert.equal(preview.json.eligibleCount, 1); assert.equal(preview.json.eligibleBytes, 4);
  assert.equal(ctx.app.store.getUpload(stale.id).offset, 4);
  const applied = await cleanup(ctx, admin, false);
  assert.equal(applied.json.removedCount, 1); assert.equal(applied.json.reclaimedBytes, 4);
  assert.equal(ctx.app.store.getUpload(stale.id), null);
  assert.ok(ctx.app.store.getUpload(active.id)); assert.ok(ctx.app.store.getUpload(finalizing.id));
  assert.equal(await fsp.readFile(unknown, 'utf8'), 'leave alone');
  assert.equal(await fsp.readFile(path.join(ctx.app.config.uploadDir, c.storagePath, 'complete.txt'), 'utf8'), '');
  release();
});

test('cleanup timer reclaims expired parts and shuts down with the server', async t => {
  const { ctx, guest } = await setup(t, { incompleteUploadTtlHours: 1, cleanupIntervalMs: 100 });
  const u = await createUpload(ctx, guest, file('timer.txt', 1));
  ctx.app.store.getUpload(u.id).updatedAt = new Date(Date.now() - 7200000).toISOString();
  for (let i = 0; i < 50 && ctx.app.store.getUpload(u.id); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(ctx.app.store.getUpload(u.id), null);
  assert.equal(ctx.app.security.lastCleanup.dryRun, false);
});

function gate() {
  let release, enter;
  return { wait: new Promise(r => release = r), entered: new Promise(r => enter = r),
    release: () => release(), enter: () => enter() };
}

test('revoke while a session request body is pending prevents stale credential issuance', async t => {
  const { ctx, admin, c } = await setup(t);
  const g = gate();
  const original = ctx.app.security.checkRate.bind(ctx.app.security);
  ctx.app.security.checkRate = (...args) => { original(...args); if (args[0] === 'session') g.enter(); };
  let end;
  const response = new Promise((resolve, reject) => {
    const req = http.request({ host:'127.0.0.1', port:ctx.port, method:'POST',
      path:`/api/public/collections/${c.slug}/session`, headers:{ 'content-type':'application/json', 'content-length':2 } }, res => {
      let body=''; res.on('data', data => body+=data); res.on('end', () => resolve({ status:res.statusCode, body:JSON.parse(body) }));
    });
    req.on('error',reject); req.write('{'); end=() => req.end('}');
  });
  await g.entered;
  await revoke(ctx,admin,c);
  end();
  assert.equal((await response).status,401);
  assert.equal(ctx.app.store.state.sessions.filter(s => s.kind === 'guest').length,0);
});

test('revocation during slow cross-volume completion prevents final publication', async t => {
  const { ctx, admin, c, guest } = await setup(t);
  const u = await createUpload(ctx,guest,file('cross-volume.txt',4));
  await patchChunk(ctx,guest,u.id,0,Buffer.from('data'));
  const dest = path.join(ctx.app.config.uploadDir,c.storagePath);
  const g=gate(), link=fsp.link, statfs=fsp.statfs;
  t.after(() => { fsp.link=link; fsp.statfs=statfs; g.release(); });
  fsp.link = async (source,...rest) => {
    if (source === ctx.app.store.partPath(u.id)) throw Object.assign(new Error('forced cross-volume'), { code:'EXDEV' });
    return link(source,...rest);
  };
  fsp.statfs = async (location,...rest) => {
    if (String(location) === dest) { g.enter(); await g.wait; }
    return statfs(location,...rest);
  };
  const finish = completeUpload(ctx,guest,u.id);
  await g.entered;
  assert.equal((await revoke(ctx,admin,c)).status,200);
  g.release();
  assert.equal((await finish).status,401);
  assert.equal(ctx.app.store.getUpload(u.id).status,'ready');
  assert.equal(ctx.app.store.getUpload(u.id).finalizing,null);
  assert.equal(await fsp.readFile(ctx.app.store.partPath(u.id),'utf8'),'data');
  assert.deepEqual(await fsp.readdir(dest),[]);
});

test('a persistence failure after publication does not trigger a second copy or lose recovery identity', async t => {
  const { ctx, c, guest } = await setup(t);
  const u=await createUpload(ctx,guest,file('durable.txt',4));
  await patchChunk(ctx,guest,u.id,0,Buffer.from('data'));
  const original=ctx.app.store.persist.bind(ctx.app.store);
  let failed=false;
  ctx.app.store.persist=async () => {
    if (!failed && ctx.app.store.getUpload(u.id).status === 'complete') {
      failed=true; throw Object.assign(new Error('simulated metadata denial'),{ code:'EACCES' });
    }
    return original();
  };
  assert.equal((await completeUpload(ctx,guest,u.id)).status,500);
  assert.deepEqual(await fsp.readdir(path.join(ctx.app.config.uploadDir,c.storagePath)),['durable.txt']);
  await ctx.restart();
  assert.equal(ctx.app.store.getUpload(u.id).status,'complete');
  assert.equal(await fsp.readFile(path.join(ctx.app.config.uploadDir,c.storagePath,'durable.txt'),'utf8'),'data');
});
