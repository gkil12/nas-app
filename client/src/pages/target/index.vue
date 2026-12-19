<script setup lang="ts">
import { computed, ref } from 'vue';
import { onLoad, onUnload } from '@dcloudio/uni-app';
import { useSessionStore } from '../../stores/session';
import { inUploadRoots } from '../../shared/uploadFolder';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { usePickerStore } from '../../stores/picker';
import { NasError } from '../../api/errors';
import type { FsEntry, FsListResponse, FsStatResponse } from '../../api/types';
import {
  DEFAULT_NAME_TEMPLATE,
  LAYOUT_LABELS,
  NAME_PRESETS,
  TEMPLATE_VARS,
  applyTemplate,
  presetIdOfNameTemplate,
  previewPath,
  resolveFileName,
  unknownVarInTemplate,
  type LayoutRule,
  type NamePreset,
  type TargetSpec,
} from '../../shared/plan';
import { formatBytes } from '../../shared/human';

/**
 * NAS 目录选择器 —— 本产品的关键交互之一。
 *
 * 交互模型刻意对齐 iOS Files / Android SAF：
 *   **点行 = 下钻，底部按钮 = 选择当前所在目录。**
 * 不搞「点一下选中、再点一下进入」两套手势，那种设计在真机上永远有人点错。
 *
 * 页面同时承担「选目录」和「定规则」两件事，因为二者是耦合的：
 * 选了 /chunchu 之后，一万张照片是平铺还是按年按月分层，必须在这里一次问清，
 * 否则用户回到上一页才发现照片全堆在一个目录里。
 *
 * 提交前会做一次预检（可写性 + 剩余空间）。不可写的目录在列表里直接置灰，
 * 从源头避免「配好了但传不上去」。
 */
const connection = useConnectionStore();
const picker = usePickerStore();
const session = useSessionStore();
const manual = computed(() => picker.request?.uploadOnce === true);
let closed = false;
onUnload(() => { closed = true; });

const currentPath = ref('');
const listing = ref<FsListResponse | null>(null);
const loading = ref(false);
const errorText = ref('');
const statInfo = ref<FsStatResponse | null>(null);

const spec = ref<TargetSpec>({ virtual: '', rule: 'date', deviceSubdir: false });
const showRulePanel = ref(false);
/** 文件名「帮助」折叠区（变量表 + 长说明）。默认收起 —— 选预设就够日常用 */
const showNameHelp = ref(false);

const showMk = ref(false);
const mkName = ref('');
const mkBusy = ref(false);

const RULES: LayoutRule[] = ['date', 'album', 'flat', 'custom'];

/**
 * 结论行用的话，和 chip 上的标签分开写。
 * chip 要短（四个并排），结论要说清楚「最后长什么样」，所以不是一个词能顶的。
 */
const RULE_SUMMARY: Record<LayoutRule, string> = {
  date: '按拍摄时间分年、分月',
  album: '按相册分开',
  flat: '都放在这一个目录里',
  custom: '按自定义模板分',
};

onLoad(() => {
  const req = picker.request;
  const roots = switchableRoots.value;
  if (!roots.length) { errorText.value = '未分配可用目录'; return; }
  const initial = req?.initial;

  spec.value = initial
    ? { ...initial }
    : { virtual: roots[0] ?? '/', rule: 'date', deviceSubdir: false };
  namePreset.value = presetIdOfNameTemplate(spec.value.nameTemplate);

  // 初始目录必须是白名单内的，否则服务端会 403
  const start = initial?.virtual && isWithinRoots(initial.virtual) ? initial.virtual : (roots[0] ?? '/');
  void enter(start);
});

function isWithinRoots(path: string): boolean {
  return inUploadRoots(path, switchableRoots.value);
}

/** 面包屑：从根一路到当前目录，每一段都可点 */
const crumbs = computed(() => {
  const segs = currentPath.value.split('/').filter(Boolean);
  const out: { label: string; path: string }[] = [];
  let acc = '';
  for (const s of segs) {
    acc += `/${s}`;
    if (isWithinRoots(acc)) out.push({ label: s, path: acc });
  }
  return out;
});

/** 可以切换的根：多个存储根时提供切换入口，不必一路退回 */
const switchableRoots = computed(() => manual.value
  ? session.myDirs.filter(d => d.exists).map(d => d.virtual) : connection.roots);

