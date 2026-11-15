<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import PillSwitch from '../../components/PillSwitch.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { useSessionStore } from '../../stores/session';
import { LAYOUT_LABELS, type LayoutRule } from '../../shared/plan';
import {
  DEFAULT_FAMILY_POLICY,
  DEFAULT_FAMILY_SOURCES,
  SOURCE_META,
  normalizeRelDirInput,
  type FamilyPolicy,
  type FamilySources,
  type RelativeTargetSpec,
  type SourceId,
} from '../../shared/familyConfig';

/**
 * 家庭配置（主模式）。
 *
 * 「配置上移」的落点页：**这份配置是全家共享的**，家人端零入口、全部继承。
 * 所以这一页的每一句说明都按「坐在这一页的人要对全家人负责」来写。
 *
 * ## 三条这一页必须讲清楚的事
 *
 * ① **落点填的是相对路径**。家庭配置由所有人共用，而每个人的可写位置不同
 *    （见「家庭成员 → 存储位置」）。所以这里填「照片」，爸爸那边就是
 *    `/家庭根/爸爸/照片`、孩子那边是 `/家庭根/孩子/照片`。
 *    填绝对路径会让这份共享配置只对最后配置的那个人成立。
 * ② **加密开关上移，口令不上移**。这里只是「要不要加密」这一位；
 *    口令永远只在这台手机上。服务端收到含口令的字段会直接拒收（400）。
 * ③ **改完要点保存**。配置以服务端为唯一真相，客户端只在本地留一份缓存；
 *    点了保存才真的对所有人生效。
 */

const connection = useConnectionStore();
const settings = useSettingsStore();
const session = useSessionStore();

// —— 草稿：改的时候只动它，保存时才推上去 ——
const draftTargets = ref<Record<string, RelativeTargetSpec>>({});
const draftSources = ref<FamilySources>({ ...DEFAULT_FAMILY_SOURCES });
const draftPolicy = ref<FamilyPolicy>({ ...DEFAULT_FAMILY_POLICY });
const draftCrypto = ref(false);

/** 打开哪些来源的详情。默认收起，一屏能看完 6 个来源 */
const expanded = ref<string>('');
const notice = ref('');
const flash = ref('');

let baseline = '';

const client = computed(() => session.adminClient ?? connection.client);
const rootVirtual = computed(() => session.rootVirtual || connection.roots[0] || '');

const serialize = (): string =>
  JSON.stringify({
    t: draftTargets.value,
    s: draftSources.value,
    p: draftPolicy.value,
    c: draftCrypto.value,
  });

const dirty = computed(() => serialize() !== baseline);

const sources = computed(() =>
  SOURCE_META.map((m) => ({
    ...m,
    on: draftSources.value[m.id] === true,
    spec: specOf(m.id),
  })),
);

/** 本机存着的老配置，用来决定要不要显示「把本机配置搬上去」 */
const localCount = computed(() => Object.keys(settings.localTargets).length);
const canMigrate = computed(() => session.isAdmin && !session.hasServerConfig && localCount.value > 0);

onShow(() => {
  void reload();
});

async function reload(): Promise<void> {
  if (connection.online) await session.refresh();
  syncFromStore();
}

/** 从 store 拉一份新的草稿。**有未保存的改动时不覆盖**，否则用户改一半被清掉 */
function syncFromStore(): void {
  if (baseline && dirty.value) return;
  draftSources.value = { ...session.sources };
  draftPolicy.value = { ...session.familyPolicy };
  draftCrypto.value = session.config.crypto.enabled === true;
  const t: Record<string, RelativeTargetSpec> = { ...session.relativeTargets };
  // 没配过的来源给一个「看得出意图」的建议值，而不是留空 ——
  // 留空会让第一次打开这一页的人不知道该填什么，于是干脆不填
  for (const m of SOURCE_META) {
    if (!t[m.id]) t[m.id] = { virtual: m.defaultDir, rule: 'date' };
  }
  draftTargets.value = t;
  baseline = serialize();
}

function specOf(id: SourceId | string): RelativeTargetSpec {
  return draftTargets.value[id] ?? { virtual: '', rule: 'date' };
}

