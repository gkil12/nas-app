<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { EXTRA_MODES, MODE_LABEL, mergeAdvertisedRoutes, createLinkLayer, describeProbe, linkLayerCapabilities, type ConnectionRoute, type ExtraAddressMode, type LinkLayerCapabilities, type ProbeOutcome } from '../../core/linkLayer';
import type { PingResponse } from '../../api/types';
import { NasError } from '../../api/errors';
import { decodeInvitePayload, decodePairPayload, scanKindOf } from '../../shared/pairing';

/**
 * 连接向导。
 *
 * 这一屏的设计目标只有一个：**让用户在两分钟内把 App 连上他的 NAS，
 * 并且在失败时知道下一步该做什么。**
 *
 * 所以做了三件具体的事：
 *   ① 地址默认值从上次成功的档案里带出来，重进不用重填；
 *   ② 令牌区给出一行可直接复制的 docker 命令——令牌是随机生成的，
 *      不给取法的话，用户会卡在这里；
 *   ③ 「测试连接」真的发请求（不是只校验格式），并且把服务端返回的能力
 *      显示出来（根目录、分片大小、是否支持秒传），让用户确认连的是对的服务。
 */
const connection = useConnectionStore();
const settings = useSettingsStore();

const lanUrl = ref('');
const wanUrl = ref('');
/** 进阶连接方式：都是可选的，同一份地址池里一起探测、选最快的可用线路。 */
const extraUrls = ref<Record<ExtraAddressMode, string>>({
  ipv6: '', p2p: '', tailscale: '', cloudflare: '', relay: '',
});
const showMoreModes = ref(false);
const token = ref('');
const testing = ref(false);
const tested = ref(false);
const testMessage = ref('');
const testedPing = ref<PingResponse>();
const testedProbes = ref<ProbeOutcome[]>([]);
/** 服务端 /ping access 公布的接入线路：不用手填，测试后直接进入候选池。 */
const advertisedRoutes = ref<ConnectionRoute[]>([]);
const testedLinkCapabilities = computed<LinkLayerCapabilities>(() => linkLayerCapabilities(testedPing.value?.access));
const testOk = ref(false);
const showTokenHelp = ref(false);
const copied = ref(false);
const showCaps = ref(false);
/** 正在兑换邀请码。防止连点两次把同一张票兑两遍（第二次必然失败，但提示会很难看） */
const scanning = ref(false);
const inviteText = ref('');
const showInviteInput = ref(false);

let initialized = false;
onShow(() => {
  if (initialized) return;
  initialized = true;
  const p = settings.profile;
  if (p) {
    lanUrl.value = lanUrl.value || p.lanUrl;
    wanUrl.value = wanUrl.value || p.wanUrl;
    token.value = token.value || p.token;
    for (const m of EXTRA_MODES) {
      const r = p.routes?.find((x) => x.kind === m.mode);
      if (r) extraUrls.value[m.mode] = extraUrls.value[m.mode] || r.url;
    }
  }
});

// 两条地址任填一条即可：只有公网地址的人（在外配的、家里没固定 IP）也要能连上
const manualRoutes = computed<ConnectionRoute[]>(() =>
  EXTRA_MODES.filter((m) => extraUrls.value[m.mode].trim()).map((m) => ({
    id: `route-${m.mode}`, kind: m.mode, url: extraUrls.value[m.mode].trim(),
  })),
);
const extraRoutes = computed<ConnectionRoute[]>(() => {
  const manual = manualRoutes.value;
  const seen = new Set(manual.map((r) => r.url));
  return [...manual, ...advertisedRoutes.value.filter((r) => !seen.has(r.url))];
});
const canSubmit = computed(
  () => (lanUrl.value.trim().length > 0 || wanUrl.value.trim().length > 0 || extraRoutes.value.length > 0) && token.value.trim().length > 0,
);

const lanPreview = computed(() => {
  const v = lanUrl.value.trim();
  if (!v) return '';
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
});

