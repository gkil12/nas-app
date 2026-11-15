<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { NasClient } from '../../api/client';
import { createFetchAdapter } from '../../api/http';
import { createUniAdapter } from '../../platform/uni-http';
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
const token = ref('');
const testing = ref(false);
const tested = ref(false);
const testMessage = ref('');
const testOk = ref(false);
const showTokenHelp = ref(false);
const copied = ref(false);
const showCaps = ref(false);
/** 外网地址默认收起：小白在家第一次连，只需要内网地址 + 密钥两样 */
const showWan = ref(false);
/** 正在兑换邀请码。防止连点两次把同一张票兑两遍（第二次必然失败，但提示会很难看） */
const scanning = ref(false);

onShow(() => {
  const p = settings.profile;
  if (p) {
    lanUrl.value = lanUrl.value || p.lanUrl;
    wanUrl.value = wanUrl.value || p.wanUrl;
    token.value = token.value || p.token;
  } else if (!lanUrl.value) {
    // 给一个格式正确的默认值，用户只需要改 IP
    lanUrl.value = 'http://192.168.88.189:8686';
  }
});

const canSubmit = computed(() => lanUrl.value.trim().length > 0 && token.value.trim().length > 0);

const lanPreview = computed(() => {
  const v = lanUrl.value.trim();
  if (!v) return '';
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
});

async function runTest(): Promise<void> {
  if (!canSubmit.value || testing.value) return;
  testing.value = true;
  tested.value = false;
  const res = await connection.testAddress(lanUrl.value.trim(), wanUrl.value.trim(), token.value.trim());
  testOk.value = res.ok;
  testMessage.value = res.message;
  tested.value = true;
  testing.value = false;
  // 注意：这里只探测、不落盘。用户点「保存并进入」才写配置——
  // 免得填错一半的地址被持久化，下次启动直接连不上还不知道为什么。
}

