import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { fileFingerprint, sha256, sha256Fallback } from '../public/sha256.js';
import { UploadManager } from '../public/upload-manager.js';

const hasher = (bytes) => createHash('sha256').update(bytes).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label = 'condition', timeout = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// The manager accepts injected fetch/XHR/window so this file can run in the
// same process as the backend tests without replacing Node's globals.
// ---------------------------------------------------------------------------
let windowStub;
function createWindow() {
  const subscribed = new Map();
  return {
    onLine: true,
    addEventListener(type, fn) {
      if (!subscribed.has(type)) subscribed.set(type, new Set());
      subscribed.get(type).add(fn);
    },
    removeEventListener(type, fn) { subscribed.get(type)?.delete(fn); },
    fire(type) { for (const fn of subscribed.get(type) || []) fn(); },
  };
}
const fakeApi = async (url, options = {}) => {
  const response = await fakeFetch(url, options);
  let data = {};
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) {
    throw Object.assign(new Error(data.error || `HTTP ${response.status}`), {
      status: response.status, code: data.code || '', offset: data.offset,
    });
  }
  return data;
};
function createManager(token = 'token', settings = collection, stallTimeout) {
  const manager = new UploadManager(token, settings, {
    api: fakeApi,
    createXhr: () => new FakeXHR(),
    window: windowStub,
    online: windowStub.onLine,
    stallTimeout,
  });
  return manager;
}

let server;
function createServer() {
  return { uploads: new Map(), requests: [], seq: 0, losePostResponse: false };
}
function publicUpload(upload) {
  const { data, ...rest } = upload;
  return rest;
}
function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const abort = () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}
function putUpload(overrides = {}) {
  const upload = {
    id: `u${++server.seq}`, name: 'notes.txt', relativePath: 'docs/notes.txt', size: 10,
    lastModified: 1, fingerprint: 'f'.repeat(64), offset: 0, status: 'uploading',
    data: Buffer.alloc(0), ...overrides,
  };
  server.uploads.set(upload.id, upload);
  return upload;
}

const fakeFetch = async (url, options = {}) => {
  const method = options.method || 'GET';
  server.requests.push(`${method} ${url}`);
  if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError');

  if (url === '/api/session') {
    return json(200, { collection: {}, uploads: [...server.uploads.values()].map(publicUpload) });
  }
  if (url === '/api/uploads' && method === 'POST') {
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    const existing = [...server.uploads.values()].find(
      (upload) => upload.fingerprint === body.fingerprint && upload.relativePath === body.relativePath,
    );
    if (existing) return json(200, { upload: publicUpload(existing), chunkSize: 64 });
    const upload = {
      id: `u${++server.seq}`, ...body, offset: 0, status: 'uploading', data: Buffer.alloc(0),
    };
    server.uploads.set(upload.id, upload);
    // Simulate a create request that committed on the server but whose response
    // never reaches the browser (pause/abort, proxy timeout, ...).
    if (server.losePostResponse) await abortableDelay(3000, options.signal);
    return json(201, { upload: publicUpload(upload), chunkSize: 64 });
  }

  const match = url.match(/^\/api\/uploads\/([^/]+)(\/complete)?$/);
  if (match) {
    const upload = server.uploads.get(decodeURIComponent(match[1]));
    if (!upload) return json(404, { error: '未找到上传', code: 'UPLOAD_NOT_FOUND' });
    if (match[2] && method === 'POST') {
      if (upload.offset !== upload.size) return json(409, { error: '尚未上传完成', code: 'OFFSET_MISMATCH' });
      upload.status = 'complete'; upload.completedAt = new Date().toISOString();
      return json(200, { upload: publicUpload(upload) });
    }
    if (method === 'GET') return json(200, { upload: publicUpload(upload), chunkSize: 64 });
    if (method === 'DELETE') {
      if (upload.status === 'complete') return json(409, { error: '已完成', code: 'CANNOT_CANCEL_COMPLETED' });
      server.uploads.delete(upload.id);
      return json(200, { ok: true });
    }
  }
  return json(404, { error: `no route: ${method} ${url}` });
};

