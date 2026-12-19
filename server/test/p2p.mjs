// P2P 打洞信令（UDP rendezvous）自测：同一台机两个 peer，真的用 UDP 打洞并直连收发。
import http from 'node:http';
import { createRendezvousServer, createP2PPeer, attachP2PHttpServer, createP2PHttpClient } from '../src/p2p.js';

let failed = 0;
let passed = 0;
const check = (name, ok, extra = '') => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};

console.log('\np2p: rendezvous + 两个 peer UDP 打洞');
const rv = await createRendezvousServer({ port: 0, host: '127.0.0.1', token: 'p2p-tok-0123456789', log: null });
const rendezvous = `127.0.0.1:${rv.port}`;

const a = await createP2PPeer({ rendezvous, room: 'room-p2p-test', token: 'p2p-tok-0123456789', id: 'nas' });
const b = await createP2PPeer({ rendezvous, room: 'room-p2p-test', token: 'p2p-tok-0123456789', id: 'phone' });

const [pa, pb] = await Promise.all([a.waitForConnected(3000), b.waitForConnected(3000)]);
check('双方都收到 connected', Boolean(pa && pb));
check('拿到的是对方地址', pb.address === '127.0.0.1' && pb.port === a.localPort, JSON.stringify(pb));
check('peer 确实是对方', a.peer?.id === 'phone' || b.peer?.id === 'nas');

const got = a.waitForMessage(2000);
b.send('hello-p2p');
check('数据经 UDP 直连送达', (await got) === 'hello-p2p');

const got2 = b.waitForMessage(2000);
a.send('pong');
check('双向收发', (await got2) === 'pong');

console.log('\np2p: 打洞后 HTTP 适配（把 /api/v1/ping 走 P2P 通道）');
const echo = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, path: req.url }));
});
await new Promise((resolve) => echo.listen(0, '127.0.0.1', resolve));
const stopHttp = attachP2PHttpServer(a, { targetUrl: `http://127.0.0.1:${echo.address().port}` });
const client = createP2PHttpClient(b);
const response = await client.request('GET', '/api/v1/ping?via=p2p');
check('P2P 通道的 HTTP 请求能到 NAS 本地服务', response.status === 200 && response.json().path === '/api/v1/ping?via=p2p', response.text());
stopHttp();
echo.close();

a.close();
b.close();
await rv.close();
console.log(failed ? `\n✗ p2p: ${failed} 项失败` : `\n✓ p2p: 全部通过（${passed} 项）`);
process.exit(failed ? 1 : 0);
