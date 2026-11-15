import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * 阶段 1 端到端验收：主副模式的地基。
 *
 *   node test/phase1.mjs
 *
 * 覆盖四件事：
 *   A 家庭配置（配置的唯一真相在服务端，且加密口令绝不上移）
 *   B 管理员密码 → 短期会话令牌（含**过期**判定）
 *   C 成员存储文件夹分配（含嵌套冲突与「不能分配根下全部」）
 *   D 路径隔离（服务端强制：唯一根 → 成员目录 → 该目录已存在）
 *   E 拍摄时间（上报 → 磁盘 mtime → 索引）
 *
 * 与 e2e.mjs 一样真起服务、真写磁盘 —— 隔离这种东西只有真跑一遍才算数。
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(SERVER_DIR, 'data-test-phase1');
const EXTRA_DIRS = [];
const CHUNK = 4 * 1024 * 1024;
const FAMILY_ID = 'family';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function pickPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/** 起一个服务实例。返回一个可切换的句柄，测试里用 S 指向「当前那个」 */
async function bootServer({ dir, extraEnv = {} }) {
  await fsp.rm(dir, { recursive: true, force: true });
  // 真实部署里这个目录由 docker volume 提供。服务端刻意不自己创建根，
  // 所以测试里先备好它，等价于「挂载已配对」。
  await fsp.mkdir(path.join(dir, 'storage'), { recursive: true });
  const port = await pickPort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NAS_DATA_DIR: dir,
      NAS_PORT: String(port),
      NAS_HOST: '127.0.0.1',
      NAS_CONFIG: path.join(dir, 'no-such-config.json'),
      NAS_ROOTS: `/volume1:${path.join(dir, 'storage')}`,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    try {
      child.kill();
    } catch {}
    // 等它真退出：Windows 上还开着的 -wal/-shm 会让紧随其后的 rm 失败，
    // 而那个 rm 挂着 catch，删不掉就一声不响留下一个现场。
    await Promise.race([exited, sleep(3000)]);
  };

  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${base}/api/v1/ping`);
      if (r.ok) {
        const root = (await fsp.readFile(path.join(dir, 'token.txt'), 'utf8')).trim();
        return { base, root, child, dir, log: () => log, kill };
      }
    } catch {}
    await sleep(100);
  }
  await kill();
  throw new Error(`服务启动失败：\n${log}`);
}

let S = null;
const call = (token, p, opt = {}) =>
  fetch(S.base + p, {
    ...opt,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opt.headers || {}) },
  });
const jb = async (r) => {
  try {
    return await r.json();
  } catch {
    return null;
  }
};
const get = async (t, p) => {
  const r = await call(t, p);
  return { status: r.status, body: await jb(r) };
};
const post = async (t, p, body) => {
  const r = await call(t, p, { method: 'POST', body: JSON.stringify(body ?? {}) });
  return { status: r.status, body: await jb(r) };
};
const put = async (t, p, body) => {
  const r = await call(t, p, { method: 'PUT', body: JSON.stringify(body ?? {}) });
  return { status: r.status, body: await jb(r) };
};
const del = async (t, p) => {
  const r = await call(t, p, { method: 'DELETE' });
  return { status: r.status, body: await jb(r) };
};

const diskOf = (virtual) =>
  path.join(DATA_DIR, 'storage', ...virtual.replace(/^\/volume1\/?/, '').split('/').filter(Boolean));

/** 签发一把设备令牌，返回明文 */
async function issueToken(rootToken, name, userId, scope = 'full') {
  const r = await post(rootToken, '/api/v1/tokens', { name, scope, ...(userId ? { userId } : {}) });
  if (!r.body?.token) throw new Error(`签发令牌失败：${JSON.stringify(r.body)}`);
  return r.body.token;
}

/** 走一次完整上传（init → 分片 → complete）。返回各步响应，便于断言在哪一步被拦 */
async function upload(token, virtual, buf, extra = {}) {
  const i = await post(token, '/api/v1/uploads/init', {
    size: buf.length,
    sha256: sha256(buf),
    remotePath: virtual,
    parent: path.posix.dirname(virtual),
    name: path.posix.basename(virtual),
    chunkSize: CHUNK,
    ...extra,
  });
  if (i.status !== 200 || i.body?.instant) return { init: i, instant: Boolean(i.body?.instant) };
  const id = i.body.uploadId;
  for (let n = 0; n < i.body.totalChunks; n++) {
    const off = n * i.body.chunkSize;
    const r = await call(token, `/api/v1/uploads/${id}/chunks/${n}`, {
      method: 'PUT',
      body: buf.subarray(off, Math.min(off + i.body.chunkSize, buf.length)),
      headers: { 'content-type': 'application/octet-stream' },
    });
    if (!r.ok) return { init: i, chunk: { status: r.status, body: await jb(r) } };
  }
  const c = await post(token, `/api/v1/uploads/${id}/complete`, {});
  return { init: i, complete: c };
}

let famToken = null;

async function run() {
  S = await bootServer({ dir: DATA_DIR });
  try {
    /* ---------------- A ---------------- */
    section('A · 家庭配置（唯一真相在服务端）');
    {
      const g0 = await get(S.root, '/api/v1/family/config');
      check('默认读到空配置', g0.status === 200 && g0.body.version === 0, `version=${g0.body.version}`);

      const p1 = await put(S.root, '/api/v1/family/config', {
        targets: { wechatPhoto: { parent: '/volume1/家庭照片' } },
        policy: { wifiOnly: true },
      });
      check('主令牌可写，version → 1', p1.status === 200 && p1.body.version === 1);

      const p2 = await put(S.root, '/api/v1/family/config', { sources: { wechatPhoto: true } });
      check('再次写入 version → 2', p2.status === 200 && p2.body.version === 2);

      const g1 = await get(S.root, '/api/v1/family/config');
      check('合并而非覆盖：targets 仍在', g1.body.targets?.wechatPhoto?.parent === '/volume1/家庭照片');
      check('合并而非覆盖：policy 仍在', g1.body.policy?.wifiOnly === true);
      check('合并而非覆盖：sources 生效', g1.body.sources?.wechatPhoto === true);

      const bad1 = await put(S.root, '/api/v1/family/config', { crypto: { enabled: true, password: 'hunter2' } });
      check('★ 加密口令上传被拒（上移开关 ≠ 上移口令）', bad1.status === 400 && bad1.body.code === 'CRYPTO_SECRET_REJECTED');

      const bad2 = await put(S.root, '/api/v1/family/config', { policy: 'nope' });
      check('非对象配置被拒', bad2.status === 400 && bad2.body.code === 'BAD_CONFIG');

      const bad3 = await put(S.root, '/api/v1/family/config', { crypto: { enabled: 'yes' } });
      check('crypto.enabled 非布尔被拒', bad3.status === 400 && bad3.body.code === 'BAD_CONFIG');

      famToken = await issueToken(S.root, '家人手机', null, 'full');
      const gd = await get(famToken, '/api/v1/family/config');
      check('设备令牌可读家庭配置（副模式靠它零配置）', gd.status === 200 && gd.body.version === 2);
      const pd = await put(famToken, '/api/v1/family/config', { policy: { wifiOnly: false } });
      check('★ 设备令牌不能改家庭配置', pd.status === 403 && pd.body.code === 'ROOT_ONLY');
    }

    /* ---------------- B ---------------- */
    section('B · 管理员密码 → 短期会话令牌');
    {
      const st0 = await get(S.root, '/api/v1/admin/status');
      check('初始未设置口令', st0.body.passwordSet === false);

      const l0 = await post('', '/api/v1/admin/login', { password: '123456' });
      check('未设置口令时登录被拒', l0.status === 409 && l0.body.code === 'ADMIN_PWD_NOT_SET');

      const weak = await post(S.root, '/api/v1/admin/password', { password: '123' });
      check('弱口令被拒', weak.status === 400 && weak.body.code === 'WEAK_PASSWORD');

      const set1 = await post(S.root, '/api/v1/admin/password', { password: '123456' });
      check('主令牌可设置口令', set1.status === 200 && set1.body.changed === false);

      const st1 = await get(S.root, '/api/v1/admin/status');
      check('口令已就位', st1.body.passwordSet === true && st1.body.sessions === 0);

      const badp = await post('', '/api/v1/admin/login', { password: '000000' });
      check('口令不对 → 401', badp.status === 401 && badp.body.code === 'BAD_PASSWORD');

      const ok = await post('', '/api/v1/admin/login', { password: '123456' });
      check('口令正确 → 签发会话', ok.status === 201 && ok.body.kind === 'admin' && ok.body.scope === 'full');
      check('会话带到期时间', typeof ok.body.expiresAt === 'number' && ok.body.expiresAt > Date.now() + 3600_000);
      const session = ok.body.token;

      const sc = await get(session, '/api/v1/family/config');
      check('会话可读家庭配置', sc.status === 200);
      const sp = await put(session, '/api/v1/family/config', { policy: { chargingOnly: true } });
      check('会话可写家庭配置', sp.status === 200);
      const su = await get(session, '/api/v1/users');
      check('★ 会话可访问管理员接口（等价于主令牌）', su.status === 200);

      const sess0 = await get(S.root, '/api/v1/admin/status');
      check('活跃会话被计数', sess0.body.sessions === 1);

      const tk = await get(S.root, '/api/v1/tokens');
      check('管理员会话不出现在设备令牌列表里', tk.body.tokens.every((t) => t.kind !== 'admin'));

      const noOld = await post(session, '/api/v1/admin/password', { password: 'abcdef' });
      check('会话改口令必须带旧口令', noOld.status === 401 && noOld.body.code === 'BAD_OLD_PASSWORD');
      const withOld = await post(session, '/api/v1/admin/password', { password: 'abcdef', oldPassword: '123456' });
      check('带旧口令可改', withOld.status === 200 && withOld.body.changed === true);

      const out = await post(session, '/api/v1/admin/logout', {});
      check('登出成功', out.status === 200 && out.body.revoked === true);
      const after = await get(session, '/api/v1/family/config');
      check('★ 登出后会话立即失效', after.status === 401 && after.body.code === 'TOKEN_REVOKED');

      const devOut = await post(famToken, '/api/v1/admin/logout', {});
      check('设备令牌没有会话可登出（无操作）', devOut.status === 200 && devOut.body.revoked === false);
    }

    /* ---------------- B2 ---------------- */
    section('B2 · 会话过期（独立实例，TTL 400ms）');
    {
      const dir = path.join(SERVER_DIR, 'data-test-phase1-ttl');
      EXTRA_DIRS.push(dir);
      const extra = await bootServer({ dir, extraEnv: { NAS_ADMIN_SESSION_TTL_MS: '400' } });
      const prev = S;
      S = extra;
      try {
        await post(extra.root, '/api/v1/admin/password', { password: '123456' });
        const ok = await post('', '/api/v1/admin/login', { password: '123456' });
        check('TTL 配置生效', ok.status === 201 && ok.body.ttlMs === 400);
        const before = await get(ok.body.token, '/api/v1/family/config');
        check('过期前可用', before.status === 200);
        await sleep(800);
        const after = await get(ok.body.token, '/api/v1/family/config');
        check('★ 过期后 401 SESSION_EXPIRED', after.status === 401 && after.body.code === 'SESSION_EXPIRED');
      } finally {
        S = prev;
        await extra.kill();
      }
    }

    /* ---------------- C ---------------- */
    section('C · 成员与存储文件夹分配');
    let childId = null;
    let dadId = null;
    {
      const c = await post(S.root, '/api/v1/users', { name: '孩子' });
      childId = c.body.user.id;
      check('新建成员默认给同名文件夹', c.status === 201 && JSON.stringify(c.body.user.dirs) === '["孩子"]');
      check('新成员不是内置', c.body.user.builtin === false);

      const cd = await get(S.root, `/api/v1/users/${childId}/dirs`);
      check(
        '目录尚未创建 → exists:false（不是报错）',
        cd.body.dirs.length === 1 && cd.body.dirs[0].virtual === '/volume1/孩子' && cd.body.dirs[0].exists === false,
      );
      check('回显唯一根', cd.body.root === '/volume1');

      const abs = await put(S.root, `/api/v1/users/${childId}/dirs`, { dirs: ['/etc'] });
      check('绝对路径被拒', abs.status === 400 && abs.body.code === 'BAD_DIR');

      const rootDir = await put(S.root, `/api/v1/users/${childId}/dirs`, { dirs: [''] });
      check('★ 不能把「根下全部」分给成员', rootDir.status === 400 && rootDir.body.code === 'ROOT_DIR_NOT_ASSIGNABLE');

      const d = await post(S.root, '/api/v1/users', { name: '爸爸' });
      dadId = d.body.user.id;
      const conflict = await put(S.root, `/api/v1/users/${dadId}/dirs`, { dirs: ['孩子/爸爸'] });
      check('★ 与他人目录嵌套 → 409', conflict.status === 409 && conflict.body.code === 'DIR_CONFLICT');

      const sib = await put(S.root, `/api/v1/users/${dadId}/dirs`, { dirs: ['爸爸'] });
      check('名字前缀相同但不同目录 → 允许', sib.status === 200);

      const selfnest = await put(S.root, `/api/v1/users/${childId}/dirs`, { dirs: ['孩子', '孩子/照片'] });
      check('自嵌套 → 409', selfnest.status === 409 && selfnest.body.code === 'DIR_CONFLICT');

      const dedupe = await put(S.root, `/api/v1/users/${childId}/dirs`, { dirs: ['孩子', '孩子'] });
      check('重复项去重后通过', dedupe.status === 200 && dedupe.body.dirs.length === 1);

      const fam = await put(S.root, `/api/v1/users/${FAMILY_ID}/dirs`, { dirs: [''] });
      check('内置「家庭」仍是根内全量', fam.status === 200 && fam.body.dirs[0].virtual === '/volume1');

      const notFound = await get(S.root, '/api/v1/users/nope/dirs');
      check('不存在的成员 → 404', notFound.status === 404);
    }

    /* ---------------- D ---------------- */
    section('D · 路径隔离（服务端强制，客户端只是提示）');
    let childToken = null;
    {
      childToken = await issueToken(S.root, '孩子手机', childId, 'full');

      const d0 = await get(childToken, '/api/v1/dirs');
      check(
        '孩子只被分配到一个目录',
        d0.body.dirs.length === 1 && d0.body.dirs[0].virtual === '/volume1/孩子' && d0.body.assigned === true,
      );

      const before = await upload(childToken, '/volume1/孩子/照片/a.jpg', Buffer.from('hello-child'));
      check(
        '★ 分配目录还没创建 → 409 MEMBER_DIR_MISSING（创建权只在管理员）',
        before.init.status === 409 && before.init.body.code === 'MEMBER_DIR_MISSING',
      );
      const leaked = await fsp.stat(diskOf('/volume1/孩子')).catch(() => null);
      check('★ 被拒时不会顺手把目录建出来', leaked === null);

      const prefix = await upload(childToken, '/volume1/孩子2/照片/a.jpg', Buffer.from('x'));
      check('★ 前缀陷阱：写不进 /volume1/孩子2', prefix.init.status === 403 && prefix.init.body.code === 'OUT_OF_MEMBER_DIR');

      const other = await upload(childToken, '/volume1/爸爸/a.jpg', Buffer.from('x'));
      check('写不进别的成员目录', other.init.status === 403 && other.init.body.code === 'OUT_OF_MEMBER_DIR');

      const outRoot = await upload(childToken, '/other/a.jpg', Buffer.from('x'));
      check('写不进唯一根之外', outRoot.init.status === 403);

      const mkBad = await post(childToken, '/api/v1/fs/mkdir', { parent: '/volume1', name: '孩子2' });
      check('★ 设备令牌不能建目录（副模式不自主创建）', mkBad.status === 403 && mkBad.body.code === 'ROOT_ONLY');

      // 管理员点「创建并分配」
      const mk = await post(S.root, '/api/v1/fs/mkdir', { parent: '/volume1', name: '孩子' });
      check('管理员可显式创建', mk.status === 201 && mk.body.path === '/volume1/孩子');

      const d1 = await get(childToken, '/api/v1/dirs');
      check('创建后 exists:true', d1.body.dirs[0].exists === true);

      const ok = await upload(childToken, '/volume1/孩子/照片/2026/photo.jpg', Buffer.from('child-photo'));
      check('分配目录内可上传', ok.complete?.status === 200, ok.complete ? '' : JSON.stringify(ok.init.body));
      const st = await fsp.stat(diskOf('/volume1/孩子/照片/2026/photo.jpg')).catch(() => null);
      check('★ 子目录链被自动建出来（分配目录之下）', st?.isFile() === true);

      const lsOut = await get(childToken, '/api/v1/fs/list?path=/volume1');
      check('★ 设备令牌不能浏览整根', lsOut.status === 403 && lsOut.body.code === 'OUT_OF_MEMBER_DIR');
      const lsIn = await get(childToken, '/api/v1/fs/list?path=/volume1/孩子');
      check('设备令牌可浏览自己的目录', lsIn.status === 200);

      const famList = await get(famToken, '/api/v1/fs/list?path=/volume1');
      check('★ 老成员（dirs=[""]）仍可浏览整根 —— 升级无感', famList.status === 200);
      const famUpload = await upload(famToken, '/volume1/普通文件.txt', Buffer.from('legacy-ok'));
      check('★ 老成员仍可上传到根内任意位置', famUpload.complete?.status === 200);

      const pub = await upload(S.root, '/volume1/公共/共享.txt', Buffer.from('shared'));
      check('管理员可上传到公共区', pub.complete?.status === 200);

      const delBad = await del(childToken, '/api/v1/files?path=/volume1/公共/共享.txt');
      check('★ 不能删别人目录里的文件', delBad.status === 403 && delBad.body.code === 'OUT_OF_MEMBER_DIR');

      const delOk = await del(S.root, '/api/v1/files?path=/volume1/公共/共享.txt');
      check('管理员可删（进回收站）', delOk.status === 200);

      const tb = await get(childToken, '/api/v1/trash');
      check('回收站看不到别人的条目', tb.body.items.length === 0);

      const restBad = await post(childToken, '/api/v1/trash/restore', { ids: [delOk.body.id] });
      check('★ 不能恢复别人的回收站条目', restBad.body.restored.length === 0 && restBad.body.failed.length === 1);
    }

    /* ---------------- E ---------------- */
    section('E · 拍摄时间（上报 → 磁盘 mtime → 索引）');
    {
      const taken = Date.UTC(2020, 5, 1, 8, 0, 0);
      const r = await upload(childToken, '/volume1/孩子/照片/2026/taken.jpg', Buffer.from('taken-photo'), { takenAt: taken });
      check('带拍摄时间上传成功', r.complete?.status === 200);

      const ls = await get(childToken, '/api/v1/files?path=/volume1/孩子/照片/2026');
      const hit = ls.body.files.find((f) => f.name === 'taken.jpg');
      check('索引里记下拍摄时间', hit?.takenAt === taken, `takenAt=${hit?.takenAt}`);

      const st = await fsp.stat(diskOf('/volume1/孩子/照片/2026/taken.jpg'));
      check(
        '★ 磁盘 mtime 也是拍摄时间（DSM 里显示的才是对的）',
        Math.abs(st.mtimeMs - taken) < 2000,
        new Date(st.mtimeMs).toISOString(),
      );

      // 单位搞错（秒当毫秒）必须被丢弃 —— 否则整批照片会落到 1970 年且不报错
      const wrong = await upload(childToken, '/volume1/孩子/照片/2026/wrong-unit.jpg', Buffer.from('wrong-unit'), {
        takenAt: 1577836800,
      });
      check('脏值不影响上传本身', wrong.complete?.status === 200);
      const ls2 = await get(childToken, '/api/v1/files?path=/volume1/孩子/照片/2026&q=wrong-unit');
      const hit2 = ls2.body.files.find((f) => f.name === 'wrong-unit.jpg');
      check('★ 秒当毫秒的脏值不入索引（takenAt=null）', hit2?.takenAt === null, `takenAt=${hit2?.takenAt}`);

      const empty = await upload(childToken, '/volume1/孩子/照片/2026/empty.jpg', Buffer.alloc(0), { takenAt: taken });
      check('0 字节文件也走这条路', empty.init.status === 200 && empty.init.body.instant === true);
      const stE = await fsp.stat(diskOf('/volume1/孩子/照片/2026/empty.jpg'));
      check('0 字节文件也设了拍摄时间', Math.abs(stE.mtimeMs - taken) < 2000);
    }
  } finally {
    await S.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'─'.repeat(56)}`);
  console.log(`通过 ${results.length - failed.length} / ${results.length}`);
  if (failed.length) {
    console.log('\n失败用例：');
    for (const f of failed) console.log(`  ✗ ${f.name}`);
    console.log('\n服务端日志尾部：');
    console.log(S.log().split('\n').slice(-25).join('\n'));
    console.log(`\n现场保留在 ${DATA_DIR}`);
    for (const d of EXTRA_DIRS) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
    process.exit(1);
  }
  const gone = await fsp
    .rm(DATA_DIR, { recursive: true, force: true })
    .then(() => true)
    .catch((e) => {
      console.log(`⚠️ 现场没删掉（${e?.code || e?.message}），留在 ${DATA_DIR}`);
      return false;
    });
  for (const d of EXTRA_DIRS) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  console.log(gone ? '全部通过，测试数据已清理。' : '全部通过，但现场未清理干净。');
}

run().catch((e) => {
  console.error('\n测试异常终止：', e.stack || e.message);
  try {
    if (S) console.error('\n服务端日志尾部：\n' + S.log().split('\n').slice(-30).join('\n'));
  } catch {}
  console.error(`\n现场保留在 ${DATA_DIR}`);
  try {
    S?.child?.kill();
  } catch {}
  process.exit(1);
});
