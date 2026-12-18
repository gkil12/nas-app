<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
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
const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;

// —— 草稿：改的时候只动它，保存时才推上去 ——
const draftTargets = ref<Record<string, RelativeTargetSpec>>({});
const draftSources = ref<FamilySources>({ ...DEFAULT_FAMILY_SOURCES });
const draftPolicy = ref<FamilyPolicy>({ ...DEFAULT_FAMILY_POLICY });
const draftCrypto = ref(false);

/** 打开哪些来源的详情。默认收起，一屏能看完 6 个来源 */
const expanded = ref<string>('');
const notice = ref('');
const flash = ref('');

const baseline = ref<string | null>(null);

const client = computed(() => session.adminClient ?? connection.client);
const rootVirtual = computed(() => session.rootVirtual || connection.roots[0] || '');

const serialize = (): string =>
  JSON.stringify({
    t: draftTargets.value,
    s: draftSources.value,
    p: draftPolicy.value,
    c: draftCrypto.value,
  });

const dirty = computed(() => baseline.value !== null && serialize() !== baseline.value);

const sources = computed(() =>
  SOURCE_META.map((m) => ({
    ...m,
    on: draftSources.value[m.id] === true,
    spec: specOf(m.id),
  })),
);

const sourceGroups = computed(() => Array.from(new Set(sources.value.map(s => s.group)), name => ({
  name,
  items: sources.value.filter(s => s.group === name),
})));
const enabledCount = computed(() => sources.value.filter(s => s.on).length);

/** 本机存着的老配置，用来决定要不要显示「把本机配置搬上去」 */
const localCount = computed(() => Object.keys(settings.localTargets).length);
const canMigrate = computed(() => session.isAdmin && !session.hasServerConfig && localCount.value > 0);

onShow(() => {
  void reload();
});

async function reload(): Promise<void> {
  await startup.run(async (isCurrent, waitedForStartup) => {
    // 启动链已经恢复配置；热进入才主动刷新，避免冷启动重复拉取或复制默认草稿。
    if (!waitedForStartup && connection.online) await session.refresh();
    if (isCurrent()) syncFromStore();
  });
}