async function runTest(): Promise<void> {
  if (!canSubmit.value || testing.value || scanning.value) return;
  testing.value = true;
  tested.value = false;
  const res = await connection.testAddress(lanUrl.value.trim(), wanUrl.value.trim(), token.value.trim(), extraRoutes.value);
  testOk.value = res.ok;
  testMessage.value = res.message;
  testedPing.value = res.ping;
  testedProbes.value = res.probes ?? [];
  advertisedRoutes.value = mergeAdvertisedRoutes([], res.ping?.access).routes;
  tested.value = true;
  testing.value = false;
  // 注意：这里只探测、不落盘。用户点「保存并进入」才写配置——
  // 免得填错一半的地址被持久化，下次启动直接连不上还不知道为什么。
}

async function saveAndEnter(fromInvite = false): Promise<void> {
  if (!canSubmit.value || testing.value || (scanning.value && !fromInvite)) return;
  testing.value = true;
  settings.updateProfile({
    id: 'default',
    name: '我的 NAS',
    lanUrl: lanUrl.value.trim(),
    wanUrl: wanUrl.value.trim(),
    token: token.value.trim(),
    preferred: 'auto',
    routes: extraRoutes.value,
  });
  const ok = await connection.connect();
  testing.value = false;
  if (ok) {
    uni.reLaunch({ url: '/pages/index/index' });
  } else {
    testOk.value = false;
    testMessage.value = connection.message;
    tested.value = true;
  }
}

function toggleCaps(): void {
  showCaps.value = !showCaps.value;
}

function copyCommand(): void {
  uni.setClipboardData({
    data: 'sudo docker exec nas-sync node src/cli.js token',
    success: () => {
      copied.value = true;
      setTimeout(() => (copied.value = false), 1800);
    },
  });
}

/**
 * 扫到的文本 → 走哪条路。
 *
 * 两种码的**含义完全不同**，所以先判 scheme 再解析：
 *   - `nassync://join`：邀请码。家人手上还没有任何凭据，要去换一把。
 *   - `nassync://pair`：旧版配对码，里面直接带着令牌（兼容保留）。
 * 把 join 码当成 pair 去解会得到 null，用户看到「这不是 NAS 的邀请码」——
 * 一句技术上都对、但完全没告诉他该做什么的话。所以先分开。
 */
async function handleScan(text: string): Promise<void> {
  if (scanKindOf(text) === 'join') {
    await redeemInvite(text);
    return;
  }
  const p = decodePairPayload(text);
  if (!p) {
    uni.showToast({ title: '这不是 NAS 的邀请码', icon: 'none' });
    return;
  }
  lanUrl.value = p.lanUrl;
  wanUrl.value = p.wanUrl;
  token.value = p.token;
  uni.showToast({ title: '已识别，正在测试连接…', icon: 'none' });
  await runTest();
}

/**
 * 兑换邀请码，换回一把属于这台设备的令牌，然后直接连上。
 *
 * 两个关键点：
 *
 * ① 这个请求必须发往**二维码里的那个地址**，不能用「当前连接」——
 *    家人第一次打开 App 时还没连过任何 NAS，那正是邀请码存在的场景。
 *    所以这里现建一个临时客户端，并且是 `noAuth`（请求里不带 Authorization）。
 *
 * ② 换到的令牌要**立刻**落盘。服务端只存 sha256，这把明文丢了就只能
 *    让管理员重新生成邀请码 —— 所以先 `updateProfile` 再连接，
 *    而不是「等连上成功再说」。
 */
async function redeemInvite(text: string): Promise<void> {
  if (scanning.value || testing.value) return;
  const inv = decodeInvitePayload(text);
  if (!inv) {
    uni.showToast({ title: '邀请码读不出来，请让管理员重新生成一个', icon: 'none' });
    return;
  }
  scanning.value = true;
  try {
    // 只并发无凭据的 ping。一次性邀请码只在胜出的线路兑换一次。
    const inviteRoutes: ConnectionRoute[] = (inv.routes ?? []).map((r, i) => ({
      id: `invite-${i}`, kind: r.kind, url: r.url,
    }));
    const { client } = await createLinkLayer(connection.httpAdapter()).resolve({
      id: 'join', name: 'join', lanUrl: inv.lanUrl, wanUrl: inv.wanUrl, token: '', routes: inviteRoutes,
    }, { fastSelect: true });
    const r = await client.redeemInvite(inv.code, {
      deviceName: `${inv.member || '家人'}的手机`,
      platform: settings.isApp ? 'app' : 'web',
    });
    lanUrl.value = inv.lanUrl;
    wanUrl.value = inv.wanUrl;
    token.value = r.token;
    for (const route of inv.routes ?? []) extraUrls.value[route.kind] = extraUrls.value[route.kind] || route.url;
    inviteText.value = '';
    uni.showToast({ title: `已加入「${r.memberName}」`, icon: 'none' });
    await saveAndEnter(true);
  } catch (e) {
    testOk.value = false;
    if (e instanceof NasError) {
      testMessage.value = e.hint ? `${e.message}（${e.hint}）` : e.message;
    } else {
      testMessage.value = e instanceof Error ? e.message : String(e);
    }
    tested.value = true;
  } finally {
    scanning.value = false;
  }
}

