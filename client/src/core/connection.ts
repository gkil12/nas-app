import { NasClient } from '../api/client';
import type { HttpAdapter } from '../api/http';
import { normalizeBaseUrl } from '../api/http';
import { NasError } from '../api/errors';
import type { PingResponse } from '../api/types';

/**
 * 双地址连接 —— 内网直连优先，公网兜底。
 *
 * 这是这类产品体验好坏的分水岭：在家时走内网（千兆、零流量、不受上行带宽限制），
 * 在外面时走反向代理。用户不应该知道也不需要知道这回事。
 *
 * 两个细节值得说：
 *
 * ① **并发探测，不是串行**。串行的话，公网地址不可达时要等满超时（5 秒）
 *    才回落到内网，用户感受到的是「打开 App 卡 5 秒」。
 *    并发探测把这 5 秒压缩到「最快那个地址的响应时间」。
 *
 * ② **近似平手时选内网**。同一个 NAS 的两个地址，公网偶尔会因反代缓存
 *    而快一点点，但走公网要消耗手机流量、受家宽上行限制。
 *    所以内网只要在公网耗时的 1.5 倍以内就算赢——这是唯一合理的默认。
 */

export type AddressMode = 'lan' | 'wan';

export interface ConnectionProfile {
  id: string;
  name: string;
  /** 内网地址，如 http://192.168.88.189:8686 */
  lanUrl: string;
  /** 外网地址，如 https://nas.example.com/nas-sync。可留空 */
  wanUrl: string;
  token: string;
  /** auto = 每次探测选最快；指定则锁定，用于排障 */
  preferred?: 'auto' | AddressMode;
  /** 上一次选中的地址，冷启动时先试它，能省一次探测 */
  lastGoodUrl?: string;
}

export interface ProbeOutcome {
  url: string;
  mode: AddressMode;
  ok: boolean;
  latencyMs: number;
  ping?: PingResponse;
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

  const targets: { url: string; mode: AddressMode }[] = [];
  const lan = profile.lanUrl?.trim() ? normalizeBaseUrl(profile.lanUrl) : '';
  const wan = profile.wanUrl?.trim() ? normalizeBaseUrl(profile.wanUrl) : '';
  if (lan) targets.push({ url: lan, mode: 'lan' });
  if (wan && wan !== lan) targets.push({ url: wan, mode: 'wan' });

  if (!targets.length) {
    throw NasError.local('NO_ADDRESS', '还没有填写 NAS 地址');
  }

  // 锁定模式：只打一个，不做回落。排障时用，行为可预测
  const locked = profile.preferred && profile.preferred !== 'auto' ? profile.preferred : null;
  const pool = locked ? targets.filter((t) => t.mode === locked) : targets;
  const actual = pool.length ? pool : targets;

  // 先打上次成功的地址，其余并发跟上。命中时能省掉另一半探测等待
  const lastGood = profile.lastGoodUrl ? normalizeBaseUrl(profile.lastGoodUrl) : '';
  const sorted = [...actual].sort((a, b) => {
    if (a.url === lastGood) return -1;
    if (b.url === lastGood) return 1;
    return a.mode === 'lan' ? -1 : 1; // 内网优先
  });

  const probes = await Promise.all(
    sorted.map((t) => probeOne(t.url, t.mode, profile.token, http, timeout, options.signal)),
  );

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

  // 近似平手时内网赢：不消耗流量、不受家宽上行限制
  const pick = (() => {
    const lanProbe = alive.find((p) => p.mode === 'lan');
    const wanProbe = alive.find((p) => p.mode === 'wan');
    if (lanProbe && wanProbe) {
      return wanProbe.latencyMs * 1.5 >= lanProbe.latencyMs ? lanProbe : wanProbe;
    }
    return lanProbe ?? wanProbe ?? alive[0];
  })();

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

/** 把探测结果翻译成设置页要展示的一行状态 */
export function describeProbe(probe: ProbeOutcome | undefined): { text: string; tone: 'ok' | 'idle' | 'bad' } {
  if (!probe) return { text: '未配置', tone: 'idle' };
  if (probe.ok) return { text: `可用 · ${probe.latencyMs} ms`, tone: 'ok' };
  return { text: `不可达 · ${probe.error ?? '未知原因'}`, tone: 'bad' };
}

export const MODE_LABEL: Record<AddressMode, string> = {
  lan: '内网直连',
  wan: '公网中转',
};
