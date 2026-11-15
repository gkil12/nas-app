import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';
import { NasClient } from '../api/client';
import { NasError } from '../api/errors';
import { createFetchAdapter } from '../api/http';
import { createUniAdapter } from '../platform/uni-http';
import { MODE_LABEL, resolveConnection, type AddressMode, type ProbeOutcome } from '../core/connection';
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

  const online = computed(() => status.value === 'online');
  const modeLabel = computed(() => (mode.value ? MODE_LABEL[mode.value] : '未连接'));
  const lanProbe = computed(() => probes.value.find((p) => p.mode === 'lan'));
  const wanProbe = computed(() => probes.value.find((p) => p.mode === 'wan'));
  const roots = computed(() => ping.value?.roots ?? []);
  const serverChunkSize = computed(() => ping.value?.chunkSize ?? 4 * 1024 * 1024);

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

  /** 主动连接（连接向导点「测试并保存」时调用） */
  async function connect(): Promise<boolean> {
    const profile = settings.profile;
    if (!profile) {
      status.value = 'idle';
      message.value = '还没有配置 NAS';
      return false;
    }
    status.value = 'connecting';
    message.value = '正在探测内网与外网地址…';
    try {
      const resolved = await resolveConnection(profile, makeAdapter());
      client.value = resolved.client;
      ping.value = resolved.ping;
      mode.value = resolved.mode;
      activeUrl.value = resolved.url;
      latencyMs.value = resolved.latencyMs;
      probes.value = resolved.probes;
      status.value = 'online';
      message.value = `${resolved.ping.service} ${resolved.ping.version} · ${MODE_LABEL[resolved.mode]} ${resolved.latencyMs} ms`;

      // 记住可用地址，下次冷启动先试它，省一次探测往返
      if (profile.lastGoodUrl !== resolved.url) {
        settings.updateProfile({ ...profile, lastGoodUrl: resolved.url });
      }
      return true;
    } catch (e) {
      applyError(e);
      client.value = null;
      ping.value = null;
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
  async function revalidate(): Promise<void> {
    if (!settings.hasProfile) return;
    // 已经在线时只做轻量 ping 校验，避免每次切前台都全量重探
    if (status.value === 'online' && client.value) {
      try {
        const fresh = await client.value.ping(4000);
        ping.value = fresh;
        return;
      } catch {
        // 旧地址失效了（比如从家出门了），走完整重探
      }
    }
    await connect();
  }

  /** 连接向导的「测试连接」用：只探测，不写入档案 */
  async function testAddress(
    lanUrl: string,
    wanUrl: string,
    token: string,
  ): Promise<{ ok: boolean; message: string; ping?: PingResponse }> {
    try {
      const resolved = await resolveConnection(
        { id: 'probe', name: 'probe', lanUrl, wanUrl, token },
        makeAdapter(),
      );
      return {
        ok: true,
        message: `${resolved.ping.service} ${resolved.ping.version} · ${MODE_LABEL[resolved.mode]} ${resolved.latencyMs} ms · ${resolved.ping.roots.length} 个可写根目录`,
        ping: resolved.ping,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  function disconnect(): void {
    client.value = null;
    ping.value = null;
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
    restore,
    connect,
    tryAutoConnect,
    revalidate,
    testAddress,
    disconnect,
    withToken,
  };
});
