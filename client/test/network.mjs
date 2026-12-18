import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { inferScheme, normalizeBaseUrl } from '../src/api/http.ts';
import { watchNetwork } from '../src/platform/network.ts';
import { mergeAdvertisedRoutes, preferDirect, profileAddresses, resolveConnection } from '../src/core/linkLayer.ts';
import { createLinkLayer, linkLayerCapabilities, parseP2PRendezvous } from '../src/core/linkLayer.ts';
import { decodeInvitePayload, encodeInvitePayload } from '../src/shared/pairing.ts';

const addresses = { lanUrl: 'http://nas.local:8686', wanUrl: 'https://home.example/nas' };
const profile = { ...addresses, id: 'test', name: 'NAS', token: '', lastGoodUrl: addresses.wanUrl };
const reply = (data) => ({ status: 200, text: JSON.stringify(data), headers: {} });
const ping = () => reply({ service: 'nas-sync', roots: ['/family'], ok: true });

test('dual address invites preserve both configured routes and support single address members', () => {
  for (const expected of [addresses, { ...addresses, lanUrl: '' }, { ...addresses, wanUrl: '' }]) {
    const invite = { ...profileAddresses(expected), code: 'ABCDEFGHJKMNPQR0', member: '成员' };
    assert.deepEqual(decodeInvitePayload(encodeInvitePayload(invite)), invite);
  }
  assert.equal(decodeInvitePayload('nassync://join?u=&w=&c=ABCDEFGHJKMNPQR0'), null);
});

test('invite payload round-trips advertised extra connection routes', () => {
  const withRoutes = {
    ...profileAddresses(addresses), code: 'ABCDEFGHJKMNPQR0', member: '成员',
    routes: [{ kind: 'ipv6', url: 'http://[fe80::1]:8686' }, { kind: 'tailscale', url: 'https://nas.tailnet.example' }],
  };
  assert.deepEqual(decodeInvitePayload(encodeInvitePayload(withRoutes)), withRoutes);
  assert.equal(decodeInvitePayload('nassync://join?u=http%3A%2F%2Fa&c=ABCDEFGHJKMNPQR0&r=bad-json'), null);
});

test('server-advertised access routes merge into the local route pool without duplicates or bad kinds', () => {
  const access = {
    version: 1, requestUrl: null, clientIp: null, clientFamily: null,
    listen: { host: '', ipv6: false, dualStack: false }, trustedProxy: false,
    routes: [
      { id: 'r1', kind: 'tailscale', url: 'https://nas.tailnet.example', label: 'Tailscale' },
      { id: 'r2', kind: 'ipv6', url: 'nas.local:8686/', label: 'IPv6' },
      { id: 'r3', kind: 'socks', url: 'http://bad.example', label: 'bad' },
    ],
    capabilities: { ipv6: false, trustedProxy: false, cloudflareHeader: false, routeKinds: [] },
  };
  const existing = [{ id: 'my-ipv6', kind: 'ipv6', url: 'nas.local:8686' }];
  const merged = mergeAdvertisedRoutes(existing, access);
  assert.equal(merged.added, 1);
  assert.deepEqual(merged.routes, [existing[0], { id: 'server-r1', kind: 'tailscale', url: 'https://nas.tailnet.example' }]);
  assert.equal(existing.length, 1, 'must not mutate the existing route array');
  assert.deepEqual(mergeAdvertisedRoutes(undefined, undefined), { routes: [], added: 0 });
});

