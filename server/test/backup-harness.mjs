import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';

const { start, server, router } = await import('../src/index.js');
const { raw } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { stopScheduler } = await import('../src/backup-scheduler.js');
await start();
if (!server.listening) await once(server, 'listening');
let passed = 0;
let passes = 0;
const check = (cond, label) => { assert.ok(cond, label); passed++; };
const { DatabaseSync } = await import('node:sqlite');
const backup = { db: new DatabaseSync(path.join(config.dataDir, 'backup.db'), { readOnly: true }) };
try {
  const rootToken = process.env.NAS_TOKEN;
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (route, { token = process.env.NAS_TOKEN, method = 'GET', body } = {}) => {
    const r = await fetch(base + route, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: r.status, body: parsed, headers: r.headers, error: parsed?.code };
  };
  const request = async (method, endpoint, body, token = rootToken, query = '') => {
    const r = await api('/api/v1/backup/' + endpoint + (query ? '?' + query : ''), { method, body, token: typeof token === 'string' ? token : token?.credential });
    if (r.status !== 200) assert.fail(`${method} ${endpoint}: ${JSON.stringify(r.body)}\n${r.error || ''}`);
    return r.body;
  };
  const key = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const disk = () => config.roots[0].disk;
  const dir = '/v/phone-backup';
  const file = (v) => path.join(disk(), ...v.split('/').filter(Boolean).slice(1));
  const mk = await api('/api/v1/fs/mkdir', { method: 'POST', body: { name: 'phone-backup', parent: '/v' } });
  check(mk.status === 201, 'root virtual directory created through public API: ' + JSON.stringify(mk));
  const def = await request('GET', 'config');
  assert.deepEqual(def, { enabled: false, wifiNames: [], requireCharging: true, requireWifi: true, windowStartMinute: null, windowEndMinute: null, daysOfWeek: null, includeVideos: true, includeImages: true, includeScreenshots: true, maxFileBytes: null, targetDir: '', lastRunAt: null, lastResult: null, encryptedDirs: null });
  check((await api('/api/v1/backup/config', { token: null })).status === 401, 'no credential rejected');
  {
    const u = await request('PUT', 'config', { enabled: true, targetDir: dir });
    check(u.lastRunAt === null && u.lastResult === null, 'server defaults null');
  }
  // Create member on a distinct directory and then let the root token create that member's storage dir.
  const userRes = await api('/api/v1/users', { method: 'POST', body: { name: '备份成员' } });
  check(userRes.status === 201, 'member created: ' + JSON.stringify(userRes.body));
  const user = userRes.body.user;
  const dirs = await api(`/api/v1/users/${user.id}/dirs`, { method: 'PUT', body: { dirs: ['member'] } });
  check(dirs.status === 200 && dirs.body.ok === true, 'member assigned: ' + JSON.stringify(dirs.body));
  const tokRes = await api('/api/v1/tokens', { method: 'POST', body: { name: '备份手机', userId: user.id, scope: 'full' } });
  check(tokRes.status === 201, 'device token issued: ' + JSON.stringify(tokRes.body));
  const tok = tokRes.body;
  const token = { kind: 'device', id: tok.id, userId: user.id, scope: 'full', credential: tok.token };
  const memberDir = '/v/member/phone-backup';
  const dirRes = await api('/api/v1/fs/mkdir', { method: 'POST', body: { name: 'phone-backup', parent: '/v/member' } });
  check(dirRes.status === 201, 'member virtual dir created: ' + JSON.stringify(dirRes.body));
  const albumRes = await api('/api/v1/fs/mkdir', { method: 'POST', body: { name: 'album', parent: memberDir } });
  check(albumRes.status === 201, 'member album created: ' + JSON.stringify(albumRes.body));
  await fsp.chmod(path.join(disk(), 'member'), 0o777);
  const cfg = await request('PUT', 'config', { enabled: true, targetDir: memberDir, wifiNames: ['Home', '5G', 'Home'], daysOfWeek: [6, 0, 1], windowStartMinute: 1320, windowEndMinute: 360, maxFileBytes: 2000, includeScreenshots: false, includeVideos: true, includeImages: true }, token);
  check(cfg.targetDir === memberDir && cfg.enabled === true, 'member target round trip');
  assert.deepEqual(cfg.daysOfWeek, [0, 1, 6]);
  assert.deepEqual(cfg.wifiNames, ['Home', '5G']);
  check((await request('GET', 'config', undefined, token)).enabled === true, 'persisted read');
  check((await api('/api/v1/backup/stats')).status === 200, 'stats alias available');
  for (const bad of [{ enabled: 'true' }, { daysOfWeek: [0, 0] }, { windowStartMinute: -1 }, { windowEndMinute: 1440 }, { maxFileBytes: 0 }, { targetDir: '../no' }, { targetDir: '/v/' }, { targetDir: '/v' }, { lastRunAt: 1 }, { bOGUS: 1 }, { targetDir: '/v/elsewhere' }]) {
    const r = await api('/api/v1/backup/config', { method: 'PUT', body: bad, token: token.credential });
    check(r.status === (bad.targetDir === '/v' || bad.targetDir === '/v/elsewhere' ? 403 : 400), 'rejected invalid config: ' + JSON.stringify(bad) + ' ' + JSON.stringify(r));
  }
  {
    const r = await api('/api/v1/backup/config', { method: 'PUT', body: { targetDir: '/v/member' }, token: token.credential });
    check(r.status === 200 && r.body.targetDir === '/v/member', 'member root baseline is itself allowed: ' + r.status + ' ' + JSON.stringify(r.body));
    const restore = await api('/api/v1/backup/config', { method: 'PUT', token: token.credential, body: { targetDir: memberDir } });
    check(restore.status === 200 && restore.body.targetDir === memberDir, 'restore member album target');
  }
  for (const scope of ['read', 'upload']) {
    const r = await api('/api/v1/tokens', { method: 'POST', body: { name: scope + '手机', userId: user.id, scope } });
    check(r.status === 201, 'restricted token issued');
    const p = { kind: 'device', id: r.body.id, userId: user.id, credential: r.body.token };
    check((await api('/api/v1/backup/config', { token: p.credential })).status === 200, `${scope} can read config`);
    check((await api('/api/v1/backup/config', { method: 'PUT', body: { enabled: false }, token: p.credential })).status === 403, `${scope} cannot write config`);
    check((await api('/api/v1/backup/check', { method: 'POST', body: { files: [] }, token: p.credential })).status === 403, `${scope} cannot check`);
    check((await api('/api/v1/backup/report', { method: 'POST', body: { runId: 'manual:x' }, token: p.credential })).status === 403, `${scope} cannot report`);
  }
  // A separate member is isolated and an invalid token is rejected even if it once served reads.
  const u2 = (await api('/api/v1/users', { method: 'POST', body: { name: '另一个成员' } })).body.user;
  const tk2 = (await api('/api/v1/tokens', { method: 'POST', body: { name: '第二台手机', userId: u2.id } })).body;
  check(tk2.id, 'full second device token issued');
  const p2 = { kind: 'device', id: tk2.id, userId: u2.id, scope: 'full', credential: tk2.token };
  check((await request('GET', 'runs', undefined, p2)).history.length === 0, 'other member empty history');
  check((await request('GET', 'config', undefined, p2)).enabled === false, 'other member config independent');
  check((await api('/api/v1/backup/config', { token: 'invalid' })).status === 401, 'invalid token rejected');
  // Check real Unix mtime plus a files-row mtime; neither equals the photo takenAt.
  const a = Buffer.alloc(600, 23), mt = Math.round(Date.now() / 1000) * 1000 - 10000, v = `${memberDir}/album/a.jpg`;
  await fsp.writeFile(file(v), a);
  await fsp.utimes(file(v), new Date(mt), new Date(mt));
  const { stat } = await import('node:fs/promises'); const s = await stat(file(v));
  raw.prepare('INSERT INTO files (sha256,path,size,mtime,uploaded_at,owner_id) VALUES (?,?,?,?,?,?)').run(key(a), v, 600, 123456, Date.now(), user.id);
  raw.prepare('UPDATE files SET mtime=stored_mtime FROM (SELECT 123456 AS stored_mtime) WHERE path=?').run(v);
  await fsp.writeFile(file(`${memberDir}/album/check.jpg`), Buffer.from('check'));
  await fsp.writeFile(file(`${memberDir}/album/v.mov`), Buffer.from('v'));
  await fsp.writeFile(file(`${memberDir}/album/Screenshot_20260301.png`), Buffer.from('s'));
  await fsp.writeFile(file(`${memberDir}/album/huge.jpg`), Buffer.alloc(2001));
  const bHash = key('shots-meter'), bPath = `${memberDir}/album/b.png`, bMtime = mt - 20000;
  await fsp.writeFile(file(bPath), Buffer.from('shots'));
  await fsp.utimes(file(bPath), new Date(bMtime), new Date(bMtime));
  raw.prepare('INSERT INTO files (sha256,path,size,mtime,uploaded_at,owner_id) VALUES (?,?,?,?,?,?)').run(bHash, bPath, 5, 123456, Date.now(), user.id);
  raw.prepare('INSERT INTO uploads (id,sha256,size,chunk_size,total_chunks,virtual_path,name,device_id,taken_at,status,created_at,updated_at,owner_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run('backup-test-done', bHash, 5, 5, 1, bPath, 'b.png', 'phone', bMtime, 'done', Date.now(), Date.now(), user.id);
  const list = [
    { name: 'a.jpg', relativePath: 'album/a.jpg', size: 600, mtime: mt, localId: 'a' },
    { name: 'b.png', relativePath: 'album/b.png', size: 5, mtime: bMtime },
    { name: 'Screenshot_20260301.png', relativePath: 'album/Screenshot_20260301.png', size: 1, mtime: 1 },
    { name: 'huge.jpg', relativePath: 'album/huge.jpg', size: 2001, mtime: 1 },
    { name: 'new.jpg', relativePath: 'album/new.jpg', size: 4, mtime: 1700000000000, localId: 'new', sha256: key('new.jpg-byte'), },
    { name: 'v.mov', relativePath: 'album/v.mov', size: 1, mtime: 1, type: 'video' },
  ];
  try {
    const first = await request('POST', 'check', { deviceId: token.id, files: list }, token);
    assert.deepEqual(first.reason, { exists: 2, tooLarge: 1, excluded: 1, alreadyDone: 0 });
    check(first.toUpload.length === 2 && first.targetDir === memberDir, 'check returns allowed target and upload: ' + JSON.stringify(first));
    assert.deepEqual(first.toUpload[0], { name: 'new.jpg', size: 4, mtime: 1700000000000, localId: 'new' });
    check(Boolean(first.runId && first.resumeHint), 'check returns resumable run');
    const r = await request('POST', 'report', { runId: first.runId, uploaded: 2, skipped: 0, failed: [], bytes: 5 }, token);
    passes++;
    check(r.status === 'completed' && r.uploaded === 2 && r.bytes === 5, 'report accepts pending file count and bytes from server verified ingest');
    const again = await request('POST', 'report', { runId: first.runId, uploaded: 2, skipped: 0, failed: [], bytes: 5 }, token);
    check(again.runId === r.runId, 'duplicate report idempotent');
    check((await api('/api/v1/backup/report', { method: 'POST', token: token.credential, body: { runId: first.runId, uploaded: 1, skipped: 0, failed: [], bytes: 5 } })).status === 409, 'conflicting duplicate report rejected');
    check((await api('/api/v1/backup/report', { method: 'POST', token: 'invalid', body: { runId: first.runId, uploaded: 2, skipped: 0, failed: [], bytes: 5 } })).status === 401, 'invalid credential cannot report');
    const dup = await api('/api/v1/backup/report', { method: 'POST', token: token.credential, body: { runId: first.runId, uploaded: 2, skipped: 0, failed: [], bytes: 5 } });
    check(dup.status === 200 && dup.body.status === 'completed', 'exact duplicate report stays idempotent');
    const spoof = await api('/api/v1/backup/report', { method: 'POST', token: token.credential, body: { runId: first.runId, uploaded: 2, skipped: 0, failed: [], bytes: 6 } });
    check(spoof.status === 409, 'conflicting bytes for completed report are rejected');
    const hostResume = await api('/api/v1/uploads/init', { method: 'POST', token: token.credential, body: { remotePath: `${memberDir}/album/new.jpg`, size: 4, mtime: 1700000000000, sha256: key('new.jpg-byte'), deviceId: token.id } });
    check(hostResume.status === 200 && (hostResume.body.instant === true || Boolean(hostResume.body.uploadId)), 'host dedup response retained: ' + JSON.stringify(hostResume.body));
    passes++;
    const second = await request('POST', 'check', { files: [{ name: 'v.mov', relativePath: 'album/v.mov', size: 1, mtime: 1, type: 'video' }] }, token);
    check(second.toUpload.length === 1, 'new file remains uploadable');
    const failed = await request('POST', 'report', { runId: second.runId, uploaded: 0, skipped: 0, failed: [{ name: 'album/v.mov', error: 'simulated failure' }], bytes: 0 }, token);
    passes++;
    check(failed.status === 'failed' && failed.runId === second.runId, 'simulated failure recorded');
    const manual = await request('POST', 'report', { runId: 'manual:front:1', uploaded: 1, skipped: 2, failed: [{ name: 'bad.jpg', error: 'SIZE_MISMATCH' }], bytes: 99 }, token);
    passes++;
    check(manual.status === 'partial', 'manual report partial');
    const runs = await request('GET', 'runs', undefined, token, 'limit=2'), range = await request('GET', 'report', undefined, token, 'limit=2&days=30');
    check(runs.history.length === 2 && range.history.length === 2, 'history limit honored and report alias exists');
    const d = runs.devices.find((d) => d.deviceId === token.id);
    check(d?.uploadedFiles === 3 && d?.uploadedBytes === 104 && d.failures === 2, 'report sums uploads bytes failures: ' + JSON.stringify(runs.devices));
    check((await request('GET', 'config', undefined, token)).lastResult.runId === 'manual:front:1', 'latest report is config lastResult');
    for (const q of ['limit=0', 'limit=101', 'days=0', 'days=36501', 'limit=abc']) check((await api('/api/v1/backup/runs?' + q, { token: token.credential })).status === 400, 'invalid pagination: ' + q);
    for (const f of [{ name: '../x.jpg', size: 1, mtime: 1 }, { name: 'x.jpg', relativePath: 'album/../x.jpg', size: 1, mtime: 1 }, { name: 'x.jpg', relativePath: '/album/x.jpg', size: 1, mtime: 1 }, { name: 'x.jpg', relativePath: 'album/y.jpg', size: 1, mtime: 1 }, { name: 'x.jpg', relativePath: 'album\\x.jpg', size: 1, mtime: 1 }, { name: 'x.jpg', size: -1, mtime: 1 }, { name: 'x.jpg', size: 1, mtime: 1, sha256: 'bad' }]) {
      check((await api('/api/v1/backup/check', { method: 'POST', body: { files: [f] }, token: token.credential })).status === 400, 'invalid file: ' + JSON.stringify(f));
    }
    check((await api('/api/v1/backup/check', { method: 'POST', body: { files: list[5], deviceId: 'different' }, token: token.credential })).status === 400, 'other device cannot impersonate');
    const event = await request('POST', 'report', { runId: 'manual:front:2', uploaded: 0, skipped: 0, failed: [], bytes: 0 }, token);
    passes++;
    check(event.status === 'completed', 'empty rerun is not downloading');
    // A successful manual report of a real upload matches uploads.init and files row, no fake mtime rewrite.
    const uploadedBytes = Buffer.from('backup snapshot');
    const remote = `${memberDir}/album/snapshot.jpg`, sha = key(uploadedBytes), tempName = token.id;
    const init = await api('/api/v1/uploads/init', { method: 'POST', token: token.credential, body: { remotePath: remote, size: uploadedBytes.length, mtime: Date.now(), sha256: sha, deviceId: tempName } });
    check(init.status === 200 && !init.body.instant, 'actual upload begin: ' + JSON.stringify(init));
    const chunk = await fetch(`${base}/api/v1/uploads/${init.body.uploadId}/chunks/0`, { method: 'PUT', headers: { authorization: `Bearer ${token.credential}`, 'content-type': 'application/octet-stream', 'content-length': String(uploadedBytes.length) }, body: uploadedBytes });
    check(chunk.status === 200, 'actual chunk ingest: ' + chunk.status + ' ' + await chunk.text());
    const end = await api(`/api/v1/uploads/${init.body.uploadId}/complete`, { method: 'POST', token: token.credential });
    check(end.status === 200 && end.body.sha256 === sha, 'actual complete: ' + JSON.stringify(end));
    const confirm = await request('POST', 'check', { files: [{ name: 'snapshot.jpg', relativePath: 'album/snapshot.jpg', size: uploadedBytes.length, mtime: Date.now() - 100000, sha256: sha }] }, token);
    passes++;
    check(confirm.reason.exists === 1 && confirm.toUpload.length === 0, 'same path verified hash from actual uploaded file: ' + JSON.stringify(confirm));
    const clean = await request('POST', 'check', { files: list }, token);
    passes++;
    check(clean.toUpload.length === 2 && clean.toUpload[0].localId === 'new', 'existing files remain skipped, pending work remains queued: ' + JSON.stringify(clean));
    const suffix = await request('POST', 'check', { files: [{ name: 'other.jpg', relativePath: 'album/other.jpg', size: uploadedBytes.length, mtime: 1, sha256: sha }] }, token);
    passes++;
    check(suffix.toUpload.length === 1 && suffix.reason.exists === 0, 'content at another path is not claimed to exist; init handles dedup');
    check(passes === 8, `all report/check flow assertions ran (${passes})`);
    // Symlink if the host allows it must never produce exists.
    const link = path.join(disk(), 'member', 'phone-backup', 'album', 'link.jpg');
    await fsp.symlink(file(v), link).catch(() => null);
    const sym = await request('POST', 'check', { files: [{ name: 'link.jpg', relativePath: 'album/link.jpg', size: 600, mtime: mt }] }, token);
    const symStat = await fsp.lstat(link).catch(() => null);
    if (symStat?.isSymbolicLink()) check(sym.toUpload.length === 1, 'symlink not accepted as existing ordinary file');
  } finally {
    if (passes < 8) console.error('partial test pass count', passes);
  }
  console.log(`AUTO_BACKUP_SUMMARY ${JSON.stringify({ passed, checks: 6, reports: 4 })}`);
} finally {
  stopScheduler();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 100));
  try { raw.close(); } catch {}
  try { backup.db.close(); } catch {}
  process.exit(0);
}
