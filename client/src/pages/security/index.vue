<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import PillSwitch from '../../components/PillSwitch.vue';
import { useSettingsStore } from '../../stores/settings';
import { useConnectionStore } from '../../stores/connection';
import { ENC_SUFFIX, nativeSubtle, PBKDF2_ITERATIONS, SALT_LEN } from '../../shared/crypto';

/**
 * 安全 —— 应用层加密。
 *
 * 要说清楚的是**这一层加密保护什么、不保护什么**，因为用户很容易高估它：
 *
 *   保护：NAS 的硬盘被人拿走、或者你的 NAS 被别人登录进去看文件时，
 *        看到的是一堆 .nsn 密文。
 *   不保护：口令泄露。也不保护传输链路——那是 HTTPS 的事
 *        （服务端可选内置 TLS，见 NAS_TLS_KEY / NAS_TLS_CERT）。
 *
 * 三个必须摆在台面上的事实：
 *   ① 主密钥**不落盘**，所以冷启动后要重新输一次口令；
 *   ② 换设备要带过去的只有口令 + 盐，丢了盐等于解不开；
 *   ③ 关掉加密**不会**把已经传上去的密文变回明文。
 */
const settings = useSettingsStore();
const connection = useConnectionStore();

const pass = ref('');
const pass2 = ref('');
const reveal = ref(false);
const working = ref(false);
const errText = ref('');
/** 启用前必须先让用户看懂代价 */
const acknowledged = ref(false);
const showDisable = ref(false);

// —— 小白化折叠 ——
// 「实现 / 算法 / 分帧 / 盐 / 迭代次数」这类技术参数，以及「环境自检」，
// 对只想「设个口令、加密上传」的用户是噪音。默认收起。

/** 技术参数（算法/分帧/盐/迭代次数）：默认收起 */
const showCryptoDetail = ref(false);

/** 环境自检（随机数源/WebCrypto）：默认收起 */
const showEnvCheck = ref(false);

onShow(() => {
  errText.value = '';
});

const prefs = computed(() => settings.cryptoPrefs);
const enabled = computed(() => settings.cryptoEnabled);
const locked = computed(() => settings.cryptoLocked);

const judge = computed(() => settings.judgePassword(pass.value));
const canEnable = computed(
  () => pass.value.length >= 8 && pass.value === pass2.value && acknowledged.value && !working.value,
);

const engine = computed(() => settings.cryptoEngine);
const engineLabel = computed(() =>
  engine.value === 'native' ? '系统 WebCrypto' : '纯 JS 实现（当前环境没有 WebCrypto）',
);
const engineNote = computed(() =>
  engine.value === 'native'
    ? '用系统自带的 AES-GCM 实现，更快。两种实现产出的密文完全一致，换端不会解不开。'
    : 'App 的 WebView 在 file:// 下没有 crypto.subtle，所以这里走自己实现的 AES-GCM，' +
      '已用 NIST 官方向量逐字节对照过。速度略慢，但正确性一致。',
);

/** 盐只显示前 8 个字符：它不保密，但也没必要整串摆在屏幕上 */
const saltPreview = computed(() => (prefs.value.salt ? `${prefs.value.salt.slice(0, 8)}…` : '—'));

async function doEnable(): Promise<void> {
  if (!canEnable.value) return;
  working.value = true;
  errText.value = '';
  try {
    await settings.enableCrypto(pass.value, true);
    pass.value = '';
    pass2.value = '';
    acknowledged.value = false;
    uni.showToast({ title: '加密已启用', icon: 'none' });
  } catch (e) {
    errText.value = e instanceof Error ? e.message : String(e);
  } finally {
    working.value = false;
  }
}

async function doUnlock(): Promise<void> {
  if (!pass.value || working.value) return;
  working.value = true;
  errText.value = '';
  try {
    await settings.unlock(pass.value);
    pass.value = '';
    uni.showToast({ title: '已解锁', icon: 'none' });
  } catch (e) {
    errText.value = e instanceof Error ? e.message : String(e);
  } finally {
    working.value = false;
  }
}

function doDisable(): void {
  settings.disableCrypto();
  showDisable.value = false;
  pass.value = '';
  uni.showToast({ title: '加密已关闭', icon: 'none' });
}

function lockNow(): void {
  settings.lock();
  uni.showToast({ title: '已锁定', icon: 'none' });
}

