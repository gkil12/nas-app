import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

// 必须在动态 import 之前设置：config.js 在 import 时读这些环境变量。
const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'nas-extras-infra-'));
const storage = path.join(tmpRoot, 'volume1');
await fsp.mkdir(path.join(storage, 'docs', 'sub'), { recursive: true });
await fsp.mkdir(path.join(storage, 'media'), { recursive: true });
await fsp.writeFile(path.join(storage, 'docs', 'a.txt'), 'hello world');
await fsp.writeFile(path.join(storage, 'docs', 'sub', 'b.bin'), Buffer.from([0, 1, 2, 3]));
await fsp.writeFile(path.join(storage, 'media', 'clip.mp4'), Buffer.alloc(16, 1));
await fsp.writeFile(path.join(storage, 'media', 'song.mp3'), Buffer.alloc(8, 2));
await fsp.writeFile(path.join(storage, 'media', 'pic.jpg'), Buffer.alloc(4, 3));
await fsp.writeFile(path.join(storage, 'media', 'note.txt'), 'not media');

process.env.NAS_DATA_DIR = path.join(tmpRoot, 'data');
process.env.NAS_ROOTS = JSON.stringify([{ virtual: '/volume1', disk: storage }]);
process.env.NAS_TOKEN = 'test-token-extras-infra';
delete process.env.NAS_DLNA_ENABLED;
delete process.env.NAS_DLNA_PORT;
delete process.env.NAS_DLNA_HTTP_PORT;
delete process.env.NAS_DLNA_NAME;

const zipExport = await import('../src/zip-export.js');
const extras = await import('../src/routes/extras-infra.js');
const notif = await import('../src/notifications.js');
const dlna = await import('../src/dlna.js');
const mediaLink = await import('../src/media-link.js');

const handlers = new Map();
extras.register({ add: (method, route, handler) => handlers.set(`${method} ${route}`, handler) });

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    headersSent: false,
    ended: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
      return this;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      }
      this.ended = true;
      return this;
    },
    on() { return this; },
  };
}

function makeReq(method, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = {};
  return req;
}

const rootCtx = (query = '') => ({
  query: new URLSearchParams(query),
  principal: { kind: 'root', id: 'root', name: 'root', scope: 'full', userId: null },
});

/** 极简 ZIP 读回：只够这个测试校验（无 ZIP64、无注释）。 */
function parseZip(buf) {
  assert.equal(buf.readUInt32LE(0), 0x04034b50, '本地文件头签名 PK\\x03\\x04');
  const eocd = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocd), 0x06054b50, 'EOCD 签名');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const list = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, '中央目录签名');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const local = buf.readUInt32LE(p + 42);
    assert.equal(buf.readUInt32LE(local), 0x04034b50);
    const ln = buf.readUInt16LE(local + 26);
    const le = buf.readUInt16LE(local + 28);
    const start = local + 30 + ln + le;
    const comp = buf.subarray(start, start + csize);
    const content = method === 8 ? zlib.inflateRawSync(comp) : comp;
    list.push({ name, flags, method, usize, content, crc: buf.readUInt32LE(p + 16) });
    p += 46 + nlen + elen + clen;
  }
  return list;
}

test('extras-infra registers the full route list', () => {
  assert.deepEqual([...handlers.keys()], [
    'GET /api/v1/files/pack-download/status',
    'POST /api/v1/files/pack-download',
    'GET /api/v1/dlna/status',
    'GET /api/v1/dlna/description',
    'GET /api/v1/dlna/playlist',
    'GET /api/v1/dlna/media',
    'HEAD /api/v1/dlna/media',
    'GET /api/v1/notifications',
    'POST /api/v1/notifications/read',
    'POST /api/v1/notifications/subscribe',
    'GET /api/v1/notifications/subscriptions',
    'POST /api/v1/notifications/send',
  ]);
});

test('createZipBuffer builds a valid ZIP: PK header, UTF-8 flag, round-trips bytes', () => {
  const buf = zipExport.createZipBuffer([
    { name: 'hello.txt', data: 'hello world', mtime: new Date(2024, 0, 2, 3, 4, 6) },
    { name: '目录/中文.txt', data: Buffer.from('你好，NAS') },
    { name: 'empty.txt', data: '' },
  ]);
  assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK');
  const entries = parseZip(buf);
  assert.deepEqual(entries.map((e) => e.name), ['hello.txt', '目录/中文.txt', 'empty.txt']);
  assert.equal(entries[0].content.toString(), 'hello world');
  assert.equal(entries[1].content.toString('utf8'), '你好，NAS');
  assert.equal(entries[2].content.length, 0);
  assert.ok(entries.every((e) => (e.flags & 0x0800) !== 0), '所有条目都置 UTF-8 文件名标志位');
  assert.equal(entries[0].crc, zipExport.crc32(Buffer.from('hello world')));
  assert.equal(entries[1].usize, Buffer.byteLength('你好，NAS'));
});