test('link layer is the single entry for all seven link kinds and server capabilities', async () => {
  const withRoutes = {
    ...profile,
    routes: [
      { id: 'v6', kind: 'ipv6', url: 'http://[fe80::1]:8686' },
      { id: 'ts', kind: 'tailscale', url: 'https://nas.tailnet.example' },
      { id: 'p2p', kind: 'p2p', url: 'http://p2p.example.com:8686' },
      { id: 'cf', kind: 'cloudflare', url: 'https://abc.trycloudflare.com' },
      { id: 'relay', kind: 'relay', url: 'https://relay.example.com/nas' },
    ],
  };
  const seen = [];
  const http = { name: 'fake', async send(req) { seen.push(req.url); return ping(); } };
  const layer = createLinkLayer(http);
  assert.deepEqual(layer.targets(withRoutes).map((t) => t.mode), ['lan', 'wan', 'ipv6', 'tailscale', 'p2p', 'cloudflare', 'relay']);
  const resolved = await layer.resolve(withRoutes);
  assert.equal(resolved.mode, 'lan');
  assert.equal(seen.length, 7, 'every candidate joins one concurrent probe pool');

  const access = {
    version: 1, requestUrl: null, clientIp: null, clientFamily: null,
    listen: { host: '', ipv6: false, dualStack: false }, trustedProxy: false, routes: [],
    capabilities: {
      ipv6: false, trustedProxy: false, cloudflareHeader: false, routeKinds: ['ipv6', 'relay'],
      builtinRelay: true, p2pRendezvous: 'udp://nas.example.com:8687',
    },
  };
  assert.deepEqual(layer.capabilities(access), {
    builtinRelay: true, p2pRendezvous: 'udp://nas.example.com:8687', routeKinds: ['ipv6', 'relay'],
  });
  assert.deepEqual(linkLayerCapabilities(undefined), { builtinRelay: false, p2pRendezvous: null, routeKinds: [] });
  assert.deepEqual(parseP2PRendezvous('udp://nas.example.com:8687'), { host: 'nas.example.com', port: 8687, url: 'udp://nas.example.com:8687' });
  assert.equal(parseP2PRendezvous('https://nas.example.com'), null);
  assert.equal(parseP2PRendezvous('udp://nas.example.com'), null);
});

test('returning home re-evaluates LAN even when last known WAN is still online', async () => {
  const seen = [];
  let atHome = false;
  const http = { name: 'fake', async send(req) {
    seen.push(req.url);
    if (!atHome && req.url.startsWith(addresses.lanUrl)) throw new Error('unreachable');
    return ping();
  } };
  const away = await resolveConnection(profile, http);
  assert.equal(away.mode, 'wan');
  atHome = true;
  const home = await resolveConnection(profile, http);
  assert.equal(home.mode, 'lan');
  assert.ok(home.fallbackOk);
  away.client.switchRoute(home.url);
  await away.client.ping();
  assert.equal(seen.at(-1), addresses.lanUrl + '/api/v1/ping');
  assert.equal(preferDirect(160, 89), true);
  assert.equal(preferDirect(850, 89), false);
});

test('join probes both routes without credentials and only redeems once over reachable WAN', async () => {
  const seen = [];
  const http = { name: 'fake', async send(req) {
    seen.push(req);
    if (req.url.startsWith(addresses.lanUrl)) return reply({ service: 'other' });
    return req.method === 'GET' ? ping() : reply({ ok: true });
  } };
  const { client } = await resolveConnection(profile, http);
  await client.redeemInvite('ABCDEFGHJKMNPQR0', { deviceName: 'test', platform: 'app' });
  assert.deepEqual(seen.map(r => r.method), ['GET', 'GET', 'POST']);
  assert.equal(seen[2].url, addresses.wanUrl + '/api/v1/family/invite/redeem');
  assert.ok(seen.every(r => !r.headers.authorization));
});

test('fast selection does not wait for a stalled route and later completes diagnostics', { timeout: 2000 }, async () => {
  for (const mode of ['lan', 'wan']) {
    const slow = Promise.withResolvers();
    const done = Promise.withResolvers();
    const http = { name: 'fake', async send(req) {
      return req.url.startsWith(addresses[mode + 'Url']) ? ping() : slow.promise;
    } };
    const result = await resolveConnection(profile, http, { fastSelect: true, onProbesComplete: done.resolve });
    assert.equal(result.mode, mode);
    assert.equal(result.probes.find(p => p.mode !== mode).pending, true);
    slow.resolve(ping());
    assert.ok((await done.promise).every(p => p.ok));
  }
});