const parentPath = computed(() => {
  const path = listing.value?.parent;
  return path && isWithinRoots(path) ? path : null;
});

const dirs = computed(() => (listing.value?.entries ?? []).filter((e) => e.type === 'dir'));
const fileCount = computed(() => (listing.value?.entries ?? []).filter((e) => e.type === 'file').length);

const spaceFree = computed(() => listing.value?.space.free ?? null);
const spaceLow = computed(() => {
  const free = spaceFree.value;
  return typeof free === 'number' && free < 2 * 1024 * 1024 * 1024;
});

/**
 * 实时路径预览。
 * 与真正上传时用的是同一个 resolveRemotePath，所以预览和落盘不会出现两套口径。
 */
const preview = computed(() =>
  previewPath(
    { ...spec.value, virtual: currentPath.value },
    { fileName: 'IMG_2049.HEIC', albumName: '相机胶卷', deviceName: '我的手机', takenAt: Date.now() },
  ),
);

const customTemplateValid = computed(
  () => spec.value.rule !== 'custom' || validTemplate((spec.value.custom ?? '').trim()),
);

/**
 * 规则结论里那条例子的展示形态。
 * 只留当前目录之下的部分：整条路径动辄六七段，把年月挤到屏幕外就白写了。
 */
const ruleSample = computed(() => {
  const root = currentPath.value.replace(/\/+$/, '');
  const full = preview.value;
  return root && full.startsWith(root + '/') ? full.slice(root.length + 1) : full;
});

// —— 文件名模板 ——

const namePreset = ref<NamePreset['id']>('date');

/**
 * 样例用一张真实存在过的图：2026-10-12 17:14 拍的、手机里叫
 * `mmexport1791350246299.jpg`。写死时间而不是 `Date.now()`，
 * 是因为这个数字直接展示给用户看，每次进来都变会让人以为模板在动。
 */
const NAME_SAMPLE = {
  fileName: 'mmexport1791350246299.jpg',
  takenAt: new Date(2026, 9, 12, 17, 14, 30).getTime(),
  albumName: '相机胶卷',
  deviceName: '我的手机',
};

const nameTemplate = computed(() => spec.value.nameTemplate ?? DEFAULT_NAME_TEMPLATE);
const nameTemplateValid = computed(() => unknownVarInTemplate(nameTemplate.value) === null);

const namePreview = computed(() => {
  try {
    return resolveFileName(spec.value, NAME_SAMPLE);
  } catch {
    return '模板不可用';
  }
});

function pickNamePreset(id: NamePreset['id']): void {
  namePreset.value = id;
  const preset = NAME_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  // 自定义从当前模板起步，而不是清空 —— 用户多半只想在默认基础上微调
  spec.value.nameTemplate = id === 'custom' ? nameTemplate.value : preset.template;
}

/** 自定义模板里有没有至少一个变量。一个都没有的话所有文件会共用同一个名字 */
const templateHasVars = computed(() => /\{\w+\}/.test(nameTemplate.value));

/** 点变量 chip = 把变量追加到文件名模板末尾，不用手抄符号 */
function appendNameVar(v: string): void {
  if (namePreset.value !== 'custom') return;
  spec.value.nameTemplate = nameTemplate.value + v;
}

/** 子目录模板同样支持点选插入 */
function appendDirVar(v: string): void {
  if (spec.value.rule !== 'custom') return;
  spec.value.custom = (spec.value.custom ?? '') + v;
}

function validTemplate(tpl: string): boolean {
  return tpl !== '' && unknownVarInTemplate(tpl) === null;
}

const canChoose = computed(
  () =>
    isWithinRoots(currentPath.value) && listing.value?.writable === true &&
    !loading.value && !mkBusy.value && statInfo.value?.type === 'dir' &&
    statInfo.value.path === currentPath.value &&
    statInfo.value?.writable === true &&
    customTemplateValid.value &&
    nameTemplateValid.value,
);

