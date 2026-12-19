import net from 'node:net';
import { relayPublicUrl } from './relay.js';

/**
 * 接入端点目录（operator-advertised access routes）与服务端接入能力。
 *
 * 这里做的是**端点目录 + 能力上报**：
 *   - 运维把已经存在的 IPv6 / Tailscale / Cloudflare Tunnel / 中转 地址写进配置，逐条校验；
 *   - 内建服务器中转（relay.js）与 UDP P2P rendezvous（p2p.js）存在时，自动补一条
 *     builtin-relay 路由与 p2pRendezvous 能力；P2P 是否打洞成功仍取决于两端 NAT，不保证。
 *   - IPv6 是否真的在听，看 NAS_HOST 是不是 IPv6 地址（'::' 是双栈）；
 *   - 反代头的信任状态如实上报（只有 NAS_TRUST_PROXY 才认 X-Forwarded-* / CF-Connecting-IP）。
 *
 * 不放「P2P：true」这类没有实现的假能力位：客户端会据此走一条不存在的路。
 */

export const ACCESS_ROUTE_KINDS = ['ipv6', 'p2p', 'tailscale', 'cloudflare', 'relay'];

const KIND_LABEL = {
  ipv6: 'IPv6 直连',
  p2p: 'P2P 直连',
  tailscale: 'Tailscale 组网',
  cloudflare: 'Cloudflare 隧道',
  relay: '服务器中转',
};

/** 与客户端 extraModeOf 同一套别名（含用户口头说法 tailcat）。 */
function normalizeKind(raw) {
  const k = String(raw ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (k === 'ipv6' || k === 'ip6') return 'ipv6';
  if (k === 'p2p' || k === 'peer') return 'p2p';
  if (k === 'tailscale' || k === 'tailcat') return 'tailscale';
  if (k === 'cloudflare' || k === 'cloudflared' || k === 'cf') return 'cloudflare';
  if (k === 'relay' || k === 'serverrelay') return 'relay';
  return null;
}

/** 把 URL 规范成客户端 normalizeBaseUrl 的同一形态：无尾斜杠、只留 origin + pathname。 */
function normalizeRouteUrl(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    throw new Error(`不是合法 URL：${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`只支持 http/https，收到 ${u.protocol}`);
  }
  if (u.username || u.password) throw new Error('URL 里不允许带用户名/密码（凭据应走令牌）');
  if (u.search || u.hash) throw new Error('URL 不应带 ?query 或 #hash（它是接入基址，不是某条接口）');
  const pathname = u.pathname.replace(/\/+$/, '');
  return `${u.origin}${pathname === '/' ? '' : pathname}`;
}

/**
 * 解析接入端点目录。两种写法都认（同 NAS_ROOTS 的思路：环境变量比编辑 JSON 快）：
 *
 *   NAS_ACCESS_ROUTES=[{"kind":"ipv6","url":"http://[2408:1::1]:8686","label":"家里 IPv6"}]
 *   NAS_ACCESS_ROUTES=ipv6=http://[2408:1::1]:8686,cloudflare=https://nas.example.com
 *
 * config.json 里则写 accessRoutes: [...]（数组）。
 * 任何一条写错都会在启动时抛错 —— 配错地址却静默忽略，客户端会少一条永远走不通的线路。
 */
export function parseAccessRoutes(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'object') {
    throw new Error('接入线路必须是数组');
  } else {
    const s = String(raw).trim();
    if (!s) return [];
    if (s.startsWith('[')) {
      try {
        list = JSON.parse(s);
      } catch (e) {
        throw new Error(`NAS_ACCESS_ROUTES 不是合法 JSON：${e.message}`);
      }
      if (!Array.isArray(list)) throw new Error('NAS_ACCESS_ROUTES 的 JSON 形式必须是数组');
    } else {
      list = s
        .split(',')
        .map((chunk) => chunk.trim())
        .filter(Boolean)
        .map((item) => {
          const i = item.indexOf('=');
          if (i <= 0 || i === item.length - 1) {
            throw new Error(`NAS_ACCESS_ROUTES 每条应为 kind=url 形式，收到：${item}`);
          }
          return { kind: item.slice(0, i).trim(), url: item.slice(i + 1).trim() };
        });
    }
  }
  if (list.length > 32) throw new Error(`接入线路最多 32 条，收到 ${list.length} 条`);

  const out = [];
  const seen = new Set();
  list.forEach((entry, i) => {
    const n = i + 1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`接入线路第 ${n} 条必须是 {kind,url,label?} 对象，收到：${JSON.stringify(entry)}`);
    }
    const kind = normalizeKind(entry.kind);
    if (!kind) {
      throw new Error(`接入线路第 ${n} 条 kind 不支持：${entry.kind}（可用 ${ACCESS_ROUTE_KINDS.join(' / ')}）`);
    }
    if (!entry.url) throw new Error(`接入线路第 ${n} 条缺少 url`);
    let url;
    try {
      url = normalizeRouteUrl(entry.url);
    } catch (e) {
      throw new Error(`接入线路第 ${n} 条（${kind}）的 url ${e.message}`);
    }
    if (kind === 'cloudflare' && !url.startsWith('https://')) {
      throw new Error(`接入线路第 ${n} 条：Cloudflare Tunnel 的公网侧必须用 https://，收到：${url}`);
    }
    if (seen.has(url)) return;   // 同地址重复声明只留先到的一条
    seen.add(url);
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : KIND_LABEL[kind];
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `server-${out.length + 1}`;
    out.push({ id, kind, url, label });
  });
  return out;
}

