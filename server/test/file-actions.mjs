import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// A real NAS process owns a fresh disk/database and random HTTP port. It exits
// before the parent removes its files, including guest-inbox SQLite handles.
// Low-level EXDEV/disk failures are explicitly injected for fallback coverage;
// HTTP responses, authorization, SQLite transactions and disk bytes stay real.
const SELF = fileURLToPath(import.meta.url);
const SERVER = path.resolve(path.dirname(SELF), '..');

async function runParent() {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'nas-file-actions-'));
  let code = 1;
  try {
    const child = spawn(process.execPath, [SELF, '--run', directory], {
      cwd: SERVER, env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'inherit',
    });
    [code] = await once(child, 'exit');
  } finally {
    // directory is the exact absolute mkdtemp result, never a shared NAS path.
    assert.equal(path.dirname(directory), os.tmpdir());
    assert.match(path.basename(directory), /^nas-file-actions-/);
    await fsp.rm(directory, { recursive: true, force: true });
  }
  process.exitCode = code ?? 1;
}

async function runTests(directory) {
  const storage = path.join(directory, 'storage');
  const data = path.join(directory, 'data');
  const outside = path.join(directory, 'outside');
  await fsp.mkdir(storage);
  await fsp.mkdir(outside);
  for (const key of Object.keys(process.env)) {
    if (/^(NAS_|ENGINE_|GUEST_INBOX_)/.test(key)) delete process.env[key];
  }
  const rootToken = crypto.randomBytes(32).toString('base64url');
  Object.assign(process.env, {
    NODE_OPTIONS: '', NAS_AUTOSTART: '', NAS_PORT: '0', NAS_HOST: '127.0.0.1',
    NAS_CONFIG: path.join(directory, 'absent-config.json'), NAS_DATA_DIR: data,
    NAS_ROOTS: JSON.stringify([{ virtual: '/v', disk: storage }]), NAS_TOKEN: rootToken,
    NAS_AUTH_FAIL_LIMIT: '100', NAS_MEDIA_LINK_TTL_MS: '300000',
    GUEST_INBOX_DATA_DIR: path.join(directory, 'guest-data'),
    GUEST_INBOX_UPLOAD_DIR: path.join(directory, 'guest-files'),
    GUEST_INBOX_TMP_DIR: path.join(directory, 'guest-parts'),
    GUEST_INBOX_ARCHIVE_DIR: path.join(directory, 'guest-archive'),
  });
  const { start, server } = await import('../src/index.js');
  const { raw } = await import('../src/db.js');
  await start();
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`\nFile actions: isolated real NAS ${base}; temporary disk ${storage}`);
  let passed = 0;
  const failures = [];
  const section = (name) => console.log(`\n${name}`);
  const check = (name, value, evidence = '') => {
    console.log(`  ${value ? '✓' : '✗'} ${name}${evidence ? ` · ${evidence}` : ''}`);
    if (value) passed++; else failures.push(name);
  };
  const disk = (virtual) => path.join(storage, ...virtual.replace(/^\/v\/?/, '').split('/').filter(Boolean));
  const exists = (abs) => fsp.lstat(abs).then(() => true, (e) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw e;
  });
  const bytes = (text) => Buffer.from(`${text} / 真实文件动作验收\n`, 'utf8');
  const equalFile = async (virtual, expected) => (await fsp.readFile(disk(virtual))).equals(expected);
  const row = (virtual) => raw.prepare('SELECT * FROM files WHERE path = ?').get(virtual) ?? null;
  const stable = (record) => { const { path: ignored, ...rest } = record; return JSON.stringify(rest); };
  const api = async (route, { token = rootToken, method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(base + route, { method, headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers,
    }, ...(body !== undefined ? { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}) });
    const content = await response.json();
    return { status: response.status, body: content };
  };
  const move = (source, parent, token = rootToken) => api('/api/v1/fs/move', {
    method: 'POST', token, body: { path: source, parent },
  });
  const expectError = async (name, source, parent, status, code, token = rootToken) => {
    const result = await move(source, parent, token);
    check(name, result.status === status && result.body.ok === false && result.body.code === code,
      `${result.status} ${result.body.code}`);
    return result;
  };
  const putDisk = async (virtual, content) => {
    await fsp.mkdir(path.dirname(disk(virtual)), { recursive: true });
    await fsp.writeFile(disk(virtual), content);
  };
  const mkdir = async (virtual) => fsp.mkdir(disk(virtual), { recursive: true });
  const upload = async (virtual, content, token = rootToken, extra = {}) => {
    const init = await api('/api/v1/uploads/init', { token, method: 'POST', body: {
      remotePath: virtual, size: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      deviceId: 'file-actions-phone', takenAt: 1735800000000, ...extra,
    } });
    assert.ok(init.status === 200 || init.status === 201, JSON.stringify(init));
    if (init.body.instant) return init.body;
    for (let i = 0; i < init.body.totalChunks; i++) {
      const part = content.subarray(i * init.body.chunkSize, (i + 1) * init.body.chunkSize);
      const sent = await api(`/api/v1/uploads/${init.body.uploadId}/chunks/${i}`, {
        method: 'PUT', token, body: part, headers: { 'content-type': 'application/octet-stream' },
      });
      assert.equal(sent.status, 200, JSON.stringify(sent));
    }
    const complete = await api(`/api/v1/uploads/${init.body.uploadId}/complete`, { method: 'POST', token });
    assert.equal(complete.status, 200, JSON.stringify(complete));
    return complete.body;
  };
  const noTemp = async (virtual) => !(await fsp.readdir(disk(virtual))).some((name) => name.startsWith('.nas-move-'));
  const ticket = (virtual, token = rootToken) => api(`/api/v1/media/ticket?path=${encodeURIComponent(virtual)}`, { token });
  const trigger = (name, sql) => raw.exec(`CREATE TEMP TRIGGER ${name} ${sql}`);
  const drop = (name) => raw.exec(`DROP TRIGGER ${name}`);

  section('1. Capability, indexed move and path-bound signed URL');
  check('ping negotiates fileMove', (await api('/api/v1/ping')).body.features.fileMove === true);
  assert.equal((await api('/api/v1/settings', { method: 'POST', body: { dedupMode: 'off' } })).status, 200);
  await mkdir('/v/source'); await mkdir('/v/target');
  const sample = bytes('indexed sha/device/owner/takenAt');
  await upload('/v/source/归档.mp4', sample);
  await upload('/v/source/副本.mp4', sample);
  const before = row('/v/source/归档.mp4');
  const beforeDisk = await fsp.stat(disk(before.path));
  const statsBefore = (await api('/api/v1/stats')).body;
  const duplicateBefore = (await api('/api/v1/duplicates')).body;
  const oldTicket = await ticket(before.path);
  const moved = await move(before.path, '/v/target');
  check('indexed response follows exact contract', moved.status === 200 && JSON.stringify(moved.body) === JSON.stringify({
    ok: true, from: before.path, path: '/v/target/归档.mp4', size: sample.length,
  }));
  check('source gone, original name and bytes at destination', !await exists(disk(before.path)) && await equalFile(moved.body.path, sample));
  check('index keeps id/hash/device/owner/takenAt/mtime/uploadedAt', !row(before.path) && stable(row(moved.body.path)) === stable(before));
  check('same-volume move retains inode and disk mtime', (await fsp.stat(disk(moved.body.path))).ino === beforeDisk.ino
    && (await fsp.stat(disk(moved.body.path))).mtimeMs === beforeDisk.mtimeMs);
  const statsAfter = (await api('/api/v1/stats')).body;
  check('archive count/bytes/type/device statistics unchanged', statsBefore.files === statsAfter.files && statsBefore.bytes === statsAfter.bytes
    && JSON.stringify(statsBefore.byType) === JSON.stringify(statsAfter.byType)
    && JSON.stringify(statsBefore.topDevices) === JSON.stringify(statsAfter.topDevices));
  const duplicateAfter = (await api('/api/v1/duplicates')).body;
  check('duplicate-content counts and wasted bytes unchanged', duplicateBefore.groupCount === 1 && duplicateAfter.groupCount === 1
    && duplicateBefore.wastedBytes === duplicateAfter.wastedBytes);
  const hashHits = (await api(`/api/v1/files/hash/${before.sha256}`)).body.copies;
  check('hash and list expose new path only', hashHits.some((x) => x.path === moved.body.path) && !hashHits.some((x) => x.path === before.path)
    && (await api('/api/v1/files?path=%2Fv%2Ftarget')).body.files.some((x) => x.path === moved.body.path));
  const oldOpen = await fetch(base + oldTicket.body.url + '&dl=1');
  check('old signed download URL now returns actual 404', oldOpen.status === 404 && (await oldOpen.json()).code === 'NOT_FOUND');
  const newTicket = await ticket(moved.body.path);
  const newOpen = await fetch(base + newTicket.body.url + '&dl=1');
  check('new URL downloads exact bytes under original name', newOpen.status === 200 && Buffer.from(await newOpen.arrayBuffer()).equals(sample)
    && newOpen.headers.get('content-disposition').includes('filename*=UTF-8'));

  section('2. Root/admin unindexed files and trash/restore');
  const unknown = bytes('ordinary unindexed disk file');
  const countBeforeUnknown = raw.prepare('SELECT COUNT(*) n FROM files').get().n;
  await putDisk('/v/source/手工.pdf', unknown);
  const unindexed = await move('/v/source/手工.pdf', '/v/target');
  check('root can move ordinary unindexed file', unindexed.status === 200 && await equalFile(unindexed.body.path, unknown)
    && !await exists(disk('/v/source/手工.pdf')));
  check('unindexed move does not invent archive/hash records', !row(unindexed.body.path)
    && raw.prepare('SELECT COUNT(*) n FROM files').get().n === countBeforeUnknown);
  assert.equal((await api('/api/v1/admin/password', { method: 'POST', body: { password: 'file-actions-strong-password' } })).status, 200);
  const login = await api('/api/v1/admin/login', { method: 'POST', body: { password: 'file-actions-strong-password' } });
  assert.equal(login.status, 201);
  const adminToken = login.body.token;
  await putDisk('/v/source/admin.txt', unknown);
  const adminMove = await move('/v/source/admin.txt', '/v/target', adminToken);
  check('real admin session can move unindexed file', adminMove.status === 200 && await equalFile(adminMove.body.path, unknown) && !row(adminMove.body.path));
  const deleted = await api('/api/v1/files?path=' + encodeURIComponent(moved.body.path), { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  const trashView = await api('/api/v1/trash');
  check('delete after move trashes the new path', trashView.body.items.some((x) => x.id === deleted.body.id && x.path === moved.body.path)
    && !await exists(disk(moved.body.path)) && !row(moved.body.path));
  const restore = await api('/api/v1/trash/restore', { method: 'POST', body: { id: deleted.body.id } });
  const restoredRow = row(moved.body.path);
  check('restore returns to moved path with bytes/hash/device/owner preserved', restore.body.restored[0]?.path === moved.body.path
    && await equalFile(moved.body.path, sample) && restoredRow.sha256 === before.sha256 && restoredRow.device_id === before.device_id
    && restoredRow.owner_id === before.owner_id && restoredRow.uploaded_at === before.uploaded_at);
  const restoredOldOpen = await fetch(base + oldTicket.body.url);
  check('restoring new path does not revive pre-move signed URL', restoredOldOpen.status === 404);
  await restoredOldOpen.arrayBuffer();
  const deletedUnknown = await api('/api/v1/files?path=' + encodeURIComponent(unindexed.body.path), { method: 'DELETE' });
  const restoredUnknown = await api('/api/v1/trash/restore', { method: 'POST', body: { id: deletedUnknown.body.id } });
  check('moved unindexed file still uses existing trash/restore semantics', restoredUnknown.body.restored[0]?.path === unindexed.body.path
    && await equalFile(unindexed.body.path, unknown) && row(unindexed.body.path)?.sha256 === crypto.createHash('sha256').update(unknown).digest('hex'));

  section('3. Validation and every existing-destination form');
  await putDisk('/v/source/validation.bin', unknown);
  await expectError('same-directory is rejected', '/v/source/validation.bin', '/v/source', 409, 'SAME_DIRECTORY');
  await expectError('missing source is 404', '/v/source/no-such.bin', '/v/target', 404, 'NOT_FOUND');
  await expectError('missing parent is 404, never created', '/v/source/validation.bin', '/v/missing-parent', 404, 'NOT_FOUND');
  check('missing parent remains absent', !await exists(disk('/v/missing-parent')));
  await expectError('file as parent is NOT_A_DIR', '/v/source/validation.bin', '/v/target/admin.txt', 400, 'NOT_A_DIR');
  await expectError('directory cannot be moved', '/v/source', '/v/target', 404, 'NOT_FOUND');
  for (const [body, expected] of [[{}, 'MISSING_PATH'], [{ path: '/v/source/validation.bin' }, 'MISSING_PARENT'],
    [{ path: 123, parent: '/v/target' }, 'MISSING_PATH'], [null, 'MISSING_PATH']]) {
    const rejected = await api('/api/v1/fs/move', { method: 'POST', body });
    check('invalid body rejected ' + JSON.stringify(body), rejected.status === 400 && rejected.body.code === expected);
  }
  await putDisk('/v/source/conflict.bin', sample); await putDisk('/v/target/conflict.bin', unknown);
  await expectError('existing regular file is not overwritten', '/v/source/conflict.bin', '/v/target', 409, 'ALREADY_EXISTS');
  check('conflict preserves both byte sequences', await equalFile('/v/source/conflict.bin', sample) && await equalFile('/v/target/conflict.bin', unknown));
  await putDisk('/v/source/empty-dir', sample); await mkdir('/v/target/empty-dir');
  await expectError('existing empty directory is a conflict', '/v/source/empty-dir', '/v/target', 409, 'ALREADY_EXISTS');
  check('empty directory and source retained', (await fsp.lstat(disk('/v/target/empty-dir'))).isDirectory() && await equalFile('/v/source/empty-dir', sample));
  await putDisk('/v/source/broken-link', sample);
  await fsp.symlink(disk('/v/does-not-exist'), disk('/v/target/broken-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await expectError('broken symlink is a conflict', '/v/source/broken-link', '/v/target', 409, 'ALREADY_EXISTS');
  check('broken symlink is left untouched', (await fsp.lstat(disk('/v/target/broken-link'))).isSymbolicLink() && await equalFile('/v/source/broken-link', sample));
  await upload('/v/source/stale-index.bin', sample);
  raw.prepare('UPDATE files SET path = ? WHERE path = ?').run('/v/target/stale-index.bin', '/v/source/stale-index.bin');
  await expectError('existing stale target index is not overwritten', '/v/source/stale-index.bin', '/v/target', 409, 'ALREADY_EXISTS');
  check('stale index conflict preserves disk source and index row', await equalFile('/v/source/stale-index.bin', sample) && !!row('/v/target/stale-index.bin'));

  section('4. Concurrent same-name/source moves and late destination arrivals');
  await mkdir('/v/one'); await mkdir('/v/two'); await mkdir('/v/race'); await mkdir('/v/race-next');
  await upload('/v/one/same.bin', sample); await upload('/v/two/same.bin', unknown);
  const race = await Promise.all([move('/v/one/same.bin', '/v/race'), move('/v/two/same.bin', '/v/race')]);
  check('two same-name moves produce one success and one conflict', race.map((x) => x.status).sort().join(',') === '200,409');
  const winner = race.find((x) => x.status === 200).body;
  const loser = winner.from.startsWith('/v/one/') ? '/v/two/same.bin' : '/v/one/same.bin';
  check('winning bytes/index retained and losing source untouched', await equalFile(winner.path, winner.from.startsWith('/v/one/') ? sample : unknown)
    && !await exists(disk(winner.from)) && await exists(disk(loser)) && !!row(loser) && !!row(winner.path));
  await upload('/v/one/single.bin', sample);
  const sameSource = await Promise.all([move('/v/one/single.bin', '/v/race'), move('/v/one/single.bin', '/v/race-next')]);
  check('concurrent moves of one source cannot duplicate its index', sameSource.map((x) => x.status).sort().join(',') === '200,404'
    && Number(Boolean(row('/v/race/single.bin'))) + Number(Boolean(row('/v/race-next/single.bin'))) === 1);
  await putDisk('/v/source/late.bin', sample);
  const nativeLink = fsp.link;
  let lateInjected = false;
  fsp.link = async (source, target) => {
    if (source === disk('/v/source/late.bin')) { lateInjected = true; await fsp.writeFile(target, unknown, { flag: 'wx' }); }
    return nativeLink(source, target);
  };
  try {
    await expectError('concurrent late arrival cannot be overwritten', '/v/source/late.bin', '/v/target', 409, 'ALREADY_EXISTS');
    check('exclusive publication sees injected late arrival', lateInjected && await equalFile('/v/target/late.bin', unknown) && await equalFile('/v/source/late.bin', sample));
  } finally { fsp.link = nativeLink; }

  section('5. Scope, member directories and record ownership');
  const user = (await api('/api/v1/users', { method: 'POST', body: { name: 'move-alpha' } })).body.user;
  assert.ok(user?.id);
  await api(`/api/v1/users/${user.id}/dirs`, { method: 'PUT', body: { dirs: ['alpha'] } });
  await mkdir('/v/alpha/in'); await mkdir('/v/alpha/out'); await mkdir('/v/beta');
  const tokens = {};
  for (const scope of ['read', 'upload', 'full']) {
    const issued = await api('/api/v1/tokens', { method: 'POST', body: { name: 'move-' + scope, userId: user.id, scope } });
    assert.equal(issued.status, 201); tokens[scope] = issued.body.token;
  }
  await upload('/v/alpha/in/own.bin', sample, tokens.full);
  const ownBefore = row('/v/alpha/in/own.bin');
  await expectError('read-only scope is enforced globally', ownBefore.path, '/v/alpha/out', 403, 'SCOPE_READ_ONLY', tokens.read);
  await expectError('upload-only scope cannot move', ownBefore.path, '/v/alpha/out', 403, 'SCOPE_UPLOAD_ONLY', tokens.upload);
  const noToken = await api('/api/v1/fs/move', { token: '', method: 'POST', body: { path: ownBefore.path, parent: '/v/alpha/out' } });
  const wrongToken = await api('/api/v1/fs/move', { token: 'not-real', method: 'POST', body: { path: ownBefore.path, parent: '/v/alpha/out' } });
  check('missing/bad authentication cannot move', noToken.status === 401 && wrongToken.status === 401 && await equalFile(ownBefore.path, sample));
  const ownMove = await move(ownBefore.path, '/v/alpha/out', tokens.full);
  check('full member can move own archive inside assigned directory', ownMove.status === 200 && stable(row(ownMove.body.path)) === stable(ownBefore));
  await upload('/v/alpha/in/admin-owned.bin', sample);
  await expectError('in-range record owned by another member is concealed', '/v/alpha/in/admin-owned.bin', '/v/alpha/out', 404, 'NOT_FOUND', tokens.full);
  await putDisk('/v/alpha/in/unindexed.bin', sample);
  await expectError('member cannot move unindexed disk file', '/v/alpha/in/unindexed.bin', '/v/alpha/out', 404, 'NOT_FOUND', tokens.full);
  await putDisk('/v/beta/foreign.bin', unknown);
  await expectError('source outside assigned directory is forbidden', '/v/beta/foreign.bin', '/v/alpha/out', 403, 'OUT_OF_MEMBER_DIR', tokens.full);
  await expectError('missing source outside assigned directory has same boundary', '/v/beta/missing.bin', '/v/alpha/out', 403, 'OUT_OF_MEMBER_DIR', tokens.full);
  await expectError('target outside assigned directory is forbidden', ownMove.body.path, '/v/beta', 403, 'OUT_OF_MEMBER_DIR', tokens.full);
  const unmapped = (await api('/api/v1/users', { method: 'POST', body: { name: 'move-no-dir' } })).body.user;
  await api(`/api/v1/users/${unmapped.id}/dirs`, { method: 'PUT', body: { dirs: [] } });
  const unassignedToken = (await api('/api/v1/tokens', { method: 'POST', body: { name: 'unassigned', userId: unmapped.id } })).body.token;
  await expectError('unassigned member gets no scope by default', '/v/beta/foreign.bin', '/v/alpha/out', 403, 'NO_DIR_ASSIGNED', unassignedToken);
  check('all denied writes leave foreign/unindexed bytes intact', await equalFile('/v/alpha/in/admin-owned.bin', sample)
    && await equalFile('/v/alpha/in/unindexed.bin', sample) && await equalFile('/v/beta/foreign.bin', unknown));

  section('6. Traversal, root escape and internal/external symlink aliases');
  const evil = [
    '/v/source/../source/validation.bin', '/v/source/../../v/source/validation.bin',
    '/v/source\\..\\source\\validation.bin', '/v/source/validation.bin:stream',
    '/v/source/validation.bin\0bad', 'v/source/validation.bin',
  ];
  for (const source of evil) await expectError('source rejects ' + JSON.stringify(source), source, '/v/target', 400, 'BAD_PATH');
  for (const parent of ['/v/source/../target', '/v/target\\..\\target', '/v/target:stream', 'v/target', '/v/target\0bad']) {
    await expectError('parent rejects ' + JSON.stringify(parent), '/v/source/validation.bin', parent, 400, 'BAD_PATH');
  }
  await expectError('source outside configured root rejected', '/outside/secret.bin', '/v/target', 403, 'OUT_OF_ROOT');
  await expectError('target outside configured root rejected', '/v/source/validation.bin', '/outside', 403, 'OUT_OF_ROOT');
  await fsp.writeFile(path.join(outside, 'secret.bin'), unknown);
  await fsp.symlink(outside, disk('/v/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await expectError('symlink source ancestor escaping root rejected', '/v/escape/secret.bin', '/v/target', 403, 'SYMLINK_ESCAPE');
  await expectError('symlink target escaping root rejected', '/v/source/validation.bin', '/v/escape', 403, 'SYMLINK_ESCAPE');
  await fsp.symlink(disk('/v/beta'), disk('/v/alpha/alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await expectError('internal source alias cannot bypass member boundary', '/v/alpha/alias/foreign.bin', '/v/alpha/out', 403, 'SYMLINK_ESCAPE', tokens.full);
  await expectError('internal target alias cannot bypass member boundary', ownMove.body.path, '/v/alpha/alias', 403, 'SYMLINK_ESCAPE', tokens.full);
  check('all alias attempts preserve external/foreign bytes', (await fsp.readFile(path.join(outside, 'secret.bin'))).equals(unknown)
    && await equalFile('/v/beta/foreign.bin', unknown) && await equalFile(ownMove.body.path, sample));

  section('7. EXDEV fallback and partial-copy failure (injected filesystem errors)');
  const large = Buffer.alloc(2 * 1024 * 1024 + 17, 0x5b);
  await upload('/v/source/xdev.bin', large);
  const xdevBefore = row('/v/source/xdev.bin');
  const xdevDiskBefore = await fsp.stat(disk(xdevBefore.path));
  let xdevCalls = 0;
  let completeBeforePublish = false;
  fsp.link = async (source, target) => {
    if (source === disk('/v/source/xdev.bin')) { xdevCalls++; throw Object.assign(new Error('injected EXDEV'), { code: 'EXDEV' }); }
    if (target === disk('/v/target/xdev.bin')) {
      completeBeforePublish = (await fsp.readFile(source)).equals(large) && !await exists(target);
      xdevCalls++;
    }
    return nativeLink(source, target);
  };
  try {
    const xdev = await move('/v/source/xdev.bin', '/v/target');
    const xdevDisk = await fsp.stat(disk('/v/target/xdev.bin'));
    check('EXDEV fallback publishes only complete copied bytes', xdev.status === 200 && xdevCalls === 2 && completeBeforePublish
      && await equalFile(xdev.body.path, large) && !await exists(disk(xdevBefore.path)));
    check('EXDEV preserves index metadata and filesystem mtime', stable(row(xdev.body.path)) === stable(xdevBefore)
      && Math.abs(xdevDisk.mtimeMs - xdevDiskBefore.mtimeMs) < 1);
    check('EXDEV success leaves no private temporary directory', await noTemp('/v/target'));
  } finally { fsp.link = nativeLink; }
  await upload('/v/source/copy-fail.bin', large);
  const copyFailBefore = row('/v/source/copy-fail.bin');
  const nativeOpen = fsp.open;
  let injectedWrites = 0;
  fsp.link = async (source, target) => {
    if (source === disk('/v/source/copy-fail.bin')) throw Object.assign(new Error('injected EXDEV'), { code: 'EXDEV' });
    return nativeLink(source, target);
  };
  fsp.open = async (filename, ...args) => {
    const handle = await nativeOpen(filename, ...args);
    if (path.basename(filename) === 'complete') {
      const write = handle.write.bind(handle);
      handle.write = async (...writeArgs) => {
        if (++injectedWrites === 2) throw Object.assign(new Error('injected ENOSPC after first MiB'), { code: 'ENOSPC' });
        return write(...writeArgs);
      };
    }
    return handle;
  };
  try {
    await expectError('mid-copy ENOSPC returns explicit failure', copyFailBefore.path, '/v/target', 507, 'INSUFFICIENT_SPACE');
    check('partial-copy failure retains source/index and removes all temporary output', injectedWrites === 2
      && await equalFile(copyFailBefore.path, large) && stable(row(copyFailBefore.path)) === stable(copyFailBefore)
      && !await exists(disk('/v/target/copy-fail.bin')) && !row('/v/target/copy-fail.bin') && await noTemp('/v/target'));
  } finally { fsp.link = nativeLink; fsp.open = nativeOpen; }

  section('8. Real SQLite failures and source-unlink compensation');
  for (const kind of ['db', 'audit']) {
    const source = '/v/source/' + kind + '-fail.bin';
    const target = '/v/target/' + kind + '-fail.bin';
    await upload(source, sample);
    const beforeFailure = row(source);
    const sql = kind === 'db'
      ? `BEFORE UPDATE OF path ON files WHEN NEW.path = '${target}' BEGIN SELECT RAISE(ABORT, 'injected SQLite write failure'); END`
      : `BEFORE INSERT ON audit WHEN NEW.action = 'move' AND NEW.target = '${target}' BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END`;
    trigger('block_move', sql);
    try {
      await expectError(kind + ' failure rolls back disk/index', source, '/v/target', 500, 'MOVE_FAILED');
      check(kind + ' rollback leaves original bytes and exact row', await equalFile(source, sample) && stable(row(source)) === stable(beforeFailure)
        && !await exists(disk(target)) && !row(target) && await noTemp('/v/target'));
    } finally { drop('block_move'); }
  }
  const nativeUnlink = fsp.unlink;
  for (const cross of [false, true]) {
    const source = `/v/source/unlink-${cross ? 'xdev' : 'same'}.bin`;
    const target = `/v/target/${path.posix.basename(source)}`;
    await upload(source, large);
    const originalRow = row(source);
    let unlinkInjected = 0;
    fsp.unlink = async (filename) => {
      if (filename === disk(source)) { unlinkInjected++; throw Object.assign(new Error('injected source unlink denied'), { code: 'EACCES' }); }
      return nativeUnlink(filename);
    };
    if (cross) fsp.link = async (s, t) => {
      if (s === disk(source)) throw Object.assign(new Error('injected EXDEV'), { code: 'EXDEV' });
      return nativeLink(s, t);
    };
    try {
      await expectError(`source unlink failure compensates ${cross ? 'EXDEV' : 'same-volume'}`, source, '/v/target', 403, 'NOT_WRITABLE');
      check('unlink failure retains original metadata/bytes and no target ' + cross, unlinkInjected === 1
        && await equalFile(source, large) && stable(row(source)) === stable(originalRow)
        && !await exists(disk(target)) && !row(target) && await noTemp('/v/target'));
    } finally { fsp.unlink = nativeUnlink; fsp.link = nativeLink; }
  }
  await upload('/v/source/cas.bin', sample);
  const casRow = row('/v/source/cas.bin');
  trigger('ignore_cas', "BEFORE UPDATE OF path ON files WHEN NEW.path = '/v/target/cas.bin' BEGIN SELECT RAISE(IGNORE); END");
  try {
    await expectError('failed index CAS rejects changed row', casRow.path, '/v/target', 409, 'FILE_CHANGED');
    check('failed CAS retains original and removes publication', await equalFile(casRow.path, sample) && stable(row(casRow.path)) === stable(casRow)
      && !await exists(disk('/v/target/cas.bin')));
  } finally { drop('ignore_cas'); }

  section('9. Honest boundary: simultaneous disk failure and DB rollback failure');
  await upload('/v/source/recovery.bin', sample);
  trigger('block_rollback', "BEFORE UPDATE OF path ON files WHEN NEW.path = '/v/source/recovery.bin' BEGIN SELECT RAISE(ABORT, 'injected rollback failure'); END");
  fsp.unlink = async (filename) => {
    if (filename === disk('/v/source/recovery.bin')) throw Object.assign(new Error('injected source unlink denied'), { code: 'EACCES' });
    return nativeUnlink(filename);
  };
  try {
    await expectError('double failure never claims atomic success', '/v/source/recovery.bin', '/v/target', 500, 'MOVE_RECOVERY_REQUIRED');
    check('double failure retains both complete copies and tells admin to recover', await equalFile('/v/source/recovery.bin', sample)
      && await equalFile('/v/target/recovery.bin', sample) && !row('/v/source/recovery.bin') && !!row('/v/target/recovery.bin')
      && await noTemp('/v/target'));
  } finally { fsp.unlink = nativeUnlink; drop('block_rollback'); }

  section('10. Queue continues after errors');
  await putDisk('/v/source/after-failure.bin', unknown);
  const afterFailure = await move('/v/source/after-failure.bin', '/v/target');
  check('failed requests cannot poison subsequent move queue', afterFailure.status === 200 && await equalFile(afterFailure.body.path, unknown));
  console.log(`\nFile actions: ${passed}/${passed + failures.length} checks passed; failures=${failures.length}`);
  console.log('EXDEV/ENOSPC/unlink fault injection is explicit. Not a cross-process or crash-atomic transaction.');
  if (failures.length) console.error(failures.join('\n'));
  server.closeIdleConnections?.();
  await new Promise((resolve) => server.close(resolve));
  raw.close();
  process.exit(failures.length ? 1 : 0);
}

if (process.argv[2] === '--run') {
  runTests(path.resolve(process.argv[3])).catch((error) => { console.error(error); process.exit(1); });
} else {
  await runParent();
}