function setSpec(id: string, patch: Partial<RelativeTargetSpec>): void {
  draftTargets.value = { ...draftTargets.value, [id]: { ...specOf(id), ...patch } };
}

function toggleSource(id: SourceId, v: boolean): void {
  draftSources.value = { ...draftSources.value, [id]: v };
}

function togglePolicy(key: keyof FamilyPolicy, v: boolean): void {
  draftPolicy.value = { ...draftPolicy.value, [key]: v };
}

function toggleExpand(id: string): void {
  expanded.value = expanded.value === id ? '' : id;
}

const RULES: LayoutRule[] = ['date', 'album', 'flat'];

/** 保存前的本地校验。服务端只保证结构合法，路径语义得在这儿先挡一道 */
function validate(): string {
  const bad: string[] = [];
  for (const m of SOURCE_META) {
    if (draftSources.value[m.id] !== true) continue;
    const spec = specOf(m.id);
    const n = normalizeRelDirInput(spec.virtual ?? '');
    if (!n.ok) bad.push(`${m.name}的存入位置：${n.reason}`);
  }
  if (bad.length) return bad.join('；');

  // 加密要真能跑起来，得这台手机上已经设过口令。
  // 否则「开了加密」这个开关传出去，家人端却拿不到口令 ——
  // 结果是一半明文一半密文地传上去，而谁都看不出来。
  if (draftCrypto.value && !settings.cryptoPrefs.salt) {
    return '要开启加密，需要先在「我的 → 上传加密」里为一台设备设好口令。口令只留本机，不会上传。';
  }
  return '';
}

async function save(): Promise<void> {
  const problem = validate();
  if (problem) {
    notice.value = problem;
    return;
  }
  notice.value = '';
  const ok = await session.saveConfig({
    targets: draftTargets.value,
    policy: draftPolicy.value,
    sources: draftSources.value,
    crypto: { enabled: draftCrypto.value },
  });
  if (!ok) {
    notice.value = session.error || '保存失败';
    return;
  }
  baseline = serialize();
  syncFromStore();
  flash.value = `已保存，家庭里所有设备下次打开就会按新的来`;
}

/** D5：把**本机**既有的落点/策略抬成家庭配置。服务端已有内容时不覆盖 */
async function migrate(): Promise<void> {
  notice.value = '';
  const r = await session.migrateLocal();
  if (!r.ok) {
    notice.value = session.error || '搬迁失败';
    return;
  }
  if (r.dropped.length) {
    notice.value = `有 ${r.dropped.length} 个本机落点不在家庭根目录里，没有搬上去：${r.dropped
      .map((d) => d.sourceId)
      .join('、')}`;
  }
  syncFromStore();
  flash.value = '已把本机的落点与策略搬上服务端';
}

function goSecurity(): void {
  uni.navigateTo({ url: '/pages/security/index' });
}

function goMembers(): void {
  uni.navigateTo({ url: '/pages/members/index' });
}

