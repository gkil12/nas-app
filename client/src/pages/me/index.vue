<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import PillSwitch from '../../components/PillSwitch.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { useAppearanceStore } from '../../stores/appearance';
import { useSessionStore } from '../../stores/session';
import { describeProbe } from '../../core/connection';
import { formatBytes, formatCount, formatRelative } from '../../shared/human';
import { maskUrl } from '../../shared/mask';
import { clearDiagErrors, diagErrors, probeEnv, type DiagError, type EnvProbe } from '../../shared/diag';
import type { PerfMode } from '../../shared/perf';
import type { ConflictPolicy, DedupMode, ServerSettings, TrashItem } from '../../api/types';

/**
 * 我的 —— 设置、诊断、数据管理都在这里。
 *
 * 三条排序原则：
 *   ① **连接信息在最上面**，因为这个 App 九成的故障都是「连不上」，
 *      一眼能看到「现在走内网还是公网、延迟多少」比什么都重要；
 *   ② **策略类开关集中在中段**，它们不常改，但改的时候往往要连着改好几个；
 *   ③ **诊断信息放最后且默认收起**，正常用户永远不需要看，出问题时它是唯一线索。
 */
const connection = useConnectionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();
const appearance = useAppearanceStore();
const session = useSessionStore();

/**
 * 外观三档。
 * 「自动」是默认：低端机上默认「完整效果」等于默认掉帧，
 * 而用户并不知道可以去哪里关掉它 —— 所以默认值必须站在「先能流畅滚动」这一边。
 */
const perfOptions: { value: PerfMode; label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: 'full', label: '完整' },
  { value: 'simplified', label: '简化' },
];

/**
 * 上传限速预设（kbps）。0 = 不限速。
 * 用预设而不是让用户填数字：小白不知道「上行带宽」是多少 kbps，
 * 给他「别抢光家里网」的几个档位就够了。
 */
const limitOptions: { value: number; label: string }[] = [
  { value: 0, label: '不限' },
  { value: 2048, label: '2 Mbps' },
  { value: 5120, label: '5 Mbps' },
  { value: 10240, label: '10 Mbps' },
];

const server = ref<ServerSettings | null>(null);
const showDiag = ref(false);
const probing = ref(false);

/**
 * 诊断区要显示的「环境事实」与最近异常。
 *
 * 为什么非要有这一块：这一轮「上传卡在 0%」排查了两轮才定位到真因
 * （App 端没有 `AbortController`，而它被 `new` 在 try 之外 → 任务永久停在
 * 「准备开始」，不报错、不失败、不动）。中途我还两次被别的方向带偏。
 * 根子在于 **release 包没有控制台** —— 用户能提供的只有一张截图，
 * 而截图里既看不到环境事实，也看不到那条被吞掉的异常。
 *
 * 所以把两件事搬到界面上：环境有什么、最近有什么异常。
 * 另外给一个「复制诊断信息」，这样下次用户可以直接把文本发过来，不必截图。
 */
const envProbe = ref<EnvProbe>(probeEnv());
const recentErrors = ref<DiagError[]>([]);

function refreshDiag(): void {
  envProbe.value = probeEnv();
  recentErrors.value = diagErrors();
}

function clearDiag(): void {
  clearDiagErrors();
  refreshDiag();
}

function toggleDiag(): void {
  showDiag.value = !showDiag.value;
  // 展开的那一刻才去取，避免把探测结果当成一个「几分钟前的快照」来读
  if (showDiag.value) refreshDiag();
}

function diagReport(): string {
  const e = envProbe.value;
  const lines = [
    'NAS 同步 · 诊断',
    `运行平台: ${settings.platformName}`,
    `请求适配器: ${settings.isApp ? 'uni.request' : 'fetch'}`,
    `连接状态: ${connection.status}`,
    `原生 AbortController: ${e.abortController ? '有' : '无'}`,
    `已启用内置 AbortController: ${e.abortPolyfilled ? '是' : '否'}`,
    `crypto.getRandomValues: ${e.randomValues ? '有' : '无'}`,
    `crypto.subtle: ${e.subtle ? '有' : '无'}`,
    `UA: ${e.userAgent}`,
  ];
  if (connection.lastError) {
    lines.push(
      `最近错误: ${connection.lastError.code} · ${connection.lastError.kind}` +
        `${connection.lastError.retryable ? '（可重试）' : '（不可重试）'}`,
    );
  }
  lines.push(`未捕获异常: ${recentErrors.value.length} 条`);
  for (const item of recentErrors.value) {
    lines.push(`  · [${item.source}] ${item.message}`);
  }
  return lines.join('\n');
}

function copyDiag(): void {
  refreshDiag();
  uni.setClipboardData({ data: diagReport() });
}

onShow(() => {
  void refresh();
  void loadTrash();
  refreshDiag();
});

async function refresh(): Promise<void> {
  if (!connection.client) return;
  server.value = await connection.client.getSettings().catch(() => null);
}

const profile = computed(() => settings.profile);

/** 令牌只露头尾。截图发给别人时不会连带把令牌一起泄出去 */
const maskedToken = computed(() => {
  const t = profile.value?.token ?? '';
  if (!t) return '未填写';
  if (t.length <= 10) return `${t.slice(0, 2)}${'•'.repeat(Math.max(0, t.length - 2))}`;
  return `${t.slice(0, 4)}${'•'.repeat(8)}${t.slice(-4)}`;
});

const lanText = computed(() => describeProbe(connection.lanProbe));
const wanText = computed(() => describeProbe(connection.wanProbe));