test('browser route changes are observed even when uni never reports offline', () => {
  const connection = new EventTarget();
  setGlobal('navigator', { connection, onLine: true });
  setGlobal('uni', { onNetworkStatusChange() {} });
  const seen = [];
  const watcher = watchNetwork(online => seen.push(online));
  connection.dispatchEvent(new Event('change'));
  watcher.stop();
  connection.dispatchEvent(new Event('change'));
  assert.deepEqual(seen, [true]);
});

const originals = new Map([...['uni', 'window', 'navigator'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)])]);
function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

// —— 没写协议时补哪个 ——

test('bare LAN IPs and localhost default to http', () => {
  assert.equal(inferScheme('192.0.2.189:8686'), 'http');
  assert.equal(inferScheme('192.0.2.189'), 'http');
  assert.equal(inferScheme('198.51.100.5:8686/nas'), 'http');
  assert.equal(inferScheme('localhost:8686'), 'http');
  assert.equal(inferScheme('nas.local:8686'), 'http');
});

test('bare domains default to https because the public side is a TLS proxy', () => {
  assert.equal(inferScheme('nas.example.com/nas-sync'), 'https');
  assert.equal(inferScheme('nas.example.com'), 'https');
  assert.equal(inferScheme('nas.example.com:443'), 'https');
  assert.equal(inferScheme('nas.example.com:8443/nas-sync'), 'https');
  // 显式非标端口多半是直连明文服务
  assert.equal(inferScheme('nas.example.com:8686'), 'http');
});

test('an explicit scheme is always respected', () => {
  assert.equal(normalizeBaseUrl('https://192.0.2.189:8686'), 'https://192.0.2.189:8686');
  assert.equal(normalizeBaseUrl('http://nas.example.com/nas-sync/'), 'http://nas.example.com/nas-sync');
  assert.equal(normalizeBaseUrl('HTTPS://NAS.example.com/'), 'HTTPS://NAS.example.com');
});

test('normalizeBaseUrl completes the scheme and trims trailing slashes', () => {
  assert.equal(normalizeBaseUrl('nas.example.com/nas-sync/'), 'https://nas.example.com/nas-sync');
  assert.equal(normalizeBaseUrl('192.0.2.189:8686/'), 'http://192.0.2.189:8686');
  assert.throws(() => normalizeBaseUrl('   '), /地址不能为空/);
});

// —— 网络变化监听 ——

test('uni.onNetworkStatusChange drives the callback and stop() unsubscribes', () => {
  const handlers = new Set();
  const removed = [];
  setGlobal('uni', {
    onNetworkStatusChange: (handler) => handlers.add(handler),
    offNetworkStatusChange: (handler) => {
      removed.push(handler);
      handlers.delete(handler);
    },
  });
  const seen = [];
  const watcher = watchNetwork((online) => seen.push(online));
  assert.equal(handlers.size, 1);
  for (const handler of handlers) {
    handler({ isConnected: false, networkType: 'none' });
    handler({ isConnected: true, networkType: 'wifi' });
    // isConnected 缺省按「连上了」处理：宁可多探一次，也别漏掉回家的那一刻
    handler({});
  }
  assert.deepEqual(seen, [false, true, true]);
  watcher.stop();
  assert.equal(removed.length, 1);
  assert.equal(handlers.size, 0);
  for (const handler of removed) handler({ isConnected: true });
  assert.deepEqual(seen, [false, true, true], '停止后不应再有回调');
});

test('H5 falls back to window online/offline events', () => {
  const listeners = new Map();
  setGlobal('uni', undefined);
  setGlobal('window', {
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
  });
  const seen = [];
  const watcher = watchNetwork((online) => seen.push(online));
  listeners.get('offline')();
  listeners.get('online')();
  assert.deepEqual(seen, [false, true]);
  watcher.stop();
  assert.equal(listeners.size, 0);
});

test('neither uni nor window is a harmless no-op', () => {
  setGlobal('uni', undefined);
  setGlobal('window', undefined);
  const watcher = watchNetwork(() => assert.fail('不该回调'));
  watcher.stop();
});