/** 扫一扫入口。取消扫码是常态（用户改主意了），静默即可 */
function scanToConnect(): void {
  if (scanning.value || testing.value) return;
  uni.scanCode({
    scanType: ['qrCode'],
    success: (res) => {
      void handleScan(res.result);
    },
    fail: () => {},
  });
}
</script>

<template>
  <view class="page connect-page">
    <view class="body">
      <AppHeader back title="连接你的存储" subtitle="手机直连你的 NAS，照片不经过第三方服务器" />

      <view class="scan-entry" role="button" aria-label="扫一扫连接" @tap="scanToConnect">
        <view class="scan-copy">
          <view class="d">收到管理员的邀请码？</view>
          <view class="t"><view class="scan-mark" aria-hidden="true" />扫一扫连接</view>
          <view class="scan-sub">地址和密钥自动填好</view>
        </view>
        <image class="device-art" src="/static/art/device.svg" mode="aspectFit" aria-hidden="true" />
      </view>

      <view class="hint" role="button" @tap="showInviteInput = !showInviteInput">
        <text class="more">{{ showInviteInput ? '收起邀请输入框' : '无法扫码？粘贴完整邀请加入' }}</text>
      </view>
      <view v-if="showInviteInput" class="rows form-group">
        <view class="field">
          <input v-model="inviteText" class="control" maxlength="-1" placeholder="粘贴管理员复制的 nassync://join 邀请" />
          <view class="btn ghost" role="button" :class="{ disabled: !inviteText.trim() || scanning || testing }" @tap="redeemInvite(inviteText)">
            {{ scanning ? '正在加入…' : '加入家庭' }}
          </view>
        </view>
      </view>
      <view class="divider"><text>或者手动填写</text></view>

      <view class="sect form-head">存储地址<text class="optional">任填一条即可</text></view>
      <view class="rows form-group">
        <view class="field">
          <text class="label">在家用的地址</text>
          <input v-model="lanUrl" class="control" aria-label="在家用的地址" placeholder="http://192.0.2.189:8686" :adjust-position="true" />
        </view>
        <view class="field">
          <text class="label">出门用的地址</text>
          <input v-model="wanUrl" class="control" aria-label="出门用的地址" placeholder="https://nas.example.com/nas-sync" :adjust-position="true" />
        </view>
      </view>
      <view class="hint">
        两条都填最稳：在家走家里的地址（快、不耗流量），不在家时走这条出门用的地址，切换不用你动手。只填一条也能用。不写 http / https 时会自动补：IP 和 .local 用 http，域名默认 https。
      </view>

      <!-- 进阶连接方式：默认收起，不给首次连接添堵；进来的人一站式配齐 IPv6 / P2P / 隧道 / 中转 -->
      <view class="sect form-head">
        <text>更多连接方式</text>
        <text class="more" role="button" :aria-expanded="showMoreModes" @tap="showMoreModes = !showMoreModes">{{ showMoreModes ? '收起' : 'IPv6 · P2P · Tailscale · Cloudflare · 中转' }}</text>
      </view>
      <template v-if="showMoreModes">
        <view class="rows form-group">
          <view v-for="m in EXTRA_MODES" :key="m.mode" class="field">
            <text class="label">{{ m.label }}</text>
            <input v-model="extraUrls[m.mode]" class="control" :aria-label="m.label" :placeholder="m.placeholder" :adjust-position="true" />
            <text class="hint">{{ m.hint }}</text>
          </view>
        </view>
        <view class="hint">
          已填的线路会和上面两条地址一起并发探测，自动走当下最快的一条，不用手动切换。多填不拖慢：单条 4 秒超时，先成功的直接胜出。
        </view>
      </template>
      <view v-if="advertisedRoutes.length" class="note adopt-box">
        <view class="t">服务端公布了 {{ advertisedRoutes.length }} 条接入线路（已自动加入本次候选）</view>
        <view v-for="r in advertisedRoutes" :key="r.id" class="kv">
          <text>{{ MODE_LABEL[r.kind] }}</text>
          <text class="v mono">{{ r.url }}</text>
        </view>
        <view class="hint">不用手填：测试连接后会自动一起探测，保存后下次也会继续带上。</view>
      </view>
      <view v-if="tested && testOk && (testedLinkCapabilities.builtinRelay || testedLinkCapabilities.p2pRendezvous)" class="note">
        <view class="t">服务端链接层已就绪</view>
        <view v-if="testedLinkCapabilities.builtinRelay" class="kv"><text>内建服务器中转</text><text class="v">已加入候选线路</text></view>
        <view v-if="testedLinkCapabilities.p2pRendezvous" class="kv"><text>P2P 信令</text><text class="v mono">{{ testedLinkCapabilities.p2pRendezvous }}</text></view>
      </view>

      <view class="sect form-head">
        连接密钥
        <view class="tokhelp" role="button" :aria-expanded="showTokenHelp" @tap="showTokenHelp = !showTokenHelp">
          <text class="t">{{ showTokenHelp ? '收起' : '密钥从哪里来？' }}</text>
        </view>
      </view>
      <view class="rows form-group">
        <view class="field">
          <text class="label">密钥（管理员给的）</text>
          <input v-model="token" class="control" aria-label="密钥（管理员给的）" placeholder="粘贴管理员给你的那串密钥" password :adjust-position="true" />
        </view>
      </view>
      <view v-if="showTokenHelp" class="note tokenbox">
        <view>请向管理员索取密钥。如果你是管理员，首次启动时会自动生成密钥，日志只显示前 8 位。在 NAS 上运行以下命令即可查看完整密钥。</view>
        <view class="cmd" role="button" aria-label="复制命令" @tap="copyCommand">
          <text class="mono">sudo docker exec nas-sync node src/cli.js token</text>
          <text class="copy">{{ copied ? '已复制' : '复制' }}</text>
        </view>
        <view>也可以在 config.json 里预先写好固定值再启动，密钥就由你自己掌握。</view>
      </view>

      <view v-if="tested" class="banner test-result" :class="testOk ? 'ok' : 'err'" aria-live="polite">
        <view class="result-copy">
          <view class="t">{{ testOk ? '连接成功' : '连不上' }}</view>
          <view class="d">{{ testMessage }}</view>
        </view>
      </view>

      <template v-if="tested && testOk && testedPing">
        <view class="sect">
          连接详情
          <text class="more" role="button" :aria-expanded="showCaps" @tap="toggleCaps">{{ showCaps ? '收起' : '展开' }}</text>
        </view>
        <template v-if="showCaps">
          <view class="card pad">
            <view v-for="p in testedProbes" :key="p.mode" class="kv"><text>{{ MODE_LABEL[p.mode] }}</text><text class="v">{{ describeProbe(p).text }}</text></view>
            <view class="kv"><text>服务版本</text><text class="v mono">{{ testedPing.service }} {{ testedPing.version }}</text></view>
            <view class="kv"><text>分片大小</text><text class="v">{{ Math.round(testedPing.chunkSize / 1024 / 1024) }} MB</text></view>
            <view class="kv">
              <text>可用存储根</text>
              <text class="v mono">{{ testedPing.roots.join('  ') }}</text>
            </view>
            <view class="kv">
              <text>默认落点</text>
              <text class="v mono">{{ testedPing.defaultTarget }}</text>
            </view>
            <view class="kv">
              <text>秒传 / 续传 / 去重</text>
              <text class="v">
                {{ testedPing.features?.instantUpload ? '支持' : '不支持' }} ·
                {{ testedPing.features?.resumableChunks ? '支持' : '不支持' }} ·
                {{ testedPing.features?.hardlinkDedup ? '支持' : '不支持' }}
              </text>
            </view>
          </view>
          <view class="hint">
            可在相册页和文件页分别选择备份的子目录。
          </view>
        </template>
      </template>

    </view>

    <view class="foot">
      <view class="btnrow">
        <view class="btn ghost" role="button" :aria-disabled="!canSubmit || testing" :class="{ disabled: !canSubmit || testing }" @tap="runTest">
          {{ testing ? '测试中…' : '仅测试连接' }}
        </view>
        <view class="btn" role="button" :aria-disabled="!canSubmit || testing || scanning" :class="{ disabled: !canSubmit || testing || scanning }" @tap="saveAndEnter()">
          {{ scanning ? '正在加入…' : testing ? '连接中…' : '保存并进入' }}
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.connect-page .body { padding-bottom: 20px; }
.connect-page .foot {
  z-index: 2;
  background: var(--bg);
  border-top: 1px solid var(--hair);
}
.connect-page .btnrow > .btn:not(.ghost) { flex-grow: 1.35; }
.connect-page .foot .btn { border-radius: var(--r-pill); }
.scan-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 10px 12px 10px 20px;
  border-radius: 25px;
  background: radial-gradient(ellipse at 85% 20%, var(--primary-line), transparent 68%), linear-gradient(120deg,var(--paper),var(--surface-warm));
}
.device-art {
  flex: none;
  width: 42%;
  max-width: 150px;
  height: 116px;
}
.scan-copy { min-width: 0; padding: 8px 0; }
.scan-copy .d { color: var(--sub); font-size: 13px; }
.scan-copy .scan-sub { margin-top: 6px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.scan-copy .t {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  padding: 0 16px;
  min-height: 44px;
  border-radius: var(--r-pill);
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
}
.scan-entry:active .t { opacity: .82; }
.scan-mark {
  width: 16px;
  height: 16px;
  position: relative;
  background: linear-gradient(currentColor, currentColor) center / 12px 2px no-repeat;
}
.scan-mark::before, .scan-mark::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  height: 4px;
  border: 2px solid currentColor;
}
.scan-mark::before { top: 0; border-bottom: 0; border-radius: 4px 4px 0 0; }
.scan-mark::after { bottom: 0; border-top: 0; border-radius: 0 0 4px 4px; }
.divider {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--muted);
  font-size: 12px;
  margin: 22px 0 16px;
}
.divider::before,
.divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--hair);
}
.connect-page .sect.form-head {
  align-items: center;
  margin: 16px 0 10px;
}
.optional, .tokhelp {
  color: var(--muted);
  font-size: 12px;
  font-weight: 400;
}
.connect-page .form-group {
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  box-shadow: none;
  padding: 0 15px;
}
.form-group .field {
  flex-direction: column;
  align-items: stretch;
  padding: 10px 0;
  gap: 2px;
}
.form-group .label { width: auto; color: var(--muted); font-size: 12px; }
.form-group .field:focus-within .label { color: var(--primary-dark); }
.form-group:focus-within { border-color: var(--primary); }
.form-group .field .control {
  flex: none;
  width: 100%;
  height: 28px;
  font-size: 15px;
  color: var(--text);
}
.hint {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.7;
  margin-top: 9px;
}
.tokhelp {
  padding: 10px 0;
  margin: -10px 0;
  font-size: 13px;
  color: var(--primary-dark);
}
.tokenbox {
  margin-top: 4px;
  box-shadow: none;
}
.cmd {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 10px 0;
  padding: 9px 12px;
  border-radius: var(--r-md);
  background: var(--soft);
  color: var(--text);
}
.cmd .mono {
  flex: 1;
  min-width: 0;
  font-family: var(--mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.cmd .copy {
  font-size: 13px;
  color: var(--primary-dark);
  flex: none;
}
.test-result { margin-top: 16px; box-shadow: none; }
.test-result.ok { color: var(--st-done); }
.test-result.err { color: var(--danger); }
.result-copy, .connect-page .kv .v { min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 355px) {
  .scan-entry { padding: 8px 10px 8px 14px; }
  .device-art { width: 40%; height: 98px; }
  .scan-copy .d { font-size: 12px; }
  .scan-copy .t { padding: 0 12px; }
  .form-group .field .control { font-size: 14px; }
}
</style>
