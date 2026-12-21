import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * 自研照片层（`src/photos-native.js`）的 HTTP 契约测试。
 *
 * 与 `test/engine.mjs` 的分工：那边测「配了 ENGINE_URL 时代理 PiGallery2」，
 * 这里测「没配 ENGINE_URL 时这一层自己成立」——同一份路由契约、同一套第二层隔离，
 * 但是目录优先、无索引、缩略图按需生成。**不起假引擎**，全部打真实文件系统。
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(SERVER_DIR, 'data-test-photos');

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
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });

/** 1×1 的最小合法 JPEG。真图才能验「缩略图生成」这条路，假字节只会验出解码失败 */
const JPEG_1PX = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
    'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

async function buildFixture(dir) {
  const storage = path.join(dir, 'storage');
  const base = path.join(storage, '爸爸');
  await fsp.mkdir(path.join(base, '2026'), { recursive: true });
  await fsp.mkdir(path.join(base, '相册', '内页'), { recursive: true });
  await fsp.mkdir(path.join(base, '@eaDir', 'a.jpg'), { recursive: true });
  await fsp.mkdir(path.join(storage, '孩子'), { recursive: true });

  const write = async (p, bytes, mtime) => {
    await fsp.writeFile(p, bytes);
    if (mtime) await fsp.utimes(p, mtime, mtime);
  };

  // 三张照片，mtime 拉开，用来验「新的在前」
  await write(path.join(base, '2026', 'a.jpg'), JPEG_1PX, new Date('2026-01-03T00:00:00Z'));
  await write(path.join(base, '2026', 'b.png'), Buffer.from('89504e470d0a1a0a', 'hex'), new Date('2026-02-01T00:00:00Z'));
  await write(path.join(base, '2026', 'c.heic'), Buffer.from('heic-heic'), new Date('2026-03-01T00:00:00Z'));
  // 视频：缩略图必须如实回「不支持」，而不是回一张坏图
  await write(path.join(base, '2026', 'v.mp4'), Buffer.from('mp4mp4'), new Date('2026-04-01T00:00:00Z'));
  // 非媒体：共享目录里这些东西比照片还多。它们解不出缩略图，而回退是直出原图，
  // 所以必须压根不进相册 —— 否则滚一屏就是几十 MB 的白流量（见 mediaTypeOf 注释）
  await write(path.join(base, '2026', 'base(3).apk'), Buffer.from('PK-apk'), new Date('2026-06-01T00:00:00Z'));
  await write(path.join(base, '2026', 'notes.txt'), Buffer.from('hello'), new Date('2026-06-02T00:00:00Z'));
  await write(path.join(base, '2026', 'pack.zip'), Buffer.from('PK-zip'), new Date('2026-06-03T00:00:00Z'));
  // 系统目录里的东西不该出现在相册里
  await write(path.join(base, '@eaDir', 'a.jpg', 'SYNOPHOTO_THUMB_M.jpg'), JPEG_1PX);
  // 空相册目录：应出现在 directories 里（点进去才是空的）
  await write(path.join(base, '相册', '内页', 'd.jpg'), JPEG_1PX, new Date('2026-05-01T00:00:00Z'));
}

async function boot({ dir }) {
  await fsp.rm(dir, { recursive: true, force: true });
  await buildFixture(dir);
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
      // 刻意不设 ENGINE_URL：这就是「自研层」的默认形态
      ENGINE_URL: '',
      ENGINE_ADMIN_USER: '',
      ENGINE_ADMIN_PASSWORD: '',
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
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

async function binary(inst, token, p) {
  const r = await fetch(inst.base + p, { headers: { authorization: `Bearer ${token}` } });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, buf, headers: r.headers };
}

const q = (p) => `?path=${encodeURIComponent(p)}`;

let S = null;
let dad = null;

