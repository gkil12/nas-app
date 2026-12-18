// 内建服务器中转（relay）的端到端自测：真起 HTTP 服务 + 真 WebSocket 通道，不走网络。
import http from 'node:http';
import { createRelayServer, startRelayAgent, relayPublicUrl } from '../src/relay.js';

let failed = 0;
let passed = 0;
const check = (name, ok, extra = '') => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const waitFor = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) return false; await sleep(20); }
  return true;
};

const echo = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-echo': 'yes' });
    res.end(JSON.stringify({
      ok: true, method: req.method, url: req.url,
      auth: req.headers.authorization || null,
      body: Buffer.concat(chunks).toString('utf8'),
    }));
  });
});
const echoPort = await listen(echo);

const ROOM = 'room-relay-test-01';
const TOKEN = 'relay-test-token-0123456789';

console.log('\nrelay: 没配 agent 时明确 502，不白等');

const relay = createRelayServer({ room: ROOM, token: TOKEN, host: '127.0.0.1', port: 0, requestTimeoutMs: 2000, log: null });
const relayPort = await listen(relay);
const base = relayPublicUrl(`http://127.0.0.1:${relayPort}`, ROOM);
check('relayPublicUrl 形态', base === `http://127.0.0.1:${relayPort}/t/${ROOM}`, base);
{
  const r = await fetch(base + '/api/v1/ping');
  const j = await r.json();
  check('无 agent → 502 RELAY_AGENT_OFFLINE', r.status === 502 && j.code === 'RELAY_AGENT_OFFLINE', JSON.stringify(j));
}

console.log('\nrelay: RelayAgent 连上后原路转发');
const agent = startRelayAgent({ relayUrl: `http://127.0.0.1:${relayPort}`, room: ROOM, token: TOKEN, targetUrl: `http://127.0.0.1:${echoPort}`, reconnectMs: 100, log: null });
check('agent 已连上 relay', await waitFor(() => agent.connected), 'connected=false');

{
  const r = await fetch(base + '/api/v1/ping?x=1', { headers: { authorization: 'Bearer tok123' } });
  const j = await r.json();
  check('GET 原样送达本地服务', r.status === 200 && j.method === 'GET' && j.url === '/api/v1/ping?x=1' && j.auth === 'Bearer tok123', JSON.stringify(j));
  check('响应头带回来', r.headers.get('x-echo') === 'yes');
}
{
  const r = await fetch(base + '/api/v1/upload', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello-relay-body' });
  const j = await r.json();
  check('POST body 原样送达', j.method === 'POST' && j.body === 'hello-relay-body', JSON.stringify(j));
}
{
  const r = await fetch(`http://127.0.0.1:${relayPort}/healthz`);
  const j = await r.json();
  check('healthz 看到 1 个 agent', r.status === 200 && j.agents === 1, JSON.stringify(j));
}
{
  const r = await fetch(`http://127.0.0.1:${relayPort}/t/wrong-room/x`);
  check('错误 room → 404', r.status === 404);
}

agent.close();
await sleep(100);
relay.closeAll();
await sleep(50);
echo.close();

console.log(failed ? `\n✗ relay: ${failed} 项失败` : `\n✓ relay: 全部通过（${passed} 项）`);
process.exit(failed ? 1 : 0);
