import { NasClient } from '../api/client';
import type { HttpAdapter } from '../api/http';
import { normalizeBaseUrl } from '../api/http';
import { NasError } from '../api/errors';
import type { PingResponse, ServerAccessInfo } from '../api/types';

/**
 * 链接层（Link Layer）—— App 与 NAS 之间唯一的选路入口。
 *
 * 七种接入方式（内网 / 公网 / IPv6 / P2P / Tailscale / Cloudflare / 服务器中转）
 * 不是七套代码：它们都只是同一条候选线路池里的一条候选。这里统一做地址规范化、
 * 并发探测、最快可用线路选择和自动回退，连接向导、重连、邀请兑换都走这一层。
 * App 层不拼 URL、不判断地址模式，只调用 `createLinkLayer().resolve(...)`。
 *
 * 这是这类产品体验好坏的分水岭：在家时走内网（千兆、零流量、不受上行带宽限制），
 * 在外面时走反向代理。用户不应该知道也不需要知道这回事。
 *
 * 两个细节值得说：
 *
 * ① **并发探测，不是串行**。串行的话，公网地址不可达时要等满超时（5 秒）
 *    才回落到内网，用户感受到的是「打开 App 卡 5 秒」。
 *    同时探测，单条线路异常不影响另一条的可用性。
 *
 * ② **近似平手时选内网**。同一个 NAS 的两个地址，公网偶尔会因反代缓存
 *    而快一点点，但走公网要消耗手机流量、受家宽上行限制。
 *    在低延迟下给直连留出首次建连的抖动余量。
 */

export type AddressMode = 'lan' | 'wan' | 'ipv6' | 'p2p' | 'tailscale' | 'cloudflare' | 'relay';
export type ExtraAddressMode = Exclude<AddressMode, 'lan' | 'wan'>;

/** 一条进阶线路。id 仅用于 UI 的稳定 key；kind 决定「这条是什么机制」。 */
export interface ConnectionRoute {
  id: string;
  kind: ExtraAddressMode;
  url: string;
}

export interface ConnectionProfile {
  id: string;
  name: string;
  /** 内网地址，如 http://192.0.2.189:8686。与 wanUrl 至少填一条 */
  lanUrl: string;
  /** 外网地址，如 https://nas.example.com/nas-sync。可留空 */
  wanUrl: string;
  token: string;
  /** auto = 每次探测选最快；指定则锁定，用于排障 */
  preferred?: 'auto' | AddressMode;
  /** 上次成功地址，仅供展示和关联服务参考，切网后必须重新选择 */
  lastGoodUrl?: string;
  /** 进阶连接方式：IPv6 直连 / P2P / Tailscale / Cloudflare 隧道 / 服务器中转 */
  routes?: ConnectionRoute[];
}

export interface ProbeOutcome {
  url: string;
  mode: AddressMode;
  ok: boolean;
  latencyMs: number;
  ping?: PingResponse;
  pending?: boolean;
  error?: string;
}

export interface ResolvedConnection {
  client: NasClient;
  url: string;
  mode: AddressMode;
  latencyMs: number;
  ping: PingResponse;
  /** 两个地址各自的探测结果，连接设置页要展示给用户看 */
  probes: ProbeOutcome[];
  /** 另一个地址是否可用——不可用才需要在设置页标红 */
  fallbackOk: boolean;
}

/** 服务端 /ping access 通告的链接层能力。只是能力声明，可达性仍由并发探测决定。 */
export interface LinkLayerCapabilities {
  /** 服务端配了内建 relay，access.routes 里会有 builtin-relay 线路 */
  builtinRelay: boolean;
  /** P2P 信令（UDP rendezvous）地址，如 udp://nas.example.com:8687；没有就是 null */
  p2pRendezvous: string | null;
  /** 运维在服务端声明的线路种类（不代表已探测可达） */
  routeKinds: ExtraAddressMode[];
}

/** 解析服务端下发的 udp://host:port 形式 P2P 信令地址。不规范返回 null，不让渲染层拿到脏数据。 */
export function parseP2PRendezvous(raw: unknown): { host: string; port: number; url: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'udp:') return null;
    const port = Number(parsed.port || 0);
    if (!parsed.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host: parsed.hostname.replace(/^\[|\]$/g, ''), port, url: raw.trim() };
  } catch {
    return null;
  }
}