/** 地址默认打码，点「显示完整地址」才还原。防肩窥 / 防截图泄出内网 IP 与端口 */
const showAddr = ref(false);

const activeUrlText = computed(() => {
  const v = connection.activeUrl;
  if (!v) return '—';
  return showAddr.value ? v : maskUrl(v);
});

const lanUrlText = computed(() => {
  const v = profile.value?.lanUrl;
  if (!v) return '未填写';
  return showAddr.value ? v : maskUrl(v);
});

const wanUrlText = computed(() => {
  const v = profile.value?.wanUrl;
  if (!v) return '未填写';
  return showAddr.value ? v : maskUrl(v);
});

function toggleAddr(): void {
  showAddr.value = !showAddr.value;
}

const statusTone = computed(() => {
  if (connection.online) return 'ok';
  if (connection.status === 'error') return 'err';
  return 'warn';
});

const CONFLICT_LABELS: Record<ConflictPolicy, string> = {
  'keep-both': '保留两份',
  overwrite: '覆盖旧文件',
  skip: '跳过不传',
};

const CONFLICT_HINTS: Record<ConflictPolicy, string> = {
  'keep-both': '同名时给新文件加后缀，两份都留着。最安全，也是默认。',
  overwrite: '同名时用手机上的版本替换 NAS 上的。适合「手机是唯一真相」的用法。',
  skip: '同名就不传。省时间，但 NAS 上的旧版本会一直留着。',
};

/**
 * 重复内容的处理方式。
 *
 * 刻意与上面的「同名文件怎么办」分成两组，而不是并成一个下拉框 ——
 * 它们是两条正交的规则，最常见的处境恰好同时踩中两边：
 * 换机重导时文件名会撞（都是 IMG_0001.jpg，属于同名冲突），
 * 内容却确实是同一批（属于重复内容）。撞名该让路，同内容不该存第二份。
 */
const DEDUP_LABELS: Record<DedupMode, string> = {
  content: '只留一份',
  link: '硬链接保留',
  off: '不去重',
};

const DEDUP_HINTS: Record<DedupMode, string> = {
  content:
    'NAS 上已经有同样内容的文件时，这一个就不存了，直接跳过。盘上永远只有一份，最省空间。' +
    '代价是你选的目录里不会出现它（会告诉你它在哪里）。',
  link:
    '仍然在你选的目录里放一份，但和已有那份共用同一块磁盘空间（硬链接），不额外占容量。' +
    '适合要求每个归档目录都完整、能独立翻看的情况。',
  off: '不比对内容，照传。只有上面那条同名冲突策略起作用。',
};

const pendingCount = computed(() => tasks.stats.pending + tasks.stats.running);

// —— NAS 回收站 ——
//
// 放在「本地数据」之后，因为它管的是 NAS 上的东西，不是手机上的。
// 恢复与永久删除的确认强度刻意不同：恢复是往回捞，点错了再删一次就行；
// 永久删除不可逆，必须二次确认，并把「多少个、多大」摆到用户眼前。

const trashItems = ref<TrashItem[]>([]);
const trashMeta = ref<{ count: number; totalBytes: number; retentionDays: number } | null>(null);
const showTrash = ref(false);
const trashBusy = ref(false);
/** 有内容时第一次自动展开一次，之后尊重用户手动收起的选择 */
const trashAutoShown = ref(false);

/** 老服务端没有这个字段，按 falsy 处理 → 不显示回收站区块 */
const trashSupported = computed(() => connection.ping?.features.trash === true);

async function loadTrash(): Promise<void> {
  if (!connection.client || !trashSupported.value) return;
  try {
    const r = await connection.client.listTrash();
    trashItems.value = r.items;
    trashMeta.value = { count: r.count, totalBytes: r.totalBytes, retentionDays: r.retentionDays };
    if (!trashAutoShown.value && r.count > 0) {
      showTrash.value = true;
      trashAutoShown.value = true;
    }
  } catch {
    trashItems.value = [];
  }
}

/** 距自动清理还有几天。向上取整：剩不到一天也显示 1，显示 0 会被误读成「已过期」 */
function daysLeft(purgeAt: number): number {
  return Math.max(0, Math.ceil((purgeAt - Date.now()) / 86400_000));
}

function toggleTrash(): void {
  showTrash.value = !showTrash.value;
  if (showTrash.value) void loadTrash();
}

async function restoreItem(id: string): Promise<void> {
  const client = connection.client;
  if (!client || trashBusy.value) return;
  trashBusy.value = true;
  try {
    const r = await client.restoreTrash([id]);
    const hit = r.restored[0];
    if (!hit) {
      uni.showToast({ title: r.failed[0]?.message ?? '恢复失败', icon: 'none', duration: 3000 });
      return;
    }
    // 原位被占用时会改名恢复（a.jpg → a (1).jpg）。这必须告诉用户，
    // 否则他会去原目录找，然后以为「恢复了个寂寞」
    uni.showToast({
      title: hit.renamed ? `原位置被占用，已存为 ${hit.path.split('/').pop()}` : '已恢复到原位置',
      icon: 'none',
      duration: hit.renamed ? 3200 : 2000,
    });
    await loadTrash();
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2600 });
  } finally {
    trashBusy.value = false;
  }
}

function purgeItem(item: TrashItem): void {
  const client = connection.client;
  if (!client) return;
  uni.showModal({
    title: '永久删除',
    content: `「${item.name}」会被永久删除，无法恢复。`,
    confirmText: '永久删除',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void (async () => {
        try {
          await client.purgeTrashItem(item.id);
          await loadTrash();
          uni.showToast({ title: '已永久删除', icon: 'none' });
        } catch (e) {
          uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' });
        }
      })();
    },
  });
}