try {
  section('启动与接入状态');
  S = await boot({ dir: DATA_DIR });
  check('启动日志说明这一层是自研的（不是「未接入」）', /照片引擎.*自研/.test(S.log()), (S.log().match(/照片引擎.*/) ?? [''])[0].trim());

  const st = await api(S, S.root, '/api/v1/photos/status');
  check('status: configured=true + mode=native', st.status === 200 && st.json.configured === true && st.json.mode === 'native', st.text.slice(0, 120));

  section('列目录：目录优先 + 系统目录过滤');
  const cu = await api(S, S.root, '/api/v1/users', { method: 'POST', body: { name: '爸爸' } });
  const uid = cu.json?.user?.id;
  check('建成员（不配引擎也能建，engine 字段如实 skipped）', cu.status === 201 && Boolean(uid) && cu.json?.engine?.skipped === true, JSON.stringify(cu.json?.engine));
  await api(S, S.root, `/api/v1/users/${uid}/dirs`, { method: 'PUT', body: { dirs: ['/volume1/爸爸'] } });
  const tk = await api(S, S.root, '/api/v1/tokens', { method: 'POST', body: { name: '爸爸的手机', userId: uid } });
  dad = { id: uid, token: tk.json.token };

  const root = await api(S, dad.token, '/api/v1/photos/dir');
  check('不传 path = 该成员的默认目录', root.status === 200 && root.json.path === '/volume1/爸爸', root.json?.path);

  const dir = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸/2026'));
  const names = (dir.json?.media ?? []).map((m) => m.name);
  check('回四个媒体项（不含 @eaDir 里的索引缩略图）', names.length === 4 && !names.includes('SYNOPHOTO_THUMB_M.jpg'), JSON.stringify(names));
  check('新的在前（mtime 倒序）', names[0] === 'v.mp4' && names[1] === 'c.heic', JSON.stringify(names));
  check('类型按扩展名判', dir.json?.media.find((m) => m.name === 'v.mp4')?.type === 'video' && dir.json?.media.find((m) => m.name === 'a.jpg')?.type === 'photo');
  check('takenAt 用 mtime（毫秒）', dir.json?.media.find((m) => m.name === 'a.jpg')?.takenAt === Date.parse('2026-01-03T00:00:00Z'));
  check('enginePath 如实为 null（自研层没有引擎侧路径）', dir.json?.enginePath === null);
  check('count 报的是总数而不是切片长度', dir.json?.count?.media === 4 && dir.json?.count?.directories === 0, JSON.stringify(dir.json?.count));
  check(
    '非媒体（apk/zip/txt）不进相册，count 也不把它们算进去',
    !names.includes('base(3).apk') && !names.includes('notes.txt') && !names.includes('pack.zip'),
    JSON.stringify(names),
  );

  const up = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸'));
  const subdirs = (up.json?.directories ?? []).map((d) => d.name);
  check('子目录含空的「相册」、不含 @eaDir', subdirs.includes('2026') && subdirs.includes('相册') && !subdirs.includes('@eaDir'), JSON.stringify(subdirs));

  const deeper = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸/相册/内页'));
  check('空相册往里翻也有内容（d.jpg）', deeper.status === 200 && deeper.json?.count?.media === 1);

  section('deep=1：相册要数整棵子树');
  // 平板真机上撞出来的问题：备份默认按「年/月」分层（resolveSubdir 的 date 规则），
  // 而相册卡只数一层，于是「日常照」显示 0 张、点进去说「这个相册里还没有照片」。
  const flat = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸'));
  check('不带 deep 时只数这一层（照片全在子目录里 → 0 张）',
    flat.json?.count?.media === 0 && flat.json?.count?.directories === 2,
    JSON.stringify(flat.json?.count));

  const deep = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸') + '&deep=1');
  const deepNames = (deep.json?.media ?? []).map((m) => m.name);
  check('deep=1 数到两层以内的全部媒体', deep.json?.count?.media === 5, JSON.stringify(deep.json?.count));
  check('deep=1 里子目录的结构照旧（directories 仍是紧邻的一层）',
    (deep.json?.directories ?? []).map((d) => d.name).join(',') === '2026,相册',
    JSON.stringify((deep.json?.directories ?? []).map((d) => d.name)));
  check('deep=1 也保持「新的在前」（d.jpg 5 月最新，a.jpg 1 月最旧）',
    deepNames[0] === 'd.jpg' && deepNames[deepNames.length - 1] === 'a.jpg', JSON.stringify(deepNames));
  check('deep=1 不把 @eaDir 里的索引缩略图算进来', !deepNames.includes('SYNOPHOTO_THUMB_M.jpg'), JSON.stringify(deepNames));
  check('deep=1 的路径仍是虚拟路径（不带盘符/根前缀）',
    deepNames.length > 0 && (deep.json?.media ?? []).every((m) => m.path.startsWith('/volume1/爸爸/')),
    (deep.json?.media ?? [])[0]?.path);
  check('没被预算截断时不给 truncated 标记', deep.json?.count?.truncated !== true, JSON.stringify(deep.json?.count));

  const shallowDepth = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸/2026') + '&deep=1');
  check('叶子目录 deep=1 与普通列目录等价', shallowDepth.json?.count?.media === 4, JSON.stringify(shallowDepth.json?.count));

  const batchDir = path.join(DATA_DIR, 'storage', '爸爸', '分批');
  await fsp.mkdir(batchDir);
  for (let i = 0; i < 65; i++) {
    const file = path.join(batchDir, `${String(i).padStart(2, '0')}.jpg`);
    await fsp.writeFile(file, JPEG_1PX);
    await fsp.utimes(file, 1700000000 + i, 1700000000 + i);
  }
  const batchUrl = '/api/v1/photos/dir' + q('/volume1/爸爸/分批');
  const batch = await api(S, dad.token, batchUrl);
  const recursive = await api(S, dad.token, batchUrl + '&deep=1');
  check('跨批次完整计数和全局排序', batch.json?.count?.media === 65 && batch.json.media.length === 65
    && batch.json.media[0].name === '64.jpg' && batch.json.media.at(-1).name === '00.jpg');
  check('递归复用首层后媒体列表一致', recursive.status === 200
    && JSON.stringify(recursive.json.media) === JSON.stringify(batch.json.media));

  section('缩略图：懒生成 + 落盘缓存');
  const t1 = await binary(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/爸爸/2026/a.jpg'));
  check('small 缩略图 200 且是 image/jpeg', t1.status === 200 && t1.headers.get('content-type') === 'image/jpeg' && t1.buf.length > 0, `${t1.status} ${t1.headers.get('content-type')} ${t1.buf.length}B`);
  const thumbsDir = path.join(DATA_DIR, 'thumbs');
  const cached = await fsp.readdir(thumbsDir).catch(() => []);
  check('缩略图落进 data/thumbs 缓存目录', cached.length > 0, JSON.stringify(cached));
  const t2 = await binary(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/爸爸/2026/a.jpg'));
  check('同图再取一次仍 200（命中缓存不报错）', t2.status === 200 && t2.buf.length === t1.buf.length);
  const big = await binary(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/爸爸/2026/a.jpg') + '&size=large');
  check('size=large 可用的另一档', big.status === 200 && big.buf.length > 0);
  const bogus = await binary(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/爸爸/2026/a.jpg') + '&size=../../etc/passwd');
  check('非法 size 落回 small（不拼进路径）', bogus.status === 200 && bogus.headers.get('content-type') === 'image/jpeg');

  const vt = await api(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/爸爸/2026/v.mp4'));
  check('视频缩略图如实 501（不伪造封面）', vt.status === 501 && vt.json?.code === 'THUMB_UNSUPPORTED', vt.text.slice(0, 120));

  // 这条防的是「直出原图」这个回退：.apk 不是图片，回退会把整包推给手机
  const apkThumb = await api(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/爸爸/2026/base(3).apk'));
  check('安装包缩略图同样如实 501（不回退直出几十 MB 原文件）', apkThumb.status === 501 && apkThumb.json?.code === 'THUMB_UNSUPPORTED', apkThumb.text.slice(0, 120));

  const orig = await binary(S, dad.token, '/api/v1/photos/original' + q('/volume1/爸爸/2026/a.jpg'));
  check('原图字节与磁盘一致', orig.status === 200 && orig.buf.equals(JPEG_1PX), `${orig.buf.length}B vs ${JPEG_1PX.length}B`);

  section('第二层隔离（与引擎模式同一套判据）');
  const other = await binary(S, dad.token, '/api/v1/photos/thumb' + q('/volume1/孩子/x.jpg'));
  check('越出成员目录 → 403', other.status === 403, other.headers.get('content-type'));
  const otherDir = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/孩子'));
  check('越界列目录 → 403 OUT_OF_MEMBER_DIR', otherDir.status === 403 && otherDir.json?.code === 'OUT_OF_MEMBER_DIR', otherDir.text.slice(0, 100));

  const nolink = await (async () => {
    const free = await api(S, S.root, '/api/v1/users', { method: 'POST', body: { name: '待分配' } });
    const t = await api(S, S.root, '/api/v1/tokens', { method: 'POST', body: { name: '待分配的手机', userId: free.json.user.id } });
    // 「没目录」= 管理员显式把 dirs 清空。新建成员默认有一条「/根/名字」的默认目录
    await api(S, S.root, `/api/v1/users/${free.json.user.id}/dirs`, { method: 'PUT', body: { dirs: [] } });
    return api(S, t.json.token, '/api/v1/photos/dir');
  })();
  check('没分配目录的成员 → 403 NO_DIR_ASSIGNED', nolink.status === 403 && nolink.json?.code === 'NO_DIR_ASSIGNED', nolink.text.slice(0, 100));

  const escape = await (async () => {
    const target = path.join(DATA_DIR, 'storage', '爸爸', '越权链接');
    const from = path.join(DATA_DIR, 'storage', '孩子');
    // Windows 上普通 symlink 要管理员权限，目录链接（junction）普通用户就能建
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    let made = true;
    await fsp.symlink(from, target, type).catch(() => {
      made = false;
    });
    if (!made) return { skipped: true };
    return api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸/越权链接'));
  })();
  if (escape.skipped) {
    check('符号链接越权 → 403 SYMLINK_ESCAPE', true, '本机建不了目录链接，跳过（Linux 上必测）');
  } else {
    check('符号链接越权 → 403 SYMLINK_ESCAPE', escape.status === 403 && escape.json?.code === 'SYMLINK_ESCAPE', escape.text.slice(0, 120));
  }

  section('自研检索与引擎专属能力降级');
  const search = await api(S, dad.token, '/api/v1/photos/search?text=a');
  check('本地搜索可用且返回范围内媒体', search.status === 200 && Array.isArray(search.json?.media) && search.json.media.every((x) => x.path.startsWith('/volume1/爸爸/')), search.text.slice(0, 100));
  const auto = await api(S, dad.token, '/api/v1/photos/autocomplete?text=a');
  check('本地联想可用', auto.status === 200 && Array.isArray(auto.json?.terms));
  const rec = await api(S, S.root, '/api/v1/photos/engine');
  check('引擎对账 → 501 NO_ENGINE（没有引擎可对账）', rec.status === 501 && rec.json?.code === 'NO_ENGINE', rec.text.slice(0, 100));

  const missing = await api(S, dad.token, '/api/v1/photos/dir' + q('/volume1/爸爸/不存在'));
  check('不存在的目录 → 404 NOT_FOUND', missing.status === 404 && missing.json?.code === 'NOT_FOUND', missing.text.slice(0, 100));
} catch (e) {
  check('用例执行未抛异常', false, e.stack ?? String(e));
} finally {
  if (S) await S.kill();
  await fsp.rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length ? '✗' : '✓'} ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  for (const f of failed) console.log(`  失败：${f.name}`);
  process.exitCode = 1;
}
