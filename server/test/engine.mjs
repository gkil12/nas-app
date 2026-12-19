import { spawn } from 'node:child_process';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/** HTTP contract tests for the PiGallery2 3.8.0 adapter. Fixtures follow
 * upstream 940d328089a4c9fda92655b43568388f47a89da7 (UserRouter, ContentWrapper).
 * These tests exercise our proxy; a real image smoke check remains separate. */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const RESULTS_DIR = path.join(SERVER_DIR, 'data-test-engine');
const FAMILY_ID = 'family';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

/** 所有见过的响应体。最后专门用来查「凭据有没有泄漏到任何接口」 */
const SEEN = [];

/* ═══════════════════ 假 PiGallery2 ═══════════════════ */

const ADMIN_USER = 'engineadmin';
const ADMIN_PW = 'ENGINE-SECRET-PW';

/** 引擎里的目录树。键是**引擎侧**路径，`*` = 图片根（对应我们的唯一根） */
const TREE = {
  '*': { dirs: ['爸爸', '孩子'], media: [] },
  '/爸爸': { dirs: ['2026'], media: ['a.jpg', 'b.jpg'] },
  '/爸爸/2026': { dirs: [], media: ['c.jpg'] },
  '/孩子': { dirs: [], media: ['x.jpg'] },
  '/media-types': { dirs: [], media: ['sample.mp3', 'sample.mov', 'sample.jpg', 'sample.pdf'] },
  // 专门给「并发首屏」用例用的一个干净成员目录（见第 7 节）
  '/并发': { dirs: [], media: ['p1.jpg', 'p2.jpg'] },
};

/** 这个媒体路径在假引擎里真的存在吗。不存在要**如实 404** ——
 *  否则「引擎 404 → 我们 404」这条映射就永远测不出来（假引擎会陪我们一起假装成功）。 */
function mediaExists(enginePath) {
  const dir = path.posix.dirname(enginePath);
  const name = path.posix.basename(enginePath);
  return Boolean(TREE[dir]?.media.includes(name));
}

/**
 * 引擎的路径权限语义（§2.3）：`/孩子*` 含该目录**及其所有子目录**，
 * `/孩子` 只含目录本身。这里按同样的语义实现，**故意不含** `startsWith('/孩子')`
 * 那种前缀匹配 —— 否则 `/孩子2` 会被当成 `/孩子` 的子目录，
 * 而隔离失效恰恰就是这么发生的（服务端 `within()` 的注释里记着同一个坑）。
 */
function patternAllows(pattern, p) {
  if (pattern === '/*') return p.startsWith('/');
  const base = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
  if (base === '/') return p.startsWith('/');
  return p === base || p.startsWith(base + '/');
}
const allowedFor = (perms, p) => {
  if (p === '*') return true; // 根本身永远列得出（引擎会自行过滤其中的内容）
  const dir = path.posix.dirname(p);
  return (perms || []).some((pt) => patternAllows(pt, p) || patternAllows(pt, dir));
};

const send = (res, status, obj) => {
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length });
  res.end(buf);
};
const readBody = (req) =>
  new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => resolve(s));
  });

