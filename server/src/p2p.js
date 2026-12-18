import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { forwardToLocal } from './relay.js';

/**
 * 无依赖的 P2P 打洞信令（UDP rendezvous）。
 *
 * 这是「P2P 真的能连」里服务端唯一能帮上忙的部分：两个都在 NAT 后面的端点
 * 先各自向同一台有公网 IP 的 rendezvous 服务器 hello 一次，服务器把**观察到的
 * 对方公网地址:端口**告诉彼此，两边再同时向对方这个地址打 UDP 包 —— 这就是
 * UDP 打洞（STUN 的简化版）。打洞成功后数据直接双边走，不再经过服务器。
 *
 * 诚实说明：对称型 NAT（Symmetric NAT，常见于部分 4G/5G 热点）打洞必失败，
 * 这时客户端 core/linkLayer.ts 的并发探测会自然落到 relay / 其他已配置线路上；
 * 不要承诺“P2P 100% 成功”。
 *
 * 协议（JSON, UTF-8）：
 *   peer → rendezvous: {t:'join', room, id, token}
 *   rendezvous → peer: {t:'joined', id, peers:[{id,address,port}]}
 *   rendezvous → peer: {t:'peer', id, address, port}        （后来者加入时推给已在房间的人）
 *   peer ↔ peer:       {t:'punch', id, room}                （向对端公网地址发包，打洞）
 *   peer ↔ peer:       {t:'data', data}                     （已连通后的数据）
 *
 * 用法（公网机器或 NAS 上都可以）：
 *   const rv = await createRendezvousServer({ port: 9478, token: '...' })
 *   const phone = await createP2PPeer({ rendezvous: 'relay.example.com:9478', room, token, id: 'phone' })
 *   phone.on('connected', ...); phone.on('message', (data) => ...); phone.send('hello')
 */

function endpointOf(s) {
  const s2 = String(s).includes('://') ? String(s) : `udp://${s}`;
  const u = new URL(s2);
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || 9478 };
}

function addrKey(a) { return `${a.address}:${a.port}`; }

/**
 * 公网侧 rendezvous：只做「记地址 + 把对方地址告诉彼此」，不转发数据。
 * 无状态保留（进程重启丢房间是预期：客户端会重连重新打洞）。
 */
export async function createRendezvousServer({ host = '0.0.0.0', port = 0, token = '', log = console } = {}) {
  const socket = dgram.createSocket('udp4');
  const rooms = new Map(); // room -> Map<id, {id, address, port, lastSeen}>
  const stats = { joined: 0, peersSent: 0, rejected: 0 };

  function send(obj, rinfo) {
    const buf = Buffer.from(JSON.stringify(obj));
    socket.send(buf, rinfo.port, rinfo.address);
  }

  socket.on('message', (buf, rinfo) => {
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const room = String(m.room || '').slice(0, 128);
    const id = String(m.id || '').slice(0, 128);
    if (token && m.token !== token) { stats.rejected++; send({ t: 'error', code: 'BAD_TOKEN', message: 'p2p rendezvous token 不正确' }, rinfo); return; }
    if (!room || !id) return;

    if (m.t === 'join') {
      let peers = rooms.get(room);
      if (!peers) rooms.set(room, (peers = new Map()));
      const me = { id, address: rinfo.address, port: rinfo.port, lastSeen: Date.now() };
      peers.set(id, me);
      stats.joined++;
      const others = [...peers.values()].filter((p) => p.id !== id).map((p) => ({ id: p.id, address: p.address, port: p.port }));
      send({ t: 'joined', id, address: rinfo.address, port: rinfo.port, peers: others }, rinfo);
      for (const other of others) {
        const peerInfo = { id: other.id, address: other.address, port: other.port };
        const p = peers.get(other.id);
        if (p) {
          const buf2 = Buffer.from(JSON.stringify({ t: 'peer', id, address: rinfo.address, port: rinfo.port }));
          socket.send(buf2, p.port, p.address);
          stats.peersSent++;
        }
        // 新加入者已经从 joined.peers 得到 others；这里只推给老成员
        void peerInfo;
      }
      return;
    }
    if (m.t === 'leave') {
      rooms.get(room)?.delete(id);
      return;
    }
    if (m.t === 'lookup') {
      const peers = rooms.get(room) || new Map();
      const p = peers.get(String(m.peerId || ''));
      if (p) send({ t: 'peer', id: p.id, address: p.address, port: p.port }, rinfo);
      return;
    }
    // 其余消息（punch/data）不是给 rendezvous 的；忽略
  });

  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, host, () => { socket.removeListener('error', reject); resolve(); });
  });
  const a = socket.address();
  log?.log?.(`[p2p] rendezvous 监听 udp://${host === '0.0.0.0' ? '0.0.0.0' : host}:${a.port}`);

  return {
    port: a.port,
    host,
    stats,
    address: () => a,
    async close() { await new Promise((r) => socket.close(r)); rooms.clear(); },
  };
}

