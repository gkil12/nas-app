import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRouter } from '../src/http.js';
import { createSharesFeature } from '../src/features-shares.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shares-'));
const disk = path.join(root, 'storage'); await fs.mkdir(disk);
const dbFile = path.join(root, 'meta.db');
const feature = createSharesFeature({ dbFile, roots: [{ virtual: '/volume1', disk }], adminGuard: () => true });
const rec = feature.create({ path: '/volume1', accessCode: '1234', maxAccess: 2, allowUpload: true });
assert.match(rec.token, /^[\w-]{20,}$/);
assert.equal(feature.list().length, 1);
assert.equal(rec.lastAccessAt, null);
assert.throws(() => feature.authorize(rec, 'bad'), /访问码错误/);
const first = feature.authorize(rec, '1234');
assert.ok(first.lastAccessAt > 0);
feature.authorize(rec, '1234');
assert.throws(() => feature.authorize(rec, '1234'), /访问次数已用尽/);
const exp = feature.create({ path: '/volume1', expiresAt: Date.now() - 1 });
assert.throws(() => feature.authorize(exp, undefined), /已过期/);
const rev = feature.create({ path: '/volume1' }); feature.update(rev.id, { revoked: true });
assert.throws(() => feature.authorize(feature.get(rev.id)), /分享不存在/);
const router = createRouter(); feature.register(router);
assert.ok(router.match('GET', '/api/v1/shares'));
assert.ok(router.match('GET', `/api/v1/share/${rec.token}/download`));
assert.ok(router.match('GET', `/s/${rec.token}`));

// 访问日志：成功/失败都记，倒序返回；每分享最多 200 条，删除分享一并清掉。
assert.equal(feature.listVisits(rec.id).length, 0);
feature.recordVisit(rec.id, { at: 111, ip: '1.2.3.4', action: 'view', path: 'a', ok: true });
feature.recordVisit(rec.id, { at: 222, ip: '5.6.7.8', action: 'download', path: 'a/b.txt', ok: false, code: 'BAD_ACCESS_CODE' });
let visits = feature.listVisits(rec.id);
assert.equal(visits.length, 2);
assert.equal(visits[0].code, 'BAD_ACCESS_CODE');
assert.equal(visits[0].ok, false);
assert.equal(visits[1].result, 'ok');
for (let i = 0; i < 210; i++) feature.recordVisit(rec.id, { at: 300 + i, action: 'list', ok: true });
assert.equal(feature.listVisits(rec.id, 500).length, 200);
feature.remove(rec.id);
assert.equal(feature.listVisits(rec.id).length, 0);

// 旧库没有 last_access_at 时，createSharesFeature 要能原地补列而不是整库重建。
const legacyDb = path.join(root, 'legacy.db');
const legacy = new DatabaseSync(legacyDb);
legacy.exec(`CREATE TABLE shares (
  id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, path TEXT NOT NULL, name TEXT,
  access_code_hash TEXT, expires_at INTEGER, max_access INTEGER,
  access_count INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER,
  allow_download INTEGER NOT NULL DEFAULT 1, allow_list INTEGER NOT NULL DEFAULT 1,
  allow_upload INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
)`);
legacy.exec(`INSERT INTO shares (id,token,path,created_at,updated_at) VALUES ('old','tok-old','/volume1',1,1)`);
legacy.close();
const upgraded = createSharesFeature({ dbFile: legacyDb, roots: [{ virtual: '/volume1', disk }], adminGuard: () => true });
assert.equal(upgraded.get('old').lastAccessAt, null);
upgraded.close();
feature.close();
console.log('features-shares: ok');