async function enter(path: string): Promise<void> {
  if (closed || loading.value || mkBusy.value || !isWithinRoots(path)) return;
  statInfo.value = null;
  listing.value = null;
  if (!connection.client) {
    errorText.value = '还没有连接 NAS';
    return;
  }
  loading.value = true;
  errorText.value = '';
  try {
    const res = await connection.client.listDir(path);
    if (!isWithinRoots(res.path)) throw new Error('此目录不在授权范围内');
    listing.value = res;
    currentPath.value = res.path;
    // 顺带拿一次可写性与空间：一次请求顶两次，切目录时的等待感减半
    statInfo.value = await connection.client.statPath(res.path);
  } catch (e) {
    listing.value = null;
    errorText.value = e instanceof NasError ? (e.hint ? `${e.message}（${e.hint}）` : e.message) : String(e);
  } finally {
    loading.value = false;
  }
}

function openRoot(root: string): void {
  void enter(root);
}

function refresh(): void {
  void enter(currentPath.value);
}

async function makeDir(): Promise<void> {
  const name = mkName.value.trim();
  if (!session.isAdmin || !name || !canChoose.value || !connection.client) return;
  if (!isWithinRoots(currentPath.value.replace(/\/$/, '') + '/' + name) || name.includes('/')) {
    uni.showToast({ title: '请输入有效的文件夹名', icon: 'none' }); return;
  }
  mkBusy.value = true;
  try {
    const res = await connection.client.mkdir(currentPath.value, name);
    mkName.value = '';
    showMk.value = false;
    uni.showToast({ title: `已建 ${res.path}`, icon: 'none' });
    mkBusy.value = false;
    await enter(res.path);
  } catch (e) {
    const msg = e instanceof NasError ? e.message : String(e);
    uni.showToast({ title: msg, icon: 'none', duration: 2600 });
  } finally {
    mkBusy.value = false;
  }
}

async function choose(): Promise<void> {
  const req = picker.request;
  if (!req || !canChoose.value || !connection.client) return;

  // 提交前再确认一次：从进入目录到点「选择」之间，权限或空间可能已经变了
  loading.value = true;
  try {
    const st = await connection.client.statPath(currentPath.value);
    statInfo.value = st;
    if (closed || picker.request !== req) return;
    if (!st.exists || st.type !== 'dir' || !st.writable || st.path !== currentPath.value || !isWithinRoots(st.path)) {
      uni.showToast({ title: '这个目录不可写，换一个', icon: 'none', duration: 2600 });
      return;
    }
  } catch (e) {
    uni.showToast({ title: e instanceof NasError ? e.message : String(e), icon: 'none', duration: 2600 });
    return;
  } finally {
    loading.value = false;
  }

  picker.complete(req.sourceId, { ...spec.value, virtual: currentPath.value });
}

function pickRoot(root: string): void {
  if (root === currentPath.value || isWithinRoots(root) === false) return;
  void enter(root);
}