/** 环境自检：有没有安全随机数源。没有的话加密根本启用不了，要提前告诉用户 */
const randomOk = computed(() => {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    return Boolean(c && typeof c.getRandomValues === 'function');
  } catch {
    return false;
  }
});

const hasWebCrypto = computed(() => nativeSubtle() !== null);
const ping = computed(() => connection.ping);
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader back title="安全" subtitle="手机上的内容先加密，再上传" />

      <!-- 当前状态 -->
      <view class="banner" :class="!enabled ? 'warn' : locked ? 'warn' : 'ok'">
        <text class="ico">{{ !enabled ? '○' : locked ? '⏸' : '✓' }}</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">
            {{ !enabled ? '未启用应用层加密' : locked ? '已启用，但当前是锁着的' : '已启用，当前已解锁' }}
          </view>
          <view class="d">
            {{
              !enabled
                ? '文件会以原始内容存到 NAS 上。硬盘被拿走或 NAS 被别人登进去，内容一览无余。'
                : locked
                  ? '锁着的时候不能开始加密上传——否则会出现「一半明文一半密文」，而那是不可逆的。'
                  : '新上传的文件会先在手机上加密，NAS 上存的是密文。'
            }}
          </view>
        </view>
      </view>

      <!-- 服务端自身是否在跑 TLS。这是另一件事，别和加密混为一谈 -->
      <view v-if="ping" class="chip-row">
        <view class="chip" :class="ping.features.tls ? 'on' : 'offchip'">
          服务端 TLS {{ ping.features.tls ? '已开' : '未开' }}
        </view>
        <view class="chip" :class="ping.features.quota ? 'on' : 'offchip'">
          存储配额 {{ ping.features.quota ? '已设' : '不限' }}
        </view>
      </view>
      <view v-if="ping && !ping.features.tls" class="note" style="margin-top: 10px">
        服务端没有开 TLS。链路加密和应用层加密解决的是两件事：
        TLS 挡住「同一网络里有人偷看」，本页的加密挡住「硬盘被人拿走」。
        两个都值得开。TLS 需要在 NAS 上配 <text class="mono">NAS_TLS_KEY</text> /
        <text class="mono">NAS_TLS_CERT</text>，或者放在反向代理后面。
      </view>

      <view v-if="errText" class="note errnote">{{ errText }}</view>

      <!-- ① 未启用：设置口令 -->
      <template v-if="!enabled">
        <view class="sect">设置口令</view>
        <view class="card pad">
          <view class="field">
            <text class="label">口令</text>
            <input
              v-model="pass"
              :password="!reveal"
              placeholder="至少 8 位"
              maxlength="128"
            />
          </view>
          <view class="field">
            <text class="label">再输一次</text>
            <input
              v-model="pass2"
              :password="!reveal"
              placeholder="确认口令"
              maxlength="128"
            />
          </view>
          <view class="field">
            <text class="label">显示</text>
            <view class="inlinetoggle" @tap="reveal = !reveal">
              <text>{{ reveal ? '已显示' : '已隐藏' }}</text>
              <PillSwitch :model-value="reveal" @update:model-value="(v: boolean) => (reveal = v)" />
            </view>
          </view>

          <!-- 强度提示给的是「还能怎么改」，不是一个 0~4 的分数 -->
          <view class="strength" :class="`s${judge.score}`">
            <view class="sbar">
              <view class="sfill" :style="{ width: `${((judge.score + 1) / 4) * 100}%` }" />
            </view>
            <text class="slabel">{{ judge.label }}</text>
            <text class="sadvice">{{ judge.advice }}</text>
          </view>

          <view v-if="pass && pass2 && pass !== pass2" class="note errnote">
            两次输入不一致。
          </view>

          <view class="chk" :class="{ on: acknowledged }" @tap="acknowledged = !acknowledged">
            <text class="tick">{{ acknowledged ? '✓' : '' }}</text>
            <text>
              我明白：口令丢了就打不开自己的备份，NAS 上也帮不了我；
              冷启动 App 之后要重新输一次口令。
            </text>
          </view>

          <view class="btnrow" style="margin-top: 14px">
            <view class="btn" :class="{ disabled: !canEnable }" @tap="doEnable">
              {{ working ? '派生密钥中…' : '启用加密' }}
            </view>
          </view>
          <view class="note" style="margin-top: 10px">
            启用时会用 PBKDF2 迭代
            <text class="mono">{{ PBKDF2_ITERATIONS.toLocaleString() }}</text> 次从口令派生主密钥。
            迭代次数越高，暴力猜口令越贵，但每次解锁也越慢。
          </view>
        </view>
      </template>

      <!-- ② 已启用但锁着：解锁 -->
      <template v-else-if="locked">
        <view class="sect">解锁</view>
        <view class="card pad">
          <view class="field">
            <text class="label">口令</text>
            <input v-model="pass" :password="!reveal" placeholder="输入加密口令" @confirm="doUnlock" />
          </view>
          <view class="field">
            <text class="label">显示</text>
            <view class="inlinetoggle" @tap="reveal = !reveal">
              <text>{{ reveal ? '已显示' : '已隐藏' }}</text>
              <PillSwitch :model-value="reveal" @update:model-value="(v: boolean) => (reveal = v)" />
            </view>
          </view>
          <view class="btnrow" style="margin-top: 14px">
            <view class="btn" :class="{ disabled: !pass || working }" @tap="doUnlock">
              {{ working ? '派生密钥中…' : '解锁' }}
            </view>
          </view>
          <view class="note" style="margin-top: 10px">
            主密钥只放在内存里，不落盘——落盘就等于把钥匙和锁放在同一个抽屉，
            而你会以为自己安全了。代价是每次冷启动都要重输。
          </view>
        </view>
      </template>

      <!-- ③ 已解锁 -->
      <template v-else>
        <view class="sect">
          加密状态
          <text class="more" @tap="showCryptoDetail = !showCryptoDetail">
            {{ showCryptoDetail ? '收起技术参数' : '技术参数' }}
          </text>
        </view>
        <template v-if="showCryptoDetail">
        <view class="rows">
          <view class="kv">
            <text>实现</text>
            <text class="v">{{ engineLabel }}</text>
          </view>
          <view class="kv">
            <text>算法</text>
            <text class="v mono">AES-256-GCM · 每帧独立 IV</text>
          </view>
          <view class="kv">
            <text>分帧</text>
            <text class="v">每 4 MB 一帧，逐帧认证</text>
          </view>
          <view class="kv">
            <text>文件名后缀</text>
            <text class="v mono">{{ ENC_SUFFIX }}</text>
          </view>
          <view class="kv">
            <text>盐（前 8 位）</text>
            <text class="v mono">{{ saltPreview }}</text>
          </view>
          <view class="kv">
            <text>迭代次数</text>
            <text class="v mono">{{ prefs.iterations.toLocaleString() }}</text>
          </view>
        </view>
        <view class="note" style="margin-top: 10px">
          {{ engineNote }}
        </view>
        </template>

        <view class="btnrow" style="margin-top: 14px">
          <view class="btn ghost" @tap="lockNow">立即锁定</view>
          <view class="btn ghost danger-ghost" @tap="showDisable = true">关闭加密</view>
        </view>

        <view class="sect">这套加密挡住什么</view>
        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">挡得住</view>
              <view class="m">
                NAS 硬盘被拆走、NAS 被陌生人登进去看文件目录——看到的都是
                <text class="mono">{{ ENC_SUFFIX }}</text> 密文，逐帧带认证，
                改一个字节都解不开。
              </view>
            </view>
          </view>
          <view class="row">
            <view class="main">
              <view class="n">挡不住</view>
              <view class="m">
                口令泄露。也不挡传输链路——那是 TLS 的事。
                口令用的是 PBKDF2，能扛住穷举，但扛不住「你自己把口令写在便签上」。
              </view>
            </view>
          </view>
          <view class="row">
            <view class="main">
              <view class="n">要带走的</view>
              <view class="m">
                换手机只要带两样：口令，和上面那个盐。
                盐丢了，即使口令记得，历史密文也解不开。
              </view>
            </view>
          </view>
        </view>
      </template>

      <!-- 环境自检 -->
      <view class="sect">
        环境自检
        <text class="more" @tap="showEnvCheck = !showEnvCheck">{{ showEnvCheck ? '收起' : '展开' }}</text>
      </view>
      <template v-if="showEnvCheck">
      <view class="rows">
        <view class="kv">
          <text>安全随机数源</text>
          <text class="v" :class="randomOk ? '' : 'bad'">
            {{ randomOk ? '可用（crypto.getRandomValues）' : '不可用' }}
          </text>
        </view>
        <view class="kv">
          <text>系统 WebCrypto</text>
          <text class="v" :class="hasWebCrypto ? '' : 'bad'">
            {{ hasWebCrypto ? '可用' : '不可用（将走纯 JS 实现）' }}
          </text>
        </view>
        <view class="kv">
          <text>盐长度</text>
          <text class="v mono">{{ SALT_LEN }} 字节</text>
        </view>
      </view>
      <view v-if="!randomOk" class="note errnote">
        当前环境拿不到安全随机数源，加密无法启用。
        用 <text class="mono">Math.random</text> 兜底会造出「看起来能用、其实可预测」的密钥，
        那比不加密更危险，所以这里直接拒绝。
      </view>
      </template>

      <view class="note footer">
        加密在<text class="hl">上传之前</text>完成，传输内核、断点续传、秒传都原样复用——
        它们只关心字节，不关心字节是不是密文。
      </view>
    </view>

    <!-- 关闭加密的二次确认 -->
    <view v-if="showDisable" class="mask" @tap="showDisable = false">
      <view class="sheet" @tap.stop>
        <view class="sheet-title">关闭加密</view>
        <view class="note" style="margin-top: 0">
          已经传到 NAS 上的密文<text class="hl">不会</text>变回明文——它们会一直保持
          <text class="mono">{{ ENC_SUFFIX }}</text> 的样子，直到你重新解锁后在 NAS 上处理。
          关闭之后新上传的文件就是原始内容了。
        </view>
        <view class="note">
          如果只是想暂时不让人动，用「立即锁定」就够了：锁定之后不能开始新的加密上传，
          但设置和盐都还在。
        </view>
        <view class="btnrow" style="margin-top: 12px">
          <view class="btn ghost" @tap="showDisable = false">再想想</view>
          <view class="btn" @tap="doDisable">确实要关闭</view>
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.chip-row {
  display: flex;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
}
.chip.offchip {
  opacity: 0.55;
}
.inlinetoggle {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
  font-size: 12.5px;
  color: var(--sub);
}
.errnote {
  margin-top: 12px;
  color: var(--danger);
  background: var(--danger-soft);
  border-color: var(--danger-line);
}
.kv .v.bad {
  color: var(--danger);
}