function emptyTrash(): void {
  const client = connection.client;
  const n = trashMeta.value?.count ?? 0;
  if (!client || !n) return;
  uni.showModal({
    title: '清空回收站',
    content: `${n} 个文件（${formatBytes(trashMeta.value?.totalBytes ?? 0)}）会被永久删除，无法恢复。`,
    confirmText: '清空',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      void (async () => {
        try {
          const res = await client.emptyTrash();
          await loadTrash();
          uni.showToast({ title: `已永久删除 ${res.purged} 个文件`, icon: 'none' });
        } catch (e) {
          uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' });
        }
      })();
    },
  });
}

async function reprobe(): Promise<void> {
  if (probing.value) return;
  probing.value = true;
  try {
    const ok = await connection.connect();
    await refresh();
    uni.showToast({ title: ok ? '连接正常' : connection.message, icon: 'none', duration: 2400 });
  } finally {
    probing.value = false;
  }
}

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function openFamilyConfig(): void {
  uni.navigateTo({ url: '/pages/family-config/index' });
}

// —— 主模式进出（方案 2.3 / 2.4）——
//
// 「切换管理员」是副模式里唯一一个通向管理界面的口子，刻意做得**极不显眼**
// （灰字、无图标、在页面最底部）。理由：家人根本看不到也不需要它，
// 而管理员知道它在哪儿。密码错了就是错了 —— 服务端有连续失败限速兜底。
const showPwd = ref(false);
const pwd = ref('');
const pwdError = ref('');
const pwdBusy = ref(false);

function openAdmin(): void {
  pwd.value = '';
  pwdError.value = '';
  showPwd.value = true;
}

async function submitPwd(): Promise<void> {
  if (!pwd.value) return;
  pwdBusy.value = true;
  pwdError.value = '';
  try {
    const ok = await session.unlock(pwd.value);
    if (!ok) {
      pwdError.value = session.error || '密码不对';
      return;
    }
    showPwd.value = false;
    pwd.value = '';
    uni.showToast({ title: '已进入管理员模式', icon: 'none' });
  } finally {
    pwdBusy.value = false;
  }
}

function exitAdmin(): void {
  uni.showModal({
    title: '退出管理员模式',
    content: '退出后会回到家人的界面，并把这个管理会话在 NAS 上吊销。下次进来要重新输密码。',
    confirmText: '退出',
    success: (r) => {
      if (!r.confirm) return;
      void session.lock().then(() => uni.showToast({ title: '已退出', icon: 'none' }));
    },
  });
}

function openStats(): void {
  uni.navigateTo({ url: '/pages/stats/index' });
}

function openBrowse(): void {
  uni.navigateTo({ url: '/pages/browse/index' });
}

function openDevices(): void {
  uni.navigateTo({ url: '/pages/devices/index' });
}

function openMembers(): void {
  uni.navigateTo({ url: '/pages/members/index' });
}

function openSecurity(): void {
  uni.navigateTo({ url: '/pages/security/index' });
}

function openContacts(): void {
  uni.navigateTo({ url: '/pages/contacts/index' });
}

function openDuplicates(): void {
  uni.navigateTo({ url: '/pages/duplicates/index' });
}

/**
 * 功能入口。做成一行行而不是大色块磁贴：
 * 这一页的信息密度已经很高，五个彩色方块会把「连接状态」这个最重要的信息压下去。
 */
/**
 * 二级页入口。
 *
 * 「家庭配置」只在主模式出现：那一页决定**全家**的落点与策略，
 * 家人端不该有入口。做成 computed 而不是在模板里 v-if，
 * 是为了让「哪一页在什么模式下可达」只有一处定义 —— 否则迟早出现
 * 「pages.json 注册了、入口忘了加 v-if」这种只能在改 URL 时才发现的漏。
 */
const ALL_ENTRIES = [
  { key: 'members', group: 'family', icon: '☺', label: '家庭成员', hint: '每位家人能写 NAS 上的哪个文件夹', go: openMembers, adminOnly: true },
  { key: 'devices', group: 'family', icon: '⛨', label: '设备与令牌', hint: '管理哪些手机能连你的 NAS', go: openDevices, adminOnly: true },
  { key: 'family', group: 'family', icon: '⌂', label: '家庭配置', hint: '全家备份到哪、什么时候传', go: openFamilyConfig, adminOnly: true },
  { key: 'stats', group: 'transfer', icon: '◔', label: '统计', hint: '存了多少、都是什么、哪台设备传的', go: openStats, adminOnly: true },
  // 「浏览归档」副模式**保留**：看自己在 NAS 上的东西是方案 2.1 明确给家人的能力
  { key: 'browse', group: 'transfer', icon: '⌕', label: '浏览归档', hint: '在 NAS 上按名字或类型找文件', go: openBrowse, adminOnly: false },
  { key: 'duplicates', group: 'transfer', icon: '⧉', label: '重复文件清理', hint: '找出盘上内容相同的多份，只留一份', go: openDuplicates, adminOnly: true },
  { key: 'contacts', group: 'transfer', icon: '☎', label: '通讯录备份', hint: '导出成 vCard 存到 NAS', go: openContacts, adminOnly: true },
  { key: 'security', group: 'security', icon: '⌘', label: '安全与加密', hint: '上传前先在手机上加密', go: openSecurity, adminOnly: true },
];