/** 手机 / NAS 任意一侧的打洞端点。返回的 EventEmitter 会发 'connected' 与 'message'。 */
export async function createP2PPeer({
  rendezvous,
  room,
  token = '',
  id = randomUUID(),
  bindHost = '0.0.0.0',
  bindPort = 0,
  punchIntervalMs = 200,
  connectTimeoutMs = 8000,
  log = console,
} = {}) {
  const rv = endpointOf(rendezvous);
  const emitter = new EventEmitter();
  const socket = dgram.createSocket('udp4');
  let connected = false;
  let peer = null;
  let punchTimer = null;
  let timeoutTimer = null;
  let closed = false;

  const sendRaw = (obj, port, address) => {
    try { socket.send(Buffer.from(JSON.stringify(obj)), port, address); } catch { /* closed */ }
  };

  function beginPunch(target) {
    if (connected || !target) return;
    peer = target;
    if (punchTimer) return; // 已在打
    punchTimer = setInterval(() => {
      if (!peer || closed) return;
      sendRaw({ t: 'punch', id, room }, peer.port, peer.address);
    }, punchIntervalMs);
    punchTimer.unref?.();
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (!connected) emitter.emit('timeout', peer);
    }, connectTimeoutMs);
    timeoutTimer.unref?.();
    // 立刻先打一轮（等 interval 第一个 tick 太慢，打洞靠的是“同时”）
    sendRaw({ t: 'punch', id, room }, peer.port, peer.address);
  }

  socket.on('message', (buf, rinfo) => {
    let m; try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (m?.t === 'joined') {
      (m.peers || []).forEach((p) => beginPunch(p));
      emitter.emit('joined', m);
      return;
    }
    if (m?.t === 'peer') {
      beginPunch({ id: m.id, address: m.address, port: m.port });
      return;
    }
    if (m?.t === 'punch') {
      const p = { id: m.id || 'peer', address: rinfo.address, port: rinfo.port };
      if (!connected) {
        connected = true;
        peer = p;
        clearInterval(punchTimer); punchTimer = null;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        emitter.emit('connected', p);
      } else if (peer && addrKey(peer) !== addrKey(p)) {
        peer = p;
      }
      // 回一个 punch，让对方的 NAT 也收到这个方向的包（双向打洞必需）
      sendRaw({ t: 'punch-ack', id, room }, rinfo.port, rinfo.address);
      return;
    }
    if (m?.t === 'punch-ack') {
      if (!connected) {
        connected = true;
        peer = { id: m.id || peer?.id, address: rinfo.address, port: rinfo.port };
        clearInterval(punchTimer); punchTimer = null;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        emitter.emit('connected', peer);
      }
      return;
    }
    if (m?.t === 'data') {
      emitter.emit('message', m.data);
    }
  });
  socket.on('error', (e) => emitter.emit('error', e));

  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(bindPort, bindHost, () => { socket.removeListener('error', reject); resolve(); });
  });

  const join = () => sendRaw({ t: 'join', room, id, token }, rv.port, rv.host);
  join();

  const handle = {
    id,
    room,
    emitter,
    on: (...a) => emitter.on(...a),
    off: (...a) => emitter.off(...a),
    get connected() { return connected; },
    get peer() { return peer; },
    get localPort() { return socket.address().port; },
    send(data) {
      if (!connected || !peer) throw new Error('P2P 尚未连通，不能发送');
      sendRaw({ t: 'data', data }, peer.port, peer.address);
    },
    waitForConnected(ms = connectTimeoutMs) {
      if (connected) return Promise.resolve(peer);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { emitter.off('connected', on); reject(new Error('P2P 打洞超时')); }, ms);
        const on = (p) => { clearTimeout(t); resolve(p); };
        emitter.once('connected', on);
      });
    },
    waitForMessage(ms = connectTimeoutMs) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { emitter.off('message', on); reject(new Error('P2P 等待消息超时')); }, ms);
        const on = (d) => { clearTimeout(t); resolve(d); };
        emitter.once('message', on);
      });
    },
    close() {
      closed = true;
      if (punchTimer) clearInterval(punchTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try { sendRaw({ t: 'leave', room, id }, rv.port, rv.host); } catch {}
      socket.close();
    },
  };
  return handle;
}

/**
 * NAS 侧 HTTP 适配：把 P2P 通道上的 `__p2p:'http-req'` 消息转给本地 nas-sync httP 服务，
 * 再把响应封成 `__p2p:'http-res'` 发回。这样打洞成功后可以直接对 /api/v1/ping 等接口发请求。
 */
export function attachP2PHttpServer(peer, { targetUrl, timeoutMs = 15_000 } = {}) {
  const onMessage = async (data) => {
    if (typeof data !== 'string') return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m?.__p2p !== 'http-req') return;
    try {
      const out = await forwardToLocal(targetUrl, m, timeoutMs);
      peer.send(JSON.stringify({ __p2p: 'http-res', id: m.id, status: out.status, headers: out.headers, body: out.body.toString('base64') }));
    } catch (e) {
      peer.send(JSON.stringify({
        __p2p: 'http-res', id: m.id, status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify({ ok: false, code: 'P2P_UPSTREAM_FAILED', message: e.message })).toString('base64'),
      }));
    }
  };
  peer.on('message', onMessage);
  return () => peer.off('message', onMessage);
}

/** 手机侧 HTTP 适配：通过已打通的 P2P 通道发一条 HTTP 请求。 */
export function createP2PHttpClient(peer, { timeoutMs = 15_000 } = {}) {
  let seq = 0;
  return {
    request(method, path, { headers = {}, body = '' } = {}) {
      const id = `h${++seq}-${Date.now()}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { peer.off('message', on); reject(new Error('P2P HTTP 超时')); }, timeoutMs);
        const on = (data) => {
          if (typeof data !== 'string') return;
          let m; try { m = JSON.parse(data); } catch { return; }
          if (m?.__p2p !== 'http-res' || m.id !== id) return;
          clearTimeout(timer); peer.off('message', on);
          const buf = Buffer.from(m.body || '', 'base64');
          resolve({
            status: Number(m.status) || 502,
            headers: m.headers || {},
            body: buf,
            text: () => buf.toString('utf8'),
            json: () => JSON.parse(buf.toString('utf8')),
          });
        };
        peer.on('message', on);
        peer.send(JSON.stringify({
          __p2p: 'http-req', id, method,
          path, headers,
          body: Buffer.from(body).toString('base64'),
        }));
      });
    },
  };
}