test('ZIP name normalization and duplicate handling', () => {
  assert.equal(zipExport.normalizeZipName('..\\evil\\..\\x.txt'), 'x.txt');
  assert.equal(zipExport.normalizeZipName('/etc/passwd'), 'etc/passwd');
  const buf = zipExport.createZipBuffer([
    { name: 'a.txt', data: '1' },
    { name: 'a.txt', data: '2' },
    { name: '..\\evil\\..\\a.txt', data: '3' },
  ]);
  assert.deepEqual(parseZip(buf).map((e) => e.name), ['a.txt', 'a (1).txt', 'a (2).txt']);
  assert.equal(zipExport.createZipBuffer([]).readUInt32LE(0), 0x06054b50);
  assert.throws(() => zipExport.normalizeZipName('.'), /empty/);
});

test('collectZipEntries walks a directory, keeps relative names and enforces limits', async () => {
  const got = await zipExport.collectZipEntries([{ abs: path.join(storage, 'docs'), name: 'docs' }], {
    maxEntries: 50,
    maxBytes: 1024 * 1024,
  });
  assert.deepEqual(got.entries.map((e) => e.name), ['docs/a.txt', 'docs/sub/b.bin']);
  assert.equal(got.entries[0].data.toString(), 'hello world');
  assert.ok(got.totalBytes > 0);
  await assert.rejects(
    () => zipExport.collectZipEntries([{ abs: path.join(storage, 'docs'), name: 'docs' }], { maxEntries: 1 }),
    (e) => e instanceof zipExport.ZipLimitError && e.code === 'ZIP_TOO_MANY_ENTRIES',
  );
  await assert.rejects(
    () => zipExport.collectZipEntries([{ abs: path.join(storage, 'docs'), name: 'docs' }], { maxBytes: 1 }),
    (e) => e instanceof zipExport.ZipLimitError && e.code === 'ZIP_TOO_LARGE',
  );
});

test('validatePackPaths / zipDownloadName / contentDispositionHeader', () => {
  assert.deepEqual(extras.validatePackPaths({ paths: [' /volume1/a ', '/volume1/a', '/volume1/b'] }), ['/volume1/a', '/volume1/b']);
  assert.throws(() => extras.validatePackPaths({}), { code: 'MISSING_PATHS' });
  assert.throws(() => extras.validatePackPaths({ paths: [] }), { code: 'MISSING_PATHS' });
  assert.throws(() => extras.validatePackPaths({ paths: Array(201).fill('/volume1/a') }), { code: 'TOO_MANY_PATHS' });
  assert.throws(() => extras.validatePackPaths({ paths: [''] }), { code: 'BAD_PATH' });
  assert.equal(extras.zipDownloadName('我的 报告'), '我的 报告.zip');
  assert.equal(extras.zipDownloadName('x/y.ZIP'), 'y.ZIP');
  assert.ok(!/[\r\n]/.test(extras.zipDownloadName('a\r\nX: y')));
  const cd = extras.contentDispositionHeader('我的 报告.zip');
  assert.match(cd, /^attachment; filename=".*"; filename\*=UTF-8''/);
  assert.ok(cd.includes(encodeURIComponent('我的 报告.zip')));
});