class FakeXHR {
  static stall = false;
  static sent = 0;
  constructor() {
    this.headers = {}; this.upload = {}; this.status = 0; this.responseText = ''; this.aborted = false;
  }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(key, value) { this.headers[key] = value; }
  abort() {
    if (this.aborted) return;
    this.aborted = true;
    this.onabort?.();
  }
  send(blob) {
    FakeXHR.sent++;
    this.sendAsync(blob).catch((error) => {
      if (!this.aborted) this.onerror?.(error);
    });
  }
  async sendAsync(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await delay(2);
    if (this.aborted) return;
    if (FakeXHR.stall) return; // simulate a dead socket: no progress, no load
    const id = decodeURIComponent(this.url.split('/').pop());
    const upload = server.uploads.get(id);
    if (!upload) return this.finish(404, { error: '未找到上传', code: 'UPLOAD_NOT_FOUND' });
    const offset = Number(this.headers['Upload-Offset']);
    if (offset !== upload.offset) {
      return this.finish(409, { error: '偏移不一致', code: 'OFFSET_MISMATCH', offset: upload.offset });
    }
    if (this.headers['X-Chunk-SHA256'] !== hasher(bytes)) {
      return this.finish(422, { error: '分片校验失败', code: 'CHUNK_HASH_MISMATCH' });
    }
    upload.offset += bytes.length;
    upload.data = Buffer.concat([upload.data, Buffer.from(bytes)]);
    upload.status = upload.offset === upload.size ? 'ready' : 'uploading';
    this.upload.onprogress?.({ loaded: bytes.length });
    await delay(1);
    if (this.aborted) return;
    this.finish(200, { upload: publicUpload(upload), chunkSize: 64 });
  }
  finish(status, body) {
    if (this.aborted) return;
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}
beforeEach(() => {
  server = createServer();
  windowStub = createWindow();
});

const collection = { maxFileBytes: 10 * 1024 * 1024, acceptedExtensions: [], allowFolders: true };
const doc = (bytes, name = 'notes.txt', lastModified = 1000) =>
  new File([bytes], name, { type: 'application/octet-stream', lastModified });

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------
test('sha256Fallback matches node:crypto across padding boundaries and 8 MiB', async () => {
  for (const size of [0, 55, 56, 64, 8 * 1024 * 1024]) {
    const bytes = randomBytes(size);
    assert.equal(await sha256Fallback(bytes), hasher(bytes), `sha256Fallback size=${size}`);
  }
});

test('sha256() hashes ArrayBuffer and Blob to the same digest', async () => {
  const bytes = randomBytes(1000);
  assert.equal(await sha256(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), hasher(bytes));
  assert.equal(await sha256(new Blob([bytes])), hasher(bytes));
});

test('fileFingerprint is stable for the same file and path and reacts to path/content', async () => {
  const file = doc(Buffer.from('hello world'), 'photo.jpg', 42);
  const first = await fileFingerprint(file, 'trip/photo.jpg');
  assert.equal(first, await fileFingerprint(file, 'trip/photo.jpg'));
  assert.equal(first, await fileFingerprint(file, 'trip\\photo.jpg'), 'separators are normalized');
  assert.notEqual(first, await fileFingerprint(file, 'other/photo.jpg'));

  const sameMetaDifferentBytes = doc(Buffer.from('HELLO WORLD'), 'photo.jpg', 42);
  assert.notEqual(first, await fileFingerprint(sameMetaDifferentBytes, 'trip/photo.jpg'));
});

// ---------------------------------------------------------------------------
// Upload flow
// ---------------------------------------------------------------------------
test('uploads a file in validated chunks and completes it', async () => {
  const manager = createManager();
  try {
    const bytes = randomBytes(150);
    const result = await manager.add([{ file: doc(bytes, 'note.bin'), path: 'docs/note.bin' }]);
    assert.equal(result.added, 1);
    await waitFor(() => manager.stats.complete === 1, 'upload complete');

    const [remote] = [...server.uploads.values()];
    assert.equal(remote.offset, 150);
    assert.equal(remote.status, 'complete');
    assert.equal(remote.relativePath, 'docs/note.bin');
    assert.deepEqual(new Uint8Array(remote.data), new Uint8Array(bytes));
    assert.ok(server.requests.includes('POST /api/uploads/u1/complete'));
  } finally {
    manager.dispose();
  }
});

test('restored metadata resumes with the existing server upload instead of creating another', async () => {
  const bytes = Buffer.from('partial-upload');
  const fingerprint = await fileFingerprint(doc(bytes), 'docs/notes.txt');
  const remote = putUpload({ size: bytes.length, fingerprint, offset: 7, status: 'uploading' });
  const manager = createManager();
  try {
    manager.restore([remote]);
    assert.equal(manager.items[0].state, 'await-file');
    const result = await manager.add([{ file: doc(bytes), path: 'docs/notes.txt' }]);
    assert.equal(result.resumed, 1);
    await waitFor(() => manager.items[0].state === 'complete', 'resume complete');
    assert.equal(server.uploads.size, 1);
    assert.equal(remote.offset, bytes.length);
    assert.equal(server.requests.filter((entry) => entry === 'POST /api/uploads').length, 0);
  } finally {
    manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Pause/resume and cancellation ambiguity
// ---------------------------------------------------------------------------
test('pause during create, then resume: reconciles via session without a second POST', async () => {
  server.losePostResponse = true;
  const manager = createManager();
  try {
    const bytes = randomBytes(90);
    await manager.add([{ file: doc(bytes, 'a.bin'), path: 'a.bin' }]);
    await waitFor(() => server.uploads.size === 1, 'server-side create');
    const item = manager.items[0];
    manager.pause(item.key);
    await waitFor(() => item.controller === null, 'run aborted');
    assert.equal(item.state, 'paused');
    assert.equal(item.serverId, undefined, 'client never saw the create response');
    assert.equal(server.requests.filter((entry) => entry === 'POST /api/uploads').length, 1);

    manager.resume(item.key);
    await waitFor(() => item.state === 'complete', 'resumed upload');
    assert.equal(server.uploads.size, 1, 'no duplicate upload record');
    assert.equal(server.requests.filter((entry) => entry === 'POST /api/uploads').length, 1);
    assert.ok(server.requests.includes('GET /api/session'), 'reconciled through session lookup');
    assert.equal([...server.uploads.values()][0].offset, bytes.length);
  } finally {
    manager.dispose();
  }
});

test('cancel after an aborted create deletes the upload discovered via session', async () => {
  server.losePostResponse = true;
  const manager = createManager();
  try {
    await manager.add([{ file: doc(randomBytes(30), 'a.bin'), path: 'a.bin' }]);
    await waitFor(() => server.uploads.size === 1, 'server-side create');
    const key = manager.items[0].key;
    manager.pause(key);
    await waitFor(() => manager.items[0].controller === null, 'run aborted');

    await manager.remove(key);
    assert.equal(manager.items.length, 0);
    assert.equal(server.uploads.size, 0, 'server upload was canceled');
    assert.ok(server.requests.includes('GET /api/session'), 'found the id via session');
    assert.ok(server.requests.includes('DELETE /api/uploads/u1'));
  } finally {
    manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Reselecting a different file at the same path
// ---------------------------------------------------------------------------
test('reselecting a different file at a zero-offset placeholder replaces the dead row', async () => {
  const old = putUpload({ size: 5, fingerprint: 'a'.repeat(64), offset: 0 });
  const manager = createManager();
  try {
    manager.restore([old]);
    const bytes = randomBytes(44);
    const file = doc(bytes, 'notes.txt', 77);
    const result = await manager.add([{ file, path: 'docs/notes.txt' }]);
    assert.equal(result.added, 1);
    assert.equal(result.resumed, 0);
    assert.equal(result.mismatched, 1);
    await waitFor(() => manager.items[0].state === 'complete', 'replacement upload');
    assert.equal(manager.items.length, 1);
    assert.equal(server.uploads.size, 1);
    const [remote] = [...server.uploads.values()];
    assert.notEqual(remote.id, old.id);
    assert.equal(remote.fingerprint, await fileFingerprint(file, 'docs/notes.txt'));
    assert.deepEqual(new Uint8Array(remote.data), new Uint8Array(bytes));
  } finally {
    manager.dispose();
  }
});

test('reselecting a different file over a partially uploaded row preserves the old upload', async () => {
  const old = putUpload({ size: 100, fingerprint: 'b'.repeat(64), offset: 12 });
  const manager = createManager();
  try {
    manager.restore([old]);
    const result = await manager.add([{ file: doc(randomBytes(20), 'notes.txt', 88), path: 'docs/notes.txt' }]);
    assert.equal(result.added, 1);
    assert.equal(result.mismatched, 1);
    assert.equal(manager.items.length, 2, 'old partial data is not silently attached to the new file');
    await waitFor(() => manager.items.some((item) => item.state === 'complete'), 'new upload complete');
    assert.equal(server.uploads.get(old.id).offset, 12);
    assert.equal(server.uploads.size, 2);
  } finally {
    manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Slow / dead networks
// ---------------------------------------------------------------------------
test('a dead socket is retried by inactivity timeout instead of a total timeout', async () => {
  FakeXHR.stall = true;
  FakeXHR.sent = 0;
  const manager = createManager('token', collection, 60);
  try {
    await manager.add([{ file: doc(randomBytes(40), 'stall.bin'), path: 'stall.bin' }]);
    await waitFor(() => manager.items[0].state === 'retrying', 'stall retry');
    assert.match(manager.items[0].error, /连接重试 1\/4/);
    assert.equal(manager.items[0].offset, 0);
    assert.equal([...server.uploads.values()][0].offset, 0, 'no bytes were acknowledged');
    assert.equal(FakeXHR.sent, 1);
  } finally {
    FakeXHR.stall = false;
    manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Offline handling
// ---------------------------------------------------------------------------
test('offline additions wait and continue after the online event', async () => {
  windowStub.onLine = false;
  const manager = createManager();
  try {
    const result = await manager.add([{ file: doc(randomBytes(25), 'a.bin'), path: 'a.bin' }]);
    assert.equal(result.added, 1);
    assert.equal(manager.items[0].state, 'offline');
    manager.resume(manager.items[0].key);
    assert.equal(manager.items[0].state, 'offline');

    windowStub.onLine = true;
    windowStub.fire('online');
    await waitFor(() => manager.items[0].state === 'complete', 'upload after reconnect');
    assert.equal([...server.uploads.values()][0].offset, 25);
  } finally {
    manager.dispose();
  }
});
