import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * 端到端验收：真起服务、真写磁盘、真算 sha256。
 * 覆盖三条命脉链路（秒传 / 断点续传 / 越权防护）与常规 CRUD。
 *
 *   node test/e2e.mjs
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(SERVER_DIR, 'data-test');
/** `bootExtra()` 起的附加实例的数据目录名。收尾必须一并清掉，否则每跑一次留两个。 */
const EXTRA_DIRS = [];
const CHUNK = 4 * 1024 * 1024;

/** 清掉 `bootExtra()` 留下的数据目录。成功与失败两条路都要清：它们只是空实例，没有排错价值。 */
async function cleanExtraDirs() {
  for (const d of EXTRA_DIRS) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let BASE = '';
let TOKEN = '';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);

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

async function boot() {
  await fsp.rm(DATA_DIR, { recursive: true, force: true });
  // 真实部署里这个目录由 docker volume 提供；测试里手动备好，等价于「挂载已配对」。
  // 服务端刻意不会自己创建它，所以必须在这里准备好。
  await fsp.mkdir(path.join(DATA_DIR, 'storage'), { recursive: true });
  const port = await pickPort();
  BASE = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NAS_DATA_DIR: DATA_DIR,
      NAS_PORT: String(port),
      NAS_HOST: '127.0.0.1',
      // 显式指定落点，不依赖内置默认，也隔离本机可能存在的 config.json。
      // 顺带把 NAS_ROOTS 这条部署通路也覆盖了（Docker 部署用的就是它）。
      NAS_CONFIG: path.join(DATA_DIR, 'no-such-config.json'),
      NAS_ROOTS: `/volume1:${path.join(DATA_DIR, 'storage')}`,
      GUEST_INBOX_DATA_DIR: path.join(DATA_DIR, 'guest-inbox'),
      GUEST_INBOX_UPLOAD_DIR: path.join(DATA_DIR, 'guest-inbox-files'),
      GUEST_INBOX_ARCHIVE_DIR: path.join(DATA_DIR, 'guest-inbox-archive'),
      // 接入端点目录走环境变量这条部署通路（/api/v1/ping 的 access.routes）。
      NAS_ACCESS_ROUTES: 'tailscale=http://100.78.1.2:8686',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/api/v1/ping`);
      if (r.ok) {
        TOKEN = (await fsp.readFile(path.join(DATA_DIR, 'token.txt'), 'utf8')).trim();
        return { child, log: () => log };
      }
    } catch {}
    await sleep(100);
  }
  throw new Error(`服务启动失败：\n${log}`);
}

const auth = () => ({ authorization: `Bearer ${TOKEN}` });
const api = (p, opt = {}) =>
  fetch(BASE + p, { ...opt, headers: { ...auth(), 'content-type': 'application/json', ...(opt.headers || {}) } });
const jbody = async (r) => {
  try {
    return await r.json();
  } catch {
    return null;
  }
};

/**
 * 在服务端的数据库文件里搜一段明文。
 *
 * 用来证明「令牌只存哈希」。这个性质从接口外观上完全看不出来 ——
 * 只有当备份介质被人拿到时才会暴露，而本项目的备份方式就是
 * 「把 data 目录整个拷走」，所以值得用一条测试钉死。
 * SQLite 处于 WAL 模式，最近的写入在 -wal 里，两个文件都要扫。
 */
function dbContains(needle) {
  const parts = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const p = path.join(DATA_DIR, 'meta.db' + suffix);
    if (fs.existsSync(p)) parts.push(fs.readFileSync(p));
  }
  return Buffer.concat(parts).includes(Buffer.from(needle, 'utf8'));
}

/**
 * 再起一个实例，用于验证「启动期配置」类特性（目前是配额）。
 * 与主实例共用同一套启动逻辑，只是数据目录、端口和额外环境变量不同。
 */
async function bootExtra(extraEnv) {
  const dir = path.join(SERVER_DIR, `data-test-extra-${Date.now().toString(36)}`);
  EXTRA_DIRS.push(dir);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'storage'), { recursive: true });
  const port = await pickPort();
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

  const base = `http://127.0.0.1:${port}`;
  // 起了 TLS 的实例不能用 http 探测 —— 会一直等到超时，看起来像「启动失败」
  const probe = extraEnv.NAS_TLS_KEY
    ? () => httpsJson(port, '/api/v1/ping').catch(() => null)
    : () => fetch(`${base}/api/v1/ping`).catch(() => null);
  for (let i = 0; i < 120; i++) {
    const r = await probe();
    if (r?.status === 200) {
      const token = (await fsp.readFile(path.join(dir, 'token.txt'), 'utf8')).trim();
      return { base, port, token, child, dir, tls: Boolean(extraEnv.NAS_TLS_KEY), log: () => log };
    }
    await sleep(100);
  }
  throw new Error(`附加实例启动失败（${JSON.stringify(extraEnv)}）：\n${log}`);
}

/**
 * 用 https 发一次请求。
 *
 * 不用 fetch：undici 的 fetch 无法在不引入 `undici` 包的前提下放宽证书校验，
 * 而自签证书在测试里必须放宽 —— 我们验的是「TLS 通道能跑业务」，
 * 不是「openssl 造出来的证书能被系统信任」。
 */
function httpsJson(port, pathname, { method = 'GET', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        rejectUnauthorized: false,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, body: parsed, text, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 造一张自签证书。openssl 缺失时返回 null，调用方跳过这一段而不是假装通过 */
function makeSelfSignedCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const r = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
    { stdio: 'ignore' },
  );
  if (r.status !== 0 || !fs.existsSync(key) || !fs.existsSync(cert)) return null;
  return { key, cert };
}

async function init(payload) {
  const r = await api('/api/v1/uploads/init', { method: 'POST', body: JSON.stringify(payload) });
  return { status: r.status, body: await jbody(r) };
}
async function putChunk(id, idx, buf) {
  const r = await api(`/api/v1/uploads/${id}/chunks/${idx}`, {
    method: 'PUT',
    body: buf,
    headers: { 'content-type': 'application/octet-stream' },
  });
  return { status: r.status, body: await jbody(r) };
}
async function complete(id) {
  const r = await api(`/api/v1/uploads/${id}/complete`, { method: 'POST', body: '{}' });
  return { status: r.status, body: await jbody(r) };
}
async function setSettings(patch) {
  const r = await api('/api/v1/settings', { method: 'POST', body: JSON.stringify(patch) });
  return { status: r.status, body: await jbody(r) };
}