/**
 * 组的显示顺序。写成数组而不是「按 group 值排序」：顺序是设计决定，不是字典序。
 *
 * （`system` 这一组暂时没有二级页入口 —— 系统类的东西（诊断、外观、连接设置）
 * 就在这一页上，是折叠区块而不是独立页面。留着它是为了让分组表本身就是
 * 「这一页有哪些东西」的完整清单，而不是等到新加一个系统页时再想起来补。）
 */
const GROUP_ORDER = ['family', 'transfer', 'security', 'system'] as const;
type EntryGroup = (typeof GROUP_ORDER)[number];
const GROUP_LABEL: Record<EntryGroup, string> = {
  family: '家庭',
  transfer: '传输与数据',
  security: '安全',
  system: '系统',
};

/**
 * 主模式按 4 组分列；副模式只剩下「浏览归档」一项，再分组只会多出一堆空标题。
 *
 * `adminOnly` 与分组都写在数据里、而不是散在模板的 `v-if` 上：
 * 这样「哪一页对哪个模式可见」「它属于哪一组」各自只有一处定义，
 * 而 §4.3 那张移除清单可以被逐条对照着核。
 */
const ENTRY_GROUPS = computed(() => {
  const visible = ALL_ENTRIES.filter((e) => session.isAdmin || !e.adminOnly);
  if (!session.isAdmin) {
    return [{ key: 'all', label: '更多功能', items: visible }];
  }
  return GROUP_ORDER.map((g) => ({
    key: g as string,
    label: GROUP_LABEL[g],
    items: visible.filter((e) => e.group === g),
  })).filter((g) => g.items.length > 0);
});

async function setConflict(p: ConflictPolicy): Promise<void> {
  if (!connection.client || server.value?.conflictPolicy === p) return;
  try {
    await connection.client.setConflictPolicy(p);
    if (server.value) server.value = { ...server.value, conflictPolicy: p };
    uni.showToast({ title: `服务端已改为「${CONFLICT_LABELS[p]}」`, icon: 'none' });
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2600 });
  }
}

async function setDedup(m: DedupMode): Promise<void> {
  if (!connection.client || (server.value?.dedupMode ?? 'content') === m) return;
  try {
    await connection.client.setDedupMode(m);
    if (server.value) server.value = { ...server.value, dedupMode: m };
    uni.showToast({ title: `服务端已改为「${DEDUP_LABELS[m]}」`, icon: 'none' });
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2600 });
  }
}

function resetLedger(): void {
  uni.showModal({
    title: '清空本地账本',
    content:
      '账本记着「哪些内容已经传过、指纹是多少」。清空后不会删除 NAS 上的任何文件，' +
      '但下次同步会重新算一遍指纹，也无法再靠账本跳过——秒传仍然有效，服务端会认出来。',
    confirmText: '清空',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      settings.resetLedger();
      uni.showToast({ title: '账本已清空', icon: 'none' });
    },
  });
}

function clearPending(): void {
  const n = pendingCount.value;
  if (!n) return;
  uni.showModal({
    title: '放弃未完成的任务',
    content:
      `${n} 个任务的本地记录会被移除。已经传上去的分片仍留在 NAS 上，` +
      '下次同步同一份内容时，服务端会从这些分片继续。',
    confirmText: '放弃',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (!r.confirm) return;
      for (const t of tasks.tasks) {
        if (t.state === 'pending' || t.state === 'running') tasks.cancel(t.id);
      }
      tasks.clearFinished();
      tasks.persistPending();
      uni.showToast({ title: `已放弃 ${n} 个任务`, icon: 'none' });
    },
  });
}

function openQueue(): void {
  uni.reLaunch({ url: '/pages/queue/index' });
}

// —— 高级设置折叠 ——
//
// 小白上手只需要「连接 + 自动同步条件 + 上传限速」三样。
// 同名冲突、内容去重、账本、外观这些「不改也能正常用」的选项默认收起，
// 避免第一次打开「我的」页就被一整屏开关劝退。
const showAdvanced = ref(false);

function toggleAdvanced(): void {
  showAdvanced.value = !showAdvanced.value;
}

// —— 小白化折叠 ——
//
// 连接详情（地址 / 链路 / 令牌 / 设备标识）与服务器能力（分片、根目录、功能项）
// 对小白都是噪音：他只想看到「连没连上」。这些默认收起，出问题时再展开。

/** 连接详情折叠：默认收起 */
const showConnDetail = ref(false);