test('pack-download handler returns application/zip', async () => {
  const res = makeRes();
  await handlers.get('POST /api/v1/files/pack-download')(
    makeReq('POST', { paths: ['/volume1/docs'], preferName: '我的 打包' }),
    res,
    {},
    rootCtx(),
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/zip');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.match(res.headers['content-disposition'], /filename\*=UTF-8''/);
  assert.deepEqual(parseZip(res.body).map((e) => e.name), ['docs/a.txt', 'docs/sub/b.bin']);

  await assert.rejects(
    () => handlers.get('POST /api/v1/files/pack-download')(makeReq('POST', { paths: ['relative/path'] }), makeRes(), {}, rootCtx()),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => handlers.get('POST /api/v1/files/pack-download')(makeReq('POST', { paths: ['/volume1/nope'] }), makeRes(), {}, rootCtx()),
    (e) => e.status === 404,
  );
});

test('DLNA status / playlist / description helpers', async () => {
  const off = extras.dlnaConfigFromEnv({});
  assert.equal(off.enabled, false);
  assert.equal(off.ssdpPort, 1900);
  const on = extras.dlnaConfigFromEnv({
    NAS_DLNA_ENABLED: '1', NAS_DLNA_PORT: '1901', NAS_DLNA_HTTP_PORT: '9999', NAS_DLNA_NAME: '客厅 NAS',
  });
  assert.equal(on.enabled, true);
  assert.equal(on.ssdpPort, 1901);
  assert.equal(on.httpPort, 9999);
  assert.equal(on.deviceName, '客厅 NAS');
  assert.equal(extras.classifyMedia('x.MP4'), 'video');
  assert.equal(extras.classifyMedia('x.mp3'), 'audio');
  assert.equal(extras.classifyMedia('x.txt'), null);

  const xml = dlna.buildDeviceDescription('http://192.168.1.2:8686', { deviceName: '客厅 & 书房' });
  assert.ok(xml.includes('urn:schemas-upnp-org:device:MediaServer:1'));
  assert.ok(xml.includes('<friendlyName>客厅 &amp; 书房</friendlyName>'));
  const ssdp = dlna.buildSsdpResponse({ location: 'http://x/desc.xml', deviceName: 'n' });
  assert.ok(ssdp.startsWith('HTTP/1.1 200 OK\r\n'));
  assert.ok(ssdp.includes('LOCATION: http://x/desc.xml'));

  const res = makeRes();
  await handlers.get('GET /api/v1/dlna/playlist')(
    {}, res, {}, rootCtx('path=' + encodeURIComponent('/volume1/media')),
  );
  const body = JSON.parse(res.body.toString());
  assert.equal(body.ok, true);
  assert.equal(body.count, 3);
  assert.deepEqual(body.items.map((i) => i.name).sort(), ['clip.mp4', 'pic.jpg', 'song.mp3']);
  assert.deepEqual(body.items.map((i) => i.type).sort(), ['audio', 'image', 'video']);
  const clip = body.items.find((i) => i.name === 'clip.mp4');
  assert.ok(clip.url.startsWith('/api/v1/media/open?'));
  assert.ok(clip.streamUrl.startsWith('/api/v1/dlna/media?path='));
  const q = new URL('http://x' + clip.url).searchParams;
  assert.equal(mediaLink.verifyLink(q.get('t'), q.get('s')).path, clip.path);
});

test('notification store and routes: add, list, read, subscribe', async () => {
  const mem = new Map();
  const kv = { get: (k, d) => (mem.has(k) ? mem.get(k) : d), set: (k, v) => mem.set(k, v) };
  let seq = 0;
  let clock = 1000;
  const store = notif.createNotificationStore(kv, { now: () => (clock += 10), uuid: () => `n-${++seq}` });
  const a = store.add({ title: '你好', body: '世界' });
  assert.equal(a.id, 'n-1');
  assert.equal(a.level, 'info');
  assert.equal(a.read, false);
  const b = store.add({ title: '第二条', body: 'x', level: 'warning' });
  let listed = store.list({ since: 0, limit: 100 });
  assert.equal(listed.items.length, 2);
  assert.equal(listed.unread, 2);
  assert.equal(store.markRead({ ids: [a.id] }).updated, 1);
  assert.equal(store.list({}).unread, 1);
  assert.equal(store.markRead({ all: true }).unread, 0);
  assert.throws(() => store.markRead({}), { code: 'MISSING_TARGET' });
  assert.throws(() => notif.validatePushEndpoint('ftp://example.com/x'), { code: 'BAD_ENDPOINT' });
  assert.throws(() => notif.validatePushEndpoint('https://x/' + 'a'.repeat(1025)), { code: 'ENDPOINT_TOO_LONG' });
  const sub = store.subscribe({ endpoint: 'https://push.example.com/a', keys: { p256dh: 'k' } });
  assert.equal(sub.created, true);
  assert.equal(store.listSubscriptions().length, 1);
  assert.equal(store.subscribe({ endpoint: 'https://push.example.com/a', keys: { p256dh: 'k2' } }).created, false);
  assert.equal(store.listSubscriptions().length, 1);
  assert.ok(b.id);

  const w = await notif.postWebhook('https://hook.example/x', { ok: 1 }, {
    fetch: async () => ({ ok: true, status: 204, arrayBuffer: async () => new ArrayBuffer(0) }),
    now: () => 7,
  });
  assert.deepEqual(w, { ok: true, status: 204, at: 7, error: null });
  const wf = await notif.postWebhook('https://hook.example/x', { ok: 1 }, {
    fetch: async () => { throw new Error('boom'); },
  });
  assert.equal(wf.ok, false);
  assert.match(wf.error, /boom/);

  // 走真实 settings（临时 NAS_DATA_DIR）的路由闭环
  const sendRes = makeRes();
  await handlers.get('POST /api/v1/notifications/send')(makeReq('POST', { title: '路由通知', body: '正文' }), sendRes, {}, rootCtx());
  const sent = JSON.parse(sendRes.body.toString());
  assert.equal(sent.ok, true);
  assert.ok(sent.item.id);
  const listRes = makeRes();
  await handlers.get('GET /api/v1/notifications')({}, listRes, {}, rootCtx('since=0&limit=100'));
  const listedRoute = JSON.parse(listRes.body.toString());
  assert.equal(listedRoute.ok, true);
  assert.ok(listedRoute.items.some((i) => i.id === sent.item.id));
  const subRes = makeRes();
  await handlers.get('POST /api/v1/notifications/subscribe')(makeReq('POST', { endpoint: 'https://push.example.com/b' }), subRes, {}, rootCtx());
  assert.equal(JSON.parse(subRes.body.toString()).ok, true);
});

test.after(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});
