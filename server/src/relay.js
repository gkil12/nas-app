import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

/**
 * 内建「服务器中转」：一台公网小机器跑 relay，NAS 端用 outbound WebSocket 连上去。
 *
 * 为什么不是「写一个 NAS 地址就算」：
 *   家庭宽带大多在 NAT 后面，没有公网 IP，手机直接填一个内网地址永远连不上。
 *   relay 把「NAS 主动连出来」的长连接当成通道，手机打到 relay 的请求经这条连接
 *   原样交给 NAS 本地的 nas-sync HTTP 服务 —— 不需要端口映射、不需要合法证书。
 *
 * 它和 P2P 打洞是互补的：UDP 打洞只在非对称 NAT 下成功，失败的场景由这里兜底
 * （客户端连接池里 kind='relay' 的候选仍会参与并发探测）。
 *
 * 使用（公网机器）：
 *   NAS_RELAY_PORT=8787 NAS_RELAY_ROOM=9f3c... NAS_RELAY_TOKEN=... node src/relay.js
 * NAS 侧（同一个 NAS 服务进程内）：
 *   NAS_RELAY_PUBLIC_URL=https://relay.example.com
 *   NAS_RELAY_ROOM=9f3c...  NAS_RELAY_TOKEN=...
 * → 启动时自动起 RelayAgent，/api/v1/ping 的 access.routes 自动多一条 relay 路由
 *   （URL 是 https://relay.example.com/t/<room>）。
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
]);

function cleanHeaders(raw = {}) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!HOP.has(k.toLowerCase()) && v !== undefined) out[k] = v;
  }
  return out;
}

function wsAccept(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}

/** 把一条文本消息编码成服务器→客户端的未掩码 WebSocket 帧。 */
export function encodeWsFrame(text, opcode = 1) {
  const payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
  const n = payload.length;
  let head;
  if (n < 126) {
    head = Buffer.from([0x80 | opcode, n]);
  } else if (n < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

/**
 * 逐帧读取客户端→服务器的掩码帧。只支持文本消息（协议里都是 JSON）。
 * 返回一个对象：push(chunk) 后通过回调把完整文本交出来。
 */
function createFrameReader(socket, onText) {
  let buf = Buffer.alloc(0);
  let fragments = null;
  let closed = false;

  function sendControl(opcode, payload = Buffer.alloc(0)) {
    if (socket.destroyed) return;
    socket.write(encodeWsFrame(payload, opcode));
  }

  function consume() {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = Boolean(b0 & 0x80);
      const op = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (!(b1 & 0x80)) {
        // 客户端到服务器的帧必须带掩码（RFC 6455 §5.1）；不合规连接直接断
        socket.destroy();
        return;
      }
      if (buf.length < off + 4) return;
      const mask = buf.subarray(off, off + 4);
      off += 4;
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buf = buf.subarray(off + len);

      if (op === 0x8) { // close
        if (!closed) { closed = true; sendControl(0x8); socket.end(); }
        return;
      }
      if (op === 0x9) { sendControl(0xa, payload); continue; } // ping → pong
      if (op === 0xa) continue;                                  // pong

      if (op === 0x1 || op === 0x2) {
        if (fin) { onText(payload.toString('utf8')); } else { fragments = [payload]; }
      } else if (op === 0x0 && fragments) { // continuation
        fragments.push(payload);
        if (fin) {
          onText(Buffer.concat(fragments).toString('utf8'));
          fragments = null;
        }
      } else if (op === 0x2) {
        // 二进制消息不用（全部走 JSON 文本）
      }
    }
  }

  return {
    push(chunk) {
      if (!chunk || !chunk.length) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      consume();
    },
    dispose() { buf = Buffer.alloc(0); fragments = null; },
  };
}

function writeHttp(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

/** 由 relay 的公网基址 + room 组成给手机用的中转地址（也就是 access.routes 里的 url）。 */
export function relayPublicUrl(publicUrl, room) {
  const u = new URL(publicUrl);
  const path = u.pathname.replace(/\/+$/, '');
  u.pathname = `${path}/t/${encodeURIComponent(room)}`;
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/$/, '');
}

/** NAS 端 RelayAgent 的 WebSocket 地址。token 放在 query：浏览器 WebSocket 不能自定义头。 */
export function relayAgentUrl(publicUrl, room, token) {
  const u = new URL(publicUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/relay/agent`;
  u.search = `?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`;
  u.hash = '';
  return u.toString();
}

/**
 * 公网侧 relay HTTP 服务（同时承载 WebSocket 的 /relay/agent）。
 *
 * - `/t/<room>/<任意路径>`：手机 → relay → 通道 → NAS 本地服务。
 * - 同一个 room 只允许一个 NAS 连接；新连接顶掉旧连接（重连场景）。
 * - 没有 agent 在线返回 502 RELAY_AGENT_OFFLINE（不是白等 30 秒）。
 *
 * 返回的 server 上挂着 `closeAll()`（测试和优雅退出用）与 `agentCount()`。
 */
export function createRelayServer({
  room,
  token,
  host = '0.0.0.0',
  port = 0,
  requestTimeoutMs = 30_000,
  log = console,
} = {}) {
  if (!room || !token) throw new Error('relay 必须先配 room 与 token');

  const agents = new Set();
  const pending = new Map();
  let seq = 0;
  const say = (...a) => (typeof log === 'function' ? log(...a) : log?.log?.(...a));

  function sendAgent(ws, obj) {
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  function upgrade(req, socket, head) {
    let ok = false;
    try {
      const u = new URL(req.url, 'http://relay.local');
      ok = u.pathname === '/relay/agent' && u.searchParams.get('room') === room && u.searchParams.get('token') === token;
    } catch {}
    if (!ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return; }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
    );

    const client = {
      socket, alive: true,
      send(text) {
        try { if (socket.destroyed) return false; socket.write(encodeWsFrame(text)); return true; } catch { return false; }
      },
    };
    const reader = createFrameReader(socket, (text) => {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (m?.type === 'response' && m.id != null) {
        const p = pending.get(String(m.id));
        if (p) { pending.delete(String(m.id)); p.resolve(m); }
      }
    });
    agents.add(client);
    socket.on('data', (d) => reader.push(d));
    socket.on('error', () => {});
    socket.on('close', () => {
      client.alive = false;
      agents.delete(client);
      reader.dispose();
    });
    if (head?.length) reader.push(head);
    say(`[relay] agent 已连接（当前 ${agents.size}）`);
  }

  async function handleHttp(req, res) {
    const u = new URL(req.url, 'http://relay.local');
    const prefix = `/t/${encodeURIComponent(room)}`;
    if (u.pathname === prefix || u.pathname.startsWith(prefix + '/')) {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': req.headers.origin || '*',
          'access-control-allow-headers': 'authorization, content-type, x-device-id',
          'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'access-control-max-age': '86400',
        });
        return res.end();
      }

      // 只取一台在线 agent：agent 只有一个，重连时新旧会有短暂重叠
      const client = [...agents].find((a) => a.alive);
      if (!client) {
        return writeHttp(res, 502, JSON.stringify({ ok: false, code: 'RELAY_AGENT_OFFLINE', message: 'NAS 还没连上 relay，请确认 NAS 的 NAS_RELAY_* 已配置并运行' }), {
          'access-control-allow-origin': req.headers.origin || '*',
        });
      }

      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const id = String(++seq);
      const rest = u.pathname.slice(prefix.length) || '/';

      const answer = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ type: 'timeout' });
        }, requestTimeoutMs);
        pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
        const ok = sendAgent(client, {
          type: 'request',
          id,
          method: req.method,
          path: rest + (u.search || ''),
          headers: cleanHeaders(req.headers),
          body: body.toString('base64'),
        });
        if (!ok) { clearTimeout(timer); pending.delete(id); resolve({ type: 'sendfail' }); }
      });

      if (answer.type === 'timeout') {
        return writeHttp(res, 504, JSON.stringify({ ok: false, code: 'RELAY_TIMEOUT', message: 'NAS 中转超时' }), { 'access-control-allow-origin': req.headers.origin || '*' });
      }
      if (answer.type === 'sendfail') {
        return writeHttp(res, 502, JSON.stringify({ ok: false, code: 'RELAY_AGENT_OFFLINE', message: 'NAS 中转连接已断开' }), { 'access-control-allow-origin': req.headers.origin || '*' });
      }

      const outBody = Buffer.from(answer.body || '', 'base64');
      const headers = { ...cleanHeaders(answer.headers) };
      delete headers['content-length']; // Node 会按 outBody 重算
      if (!headers['access-control-allow-origin'] && req.headers.origin) headers['access-control-allow-origin'] = req.headers.origin;
      res.writeHead(Number(answer.status) || 502, headers);
      res.end(outBody);
      return;
    }

    if (u.pathname === '/healthz') return writeHttp(res, 200, JSON.stringify({ ok: true, service: 'nas-relay', agents: agents.size }));
    writeHttp(res, 404, JSON.stringify({ ok: false, code: 'NO_ROUTE', message: 'relay: 没有这个路径' }));
  }

  const server = http.createServer((req, res) => { handleHttp(req, res).catch((e) => { try { writeHttp(res, 500, JSON.stringify({ ok: false, message: e.message })); } catch {} }); });
  server.on('upgrade', upgrade);
  server.closeAll = () => { for (const a of agents) a.socket.destroy(); agents.clear(); server.close(); };
  server.agentCount = () => agents.size;
  return server;
}

/** 在 NAS 进程内运行：连 relay，把收到的 request 转给本地 nas-sync，再把 response 发回去。 */
export function startRelayAgent({
  relayUrl,
  room,
  token,
  targetUrl = 'http://127.0.0.1:8686',
  reconnectMs = 1000,
  timeoutMs = 25_000,
  log = console,
} = {}) {
  let stopped = false;
  let ws = null;
  let retryTimer = null;
  let failures = 0;
  const stats = { requests: 0, errors: 0, connected: false };
  const say = (...a) => (typeof log === 'function' ? log(...a) : log?.log?.(...a));

  const sleepOpen = () => {
    if (stopped) return;
    try {
      ws = new WebSocket(relayAgentUrl(relayUrl, room, token));
    } catch (e) {
      say('[relay] agent 建连失败', e.message);
      retryTimer = setTimeout(sleepOpen, Math.min(30_000, reconnectMs * Math.max(1, ++failures)));
      return;
    }
    ws.addEventListener('open', () => { stats.connected = true; failures = 0; say('[relay] agent 已连上 relay'); });
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return;
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m?.type === 'request') { stats.requests++; void answer(m); }
    });
    ws.addEventListener('close', () => {
      stats.connected = false;
      if (stopped) return;
      retryTimer = setTimeout(sleepOpen, Math.min(30_000, reconnectMs * Math.max(1, ++failures)));
    });
    ws.addEventListener('error', () => { /* close 事件随后到；这里不重复重连 */ });
  };

  async function answer(m) {
    try {
      const out = await forwardToLocal(targetUrl, m, timeoutMs);
      ws?.send(JSON.stringify({ type: 'response', id: m.id, status: out.status, headers: out.headers, body: out.body.toString('base64') }));
    } catch (e) {
      stats.errors++;
      ws?.send(JSON.stringify({
        type: 'response', id: m.id, status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify({ ok: false, code: 'RELAY_UPSTREAM_FAILED', message: e.message })).toString('base64'),
      }));
    }
  }

  sleepOpen();
  return {
    get connected() { return stats.connected; },
    stats,
    close() {
      stopped = true;
      clearTimeout(retryTimer);
      try { ws?.close(); } catch {}
    },
  };
}

export function forwardToLocal(targetUrl, m, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(targetUrl);
      const base = target.pathname.replace(/\/+$/, '');
      const path = (m.path || '/').startsWith('/') ? m.path || '/' : '/' + m.path;
      target.pathname = base + path.split('?')[0];
      target.search = m.path?.split('?')[1] ? '?' + m.path.split('?')[1] : '';
    } catch (e) { return reject(e); }

    const headers = { ...(m.headers || {}) };
    for (const h of ['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding']) delete headers[h];
    const body = m.body ? Buffer.from(m.body, 'base64') : Buffer.alloc(0);
    if (body.length) headers['content-length'] = String(body.length);

    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: m.method || 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const h = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h[k] = v;
        resolve({ status: res.statusCode || 502, headers: h, body: Buffer.concat(chunks) });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('本地 nas-sync 超时')));
    req.on('error', reject);
    if (body.length) req.write(body);
    req.end();
  });
}

/** 作为独立进程跑 relay（公网小机器）：node src/relay.js。 */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.NAS_RELAY_PORT || 8787);
  const room = process.env.NAS_RELAY_ROOM || '';
  const token = process.env.NAS_RELAY_TOKEN || '';
  if (!room || !token) {
    console.error('需要 NAS_RELAY_ROOM 与 NAS_RELAY_TOKEN（随机长串，例如 openssl rand -hex 16）');
    process.exit(2);
  }
  const s = createRelayServer({ room, token, port, host: process.env.NAS_RELAY_HOST || '0.0.0.0' });
  s.listen(port, process.env.NAS_RELAY_HOST || '0.0.0.0', () => console.log(`nas-relay 监听 ${port}，room=${room}`));
}