function rowClass(entry: FsEntry): string {
  return entry.writable ? 'row tap' : 'row tap off';
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader :title="manual ? '选择上传文件夹' : '选个地方放'" :subtitle="picker.request?.title || ''" back />
      <view v-if="manual" class="hint">点文件夹进入，文件将直接存入选定位置。仅本次有效。</view>

      <!-- 面包屑：点任一段直接跳回去 -->
      <view class="crumbs">
        <template v-for="(c, i) in crumbs" :key="c.path">
          <text v-if="i > 0" class="slash">/</text>
          <text
            class="seg-item"
            :class="{ cur: i === crumbs.length - 1 }"
            @tap="enter(c.path)"
          >
            {{ c.label }}
          </text>
        </template>
        <text v-if="!crumbs.length" class="seg-item cur">/</text>
      </view>

      <!-- 多个存储根时给快捷切换，省得一路退回 -->
      <view v-if="switchableRoots.length > 1" class="chips rootchips">
        <view
          v-for="r in switchableRoots"
          :key="r"
          class="chip"
          :class="{ on: currentPath === r || currentPath.startsWith(r + '/') }"
          @tap="pickRoot(r)"
        >
          {{ r }}
        </view>
      </view>

      <view class="meta">
        <text>{{ currentPath || '—' }}</text>
        <text v-if="spaceFree !== null" class="free" :class="{ warn: spaceLow }">
          剩 {{ formatBytes(spaceFree) }}
        </text>
      </view>

      <view v-if="errorText" class="banner err" style="margin-bottom: 12px">
        <text class="ico">!</text>
        <view>
          <view class="t">读不到这个目录</view>
          <view class="d">{{ errorText }}</view>
          <text v-if="switchableRoots.length" class="more" @tap="enter(currentPath || switchableRoots[0])">返回并重新读取</text>
        </view>
      </view>

      <!-- 目录列表 -->
      <view v-if="listing" class="rows">
        <view v-if="parentPath" class="row tap" @tap="enter(parentPath)">
          <view class="thumb g">↑</view>
          <view class="main"><view class="n">上一级</view></view>
        </view>

        <view
          v-for="e in dirs"
          :key="e.name"
          :class="rowClass(e)"
          @tap="enter((currentPath === '/' ? '' : currentPath) + '/' + e.name)"
        >
          <view class="thumb" :class="{ g: !e.writable }">▣</view>
          <view class="main">
            <view class="n" :style="e.writable ? '' : 'color:var(--muted)'">{{ e.name }}</view>
            <view class="m">
              {{ e.writable ? '可写' : '只读' }}<text v-if="e.isSymlink"> · 符号链接</text>
            </view>
          </view>
          <text class="badge" :class="e.writable ? '' : 'g'">{{ e.writable ? '可选' : '只读' }}</text>
        </view>

        <view v-if="!dirs.length" class="empty">
          <view class="big">这里没有子目录</view>
          <view v-if="canChoose">可以直接选当前目录{{ session.isAdmin ? '，或先新建一个' : '' }}</view>
        </view>
      </view>

      <view v-else-if="loading" class="empty">读取中…</view>

      <view v-if="fileCount && !manual" class="hint">
        该目录下还有 {{ fileCount }} 个文件。文件不参与选择，落点是目录。
      </view>

      <!-- 新建文件夹：就地建，不用切回 DSM -->
      <view v-if="session.isAdmin && (canChoose || mkBusy)" class="sect">
        新建目录
        <text class="more" @tap="showMk = !showMk">{{ showMk ? '取消' : '在此处新建' }}</text>
      </view>
      <view v-if="session.isAdmin && showMk && (canChoose || mkBusy)" class="rows">
        <view class="field">
          <text class="label">名称</text>
          <input v-model="mkName" placeholder="例如：手机备份" @confirm="makeDir" />
          <text class="mksubmit" @tap="makeDir">{{ mkBusy ? '创建中' : '创建' }}</text>
        </view>
      </view>

      <!--
        放进去之后怎么分：默认就是按拍摄年月分，四个选项收进「换个方法」里。
        让人先选「按日期 / 按相册 / 平铺 / 自定义」等于先考一遍四个词，
        而九成人的答案就是默认那个；所以这里先给一句结论和一条样例路径。
      -->
      <template v-if="!manual">
      <view class="sect">
        放进去之后怎么分
        <text class="more" @tap="showRulePanel = !showRulePanel">{{ showRulePanel ? '收起' : '换个方法' }}</text>
      </view>
      <view class="rulesum">
        <view class="rulesumhead">
          {{ RULE_SUMMARY[spec.rule] }}<text class="rulesumhint">· 一般不用改</text>
        </view>
        <view class="rulesumpath">例如 {{ ruleSample }}</view>
      </view>

      <template v-if="showRulePanel">
        <view class="chips rulechips">
          <view
            v-for="r in RULES"
            :key="r"
            class="chip"
            :class="{ on: spec.rule === r }"
            @tap="spec.rule = r"
          >
            {{ LAYOUT_LABELS[r] }}
          </view>
        </view>

        <view v-if="spec.rule === 'custom'" class="rows rulebox">
          <view class="field">
            <text class="label">模板</text>
            <input v-model="spec.custom" placeholder="{yyyy}-{MM}-{dd}" />
          </view>
        </view>
        <view v-if="spec.rule === 'custom'" class="chips varrow">
          <view v-for="v in TEMPLATE_VARS" :key="v" class="chip tap" @tap="appendDirVar(v)">
            {{ v }} = {{ applyTemplate(v, {
              yyyy: '2026', MM: '10', dd: '08', HH: '14', mm: '30',
              album: '相机胶卷', device: '我的手机', name: 'IMG_2049', ext: 'HEIC',
            }) }}
          </view>
        </view>
        <view v-if="spec.rule === 'custom'" class="helpdesc">点上面的变量可追加到子目录模板末尾。</view>
        <view v-if="spec.rule === 'custom' && !customTemplateValid" class="banner err" style="margin-top: 10px">
          <text class="ico">!</text>
          <view>
            <view class="t">模板不可用</view>
            <view class="d">模板不能为空，且只能使用上面列出的变量。</view>
          </view>
        </view>

        <view class="rows rulebox">
          <view class="row">
            <view class="main">
              <view class="n">按设备再分一层</view>
              <view class="m">多台手机备份到同一个根时，靠它隔离，不会互相覆盖</view>
            </view>
            <view
              class="sw"
              :class="{ off: !spec.deviceSubdir }"
              @tap="spec.deviceSubdir = !spec.deviceSubdir"
            >
              <view class="knob" />
            </view>
          </view>
        </view>

        <view class="note typenote">
          <text>{{ LAYOUT_LABELS.date }}</text>：按拍摄时间分 {yyyy}/{MM}，最通用。<br />
          <text>{{ LAYOUT_LABELS.album }}</text>：保留相册结构，适合按相册整理的人。<br />
          <text>{{ LAYOUT_LABELS.flat }}</text>：全部放在所选目录下，不建子目录。<br />
          <text>{{ LAYOUT_LABELS.custom }}</text>：自己拼，支持日期、相册、设备等变量。
        </view>
      </template>

      <!-- 文件名：和子目录一样是「配一次、之后每次上传都按它来」的东西。
           预设四选一就够日常用；选「自定义」输入框立即出现（不再藏在展开面板里）；
           变量表和长说明收进「帮助」，默认不占地方。 -->
      <view class="sect">
        文件名
        <text class="more" @tap="showNameHelp = !showNameHelp">{{ showNameHelp ? '收起帮助' : '帮助' }}</text>
      </view>
      <view class="chips namechips">
        <view
          v-for="p in NAME_PRESETS"
          :key="p.id"
          class="chip"
          :class="{ on: namePreset === p.id }"
          @tap="pickNamePreset(p.id)"
        >
          {{ p.label }}
        </view>
      </view>

      <!-- 自定义：输入框直接顶到 chips 下面，改完立即看到实际文件名 -->
      <template v-if="namePreset === 'custom'">
        <view class="rows rulebox">
          <view class="field">
            <text class="label">文件名模板</text>
            <input v-model="spec.nameTemplate" placeholder="{yyyy}{MM}{dd}_{name}" />
          </view>
        </view>
        <view class="namebar slim">
          <text class="nameval">实际文件名：{{ namePreview }}</text>
        </view>
        <view v-if="!templateHasVars && nameTemplateValid" class="miniwarn">
          <text>模板里没有变量：每个文件都会用同一个名字，NAS 会自动在后面加序号区分。一般保留 {{ '{name}' }}，它代表手机上的原名。</text>
        </view>
      </template>
      <view v-else class="namebar">
        <text class="nameval">{{ namePreview }}</text>
      </view>

      <template v-if="showNameHelp">
        <view class="chips varrow">
          <view v-for="v in TEMPLATE_VARS" :key="v" class="chip tap" @tap="appendNameVar(v)">
            {{ v }} = {{ applyTemplate(v, {
              yyyy: '2026', MM: '10', dd: '12', HH: '17', mm: '14', ss: '30',
              album: '相机胶卷', device: '我的手机', name: 'mmexport1791350246299', ext: 'jpg',
            }) }}
          </view>
        </view>
        <view class="helpdesc">用的是「自定义」时，点上面的变量可追加到模板末尾。</view>
        <view v-if="!nameTemplateValid" class="banner err" style="margin-top: 10px">
          <text class="ico">!</text>
          <view>
            <view class="t">文件名模板不可用</view>
            <view class="d">只能使用上面列出的变量。模板里不写 {{ '{name}' }} 也没关系，扩展名会自动补上。</view>
          </view>
        </view>
        <view class="note typenote">
          <text>原名</text>指手机上的原始文件名（相册索引里的 display_name），一个字符都不改。<br />
          <text>日期</text>取的是拍摄时间，不是上传时间 —— 从别的手机拷过来的照片也能落回它拍的月份。<br />
          App 端的「选择并立即备份」拿到的只是系统临时副本，会自动回相册索引取回真名与拍摄日期。
        </view>
      </template>

      </template>
      <view v-if="statInfo && !statInfo.writable" class="banner warn" style="margin-top: 12px">
        <text class="ico">!</text>
        <view>
          <view class="t">当前目录不可写</view>
          <view class="d">容器用户对这个目录没有写权限。换一个目录，或到 DSM 里调整共享文件夹权限。</view>
        </view>
      </view>

      <view v-if="spaceLow" class="banner warn" style="margin-top: 12px">
        <text class="ico">!</text>
        <view>
          <view class="t">这个卷快满了</view>
          <view class="d">剩余 {{ formatBytes(spaceFree ?? 0) }}，先清理或换到别的卷。</view>
        </view>
      </view>
    </view>

    <!-- 悬浮操作区：实时预览 + 确认 -->
    <view class="foot panel">
      <view class="preview">
        <text class="plabel">{{ manual ? '上传到' : '文件将落到' }}</text>
        <text class="pval" :class="{ destination: manual }">{{ manual ? (listing?.path || '—') : preview }}</text>
      </view>
      <view class="btn" :class="{ disabled: !canChoose }" @tap="choose">
        {{ loading || mkBusy ? '处理中…' : canChoose ? (manual ? '上传到此文件夹' : '选择此目录') : !customTemplateValid || !nameTemplateValid ? '先修正模板' : '该目录不可写' }}
      </view>
    </view>
  </view>
</template>

<style scoped>
.rootchips {
  margin: 12px 0 0;
}
.rulechips {
  margin: 10px 0 4px;
}
/* 规则结论：一句话 + 一条真实路径，替掉原先四个待选的词 */
.rulesum {
  margin: 12px 0 0;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel, rgba(127, 127, 127, 0.06));
}
.rulesumhead {
  font-size: 14px;
  font-weight: 600;
}
.rulesumhint {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
}
/* 长路径要能整行看到尾巴（年月在最末），所以不换行、靠右溢出 */
.rulesumpath {
  margin-top: 6px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.namechips {
  margin-bottom: 2px;
}
.varrow {
  margin-top: 10px;
}
.varrow .chip {
  font-family: var(--mono);
  font-size: 11px;
}
/* 可点插入的变量 chip：虚线边框，和纯展示的 chip 区分开 */
.varrow .chip.tap {
  border-style: dashed;
  color: var(--primary);
}
/* 文件名预览：等宽 + 可换行，长名字要能完整看全，不然用户没法判断模板对不对 */
.namebar {
  margin: 8px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel, rgba(127, 127, 127, 0.06));
}
.namebar.slim {
  padding: 8px 12px;
}
.nameval {
  font-family: var(--mono);
  font-size: 12px;
  word-break: break-all;
  color: var(--primary-dark, inherit);
}
/* 模板里一个变量都没有时的软提醒（服务端 keep-both 会自动加序号，不会丢数据） */
.miniwarn {
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  line-height: 1.7;
}
.helpdesc {
  margin-top: 8px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.7;
}
.meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 14px 4px 9px;
  font-size: 12px;
  color: var(--sub);
  font-family: var(--mono);
}
.meta .free {
  flex: none;
  font-family: var(--font);
  color: var(--muted);
}
.meta .free.warn {
  color: var(--danger);
}
.hint {
  font-size: 12px;
  color: var(--muted);
  margin: 10px 4px 0;
  line-height: 1.7;
}
.mksubmit {
  font-size: 13px;
  color: var(--primary);
  flex: none;
}
.rulebox {
  margin-top: 10px;
}
.typenote {
  margin-top: 10px;
  line-height: 1.9;
}
.typenote text {
  color: var(--sub);
  font-weight: 500;
}
.ico {
  font-size: 15px;
  flex: none;
}
.panel {
  padding: 14px 16px 16px;
}
.preview {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 12px;
  font-size: 12px;
}
.plabel {
  color: var(--muted);
  flex: none;
}
.pval.destination, .rootchips .chip, .meta > text:first-child {
  white-space: normal;
  word-break: break-all;
  max-width: 100%;
}
.pval {
  flex: 1;
  min-width: 0;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--text);
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
