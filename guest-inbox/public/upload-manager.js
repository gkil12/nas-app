import { fileFingerprint, sha256 } from './sha256.js';

export class ApiError extends Error {
  constructor(message, status = 0, code = '', offset) {
    super(message); this.status = status; this.code = code; this.offset = offset;
  }
}
export const guestInboxApiPath = (path) => {
  const value = String(path);
  return value.startsWith('/api/v1/') ? value : `/api/v1/guest-inbox${value.replace(/^\/api/, '')}`;
};
export async function api(path, { method = 'GET', body, token, signal } = {}, fetchImpl = (...args) => fetch(...args)) {
  let response;
  try {
    response = await fetchImpl(guestInboxApiPath(path), {
      method, signal, cache: 'no-store', credentials: 'same-origin',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError('网络连接中断，请检查网络后重试');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.error || `请求未成功（${response.status}）`, response.status, data.code, data.offset);
  return data;
}
function normalizePath(value) {
  return String(value || '').replaceAll('\\', '/').normalize('NFC');
}
function remoteMatches(upload, item) {
  return upload.fingerprint === item.fingerprint &&
    normalizePath(upload.relativePath || upload.name) === item.path;
}
function sendChunk(id, token, offset, blob, hash, signal, onProgress, createXhr = () => new XMLHttpRequest(), stallMs = 120000) {
  return new Promise((resolve, reject) => {
    const request = createXhr();
    const abort = () => request.abort();
    let stalled = false;
    let idleTimer;
    // A total XHR timeout would make a large chunk impossible on slow uplinks.
    // Instead only give up when no bytes have moved for stallMs.
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { stalled = true; abort(); }, stallMs);
    };
    const cleanup = () => { clearTimeout(idleTimer); signal.removeEventListener('abort', abort); };
    request.open('PATCH', guestInboxApiPath(`/api/uploads/${encodeURIComponent(id)}`));
    request.timeout = 0;
    request.setRequestHeader('Authorization', `Bearer ${token}`);
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.setRequestHeader('Upload-Offset', String(offset));
    request.setRequestHeader('X-Chunk-SHA256', hash);
    request.upload.onprogress = (event) => { armIdle(); onProgress(event.loaded); };
    request.onprogress = armIdle;
    request.onload = () => {
      cleanup();
      let data;
      try { data = JSON.parse(request.responseText); } catch { data = {}; }
      if (request.status >= 200 && request.status < 300) resolve(data);
      else reject(new ApiError(data.error || `分片上传失败（${request.status}）`, request.status, data.code, data.offset));
    };
    request.onerror = () => { cleanup(); reject(new ApiError('连接中断，正在保留已上传的部分')); };
    request.ontimeout = () => { cleanup(); reject(new ApiError('上传超时，正在尝试重新连接')); };
    request.onabort = () => {
      cleanup();
      reject(stalled ? new ApiError('上传停滞，正在尝试重新连接') : new DOMException('已暂停', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { cleanup(); reject(new DOMException('已暂停', 'AbortError')); return; }
    armIdle();
    request.send(blob);
  });
}
const delay = (ms, signal) => new Promise((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(new DOMException('已暂停', 'AbortError')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
});

export class UploadManager extends EventTarget {
  constructor(token, collection, { api: apiImpl, createXhr, window: win, online, stallTimeout = 120000 } = {}) {
    super(); this.token = token; this.collection = collection; this.items = [];
    this.concurrency = 2; this.running = new Set(); this.chunkSize = 8 * 1024 * 1024; this.stallTimeout = stallTimeout;
    this.api = apiImpl || ((pathname, options) => api(pathname, options));
    this.createXhr = createXhr || (() => new XMLHttpRequest());
    this.window = win || globalThis;
    this.batchPaused = false;
    this.online = online === undefined ? (globalThis.navigator?.onLine ?? true) : Boolean(online);
    this.onlineListener = () => {
      this.online = true;
      for (const item of this.items) if (item.state === 'offline') item.state = this.batchPaused ? 'paused' : 'queued';
      this.notify(); this.pump();
    };
    this.offlineListener = () => {
      this.online = false;
      for (const item of this.items) {
        if (['uploading', 'queued', 'retrying', 'finalizing'].includes(item.state)) {
          item.state = 'offline'; item.controller?.abort(); item.speed = 0; item.loaded = 0;
        }
      }
      this.notify();
    };
    this.window.addEventListener('online', this.onlineListener);
    this.window.addEventListener('offline', this.offlineListener);
  }
  notify() { this.dispatchEvent(new Event('change')); }
  restore(uploads) {
    for (const upload of uploads) this.items.push({
      key: upload.id, serverId: upload.id, name: upload.name, path: normalizePath(upload.relativePath || upload.name),
      size: upload.size, lastModified: upload.lastModified, fingerprint: upload.fingerprint,
      offset: upload.offset, state: upload.status === 'complete' ? 'complete' : 'await-file',
      createdAt: upload.createdAt, completedAt: upload.completedAt, loaded: 0, speed: 0, file: null,
    });
    this.notify();
  }
  async add(entries) {
    let added = 0, resumed = 0, duplicate = 0, rejected = 0, mismatched = 0;
    for (const { file, path } of entries) {
      const relativePath = normalizePath(path || file.webkitRelativePath || file.name);
      const extension = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
      if (file.size > this.collection.maxFileBytes ||
          (this.collection.acceptedExtensions.length && !this.collection.acceptedExtensions.map((ext) => ext.replace(/^\./, '').toLowerCase()).includes(extension))) {
        rejected++; continue;
      }
      const fingerprint = await fileFingerprint(file, relativePath);
      const existing = this.items.find((item) => item.fingerprint === fingerprint && item.path === relativePath);
      if (existing) {
        if (existing.state === 'complete' || existing.file) { duplicate++; continue; }
        existing.file = file; existing.error = ''; existing.state = this.batchPaused ? 'paused' : this.online ? 'queued' : 'offline';
        if (file.type.startsWith('image/') && file.size < 30 * 1024 * 1024) existing.preview = URL.createObjectURL(file);
        resumed++;
      } else {
        // A restored placeholder at offset 0 holds no bytes. If the user reselects a
        // different file for the same path, replace it instead of leaving a dead row.
        const pending = this.items.find((item) => item.path === relativePath && item.state === 'await-file');
        const stale = pending?.offset === 0 ? pending : null;
        if (pending) mismatched++;
        let replaced = false;
        if (stale) {
          let released = true;
          if (stale.serverId) {
            try { await this.api(`/api/uploads/${encodeURIComponent(stale.serverId)}`, { method: 'DELETE', token: this.token }); }
            catch { released = false; }
          }
          if (released) {
            if (stale.preview) URL.revokeObjectURL(stale.preview);
            stale.fingerprint = fingerprint; stale.name = file.name; stale.size = file.size; stale.lastModified = file.lastModified;
            stale.file = file; stale.serverId = null; stale.offset = 0; stale.loaded = 0; stale.speed = 0;
            stale.error = ''; stale.postUncertain = false; stale.completedAt = undefined;
            stale.state = this.batchPaused ? 'paused' : this.online ? 'queued' : 'offline';
            if (file.type.startsWith('image/') && file.size < 30 * 1024 * 1024) stale.preview = URL.createObjectURL(file);
            added++; replaced = true;
          }
        }
        if (!replaced) {
          const item = {
            key: globalThis.crypto?.randomUUID?.() || `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            name: file.name, path: relativePath, size: file.size, lastModified: file.lastModified,
            fingerprint, offset: 0, loaded: 0, speed: 0, file, state: this.batchPaused ? 'paused' : this.online ? 'queued' : 'offline',
          };
          if (file.type.startsWith('image/') && file.size < 30 * 1024 * 1024) item.preview = URL.createObjectURL(file);
          this.items.push(item); added++;
        }
      }
      this.notify(); this.pump();
    }
    return { added, resumed, duplicate, rejected, mismatched };
  }
  setConcurrency(value) { this.concurrency = Math.max(1, Math.min(4, Number(value))); this.pump(); }
  pump() {
    if (!this.online || this.batchPaused || this.disposed) return;
    while (this.running.size < this.concurrency) {
      const item = this.items.find((entry) => entry.state === 'queued' && !this.running.has(entry.key));
      if (!item) return;
      this.running.add(item.key);
      item.state = 'uploading';
      this.run(item).finally(() => { this.running.delete(item.key); this.notify(); this.pump(); });
    }
  }
  async findRemote(item, signal) {
    if (!item.fingerprint) return null;
    const data = await this.api('/api/session', { token: this.token, signal });
    return (data.uploads || []).find((upload) => remoteMatches(upload, item)) || null;
  }
  async run(item) {
    const controller = new AbortController(); item.controller = controller;
    const signal = controller.signal;
    let retries = 0;
    try {
      while (!signal.aborted) {
        let creating = false;
        try {
          if (!item.serverId && item.postUncertain) {
            item.postUncertain = false;
            // A previous create request may have succeeded without a response.
            // Reconcile with the session instead of blindly creating a second one.
            const remote = await this.findRemote(item, signal);
            if (remote) item.serverId = remote.id;
          }
          let data;
          if (item.serverId) {
            data = await this.api(`/api/uploads/${encodeURIComponent(item.serverId)}`, { token: this.token, signal });
          } else {
            creating = true; item.postUncertain = true;
            data = await this.api('/api/uploads', { method: 'POST', token: this.token, signal, body: {
              name: item.name, relativePath: item.path, size: item.size, lastModified: item.lastModified, fingerprint: item.fingerprint,
            } });
            creating = false; item.postUncertain = false;
          }
          item.serverId = data.upload.id; item.offset = data.upload.offset; item.loaded = 0;
          if (data.upload.status === 'complete') { item.state = 'complete'; item.completedAt = data.upload.completedAt; break; }
          const chunkSize = Math.min(data.chunkSize || this.chunkSize, this.chunkSize);
          while (item.offset < item.size && !signal.aborted) {
            item.state = 'uploading';
            const blob = item.file.slice(item.offset, Math.min(item.offset + chunkSize, item.size));
            const hash = await sha256(blob);
            if (signal.aborted) throw new DOMException('已暂停', 'AbortError');
            const started = performance.now();
            const result = await sendChunk(item.serverId, this.token, item.offset, blob, hash, signal, (loaded) => {
              item.loaded = Math.min(loaded, blob.size);
              const seconds = (performance.now() - started) / 1000;
              if (seconds > 0.2) item.speed = item.loaded / seconds;
              this.notify();
            }, this.createXhr, this.stallTimeout);
            item.offset = result.upload.offset; item.loaded = 0; retries = 0; item.error = ''; this.notify();
          }
          if (signal.aborted) break;
          item.state = 'finalizing'; item.speed = 0; this.notify();
          const result = await this.api(`/api/uploads/${item.serverId}/complete`, { method: 'POST', token: this.token, body: {}, signal });
          item.offset = result.upload.offset; item.state = 'complete'; item.completedAt = result.upload.completedAt;
          break;
        } catch (error) {
          if (creating) {
            item.postUncertain = error.name === 'AbortError' || error.status === 0 || error.status >= 500 || error.status === 429;
          }
          if (signal.aborted || error.name === 'AbortError') throw error;
          if (error.status === 409 && error.code === 'OFFSET_MISMATCH') {
            // Re-read the authoritative offset after a lost response or another browser tab.
            if (++retries > 5) throw error;
            item.loaded = 0; await delay(500, signal); continue;
          }
          if ((error.status === 0 || error.status >= 500 || error.status === 429) && retries < 4) {
            retries++; item.state = 'retrying'; item.speed = 0; item.loaded = 0;
            item.error = `连接重试 ${retries}/4`; this.notify();
            await delay(Math.min(1000 * (2 ** retries), 16000), signal); continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (error.name !== 'AbortError') {
        item.state = 'error'; item.error = error.message;
        if ([401, 403, 410].includes(error.status)) this.dispatchEvent(new CustomEvent('accesserror', { detail: error.message }));
      }
    } finally {
      item.loaded = 0; item.speed = 0; item.controller = null;
      if (['uploading', 'finalizing', 'retrying'].includes(item.state)) item.state = 'paused';
      this.notify();
    }
  }
  pause(key) {
    const item = this.items.find((entry) => entry.key === key);
    if (!item || ['complete', 'await-file', 'error'].includes(item.state)) return;
    item.state = 'paused'; item.speed = 0; item.loaded = 0; item.controller?.abort(); this.notify();
  }
  resume(key) {
    const item = this.items.find((entry) => entry.key === key);
    if (!item?.file || item.state === 'complete') return;
    this.batchPaused = false; item.error = ''; item.state = this.online ? 'queued' : 'offline'; this.notify(); this.pump();
  }
  pauseAll() { this.batchPaused = true; for (const item of this.items) this.pause(item.key); this.notify(); }
  resumeAll() {
    this.batchPaused = false;
    for (const item of this.items) if (item.file && ['paused', 'error', 'offline'].includes(item.state)) { item.error = ''; item.state = this.online ? 'queued' : 'offline'; }
    this.notify(); this.pump();
  }
  async remove(key) {
    const item = this.items.find((entry) => entry.key === key);
    if (!item || item.state === 'complete') return;
    this.pause(key);
    // Let an active request release its server lock before cancellation.
    while (this.running.has(key)) await new Promise((resolve) => setTimeout(resolve, 50));
    let serverId = item.serverId;
    if (!serverId && item.offset === 0 && item.fingerprint) {
      // The create request may have reached the server before it was aborted,
      // leaving an upload the client never learned the id of.
      try {
        const remote = await this.findRemote(item);
        // Only reclaim a placeholder that holds no bytes; an upload with data
        // may belong to another tab of the same session, so leave it alone.
        if (remote && remote.status !== 'complete' && remote.offset === 0) serverId = remote.id;
      } catch { /* best effort: still remove it locally */ }
    }
    if (serverId) await this.api(`/api/uploads/${encodeURIComponent(serverId)}`, { method: 'DELETE', token: this.token });
    if (item.preview) URL.revokeObjectURL(item.preview);
    this.items = this.items.filter((entry) => entry !== item); this.notify();
  }
  get stats() {
    const items = this.items;
    const total = items.reduce((sum, item) => sum + item.size, 0);
    const uploaded = items.reduce((sum, item) => sum + Math.min(item.size, item.offset + item.loaded), 0);
    const speed = items.reduce((sum, item) => sum + item.speed, 0);
    return { count: items.length, complete: items.filter((item) => item.state === 'complete').length,
      active: items.filter((item) => ['uploading', 'retrying', 'finalizing', 'queued'].includes(item.state)).length,
      total, uploaded, speed, eta: speed ? (total - uploaded) / speed : 0,
      percentage: total ? Math.min(100, uploaded / total * 100) : items.length && items.every((item) => item.state === 'complete') ? 100 : 0,
    };
  }
  dispose() {
    this.disposed = true; this.pauseAll();
    this.window.removeEventListener('online', this.onlineListener); this.window.removeEventListener('offline', this.offlineListener);
    for (const item of this.items) if (item.preview) URL.revokeObjectURL(item.preview);
  }
}

export async function filesFromDrop(dataTransfer) {
  const files = [];
  async function walk(entry, prefix = '') {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      files.push({ file, path: prefix + file.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!entries.length) break;
        for (const child of entries) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  }
  const items = [...(dataTransfer.items || [])].filter((item) => item.kind === 'file');
  const entries = items.map((item) => item.webkitGetAsEntry?.());
  if (entries.length && entries.every(Boolean)) { for (const entry of entries) await walk(entry); }
  else for (const file of dataTransfer.files) files.push({ file, path: file.webkitRelativePath || file.name });
  return files;
}