async function startFakeEngine() {
  const st = {
    users: new Map([[ADMIN_USER, { password: ADMIN_PW, permissions: ['/*'], role: 'Admin' }]]),
    sessions: new Set(),
    bySession: new Map(),
    logins: [], // 登录过的用户名，按顺序
    attempts: 0, // 已认证请求数（含被拒的）
    sizes: [], // 请求过的缩略图尺寸
    lastSearch: null,
    signatureMissing: 0,
    denyNext403: false,
    always401: false,
    hang: false,
    sidSeq: 0,
  };
  const hangTimers = new Set();

  const server = http.createServer(async (req, res) => {
    res.on('error', () => {});
    try {
      const url = new URL(req.url, 'http://fake');
      const p = url.pathname;

      /* ── 控制端点（无鉴权，只有测试用） ── */
      if (p.startsWith('/__fake/')) {
        const body = (await readBody(req)) || '{}';
        if (p === '/__fake/state') {
          return send(res, 200, {
            users: [...st.users].map(([name, v]) => ({ name, ...v })),
            logins: st.logins,
            attempts: st.attempts,
            sizes: st.sizes,
            lastSearch: st.lastSearch,
            signatureMissing: st.signatureMissing,
          });
        }
        if (p === '/__fake/drop-sessions') {
          st.sessions.clear();
          st.bySession.clear();
        }
        if (p === '/__fake/deny403') st.denyNext403 = true;
        if (p === '/__fake/always401') st.always401 = !!JSON.parse(body).on;
        if (p === '/__fake/hang') st.hang = !!JSON.parse(body).on;
        return send(res, 200, { ok: true });
      }

      /* ── 登录 ── */
      if (p === '/pgapi/user/login') {
        if (req.method !== 'POST') return send(res, 405, { error: { code: 'METHOD', message: 'POST only' } });
        if (st.hang) return hangForever(res);
        const body = JSON.parse((await readBody(req)) || '{}');
        const c = body.loginCredential || {};
        const rec = st.users.get(c.username);
        if (!rec || rec.password !== c.password) {
          // 真实引擎的失败形状：`{ error: { code, message } }`
          return send(res, 401, { error: { code: 'AUTHENTICATION_FAILED', message: 'wrong credentials' } });
        }
        const sid = `sid-${++st.sidSeq}`;
        st.sessions.add(sid);
        st.bySession.set(sid, c.username);
        st.logins.push(c.username);
        res.setHeader('set-cookie', [`pigallery2-session=${sid}; Path=/; HttpOnly`, `pigallery2-session.sig=signed-${sid}; Path=/; HttpOnly`]);
        return send(res, 200, { result: { id: rec.id ?? 1, name: c.username, role: rec.role } });
      }

      /* ── 以下全部需要签名 Cookie 会话 ── */
      st.attempts++;
      if (st.hang) return hangForever(res);
      if (st.always401) return send(res, 401, { error: { code: 'SESSION_EXPIRED', message: 'session not found' } });
      const sid = /(?:^|; )pigallery2-session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
      const who = sid ? st.bySession.get(sid) : null;
      if (!who || !st.sessions.has(sid)) {
        return send(res, 401, { error: { code: 'SESSION_EXPIRED', message: 'session not found' } });
      }
      // Both cookie-session cookies must be forwarded.
      if (!(req.headers.cookie || '').includes(`pigallery2-session.sig=signed-${sid}`)) {
        st.signatureMissing++;
        return send(res, 401, {error: {message: 'unsigned session'}});
      }
      if (st.denyNext403) {
        st.denyNext403 = false;
        return send(res, 403, { error: { code: 'NOT_AUTHORIZED', message: 'no access to this directory' } });
      }

      const isAdmin = who === ADMIN_USER;
      const perms = st.users.get(who)?.permissions ?? [];

      /* ── 用户管理 ── */
      if (p === '/pgapi/user/list' && req.method === 'GET') {
        if (!isAdmin) return send(res, 403, { error: { code: 'NOT_AUTHORIZED', message: 'admin only' } });
        return send(res, 200, { result: [...st.users.keys()].map((name) => ({ name, id: st.users.get(name).id ?? 1 })) });
      }
      if (p === '/pgapi/user' && req.method === 'PUT') {
        if (!isAdmin) return send(res, 403, { error: { code: 'NOT_AUTHORIZED', message: 'admin only' } });
        const nu = JSON.parse((await readBody(req)) || '{}').newUser || {};
        if (!nu.name) return send(res, 400, { error: { code: 'BAD_USER', message: 'name required' } });
        if (st.users.has(nu.name)) return send(res, 409, { error: { code: 'USER_EXISTS', message: 'already exists' } });
        if (nu.role !== 2 || nu.overrideAllowBlockList !== true || !Array.isArray(nu.allowDirectoryList)) return send(res, 400, { error: {message: 'invalid user contract'} });
        st.users.set(nu.name, { id: st.users.size + 1, password: nu.password, permissions: nu.allowDirectoryList.map(d => d.value === '*' ? '/*' : '/' + d.value.replace(/\/\*$/, '*')), role: nu.role });
        return send(res, 200, { result: { name: nu.name } });
      }
      if (p.startsWith('/pgapi/user/') && (req.method === 'POST' || req.method === 'DELETE')) {
        if (!isAdmin) return send(res, 403, { error: { code: 'NOT_AUTHORIZED', message: 'admin only' } });
        const id = Number(p.split('/')[3]);
        const name = [...st.users.keys()].find(name => (st.users.get(name).id ?? 1) === id);
        if (!st.users.has(name)) return send(res, 404, { error: { code: 'NOT_FOUND', message: 'no such user' } });
        if (req.method === 'DELETE') {
          st.users.delete(name);
          return send(res, 200, { result: { name } });
        }
        const u = JSON.parse((await readBody(req)) || '{}').settings || {};
        if (u.allowDirectoryList) st.users.get(name).permissions = u.allowDirectoryList.map(d => d.value === '*' ? '/*' : '/' + d.value.replace(/\/\*$/, '*'));
        return send(res, 200, { result: { name } });
      }
      if (p === '/pgapi/user/me') {
        if (!isAdmin) return send(res, 403, { error: { code: 'NOT_AUTHORIZED', message: 'admin only' } });
        return send(res, 200, { result: { name: who } });
      }

      /* ── 目录与媒体 ── */
      const CP = '/pgapi/gallery/content';
      if (p === CP || p.startsWith(CP + '/')) {
        const segs = p.slice(CP.length).split('/').filter(Boolean).map(decodeURIComponent);
        let size = null;
        if (segs.length && ['320', '1080', '2160'].includes(segs[segs.length - 1])) size = ({320:'small',1080:'medium',2160:'large'})[segs.pop()];
        // 根目录：`content/*`（我们的适配器用 `*` 表示图片根，见 src/engine.js 的 ENGINE_ROOT）。
        // 假引擎必须按同一个约定解码，否则测出来的是「两边约定一致」，而不是「我们的逻辑对」。
        const enginePath =
          segs.length === 0 || (segs.length === 1 && segs[0] === '*') ? '*' : '/' + segs.join('/');
        if (!allowedFor(perms, enginePath)) {
          return send(res, 403, { error: { code: 'NOT_AUTHORIZED', message: 'no access to this path' } });
        }
        if (enginePath !== '*' && /\.[a-z0-9]+$/i.test(enginePath) && !mediaExists(enginePath)) {
          return send(res, 404, { error: { code: 'NOT_FOUND', message: `no such media: ${enginePath}` } });
        }
        if (size) {
          st.sizes.push({ path: enginePath, size });
          const buf = Buffer.from(`THUMB:${size}:${enginePath}`);
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length });
          return res.end(buf);
        }
        if (enginePath !== '*' && /\.[a-z0-9]+$/i.test(enginePath)) {
          const buf = Buffer.from(`ORIGINAL:${enginePath}`);
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length });
          return res.end(buf);
        }
        const node = TREE[enginePath];
        if (!node) return send(res, 404, { error: { code: 'NOT_FOUND', message: `no such directory: ${enginePath}` } });
        return send(res, 200, {
          result: { map: { keywords: ['测试'] }, directory: {
            directories: node.dirs.map((n) => ({
              name: n,
              path: enginePath === '*' ? `/${n}` : `${enginePath}/${n}`,
            })),
            media: node.media.map((n) => ({
              n, m: {s: 4242, t: 1700000000, d: [640,480], k: [0]},
            })),
          } },
        });
      }

      /* ── 搜索 / 联想 / 重索引 ── */
      if (p.startsWith('/pgapi/search/')) {
        const dto = JSON.parse(decodeURIComponent(p.slice('/pgapi/search/'.length)));
        st.lastSearch = dto;
        const out = [];
        for (const [k, v] of Object.entries(TREE)) {
          if (k === '*' || !allowedFor(perms, k)) continue;
          for (const m of v.media) {
            out.push({ n: m, directory: {path: '/', name: k.slice(1)}, m: {s: 4242, t: 1700000000} });
          }
        }
        return send(res, 200, { result: {map:{}, searchResult:{media:out}} });
      }
      if (p.startsWith('/pgapi/autocomplete/')) {
        return send(res, 200, { result: ['假日', '家人'] });
      }
      if (p === '/pgapi/admin/jobs/scheduled/Indexing/start' && req.method === 'POST') {
        return send(res, 200, { result: { ok: true } });
      }

      return send(res, 404, { error: { code: 'NO_ROUTE', message: p } });
    } catch (e) {
      try {
        send(res, 500, { error: { code: 'FAKE_CRASH', message: e.message } });
      } catch {}
    }

    /** 永不响应：用来验代理层的超时。10 秒后自己收掉，免得进程退不出去 */
    function hangForever(res) {
      const t = setTimeout(() => {
        hangTimers.delete(t);
        try {
          res.destroy();
        } catch {}
      }, 10_000);
      hangTimers.add(t);
      res.on('close', () => {
        clearTimeout(t);
        hangTimers.delete(t);
      });
    }
  });

  const p = await port();
  await new Promise((r) => server.listen(p, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${p}`,
    st,
    state: async () => (await fetch(`http://127.0.0.1:${p}/__fake/state`)).json(),
    ctl: (name, body) =>
      fetch(`http://127.0.0.1:${p}/__fake/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }).then((r) => r.json()),
    close: async () => {
      for (const t of hangTimers) clearTimeout(t);
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

/* ═══════════════════ 起我们的服务端 ═══════════════════ */

async function boot({ dir, extraEnv = {} }) {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'storage'), { recursive: true });
  const p = await port();
  const base = `http://127.0.0.1:${p}`;
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NAS_DATA_DIR: dir,
      NAS_PORT: String(p),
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
    await Promise.race([exited, sleep(3000)]);
  };

  for (let i = 0; i < 150; i++) {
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

/** 一次 API 调用。顺手把所有响应体收进 SEEN，供最后的「凭据不泄漏」检查 */
async function api(inst, token, p, { method = 'GET', body } = {}) {
  const r = await fetch(inst.base + p, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  SEEN.push(text);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

/** 取二进制（缩略图 / 原图） */
async function binary(inst, token, p) {
  const r = await fetch(inst.base + p, { headers: { authorization: `Bearer ${token}` } });
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString('utf8');
  if (text.startsWith('{')) SEEN.push(text);
  return { status: r.status, body: text, headers: r.headers };
}

let ENGINE = null;
let A = null; // 未接入
let B = null; // 接入

/* ═══════════════════ 用例 ═══════════════════ */

async function main() {
  ENGINE = await startFakeEngine();

  /* ─────── 0. 未配置引擎：自研照片层顶上，老接口一个字节都不变 ─────── */
  section('0. 未配置 ENGINE_URL 时，用自研照片层（引擎专属能力如实降级）');
  A = await boot({ dir: path.join(RESULTS_DIR, 'a') });
  {
    const s = await api(A, A.root, '/api/v1/photos/status');
    check('status 回 configured=true 且 mode=native（照片层不再整体消失）', s.status === 200 && s.json.configured === true && s.json.mode === 'native', JSON.stringify(s.json));
    const d = await api(A, A.root, '/api/v1/photos/dir');
    check('dir 照常能列（自研层目录优先，不回 503）', d.status === 200 && d.json.path === '/volume1', `${d.status} ${JSON.stringify(d.json?.path)}`);
    const t = await api(A, A.root, '/api/v1/photos/thumb?path=/volume1/x.jpg');
    check('不存在的图 → 404 NOT_FOUND（而不是「引擎未接入」）', t.status === 404 && t.json.code === 'NOT_FOUND', `${t.status} ${t.json?.code}`);
    const e = await api(A, A.root, '/api/v1/photos/engine');
    check('引擎对账 → 501 NO_ENGINE（没有引擎可对账）', e.status === 501 && e.json.code === 'NO_ENGINE', `${e.status} ${e.json?.code}`);
    const noAuth = await api(A, null, '/api/v1/photos/status');
    check('未带令牌 → 401（新接口没有漏鉴权）', noAuth.status === 401);
    const ping = await api(A, null, '/api/v1/ping');
    check('老接口不受影响', ping.status === 200);
    const u = await api(A, A.root, '/api/v1/users', { method: 'POST', body: { name: '老部署成员' } });
    check('建成员照常成功，且如实回 engine.skipped（没有引擎账号要建）', u.status === 201 && u.json.engine?.skipped === true, JSON.stringify(u.json?.engine));
    await A.kill();
    A = null;
  }

  /* ─────── 1. 接入后的启动自检 ─────── */
  section('1. 接入引擎：启动自检能如实报出');
  B = await boot({
    dir: path.join(RESULTS_DIR, 'b'),
    extraEnv: {
      ENGINE_URL: ENGINE.url,
      ENGINE_ADMIN_USER: ADMIN_USER,
      ENGINE_ADMIN_PASSWORD: ADMIN_PW,
      ENGINE_API_PATH: '/pgapi',
      ENGINE_SESSION_TTL_MS: String(3600_000),
      ENGINE_TIMEOUT_MS: '600',
    },
  });
  check('启动日志有 ✓ 照片引擎 一行', /✓\s*照片引擎/.test(B.log()), (B.log().match(/照片引擎.*/) ?? [''])[0].trim());
  {
    const s = await api(B, B.root, '/api/v1/photos/status');
    check('status 回 configured=true 且只回 mode（不暴露引擎地址）', s.status === 200 && s.json.configured === true && s.json.mode === 'member' && !JSON.stringify(s.json).includes(ENGINE.url), JSON.stringify(s.json));
  }

  /* ─────── 2. 目录浏览 + 路径映射 ─────── */
  section('2. 目录浏览与「我们的路径 → 引擎路径」映射');
  let dad = null;
  {
    const list = await api(B, B.root, '/api/v1/users');
    check('成员列表里「家庭」是内置成员', list.status === 200 && list.json.users.some((u) => u.builtin));

    const r0 = await api(B, B.root, '/api/v1/photos/dir');
    check('主令牌看到的是唯一根（根内全量）', r0.status === 200 && r0.json.path === '/volume1', `${r0.status} ${r0.json?.path}`);
    check('我们的根映射成引擎的图片根常量', r0.json.enginePath === '/', r0.json?.enginePath);
    check('根下两个目录', r0.json.directories.map((d) => d.name).join(',') === '爸爸,孩子', JSON.stringify(r0.json.directories));

    // 内置「家庭」成员的 dirs 是 ['']（升级前的历史归属）→ 也应看到整根
    const famTok = await api(B, B.root, '/api/v1/tokens', { method: 'POST', body: { name: '家庭手机', userId: FAMILY_ID } });
    const r1 = await api(B, famTok.json.token, '/api/v1/photos/dir');
    check('内置「家庭」成员的令牌默认看到根（dirs=[""] 的老语义）', r1.status === 200 && r1.json.path === '/volume1', `${r1.status} ${r1.json?.path ?? r1.json?.code}`);

    // 建成员「爸爸」并给它一把设备令牌
    const cu = await api(B, B.root, '/api/v1/users', { method: 'POST', body: { name: '爸爸' } });
    check('建成员时自动建引擎账号', cu.status === 201 && cu.json.engine?.ok === true, JSON.stringify(cu.json?.engine));
    const tk = await api(B, B.root, '/api/v1/tokens', { method: 'POST', body: { name: '爸爸的手机', userId: cu.json.user.id } });
    dad = { id: cu.json.user.id, token: tk.json.token };

    const r2 = await api(B, dad.token, '/api/v1/photos/dir');
    check('成员默认看到「自己的目录」', r2.status === 200 && r2.json.path === `/volume1/爸爸`, `${r2.status} ${r2.json?.path}`);
    check('成员路径映射去掉根前缀', r2.json.enginePath === '/爸爸', r2.json.enginePath);
    check('成员目录下两个媒体', r2.json.media.map((m) => m.name).join(',') === 'a.jpg,b.jpg', JSON.stringify(r2.json.media.map((m) => m.name)));
    check('子目录也在', r2.json.directories.map((d) => d.name).join(',') === '2026');
    check('子目录路径拼成虚拟路径', r2.json.directories[0].path === '/volume1/爸爸/2026', r2.json.directories[0].path);
    const m0 = r2.json.media[0];
    check('媒体字段整形（拍摄时间/宽高/关键词）', m0.takenAt === 1700000000000 && m0.width === 640 && m0.keywords[0] === '测试', JSON.stringify(m0));

    const r3 = await api(B, dad.token, '/api/v1/photos/dir?path=' + encodeURIComponent('/volume1/爸爸/2026'));
    check('指定子目录', r3.status === 200 && r3.json.media[0]?.name === 'c.jpg' && r3.json.enginePath === '/爸爸/2026', JSON.stringify(r3.json.media));

    const typed = await api(B, B.root, '/api/v1/photos/dir?path=' + encodeURIComponent('/volume1/media-types'));
    const typeMap = Object.fromEntries((typed.json?.media || []).map((item) => [item.name, item.type]));
    check('媒体目录按音频/视频/照片扩展名分类并排除文档', typeMap['sample.mp3'] === 'audio' && typeMap['sample.mov'] === 'video' && typeMap['sample.jpg'] === 'photo' && !('sample.pdf' in typeMap), JSON.stringify(typeMap));
  }

  /* ─────── 3. 第二层隔离 ─────── */
  section('3. 第二层隔离（我们这一侧，转发之前就拦）');
  {
    const cases = [
      ['越到别的成员目录', '/volume1/孩子', 'OUT_OF_MEMBER_DIR'],
      ['越到根本身', '/volume1', 'OUT_OF_MEMBER_DIR'],
      ['越到根外面', '/etc', 'OUT_OF_ROOT'],
      ['用 .. 绕回去', '/volume1/爸爸/../孩子', 'OUT_OF_MEMBER_DIR'],
      ['前缀陷阱：爸爸2 不是爸爸的子目录', '/volume1/爸爸2/照片', 'OUT_OF_MEMBER_DIR'],
    ];
    for (const [name, target, code] of cases) {
      const r = await api(B, dad.token, '/api/v1/photos/dir?path=' + encodeURIComponent(target));
      check(name, r.status === 403 && r.json.code === code, `${r.status} ${r.json?.code}`);
    }
    const bad = await api(B, dad.token, '/api/v1/photos/dir?path=relative/path');
    check('非绝对路径 → 400', bad.status === 400, `${bad.status} ${bad.json?.code}`);

    // 冻结的成员（dirs 为空）= 一律拒绝，而不是回落到「根内全量」
    const cu = await api(B, B.root, '/api/v1/users', { method: 'POST', body: { name: '待冻结' } });
    const tk = await api(B, B.root, '/api/v1/tokens', { method: 'POST', body: { name: '待冻结的手机', userId: cu.json.user.id } });
    await api(B, B.root, `/api/v1/users/${cu.json.user.id}/dirs`, { method: 'PUT', body: { dirs: [] } });
    const frozen = await api(B, tk.json.token, '/api/v1/photos/dir');
    check('未分配存储位置的成员 → 403 NO_DIR_ASSIGNED', frozen.status === 403 && frozen.json.code === 'NO_DIR_ASSIGNED', `${frozen.status} ${frozen.json?.code}`);

    // 即使虚拟路径位于成员目录内，也不能沿 NAS 磁盘上的目录符号链接读到别的成员。
    const storage = path.join(RESULTS_DIR, 'b', 'storage');
    await fsp.mkdir(path.join(storage, '爸爸'), { recursive: true });
    await fsp.mkdir(path.join(storage, '孩子'), { recursive: true });
    const linkPath = path.join(storage, '爸爸', '越权链接');
    await fsp.symlink(path.join(storage, '孩子'), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await api(B, dad.token, '/api/v1/photos/dir?path=' + encodeURIComponent('/volume1/爸爸/越权链接'));
    check('成员照片目录中的符号链接不能越权读其他成员目录', linked.status === 403 && linked.json.code === 'SYMLINK_ESCAPE', `${linked.status} ${linked.json?.code}`);
    await fsp.rm(linkPath, { recursive: true, force: true });
  }

  /* ─────── 4. 缩略图 / 原图：流式直出 ─────── */
  section('4. 缩略图与原图（原头号缺口）');
  {
    const t = await binary(B, dad.token, '/api/v1/photos/thumb?path=' + encodeURIComponent('/volume1/爸爸/a.jpg'));
    check('缩略图 200 且二进制直出', t.status === 200 && t.body === 'THUMB:small:/爸爸/a.jpg', `${t.status} ${t.body}`);
    check('正确带 content-type', t.headers.get('content-type') === 'image/jpeg', t.headers.get('content-type'));
    check('缩略图可缓存（同路径不可变）', /private, max-age=86400/.test(t.headers.get('cache-control') ?? ''), t.headers.get('cache-control'));

    await binary(B, dad.token, '/api/v1/photos/thumb?path=' + encodeURIComponent('/volume1/爸爸/a.jpg') + '&size=medium');
    const st = await ENGINE.state();
    check('size 按传入值转发', st.sizes.at(-1)?.size === 'medium', JSON.stringify(st.sizes.at(-1)));
    await binary(B, dad.token, '/api/v1/photos/thumb?path=' + encodeURIComponent('/volume1/爸爸/a.jpg') + '&size=../../etc');
    const st2 = await ENGINE.state();
    check('非法 size 回落到 small（不拼进上游 URL）', st2.sizes.at(-1)?.size === 'small', JSON.stringify(st2.sizes.at(-1)));

    const o = await binary(B, dad.token, '/api/v1/photos/original?path=' + encodeURIComponent('/volume1/爸爸/a.jpg'));
    check('原图 200', o.status === 200 && o.body === 'ORIGINAL:/爸爸/a.jpg', `${o.status} ${o.body}`);
    check('原图不缓存', o.headers.get('cache-control') === 'no-store', o.headers.get('cache-control'));

    const np = await binary(B, dad.token, '/api/v1/photos/thumb');
    check('缺少 path → 400 MISSING_PATH', np.status === 400, `${np.status}`);
    const out = await binary(B, dad.token, '/api/v1/photos/thumb?path=' + encodeURIComponent('/volume1/孩子/x.jpg'));
    check('取别家成员的照片 → 403（读路径也过第二层）', out.status === 403, `${out.status}`);

    // 401/403 的语义不能混：引擎自己拒绝时必须是 403，不能被包成 502
    const notFound = await binary(B, dad.token, '/api/v1/photos/original?path=' + encodeURIComponent('/volume1/爸爸/不存在.jpg'));
    const nfRes = await api(B, dad.token, '/api/v1/photos/original?path=' + encodeURIComponent('/volume1/爸爸/不存在.jpg'));
    check('引擎 404 如实透传 404', nfRes.status === 404 && nfRes.json.code === 'ENGINE_NOT_FOUND', `${nfRes.status} ${nfRes.json?.code}`);
    check('（原图 404 的二进制路径也没漏成 200）', notFound.status === 404, `${notFound.status}`);
  }

  /* ─────── 5. 第一层：引擎侧 403 如实透传 ─────── */
  section('5. 第一层（引擎侧路径权限）拦下时必须报 403，不能报「引擎坏了」');
  {
    await ENGINE.ctl('deny403');
    const r = await api(B, dad.token, '/api/v1/photos/dir?path=' + encodeURIComponent('/volume1/爸爸'));
    check('引擎 403 → 我们回 403 ENGINE_FORBIDDEN', r.status === 403 && r.json.code === 'ENGINE_FORBIDDEN', `${r.status} ${r.json?.code}`);
    await ENGINE.ctl('deny403');
    const t = await binary(B, dad.token, '/api/v1/photos/thumb?path=' + encodeURIComponent('/volume1/爸爸/a.jpg'));
    check('缩略图路径同样 403', t.status === 403, `${t.status}`);
  }

  /* ─────── 6. 搜索 / 联想 + 时间线 DTO ─────── */
  section('6. 搜索与联想（时间线分页靠它，§4.7）');
  {
    const s = await api(B, dad.token, '/api/v1/photos/search?text=旅&limit=50&offset=0');
    check('搜索 200 且只回自己权限内的媒体', s.status === 200 && s.json.count === 3, `${s.status} count=${s.json?.count}`);
    const st = await ENGINE.state();
    check('DTO 带上了目录范围', st.lastSearch?.list?.[0]?.value === '爸爸/*', JSON.stringify(st.lastSearch?.directory));
    check('搜索使用实际 AND 查询类型', st.lastSearch?.type === 1, JSON.stringify(st.lastSearch?.sorting));
    check('DTO 带上了关键词', st.lastSearch?.list?.some(q => q.type === 100 && q.value === '旅'), String(st.lastSearch?.searchText));
    const a = await api(B, dad.token, '/api/v1/photos/autocomplete?text=假');
    check('联想可用', a.status === 200 && a.json.terms.includes('假日'), JSON.stringify(a.json));
    const aOut = await api(B, dad.token, '/api/v1/photos/autocomplete?text=');
    check('空关键词不白跑一趟上游', aOut.status === 200 && aOut.json.terms.length === 0);
  }

  /* ─────── 7. 懒建号 + 并发去重 + CSRF ─────── */
  section('7. 成员懒建号（含并发去重）与签名 Cookie');
  {
    // 用一个新成员来测「并发首屏」：它的引擎会话还从来没建立过。
    // 拿已经缓存了会话的成员去测，delta 恒为 0 —— 看着通过，其实什么都没验到。
    const cu = await api(B, B.root, '/api/v1/users', { method: 'POST', body: { name: '并发' } });
    const uid = cu.json.user.id;
    const tk = await api(B, B.root, '/api/v1/tokens', { method: 'POST', body: { name: '并发的手机', userId: uid } });
    const before = (await ENGINE.state()).logins.filter((n) => n === uid).length;
    check('这个成员的引擎会话还没建立过', before === 0, `before=${before}`);

    // 画廊首屏：一屏并发拉列表 + 多张缩略图（这里用 6 个并发请求模拟）
    const rs = await Promise.all(Array.from({ length: 6 }, () => api(B, tk.json.token, '/api/v1/photos/dir')));
    check('6 个并发请求全部成功', rs.every((r) => r.status === 200), rs.map((r) => r.status).join(','));
    const after = await ENGINE.state();
    const logins = after.logins.filter((n) => n === uid).length;
    check('并发只登录一次（会话建立也做了去重）', logins === 1, `delta=${logins}`);
    check('全程带着签名 Cookie（引擎侧一次都没拒）', after.signatureMissing === 0, `signatureMissing=${after.signatureMissing}`);

    // 「家庭」这个内置成员在引擎接入前就存在，库里没有凭据 → 第一次访问时懒建
    const famTok = await api(B, B.root, '/api/v1/tokens', { method: 'POST', body: { name: '家庭平板', userId: FAMILY_ID } });
    const famDir = await api(B, famTok.json.token, '/api/v1/photos/dir');
    check('内置「家庭」成员也能懒建并浏览', famDir.status === 200, `${famDir.status} ${famDir.json?.code ?? ''}`);
    const st3 = await ENGINE.state();
    const famAcc = st3.users.find((u) => u.name === FAMILY_ID);
    check('引擎里确实建了「家庭」的账号', Boolean(famAcc));
    check('内置「家庭」的引擎权限是 /*（根内全量，升级前的语义）', JSON.stringify(famAcc?.permissions) === '["/*"]', JSON.stringify(famAcc?.permissions));
    const dadAcc = st3.users.find((u) => u.name === dad.id);
    check('成员的引擎权限带尾星号（含子目录，漏了会看不到里面的照片）', JSON.stringify(dadAcc?.permissions) === '["/爸爸*"]', JSON.stringify(dadAcc?.permissions));
    check('引擎账号名 = 成员 id（一份映射，不做二次转换）', dadAcc?.name === dad.id);
  }

  /* ─────── 8. 改分配 → 同步引擎权限 + 作废会话 ─────── */
  section('8. 改分配后同步引擎侧权限（不同步就是静默断链）');
  {
    const r = await api(B, B.root, `/api/v1/users/${dad.id}/dirs`, { method: 'PUT', body: { dirs: ['新地盘'] } });
    check('响应里如实回引擎同步结果', r.status === 200 && r.json.engine?.ok === true, JSON.stringify(r.json?.engine));
    const st = await ENGINE.state();
    check('引擎侧权限跟着改了', JSON.stringify(st.users.find((u) => u.name === dad.id)?.permissions) === '["/新地盘*"]', JSON.stringify(st.users.find((u) => u.name === dad.id)?.permissions));

    // 权限变了必须换会话：不换的话引擎可能还在用登录时算出的旧权限。
    // 注意**不能**拿「旧目录被拒」来验这件事 —— 它在我们的闸门前就被拦下了，
    // 根本到不了引擎，于是 delta 恒为 0（第一版就是这么骗过自己的）。
    // 必须用**真的会打到引擎**的那次请求。
    const before = (await ENGINE.state()).logins.filter((n) => n === dad.id).length;
    const newDir = await api(B, dad.token, '/api/v1/photos/dir?path=' + encodeURIComponent('/volume1/新地盘'));
    const after = (await ENGINE.state()).logins.filter((n) => n === dad.id).length;
    check('改分配后缓存会话被作废并重登', after - before === 1, `delta=${after - before}`);

    // 新目录在**引擎侧**确实被放行了：假引擎里没有这个目录，所以回 404 而不是 403。
    // 404 与 403 的差别正是「放行了但东西不在」与「权限不够」的差别 ——
    // 假如 permissions 没同步，这里会是 403，而界面上你不会发现任何异常。
    check('新目录在引擎侧被放行（回 404 而非 403，说明 permissions 真的改了）', newDir.status === 404, `${newDir.status} ${newDir.json?.code}`);

    const oldDir = await api(B, dad.token, '/api/v1/photos/dir?path=' + encodeURIComponent('/volume1/爸爸'));
    check('旧目录立刻不可达（我们这一层先拦）', oldDir.status === 403 && oldDir.json.code === 'OUT_OF_MEMBER_DIR', `${oldDir.status} ${oldDir.json?.code}`);

    // 改回来，后面的用例继续用
    await api(B, B.root, `/api/v1/users/${dad.id}/dirs`, { method: 'PUT', body: { dirs: ['爸爸'] } });
  }

  /* ─────── 9. 删成员 → 回收引擎账号 ─────── */
  section('9. 删成员时回收引擎账号（不然引擎里留一个带权限的孤儿）');
  {
    const cu = await api(B, B.root, '/api/v1/users', { method: 'POST', body: { name: '小弟' } });
    const id = cu.json.user.id;
    const has1 = (await ENGINE.state()).users.some((u) => u.name === id);
    check('建成员时引擎里也有了', has1);
    const d = await api(B, B.root, `/api/v1/users/${id}`, { method: 'DELETE' });
    check('删除成功且引擎回收成功', d.status === 200 && d.json.engine?.ok === true, JSON.stringify(d.json?.engine));
    const has2 = (await ENGINE.state()).users.some((u) => u.name === id);
    check('引擎里已经没有了', !has2);
  }

  /* ─────── 10. 对账接口 ─────── */
  section('10. 一致性对账（把「漏配」这个不报错的断链变成一张清单）');
  {
    const r = await api(B, B.root, '/api/v1/photos/engine');
    check('对账 200', r.status === 200 && r.json.ok === true, `${r.status}`);
    check('引擎可达', r.json.engineReachable === true);
    check('没有漏配的成员', r.json.missing.length === 0, JSON.stringify(r.json.missing));
    check('没有我们认不出的引擎账号', (r.json.orphans ?? []).length === 0, JSON.stringify(r.json.orphans));
    const fam = r.json.members.find((m) => m.builtin);
    check('对账里给了「期望的引擎权限」（不给就没法比对）', JSON.stringify(fam?.expectedPermissions) === '["/*"]', JSON.stringify(fam?.expectedPermissions));
    const notRoot = await api(B, dad.token, '/api/v1/photos/engine');
    check('对账只给管理员（设备令牌 → 403）', notRoot.status === 403, `${notRoot.status}`);
  }

  /* ─────── 11. 会话过期 → 缓存刷新（单独一个短 TTL 的实例） ─────── */
  section('11. 我们自己的会话 TTL 到期后会重登');
  {
    const C = await boot({
      dir: path.join(RESULTS_DIR, 'c'),
      extraEnv: {
        ENGINE_URL: ENGINE.url,
        ENGINE_ADMIN_USER: ADMIN_USER,
        ENGINE_ADMIN_PASSWORD: ADMIN_PW,
        ENGINE_SESSION_TTL_MS: '700',
        ENGINE_TIMEOUT_MS: '600',
      },
    });
    await api(C, C.root, '/api/v1/photos/dir');
    const b1 = (await ENGINE.state()).logins.filter((n) => n === ADMIN_USER).length;
    await sleep(1000);
    const r = await api(C, C.root, '/api/v1/photos/dir');
    const b2 = (await ENGINE.state()).logins.filter((n) => n === ADMIN_USER).length;
    check('TTL 内不重登、过期后重登一次', r.status === 200 && b2 - b1 === 1, `delta=${b2 - b1}`);
    await C.kill();
  }

  /* ─────── 12. 引擎侧把会话踢掉 → 自动重登一次（且只一次） ─────── */
  section('12. 引擎侧会话失效：掉缓存重登，但**只重试一次**');
  {
    await ENGINE.ctl('drop-sessions');
    const b1 = (await ENGINE.state()).logins.filter((n) => n === ADMIN_USER).length;
    const r = await api(B, B.root, '/api/v1/photos/dir');
    const b2 = (await ENGINE.state()).logins.filter((n) => n === ADMIN_USER).length;
    check('被踢掉后自动重登并成功', r.status === 200 && b2 - b1 === 1, `${r.status} delta=${b2 - b1}`);

    // 引擎持续 401（比如账号被停用）：必须只重试一次，不能死循环
    await ENGINE.ctl('always401', { on: true });
    const a1 = (await ENGINE.state()).attempts;
    const t0 = Date.now();
    const r2 = await api(B, B.root, '/api/v1/photos/dir');
    const a2 = (await ENGINE.state()).attempts;
    const dt = Date.now() - t0;
    await ENGINE.ctl('always401', { on: false });
    check('持续 401 → 502 ENGINE_SESSION_FAILED（不是 500、也不是含糊的失败）', r2.status === 502 && r2.json.code === 'ENGINE_SESSION_FAILED', `${r2.status} ${r2.json?.code}`);
    check('恰好两次尝试（原始 + 一次重试），没有死循环', a2 - a1 === 2, `attempts=${a2 - a1}`);
    check('没有把请求挂住', dt < 3000, `${dt}ms`);
  }

  /* ─────── 13. 引擎卡住 → 超时，而不是把请求挂死 ─────── */
  section('13. 引擎卡住时有超时，不会把单进程的服务拖住');
  {
    await ENGINE.ctl('hang', { on: true });
    const t0 = Date.now();
    const r = await api(B, B.root, '/api/v1/photos/dir');
    const dt = Date.now() - t0;
    await ENGINE.ctl('hang', { on: false });
    check('超时 → 502 ENGINE_TIMEOUT', r.status === 502 && r.json.code === 'ENGINE_TIMEOUT', `${r.status} ${r.json?.code}`);
    check('在我们配置的 600ms 附近就返回了', dt < 3000, `${dt}ms`);
  }

  /* ─────── 14. 引擎整个挂掉：降级而不是连锁失败 ─────── */
  section('14. 引擎不可达时的降级');
  {
    const pwSnapshot = (await ENGINE.state()).users.map((u) => u.password);
    await ENGINE.close();

    const r = await api(B, B.root, '/api/v1/photos/dir');
    check('浏览 → 502 ENGINE_UNREACHABLE（并指明去查容器）', r.status === 502 && r.json.code === 'ENGINE_UNREACHABLE', `${r.status} ${r.json?.code}`);

    const cu = await api(B, B.root, '/api/v1/users', { method: 'POST', body: { name: '引擎挂了也能建' } });
    check('引擎挂了**照样能建成员**（成员是本地概念）', cu.status === 201, `${cu.status}`);
    check('但如实回报「引擎建号失败」，不静默', cu.json.engine?.ok === false && Boolean(cu.json.engine.error), JSON.stringify(cu.json?.engine));
    const newId = cu.json.user.id;

    const rec = await api(B, B.root, '/api/v1/photos/engine');
    check('对账接口自己降级：200 + engineReachable=false + 带上错误', rec.status === 200 && rec.json.engineReachable === false && Boolean(rec.json.error), `${rec.status} reachable=${rec.json?.engineReachable}`);
    check('并把漏配的成员指名道姓列出来', rec.json.missing.includes(newId), JSON.stringify(rec.json.missing));

    const del = await api(B, B.root, `/api/v1/users/${newId}`, { method: 'DELETE' });
    check('引擎挂了也能删成员', del.status === 200, `${del.status}`);

    /* ─────── 15. 凭据不泄漏 ─────── */
    section('15. 引擎凭据不泄漏到任何接口响应');
    const all = SEEN.join('\n');
    check('管理员口令从不出现在任何响应里', !all.includes(ADMIN_PW));
    check('成员的引擎口令从不出现在任何响应里', !pwSnapshot.some((pw) => pw && all.includes(pw)), `${pwSnapshot.length} 个成员口令`);
    check('响应里没有 engine_password / enginePassword 字段', !/engine_?password/i.test(all));
    const users = await api(B, B.root, '/api/v1/users');
    check('成员列表只回 id/name/dirs，不带引擎字段', !/engine/i.test(JSON.stringify(users.json.users)), JSON.stringify(users.json.users[0]));
    await B.kill();
    B = null;
  }
}

main()
  .catch((e) => {
    console.error('\n测试崩了：', e);
    results.push({ name: '（测试自身异常）' + e.message, ok: false });
  })
  .finally(async () => {
    try {
      await A?.kill();
    } catch {}
    try {
      await B?.kill();
    } catch {}
    try {
      await ENGINE?.close();
    } catch {}
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${'─'.repeat(56)}`);
    console.log(`通过 ${results.length - failed.length} / ${results.length}`);
    if (failed.length) {
      console.log('\n失败用例：');
      for (const f of failed) console.log(`  ✗ ${f.name}`);
      // 失败就**留现场**：数据目录里有那一轮的 meta.db（含引擎凭据映射）与假引擎的日志，
      // 清掉之后再想复现就得从头再来一遍。
      console.log(`\n现场保留在 ${RESULTS_DIR}（未清理）`);
      process.exit(1);
    }
    // 成功才清。放在最后（上面所有服务都已退出）——
    // Windows 上还开着的 -wal/-shm 会让 rm 失败，那样就会静默留下一个现场。
    let cleaned = false;
    for (let i = 0; i < 5; i++) {
      try {
        await fsp.rm(RESULTS_DIR, { recursive: true, force: true });
        cleaned = true;
        break;
      } catch {
        await sleep(300);
      }
    }
    console.log(cleaned ? '全部通过，测试数据已清理。' : `全部通过，但临时目录没删掉：${RESULTS_DIR}`);
    process.exit(0);
  });