const storageRoot = () => path.join(DATA_DIR, 'storage');
const diskPath = (virtual) => path.join(storageRoot(), ...virtual.replace(/^\/volume1\//, '').split('/'));

let LOG = () => '(服务未启动)';
let CHILD = null;

async function run() {
  const { child, log } = await boot();
  CHILD = child;
  LOG = log;
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    try {
      child.kill();
    } catch {}
    // 等它真的退出再往下走。Windows 上子进程还开着 SQLite 的 -wal/-shm，文件被占用，
    // 紧随其后的 rm 必然失败 —— 而那个 rm 挂着 .catch(() => {})，删不掉就一声不响地
    // 留下一个约 2.5 MB 的现场。超时兜底，免得收尾卡死。
    await Promise.race([exited, sleep(3000)]);
  };

  try {
    section('0 · 统一 NAS 服务内的访客收件');
    {
      const adminList = await api('/api/v1/guest-inbox/admin/collections');
      const adminData = await jbody(adminList);
      check('NAS 主令牌直接读取访客邀请', adminList.status === 200 && Array.isArray(adminData?.collections), `${adminList.status}`);

      const deviceRecord = await api('/api/v1/tokens', { method: 'POST', body: JSON.stringify({ name: 'guest-inbox-test-device' }) }).then(jbody);
      const deviceList = await fetch(`${BASE}/api/v1/guest-inbox/admin/collections`, { headers: { authorization: `Bearer ${deviceRecord.token}` } });
      check('家庭设备令牌不能管理访客邀请', deviceList.status === 403, `${deviceList.status}`);
      await api(`/api/v1/tokens/${deviceRecord.id}?purge=1`, { method: 'DELETE' });

      const privateLogin = await api('/api/v1/guest-inbox/admin/login', { method: 'POST', body: JSON.stringify({ password: 'anything' }) });
      check('统一服务不再提供独立拾光管理员登录', privateLogin.status === 404, `${privateLogin.status}`);

      const created = await api('/api/v1/guest-inbox/admin/collections', {
        method: 'POST',
        body: JSON.stringify({ title: '统一后端验收', maxTotalBytes: 1024 * 1024, maxFileBytes: 512 * 1024, maxFiles: 4 }),
      });
      const createdData = await jbody(created);
      check('NAS 主令牌创建访客邀请', created.status === 201 && Boolean(createdData?.collection?.slug), `${created.status} ${JSON.stringify(createdData)}`);

      if (createdData?.collection?.slug) {
        const publicResponse = await fetch(`${BASE}/api/v1/guest-inbox/public/collections/${encodeURIComponent(createdData.collection.slug)}`);
        const visitorLogin = await fetch(`${BASE}/api/v1/guest-inbox/public/collections/${encodeURIComponent(createdData.collection.slug)}/session`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        }).then(jbody);
        const visitorSession = await fetch(`${BASE}/api/v1/guest-inbox/session`, { headers: { authorization: `Bearer ${visitorLogin.token}` } });
        const publicPage = await fetch(`${BASE}/r/${encodeURIComponent(createdData.collection.slug)}`);
        const asset = await fetch(`${BASE}/guest-inbox-assets/styles.css`);
        const adminPage = await fetch(`${BASE}/admin`);
        const adminScript = await fetch(`${BASE}/guest-inbox-assets/app.js`);
        const adminSource = await adminScript.text();
        check('访客公开接口不要求 NAS 令牌', publicResponse.status === 200, `${publicResponse.status}`);
        check('访客专属会话在统一 API 下可正常续用', visitorLogin.token?.startsWith('g_') && visitorSession.status === 200, `${visitorSession.status}`);
        check('分享页由 NAS 服务同源托管', publicPage.status === 200 && /\<div id="app"/.test(await publicPage.text()), `${publicPage.status}`);
        check('分享页静态资源由 NAS 服务托管', asset.status === 200 && (asset.headers.get('content-type') || '').includes('text/css'), `${asset.status}`);
        check('拾光网页管理入口仍由 NAS 同源托管', adminPage.status === 200 && (await adminPage.text()).includes('/guest-inbox-assets/app.js'), `${adminPage.status}`);
        check('网页管理登录复用 NAS 管理员会话 API', adminSource.includes('/api/v1/admin/login') && adminSource.includes('/api/v1/admin/logout'), 'NAS login/logout routes');
      }
    }

    section('1 · 连通性与鉴权');
    {
      const ping = await fetch(`${BASE}/api/v1/ping`).then((r) => r.json());
      check('ping 免鉴权可访问', ping.ok === true, `version=${ping.version}`);
      check('ping 声明支持分片续传', ping.features?.resumableChunks === true);
      check('ping 不泄露数据', !JSON.stringify(ping).includes('token'));
      check('ping 返回 access 接入协商块', ping.access?.version === 1 && ping.access?.listen?.ipv6 === false, `routeKinds=${ping.access?.capabilities?.routeKinds}`);
      check('ping access 不冒充能力', ping.access?.capabilities?.ipv6 === false && ping.access?.capabilities?.trustedProxy === false);
      check('ping access 携带 NAS_ACCESS_ROUTES', ping.access?.routes?.length === 1 && ping.access.routes[0].kind === 'tailscale', JSON.stringify(ping.access?.routes));
      check('health 免鉴权探活', (await fetch(`${BASE}/api/v1/health`).then((r) => r.json())).ok === true);

      const noTok = await fetch(`${BASE}/api/v1/stats`);
      check('无令牌访问被拒 401', noTok.status === 401);
      const badTok = await fetch(`${BASE}/api/v1/stats`, { headers: { authorization: 'Bearer wrong' } });
      check('错误令牌被拒 401', badTok.status === 401);
      const okTok = await api('/api/v1/stats');
      check('正确令牌可访问', okTok.status === 200);

      const noRoute = await api('/api/v1/nope');
      check('未知路由 404', noRoute.status === 404);
      const wrongMethod = await api('/api/v1/fs/mkdir');
      check('方法不允许 405', wrongMethod.status === 405);

      // 主令牌曾经被明文打进启动日志。日志是「会被复制、会被贴出去」的地方
      // （docker logs、求助时的截图、日志采集器），凭据不该出现在那里。
      // 这条断言把「不许再打出来」钉死 —— 改回去就红。
      check('启动日志不含主令牌明文', !LOG().includes(TOKEN), `日志 ${LOG().length} 字节`);
      check('启动日志只给令牌前缀并说明已隐藏', LOG().includes(TOKEN.slice(0, 8)) && LOG().includes('已隐藏'));
    }

    section('2 · 路径白名单与越权防护');
    {
      const cases = [
        ['/volume1/../../etc/passwd', '.. 穿越'],
        ['/etc/passwd', '白名单之外的绝对路径'],
        ['relative/path', '非绝对路径'],
        ['/volume2/media/x', '未配置的卷'],
      ];
      for (const [p, label] of cases) {
        const r = await api(`/api/v1/fs/list?path=${encodeURIComponent(p)}`);
        check(`${label} 被拒`, r.status === 400 || r.status === 403, `status=${r.status}`);
      }
      const r2 = await api('/api/v1/fs/list?path=%2Fvolume1%2F..%2F..%2Fwindows');
      check('编码后的穿越同样被拒', r2.status === 400 || r2.status === 403);

      const evil = await init({ name: 'evil.bin', size: 10, remotePath: '/etc/evil.bin' });
      check('上传落点越界被拒', evil.status === 403 || evil.status === 400, `status=${evil.status}`);

      const esc = await init({ name: 'x.bin', size: 10, remotePath: '/volume1/phone-backup/../../../../etc/x.bin' });
      check('上传落点 .. 穿越被拒', esc.status === 400 || esc.status === 403);

      const sneak = await init({ name: '../../sneak.bin', size: 10, parent: '/volume1/phone-backup' });
      check('文件名取末段并净化', sneak.body?.path === '/volume1/phone-backup/sneak.bin', sneak.body?.path);

      const nul = await init({ name: 'a\u0000b.bin', size: 10, parent: '/volume1/phone-backup' });
      check('控制字符被剔除', nul.body?.path === '/volume1/phone-backup/ab.bin', nul.body?.path);
    }

    section('3 · 目录浏览与新建');
    {
      const mk = await api('/api/v1/fs/mkdir', {
        method: 'POST',
        body: JSON.stringify({ parent: '/volume1/phone-backup', name: '相册归档' }),
      });
      check('新建目录 201', mk.status === 201, (await jbody(mk))?.path);

      const dup = await api('/api/v1/fs/mkdir', {
        method: 'POST',
        body: JSON.stringify({ parent: '/volume1/phone-backup', name: '相册归档' }),
      });
      check('重复建目录 409', dup.status === 409);

      const list = await api('/api/v1/fs/list?path=%2Fvolume1').then((r) => r.json());
      check('列根目录成功', list.path === '/volume1' && Array.isArray(list.entries));
      check('根目录列出 phone-backup', list.entries.some((e) => e.name === 'phone-backup' && e.type === 'dir'));
      check('目录条目带 writable 标记', typeof list.entries[0]?.writable === 'boolean');
      check('返回卷剩余空间', typeof list.space?.free === 'number', `${(list.space.free / 1073741824).toFixed(2)} GB`);

      const st = await api('/api/v1/fs/stat?path=%2Fvolume1%2Fphone-backup').then((r) => r.json());
      check('stat 预检可写性', st.exists === true && st.writable === true);
    }

    section('4 · 分片上传 + 断点续传（核心）');
    const big = crypto.randomBytes(10 * 1024 * 1024 + 12345);
    const bigSha = sha256(big);
    const vp = '/volume1/phone-backup/相册归档/大文件 测试.bin';
    let uploadId = '';
    {
      const r1 = await init({ name: '大文件 测试.bin', size: big.length, sha256: bigSha, remotePath: vp, deviceId: 'dev-1' });
      check('init 通过', r1.status === 200 && r1.body.instant === false, r1.body?.uploadId?.slice(0, 8));
      check('分片数正确 (10MB+12KB → 3 片)', r1.body.totalChunks === 3, `totalChunks=${r1.body.totalChunks} chunkSize=${r1.body.chunkSize}`);
      uploadId = r1.body.uploadId;

      const c0 = await putChunk(uploadId, 0, big.subarray(0, CHUNK));
      check('分片 0 落盘', c0.status === 200 && c0.body.bytes === CHUNK);

      const c1 = await putChunk(uploadId, 1, big.subarray(CHUNK, 2 * CHUNK));
      check('分片 1 落盘', c1.status === 200);

      // 模拟 App 被杀：进程没了，但服务端位图还在
      const r2 = await init({ name: '大文件 测试.bin', size: big.length, sha256: bigSha, remotePath: vp, deviceId: 'dev-1' });
      check('重新 init 命中续传', r2.body.resumed === true, `received=[${r2.body.received}]`);
      check('已收分片位图准确', JSON.stringify(r2.body.received) === '[0,1]');
      check('已收字节数正确', r2.body.receivedBytes === 2 * CHUNK);
      check('复用同一个 uploadId', r2.body.uploadId === uploadId);

      const wrongLen = await putChunk(uploadId, 0, Buffer.alloc(1024));
      check('分片长度不符被拒 400', wrongLen.status === 400, wrongLen.body?.code);

      const c2 = await putChunk(uploadId, 2, big.subarray(2 * CHUNK));
      check('补齐末片', c2.status === 200 && c2.body.bytes === big.length - 2 * CHUNK);

      const done = await complete(uploadId);
      check('complete 成功', done.status === 200 && done.body.ok === true);
      check('返回的 sha256 与本地一致', done.body.sha256 === bigSha);

      const onDisk = await fsp.readFile(diskPath(done.body.path));
      check('磁盘文件字节数一致', onDisk.length === big.length, `${onDisk.length} B`);
      check('磁盘文件内容 sha256 一致', sha256(onDisk) === bigSha);

      const idem = await complete(uploadId);
      check('complete 幂等', idem.status === 200 && idem.body.alreadyDone === true);
    }

    section('5 · 秒传与内容级去重');
    {
      // —— 默认策略 content：这份内容别处已经有了，就不再保存第二份 ——
      const vp2 = '/volume1/phone-backup/相册归档/重复副本.bin';
      const r = await init({ name: '重复副本.bin', size: big.length, sha256: bigSha, remotePath: vp2 });
      check('同内容异落点 → 秒传命中', r.body.instant === true, `reason=${r.body.reason}`);
      check('默认策略下不重复保存', r.body.reason === 'dedup-skip', `reason=${r.body.reason}`);
      check('回报已有那份的真实位置', r.body.path === vp, r.body.path);
      check('单独给出 existingPath 供界面提示', r.body.existingPath === vp, String(r.body.existingPath));
      const notCreated = await fsp.stat(diskPath(vp2)).then(() => false, () => true);
      check('目标位置确实没有多出文件', notCreated);

      // —— 目标位置**自己**就有 ——那是 same-path，不该报成「别处已有」——
      const again = await init({ name: '大文件 测试.bin', size: big.length, sha256: bigSha, remotePath: vp });
      check('原落点重复提交 → 直接标记完成', again.body.instant === true, `reason=${again.body.reason}`);
      check('原落点判为 same-path', again.body.reason === 'same-path', again.body.reason);
      check('same-path 不报 existingPath', again.body.existingPath === undefined, String(again.body.existingPath));

      const h = await api(`/api/v1/files/hash/${bigSha}`).then((r) => r.json());
      check('哈希索引只剩一份（没留副本）', h.found === true && h.copies.length === 1, `${h.copies.length} 份`);
    }

    section('5b · 去重策略可切换（link / off）');
    {
      // link：变一份到目标位置，硬链接、零额外占用 —— v1.0.3 之前的默认行为，
      // 现在退居可选项，但能力不能丢，所以这里显式钉住
      const vp3 = '/volume1/phone-backup/相册归档/链接副本.bin';
      const setLink = await setSettings({ dedupMode: 'link' });
      check('切到 link 策略', setLink.status === 200 && setLink.body.dedupMode === 'link', setLink.body?.dedupMode);

      const r = await init({ name: '链接副本.bin', size: big.length, sha256: bigSha, remotePath: vp3 });
      check('link 策略下走硬链接', r.body.instant === true && r.body.reason === 'dedup-link', `reason=${r.body.reason}`);
      const s1 = await fsp.stat(diskPath(vp));
      const s2 = await fsp.stat(diskPath(vp3));
      check('硬链接共享 inode（不额外占空间）', s1.ino === s2.ino, `ino=${s1.ino}/${s2.ino}`);
      const f = await fsp.readFile(diskPath(r.body.path));
      check('链接出来的文件内容正确', sha256(f) === bigSha && f.length === big.length);

      // off：不做内容级判定，老老实实传一份
      const setOff = await setSettings({ dedupMode: 'off' });
      check('切到 off 策略', setOff.status === 200 && setOff.body.dedupMode === 'off');
      const vp4 = '/volume1/phone-backup/相册归档/不去重副本.bin';
      const r4 = await init({ name: '不去重副本.bin', size: big.length, sha256: bigSha, remotePath: vp4 });
      check('off 策略下照传一份', r4.body.instant === false && Boolean(r4.body.uploadId), `instant=${r4.body.instant}`);
      await api(`/api/v1/uploads/${r4.body.uploadId}`, { method: 'DELETE' });

      // 非法值必须报错，不能静默忽略 —— 静默忽略的症状是「设置了但不生效」
      const bad = await setSettings({ dedupMode: 'nonsense' });
      check('非法去重策略被拒 400', bad.status === 400 && bad.body.code === 'BAD_POLICY', bad.body?.code);

      // 收尾：恢复默认，免得扰动后面几节
      const back = await setSettings({ dedupMode: 'content' });
      check('策略可复位', back.body.dedupMode === 'content');
    }

    section('5c · 数据库缺记录时的真实内容比对（原「重复上传没去重」的根因）');
    {
      // 模拟「用户手动拷进 NAS」：文件确确实实在盘上，但 files 表里没有它的记录。
      // 原先的判定只查数据库，于是这种情况被当成新文件 —— 白传一遍，末了再
      // keep-both 给出一份 x (1).bin。这条钉的就是那个缺口。
      const outside = '/volume1/phone-backup/手动拷贝/chunchu-样本.bin';
      const abs = diskPath(outside);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, big);

      const before = await api(`/api/v1/files/hash/${bigSha}`).then((r) => r.json());
      check('动手前：索引里确实没有这条', !before.copies.some((c) => c.path === outside), `${before.copies.length} 份`);

      const r = await init({ name: 'chunchu-样本.bin', size: big.length, sha256: bigSha, remotePath: outside });
      check('库里没记录也能认出是同内容', r.body.instant === true, `reason=${r.body.reason}`);
      check('判为 same-path', r.body.reason === 'same-path', r.body.reason);
      check('标记出这是实算比对的结果', r.body.verified === true, String(r.body.verified));

      const after = await api(`/api/v1/files/hash/${bigSha}`).then((r) => r.json());
      check('顺手补上了索引记录', after.copies.some((c) => c.path === outside), `${after.copies.length} 份`);

      // 尺寸对不上时不该去读那个文件：结果一定不同，白读一遍几 GB
      const other = crypto.randomBytes(4096);
      const r2 = await init({
        name: 'chunchu-样本.bin', size: other.length, sha256: sha256(other), remotePath: outside,
      });
      check('同名但尺寸不符 → 不算重复', r2.body.instant === false, `reason=${r2.body.reason}`);
      await api(`/api/v1/uploads/${r2.body.uploadId}`, { method: 'DELETE' });
    }

    section('6 · 冲突处理与校验失败');
    {
      const other = crypto.randomBytes(1024 * 1024);
      const r1 = await init({ name: '大文件 测试.bin', size: other.length, sha256: sha256(other), remotePath: vp });
      await putChunk(r1.body.uploadId, 0, other);
      const done = await complete(r1.body.uploadId);
      check('同名不同内容 → 保留两份', done.status === 200 && done.body.renamed === true, done.body?.path);
      check('新文件自动加序号', /\(1\)/.test(done.body.path || ''));

      const origin = await fsp.readFile(diskPath(vp));
      check('原文件没被覆盖', sha256(origin) === bigSha);

      const bad = await init({ name: 'bad.bin', size: 100, sha256: sha256(Buffer.from('A'.repeat(100))), remotePath: '/volume1/phone-backup/bad.bin' });
      await putChunk(bad.body.uploadId, 0, Buffer.from('B'.repeat(100)));
      const r = await complete(bad.body.uploadId);
      check('声明哈希与实际不符 → 422', r.status === 422, r.body?.code);
      const after = await api(`/api/v1/uploads/${bad.body.uploadId}`).then((x) => x.json());
      check('校验失败后清零位图，迫使重传', after.received.length === 0);

      const miss = await init({ name: 'missing.bin', size: CHUNK * 2, remotePath: '/volume1/phone-backup/相册归档/missing.bin' });
      await putChunk(miss.body.uploadId, 0, Buffer.alloc(CHUNK, 7));
      const m = await complete(miss.body.uploadId);
      check('缺片 complete → 409', m.status === 409 && m.body.code === 'MISSING_CHUNKS');

      const abort = await api(`/api/v1/uploads/${miss.body.uploadId}`, { method: 'DELETE' }).then((x) => x.json());
      check('放弃任务清理成功', abort.ok === true);
      const tmpGone = !fs.existsSync(path.join(DATA_DIR, 'tmp', miss.body.uploadId));
      check('分片暂存目录已清理', tmpGone);

      // 全 0 内容：「声明的哈希」本身就是全零的哈希，所以哈希那一道闸拦不住 ——
      // 三方（客户端算的、客户端声明的、服务端回算的）全部一致，于是静默落盘。
      // 真机出过一次，NAS 上留下一个 127 KB、打不开、界面却说「上传成功」的文件。
      const zeros = Buffer.alloc(8192, 0);
      const zr = await init({
        name: 'zeros.jpg',
        size: zeros.length,
        sha256: sha256(zeros),
        remotePath: '/volume1/phone-backup/zeros.jpg',
      });
      await putChunk(zr.body.uploadId, 0, zeros);
      const zdone = await complete(zr.body.uploadId);
      check('全 0 内容 → 422', zdone.status === 422, `status=${zdone.status}`);
      check('拒绝码是 ZERO_FILL', zdone.body?.code === 'ZERO_FILL', zdone.body?.code);
      check('坏文件没有落进归档', !fs.existsSync(diskPath('/volume1/phone-backup/zeros.jpg')));
      const zAfter = await api(`/api/v1/uploads/${zr.body.uploadId}`).then((x) => x.json());
      check('全 0 被拒后同样清位图', zAfter.received.length === 0);

      // 反向：几百字节的空占位文件是合法的，不能一起拦掉
      const tiny = Buffer.alloc(512, 0);
      const tr = await init({
        name: 'tiny-blank.bin',
        size: tiny.length,
        sha256: sha256(tiny),
        remotePath: '/volume1/phone-backup/tiny-blank.bin',
      });
      await putChunk(tr.body.uploadId, 0, tiny);
      const tdone = await complete(tr.body.uploadId);
      check('小体积全 0 不拦（不误伤）', tdone.status === 200, tdone.body?.code);
    }

    section('7 · 空文件与回收站');
    {
      const e = await init({ name: 'empty.txt', size: 0, sha256: sha256(Buffer.alloc(0)), remotePath: '/volume1/phone-backup/相册归档/empty.txt' });
      check('空文件直接落地', e.body.instant === true && e.body.reason === 'empty');
      const st = await fsp.stat(diskPath(e.body.path));
      check('空文件确实为 0 字节', st.size === 0);

      const before = fs.existsSync(diskPath(vp));
      const del = await api(`/api/v1/files?path=${encodeURIComponent(vp)}`, { method: 'DELETE' }).then((r) => r.json());
      check('删除进入回收站', del.ok === true && del.retentionDays === 30);
      check('原位置文件已移走', before && !fs.existsSync(diskPath(vp)));

      const tr = await api('/api/v1/trash').then((r) => r.json());
      check('回收站有记录', tr.items.some((t) => t.path === vp));

      const lp = await api('/api/v1/files?path=%2Fvolume1%2Fphone-backup').then((r) => r.json());
      check('已归档列表可查询', lp.count >= 2, `${lp.count} 条`);
    }

    section('8 · 设置与冲突策略');
    {
      const s1 = await api('/api/v1/settings').then((r) => r.json());
      check('默认冲突策略为 keep-both', s1.conflictPolicy === 'keep-both');
      const s2 = await api('/api/v1/settings', { method: 'POST', body: JSON.stringify({ conflictPolicy: 'skip' }) }).then((r) => r.json());
      check('可切换为 skip', s2.conflictPolicy === 'skip');
      const bad = await api('/api/v1/settings', { method: 'POST', body: JSON.stringify({ conflictPolicy: 'nonsense' }) });
      check('非法策略被拒 400', bad.status === 400);

      // 落一个真实存在的文件当靶子，验证 skip 生效
      const seed = crypto.randomBytes(2048);
      const seedPath = '/volume1/phone-backup/相册归档/skip-test.bin';
      const s0 = await init({ name: 'skip-test.bin', size: seed.length, sha256: sha256(seed), remotePath: seedPath });
      await putChunk(s0.body.uploadId, 0, seed);
      const s0done = await complete(s0.body.uploadId);
      check('靶子文件已落盘', s0done.status === 200 && fs.existsSync(diskPath(seedPath)));

      const diff = crypto.randomBytes(512);
      const r = await init({ name: 'skip-test.bin', size: diff.length, sha256: sha256(diff), remotePath: seedPath });
      check('skip 策略下同名文件直接跳过', r.body.instant === true && r.body.reason === 'skipped-by-policy', `reason=${r.body.reason}`);
      const kept = await fsp.readFile(diskPath(seedPath));
      check('被跳过的文件未被改写', sha256(kept) === sha256(seed));

      await api('/api/v1/settings', { method: 'POST', body: JSON.stringify({ conflictPolicy: 'keep-both' }) });
      const s3 = await api('/api/v1/settings').then((res) => res.json());
      check('策略可复位', s3.conflictPolicy === 'keep-both');
    }

    section('9 · 回收站恢复');
    {
      const payload = crypto.randomBytes(3000);
      const rp = '/volume1/phone-backup/恢复测试/原件.bin';
      const u = await init({ name: '原件.bin', size: payload.length, sha256: sha256(payload), remotePath: rp, deviceId: 'dev-restore' });
      await putChunk(u.body.uploadId, 0, payload);
      await complete(u.body.uploadId);

      const del = await api(`/api/v1/files?path=${encodeURIComponent(rp)}`, { method: 'DELETE' }).then((r) => r.json());
      check('删除返回回收站 id', typeof del.id === 'string' && del.id.length > 0, del.id);
      check('删除后原位置已腾空', !fs.existsSync(diskPath(rp)));

      const rs = await api('/api/v1/trash/restore', {
        method: 'POST',
        body: JSON.stringify({ id: del.id }),
      }).then((r) => r.json());
      check('恢复成功', rs.ok === true && rs.restored.length === 1, JSON.stringify(rs.failed));
      check('恢复到原路径、未改名', rs.restored[0]?.path === rp, rs.restored[0]?.path);
      check('恢复后磁盘文件回来了', fs.existsSync(diskPath(rp)));
      check('恢复后内容与删除前一致', sha256(await fsp.readFile(diskPath(rp))) === sha256(payload));

      const tr = await api('/api/v1/trash').then((r) => r.json());
      check('恢复后回收站不再有该项', !tr.items.some((t) => t.id === del.id));

      const lf = await api(`/api/v1/files?path=${encodeURIComponent('/volume1/phone-backup/恢复测试')}`).then((r) => r.json());
      const back = lf.files.find((f) => f.path === rp);
      check('恢复的文件重新进入归档清单', Boolean(back));
      check('恢复保留了原始 sha256', back?.sha256 === sha256(payload).slice(0, 16), back?.sha256);
    }

    // 恢复最危险的不是失败，是「把现在的东西覆盖掉」—— 这条专门钉死它
    {
      const vp3 = '/volume1/phone-backup/恢复测试/冲突.bin';
      const oldBytes = crypto.randomBytes(1024);
      const o = await init({ name: '冲突.bin', size: oldBytes.length, sha256: sha256(oldBytes), remotePath: vp3 });
      await putChunk(o.body.uploadId, 0, oldBytes);
      await complete(o.body.uploadId);
      const d = await api(`/api/v1/files?path=${encodeURIComponent(vp3)}`, { method: 'DELETE' }).then((r) => r.json());

      // 原位被一个**内容完全不同**的新文件占用
      const newBytes = crypto.randomBytes(2048);
      const n = await init({ name: '冲突.bin', size: newBytes.length, sha256: sha256(newBytes), remotePath: vp3 });
      await putChunk(n.body.uploadId, 0, newBytes);
      await complete(n.body.uploadId);

      const rs = await api('/api/v1/trash/restore', {
        method: 'POST',
        body: JSON.stringify({ id: d.id }),
      }).then((r) => r.json());
      const newPath = rs.restored[0]?.path;
      check('原位被占用时自动让路', newPath === '/volume1/phone-backup/恢复测试/冲突 (1).bin', newPath);
      check('恢复结果标记了已改名', rs.restored[0]?.renamed === true);
      check('现有文件未被覆盖', sha256(await fsp.readFile(diskPath(vp3))) === sha256(newBytes));
      check('被恢复的旧文件内容完好', sha256(await fsp.readFile(diskPath(newPath))) === sha256(oldBytes));
    }

    // 批量恢复：一项失败不能拖累其余
    {
      const bad = await api('/api/v1/trash/restore', {
        method: 'POST',
        body: JSON.stringify({ ids: ['no-such-id'] }),
      }).then((r) => r.json());
      check('不存在的 id 归入 failed 而非整体报错', bad.ok === false && bad.failed.length === 1, bad.failed[0]?.code);
      const noId = await api('/api/v1/trash/restore', { method: 'POST', body: '{}' });
      check('缺少 id 被拒 400', noId.status === 400, (await jbody(noId))?.code);
    }

    section('10 · 彻底删除、清空与分页');
    {
      const seed = async (name) => {
        const b = crypto.randomBytes(500);
        const v = `/volume1/phone-backup/回收清理/${name}`;
        const r = await init({ name, size: b.length, sha256: sha256(b), remotePath: v });
        await putChunk(r.body.uploadId, 0, b);
        await complete(r.body.uploadId);
        return { v, id: (await api(`/api/v1/files?path=${encodeURIComponent(v)}`, { method: 'DELETE' }).then((x) => x.json())).id };
      };
      const a = await seed('a.bin');
      const b2 = await seed('b.bin');

      const pd = await api(`/api/v1/trash/${a.id}`, { method: 'DELETE' }).then((r) => r.json());
      check('彻底删除单项', pd.ok === true && pd.purged === 1 && pd.freedBytes === 500, `purged=${pd.purged}`);
      const after = await api('/api/v1/trash').then((r) => r.json());
      check('彻底删除后该条目消失', !after.items.some((t) => t.id === a.id));
      check('同批的另一项不受影响', after.items.some((t) => t.id === b2.id));

      const clr = await api('/api/v1/trash', { method: 'DELETE' }).then((r) => r.json());
      check('清空回收站返回清理数量', clr.purged >= 2, `purged=${clr.purged}`);
      const empty = await api('/api/v1/trash').then((r) => r.json());
      check('清空后回收站为空', empty.count === 0 && empty.totalBytes === 0, `count=${empty.count}`);
    }

    // 分页必须在 SQL 层做，且翻页既不重也不漏
    {
      const dir = '/volume1/phone-backup/分页测试';
      const TOTAL = 5;
      for (let i = 0; i < TOTAL; i++) {
        const b = crypto.randomBytes(64 + i);
        const r = await init({ name: `f${i}.bin`, size: b.length, sha256: sha256(b), remotePath: `${dir}/f${i}.bin` });
        await putChunk(r.body.uploadId, 0, b);
        await complete(r.body.uploadId);
      }

      const p1 = await api(`/api/v1/files?path=${encodeURIComponent(dir)}&limit=2&offset=0`).then((r) => r.json());
      check('返回总数 total', p1.total === TOTAL, `total=${p1.total}`);
      check('limit 生效', p1.count === 2 && p1.files.length === 2);
      check('首页 hasMore=true', p1.hasMore === true);
      check('返回 offset 便于客户端核对', p1.offset === 0 && p1.limit === 2);

      const p2 = await api(`/api/v1/files?path=${encodeURIComponent(dir)}&limit=2&offset=2`).then((r) => r.json());
      const p3 = await api(`/api/v1/files?path=${encodeURIComponent(dir)}&limit=2&offset=4`).then((r) => r.json());
      check('末页可以不满', p3.count === 1, `count=${p3.count}`);
      check('末页 hasMore=false', p3.hasMore === false);

      const seen = [...p1.files, ...p2.files, ...p3.files].map((f) => f.path);
      check('翻页无重复', new Set(seen).size === seen.length, `${seen.length} 条`);
      check('翻页无遗漏', seen.length === TOTAL && seen.every((p) => p.startsWith(`${dir}/`)), `${seen.length}/${TOTAL}`);

      const capped = await api(`/api/v1/files?path=${encodeURIComponent(dir)}&limit=99999`).then((r) => r.json());
      check('limit 超上限被夹到 2000', capped.limit === 2000, `limit=${capped.limit}`);
      const neg = await api(`/api/v1/files?path=${encodeURIComponent(dir)}&limit=0&offset=-5`).then((r) => r.json());
      check('非法 limit/offset 被规整而非报错', neg.limit === 200 && neg.offset === 0, `limit=${neg.limit} offset=${neg.offset}`);
    }

    // 目录名里的 % 和 _ 若不当通配符转义，「列这个目录」会静默多出别人的文件
    {
      for (const [d, n] of [['a_b', 'underscore.bin'], ['axb', 'wild.bin']]) {
        const b = crypto.randomBytes(128);
        const r = await init({ name: n, size: b.length, sha256: sha256(b), remotePath: `/volume1/phone-backup/转义/${d}/${n}` });
        await putChunk(r.body.uploadId, 0, b);
        await complete(r.body.uploadId);
      }
      const q = await api(`/api/v1/files?path=${encodeURIComponent('/volume1/phone-backup/转义/a_b')}`).then((r) => r.json());
      check('目录名里的 _ 不被当成通配符', q.count === 1 && q.files[0].path.endsWith('/a_b/underscore.bin'), `count=${q.count}`);
      check('total 也只算这一条', q.total === 1, `total=${q.total}`);
    }

    section('11 · 设备令牌管理（一机一 token，可单独吊销）');
    {
      const list0 = await api('/api/v1/tokens').then((r) => r.json());
      check('初始没有已签发令牌', list0.count === 0 && list0.active === 0, `count=${list0.count}`);

      const created = await api('/api/v1/tokens', {
        method: 'POST',
        body: JSON.stringify({ name: 'iPhone 16', platform: 'ios' }),
      });
      const c = await jbody(created);
      check('签发返回 201', created.status === 201, `status=${created.status}`);
      check('返回明文令牌', typeof c?.token === 'string' && c.token.length >= 40, `len=${c?.token?.length}`);
      check('同时给出可辨认的前缀', c?.tokenPrefix === c?.token?.slice(0, 8));
      check('明确告知只显示一次', /只会显示这一次/.test(c?.warning || ''));

      const dv = (t) => ({ authorization: `Bearer ${t}` });
      check('设备令牌可访问业务接口', (await fetch(`${BASE}/api/v1/stats`, { headers: dv(c.token) })).status === 200);

      const devAdmin = await fetch(`${BASE}/api/v1/tokens`, { headers: dv(c.token) });
      const da = await jbody(devAdmin);
      // 一台普通设备若能管理令牌，等于「手机丢了」从「吊销一台」变成「全部重来」
      check('设备令牌不能管理令牌', devAdmin.status === 403 && da?.code === 'ROOT_ONLY', `${devAdmin.status}/${da?.code}`);

      // 全局上传策略决定「所有人的文件怎么落地」，所以和令牌管理一样只认主令牌。
      // 只断言 403 不够 —— 要证明它真的没被写进去。
      check('设备令牌可读设置', (await fetch(`${BASE}/api/v1/settings`, { headers: dv(c.token) })).status === 200);
      const polBefore = (await api('/api/v1/settings').then((r) => r.json())).conflictPolicy;
      const devSet = await fetch(`${BASE}/api/v1/settings`, {
        method: 'POST',
        headers: { ...dv(c.token), 'content-type': 'application/json' },
        body: JSON.stringify({ conflictPolicy: polBefore === 'skip' ? 'keep-both' : 'skip' }),
      });
      const dsr = await jbody(devSet);
      check('设备令牌不能改全局上传策略', devSet.status === 403 && dsr?.code === 'ROOT_ONLY', `${devSet.status}/${dsr?.code}`);
      const polAfter = (await api('/api/v1/settings').then((r) => r.json())).conflictPolicy;
      check('被拒的策略确实没落库', polAfter === polBefore, `${polBefore} → ${polAfter}`);

      const renamed = await jbody(await api(`/api/v1/tokens/${c.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'iPhone 16 Pro' }) }));
      check('可改名', renamed?.token?.name === 'iPhone 16 Pro');
      check('改名不影响可用性', (await fetch(`${BASE}/api/v1/stats`, { headers: dv(c.token) })).status === 200);

      const rot = await jbody(await api(`/api/v1/tokens/${c.id}/rotate`, { method: 'POST', body: '{}' }));
      check('轮换返回新令牌', Boolean(rot?.token) && rot.token !== c.token);
      check('旧令牌立即失效', (await fetch(`${BASE}/api/v1/stats`, { headers: dv(c.token) })).status === 401);
      check('新令牌可用', (await fetch(`${BASE}/api/v1/stats`, { headers: dv(rot.token) })).status === 200);

      const rev = await jbody(await api(`/api/v1/tokens/${c.id}`, { method: 'DELETE' }));
      check('吊销成功', rev?.ok === true && rev?.revoked === true);

      const afterRevoke = await fetch(`${BASE}/api/v1/stats`, { headers: dv(rot.token) });
      const ar = await jbody(afterRevoke);
      // 「令牌无效」与「令牌已吊销」必须分开报：合成一个错，用户会反复检查一个其实没错的令牌
      check('吊销后拒绝，且与无效令牌区分开', afterRevoke.status === 401 && ar?.code === 'TOKEN_REVOKED', `code=${ar?.code}`);

      const again = await jbody(await api(`/api/v1/tokens/${c.id}`, { method: 'DELETE' }));
      check('重复吊销幂等', again?.ok === true && again?.already === true);

      const restored = await jbody(await api(`/api/v1/tokens/${c.id}/restore`, { method: 'POST', body: '{}' }));
      check('可解除吊销', restored?.restored === true);
      check('解除后原凭据恢复可用', (await fetch(`${BASE}/api/v1/stats`, { headers: dv(rot.token) })).status === 200);

      check('无效令牌报 BAD_TOKEN', (await jbody(await fetch(`${BASE}/api/v1/stats`, { headers: dv('nope') })))?.code === 'BAD_TOKEN');
      check('不存在的 id 返回 404', (await api('/api/v1/tokens/no-such-id', { method: 'DELETE' })).status === 404);
      check('空名被拒', (await api('/api/v1/tokens', { method: 'POST', body: JSON.stringify({ name: '  ' }) })).status === 400);

      // 逃生通道：主令牌不在设备表里，无论设备侧怎么吊销都进得去
      check('主令牌始终有效（逃生通道）', (await api('/api/v1/stats')).status === 200);

      // 令牌明文绝不能落盘。这个属性从外观上看不出来 ——
      // 只有当备份介质泄露时才会暴露，所以必须用测试钉住。
      const listing = await api('/api/v1/tokens').then((r) => r.json());
      check('列表只给前缀，不回明文', listing.tokens.every((t) => !('token' in t) && t.tokenPrefix?.length === 8));
      check('数据库里搜不到令牌明文', !dbContains(rot.token), `扫描了 meta.db${fs.existsSync(path.join(DATA_DIR, 'meta.db-wal')) ? ' + wal' : ''}`);

      const purge = await jbody(await api(`/api/v1/tokens/${c.id}?purge=1`, { method: 'DELETE' }));
      check('purge=1 彻底删除', purge?.purged === true);
      check('彻底删除后列表为空', (await api('/api/v1/tokens').then((r) => r.json())).count === 0);
    }

    section('12 · 统计：类型分布 / 设备排行 / 趋势');
    {
      const dir = '/volume1/phone-backup/统计';
      const specs = [['a.jpg', 512], ['b.mp4', 1024], ['c.pdf', 256], ['noext', 128], ['archive.tar.gz', 64]];
      for (const [n, sz] of specs) {
        const b = crypto.randomBytes(sz);
        const r = await init({ name: n, size: b.length, sha256: sha256(b), remotePath: `${dir}/${n}`, deviceId: 'dev-stats', deviceName: '统计用机', platform: 'android' });
        await putChunk(r.body.uploadId, 0, b);
        await complete(r.body.uploadId);
      }

      const s = await api('/api/v1/stats').then((r) => r.json());
      const bt = Object.fromEntries(s.byType.map((x) => [x.type, x]));
      check('类型分布固定 6 类（顺序稳定，客户端不必为空类准备分支）', s.byType.length === 6, s.byType.map((x) => x.type).join('/'));
      check('jpg → 图片', bt['图片']?.count >= 1, JSON.stringify(bt['图片']));
      check('mp4 → 视频', bt['视频']?.count >= 1);
      check('pdf → 文档', bt['文档']?.count >= 1);
      check('archive.tar.gz 取末段扩展名 → 压缩包', bt['压缩包']?.count >= 1, JSON.stringify(bt['压缩包']));
      check('无扩展名 → 其他', bt['其他']?.count >= 1);
      check('各类型字节之和 = 总字节', s.byType.reduce((a, x) => a + x.bytes, 0) === s.bytes, `${s.byType.reduce((a, x) => a + x.bytes, 0)} vs ${s.bytes}`);

      check('设备排行含刚上报的设备与名字', s.topDevices.some((d) => d.deviceId === 'dev-stats' && d.name === '统计用机'));
      check('设备排行按占用降序', s.topDevices.every((d, i, a) => i === 0 || a[i - 1].bytes >= d.bytes));

      check('概览趋势固定 7 个点', Array.isArray(s.trend) && s.trend.length === 7);
      check('概览趋势补齐空白日（点等距，不跳天）', s.trend.every((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date)));
      check('配额默认不限', s.quota.unlimited === true && s.quota.limitBytes === 0);

      const tr = await api('/api/v1/stats/trend?days=3').then((r) => r.json());
      check('趋势可指定天数', tr.days === 3 && tr.points.length === 3);
      check('趋势日期严格升序', tr.points.every((p, i, a) => i === 0 || a[i - 1].date < p.date), tr.points.map((p) => p.date).join(' '));
      check('趋势合计覆盖刚上传的文件', tr.totalCount >= specs.length, `count=${tr.totalCount}`);
      check('趋势天数超上限被夹到 365', (await api('/api/v1/stats/trend?days=99999').then((r) => r.json())).days === 365);
    }

    section('13 · 搜索');
    {
      const s1 = await api('/api/v1/search?q=archive.tar.gz').then((r) => r.json());
      check('跨目录搜到文件', s1.total >= 1 && s1.files[0].path.endsWith('/archive.tar.gz'), `total=${s1.total}`);
      check('搜索结果带设备归属', s1.files[0].deviceId === 'dev-stats');
      check('搜索不区分大小写', (await api('/api/v1/search?q=A%2EJPG').then((r) => r.json())).total >= 1);

      const short = await api('/api/v1/search?q=a');
      check('搜索词过短被拒', short.status === 400 && (await jbody(short))?.code === 'QUERY_TOO_SHORT');
      check('缺少 q 被拒', (await api('/api/v1/search')).status === 400);

      const none = await api('/api/v1/search?q=zzz-no-such-file-zzz').then((r) => r.json());
      check('无结果返回 0 而不是报错', none.total === 0 && none.files.length === 0);

      // % 若被当通配符，搜「%%」会命中整个归档 —— 不报错，只是结果全错
      const pct = await api(`/api/v1/search?q=${encodeURIComponent('%%')}`).then((r) => r.json());
      check('搜索词里的 % 不被当通配符', pct.total === 0, `total=${pct.total}`);
      const und = await api(`/api/v1/search?q=${encodeURIComponent('__')}`).then((r) => r.json());
      check('搜索词里的 _ 不被当通配符', und.total === 0, `total=${und.total}`);

      // type / device 筛选（统计页下钻）
      const byImg = await api(`/api/v1/search?type=${encodeURIComponent('图片')}`).then((r) => r.json());
      check('按类型筛选：图片命中 a.jpg', byImg.total >= 1 && byImg.files.some((f) => f.name === 'a.jpg'), byImg.files.map((f) => f.name).join(','));
      check('图片结果不混入视频', byImg.files.every((f) => f.name !== 'b.mp4'));
      const byVid = await api(`/api/v1/search?type=${encodeURIComponent('视频')}`).then((r) => r.json());
      check('按类型筛选：视频命中 b.mp4', byVid.total >= 1 && byVid.files.some((f) => f.name === 'b.mp4'), byVid.files.map((f) => f.name).join(','));
      const byArc = await api(`/api/v1/search?type=${encodeURIComponent('压缩包')}`).then((r) => r.json());
      check('按类型筛选：压缩包命中 tar.gz（末段扩展名）', byArc.total >= 1 && byArc.files.some((f) => f.name === 'archive.tar.gz'), byArc.files.map((f) => f.name).join(','));
      const byOther = await api(`/api/v1/search?type=${encodeURIComponent('其他')}`).then((r) => r.json());
      check('按类型筛选：其他命中无扩展名', byOther.total >= 1 && byOther.files.some((f) => f.name === 'noext'), byOther.files.map((f) => f.name).join(','));
      const byDev = await api('/api/v1/search?device=dev-stats').then((r) => r.json());
      check('按设备筛选：全部归属该设备', byDev.total >= 5 && byDev.files.every((f) => f.deviceId === 'dev-stats'), `total=${byDev.total}`);
      const byImgDev = await api(`/api/v1/search?type=${encodeURIComponent('图片')}&device=dev-stats`).then((r) => r.json());
      check('类型 + 设备组合筛选', byImgDev.total >= 1 && byImgDev.files.some((f) => f.name === 'a.jpg') && byImgDev.files.every((f) => f.deviceId === 'dev-stats'));
      check('非法 type 被拒', (await api(`/api/v1/search?type=${encodeURIComponent('不存在')}`)).status === 400);

      // from/to 允许 Unix 秒（10 位）与毫秒（13 位）；10 位以前没 ×1000，等于 1970 年
      const secSince = Math.floor(Date.now() / 1000) - 3600;
      const bySec = await api(`/api/v1/search?type=${encodeURIComponent('图片')}&from=${secSince}`).then((r) => r.json());
      check('10 位 from 按 Unix 秒解析（×1000）', bySec.from === secSince * 1000, `from=${bySec.from}`);
      check('10 位 from 时间筛选命中刚上传的图片', bySec.total >= 1 && bySec.files.some((f) => f.name === 'a.jpg'), `total=${bySec.total}`);
      const byMs = await api(`/api/v1/search?type=${encodeURIComponent('图片')}&from=${secSince * 1000}`).then((r) => r.json());
      check('13 位 from 按毫秒解析', byMs.from === secSince * 1000, `from=${byMs.from}`);

      const inDir = await api(`/api/v1/files?path=${encodeURIComponent('/volume1/phone-backup/统计')}&q=pdf`).then((r) => r.json());
      check('目录内按文件名过滤', inDir.total === 1 && inDir.files[0].name === 'c.pdf', `total=${inDir.total}`);
      check('过滤时 total 同步收窄', inDir.total < 5);
    }

    section('14 · 存储配额（独立实例）');
    {
      const q = await bootExtra({ NAS_QUOTA: '1000' });
      try {
        const h = { authorization: `Bearer ${q.token}`, 'content-type': 'application/json' };
        const post = (p, b) => fetch(q.base + p, { method: 'POST', headers: h, body: JSON.stringify(b) });
        const put = (id, buf) =>
          fetch(`${q.base}/api/v1/uploads/${id}/chunks/0`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${q.token}`, 'content-type': 'application/octet-stream' },
            body: buf,
          });
        const done = (id) => fetch(`${q.base}/api/v1/uploads/${id}/complete`, { method: 'POST', headers: h, body: '{}' });
        const mk = async (name, size) => (await (await post('/api/v1/uploads/init', { name, size, remotePath: `/volume1/${name}` })).json()).uploadId;

        const st = await fetch(`${q.base}/api/v1/stats`, { headers: h }).then((r) => r.json());
        check('配额反映在 stats 里', st.quota.unlimited === false && st.quota.limitBytes === 1000, JSON.stringify(st.quota));
        check('ping 声明配额特性', (await fetch(`${q.base}/api/v1/ping`).then((r) => r.json())).features.quota === true);

        check('未超配额可入队', (await post('/api/v1/uploads/init', { name: 'ok.bin', size: 500, remotePath: '/volume1/ok.bin' })).status === 200);

        const big = await post('/api/v1/uploads/init', { name: 'big.bin', size: 2000, remotePath: '/volume1/big.bin' });
        const bb = await jbody(big);
        check('init 阶段超配额被拒', big.status === 507 && bb?.code === 'QUOTA_EXCEEDED', `${big.status}/${bb?.code}`);
        check('错误里给出差额与上限', /还差/.test(bb?.message || '') && /上限/.test(bb?.message || ''), bb?.message?.slice(0, 50));

        // 第二道闸：两次 init 各自都过（当时用量为 0），但 complete 时用量已经涨上去了。
        // 只靠 init 那道闸，并发任务会一起挤过同一个「还剩一点」。
        const a = await mk('qa.bin', 600);
        const b = await mk('qb.bin', 600);
        await put(a, crypto.randomBytes(600));
        check('第一个任务正常落盘', (await done(a)).status === 200);
        await put(b, crypto.randomBytes(600));
        const cb = await done(b);
        const cbb = await jbody(cb);
        check('complete 阶段用量已满则拒绝', cb.status === 507 && cbb?.code === 'QUOTA_EXCEEDED', `${cb.status}/${cbb?.code}`);

        const st2 = await fetch(`${q.base}/api/v1/stats`, { headers: h }).then((r) => r.json());
        check('拒绝后用量未被计入', st2.bytes === 600, `bytes=${st2.bytes}`);
      } finally {
        q.child.kill();
        await fsp.rm(q.dir, { recursive: true, force: true }).catch(() => {});
      }
    }

    section('15 · 内置 TLS');
    {
      const certs = makeSelfSignedCert(path.join(SERVER_DIR, 'data-test-tls'));
      if (!certs) {
        check('openssl 可用（否则跳过 TLS 验收）', true, '本机没有 openssl，这一段跳过');
      } else {
        const t = await bootExtra({ NAS_TLS_KEY: certs.key, NAS_TLS_CERT: certs.cert });
        try {
          const ping = await httpsJson(t.port, '/api/v1/ping');
          check('HTTPS 上 ping 可达', ping.status === 200 && ping.body?.ok === true, `status=${ping.status}`);
          check('ping 声明服务端已在跑 TLS', ping.body?.features?.tls === true);
          check('启动日志按协议打印', /监听\s+https:\/\//.test(t.log()), t.log().split('\n').find((l) => l.includes('监听'))?.trim());

          const st = await httpsJson(t.port, '/api/v1/stats', { token: t.token });
          check('HTTPS 上鉴权接口正常', st.status === 200);
          // HSTS 只在真的跑 HTTPS 时下发 —— 明文端口上给这个头毫无意义
          check(
            'HTTPS 下发 HSTS',
            String(st.headers?.['strict-transport-security'] || '').includes('max-age='),
            String(st.headers?.['strict-transport-security']),
          );

          // 业务链路也要走一遍：TLS 只换了传输层，上传逻辑不该有任何分支
          const r = await httpsJson(t.port, '/api/v1/uploads/init', {
            method: 'POST',
            token: t.token,
            body: { name: 'tls.bin', size: 4, remotePath: '/volume1/tls.bin' },
          });
          check('HTTPS 上可入队上传', r.status === 200 && r.body?.instant === false, `status=${r.status}`);
          const written = await new Promise((resolve, reject) => {
            const req = https.request(
              {
                host: '127.0.0.1', port: t.port, method: 'PUT',
                path: `/api/v1/uploads/${r.body.uploadId}/chunks/0`,
                rejectUnauthorized: false,
                headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/octet-stream' },
              },
              (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); },
            );
            req.on('error', reject);
            req.end(Buffer.from([1, 2, 3, 4]));
          });
          check('HTTPS 上传分片成功', written === 200, `status=${written}`);
          const fin = await httpsJson(t.port, `/api/v1/uploads/${r.body.uploadId}/complete`, {
            method: 'POST', token: t.token, body: {},
          });
          check('HTTPS 合并落盘成功', fin.status === 200 && fin.body?.size === 4, `status=${fin.status}`);
          check('文件真的写到磁盘上', fs.existsSync(path.join(t.dir, 'storage', 'tls.bin')));

          // 明文请求同一个端口应当失败（服务端是 TLS，不降级）
          const plain = await fetch(`${t.base}/api/v1/ping`).then(() => 'ok', () => 'fail');
          check('明文 http 打同一端口失败（不静默降级）', plain === 'fail');
        } finally {
          t.child.kill();
          await fsp.rm(t.dir, { recursive: true, force: true }).catch(() => {});
          await fsp.rm(path.join(SERVER_DIR, 'data-test-tls'), { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    section('17 · 查重与清理已有重复');
    {
      const dup = crypto.randomBytes(1024 * 1024);
      const dupSha = sha256(dup);
      const dir = '/volume1/phone-backup/重复清理';
      const vpA = `${dir}/a.bin`;
      const vpB = `${dir}/b.bin`;

      // 先把「同一份内容落在两个位置」这个局面造出来（这正是需要被清理的历史遗留）：
      // 第一份真传上去，第二份借 link 模式变一份过去 —— 硬链接，不额外占空间，
      // 但在 files 表里是两条记录，也就是两处「重复」。
      await setSettings({ dedupMode: 'off' });
      const rA = await init({ name: 'a.bin', size: dup.length, sha256: dupSha, remotePath: vpA });
      check('第一份走正常上传', rA.body.instant === false);
      await putChunk(rA.body.uploadId, 0, dup);
      const doneA = await complete(rA.body.uploadId);
      check('第一份落盘', doneA.status === 200 && doneA.body.path === vpA, doneA.body?.path);

      await setSettings({ dedupMode: 'link' });
      const rB = await init({ name: 'b.bin', size: dup.length, sha256: dupSha, remotePath: vpB });
      check('第二份走硬链接', rB.body.instant === true && rB.body.reason === 'dedup-link', `reason=${rB.body.reason}`);
      await setSettings({ dedupMode: 'content' });

      const d = await api('/api/v1/duplicates').then((r) => r.json());
      const g = d.groups.find((x) => x.sha256 === dupSha);
      check('查得到这一组重复', Boolean(g), `共 ${d.groupCount} 组`);
      check('组内两份都在', g?.count === 2, `count=${g?.count}`);
      check('估算了可释放空间', g?.wastedBytes === dup.length, `${g?.wastedBytes} vs ${dup.length}`);
      check('明细里带了落点', Boolean(g?.copies?.length === 2 && g.copies.every((c) => typeof c.path === 'string')));

      // 显式指定的保留路径必须真在这一组里。允许它随便指，就等于
      // 允许一次清理把「用户以为留着的那份」也搬进回收站
      const badKeep = await api('/api/v1/duplicates/resolve', {
        method: 'POST', body: JSON.stringify({ sha256: dupSha, keep: '/volume1/不存在的.bin' }),
      });
      check('要保留的路径不在组内时被拒', badKeep.status === 400, String(badKeep.status));

      // —— 清理：不带 keep 时默认保留最早上传的那份 ——
      const before = (await api('/api/v1/trash').then((r) => r.json())).count;
      const res = await api('/api/v1/duplicates/resolve', {
        method: 'POST', body: JSON.stringify({ sha256: dupSha }),
      }).then((r) => r.json());
      check('清理成功', res.ok === true, JSON.stringify(res.failed));
      check('保留的是最早那份', res.kept === vpA, res.kept);
      check('其余进了回收站', res.trashed.length === 1 && res.trashed[0].path === vpB, res.trashed[0]?.path);
      check('报出释放的字节数', res.freedBytes === dup.length, String(res.freedBytes));
      const aAlive = await fsp.stat(diskPath(vpA)).then(() => true, () => false);
      const bGone = await fsp.stat(diskPath(vpB)).then(() => false, () => true);
      check('a.bin 仍在盘上', aAlive);
      check('b.bin 已从盘上移走', bGone);
      const after = await api('/api/v1/trash').then((r) => r.json());
      check('回收站多了一项', after.count === before + 1, `${before} → ${after.count}`);

      const d2 = await api('/api/v1/duplicates').then((r) => r.json());
      check('清理后这一组不再出现', !d2.groups.some((x) => x.sha256 === dupSha));

      // 已经不重复了再清一次必须明确报错。静默成功的话，用户会以为「清掉了」
      // 而实际什么都没发生 —— 这类假成功比失败更难发现
      const again = await api('/api/v1/duplicates/resolve', {
        method: 'POST', body: JSON.stringify({ sha256: dupSha }),
      });
      check('不重复时拒绝清理 404', again.status === 404, String(again.status));

      const badHash = await api('/api/v1/duplicates/resolve', {
        method: 'POST', body: JSON.stringify({ sha256: 'not-a-hash' }),
      });
      check('非法哈希被拒 400', badHash.status === 400, String(badHash.status));
    }
    // 必须放在「幽灵目录防护」之前 —— 那一段会把存储根整个删掉，
    // 之后任何走 safeResolve 的接口都会拿到 ROOT_NOT_MOUNTED
    section('18 · 安全加固（CORS / 失败限速 / 哈希格式 / 回收站完整性）');
    {
      // —— CORS：默认放通 ——
      const p = await api('/api/v1/ping');
      check(
        '默认下发 CORS 放通头（保持既有行为）',
        p.headers.get('access-control-allow-origin') === '*',
        String(p.headers.get('access-control-allow-origin')),
      );

      // —— init 的 sha256 格式校验：垃圾串要在入口被挡下，而不是等到 complete 报 HASH_MISMATCH ——
      const badHash = await init({ name: 'bad.bin', size: 100, sha256: 'not-a-hash', remotePath: '/volume1/phone-backup/badsha.bin' });
      check('init 拒绝非 64 位十六进制的 sha256', badHash.status === 400 && badHash.body.code === 'BAD_HASH', `${badHash.status}/${badHash.body?.code}`);

      const payload = crypto.randomBytes(2048);
      const upper = await init({
        name: '大写哈希.bin', size: payload.length, sha256: sha256(payload).toUpperCase(),
        remotePath: '/volume1/phone-backup/大写哈希.bin',
      });
      check('init 接受大写哈希（归一化后入库）', upper.status === 200 && upper.body?.instant === false, `${upper.status}/${upper.body?.code}`);

      // —— 回收站完整性：文件被外部改过就拒绝恢复 ——
      const rp = '/volume1/phone-backup/完整性/改过.bin';
      const u = await init({ name: '改过.bin', size: payload.length, sha256: sha256(payload), remotePath: rp, deviceId: 'dev-integrity' });
      await putChunk(u.body.uploadId, 0, payload);
      await complete(u.body.uploadId);
      const del = await api(`/api/v1/files?path=${encodeURIComponent(rp)}`, { method: 'DELETE' }).then((r) => r.json());
      check('（完整性测试）文件已进回收站', typeof del.id === 'string' && del.id.length > 0, String(del.id));

      const trashDir = path.join(DATA_DIR, 'trash');
      const tampered = (await fsp.readdir(trashDir)).find((f) => f.endsWith('改过.bin'));
      check('（完整性测试）在回收站里找到实体文件', Boolean(tampered), String(tampered));
      // 篡改回收站里那份实体：等价于「用户手工动过 / 磁盘出错 / 别的程序写过」
      await fsp.writeFile(path.join(trashDir, tampered), Buffer.from('tampered-by-someone-else'));

      const rs = await api('/api/v1/trash/restore', {
        method: 'POST',
        body: JSON.stringify({ id: del.id }),
      }).then((r) => r.json());
      check('内容被改过的回收站项拒绝恢复 409', rs.ok === false && rs.failed?.[0]?.code === 'TRASH_CORRUPTED', String(rs.failed?.[0]?.code));
      check('被篡改的文件没有被放回归档', !fs.existsSync(diskPath(rp)));
      const still = await api('/api/v1/trash').then((r) => r.json());
      check('被篡改的项仍留在回收站（可人工查看）', still.items.some((t) => t.id === del.id));
      await api(`/api/v1/trash/${del.id}`, { method: 'DELETE' });   // 彻底删掉，免得干扰后续断言

      // —— 失败限速：用独立实例 + 极低阈值，避免影响主实例的其它用例 ——
      const rl = await bootExtra({ NAS_AUTH_FAIL_LIMIT: '3', NAS_AUTH_LOCK: '3000' });
      try {
        const bad = (tok) => fetch(`${rl.base}/api/v1/stats`, { headers: { authorization: `Bearer ${tok}` } });
        const s1 = await bad('nope-1');
        const s2 = await bad('nope-2');
        const s3 = await bad('nope-3');
        check('低阈值实例：前 3 次失败仍回 401', s1.status === 401 && s2.status === 401 && s3.status === 401, `${s1.status}/${s2.status}/${s3.status}`);

        const s4 = await bad('nope-4');
        const b4 = await jbody(s4);
        check('第 4 次失败被限速 429', s4.status === 429 && b4?.code === 'RATE_LIMITED', `${s4.status}/${b4?.code}`);
        check('429 带 Retry-After 头（告诉客户端何时可再来）', Number(s4.headers.get('retry-after')) > 0, String(s4.headers.get('retry-after')));

        const good = await fetch(`${rl.base}/api/v1/ping`);
        check('免鉴权接口不受限速影响', good.status === 200, String(good.status));
      } finally {
        try { rl.child.kill(); } catch {}
      }
    }

    section('18b · 令牌 scope 分级 / lastIp 打码 / 审计日志');
    {
      const mkTok = async (name, scope) => {
        const r = await api('/api/v1/tokens', { method: 'POST', body: JSON.stringify({ name, scope }) });
        return await jbody(r);
      };

      // —— scope：read 只读 ——
      const ro = await mkTok('只读机', 'read');
      check('签发 read 令牌', Boolean(ro?.token) && ro?.scope === 'read');
      const hRo = { authorization: `Bearer ${ro.token}` };
      check('read 令牌可读', (await fetch(`${BASE}/api/v1/stats`, { headers: hRo })).status === 200);

      const roDel = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/x.bin')}`, { method: 'DELETE', headers: hRo });
      const roBody = await jbody(roDel);
      check('read 令牌不能删文件 403', roDel.status === 403 && roBody?.code === 'SCOPE_READ_ONLY', `${roDel.status}/${roBody?.code}`);

      // —— scope：upload 可上传、不可删 ——
      const up = await mkTok('上传机', 'upload');
      check('签发 upload 令牌', Boolean(up?.token) && up?.scope === 'upload');
      const hUp = { authorization: `Bearer ${up.token}` };
      const upInit = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST',
        headers: { ...hUp, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'scope.bin', size: 16, remotePath: '/volume1/phone-backup/scope.bin' }),
      });
      check('upload 令牌可上传（init 放行）', upInit.status === 200, `status=${upInit.status}`);

      const upDel = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/phone-backup/scope.bin')}`, { method: 'DELETE', headers: hUp });
      const upBody = await jbody(upDel);
      check('upload 令牌不能删文件 403', upDel.status === 403 && upBody?.code === 'SCOPE_UPLOAD_ONLY', `${upDel.status}/${upBody?.code}`);

      const badScope = await api('/api/v1/tokens', { method: 'POST', body: JSON.stringify({ name: 'x', scope: 'admin' }) });
      check('非法 scope 被拒 400', badScope.status === 400 && (await jbody(badScope))?.code === 'BAD_SCOPE');

      // —— lastIp 打码：read 令牌刚访问过，touch 会把来源 IP 记成 127.0.0.1 ——
      const tokList = await api('/api/v1/tokens').then((r) => r.json());
      const roRec = tokList.tokens.find((t) => t.id === ro.id);
      check('设备列表 lastIp 已打码', roRec?.lastIp === '127.0.*.*', String(roRec?.lastIp));

      // —— 审计日志：签发令牌应落审计；设备令牌无权查看 ——
      const auditList = await api('/api/v1/audit').then((r) => r.json());
      check('审计记录了令牌签发', auditList.items.some((a) => a.action === 'token-issue'), `count=${auditList.count}`);
      const devAudit = await fetch(`${BASE}/api/v1/audit`, { headers: hRo });
      check('设备令牌不能查审计 403', devAudit.status === 403, `status=${devAudit.status}`);

      // —— 审计筛选：按 action / 时间窗过滤，并带筛选后的 total ——
      const auditFiltered = await api('/api/v1/audit?action=token-issue&limit=5').then((r) => r.json());
      check('审计按 action 筛选', auditFiltered.items.length > 0 && auditFiltered.items.every((a) => a.action === 'token-issue'), `count=${auditFiltered.count}`);
      check('审计筛选返回 total 且不小于本页', Number.isInteger(auditFiltered.total) && auditFiltered.total >= auditFiltered.count, `total=${auditFiltered.total}`);
      const auditFuture = await api(`/api/v1/audit?from=${Date.now() + 3600_000}`).then((r) => r.json());
      check('审计时间窗过滤（未来无记录）', auditFuture.total === 0 && auditFuture.count === 0, `total=${auditFuture.total}`);
      const auditBadTime = await api('/api/v1/audit?from=not-a-time');
      check('审计非法时间参数 400', auditBadTime.status === 400 && (await jbody(auditBadTime))?.code === 'BAD_TIME', `status=${auditBadTime.status}`);

      // —— Prometheus /metrics：root-only，文本 exposition，反复抓取计数递增 ——
      const metricsRes = await api('/metrics');
      const metricsText = await metricsRes.text();
      check('GET /metrics 200 text/plain', metricsRes.status === 200 && String(metricsRes.headers.get('content-type')).startsWith('text/plain; version=0.0.4'), String(metricsRes.headers.get('content-type')));
      check('/metrics 含 Prometheus 指标与 TYPE', metricsText.includes('# TYPE nas_http_requests_total counter') && /^nas_up 1$/m.test(metricsText) && /^nas_files_total \d+$/m.test(metricsText));
      const metric200 = (t) => Number((t.match(/^nas_http_requests_total\{method="GET",status="200"\} (\d+)$/m) || [])[1] || 0);
      const metricsText2 = await api('/metrics').then((r) => r.text());
      check('/metrics 请求计数会递增', metric200(metricsText2) > metric200(metricsText), `${metric200(metricsText)}→${metric200(metricsText2)}`);
      const metricsNoAuth = await fetch(`${BASE}/metrics`);
      check('未鉴权 /metrics 401', metricsNoAuth.status === 401, `status=${metricsNoAuth.status}`);
      const metricsDev = await fetch(`${BASE}/metrics`, { headers: hRo });
      check('设备令牌 /metrics 403', metricsDev.status === 403, `status=${metricsDev.status}`);
      const metricsAlias = await api('/api/v1/metrics');
      check('/api/v1/metrics 是同一指标端点', metricsAlias.status === 200 && (await metricsAlias.text()).includes('nas_up 1'));

      // —— 文件名规整：Windows 保留名 / 非法字符在上传入口被规整 ——
      const rn = await init({ name: 'CON.txt', size: 0, remotePath: '/volume1/phone-backup/reserved/CON.txt' });
      check('Windows 保留名被规整', rn.status === 200 && rn.body?.path?.includes('_CON'), String(rn.body?.path));
    }

    section('19 · 多用户：成员数据隔离');
    {
      const mkUser = async (name) => {
        const r = await api('/api/v1/users', { method: 'POST', body: JSON.stringify({ name }) });
        return await jbody(r);
      };
      const mkTok = async (name, userId, scope = 'full') => {
        const r = await api('/api/v1/tokens', { method: 'POST', body: JSON.stringify({ name, userId, scope }) });
        return await jbody(r);
      };

      const u0 = await api('/api/v1/users').then((r) => r.json());
      check('内置「家庭」成员存在', u0.users.some((u) => u.id === 'family'), JSON.stringify(u0.users.map((u) => u.id)));
      const fam = u0.users.find((u) => u.id === 'family');
      check('内置成员带 builtin 标记', fam?.builtin === true, `builtin=${fam?.builtin}`);

      const alice = await mkUser('妈妈');
      const bob = await mkUser('爸爸');
      check('创建成员返回 201 且带 id', Boolean(alice?.user?.id) && alice.user.name === '妈妈');
      check('成员 id 互不相同', alice.user.id !== bob.user.id);

      const delFamily = await api('/api/v1/users/family', { method: 'DELETE' });
      const df = await jbody(delFamily);
      check('内置「家庭」成员不可删', delFamily.status === 400 && df?.code === 'BUILTIN_USER', String(df?.code));

      const ta = await mkTok('妈妈的手机', alice.user.id);
      const tb = await mkTok('爸爸的手机', bob.user.id);
      check('签发绑定成员的令牌', Boolean(ta?.token) && ta.userId === alice.user.id, `userId=${ta?.userId}`);
      const hA = { authorization: `Bearer ${ta.token}` };
      const hB = { authorization: `Bearer ${tb.token}` };

      // —— 阶段 1 起：成员只能写进「被分配的文件夹」，且创建权只在管理员 ——
      // 分配白名单与「目录已存在」是两件事：不分配 → 403；分配了但管理员还没创建 → 409。
      const assign = async (id, dirs) => {
        const r = await api(`/api/v1/users/${id}/dirs`, { method: 'PUT', body: JSON.stringify({ dirs }) });
        return await jbody(r);
      };
      const aDirs = await assign(alice.user.id, ['alice']);
      const bDirs = await assign(bob.user.id, ['bob']);
      check('分配成员存储文件夹', aDirs?.ok === true && aDirs.dirs[0].virtual === '/volume1/alice', JSON.stringify(aDirs?.dirs));
      check('分配后目录尚未创建（exists:false，不是报错）', aDirs.dirs[0].exists === false && bDirs.dirs[0].exists === false);

      const aEarly = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST', headers: { ...hA, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'early.jpg', size: 1, remotePath: '/volume1/alice/early.jpg' }),
      });
      const ae = await jbody(aEarly);
      check('管理员未创建目录 → 409 MEMBER_DIR_MISSING', aEarly.status === 409 && ae?.code === 'MEMBER_DIR_MISSING', String(ae?.code));
      check('被拒时没有替成员把目录建出来', (await fsp.stat(path.join(DATA_DIR, 'storage', 'alice')).catch(() => null)) === null);

      for (const dir of ['alice', 'bob']) {
        await api('/api/v1/fs/mkdir', { method: 'POST', body: JSON.stringify({ parent: '/volume1', name: dir }) });
      }
      const aNow = await api(`/api/v1/users/${alice.user.id}/dirs`).then((r) => r.json());
      check('管理员创建后目录就位', aNow.dirs[0].exists === true);

      const crossWrite = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST', headers: { ...hB, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x.jpg', size: 1, remotePath: '/volume1/alice/x.jpg' }),
      });
      const cw = await jbody(crossWrite);
      check('★ 成员 B 写不进成员 A 的目录', crossWrite.status === 403 && cw?.code === 'OUT_OF_MEMBER_DIR', String(cw?.code));

      const prefixWrite = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST', headers: { ...hA, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'y.jpg', size: 1, remotePath: '/volume1/alice2/y.jpg' }),
      });
      const pw = await jbody(prefixWrite);
      check('★ 前缀陷阱：/volume1/alice2 不落在 /volume1/alice 内', prefixWrite.status === 403 && pw?.code === 'OUT_OF_MEMBER_DIR', String(pw?.code));

      const noMkdir = await fetch(`${BASE}/api/v1/fs/mkdir`, {
        method: 'POST', headers: { ...hA, 'content-type': 'application/json' },
        body: JSON.stringify({ parent: '/volume1/alice', name: '自建' }),
      });
      const nm = await jbody(noMkdir);
      check('★ 设备令牌不能建目录（副模式不自主创建）', noMkdir.status === 403 && nm?.code === 'ROOT_ONLY', String(nm?.code));

      // —— 成员 A 上传，B 看不到 ——
      const contentA = crypto.randomBytes(256);
      const shaA = sha256(contentA);
      const initA = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST', headers: { ...hA, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'a.jpg', size: contentA.length, sha256: shaA, remotePath: '/volume1/alice/a.jpg' }),
      });
      const iA = await jbody(initA);
      check('成员 A 上传 init 200', initA.status === 200, `status=${initA.status}`);
      await fetch(`${BASE}/api/v1/uploads/${iA.uploadId}/chunks/0`, { method: 'PUT', headers: { ...hA, 'content-type': 'application/octet-stream' }, body: contentA });
      await fetch(`${BASE}/api/v1/uploads/${iA.uploadId}/complete`, { method: 'POST', headers: { ...hA, 'content-type': 'application/json' }, body: '{}' });

      const statsA = await fetch(`${BASE}/api/v1/stats`, { headers: hA }).then((r) => r.json());
      check('成员 A 统计含自己 1 个文件', statsA.files === 1, `files=${statsA.files}`);
      const listA = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/alice')}`, { headers: hA }).then((r) => r.json());
      check('成员 A 列出自己的文件', listA.total === 1, `total=${listA.total}`);

      const statsB0 = await fetch(`${BASE}/api/v1/stats`, { headers: hB }).then((r) => r.json());
      check('成员 B 统计看不到 A 的文件', statsB0.files === 0, `files=${statsB0.files}`);
      const listB0 = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/alice')}`, { headers: hB }).then((r) => r.json());
      check('成员 B 列表看不到 A 的目录', listB0.total === 0, `total=${listB0.total}`);
      const searchB0 = await fetch(`${BASE}/api/v1/search?q=a.jpg`, { headers: hB }).then((r) => r.json());
      check('成员 B 搜索不到 A 的文件', searchB0.total === 0, `total=${searchB0.total}`);

      // 越出 B 被分配的目录（dirs=['bob']）→ 403 OUT_OF_MEMBER_DIR，与 fs/list 口径一致
      const delB = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/alice/a.jpg')}`, { method: 'DELETE', headers: hB });
      const delBBody = await jbody(delB);
      check(
        '成员 B 删 A 目录内的文件 403 OUT_OF_MEMBER_DIR',
        delB.status === 403 && delBBody?.code === 'OUT_OF_MEMBER_DIR',
        `${delB.status}/${delBBody?.code}`,
      );

      // 范围内但不是自己的 → 404：管理员往 B 自己的目录 /volume1/bob 里放一份文件
      const rootContent = crypto.randomBytes(32);
      const initRB = await api('/api/v1/uploads/init', {
        method: 'POST',
        body: JSON.stringify({
          name: 'root.txt',
          size: rootContent.length,
          sha256: sha256(rootContent),
          remotePath: '/volume1/bob/root.txt',
        }),
      });
      const iRB = await jbody(initRB);
      await api(`/api/v1/uploads/${iRB.uploadId}/chunks/0`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: rootContent,
      });
      await api(`/api/v1/uploads/${iRB.uploadId}/complete`, { method: 'POST', body: '{}' });
      const delB2 = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/bob/root.txt')}`, { method: 'DELETE', headers: hB });
      check('成员 B 删自己目录内他人文件 404', delB2.status === 404, `status=${delB2.status}`);

      // —— 跨成员去重隔离：A 用 B 的内容哈希不应命中 B 的副本 ——
      const contentB = crypto.randomBytes(128);
      const shaB = sha256(contentB);
      const initB = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST', headers: { ...hB, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'b.bin', size: contentB.length, sha256: shaB, remotePath: '/volume1/bob/b.bin' }),
      });
      const iB = await jbody(initB);
      await fetch(`${BASE}/api/v1/uploads/${iB.uploadId}/chunks/0`, { method: 'PUT', headers: { ...hB, 'content-type': 'application/octet-stream' }, body: contentB });
      await fetch(`${BASE}/api/v1/uploads/${iB.uploadId}/complete`, { method: 'POST', headers: { ...hB, 'content-type': 'application/json' }, body: '{}' });

      const dedupA = await fetch(`${BASE}/api/v1/uploads/init`, {
        method: 'POST', headers: { ...hA, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'b-copy.bin', size: contentB.length, sha256: shaB, remotePath: '/volume1/alice/b-copy.bin' }),
      });
      const dA = await jbody(dedupA);
      check('成员 A 秒传不命中成员 B 的内容', dA.instant === false, `instant=${dA.instant} reason=${dA.reason}`);
      if (dA.uploadId) await fetch(`${BASE}/api/v1/uploads/${dA.uploadId}`, { method: 'DELETE', headers: hA });

      // —— 回收站隔离 ——
      const delBown = await fetch(`${BASE}/api/v1/files?path=${encodeURIComponent('/volume1/bob/b.bin')}`, { method: 'DELETE', headers: hB });
      check('成员 B 能删自己的文件', delBown.status === 200, `status=${delBown.status}`);
      const trashA = await fetch(`${BASE}/api/v1/trash`, { headers: hA }).then((r) => r.json());
      check('成员 A 的回收站看不到 B 的条目', trashA.count === 0, `count=${trashA.count}`);
      const trashB = await fetch(`${BASE}/api/v1/trash`, { headers: hB }).then((r) => r.json());
      check('成员 B 的回收站看到自己的条目', trashB.count === 1, `count=${trashB.count}`);

      // —— 权限：设备令牌不能管理成员 ——
      const devUsers = await fetch(`${BASE}/api/v1/users`, { headers: hA });
      check('设备令牌不能管理成员 403', devUsers.status === 403, `status=${devUsers.status}`);

      // —— 主令牌看全量 ——
      const statsRoot = await api('/api/v1/stats').then((r) => r.json());
      check('主令牌看到全量（A+B 的文件）', statsRoot.files >= 2, `files=${statsRoot.files}`);
    }

    section('16 · 幽灵目录防护');
    {
      // 把根删掉，等价于「compose 里漏了这一条挂载」
      const rootDisk = path.join(DATA_DIR, 'storage');
      await fsp.rm(rootDisk, { recursive: true, force: true });

      const r = await init({ name: 'ghost.bin', size: 100, remotePath: '/volume1/phone-backup/ghost.bin' });
      check('根不可见时上传被拒 500', r.status === 500 && r.body.code === 'ROOT_NOT_MOUNTED', r.body?.code);

      const list = await api('/api/v1/fs/list?path=%2Fvolume1');
      const lb = await jbody(list);
      check('根不可见时列表报明确错误', list.status === 500 && lb?.code === 'ROOT_NOT_MOUNTED');

      const mk = await api('/api/v1/fs/mkdir', {
        method: 'POST',
        body: JSON.stringify({ parent: '/volume1', name: 'x' }),
      });
      check('根不可见时建目录被拒', mk.status === 500 && (await jbody(mk))?.code === 'ROOT_NOT_MOUNTED');

      const st = await api('/api/v1/fs/stat?path=%2Fvolume1%2Fphone-backup');
      check('根不可见时预检也拒绝', st.status === 500);

      check('没有偷偷创建幽灵目录', !fs.existsSync(path.join(rootDisk, 'phone-backup')));
      check('根目录本身未被重建', !fs.existsSync(rootDisk));
    }

  } finally {
    await kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'─'.repeat(56)}`);
  console.log(`通过 ${results.length - failed.length} / ${results.length}`);
  if (failed.length) {
    console.log('\n失败用例：');
    for (const f of failed) console.log(`  ✗ ${f.name}`);
    console.log('\n服务端日志尾部：');
    console.log(LOG().split('\n').slice(-25).join('\n'));
    console.log(`\n现场保留在 ${DATA_DIR}`);
    await cleanExtraDirs();
    process.exit(1);
  }
  const gone = await fsp
    .rm(DATA_DIR, { recursive: true, force: true })
    .then(() => true)
    .catch((e) => {
      console.log(`⚠️ 现场没删掉（${e?.code || e?.message}），留在 ${DATA_DIR}`);
      return false;
    });
  await cleanExtraDirs();
  console.log(gone ? '全部通过，测试数据已清理。' : '全部通过，但现场未清理干净。');
}

run().catch((e) => {
  console.error('\n测试异常终止：', e.stack || e.message);
  console.error('\n服务端日志尾部：');
  console.error(LOG().split('\n').slice(-30).join('\n'));
  console.error(`\n现场保留在 ${DATA_DIR}`);
  try {
    CHILD?.kill();
  } catch {}
  process.exit(1);
});