/** 从 store 拉一份新的草稿。**有未保存的改动时不覆盖**，否则用户改一半被清掉 */
function syncFromStore(discard = false): void {
  if (dirty.value && !discard) return;
  if (discard) notice.value = '';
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
  baseline.value = serialize();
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
  baseline.value = serialize();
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
  <view class="page family-page">
    <view class="body">
      <AppHeader
        back
        title="家庭配置"
        :subtitle="session.isAdmin ? '保存后对全家生效' : '需要管理员'"
        action="⟳"
        action-label="重新读取"
        @action="reload"
      />

      <view v-if="startupWaiting || (loading && !baseline)" class="card startup-state">
        <view class="note" style="margin: 0">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取…' }}</view>
      </view>
      <view v-else-if="!session.isAdmin" class="banner warn">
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
            <view class="t">无法读取 NAS 上的家庭配置</view>
            <view class="d">
              原配置已损坏。请核对下方设置，保存后将覆盖原配置。
            </view>
          </view>
        </view>

        <view class="card overview">
          <view class="family-name">{{ session.info?.name || '我的家庭' }}</view>
          <view class="metadata">
            <text>{{ session.info?.members ?? '—' }} 位成员</text>
            <text>配置版本 v{{ session.config.version }}</text>
            <text v-if="dirty" class="badge w">未保存</text>
          </view>
          <view class="directory">
            <view class="caption">家庭根目录</view>
            <text class="path" selectable>{{ rootVirtual || '—' }}</text>
          </view>
          <view class="link-row" @tap="goDirs">分配成员存储位置<view class="arrow" /></view>
        </view>

        <view v-if="canMigrate" class="banner info" style="margin-top: 12px">
          <text class="ico">i</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">可导入本机的 {{ localCount }} 个备份位置</view>
            <view class="d">
              家人目前各自使用本机设置。导入后，全家将共用本机的备份位置和策略。
            </view>
            <view class="chip" style="margin-top: 8px" @tap="migrate">导入为家庭配置</view>
          </view>
        </view>

        <!-- ———— 来源与落点 ———— -->
        <view class="sect">
          备份内容与位置
          <text class="caption">已开启 {{ enabledCount }} / {{ sources.length }}</text>
        </view>
        <view class="caption">点按来源名称可设置子目录和文件整理方式。每位成员的文件都存入各自分配的文件夹。</view>
        <view v-for="group in sourceGroups" :key="group.name" class="rows source-group">
          <view class="group-title">{{ group.name }}</view>
          <view v-for="s in group.items" :key="s.id" class="src">
            <view class="row source-row">
              <view class="main expand-target" @tap="toggleExpand(s.id)">
                <view class="n">{{ s.name }}<view class="arrow" :class="{ expanded: expanded === s.id }" /></view>
                <view class="m">
                  <template v-if="s.on">{{ s.spec.virtual || '成员默认目录' }} · {{ LAYOUT_LABELS[s.spec.rule] }}</template>
                  <template v-else>不备份</template>
                </view>
              </view>
              <PillSwitch :model-value="s.on" @update:model-value="(v: boolean) => toggleSource(s.id, v)" />
            </view>

            <view v-if="expanded === s.id" class="detail">
              <view class="note" style="margin-top: 0">{{ s.hint }}</view>
              <view class="field">
                <text class="label">相对子目录</text>
                <input
                  :value="s.spec.virtual"
                  :placeholder="'例如：' + s.defaultDir"
                  @input="(e: any) => setSpec(s.id, { virtual: e.detail.value })"
                />
              </view>
              <view class="note" style="margin-top: 6px">
                留空则存入成员的默认文件夹。填写「照片」后，将存入该文件夹下的「照片」子目录。
              </view>

              <view class="label">文件整理方式</view>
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
                多台设备共用一个目录时，可按设备分开存放，避免同名文件冲突。
              </view>
            </view>
          </view>
        </view>

        <!-- ———— 同步策略 ———— -->
        <view class="sect">自动备份条件</view>

        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">仅在 Wi-Fi 下备份</view>
              <view class="m">关闭后可能使用移动流量</view>
            </view>
            <PillSwitch :model-value="draftPolicy.wifiOnly" @update:model-value="(v: boolean) => togglePolicy('wifiOnly', v)" />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">只在充电时自动备份</view>
              <view class="m">未接通电源时等待充电</view>
            </view>
            <PillSwitch :model-value="draftPolicy.chargingOnly" @update:model-value="(v: boolean) => togglePolicy('chargingOnly', v)" />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">只在前台同步</view>
              <view class="m">关闭后允许在后台继续同步</view>
            </view>
            <PillSwitch
              :model-value="draftPolicy.foregroundOnly"
              @update:model-value="(v: boolean) => togglePolicy('foregroundOnly', v)"
            />
          </view>
        </view>
        <view class="sect">文件管理</view>
        <view class="rows">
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
              <view class="n">同步删除 NAS 文件</view>
              <view class="m risk">开启后，在手机上删除文件也会删除 NAS 上的备份。建议保持关闭。</view>
            </view>
            <PillSwitch
              :model-value="draftPolicy.mirrorDeletes"
              @update:model-value="(v: boolean) => togglePolicy('mirrorDeletes', v)"
            />
          </view>
        </view>

        <view class="sect">上传限速</view>
        <view class="card pad">
        <view class="chips speed-options">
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
        <view class="caption speed-hint">限制备份速度可为视频通话等应用留出带宽。</view>
        </view>

        <!-- ———— 加密 ———— -->
        <view class="sect">上传加密</view>
        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">照片与文件先加密再上传</view>
              <view class="m">
                全家共用加密开关。口令仅保存在本机，不会上传到 NAS。
              </view>
            </view>
            <PillSwitch :model-value="draftCrypto" @update:model-value="(v: boolean) => (draftCrypto = v)" />
          </view>
          <view class="link-row security-link" @tap="goSecurity">设置本机加密口令<view class="arrow" /></view>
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

        <view class="note">只有管理员可以修改家庭配置。保存后，成员设备下次打开应用时会使用新设置。</view>
      </template>
    </view>

    <!-- 保存条：只在有改动时出现，平时不占地方 -->
    <view v-if="!startupWaiting && session.isAdmin && dirty" class="savebar">
      <view class="btn ghost" @tap="syncFromStore(true)">放弃改动</view>
      <view class="btn" :class="{ disabled: session.saving }" @tap="save">
        {{ session.saving ? '保存中…' : '保存家庭配置' }}
      </view>
    </view>
  </view>
</template>


<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.family-page .body { padding-bottom: calc(112px + var(--safe-b)); }
.family-page .sect, .metadata { flex-wrap: wrap; gap: 4px 12px; }
.family-page .row .n, .family-page .row .m, .family-name, .path, .banner .d {
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.family-page .row .m, .caption, .metadata {
  font-size: 13px;
  line-height: 1.55;
  color: var(--muted);
  font-weight: 400;
}
.family-page .row .risk { color: var(--notice-ink); }
.overview {
  background: linear-gradient(145deg, var(--primary-soft), var(--paper) 75%);
  padding: 16px 16px 0;
}
.family-name { font-size: 20px; font-weight: 700; }
.metadata { display: flex; align-items: center; margin-top: 4px; }
.directory { margin: 14px 0 10px; padding: 10px 12px; background: var(--paper); border-radius: 12px; }
.path { display: block; margin-top: 3px; font: 14px/1.55 monospace; }
.link-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  font-weight: 550;
  color: var(--primary-dark);
}
.security-link { padding: 0 15px; }
.source-group { margin-top: 12px; }
.group-title {
  padding: 9px 15px;
  background: var(--primary-soft);
  color: var(--primary-dark);
  font-size: 13px;
  font-weight: 650;
}
.src + .src, .detail { border-top: 1px solid var(--hair); }
.family-page .source-row { padding: 0 15px; border: 0; }
.expand-target { padding: 12px 0; }
.expand-target:active, .link-row:active { opacity: .65; }
.expand-target .n { display: flex; align-items: center; gap: 8px; }
.arrow {
  width: 7px;
  height: 7px;
  flex: none;
  margin-right: 3px;
  border: solid currentColor;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(-45deg);
}
.expand-target .arrow { color: var(--muted); transform: rotate(45deg) translateY(-2px); }
.expand-target .expanded { transform: rotate(225deg) translateY(-2px); }
.detail { padding: 2px 14px 12px; background: var(--paper); }
.detail .label { display: block; font-size: 14px; font-weight: 600; margin-bottom: 6px; }
.detail .field input { min-width: 0; box-sizing: border-box; width: 100%; }
.speed-options { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.speed-options .chip { display: flex; align-items: center; justify-content: center; padding: 0 2px; min-height: 40px; }
.speed-hint { margin-top: 10px; }
@media (max-width: 390px) {
  .speed-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .family-page .body { padding-inline: 12px; }
  .family-page .row { gap: 8px; }
}
.savebar {
  box-sizing: border-box;
  max-width: var(--content-max, 600px);
  margin: 0 auto;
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
  min-width: 0;
  padding: 10px 4px;
  font-size: 14px;
}
</style>
