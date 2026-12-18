import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';
import { NasClient } from '../api/client';
import { NasError } from '../api/errors';
import { createFetchAdapter } from '../api/http';
import { createUniAdapter } from '../platform/uni-http';
import { MODE_LABEL, createLinkLayer, linkLayerCapabilities, mergeAdvertisedRoutes, profileAddresses, type AddressMode, type ConnectionRoute, type LinkLayerCapabilities, type ProbeOutcome } from '../core/linkLayer';
import { useSettingsStore } from './settings';
import type { PingResponse } from '../api/types';

/**
 * 连接状态。
 *
 * 一处分层值得说明：client 用 shallowRef 而不是 ref。
 * NasClient 内含 adapter 与大量方法，被 Vue 深度代理后每调一次方法都要过 proxy，
 * 在大文件分片上传（成千上万次调用）时会变成实打实的开销。
 */
export const useConnectionStore = defineStore('connection', () => {
  const settings = useSettingsStore();

  const client = shallowRef<NasClient | null>(null);
  const ping = ref<PingResponse | null>(null);
  const mode = ref<AddressMode | null>(null);
  const activeUrl = ref('');
  const latencyMs = ref(0);
  const probes = ref<ProbeOutcome[]>([]);
  const status = ref<'idle' | 'connecting' | 'online' | 'offline' | 'error'>('idle');
  /** 给用户看的一句话状态 */
  const message = ref('');
  /** 具体的错误对象，设置页的「诊断」区用它展示 code 与原始响应 */
  const lastError = shallowRef<NasError | null>(null);
  let connectPromise: Promise<boolean> | null = null;
  let connectingProfile = '';
  let connectionGeneration = 0;
  let boundProfile = '';
  let boundClient: NasClient | null = null;

  const online = computed(() => status.value === 'online');
  const modeLabel = computed(() => (mode.value ? MODE_LABEL[mode.value] : '未连接'));
  const lanProbe = computed(() => probes.value.find((p) => p.mode === 'lan'));
  const wanProbe = computed(() => probes.value.find((p) => p.mode === 'wan'));
  const roots = computed(() => ping.value?.roots ?? []);
  const serverChunkSize = computed(() => ping.value?.chunkSize ?? 4 * 1024 * 1024);
  /** /ping access 通告的链接层能力：内建中转 / P2P 信令（旧服务端没有则是空能力） */
  const linkCapabilities = ref<LinkLayerCapabilities | null>(null);

  /** 根据平台选适配器：App 必须用 uni.request，H5 用 fetch */
  function makeAdapter() {
    return settings.isApp ? createUniAdapter() : createFetchAdapter();
  }

  function applyError(e: unknown): void {
    if (e instanceof NasError) {
      lastError.value = e;
      message.value = e.hint ? `${e.message}（${e.hint}）` : e.message;
      status.value = e.kind === 'auth' || e.kind === 'config' ? 'error' : 'offline';
    } else {
      lastError.value = null;
      message.value = e instanceof Error ? e.message : String(e);
      status.value = 'offline';
    }
  }

  /** 从本地配置恢复档案，不发网络请求 */
  async function restore(): Promise<void> {
    if (!settings.loaded) await settings.load();
    if (!settings.profile) {
      status.value = 'idle';
      message.value = '还没有配置 NAS';
    }
  }

  function profileKey(): string {
    const p = settings.profile;
    return p ? JSON.stringify([p.id, p.lanUrl, p.wanUrl, p.token, p.preferred, p.routes ?? []]) : '';
  }

  /** 相同档案共用本轮探测；切换档案或断开后旧结果不能回写。 */
  function connect(background = false): Promise<boolean> {
    const key = profileKey();
    if (connectPromise && connectingProfile === key) return connectPromise;
    connectingProfile = key;
    const generation = ++connectionGeneration;
    let pending: Promise<boolean>;
    pending = performConnect(generation, key, background).finally(() => {
      if (connectPromise === pending) connectPromise = null;
    });
    connectPromise = pending;
    return pending;
  }

  /** 主动连接（连接向导点「测试并保存」时调用） */
  async function performConnect(generation: number, key: string, background: boolean): Promise<boolean> {
    const profile = settings.profile;
    let keyNow = key;
    if (!profile) {
      status.value = 'idle';
      message.value = '还没有配置 NAS';
      return false;
    }
    if (!background || !online.value || key !== boundProfile) {
      status.value = 'connecting';
      message.value = '正在找家里的存储…';
    }
    try {
      const resolved = await createLinkLayer(makeAdapter()).resolve(profile, {
        fastSelect: true,
        onProbesComplete(results) {
          if (generation === connectionGeneration && profileKey() === keyNow) probes.value = results;
        },
      });
      if (generation !== connectionGeneration || profileKey() !== key) return false;
      // 队列会长期持有 client，同档案换线时原地切换，跨账号绝不复用。
      if (boundClient && boundProfile === key) boundClient.switchRoute(resolved.url);
      else boundClient = resolved.client;
      boundProfile = key;
      client.value = boundClient;
      ping.value = resolved.ping;
      linkCapabilities.value = linkLayerCapabilities(resolved.ping.access);
      mode.value = resolved.mode;
      activeUrl.value = resolved.url;
      latencyMs.value = resolved.latencyMs;
      probes.value = resolved.probes;
      status.value = 'online';
      message.value = `${resolved.ping.service} ${resolved.ping.version} · ${MODE_LABEL[resolved.mode]} ${resolved.latencyMs} ms`;

      // 供关联服务读取，不影响下次自动选线。
      // 同时采用服务端 /ping access 里声明的接入线路：运维登记一次，App 下次自动带上。
      const current = settings.profile;
      if (current) {
        const merged = mergeAdvertisedRoutes(current.routes, resolved.ping.access);
        if (merged.added > 0) {
          settings.updateProfile({ ...current, lastGoodUrl: resolved.url, routes: merged.routes });
          keyNow = profileKey();
          boundProfile = keyNow;
        } else if (current.lastGoodUrl !== resolved.url) {
          settings.updateProfile({ ...current, lastGoodUrl: resolved.url });
        }
      }
      return true;
    } catch (e) {
      if (generation !== connectionGeneration || profileKey() !== key) return false;
      applyError(e);
      probes.value = [];
      client.value = null;
      ping.value = null;
      linkCapabilities.value = null;
      mode.value = null;
      activeUrl.value = '';
      return false;
    }
  }

  /** 冷启动自动连一次。失败不弹窗——NAS 不在线是正常状态，页面上标明即可 */
  async function tryAutoConnect(): Promise<void> {
    if (!settings.hasProfile) return;
    await connect();
  }

  /** 回到前台或网络变化时重判：可能已从内网切到 4G */
  async function revalidate(networkChanged = false): Promise<void> {
    if (!settings.hasProfile) return;
    // 切网时旧网络的探测可能还在等待超时。等它结束再补测，避免丢失最后一次事件。
    if (networkChanged && connectPromise) {
      const generation = connectionGeneration;
      await connectPromise;
      if (generation !== connectionGeneration) return;
    }
    // 网络刚切换时可能尚未取得路由。在线连接复检失败后补试一次，
    // 若中途断开或更换档案，则不能由旧任务触发重连。
    const wasOnline = online.value;
    const key = profileKey();
    const pending = connect(true);
    const generation = connectionGeneration;
    if (!(await pending) && wasOnline && generation === connectionGeneration && profileKey() === key) {
      await connect(true);
    }
  }

  function inviteAddresses() {
    const profile = settings.profile;
    if (!profile || !online.value || boundProfile !== profileKey()) return null;
    const routes = (profile.routes ?? []).map((r) => ({ kind: r.kind, url: r.url }));
    return routes.length ? { ...profileAddresses(profile), routes } : profileAddresses(profile);
  }

  /** 连接向导的「测试连接」用：只探测，不写入档案 */
  async function testAddress(
    lanUrl: string,
    wanUrl: string,
    token: string,
    routes?: ConnectionRoute[],
  ): Promise<{ ok: boolean; message: string; ping?: PingResponse; probes?: ProbeOutcome[]; linkCapabilities?: LinkLayerCapabilities }> {
    try {
      const resolved = await createLinkLayer(makeAdapter()).resolve(
        { id: 'probe', name: 'probe', lanUrl, wanUrl, token, routes },
      );
      return {
        ok: true,
        message: `${resolved.ping.service} ${resolved.ping.version} · ${MODE_LABEL[resolved.mode]} ${resolved.latencyMs} ms · ${resolved.ping.roots.length} 个可写根目录`,
        ping: resolved.ping,
        probes: resolved.probes,
        linkCapabilities: linkLayerCapabilities(resolved.ping.access),
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  function disconnect(): void {
    connectionGeneration++;
    connectPromise = null;
    connectingProfile = '';
    boundClient = null;
    boundProfile = '';
    client.value = null;
    ping.value = null;
    linkCapabilities.value = null;
    mode.value = null;
    activeUrl.value = '';
    probes.value = [];
    status.value = 'idle';
    message.value = '已断开';
  }

  /**
   * 用另一把令牌造一个客户端，复用**当前已探明的地址**与平台适配器。
   *
   * 管理员会话走这条路（见 `stores/session.ts`）：会话令牌与设备令牌是两把凭据，
   * 但它们指向同一个服务端、同一套双地址判定。地址与适配器的选择只留在这一处，
   * 换个地方再写一遍「App 用 uni.request、H5 用 fetch」迟早会漂移。
   *
   * 没连上（`activeUrl` 为空）时返回 null —— 调用方据此提示「还没连上 NAS」，
   * 而不是拿着空地址发请求再报一个难懂的网络错误。
   */
  function withToken(token: string): NasClient | null {
    if (!activeUrl.value || !token) return null;
    return new NasClient({ baseUrl: activeUrl.value, token, http: makeAdapter() });
  }

  /** 供同一 NAS 上的独立服务复用平台 HTTP 适配器，不复用 NAS 认证令牌 */
  function httpAdapter() {
    return makeAdapter();
  }

  return {
    client,
    ping,
    mode,
    activeUrl,
    latencyMs,
    probes,
    status,
    message,
    lastError,
    online,
    modeLabel,
    lanProbe,
    wanProbe,
    roots,
    serverChunkSize,
    linkCapabilities,
    restore,
    connect,
    tryAutoConnect,
    revalidate,
    testAddress,
    inviteAddresses,
    disconnect,
    withToken,
    httpAdapter,
  };
});