/** 监听主机是否覆盖 IPv6。'::' 或字面 IPv6；普通主机名（如 localhost）也可能解析到 v6，不猜。 */
export function isIpv6ListenHost(host) {
  const h = String(host ?? '').trim().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h.includes(':')) return true;
  return false;
}

/** NAS_HOST='::' 时 Node 默认双栈（IPv4 也进同一个 listener）；'::1' 只是回环。 */
export function listenInfo(host) {
  const h = String(host ?? '').trim();
  const ipv6 = isIpv6ListenHost(h);
  const dualStack = h === '::' || h === '[::]';
  return { host: h, ipv6, dualStack };
}

/** 请求实际是以什么 scheme 到达的。反代终止 TLS 时只有 X-Forwarded-Proto 能告诉我们。 */
export function requestScheme(req, { tls = false, trustProxy = false } = {}) {
  if (tls) return 'https';
  if (trustProxy) {
    const raw = req?.headers?.['x-forwarded-proto'];
    const first = String(Array.isArray(raw) ? raw[0] : raw ?? '').split(',')[0].trim().toLowerCase();
    if (first === 'https' || first === 'http') return first;
  }
  return 'http';
}

/** Host 头要能拼回 URL；非法就不要回 requestUrl，别让响应里出现原始垃圾。 */
export function requestHost(req) {
  const raw = req?.headers?.host;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return new URL(`http://${raw.trim()}`).host;
  } catch {
    return null;
  }
}

/** 客户端地址的地址族。::ffff:1.2.3.4 这类 mapped 地址也交给 net.isIP 判。 */
export function ipFamily(ip) {
  const v = net.isIP(String(ip ?? '').replace(/^::ffff:/, ''));
  return v === 6 ? 'IPv6' : v === 4 ? 'IPv4' : null;
}

/**
 * /api/v1/ping 的 access 块。
 *
 * 注意能力位只说「服务端自己确实具备」的：
 *   ipv6            listener 覆盖 IPv6（NAS_HOST=:: 双栈）
 *   trustedProxy    已设 NAS_TRUST_PROXY（会认 X-Forwarded-* / CF-Connecting-IP）
 *   cloudflareHeader 同上——Cloudflare tunnel 场景靠它拿到真实客户端 IP
 *   routeKinds      运维配置里声明的线路种类（不代表已探测可达！）
 * p2p / tailscale 是否可用最终是手机那一侧的网络决定的，不在这里冒充。
 */
export function buildAccessInfo(req, cfg, clientIp = null) {
  const li = listenInfo(cfg.host);
  const scheme = requestScheme(req, { tls: Boolean(cfg.tls), trustProxy: Boolean(cfg.trustProxy) });
  const host = requestHost(req);
  const configured = Array.isArray(cfg.accessRoutes) ? cfg.accessRoutes : [];
  // 内建 relay 配了就自动出现在接入目录里，不用运维再在 NAS_ACCESS_ROUTES 里手写一遍
  const builtin = cfg.relay
    ? [{ id: 'builtin-relay', kind: 'relay', url: relayPublicUrl(cfg.relay.publicUrl, cfg.relay.room), label: '服务器中转（内建）' }]
    : [];
  const routes = [...configured, ...builtin.filter((r) => !configured.some((c) => c.url === r.url))];
  const capabilities = {
    ipv6: li.ipv6,
    trustedProxy: Boolean(cfg.trustProxy),
    cloudflareHeader: Boolean(cfg.trustProxy),
    routeKinds: [...new Set(routes.map((r) => r.kind))],
  };
  if (cfg.relay) capabilities.builtinRelay = true;
  if (cfg.p2p && (cfg.p2p.port || cfg.p2p.rendezvous)) {
    let p2pHost = '<NAS_IP>';
    if (host) { try { p2pHost = new URL(`${scheme}://${host}`).hostname; } catch {} }
    capabilities.p2pRendezvous = cfg.p2p.rendezvous || `udp://${p2pHost}:${cfg.p2p.port}`;
  }
  return {
    version: 1,
    requestUrl: host ? `${scheme}://${host}` : null,
    clientIp: clientIp || null,
    clientFamily: ipFamily(clientIp),
    listen: li,
    trustedProxy: Boolean(cfg.trustProxy),
    routes,
    capabilities,
  };
}