/* —— 口令强度 —— */
.strength {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 6px 10px;
  margin-top: 12px;
}
.sbar {
  grid-column: 1 / -1;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--track);
  overflow: hidden;
}
.sfill {
  height: 100%;
  border-radius: var(--r-pill);
  background: var(--muted);
  transition: width 0.25s, background 0.25s;
}
.strength.s0 .sfill,
.strength.s1 .sfill {
  background: var(--danger);
}
.strength.s2 .sfill {
  background: var(--warn);
}
.strength.s3 .sfill {
  background: var(--primary);
}
.slabel {
  font-size: 12px;
  color: var(--sub);
}
.sadvice {
  grid-column: 1 / -1;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.7;
}

.banner.ok {
  background: var(--primary-soft);
  border-color: var(--primary-line);
}
.banner.ok .t {
  color: var(--primary-dark);
}

/* —— 弹层 —— */
.mask {
  position: fixed;
  inset: 0;
  background: rgba(16, 24, 40, 0.32);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  z-index: 60;
}
.sheet {
  width: 100%;
  max-width: 420px;
  background: var(--glass-hi);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  border: 1px solid var(--glass-brd);
  border-radius: var(--r-xl);
  box-shadow: var(--sh-2);
  padding: 20px;
}
.sheet-title {
  font-size: 16px;
  font-weight: 500;
  margin-bottom: 10px;
}
.chk {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: var(--r-md);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
  font-size: 12px;
  line-height: 1.7;
  color: var(--sub);
}
.chk .tick {
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: var(--r-pill);
  border: 1px solid var(--glass-brd);
  background: #fff;
  text-align: center;
  line-height: 18px;
  font-size: 12px;
  color: #fff;
}
.chk.on .tick {
  background: var(--primary);
  border-color: var(--primary);
}
.btn.ghost.danger-ghost {
  color: var(--danger);
}
.footer {
  margin: 18px 0 4px;
  text-align: center;
  line-height: 1.8;
}
</style>