async function saveAndEnter(): Promise<void> {
  if (!canSubmit.value || testing.value) return;
  testing.value = true;
  settings.updateProfile({
    id: 'default',
    name: '我的 NAS',
    lanUrl: lanUrl.value.trim(),
    wanUrl: wanUrl.value.trim(),
    token: token.value.trim(),
    preferred: 'auto',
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
  if (scanning.value) return;
  const inv = decodeInvitePayload(text);
  if (!inv) {
    uni.showToast({ title: '邀请码读不出来，请让管理员重新生成一个', icon: 'none' });
    return;
  }
  scanning.value = true;
  try {
    const probe = new NasClient({
      baseUrl: inv.lanUrl,
      token: '',
      http: settings.isApp ? createUniAdapter() : createFetchAdapter(),
    });
    const r = await probe.redeemInvite(inv.code, {
      deviceName: `${inv.member || '家人'}的手机`,
      platform: settings.isApp ? 'app' : 'web',
    });
    lanUrl.value = inv.lanUrl;
    wanUrl.value = inv.wanUrl;
    token.value = r.token;
    uni.showToast({ title: `已加入「${r.memberName}」`, icon: 'none' });
    await saveAndEnter();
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
  <view class="page">
    <view class="body">
      <AppHeader title="连接你的 NAS" subtitle="配置一次，之后自动同步" />

      <view class="banner ok intro">
        <text class="ico">◈</text>
        <view>
          <view class="t">数据只走你自己的设备</view>
          <view class="d">
            手机直连你的群晖，不经过任何第三方服务器。内网优先、公网兜底，两个地址都填了就不用管。
          </view>
        </view>
      </view>

      <view class="scan-entry" @tap="scanToConnect">
        <view class="t">扫一扫连接</view>
        <view class="d">有邀请码就扫一下，地址和令牌自动填好</view>
      </view>

      <view class="divider"><text>或者手动填写</text></view>

      <view class="sect">服务器地址</view>
      <view class="rows">
        <view class="field">
          <text class="label">内网地址</text>
          <input v-model="lanUrl" placeholder="http://192.168.88.189:8686" :adjust-position="true" />
        </view>
      </view>
      <view class="hint">
        填 NAS 在家里的局域网地址即可（手机和 NAS 连同一个 WiFi）。这是最关键的一步，只填这一个就能用。
      </view>

      <view class="tokhelp" @tap="showWan = !showWan">
        <text class="t">{{ showWan ? '收起' : '还要填「出门在外」用的地址？' }}</text>
      </view>
      <template v-if="showWan">
        <view class="rows">
          <view class="field">
            <text class="label">外网地址</text>
            <input v-model="wanUrl" placeholder="可留空，出门时用" :adjust-position="true" />
          </view>
        </view>
        <view class="hint">
          外网填反向代理的 https 地址，不在家时走这条。暂时不填也能正常用，之后随时回来补。
        </view>
      </template>

      <view class="sect">连接密钥</view>
      <view class="rows">
        <view class="field">
          <text class="label">密钥</text>
          <input v-model="token" placeholder="粘贴服务端生成的令牌" password :adjust-position="true" />
        </view>
      </view>
      <view class="tokhelp" @tap="showTokenHelp = !showTokenHelp">
        <text class="t">{{ showTokenHelp ? '收起' : '密钥从哪里来？' }}</text>
      </view>
      <view v-if="showTokenHelp" class="note tokenbox">
        <view>服务端首次启动会生成一个随机令牌。<text class="hl">为不让它落进容器日志，启动日志里只显示前 8 位</text>，完整令牌用下面这条命令取：</view>
        <view class="cmd" @tap="copyCommand">
          <text class="mono">sudo docker exec nas-sync node src/cli.js token</text>
          <text class="copy">{{ copied ? '已复制' : '复制' }}</text>
        </view>
        <view>也可以在 config.json 里预先写好固定值再启动，令牌就由你自己掌握。</view>
      </view>

      <view v-if="tested" class="banner" :class="testOk ? 'ok' : 'err'" style="margin-top: 16px">
        <text class="ico">{{ testOk ? '✓' : '!' }}</text>
        <view>
          <view class="t">{{ testOk ? '连接成功' : '连不上' }}</view>
          <view class="d">{{ testMessage }}</view>
        </view>
      </view>

      <template v-if="tested && testOk && connection.ping">
        <view class="sect">
          连接详情
          <text class="more" @tap="toggleCaps">{{ showCaps ? '收起' : '展开' }}</text>
        </view>
        <template v-if="showCaps">
          <view class="card pad">
            <view class="kv"><text>服务版本</text><text class="v mono">{{ connection.ping.service }} {{ connection.ping.version }}</text></view>
            <view class="kv"><text>分片大小</text><text class="v">{{ Math.round(connection.ping.chunkSize / 1024 / 1024) }} MB</text></view>
            <view class="kv">
              <text>可用存储根</text>
              <text class="v mono">{{ connection.ping.roots.join('  ') }}</text>
            </view>
            <view class="kv">
              <text>默认落点</text>
              <text class="v mono">{{ connection.ping.defaultTarget }}</text>
            </view>
            <view class="kv">
              <text>秒传 / 续传 / 去重</text>
              <text class="v">
                {{ connection.ping.features.instantUpload ? '支持' : '不支持' }} ·
                {{ connection.ping.features.resumableChunks ? '支持' : '不支持' }} ·
                {{ connection.ping.features.hardlinkDedup ? '支持' : '不支持' }}
              </text>
            </view>
          </view>
          <view class="hint">
            提醒：这些是「可下钻的范围」。具体存到哪个子目录，在相册页和文件页里各自挑。
          </view>
        </template>
      </template>

    </view>

    <view class="foot">
      <view class="btnrow">
        <view class="btn ghost" :class="{ disabled: !canSubmit || testing }" @tap="runTest">
          {{ testing ? '测试中…' : '仅测试连接' }}
        </view>
        <view class="btn" :class="{ disabled: !canSubmit || testing }" @tap="saveAndEnter">
          {{ testing ? '连接中…' : '保存并进入' }}
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.scan-entry {
  margin-top: 14px;
  padding: 14px 16px;
  border-radius: var(--r-xl);
  background: var(--primary);
  color: #fff;
}
.scan-entry .t {
  font-size: 15px;
  font-weight: 500;
}
.scan-entry .d {
  font-size: 12px;
  opacity: 0.85;
  margin-top: 3px;
  line-height: 1.5;
}
.divider {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--muted);
  font-size: 12px;
  margin: 16px 2px 4px;
}
.divider::before,
.divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--hair);
}
.intro {
  margin-bottom: 6px;
}
.ico {
  font-size: 15px;
  line-height: 1.5;
  flex: none;
}
.hint {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.7;
  margin: 9px 4px 0;
}
.tokhelp {
  margin: 10px 4px 0;
  font-size: 12px;
  color: var(--primary);
}
.tokenbox {
  margin-top: 10px;
}
.cmd {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 10px 0;
  padding: 9px 12px;
  border-radius: var(--r-pill);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
}
.cmd .mono {
  flex: 1;
  min-width: 0;
  font-family: var(--mono);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cmd .copy {
  font-size: 11px;
  color: var(--primary);
  flex: none;
}
</style>
