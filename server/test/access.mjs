import {
  ACCESS_ROUTE_KINDS,
  buildAccessInfo,
  ipFamily,
  isIpv6ListenHost,
  listenInfo,
  parseAccessRoutes,
  requestHost,
  requestScheme,
} from '../src/access.js';

/**
 * 接入端点目录 / access 块验收：node test/access.mjs
 * 重点：错配置必须在启动时抛（不静默丢线路）；capabilities 不能冒充没实现的能力。
 */
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}   ${e.message}`);
  }
}
function mustThrow(fn, pat) {
  let threw = false;
  try { fn(); } catch (e) { threw = true; if (pat && !pat.test(e.message)) throw new Error(`报错不对：${e.message}`); }
  if (!threw) throw new Error('应当抛错但没抛');
}
const eq = (a, b) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`期望 ${JSON.stringify(b)}，得到 ${JSON.stringify(a)}`);
};

console.log('\naccess: parseAccessRoutes');
check('undefined/空 → []', () => eq(parseAccessRoutes(undefined), []));
check('逗号形式 kind=url', () => {
  const r = parseAccessRoutes('ipv6=http://[2408:1::1]:8686/, cloudflare=https://nas.example.com');
  eq(r.length, 2);
  eq(r[0], { id: 'server-1', kind: 'ipv6', url: 'http://[2408:1::1]:8686', label: 'IPv6 直连' });
  eq(r[1].kind, 'cloudflare');
  eq(r[1].url, 'https://nas.example.com');
});
check('JSON 数组 + label/id + tailcat 别名', () => {
  const r = parseAccessRoutes(JSON.stringify([{ kind: 'tailcat', url: 'http://100.78.1.2:8686', label: ' 家里 ' , id: 'ts1' }]));
  eq(r[0].kind, 'tailscale'); eq(r[0].label, '家里'); eq(r[0].id, 'ts1');
});
check('重复 URL 只留先到的一条', () => {
  eq(parseAccessRoutes('ipv6=http://[::1]:8686,relay=http://[::1]:8686').length, 1);
});
check('未知 kind 抛错', () => mustThrow(() => parseAccessRoutes('ftp=http://a.com'), /kind 不支持/));
check('非 http/https 抛错', () => mustThrow(() => parseAccessRoutes('ipv6=ftp://a.com'), /http\/https/));
check('带账号密码抛错', () => mustThrow(() => parseAccessRoutes('ipv6=http://u:p@a.com'), /用户名\/密码/));
check('带 query 抛错', () => mustThrow(() => parseAccessRoutes('ipv6=http://a.com/?x=1'), /query/));
check('cloudflare 必须 https', () => mustThrow(() => parseAccessRoutes('cloudflare=http://a.com'), /https/));
check('缺 = 抛错', () => mustThrow(() => parseAccessRoutes('ipv6'), /kind=url/));
check('超过 32 条 抛错', () => {
  const many = Array.from({ length: 33 }, (_, i) => `ipv6=http://[::1]:${9000 + i}`).join(',');
  mustThrow(() => parseAccessRoutes(many), /最多 32/);
});
check('ACCESS_ROUTE_KINDS 恰好 5 种', () => eq(ACCESS_ROUTE_KINDS, ['ipv6', 'p2p', 'tailscale', 'cloudflare', 'relay']));

console.log('\naccess: listen / scheme / family');
check('listenInfo 0.0.0.0 → 只听 v4', () => eq(listenInfo('0.0.0.0'), { host: '0.0.0.0', ipv6: false, dualStack: false }));
check('listenInfo :: → 双栈', () => eq(listenInfo('::'), { host: '::', ipv6: true, dualStack: true }));
check('isIpv6ListenHost ::1 yes / localhost no', () => {
  eq(isIpv6ListenHost('::1'), true); eq(isIpv6ListenHost('localhost'), false); eq(isIpv6ListenHost('[::]'), true);
});
check('requestScheme: trustProxy=false 不认 XFP', () => {
  const req = { headers: { 'x-forwarded-proto': 'https' } };
  eq(requestScheme(req, { trustProxy: false }), 'http');
  eq(requestScheme(req, { trustProxy: true }), 'https');
  eq(requestScheme(req, { tls: true, trustProxy: false }), 'https');
});
check('requestHost: 合法 host 保留端口，垃圾丢弃', () => {
  eq(requestHost({ headers: { host: 'nas.local:8686' } }), 'nas.local:8686');
  eq(requestHost({ headers: { host: 'bad host' } }), null);
  eq(requestHost({ headers: {} }), null);
});
check('ipFamily IPv4 / IPv6 / mapped', () => {
  eq(ipFamily('192.168.1.9'), 'IPv4'); eq(ipFamily('2408:1::1'), 'IPv6'); eq(ipFamily('::ffff:1.2.3.4'), 'IPv4'); eq(ipFamily('nope'), null);
});

console.log('\naccess: buildAccessInfo');
check('完整 access 块', () => {
  const routes = parseAccessRoutes('tailscale=http://100.78.1.2:8686');
  const cfg = { host: '::', tls: false, trustProxy: true, accessRoutes: routes };
  const info = buildAccessInfo(
    { headers: { host: 'nas.local:8686', 'x-forwarded-proto': 'https' } },
    cfg,
    '2408:1::1',
  );
  eq(info.version, 1);
  eq(info.requestUrl, 'https://nas.local:8686');
  eq(info.clientFamily, 'IPv6');
  eq(info.listen, { host: '::', ipv6: true, dualStack: true });
  eq(info.trustedProxy, true);
  eq(info.capabilities, { ipv6: true, trustedProxy: true, cloudflareHeader: true, routeKinds: ['tailscale'] });
  eq(info.routes.length, 1);
});
check('默认配置：没有假能力位', () => {
  const info = buildAccessInfo({ headers: { host: 'x:8686' } }, { host: '0.0.0.0', tls: false, trustProxy: false, accessRoutes: [] }, null);
  eq(info.capabilities, { ipv6: false, trustedProxy: false, cloudflareHeader: false, routeKinds: [] });
  eq(info.clientFamily, null);
  eq(info.routes, []);
});
check('内建 relay 自动出现在 access.routes（不是运维手写）', () => {
  const info = buildAccessInfo(
    { headers: { host: 'x:8686' } },
    { host: '0.0.0.0', tls: false, trustProxy: false, accessRoutes: [], relay: { publicUrl: 'https://relay.example.com', room: 'r1' } },
    null,
  );
  eq(info.routes.length, 1);
  eq(info.routes[0].kind, 'relay');
  eq(info.routes[0].url, 'https://relay.example.com/t/r1');
  eq(info.capabilities.builtinRelay, true);
  eq(info.capabilities.routeKinds, ['relay']);
});
check('P2P rendezvous 配置会出现在 capabilities', () => {
  const info = buildAccessInfo(
    { headers: { host: 'x:8686' } },
    { host: '0.0.0.0', tls: false, trustProxy: false, accessRoutes: [], p2p: { port: 9478, rendezvous: 'udp://relay.example.com:9478' } },
    null,
  );
  eq(info.capabilities.p2pRendezvous, 'udp://relay.example.com:9478');
});

console.log(failed ? `\n✗ access: ${failed} 项失败` : '\n✓ access: 全部通过');
process.exit(failed ? 1 : 0);
