import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 真起 HTTP 服务验证：/s/:token 分享页、访问码、目录浏览、下载、上传、
 * 以及 GET /api/v1/shares/:id 返回的 visits 访问日志。
 */
const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = path.join(os.tmpdir(), `nas-share-access-${process.pid}`);
const STORAGE = path.join(DATA_DIR, 'storage');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child = null;
let LOG = '';
let BASE = '';
let TOKEN = '';

async function pickPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function boot() {
  await fsp.rm(DATA_DIR, { recursive: true, force: true });
  await fsp.mkdir(path.join(STORAGE, 'docs', 'sub'), { recursive: true });
  await fsp.mkdir(path.join(STORAGE, 'inbox'), { recursive: true });
  await fsp.writeFile(path.join(STORAGE, 'docs', 'hello.txt'), 'hello share\n');
  await fsp.writeFile(path.join(STORAGE, 'docs', 'sub', 'note.txt'), 'note\n');
  await fsp.writeFile(path.join(STORAGE, 'docs', 'a&b.txt'), 'amp\n');
  const port = await pickPort();
  BASE = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['src/index.js'], {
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
  child.stdout.on('data', (d) => (LOG += d));
  child.stderr.on('data', (d) => (LOG += d));
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${BASE}/api/v1/ping`);
      if (r.ok) { TOKEN = (await fsp.readFile(path.join(DATA_DIR, 'token.txt'), 'utf8')).trim(); return; }
    } catch {}
    await sleep(100);
  }
  throw new Error(`share-access test: 服务启动失败\n${LOG}`);
}

const adminHeaders = () => ({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
async function api(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: adminHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { r, data };
}
async function createShare(input) {
  const { r, data } = await api('POST', '/api/v1/shares', input);
  assert.equal(r.status, 201, JSON.stringify(data));
  return data.share;
}
async function detail(id) {
  const { r, data } = await api('GET', `/api/v1/shares/${encodeURIComponent(id)}`);
  assert.equal(r.status, 200, JSON.stringify(data));
  return data.share;
}

async function main() {
  await boot();
  let passed = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('  ✓ ' + msg); };

  // ── 主分享：访问码 + 目录浏览 + 下载 + 访问日志 ──
  const main = await createShare({ path: '/volume1/docs', name: '测试<分享>&1', accessCode: '2468', allowDownload: true, allowList: true });
  ok(typeof main.token === 'string' && main.token.length > 10, '创建主分享成功');

  let r = await fetch(`${BASE}/s/${main.token}`);
  let html = await r.text();
  ok(r.status === 401 && /text\/html/.test(r.headers.get('content-type') || ''), '无访问码打开分享页返回 401 HTML');
  ok(html.includes('访问码') && !html.includes('hello.txt'), '访问码表单不泄露文件列表');

  r = await fetch(`${BASE}/s/${main.token}?code=nope`);
  html = await r.text();
  ok(r.status === 401 && html.includes('不正确'), '错误访问码返回 401 并提示');

  r = await fetch(`${BASE}/s/${main.token}?code=2468`);
  html = await r.text();
  ok(r.status === 200 && html.startsWith('<!doctype html>'), '正确访问码打开 HTML 分享页');
  ok(html.includes('hello.txt') && html.includes('sub/'), '目录分享列出文件与子目录');
  ok(html.includes('测试&lt;分享&gt;&amp;1') && html.includes('a&amp;b.txt'), '分享名与文件名做 HTML 转义');
  ok(html.includes(`/api/v1/share/${main.token}/download?path=hello.txt`) && html.includes('code=2468'), '文件行给出带访问码的下载链接');
  ok(html.includes('返回上一级') === false, '根目录不显示返回上一级');

  r = await fetch(`${BASE}/s/${main.token}?code=2468&path=sub`);
  html = await r.text();
  ok(r.status === 200 && html.includes('note.txt') && html.includes('返回上一级'), '子目录浏览与返回上一级链接');

  let d = await detail(main.id);
  ok(Array.isArray(d.visits) && d.visits.length === 4, '管理员详情返回 visits（4 条页面访问）');
  ok(d.visits[0].ok === true && d.visits[0].action === 'view', '最近一条访问成功且 action=view');
  ok(d.visits.some((v) => v.ok === false && v.code === 'BAD_ACCESS_CODE'), '失败访问（访问码错误）也记日志');
  ok(d.access_count === 2, '只有成功访问计入 access_count（两次页面访问）');

  r = await fetch(`${BASE}/api/v1/share/${main.token}/download?path=hello.txt&code=2468`);
  const body = await r.text();
  ok(r.status === 200 && body === 'hello share\n' && /attachment/.test(r.headers.get('content-disposition') || ''), '页面同款下载链接返回文件');
  d = await detail(main.id);
  ok(d.visits[0].action === 'download' && d.visits[0].ok === true && d.visits[0].path === 'hello.txt', '下载成功记一条 action=download 的日志');

  r = await fetch(`${BASE}/api/v1/share/${main.token}/list?code=2468`);
  ok(r.status === 200 && (await r.text()).includes('hello.txt'), '原有 JSON list 接口仍能使用');
  d = await detail(main.id);
  ok(d.visits[0].action === 'list' && d.visits[0].ok === true, 'JSON list 访问也记 action=list 日志');

  r = await fetch(`${BASE}/s/${main.token}?code=2468&path=..%2F..%2F..%2Fetc`);
  ok(r.status === 403, '分享页拒绝目录穿越（403）');

  // ── 单文件分享：直接显示下载按钮 ──
  const single = await createShare({ path: '/volume1/docs/hello.txt', name: '单文件分享', allowDownload: true });
  r = await fetch(`${BASE}/s/${single.token}`);
  html = await r.text();
  ok(r.status === 200 && html.includes('下载文件') && html.includes('hello.txt'), '单文件分享页显示下载按钮');

  // ── 禁止列目录：页面不泄露文件名 ──
  const noList = await createShare({ path: '/volume1/docs', allowList: false, allowDownload: true });
  r = await fetch(`${BASE}/s/${noList.token}`);
  html = await r.text();
  ok(r.status === 200 && html.includes('未开启目录浏览') && !html.includes('hello.txt'), 'allow_list=false 的页面不列目录');

  // ── 过期分享：410 文本页并记 EXPIRED ──
  const expired = await createShare({ path: '/volume1/docs', expiresAt: Date.now() - 1 });
  r = await fetch(`${BASE}/s/${expired.token}`);
  html = await r.text();
  ok(r.status === 410 && html.includes('分享已过期'), '过期分享页返回 410');
  d = await detail(expired.id);
  ok(d.visits[0].code === 'EXPIRED' && d.visits[0].ok === false, '过期访问记 EXPIRED 日志');

  // ── 上传分享：页内有上传控件，PUT 上传成功并记 upload ──
  const up = await createShare({ path: '/volume1/inbox', accessCode: 'up1', allowUpload: true });
  r = await fetch(`${BASE}/s/${up.token}?code=up1`);
  html = await r.text();
  ok(r.status === 200 && html.includes('share-upload') && html.includes('上传文件'), '可上传分享页显示上传控件');
  r = await fetch(`${BASE}/api/v1/share/${up.token}?code=up1`, { method: 'PUT', headers: { 'x-file-name': 'from-page.txt' }, body: 'uploaded-by-test' });
  ok(r.status === 201, 'PUT 上传接口可上传文件');
  ok((await fsp.readFile(path.join(STORAGE, 'inbox', 'from-page.txt'), 'utf8')) === 'uploaded-by-test', '上传文件落盘');
  d = await detail(up.id);
  ok(d.visits[0].action === 'upload' && d.visits[0].ok === true, '上传成功记 action=upload 日志');

  console.log(`share-access: ok (${passed} checks)`);
}

try {
  await main();
} catch (e) {
  console.error('\nshare-access 测试失败：', e.stack || e.message);
  console.error('\n服务端日志尾部：\n' + LOG.split('\n').slice(-20).join('\n'));
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
  await fsp.rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
}
