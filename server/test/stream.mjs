import { spawn, execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * 大文件流式读取的边界：`node test/stream.mjs`
 *
 * `media.mjs` 盯的是**安全**（签名、越权、穿越）。这一支盯的是**体量**：
 * 一个 512MB 的文件、一个 3GB 的文件（都靠 `truncate` 造成稀疏文件，不真占盘），
 * 用来回答四个在小样本上看不出来的问题：
 *
 *   ① 声明长度会不会在 2^31 处翻车（`content-length` 是字符串，但算 `end - start + 1`
 *      用的是 Number；用位运算就会在 2GB 处变成负数）；
 *   ② 深处偏移是不是真的 seek 过去（稀疏文件里埋了可识别的标记字节，读错位置只会得到 0）；
 *   ③ 客户端不读的时候，服务端会不会把整个文件灌进内存（背压）；
 *   ④ 客户端半路断开，读流有没有被销毁（否则「已经关掉的播放器」还在读整部片子）。
 *
 * 内存类断言依赖能读到子进程的 RSS：Windows 用 `Get-Process`，POSIX 用 `ps`。
 * 两者都拿不到时这些检查记为 skipped 并如实打印，**不假装通过**。
 */

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(SERVER_DIR, 'data-test-stream');
const STORAGE = path.join(DATA_DIR, 'storage');

const BIG = 512 * 1024 * 1024; // 512MB
const HUGE = 3 * 1024 * 1024 * 1024; // 3GB，越过 2^31
const MARK_AT = 256 * 1024 * 1024; // 512MB 文件的正中间
const HUGE_MARK_AT = 3000000000; // 3GB 文件深处的整数位置
const MID = 8 * 1024 * 1024; // 8MB：够大不至于被「整段读进内存」掩盖问题，又小到能整份比对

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
function skip(name, why) {
  results.push({ name, ok: true, skipped: true });
  console.log(`  — ${name}   SKIP: ${why}`);
}
const section = (t) => console.log(`\n${t}`);

const auth = () => ({ authorization: `Bearer ${TOKEN}` });
const api = (p, opt = {}) =>
  fetch(BASE + p, { ...opt, headers: { ...auth(), ...(opt.headers || {}) } });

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

/** 子进程 RSS。拿不到就返回 null（断言改成 skip，而不是当成 0） */
function rssOf(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
        { encoding: 'utf8', timeout: 10000 },
      );
      const n = Number(String(out).trim().split(/\r?\n/).pop());
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 10000 });
    const kb = Number(String(out).trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

const MB = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;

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

/** 造一个稀疏大文件，并在若干偏移上埋可识别的 4KB 标记 */
async function sparseFile(abs, size, marks) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const fh = await fsp.open(abs, 'w');
  try {
    await fh.truncate(size);
    for (const { at, buf } of marks) await fh.write(buf, 0, buf.length, at);
  } finally {
    await fh.close();
  }
}

/** 每个标记用不同的填充字节，读错偏移时不会「碰巧对上」 */
function mark(fill, tag) {
  const b = Buffer.alloc(4096);
  b.fill(fill);
  b.write(tag, 0, 'utf8');
  return b;
}

async function ticket(virtual, extra = '') {
  const r = await api(`/api/v1/media/ticket?path=${encodeURIComponent(virtual)}`);
  const body = await r.json();
  if (!r.ok) throw new Error(`签发失败：${r.status} ${JSON.stringify(body)}`);
  return BASE + body.url + extra;
}

/** 读一段 Range，返回 { status, headers, buf } */
async function getRange(url, range) {
  const r = await fetch(url, { headers: { range } });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, buf };
}