export function linkLayerCapabilities(access?: ServerAccessInfo | null): LinkLayerCapabilities {
  const caps = access?.capabilities;
  const kinds = (caps?.routeKinds ?? [])
    .map((k) => extraModeOf(k))
    .filter((k): k is ExtraAddressMode => !!k);
  return {
    builtinRelay: caps?.builtinRelay === true,
    p2pRendezvous: parseP2PRendezvous(caps?.p2pRendezvous)?.url ?? null,
    routeKinds: [...new Set(kinds)],
  };
}

function makeClient(url: string, token: string, http: HttpAdapter, timeoutMs: number): NasClient {
  return new NasClient({ baseUrl: url, token, http, timeoutMs });
}

async function probeOne(
  url: string,
  mode: AddressMode,
  token: string,
  http: HttpAdapter,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  const started = Date.now();
  try {
    const ping = await makeClient(url, token, http, timeoutMs).ping(timeoutMs, signal);
    if (ping?.service !== 'nas-sync' || !Array.isArray(ping.roots)) {
      throw NasError.local('BAD_PING', '地址未返回 NAS 同步服务信息');
    }
    return { url, mode, ok: true, latencyMs: Date.now() - started, ping };
  } catch (e) {
    return {
      url,
      mode,
      ok: false,
      latencyMs: Date.now() - started,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export interface ResolveOptions {
  /** 连接时允许提前确定线路，诊断页仍等待完整结果。 */
  onProbesComplete?: (probes: ProbeOutcome[]) => void;
  fastSelect?: boolean;
  /** 单地址探测超时。默认 4 秒——超过这个长度用户已经在怀疑 App 卡死了 */
  probeTimeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 探测并选出可用连接。
 * 全部地址都不可达时抛出内网那个错误 —— 它通常是用户真正配错的那一个。
 */
export async function resolveConnection(
  profile: ConnectionProfile,
  http: HttpAdapter,
  options: ResolveOptions = {},
): Promise<ResolvedConnection> {
  const timeout = options.probeTimeoutMs ?? 4000;

  const targets = connectionTargets(profile);

  if (!targets.length) {
    throw NasError.local('NO_ADDRESS', '还没有填写 NAS 地址');
  }

  // 锁定模式：只打一个，不做回落。排障时用，行为可预测
  const locked = profile.preferred && profile.preferred !== 'auto' ? profile.preferred : null;
  const pool = locked ? targets.filter((t) => t.mode === locked) : targets;
  const actual = pool.length ? pool : targets;

  // 不沿用上次公网优先顺序。网络环境变化后两条线路都要重测。
  const requests = actual.map((t) => probeOne(t.url, t.mode, profile.token, http, timeout, options.signal));
  const complete = Promise.all(requests);
  let probes: ProbeOutcome[];
  if (options.fastSelect && requests.length >= 2) {
    const first = await Promise.race(requests);
    // 先成功的是内网，公网已不可能胜出。公网先成功则等到直连优先窗口结束。
    // 第一条失败时，另一条仍享有完整超时。
    const grace = first.mode === 'lan' ? 0 : directLimit(first.latencyMs) - first.latencyMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const results = first.ok ? await Promise.race([
      complete,
      new Promise<null>((done) => { timer = setTimeout(() => done(null), grace); }),
    ]) : await complete;
    clearTimeout(timer);
    probes = results ?? actual.map((t) => t.url === first.url ? first : {
      ...t, pending: true, ok: false, latencyMs: 0,
    });
    if (!results && options.onProbesComplete) void complete.then(options.onProbesComplete);
  } else {
    probes = await complete;
  }

  const alive = probes.filter((p) => p.ok);
  if (!alive.length) {
    const lanProbe = probes.find((p) => p.mode === 'lan') ?? probes[0];
    throw new NasError(
      {
        kind: 'config',
        code: 'NO_CONNECTION',
        status: 0,
        message: `连不上 NAS。${lanProbe.error ?? ''}`.trim(),
        retryable: false,
        retryBudget: 0,
      },
      lanProbe.url,
      probes.map((p) => `${p.mode}=${p.error ?? 'ok'}`).join(' | '),
    );
  }

  // 近似平手时内网赢：不消耗流量、不受家宽上行限制。
  // 多条线路时先比延迟，再让 lan 享有 directLimit 的容忍窗口。
  const pick = pickAlive(alive);

  const chosen = alive.find((p) => p.url === pick.url) ?? pick;
  const ping = chosen.ping;
  if (!ping) {
    throw NasError.local('BAD_PING', '服务端未返回能力信息');
  }

  return {
    client: makeClient(chosen.url, profile.token, http, 30_000),
    url: chosen.url,
    mode: chosen.mode,
    latencyMs: chosen.latencyMs,
    ping,
    probes,
    fallbackOk: alive.length > 1,
  };
}

/** 内网首连会受 ARP 和 Wi-Fi 唤醒影响，明显慢于公网时仍回落。 */
function directLimit(wanMs: number): number {
  return Math.max(200, wanMs * 1.5);
}

export function preferDirect(lanMs: number, wanMs: number): boolean {
  return lanMs <= directLimit(wanMs);
}

export function profileAddresses(profile: Pick<ConnectionProfile, 'lanUrl' | 'wanUrl'>) {
  const lanUrl = profile.lanUrl?.trim() ? normalizeBaseUrl(profile.lanUrl) : '';
  const wanUrl = profile.wanUrl?.trim() ? normalizeBaseUrl(profile.wanUrl) : '';
  return { lanUrl, wanUrl };
}

/** 把档案里所有已填地址展开成探测目标：lanUrl / wanUrl + routes。去重，先到先得。 */
export function connectionTargets(profile: Pick<ConnectionProfile, 'lanUrl' | 'wanUrl' | 'routes'>): { url: string; mode: AddressMode }[] {
  const out: { url: string; mode: AddressMode }[] = [];
  const seen = new Set<string>();
  const add = (mode: AddressMode, raw: string | undefined | null) => {
    if (!raw || !raw.trim()) return;
    const url = normalizeBaseUrl(raw);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, mode });
  };
  add('lan', profile.lanUrl);
  add('wan', profile.wanUrl);
  for (const r of profile.routes ?? []) {
    if (r && r.url) add(r.kind, r.url);
  }
  return out;
}

export function hasConnectionTarget(profile: Pick<ConnectionProfile, 'lanUrl' | 'wanUrl' | 'routes'> | null | undefined): boolean {
  return !!profile && connectionTargets(profile).length > 0;
}

/** 把用户填的机制名（含常见别名）归一成 ExtraAddressMode。不认识 = null。 */
export function extraModeOf(raw: unknown): ExtraAddressMode | null {
  const k = String(raw ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (k === 'ipv6' || k === 'ip6') return 'ipv6';
  if (k === 'p2p' || k === 'peer') return 'p2p';
  if (k === 'tailscale' || k === 'tailcat') return 'tailscale';
  if (k === 'cloudflare' || k === 'cloudflared' || k === 'cf') return 'cloudflare';
  if (k === 'relay' || k === 'serverrelay') return 'relay';
  return null;
}

/** 从本地存档读回的 routes 做一次清洗：坏条目丢掉，不给渲染层送垃圾。 */
export function normalizeRoutes(raw: unknown): ConnectionRoute[] {
  if (!Array.isArray(raw)) return [];
  const out: ConnectionRoute[] = [];
  raw.forEach((item, i) => {
    const r = item as Partial<ConnectionRoute> | null;
    const kind = extraModeOf(r?.kind);
    const url = typeof r?.url === 'string' ? r.url.trim() : '';
    if (!kind || !url) return;
    out.push({ id: typeof r?.id === 'string' && r.id ? r.id : `route-${i}`, kind, url });
  });
  return out;
}

/**
 * 把 `/api/v1/ping` 的 access 块里运维声明的接入线路并入本地档案。
 *
 * 服务端的 NAS_ACCESS_ROUTES 是「运维知道这台 NAS 可以从这些地址进」，
 * 但 App 不主动读就只是死数据；这一步让它进入同一条并发探测池。
 * 只接受白名单 kind 与 http(s) 地址，与手工填写的路径走同一套校验。
 */
export function mergeAdvertisedRoutes(
  existing: ConnectionRoute[] | undefined,
  access: ServerAccessInfo | undefined,
): { routes: ConnectionRoute[]; added: number } {
  const out = (existing ?? []).map((r) => ({ ...r }));
  const canon = (s: string) => {
    try { return normalizeBaseUrl(s); } catch { return s; }
  };
  const seen = new Set(out.map((r) => canon(r.url)));
  let added = 0;
  for (const item of access?.routes ?? []) {
    const kind = extraModeOf(item?.kind);
    if (!kind || typeof item?.url !== 'string' || !item.url.trim()) continue;
    let url: string;
    try { url = normalizeBaseUrl(item.url); } catch { continue; }
    if (seen.has(url)) continue;
    let id = item.id ? `server-${item.id}` : `server-${out.length + 1}`;
    if (out.some((r) => r.id === id)) id = `server-${out.length + 1}`;
    seen.add(url);
    out.push({ id, kind, url });
    added += 1;
  }
  return { routes: out, added };
}

/** 从多条可用线路里选一条：lan 享有直连容忍窗口，其余按延迟低的胜。 */
function pickAlive(alive: ProbeOutcome[]): ProbeOutcome {
  const lanProbe = alive.find((p) => p.mode === 'lan');
  const others = alive.filter((p) => p.mode !== 'lan').sort((a, b) => a.latencyMs - b.latencyMs);
  if (lanProbe && others.length) return preferDirect(lanProbe.latencyMs, others[0].latencyMs) ? lanProbe : others[0];
  return lanProbe ?? others[0] ?? alive[0];
}

/** 把探测结果翻译成设置页要展示的一行状态 */
export function describeProbe(probe: ProbeOutcome | undefined): { text: string; tone: 'ok' | 'idle' | 'bad' } {
  if (!probe) return { text: '未配置', tone: 'idle' };
  if (probe.pending) return { text: '探测中…', tone: 'idle' };
  if (probe.ok) return { text: `可用 · ${probe.latencyMs} ms`, tone: 'ok' };
  return { text: `不可达 · ${probe.error ?? '未知原因'}`, tone: 'bad' };
}

/**
 * 链接层的对外对象：App 只和它打交道。
 *
 * 它把「候选线路 → 并发探测 → 选中最快可用 → 吸收服务端通告线路」收成一个入口，
 * 具体实现（connectionTargets / resolveConnection）仍在本文件里以纯函数导出，
 * 供现有页面和测试单独使用，也方便无平台依赖地测试。
 */
export class LinkLayer {
  private readonly http: HttpAdapter;

  constructor(http: HttpAdapter) {
    this.http = http;
  }

  /** 当前档案的全部候选线路：lan / wan / 5 种进阶方式都在同一个池子里 */
  targets(profile: Pick<ConnectionProfile, 'lanUrl' | 'wanUrl' | 'routes'>): { url: string; mode: AddressMode }[] {
    return connectionTargets(profile);
  }

  /** 探测并选出可用线路；connect / testAddress / invite 都走这一个入口 */
  resolve(profile: ConnectionProfile, options: ResolveOptions = {}): Promise<ResolvedConnection> {
    return resolveConnection(profile, this.http, options);
  }

  /** 把服务端 access 公布的线路并入档案；返回新档案，不修改传入对象 */
  adopt(profile: ConnectionProfile, access: ServerAccessInfo | undefined): { profile: ConnectionProfile; added: number } {
    const merged = mergeAdvertisedRoutes(profile.routes, access);
    return { profile: merged.added ? { ...profile, routes: merged.routes } : profile, added: merged.added };
  }

  /** 服务端链接层能力（内建 relay / P2P 信令） */
  capabilities(access?: ServerAccessInfo | null): LinkLayerCapabilities {
    return linkLayerCapabilities(access);
  }
}

export function createLinkLayer(http: HttpAdapter): LinkLayer {
  return new LinkLayer(http);
}

export const MODE_LABEL: Record<AddressMode, string> = {
  lan: '内网直连',
  wan: '公网中转',
  ipv6: 'IPv6 直连',
  p2p: 'P2P 直连',
  tailscale: 'Tailscale 组网',
  cloudflare: 'Cloudflare 隧道',
  relay: '服务器中转',
};

/** 连接向导的「更多连接方式」区块直接用这份表渲染，文案只此一处。 */
export const EXTRA_MODES: { mode: ExtraAddressMode; label: string; hint: string; placeholder: string }[] = [
  { mode: 'ipv6', label: 'IPv6 直连', hint: 'NAS 有公网 IPv6、手机也在 IPv6 网络时最快，不走中转', placeholder: 'http://[2408:xxxx:xxxx::1]:8686' },
  { mode: 'p2p', label: 'P2P 直连', hint: '打洞直连，不经过中转服务器（需服务端开启 P2P）', placeholder: 'http://p2p.example.com:8686' },
  { mode: 'tailscale', label: 'Tailscale 组网', hint: '手机和 NAS 在同一个 Tailscale 网络里，像局域网一样访问', placeholder: 'http://100.x.y.z:8686' },
  { mode: 'cloudflare', label: 'Cloudflare 隧道', hint: 'Cloudflare Tunnel 暴露的 https 地址', placeholder: 'https://xxxx.trycloudflare.com' },
  { mode: 'relay', label: '服务器中转', hint: '自建中转服务器转发；任何网络可用，速度受中转带宽限制', placeholder: 'https://relay.example.com/nas-sync' },
];