/** 服务器能力折叠：默认收起 */
const showServerInfo = ref(false);
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="我的"
        :subtitle="settings.isApp ? 'App 端' : '网页端'"
        action="⟳"
        action-label="刷新"
        @action="reprobe"
      />

      <!-- ① 连接 -->
      <view class="sect">
        NAS 连接
        <view class="sect-actions">
          <text class="more" @tap="showConnDetail = !showConnDetail">
            {{ showConnDetail ? '收起详情' : '详情' }}
          </text>
          <text v-if="session.isAdmin" class="more" @tap="openConnect">连接设置</text>
        </view>
      </view>

      <view class="banner" :class="statusTone">
        <text class="ico">{{ connection.online ? '✓' : '!' }}</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">{{ connection.online ? '已连接' : '未连接' }}</view>
          <view class="d">{{ connection.message || '还没有配置 NAS 地址' }}</view>
        </view>
      </view>

      <template v-if="showConnDetail">
      <view class="rows" style="margin-top: 12px">
        <view class="kv-row">
          <text class="k">当前地址</text>
          <text class="v">{{ activeUrlText }}</text>
        </view>
        <view class="kv-row">
          <text class="k">链路</text>
          <text class="v">
            {{ connection.online ? `${connection.modeLabel} · ${connection.latencyMs} ms` : '—' }}
          </text>
        </view>
        <view class="kv-row">
          <text class="k">内网地址</text>
          <text class="v" :class="lanText.tone === 'bad' ? 'bad' : ''">
            {{ lanUrlText }} · {{ lanText.text }}
          </text>
        </view>
        <view class="kv-row">
          <text class="k">公网地址</text>
          <text class="v" :class="wanText.tone === 'bad' ? 'bad' : ''">
            {{ wanUrlText }} · {{ wanText.text }}
          </text>
        </view>
        <view class="addr-toggle" @tap="toggleAddr">
          <text>{{ showAddr ? '隐藏完整地址' : '显示完整地址' }}</text>
        </view>
        <view class="kv-row">
          <text class="k">设备令牌</text>
          <text class="v mono">{{ maskedToken }}</text>
        </view>
        <view class="kv-row">
          <text class="k">设备标识</text>
          <text class="v mono">{{ settings.deviceId || '—' }}</text>
        </view>
      </view>

      <view class="note" style="margin-top: 12px">
        两个地址会并发探测，谁先应答用谁。内网与公网耗时接近时选内网——
        不消耗手机流量，也不受家宽上行带宽限制。上面显示的就是这次实际走的那条。
      </view>

      <view class="btn ghost" style="margin-top: 12px" @tap="reprobe">
        {{ probing ? '正在探测…' : '重新探测两个地址' }}
      </view>
      </template>

      <!-- ② 服务器 -->
      <template v-if="connection.ping">
        <view class="sect">
          服务器
          <text class="more" @tap="showServerInfo = !showServerInfo">{{ showServerInfo ? '收起' : '展开' }}</text>
        </view>
        <template v-if="showServerInfo">
        <view class="rows">
          <view class="kv-row">
            <text class="k">服务</text>
            <text class="v">{{ connection.ping.service }} {{ connection.ping.version }}</text>
          </view>
          <view class="kv-row">
            <text class="k">分片大小</text>
            <text class="v">{{ formatBytes(connection.ping.chunkSize) }}</text>
          </view>
          <view class="kv-row">
            <text class="k">可写根目录</text>
            <text class="v mono">{{ connection.roots.join(' , ') || '—' }}</text>
          </view>
          <view class="kv-row">
            <text class="k">默认落点</text>
            <text class="v mono">{{ connection.ping.defaultTarget }}</text>
          </view>
          <view class="kv-row">
            <text class="k">服务端时间</text>
            <text class="v">{{ formatRelative(connection.ping.serverTime) }}</text>
          </view>
        </view>

        <view class="chips" style="margin-top: 12px">
          <view class="chip" :class="connection.ping.features.instantUpload ? 'on' : 'offchip'">
            秒传 {{ connection.ping.features.instantUpload ? '已开' : '不支持' }}
          </view>
          <view class="chip" :class="connection.ping.features.resumableChunks ? 'on' : 'offchip'">
            断点续传 {{ connection.ping.features.resumableChunks ? '已开' : '不支持' }}
          </view>
          <view class="chip" :class="connection.ping.features.hardlinkDedup ? 'on' : 'offchip'">
            硬链接去重 {{ connection.ping.features.hardlinkDedup ? '已开' : '不支持' }}
          </view>
          <view class="chip" :class="connection.ping.features.contentDedup ? 'on' : 'offchip'">
            内容去重 {{ connection.ping.features.contentDedup ? '已开' : '不支持' }}
          </view>
          <view class="chip" :class="connection.ping.features.trash ? 'on' : 'offchip'">
            回收站 {{ connection.ping.features.trash ? '已开' : '不支持' }}
          </view>
        </view>
        </template>
      </template>

      <!--
        ④ 备份策略起 ~ 外观止：**副模式整段不显示**（方案 4.3）。
        家人看到的界面上不该有「仅 WiFi 下自动同步」这类问题 ——
        他既不知道该怎么选，也不该为这个选择负责。这些由管理员在
        「家庭配置」里定一次，全家人继承。
      -->
      <template v-if="session.isAdmin">
      <view class="sect">自动同步的条件</view>
      <view class="rows">
        <view class="row">
          <view class="main">
            <view class="n">仅 WiFi 下自动同步</view>
            <view class="m">避免在移动网络下自动开跑，吃掉流量</view>
          </view>
          <PillSwitch
            :model-value="settings.policy.wifiOnly"
            @update:model-value="(v: boolean) => settings.updatePolicy({ wifiOnly: v })"
          />
        </view>
        <view class="row">
          <view class="main">
            <view class="n">仅充电时自动同步</view>
            <view class="m">大批量备份很耗电，插上电再跑更合适</view>
          </view>
          <PillSwitch
            :model-value="settings.policy.chargingOnly"
            @update:model-value="(v: boolean) => settings.updatePolicy({ chargingOnly: v })"
          />
        </view>
      </view>

      <!-- ④b 上传限速 -->
      <view class="sect">上传限速</view>
      <view class="seg">
        <view
          v-for="opt in limitOptions"
          :key="opt.value"
          class="item"
          :class="{ on: settings.policy.uploadLimitKbps === opt.value }"
          @tap="settings.updatePolicy({ uploadLimitKbps: opt.value })"
        >
          {{ opt.label }}
        </view>
      </view>
      <view class="note" style="margin-top: 10px">
        选「不限」会尽量吃满上行带宽，备份最快，但可能让家人看视频卡顿；
        上传不急的话，选一个较低的档位，给家里的网留点余量。
      </view>

      <!-- 高级设置：默认收起。小白上手只需要上面的连接与同步条件，
           冲突策略、去重、账本、外观这些「不改也完全能正常用」的选项收起来 -->
      <view class="sect">
        高级设置
        <text class="more" @tap="toggleAdvanced">{{ showAdvanced ? '收起' : '展开' }}</text>
      </view>
      <template v-if="showAdvanced">
        <!-- 更多同步选项：默认收起。这几个开关不改也不影响日常备份 -->
        <view class="sect">更多同步选项</view>
        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">仅前台时同步</view>
              <view class="m">最省电，但切出去就停。只在意外发现耗电时打开</view>
            </view>
            <PillSwitch
              :model-value="settings.policy.foregroundOnly"
              @update:model-value="(v: boolean) => settings.updatePolicy({ foregroundOnly: v })"
            />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">保留相册结构</view>
              <view class="m">落点选「按相册名」时才会用到这个开关</view>
            </view>
            <PillSwitch
              :model-value="settings.policy.keepAlbumStructure"
              @update:model-value="(v: boolean) => settings.updatePolicy({ keepAlbumStructure: v })"
            />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">手机删除时同步删 NAS</view>
              <view class="m">
                默认关闭。NAS 是<text class="hl">归档</text>不是镜像——手机上的误删不该波及备份，
                这条建议一直关着
              </view>
            </view>
            <PillSwitch
              :model-value="settings.policy.mirrorDeletes"
              @update:model-value="(v: boolean) => settings.updatePolicy({ mirrorDeletes: v })"
            />
          </view>
        </view>

        <!-- 同名文件怎么办 -->
        <view class="sect">同名文件怎么办</view>
        <view class="chips">
          <view
            v-for="p in (['keep-both', 'overwrite', 'skip'] as ConflictPolicy[])"
            :key="p"
            class="chip"
            :class="{ on: server?.conflictPolicy === p }"
            @tap="setConflict(p)"
          >
            {{ CONFLICT_LABELS[p] }}
          </view>
        </view>
        <view class="note" style="margin-top: 10px">
          <template v-if="server">{{ CONFLICT_HINTS[server.conflictPolicy] }}</template>
          <template v-else>连上 NAS 之后才能看到当前策略。这个开关存在服务端，所有设备共用。</template>
        </view>

        <!-- 重复内容怎么办 -->
        <view class="sect">重复内容怎么办</view>
        <view class="chips">
          <view
            v-for="m in (['content', 'link', 'off'] as DedupMode[])"
            :key="m"
            class="chip"
            :class="{ on: (server?.dedupMode ?? 'content') === m }"
            @tap="setDedup(m)"
          >
            {{ DEDUP_LABELS[m] }}
          </view>
        </view>
        <view class="note" style="margin-top: 10px">
          <template v-if="!server">连上 NAS 之后才能看到当前策略。这个开关存在服务端，所有设备共用。</template>
          <template v-else-if="connection.ping && connection.ping.features.contentDedup === false">
            这台 NAS 上的服务端版本较旧，还不支持内容去重。升级服务端之后这里才有用。
          </template>
          <template v-else>{{ DEDUP_HINTS[server.dedupMode ?? 'content'] }}</template>
        </view>

        <!-- 本地数据 -->
        <view class="sect">
          本地数据
          <text class="more" @tap="openQueue">看队列</text>
        </view>
        <view class="rows">
          <view class="kv-row">
            <text class="k">账本条数</text>
            <text class="v">{{ formatCount(settings.ledgerCount) }} 条</text>
          </view>
          <view class="kv-row">
            <text class="k">账本占用</text>
            <text class="v">{{ formatBytes(settings.ledgerBytes) }}</text>
          </view>
          <view class="kv-row">
            <text class="k">未完成任务</text>
            <text class="v">{{ pendingCount }} 个</text>
          </view>
        </view>

        <view class="note" style="margin-top: 12px">
          账本记录每份内容的大小、修改时间和内容指纹，是「这次要不要重传、要不要重算哈希」
          的唯一依据。它只影响判断速度，不影响正确性——删掉它，NAS 上的文件一个都不会少。
        </view>

        <view class="btnrow" style="margin-top: 12px">
          <view class="btn ghost" :class="{ disabled: !pendingCount }" @tap="clearPending">
            放弃未完成的任务
          </view>
          <view class="btn ghost" :class="{ disabled: !settings.ledgerCount }" @tap="resetLedger">
            清空账本
          </view>
        </view>

        <!-- 外观 -->
        <view class="sect">外观</view>
        <view class="seg">
          <view
            v-for="opt in perfOptions"
            :key="opt.value"
            class="item"
            :class="{ on: appearance.mode === opt.value }"
            @tap="appearance.setMode(opt.value)"
          >
            {{ opt.label }}
          </view>
        </view>
        <view class="note">
          当前是<text class="hl">{{ appearance.simplified ? '简化效果' : '完整效果' }}</text
          >——{{ appearance.reason }}。磨玻璃卡片更通透，但要每帧做一次背景模糊；
          换成简化会把玻璃改为不透明纯色底，滚动更稳。自动档只在内存小于 4 GB 或
          Android 10 以下时才会自己降级；长列表滚动期间两种效果都会临时收一下模糊，
          停手就恢复。
        </view>
      </template>
      </template>

      <!--
        ⑥ NAS 回收站 —— **副模式保留**（决策 D2）。
        数据恢复是刚需，而越权风险为零：回收站接口本来就按 owner 隔离，
        家人只会看到自己的条目、只能恢复自己误删的。
        「折」而不「删」，正是第一章那把尺子的用法。
      -->
      <template v-if="trashSupported">
        <view class="sect">
          NAS 回收站
          <text class="more" @tap="toggleTrash">
            {{ showTrash ? '收起' : `${trashMeta?.count ?? 0} 项 · ${formatBytes(trashMeta?.totalBytes ?? 0)}` }}
          </text>
        </view>

        <template v-if="showTrash">
          <view v-if="!trashItems.length" class="note">
            现在没有可恢复的文件。在 NAS 上删掉的内容会先来这里放
            {{ trashMeta?.retentionDays ?? 30 }} 天。
          </view>
          <template v-else>
            <view class="rows">
              <view v-for="t in trashItems" :key="t.id" class="row">
                <view class="main">
                  <view class="n">{{ t.name }}</view>
                  <view class="m">
                    {{ formatBytes(t.size) }} · {{ formatRelative(t.deletedAt) }}删除 ·
                    {{ daysLeft(t.purgeAt) }} 天后自动清理
                  </view>
                </view>
                <view class="tacts">
                  <text
                    v-if="connection.ping?.features.trashRestore"
                    class="tact"
                    @tap="restoreItem(t.id)"
                  >
                    恢复
                  </text>
                  <text class="tact danger" @tap="purgeItem(t)">删除</text>
                </view>
              </view>
            </view>
            <view class="btn ghost danger-ghost" style="margin-top: 12px" @tap="emptyTrash">
              清空回收站
            </view>
          </template>
        </template>

        <view v-else class="note">
          NAS 上删掉的文件会先放进回收站，保留 {{ trashMeta?.retentionDays ?? 30 }} 天再自动清理。
          展开可以逐个恢复。
        </view>
      </template>

      <!-- ⑦ 诊断（副模式隐藏：运维信息对家人没有意义，出问题时也读不懂） -->
      <view v-if="session.isAdmin" class="sect">
        诊断
        <text class="more" @tap="toggleDiag">{{ showDiag ? '收起' : '展开' }}</text>
      </view>
      <view v-if="showDiag && session.isAdmin" class="card pad">
        <view class="kv">
          <text>连接状态</text>
          <text class="v">{{ connection.status }}</text>
        </view>
        <view class="kv">
          <text>请求适配器</text>
          <text class="v">{{ settings.isApp ? 'uni.request' : 'fetch' }}</text>
        </view>
        <view class="kv">
          <text>运行平台</text>
          <text class="v mono">{{ settings.platformName }}</text>
        </view>
        <template v-if="connection.lastError">
          <view class="kv">
            <text>最近错误码</text>
            <text class="v mono">{{ connection.lastError.code }}</text>
          </view>
          <view class="kv">
            <text>错误分类</text>
            <text class="v mono">
              {{ connection.lastError.kind }} · {{ connection.lastError.retryable ? '可重试' : '不可重试' }}
            </text>
          </view>
          <view class="kv">
            <text>出错地址</text>
            <text class="v mono">{{ connection.lastError.baseUrl }}</text>
          </view>
          <view v-if="connection.lastError.detail" class="rawbox">
            <text class="rawlabel">原始响应片段</text>
            <text class="rawtext">{{ connection.lastError.detail }}</text>
          </view>
        </template>
        <view v-else class="note">本次会话还没有出现过错误。</view>

        <!--
          环境能力。<text class="hl">必须在界面上看得见。</text>
          App 端缺的不止一个浏览器对象，而缺了之后的症状离原因极远：
          上传卡在「准备开始」不报错，看着像网络问题，实际是 `new AbortController()` 抛了。
        -->
        <view class="subhead">运行环境能力</view>
        <view class="kv">
          <text>原生 AbortController</text>
          <text class="v">{{ envProbe.abortController ? '有' : '无' }}</text>
        </view>
        <view class="kv">
          <text>已启用内置实现</text>
          <text class="v">{{ envProbe.abortPolyfilled ? '是（取消功能正常）' : '否（用系统自带）' }}</text>
        </view>
        <view class="kv">
          <text>随机数 / WebCrypto</text>
          <text class="v mono">
            {{ envProbe.randomValues ? '✓' : '✗' }} / {{ envProbe.subtle ? '✓' : '✗' }}
          </text>
        </view>
        <view class="probe">
          <text class="probelabel">运行环境（UA）</text>
          <text class="probtext">{{ envProbe.userAgent }}</text>
        </view>

        <!-- 被吞掉的异常。历史上这类异常是「功能静默失效」的唯一线索 -->
        <view class="subhead">最近未捕获的异常</view>
        <template v-if="recentErrors.length">
          <view v-for="(item, i) in recentErrors" :key="i" class="rawbox">
            <text class="rawlabel">{{ formatRelative(item.at) }} · {{ item.source }}</text>
            <text class="rawtext">{{ item.message }}</text>
          </view>
        </template>
        <view v-else class="note">本次会话没有未捕获的异常。</view>

        <view class="btnrow" style="margin-top: 14px">
          <view class="btn ghost" @tap="clearDiag">清空异常</view>
          <view class="btn" @tap="copyDiag">复制诊断信息</view>
        </view>
      </view>

      <!-- ⑦ 功能入口（主模式按 4 组分列，副模式只余一项） -->
      <!--
        主模式有 8 个二级页，平铺成一长条「更多功能」等于没分组：
        管理员要找「设备与令牌」得先在一堆同款行里读一遍。
        分成 家庭 / 传输与数据 / 安全 三组之后，找东西是「先想到哪一类」而不是
        「从头扫一遍」—— 这正是 §七章要求的「保留全部入口，但不平铺」。

        入口做成一行行而不是大色块磁贴：这一页信息密度已经很高，
        彩色方块会把「连接状态」这个最重要的信息压下去。
      -->
      <template v-for="g in ENTRY_GROUPS" :key="g.key">
        <view class="sect">{{ g.label }}</view>
        <view class="rows">
          <view v-for="e in g.items" :key="e.key" class="entry" @tap="e.go()">
            <text class="eico">{{ e.icon }}</text>
            <view class="emain">
              <view class="en">{{ e.label }}</view>
              <view class="em">{{ e.hint }}</view>
            </view>
            <text class="earrow">›</text>
          </view>
        </view>
      </template>

      <!-- ⑧ 主模式入口。副模式只看到一行灰字，主模式看到「退出管理员」 -->
      <view class="adminbar">
        <template v-if="session.isAdmin">
          <text class="admin-on">管理员模式 · 剩 {{ Math.round(session.sessionRemainMs() / 3600000) }} 小时</text>
          <text class="admin-link" @tap="exitAdmin">退出管理员</text>
        </template>
        <text v-else class="admin-link" @tap="openAdmin">切换管理员</text>
      </view>

      <view class="note footer">
        手机直连你的 NAS，内容不经过任何第三方。
        配置与账本都存在本机，卸载即清空。
      </view>
    </view>

    <TabBar current="me" />
  </view>

  <!-- 管理员密码 -->
  <view v-if="showPwd" class="mask" @tap="showPwd = false">
    <view class="sheet" @tap.stop>
      <view class="sheet-title">管理员</view>
      <view class="note" style="margin-top: 0">
        输入管理员密码进入管理模式。家人的手机上没有这个密码，也不会看到管理界面。
      </view>
      <view class="field">
        <text class="label">管理员密码</text>
        <input
          v-model="pwd"
          password
          placeholder="请输入密码"
          :focus="showPwd"
          @confirm="submitPwd"
        />
      </view>
      <view v-if="pwdError" class="note" style="color: var(--danger)">{{ pwdError }}</view>
      <view class="btnrow" style="margin-top: 14px">
        <view class="btn ghost" @tap="showPwd = false">取消</view>
        <view class="btn" :class="{ disabled: pwdBusy || !pwd }" @tap="submitPwd">
          {{ pwdBusy ? '验证中…' : '进入' }}
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
/* —— 主模式入口：副模式看到的是一行几乎不存在的灰字 —— */
.adminbar {
  margin-top: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-height: 22px;
}
.admin-link {
  font-size: 12px;
  color: var(--muted);
  opacity: 0.75;
  padding: 4px 6px;
}
.admin-on {
  font-size: 11.5px;
  color: var(--muted);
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
.entry {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--hair);
}
.entry:last-child {
  border-bottom: 0;
}
.eico {
  flex: none;
  width: 30px;
  height: 30px;
  line-height: 30px;
  text-align: center;
  border-radius: var(--r-sm);
  font-size: 14px;
  color: var(--primary-dark);
  background: var(--primary-soft);
}
.emain {
  flex: 1;
  min-width: 0;
}
.en {
  font-size: 13px;
  color: var(--text);
}
.em {
  margin-top: 2px;
  font-size: 11px;
  color: var(--sub);
}
.earrow {
  flex: none;
  font-size: 15px;
  color: var(--muted);
}
.ico {
  font-size: 15px;
  flex: none;
}
.kv-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--hair);
  font-size: 13px;
}
.kv-row:last-child {
  border-bottom: 0;
}
.kv-row .k {
  flex: none;
  color: var(--sub);
  font-size: 13px;
}
.kv-row .v {
  flex: 1;
  min-width: 0;
  text-align: right;
  font-size: 12px;
  color: var(--sub);
  word-break: break-all;
  line-height: 1.6;
}
.kv-row .v.mono {
  font-family: var(--mono);
  font-size: 11px;
}
.kv-row .v.bad {
  color: var(--danger);
}
.addr-toggle {
  padding: 10px 16px 2px;
  text-align: right;
  font-size: 12px;
  color: var(--primary);
}
/* sect 右侧放两个动作（详情 / 连接设置）时用 */
.sect-actions {
  display: flex;
  gap: 16px;
  flex: none;
}
.chip.offchip {
  opacity: 0.55;
}
/* 卡片内的小标题。.sect 是卡片外的区块标题（上下都有外边距），
   放进卡片里会把留白撑开，所以另起一个 */