function goDirs(): void {
  // 成员列表里逐个人配；这里给一个直达入口省一次点击
  goMembers();
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        back
        title="家庭配置"
        :subtitle="session.isAdmin ? '全家共用这一份' : '需要管理员'"
        action="⟳"
        action-label="重新读取"
        @action="reload"
      />

      <view v-if="!session.isAdmin" class="banner warn">
        <text class="ico">!</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">需要管理员身份</view>
          <view class="d">家庭配置决定所有家人的备份位置，只有管理员能改。</view>
        </view>
      </view>

      <template v-else>
        <view v-if="session.config.broken" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">服务端的家庭配置读不出来</view>
            <view class="d">
              服务端存着的那份 JSON 坏了。它没有被默认值悄悄替换——那会让「配置被写坏」
              表现成「设置莫名其妙的回出厂」。在这里点一次保存就会重写一份修好它。
            </view>
          </view>
        </view>

        <view class="card">
          <view class="kv"><text class="k">家庭</text><text class="v">{{ session.info?.name ?? '我的家庭' }}</text></view>
          <view class="kv"><text class="k">成员</text><text class="v">{{ session.info?.members ?? '—' }} 位</text></view>
          <view class="kv"><text class="k">家庭根目录</text><text class="v mono">{{ rootVirtual || '—' }}</text></view>
          <view class="kv">
            <text class="k">配置版本</text>
            <text class="v">v{{ session.config.version }}<text v-if="dirty" class="badge w">有未保存改动</text></text>
          </view>
        </view>

        <view v-if="canMigrate" class="banner info" style="margin-top: 12px">
          <text class="ico">i</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">本机有 {{ localCount }} 条落点还没搬上来</view>
            <view class="d">
              服务端还没有家庭配置，家人端现在用的还是各自手机上的老设置。
              把本机的搬上来，全家就有了统一的一份。
            </view>
            <view class="chip" style="margin-top: 8px" @tap="migrate">把本机配置搬上去</view>
          </view>
        </view>

        <!-- ———— 来源与落点 ———— -->
        <view class="sect">
          备份哪些 · 存到哪儿
          <text class="sub2">相对家庭根目录</text>
        </view>

        <view class="rows">
          <view v-for="s in sources" :key="s.id" class="src">
            <view class="row tap" @tap="toggleExpand(s.id)">
              <view class="main">
                <view class="n">
                  {{ s.name }}
                  <text class="badge">{{ s.group }}</text>
                </view>
                <view class="m">
                  <template v-if="s.on">存入 {{ s.spec.virtual || '（默认目录）' }} · {{ LAYOUT_LABELS[s.spec.rule] }}</template>
                  <template v-else>不备份</template>
                </view>
              </view>
              <PillSwitch :model-value="s.on" @update:model-value="(v: boolean) => toggleSource(s.id, v)" />
            </view>

            <view v-if="expanded === s.id" class="detail">
              <view class="note" style="margin-top: 0">{{ s.hint }}</view>
              <view class="field">
                <text class="label">存入的位置</text>
                <input
                  :value="s.spec.virtual"
                  placeholder="例如：照片"
                  @input="(e: any) => setSpec(s.id, { virtual: e.detail.value })"
                />
              </view>
              <view class="note" style="margin-top: 6px">
                填相对路径（可以留空表示直接放在每个人的默认位置）。
                每个家人实际落到「他的默认文件夹 + 这里填的路径」。
              </view>

              <text class="label" style="margin-top: 12px">再往下分层</text>
              <view class="chips">
                <view
                  v-for="r in RULES"
                  :key="r"
                  class="chip"
                  :class="{ on: s.spec.rule === r }"
                  @tap="setSpec(s.id, { rule: r })"
                >
                  {{ LAYOUT_LABELS[r] }}
                </view>
              </view>
              <view class="note" style="margin-top: 8px">
                <template v-if="s.spec.rule === 'date'">按拍摄年月分成 2026 / 10 两层，几年后最好找。</template>
                <template v-else-if="s.spec.rule === 'album'">按手机上的相册名分文件夹，保留你原来的整理。</template>
                <template v-else>全部放在同一个文件夹里，不分子目录。</template>
              </view>

              <view class="chips" style="margin-top: 10px">
                <view
                  class="chip"
                  :class="{ on: s.spec.deviceSubdir === true }"
                  @tap="setSpec(s.id, { deviceSubdir: s.spec.deviceSubdir !== true })"
                >
                  {{ s.spec.deviceSubdir === true ? '已按手机分文件夹' : '按手机分文件夹' }}
                </view>
              </view>
              <view class="note" style="margin-top: 6px">
                家里有几台手机都备份到这里时打开，先按设备分成一层，避免同名文件互相覆盖。
              </view>
            </view>
          </view>
        </view>

        <!-- ———— 同步策略 ———— -->
        <view class="sect">什么时候传</view>

        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">只在 WiFi 下自动备份</view>
              <view class="m">关掉会用手机流量，家里老人不一定留意得到</view>
            </view>
            <PillSwitch :model-value="draftPolicy.wifiOnly" @update:model-value="(v: boolean) => togglePolicy('wifiOnly', v)" />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">只在充电时自动备份</view>
              <view class="m">更省电，代价是白天可能一直没开始</view>
            </view>
            <PillSwitch :model-value="draftPolicy.chargingOnly" @update:model-value="(v: boolean) => togglePolicy('chargingOnly', v)" />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">只在前台同步</view>
              <view class="m">省电但慢；关掉则后台也能继续</view>
            </view>
            <PillSwitch
              :model-value="draftPolicy.foregroundOnly"
              @update:model-value="(v: boolean) => togglePolicy('foregroundOnly', v)"
            />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">保留手机上的相册结构</view>
              <view class="m">NAS 上与手机上看到的文件夹一致</view>
            </view>
            <PillSwitch
              :model-value="draftPolicy.keepAlbumStructure"
              @update:model-value="(v: boolean) => togglePolicy('keepAlbumStructure', v)"
            />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">手机删除时也删 NAS</view>
              <view class="m">默认关闭。本产品是「归档」不是「镜像」——手滑删了不该连带删备份</view>
            </view>
            <PillSwitch
              :model-value="draftPolicy.mirrorDeletes"
              @update:model-value="(v: boolean) => togglePolicy('mirrorDeletes', v)"
            />
          </view>
        </view>

        <text class="label" style="margin-top: 14px">上传限速</text>
        <view class="chips">
          <view
            v-for="opt in [
              { v: 0, t: '不限速' },
              { v: 2048, t: '2 Mbps' },
              { v: 5120, t: '5 Mbps' },
              { v: 10240, t: '10 Mbps' },
            ]"
            :key="opt.v"
            class="chip"
            :class="{ on: draftPolicy.uploadLimitKbps === opt.v }"
            @tap="draftPolicy = { ...draftPolicy, uploadLimitKbps: opt.v }"
          >
            {{ opt.t }}
          </view>
        </view>
        <view class="note">
          备份把上行带宽吃满时，家里看视频会卡。限速能让备份「让一让」，慢一点但不断网。
        </view>

        <!-- ———— 加密 ———— -->
        <view class="sect">上传加密</view>
        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">照片与文件先加密再上传</view>
              <view class="m">
                加密在手机本地完成，<text class="hl">口令只留在这台手机上</text>，绝不上传 ——
                否则服务端能解密，加密就没有意义了。
              </view>
            </view>
            <PillSwitch :model-value="draftCrypto" @update:model-value="(v: boolean) => (draftCrypto = v)" />
          </view>
        </view>
        <view class="note">
          这里只是「要不要加密」这一位。真正设口令请到「我的 → 上传加密」。
          <text class="lnk" @tap="goSecurity">去设置口令</text>
        </view>

        <view class="chips" style="margin-top: 18px">
          <view class="chip" @tap="goDirs">给成员分存储位置</view>
        </view>

        <view v-if="notice" class="banner err" style="margin-top: 14px">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">还不能保存</view>
            <view class="d">{{ notice }}</view>
          </view>
        </view>

        <view v-if="flash" class="banner ok" style="margin-top: 14px">
          <text class="ico">✓</text>
          <view style="flex: 1; min-width: 0"><view class="d">{{ flash }}</view></view>
        </view>

        <view class="note" style="margin-top: 16px">
          家人的手机上看不到这一页，也改不了这里的任何一项 —— 他们只有「备份」和「我的」。
        </view>
      </template>
    </view>

    <!-- 保存条：只在有改动时出现，平时不占地方 -->
    <view v-if="session.isAdmin && dirty" class="savebar">
      <view class="btn ghost" @tap="syncFromStore">放弃改动</view>
      <view class="btn" :class="{ disabled: session.saving }" @tap="save">
        {{ session.saving ? '保存中…' : '保存并全家生效' }}
      </view>
    </view>
  </view>
</template>


<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.src + .src {
  margin-top: 8px;
}
.src .row {
  border-radius: var(--r-lg);
}
.detail {
  padding: 4px 14px 14px;
  border-top: 1px dashed var(--hair);
}
.sub2 {
  float: right;
  font-size: 11.5px;
  color: var(--muted);
  font-weight: 400;
}
.lnk {
  color: var(--primary);
}
.savebar {
  position: fixed;
  left: 12px;
  right: 12px;
  bottom: calc(12px + var(--safe-b));
  display: flex;
  gap: 10px;
  padding: 10px;
  border-radius: var(--r-xl);
  background: var(--glass-hi);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  border: 1px solid var(--glass-brd);
  box-shadow: var(--sh-2);
  z-index: 40;
}
.savebar .btn {
  flex: 1;
}
</style>