async function run() {
  await boot();

  const BIG_V = '/volume1/big/大文件.bin';
  const HUGE_V = '/volume1/big/超大.bin';
  const bigMark = mark(0xa5, 'BIG-MIDDLE'); // 埋在 256MB 处
  const bigTail = mark(0x5a, 'BIG-TAIL'); // 埋在文件最后 4KB
  const hugeMark = mark(0xc3, 'HUGE-DEEP'); // 埋在 3GB 偏移 3_000_000_000
  await sparseFile(path.join(STORAGE, 'big', '大文件.bin'), BIG, [
    { at: MARK_AT, buf: bigMark },
    { at: BIG - 4096, buf: bigTail },
  ]);
  await sparseFile(path.join(STORAGE, 'big', '超大.bin'), HUGE, [
    { at: HUGE_MARK_AT, buf: hugeMark },
    { at: HUGE - 4096, buf: mark(0x3c, 'HUGE-TAIL') },
  ]);

  const baseRss = rssOf(CHILD.pid);
  const bigUrl = await ticket(BIG_V);
  const hugeUrl = await ticket(HUGE_V);

  // If-Range 那一节要「整份下载 + 逐字节比对」，所以用它 8MB 的样本：
  // 每个字节都不同（i % 251），错位一个字节都会现形。
  const midBody = Buffer.alloc(MID);
  for (let i = 0; i < MID; i++) midBody[i] = i % 251;
  await fsp.writeFile(path.join(STORAGE, 'big', '中文件.bin'), midBody);
  const midUrl = await ticket('/volume1/big/中文件.bin');

  section('① 512MB：长度、声明与 HEAD 不读盘');
  const t0 = Date.now();
  const head = await fetch(bigUrl, { method: 'HEAD' });
  const headMs = Date.now() - t0;
  check('HEAD 回 200', head.status === 200, `HTTP ${head.status}`);
  check('content-length 是 512MB', head.headers.get('content-length') === String(BIG), head.headers.get('content-length'));
  check('声明支持 Range', head.headers.get('accept-ranges') === 'bytes');
  check('HEAD 不读盘（< 400ms）', headMs < 400, `${headMs}ms`);

  section('② 深处偏移：真的 seek 过去，而不是从头读');
  const mid = await getRange(bigUrl, `bytes=${MARK_AT}-${MARK_AT + 4095}`);
  check('中间段回 206', mid.status === 206, `HTTP ${mid.status}`);
  check(
    'content-range 指向 256MB 处',
    mid.headers.get('content-range') === `bytes ${MARK_AT}-${MARK_AT + 4095}/${BIG}`,
    mid.headers.get('content-range'),
  );
  check('读到的正是埋在那里的标记', mid.buf.equals(bigMark), `${mid.buf.length} 字节`);

  section('③ 开放区间与后缀区间');
  const openEnd = await getRange(bigUrl, `bytes=${BIG - 512}-`);
  check('bytes=X- 到文件末尾', openEnd.status === 206 && openEnd.buf.length === 512,
    `HTTP ${openEnd.status} / ${openEnd.buf.length} 字节`);
  const tail = await getRange(bigUrl, 'bytes=-4096');
  check('bytes=-4096 是「最后 4096 字节」', tail.status === 206 && tail.buf.equals(bigTail),
    tail.headers.get('content-range'));
  const one = await getRange(bigUrl, 'bytes=0-0');
  check('bytes=0-0 只回 1 字节', one.status === 206 && one.buf.length === 1, `${one.buf.length} 字节`);

  section('④ 越界与畸形：都不是 500');
  const over = await fetch(bigUrl, { headers: { range: `bytes=${BIG}-` } });
  check('起点等于长度回 416', over.status === 416, `HTTP ${over.status}`);
  check('416 带完整长度', over.headers.get('content-range') === `bytes */${BIG}`, over.headers.get('content-range'));
  const malformed = await fetch(bigUrl, { headers: { range: 'bytes=abc-def' } });
  check('畸形 Range 退回整文件 200', malformed.status === 200, `HTTP ${malformed.status}`);
  malformed.body?.cancel();

  section('⑤ 3GB：越过 2^31 的长度与偏移');
  const hugeHead = await fetch(hugeUrl, { method: 'HEAD' });
  check('3GB HEAD 回 200', hugeHead.status === 200, `HTTP ${hugeHead.status}`);
  check(
    'content-length 是 3221225472（不是负数）',
    hugeHead.headers.get('content-length') === String(HUGE),
    hugeHead.headers.get('content-length'),
  );
  const deep = await getRange(hugeUrl, `bytes=${HUGE_MARK_AT}-${HUGE_MARK_AT + 4095}`);
  check('3GB 深处回 206', deep.status === 206, `HTTP ${deep.status}`);
  check(
    'content-range 算术没有溢出',
    deep.headers.get('content-range') === `bytes ${HUGE_MARK_AT}-${HUGE_MARK_AT + 4095}/${HUGE}`,
    deep.headers.get('content-range'),
  );
  check('3GB 深处读到标记', deep.buf.equals(hugeMark), `${deep.buf.length} 字节`);
  const hugeTail = await getRange(hugeUrl, 'bytes=-4096');
  check('3GB 末尾后缀区间正确', hugeTail.status === 206 && hugeTail.buf.slice(0, 9).toString() === 'HUGE-TAIL',
    hugeTail.headers.get('content-range'));

  section('⑥ 64 路并发小段：不互相串、不耗尽连接');
  const offsets = Array.from({ length: 64 }, (_, i) => (i * 7919 * 1024) % (BIG - 4096));
  const parallel = await Promise.all(offsets.map((at) => getRange(bigUrl, `bytes=${at}-${at + 1023}`)));
  check('64 个请求全部 206', parallel.every((r) => r.status === 206), `${parallel.filter((r) => r.status === 206).length}/64`);
  check(
    '64 个 content-range 各自正确',
    parallel.every((r, i) => r.headers.get('content-range') === `bytes ${offsets[i]}-${offsets[i] + 1023}/${BIG}`),
  );
  check('每段都是 1024 字节', parallel.every((r) => r.buf.length === 1024));

  section('⑦ 背压：客户端不读时，服务端不许把整文件灌进内存');
  const controller = new AbortController();
  const slow = await fetch(bigUrl, { signal: controller.signal });
  const reader = slow.body.getReader();
  let pulled = 0;
  while (pulled < 2 * 1024 * 1024) {
    const { value, done } = await reader.read();
    if (done) break;
    pulled += value.length;
  }
  const rssPaused = rssOf(CHILD.pid);
  await sleep(1200); // 暂停期间服务端应当被背压拦住
  const rssAfterPause = rssOf(CHILD.pid);
  if (baseRss === null || rssPaused === null || rssAfterPause === null) {
    skip('暂停读取时内存不随文件增长', '拿不到子进程 RSS');
  } else {
    const grow = rssAfterPause - baseRss;
    check(
      '暂停 1.2s 后内存增量远小于文件体积',
      grow < 150 * 1024 * 1024,
      `基线 ${MB(baseRss)} → ${MB(rssAfterPause)}（+${MB(grow)}，文件 512MB）`,
    );
  }

  section('⑧ 客户端半路断开：读流必须停，进程必须活着');
  controller.abort();
  await sleep(600);
  const alive = await fetch(`${BASE}/api/v1/ping`).catch(() => null);
  check('断开后服务仍可响应', alive?.ok === true, `HTTP ${alive?.status ?? 'no response'}`);
  const after = rssOf(CHILD.pid);
  if (baseRss === null || after === null) {
    skip('断开后内存回落', '拿不到子进程 RSS');
  } else {
    check('断开 0.6s 后内存没有留下整段缓冲', after - baseRss < 150 * 1024 * 1024, `+${MB(after - baseRss)}`);
  }
  const reread = await getRange(bigUrl, 'bytes=0-1023');
  check('断开之后同一条直链仍能正常续读', reread.status === 206 && reread.buf.length === 1024);
  check(
    '服务端日志里没有未处理异常',
    !/ERR_STREAM_PREMATURE_CLOSE|UnhandledPromiseRejection|EPIPE|MaxListenersExceeded/i.test(LOG),
    LOG.split('\n').filter((l) => /Error|error/i.test(l)).slice(0, 2).join(' / ') || '干净',
  );

  section('⑨ HEAD 带 Range：播放器探长度时常这么发');
  const headRange = await fetch(bigUrl, { method: 'HEAD', headers: { range: 'bytes=100-199' } });
  check('HEAD + Range 回 206', headRange.status === 206, `HTTP ${headRange.status}`);
  check(
    'HEAD + Range 带 content-range',
    headRange.headers.get('content-range') === `bytes 100-199/${BIG}`,
    headRange.headers.get('content-range'),
  );
  check('HEAD + Range 的 content-length 是区间长度', headRange.headers.get('content-length') === '100',
    headRange.headers.get('content-length'));
  section('⑩ If-Range：续传时确认「还是不是同一个文件」');
  const midHead = await fetch(midUrl, { method: 'HEAD' });
  const midEtag = midHead.headers.get('etag');
  const midLastModified = midHead.headers.get('last-modified');
  check('响应带 ETag', /^".+"$/.test(String(midEtag)), midEtag);
  check('响应带 Last-Modified', Boolean(Date.parse(String(midLastModified))), midLastModified);

  const sameFile = await fetch(midUrl, { headers: { range: 'bytes=1024-2047', 'if-range': midEtag } });
  const sameBuf = Buffer.from(await sameFile.arrayBuffer());
  check('If-Range 匹配 ETag → 仍是 206', sameFile.status === 206, `HTTP ${sameFile.status}`);
  check('续传的字节正确', sameBuf.equals(midBody.subarray(1024, 2048)), `${sameBuf.length} 字节`);

  const stale = await fetch(midUrl, { headers: { range: 'bytes=1024-2047', 'if-range': '"stale-etag"' } });
  const staleBuf = Buffer.from(await stale.arrayBuffer());
  check('If-Range 不匹配 → 200 整文件（不是 416）', stale.status === 200, `HTTP ${stale.status}`);
  check('整文件不带 content-range', stale.headers.get('content-range') === null);
  check('整文件长度是完整长度', staleBuf.length === MID, `${staleBuf.length} / ${MID} 字节`);

  const byDate = await fetch(midUrl, { headers: { range: 'bytes=0-15', 'if-range': midLastModified } });
  check('If-Range 用日期也认（老下载器只发这个）', byDate.status === 206, `HTTP ${byDate.status}`);
  byDate.body?.cancel();

  // 同名替换：这是 If-Range 存在的唯一理由。没有它，续传会把两代字节拼成一个坏文件。
  await sleep(20);
  await fsp.writeFile(path.join(STORAGE, 'big', '中文件.bin'), midBody.subarray(0, MID - 4096));
  const replaced = await fetch(midUrl, { headers: { range: 'bytes=1024-2047', 'if-range': midEtag } });
  const replacedBuf = Buffer.from(await replaced.arrayBuffer());
  check('文件被同名替换后，旧 ETag 的续传退回 200 整文件', replaced.status === 200, `HTTP ${replaced.status}`);
  check('回的是新一代的完整内容', replacedBuf.length === MID - 4096, `${replacedBuf.length} 字节`);
  const newHead = await fetch(midUrl, { method: 'HEAD' });
  check('替换后 ETag 变了', newHead.headers.get('etag') !== midEtag,
    `${midEtag} → ${newHead.headers.get('etag')}`);

  section('⑪ 6 路同时慢读：每路都有自己的缓冲，加起来也不能是整文件');
  const controllers = Array.from({ length: 6 }, () => new AbortController());
  const streams = await Promise.all(
    controllers.map((c) => fetch(bigUrl, { signal: c.signal }).then((r) => r.body.getReader())),
  );
  for (const reader of streams) {
    let got = 0;
    while (got < 256 * 1024) {
      const { value, done } = await reader.read();
      if (done) break;
      got += value.length;
    }
  }
  await sleep(1000);
  const rssMany = rssOf(CHILD.pid);
  if (baseRss === null || rssMany === null) {
    skip('6 路慢读的内存总和仍然有界', '拿不到子进程 RSS');
  } else {
    const grow = rssMany - baseRss;
    check(
      '6 路慢读的内存总和仍然有界',
      grow < 200 * 1024 * 1024,
      `基线 ${MB(baseRss)} → ${MB(rssMany)}（+${MB(grow)}，6 × 512MB）`,
    );
  }
  for (const c of controllers) c.abort();
  await sleep(400);
  const aliveAfterMany = await fetch(`${BASE}/api/v1/ping`).catch(() => null);
  check('6 路全部断开后服务仍可响应', aliveAfterMany?.ok === true, `HTTP ${aliveAfterMany?.status ?? 'no response'}`);
  check(
    '断开后监听器没有泄漏警告',
    !/MaxListenersExceededWarning/i.test(LOG),
    '日志无 MaxListeners 警告',
  );

  section('结果');
  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped);
  console.log(`  ${results.length - failed.length - skipped.length}/${results.length - skipped.length} 通过` +
    (skipped.length ? `，${skipped.length} 条 skipped` : '') + (failed.length ? `，${failed.length} 失败` : ''));
  for (const f of failed) console.log(`  ✗ ${f.name}`);
  if (failed.length) process.exitCode = 1;
}

try {
  await run();
} finally {
  if (CHILD) {
    CHILD.kill();
    await sleep(200);
  }
  // 稀疏文件不占太多盘，但 3GB 的目录项与临时库仍要清掉，免得下次进来先看到一堆遗留
  await fsp.rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
}