.subhead {
  margin: 18px 0 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}
.probe {
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: var(--r-lg);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
}
.probelabel {
  display: block;
  font-size: 11px;
  color: var(--muted);
  margin-bottom: 5px;
}
.probtext {
  display: block;
  font-family: var(--mono);
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--sub);
  word-break: break-all;
}
.rawbox {
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: var(--r-lg);
  background: rgba(226, 75, 74, 0.08);
  border: 1px solid rgba(226, 75, 74, 0.2);
}
.rawlabel {
  display: block;
  font-size: 11px;
  color: var(--danger);
  margin-bottom: 5px;
}
.rawtext {
  display: block;
  font-family: var(--mono);
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--sub);
  word-break: break-all;
}
.footer {
  margin: 18px 0 4px;
  text-align: center;
  line-height: 1.8;
}
/* 回收站行尾的两个动作。做成文字按钮而非胶囊按钮：
   一屏可能有十几行，实心按钮会把列表压得喘不过气 */
.tacts {
  display: flex;
  align-items: center;
  gap: 16px;
  flex: none;
}
.tact {
  font-size: 12.5px;
  color: var(--primary);
  padding: 4px 2px;
}
.tact.danger {
  color: var(--danger);
}
.btn.ghost.danger-ghost {
  color: var(--danger);
}
</style>
