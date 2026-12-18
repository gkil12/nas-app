import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * 播放直链的验收。`node test/media.mjs`
 *
 * 这一支专门盯**安全**而不是「能不能播」：
 * 签名过期、签名被改、成员越权、路径穿越、目录当文件 —— 五种拒绝都要真发生。
 * 因为这是全项目第二条不要 Authorization 的路，判错了没有任何上层兜底。
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(SERVER_DIR, 'data-test-media');
const STORAGE = path.join(DATA_DIR, 'storage');

let BASE = '';
let TOKEN = '';
let CHILD = null;
let LOG = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `   ${detail}` : ''}`);
}
const section = (t) => console.log(`\n${t}`);

const auth = () => ({ authorization: `Bearer ${TOKEN}` });
const api = (p, opt = {}) =>
  fetch(BASE + p, { ...opt, headers: { ...auth(), 'content-type': 'application/json', ...(opt.headers || {}) } });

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

/** 直链有效期调到 2 秒：过期判定必须被真测到，而不是靠读代码相信它存在 */
const TTL_MS = 2000;

async function boot() {
  await fsp.rm(DATA_DIR, { recursive: true, force: true });
  await fsp.mkdir(STORAGE, { recursive: true });
  const port = await pickPort();
  BASE = `http://127.0.0.1:${port}`;

  CHILD = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NAS_DATA_DIR: DATA_DIR,
      NAS_PORT: String(port),
      NAS_HOST: '127.0.0.1',
      NAS_CONFIG: path.join(DATA_DIR, 'no-such-config.json'),
      NAS_ROOTS: `/volume1:${STORAGE}`,
      NAS_MEDIA_LINK_TTL_MS: String(TTL_MS),
      GUEST_INBOX_DATA_DIR: path.join(DATA_DIR, 'guest-inbox'),
      GUEST_INBOX_UPLOAD_DIR: path.join(DATA_DIR, 'guest-inbox-files'),
      GUEST_INBOX_ARCHIVE_DIR: path.join(DATA_DIR, 'guest-inbox-archive'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  CHILD.stdout.on('data', (d) => (LOG += d));
  CHILD.stderr.on('data', (d) => (LOG += d));

  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${BASE}/api/v1/ping`);
      if (r.ok) {
        TOKEN = (await fsp.readFile(path.join(DATA_DIR, 'token.txt'), 'utf8')).trim();
        return;
      }
    } catch {}
    await sleep(100);
  }
  throw new Error(`服务启动失败：\n${LOG}`);
}

/** 造一个 1024 字节、每个字节都能认出位置的样本：截断/错位会立刻现形 */
function sampleBytes(size = 1024) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = i % 256;
  return b;
}

async function run() {
  await boot();

  const videoAbs = path.join(STORAGE, 'family', '片段.mp4');
  await fsp.mkdir(path.dirname(videoAbs), { recursive: true });
  await fsp.writeFile(videoAbs, sampleBytes());
  await fsp.mkdir(path.join(STORAGE, 'family', '空目录'), { recursive: true });
  const VIDEO = '/volume1/family/片段.mp4';

  section('① 签发：要令牌');
  const noAuth = await fetch(`${BASE}/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`);
  check('不带令牌不给签', noAuth.status === 401, `HTTP ${noAuth.status}`);

  const wrong = await fetch(`${BASE}/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`, {
    headers: { authorization: 'Bearer nope' },
  });
  check('错令牌不给签', wrong.status === 401, `HTTP ${wrong.status}`);

  const ticketRes = await api(`/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`);
  const ticket = await ticketRes.json();
  check('主令牌签得出直链', ticketRes.status === 200 && /^\/api\/v1\/media\/open\?t=/.test(ticket.url), ticket.url?.slice(0, 48));
  check('响应里带过期时间与类型', ticket.expiresAt > Date.now() && ticket.contentType === 'video/mp4',
    `${ticket.contentType} / ${ticket.expiresAt - Date.now()}ms`);
  check('直链里不含主令牌', !ticket.url.includes(TOKEN));

  section('② 直链：不要令牌也能取字节');
  const openUrl = BASE + ticket.url;
  const full = await fetch(openUrl);
  const fullBuf = Buffer.from(await full.arrayBuffer());
  check('无 Authorization 也能 200', full.status === 200, `HTTP ${full.status}`);
  check('content-type 按扩展名给出', full.headers.get('content-type') === 'video/mp4', full.headers.get('content-type'));
  check('字节一字不差', fullBuf.equals(sampleBytes()), `${fullBuf.length} 字节`);
  check('声明支持 Range', full.headers.get('accept-ranges') === 'bytes');

  section('③ Range：跳转与 iOS 播放的前提');
  const part = await fetch(openUrl, { headers: { range: 'bytes=10-19' } });
  const partBuf = Buffer.from(await part.arrayBuffer());
  check('分段请求回 206', part.status === 206, `HTTP ${part.status}`);
  check('content-range 正确', part.headers.get('content-range') === 'bytes 10-19/1024', part.headers.get('content-range'));
  check('返回的正是第 10–19 字节', partBuf.equals(sampleBytes().subarray(10, 20)));

  const tail = await fetch(openUrl, { headers: { range: 'bytes=-16' } });
  const tailBuf = Buffer.from(await tail.arrayBuffer());
  check('bytes=-16 是「最后 16 字节」', tailBuf.equals(sampleBytes().subarray(1008)) && tail.status === 206,
    `${tailBuf.length} 字节 / ${tail.headers.get('content-range')}`);

  const over = await fetch(openUrl, { headers: { range: 'bytes=5000-6000' } });
  check('超出长度回 416 而不是 500', over.status === 416, `HTTP ${over.status} ${over.headers.get('content-range')}`);

  // HEAD 要贯通三处（路由注册、「签名例外」的方法判定、这里不读盘）。
  // 少改一处都会退化成 405 / 403 —— 下面每条都钉住其中一环。
  section('③b HEAD：只回头、不读盘');
  const headProbe = await fetch(openUrl, { method: 'HEAD' });
  check('HEAD 直链回 200', headProbe.status === 200, `HTTP ${headProbe.status}`);
  check('HEAD 的头与 GET 一致（长度 / 类型 / Range）',
    headProbe.headers.get('content-length') === '1024'
    && headProbe.headers.get('content-type') === 'video/mp4'
    && headProbe.headers.get('accept-ranges') === 'bytes',
    `${headProbe.headers.get('content-length')} / ${headProbe.headers.get('content-type')}`);
  check('HEAD 没有正文', (await headProbe.arrayBuffer()).byteLength === 0);

  const headRange = await fetch(openUrl, { method: 'HEAD', headers: { range: 'bytes=10-19' } });
  check('HEAD + Range 回 206 且 content-range 正确',
    headRange.status === 206 && headRange.headers.get('content-range') === 'bytes 10-19/1024',
    `HTTP ${headRange.status} ${headRange.headers.get('content-range')}`);
  const headOver = await fetch(openUrl, { method: 'HEAD', headers: { range: 'bytes=5000-6000' } });
  check('HEAD 越界回 416', headOver.status === 416, `HTTP ${headOver.status}`);

  const headNoSig = await fetch(`${BASE}/api/v1/media/open`, { method: 'HEAD' });
  check('HEAD 不带签名 → 403（签名例外不是免鉴权）', headNoSig.status === 403, `HTTP ${headNoSig.status}`);

  section('④ 签名不能被绕');
  const [t, s] = /t=([^&]+)&s=(.+)$/.exec(ticket.url).slice(1);
  const badSig = await fetch(`${BASE}/api/v1/media/open?t=${t}&s=${s.slice(0, -2)}AA`);
  check('改签名 → 403', badSig.status === 403, `HTTP ${badSig.status} ${(await badSig.json()).code}`);

  const forgedPayload = Buffer.from(JSON.stringify({
    p: '/volume1/family/其它文件.mp4', r: 1, u: null, e: Date.now() + 60000,
  })).toString('base64url');
  const forged = await fetch(`${BASE}/api/v1/media/open?t=${forgedPayload}&s=${s}`);
  check('改载荷（签名对不上）→ 403', forged.status === 403, `HTTP ${forged.status}`);

  const noSig = await fetch(`${BASE}/api/v1/media/open?t=${t}`);
  check('只给 t 不给 s → 403', noSig.status === 403, `HTTP ${noSig.status} ${(await noSig.json()).code}`);

  section('⑤ 路径边界');
  const traversal = await api(`/api/v1/media/ticket?path=${encodeURIComponent('/volume1/../../etc/passwd')}`);
  check('path 带 .. → 拒绝', traversal.status === 400 || traversal.status === 403, `HTTP ${traversal.status}`);

  const outside = await api(`/api/v1/media/ticket?path=${encodeURIComponent('/etc/passwd')}`);
  check('path 在白名单根外 → 403', outside.status === 403, `HTTP ${outside.status} ${(await outside.json()).code}`);

  const dirAsFile = await api(`/api/v1/media/ticket?path=${encodeURIComponent('/volume1/family/空目录')}`);
  check('目录当文件 → 404（不是 500）', dirAsFile.status === 404, `HTTP ${dirAsFile.status} ${(await dirAsFile.json()).code}`);

  section('⑥ 成员越权：链接绑定的是签发者身份');
  const userRes = await api('/api/v1/users', { method: 'POST', body: JSON.stringify({ name: '隔离测试' }) });
  const user = (await userRes.json()).user;
  check('建得出测试成员', userRes.status === 201 && !!user?.id, `HTTP ${userRes.status}`);
  await api(`/api/v1/users/${user.id}/dirs`, { method: 'PUT', body: JSON.stringify({ dirs: ['隔离测试'] }) });
  const tokRes = await api('/api/v1/tokens', {
    method: 'POST',
    body: JSON.stringify({ name: '隔离设备', userId: user.id }),
  });
  const memberTok = (await tokRes.json()).token;
  const asMember = (p, opt = {}) =>
    fetch(BASE + p, { ...opt, headers: { authorization: `Bearer ${memberTok}`, ...(opt.headers || {}) } });

  const memberTicket = await asMember(`/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`);
  check('成员签不了别人目录里的文件', memberTicket.status === 403,
    `HTTP ${memberTicket.status} ${(await memberTicket.json()).code}`);

  // 管理员签一条指向「家庭」的链接，成员拿不到 —— 因为它绑的是管理员身份，
  // 而这条链接一旦被转发，接收者也读不出「这不是给我的」以外的信息。
  const adminLink = await fetch(openUrl);
  check('管理员自己的链接照常可用', adminLink.status === 200);

  section('⑦ 过期');
  await sleep(TTL_MS + 300);
  const expired = await fetch(openUrl);
  const expiredBody = await expired.json();
  check('过期后 403 且说清原因', expired.status === 403 && expiredBody.code === 'LINK_EXPIRED',
    `HTTP ${expired.status} ${expiredBody.code}`);
  const reSign = await api(`/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`);
  check('重新签发就能继续播', reSign.status === 200 && (await fetch(BASE + (await reSign.json()).url)).status === 200);

  section('⑧ 收回权限立即生效');
  // 把 family 分给成员（`dirs: ['']` 会被拒 —— 根内全量不可分配，那是没有隔离）
  const grant = await api(`/api/v1/users/${user.id}/dirs`, { method: 'PUT', body: JSON.stringify({ dirs: ['family'] }) });
  check('能把 family 分配给成员', grant.status === 200, `HTTP ${grant.status}`);
  const ownTicket = await asMember(`/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`);
  check('分配后成员能签这个文件', ownTicket.status === 200, `HTTP ${ownTicket.status}`);
  const ownUrl = BASE + (await ownTicket.json()).url;
  check('成员拿到的链接确实能读', (await fetch(ownUrl)).status === 200);

  // 管理员那条链接绑的是管理员身份，成员被收回目录不影响它 —— 这正是「绑定签发者」的含义
  const adminTicket2 = await api(`/api/v1/media/ticket?path=${encodeURIComponent(VIDEO)}`);
  check('管理员签的链接不受成员分配变化影响',
    (await fetch(BASE + (await adminTicket2.json()).url)).status === 200);

  await api(`/api/v1/users/${user.id}/dirs`, { method: 'PUT', body: JSON.stringify({ dirs: ['后花园'] }) });
  const revoked = await fetch(ownUrl);
  check('收回目录后同一条链接立即失效', revoked.status === 403,
    `HTTP ${revoked.status} ${(await revoked.json()).code}`);

  section('⑨ 下载：只换响应头，不换权限');
  // 中文名是必测项：`filename` 头只认 ASCII，不写 `filename*` 下载下来就是乱码
  const cnAbs = path.join(STORAGE, 'family', '项目合同.pdf');
  await fsp.writeFile(cnAbs, sampleBytes(64));
  const semiAbs = path.join(STORAGE, 'family', '半角;分号.txt');
  await fsp.writeFile(semiAbs, sampleBytes(8));

  const cnTicket = await api(`/api/v1/media/ticket?path=${encodeURIComponent('/volume1/family/项目合同.pdf')}`);
  const cn = await cnTicket.json();
  check('中文名文件签得出直链', cnTicket.status === 200, cn.contentType);

  // 不读完 body 会让 fetch 的连接一直挂着，后面的请求可能被它拖住
  const inline = await fetch(BASE + cn.url);
  await inline.arrayBuffer();
  check('不带 dl 是内联的（播放走这条）',
    inline.status === 200 && !inline.headers.get('content-disposition'),
    String(inline.headers.get('content-disposition')));

  const dl = await fetch(`${BASE}${cn.url}&dl=1`);
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  const cd = dl.headers.get('content-disposition') || '';
  check('dl=1 → attachment', dl.status === 200 && cd.startsWith('attachment;'), cd);
  check('给 ASCII 回退（老下载器只认这个）', /filename="____\.pdf"/.test(cd), cd);
  check('给 UTF-8 原名（filename*）', cd.includes(`filename*=UTF-8''${encodeURIComponent('项目合同.pdf')}`), cd);
  check('下载的字节一字不差', dlBuf.equals(sampleBytes(64)), `${dlBuf.length} 字节`);

  const semiTicket = await api(`/api/v1/media/ticket?path=${encodeURIComponent('/volume1/family/半角;分号.txt')}`);
  const semiDl = await fetch(`${BASE}${(await semiTicket.json()).url}&dl=1`);
  const semiBuf = Buffer.from(await semiDl.arrayBuffer());
  const semiDisposition = semiDl.headers.get('content-disposition') || '';
  check('分号文件名下得回来', semiBuf.equals(sampleBytes(8)), `${semiBuf.length} 字节`);
  // 文件名是用户起的，它会被原样拼进响应头 —— 一个 `;` 就能伪造出第二条指令。
  // 正确时正好 3 段（attachment / filename / filename*）；分号若漏进去会多出一段。
  check('★ 文件名里的分号被换成下划线（防伪造指令）',
    semiDisposition.split(';').length === 3, semiDisposition);

  const headDl = await fetch(`${BASE}${cn.url}&dl=1`, { method: 'HEAD' });
  await headDl.arrayBuffer().catch(() => {});
  // HEAD 与 GET 走同一条判定、同一套响应头：下载器/播放器先探一次，
  // 拿到的是 attachment + 正确长度，而不是一个要靠 GET 才发现的 405。
  check('HEAD + dl=1 回 200 且仍带 attachment',
    headDl.status === 200 && (headDl.headers.get('content-disposition') || '').startsWith('attachment;'),
    `HTTP ${headDl.status} ${headDl.headers.get('content-disposition')}`);

  const off = await fetch(`${BASE}${cn.url}&dl=0`);
  await off.arrayBuffer();
  check('dl=0 仍然内联（只认 1/true/yes）', !off.headers.get('content-disposition'));

  // 下载管理器会带 Range 续传：分段响应若丢了 attachment 头，
  // 第二次请求就变成「内联一个 10 字节的片段」，浏览器当场打开而不是接着下
  const rangedDl = await fetch(`${BASE}${cn.url}&dl=1`, { headers: { range: 'bytes=0-9' } });
  await rangedDl.arrayBuffer();
  check('带 dl 的 Range 仍是 206 且仍带 attachment',
    rangedDl.status === 206 && (rangedDl.headers.get('content-disposition') || '').startsWith('attachment;'),
    `HTTP ${rangedDl.status}`);

  const [ct, cs] = /t=([^&]+)&s=(.+)$/.exec(cn.url).slice(1);
  const forgedDl = await fetch(`${BASE}/api/v1/media/open?t=${ct}&s=${cs.slice(0, -2)}AA&dl=1`);
  check('★ dl 不给坏签名开后门', forgedDl.status === 403, `HTTP ${forgedDl.status}`);

  section('结果');
  const pass = results.filter((r) => r.ok).length;
  console.log(`  ${pass}/${results.length} 通过`);
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.log(`\n失败项：\n${failed.map((f) => `  - ${f.name}`).join('\n')}`);
    throw new Error(`${failed.length} 项未通过`);
  }
  console.log('\n全部通过。');
}

run()
  .then(async () => {
    try {
      CHILD?.kill();
    } catch {}
    await sleep(200);
    await fsp.rm(DATA_DIR, { recursive: true, force: true }).catch((e) => {
      console.log(`⚠️ 现场没删掉（${e?.code || e?.message}），留在 ${DATA_DIR}`);
    });
  })
  .catch(async (e) => {
    console.error('\n测试异常终止：', e.stack || e.message);
    console.error('\n服务端日志尾部：');
    console.error(LOG.split('\n').slice(-25).join('\n'));
    console.error(`\n现场保留在 ${DATA_DIR}`);
    try {
      CHILD?.kill();
    } catch {}
    process.exit(1);
  });
