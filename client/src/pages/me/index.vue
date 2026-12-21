<script setup lang="ts">
import { computed, ref } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import PillSwitch from '../../components/PillSwitch.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { useAppearanceStore } from '../../stores/appearance';
import { useSessionStore } from '../../stores/session';
import { describeProbe, MODE_LABEL } from '../../core/linkLayer';
import { startupGate } from '../../core/ready';
import { formatBytes, formatCount, formatRelative } from '../../shared/human';
import { maskUrl } from '../../shared/mask';
import { checkAppUpdate, installRelease, ignoreRelease, clearIgnoredRelease, CURRENT_APP_VERSION } from '../../platform/app-update';
import type { AppRelease } from '../../shared/appUpdate';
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
const updateRelease = ref<AppRelease | null>(null);
const updateChecking = ref(false);
const updateProgress = ref(0);
const updateMessage = ref('');
const updateBusy = ref(false);
const updateCheckVersion = ref(0);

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
const startupPending = ref(!startupGate.isOpen);
const startupNotice = ref('');
const showDiag = ref(false);
const probing = ref(false);
let retryRefresh: (() => void) | null = null;
let retryTrash: (() => void) | null = null;
let refreshVersion = 0;
let trashVersion = 0;

function retryWhenStartupOpens(slot: 'refresh' | 'trash', task: () => void): void {
  const current = slot === 'refresh' ? retryRefresh : retryTrash;
  current?.();
  const unsubscribe = startupGate.onOpen(() => {
    if (slot === 'refresh') retryRefresh = null;
    else retryTrash = null;
    task();
  });
  if (slot === 'refresh') retryRefresh = unsubscribe;
  else retryTrash = unsubscribe;
}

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
  void checkForAppUpdate();
});
function cancelLoads(): void {
  showAddr.value = false;
  refreshVersion++;
  trashVersion++;
  retryRefresh?.();
  retryTrash?.();
  retryRefresh = null;
  retryTrash = null;
}
onHide(cancelLoads);
onUnload(cancelLoads);

async function refresh(): Promise<void> {
  // 冷启动先等启动序列（见 `core/ready.ts`）：不等就会在还没连上时静默返回，
  // 「服务器设置」与诊断区于是永远停在「未读取」，除非手动重进本页
  const version = ++refreshVersion;
  retryRefresh?.();
  retryRefresh = null;
  startupPending.value = !startupGate.isOpen;
  startupNotice.value = '';
  const ready = await startupGate.wait();
  if (version !== refreshVersion) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    startupNotice.value = '正在连接 NAS，请稍候…';
    retryWhenStartupOpens('refresh', () => { void refresh(); });
    return;
  }
  startupPending.value = false;
  if (!connection.client) return;
  const next = await connection.client.getSettings().catch(() => null);
  if (version === refreshVersion) server.value = next;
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
const extraProbes = computed(() => connection.probes.filter((p) => p.mode !== 'lan' && p.mode !== 'wan'));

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

const connectionLabel = computed(() => {
  if (startupPending.value || connection.status === 'connecting') return '正在连接';
  return connection.online ? '已连接' : '未连接';
});

const CONFLICT_LABELS: Record<ConflictPolicy, string> = {
  'keep-both': '保留两份',
  overwrite: '覆盖旧文件',
  skip: '跳过不传',
};

const CONFLICT_HINTS: Record<ConflictPolicy, string> = {
  'keep-both': '给新文件加上后缀，保留原文件。',
  overwrite: '用手机上的文件替换 NAS 上的同名文件。',
  skip: '不上传同名文件，保留 NAS 上的版本。',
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
  content: '跳过已有内容，目标文件夹里不会再多一份。',
  link: '在目标文件夹里保留一份，与原文件共用磁盘空间。',
  off: '不比对文件内容，只按同名文件规则处理。',
};

const pendingCount = computed(() => tasks.stats.pending + tasks.stats.running);

// —— NAS 回收站 ——
//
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
  // 同上：回收站区块要靠 `ping.features` 决定显示与否，冷启动时那个 ping 还没回来
  const version = ++trashVersion;
  retryTrash?.();
  retryTrash = null;
  const ready = await startupGate.wait();
  if (version !== trashVersion) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    retryWhenStartupOpens('trash', () => { void loadTrash(); });
    return;
  }
  if (!connection.client || !trashSupported.value) return;
  try {
    const r = await connection.client.listTrash();
    if (version !== trashVersion) return;
    trashItems.value = r.items;
    trashMeta.value = { count: r.count, totalBytes: r.totalBytes, retentionDays: r.retentionDays };
    if (!trashAutoShown.value && r.count > 0) {
      showTrash.value = true;
      trashAutoShown.value = true;
    }
  } catch {
    if (version === trashVersion) trashItems.value = [];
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

function recoverPassword(): void {
  if (pwdBusy.value) return;
  pwd.value = '';
  pwdError.value = '';
  uni.hideKeyboard();
  uni.navigateTo({ url: '/pages/admin-recovery/index' });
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

// —— 改管理员密码 ——
//
// 服务端 `/api/v1/admin/password` 一直是有的（首次设置 + 修改都在里面），只是 App 里没有入口，
// 于是「密码想换一个」只能去服务器改配置重启。这里补上界面，并把服务端的两条规则原样暴露给用户：
//   - 已设过密码 → 必须给旧密码（防止「会话还开着」就能换掉）；
//   - 新密码强度由服务端判（`checkPasswordStrength`），前端只做两次一致与空值这种即时校验。
const showPwdChange = ref(false);
const pwdOld = ref('');
const pwdNew = ref('');
const pwdNew2 = ref('');
const pwdChangeError = ref('');
const pwdChangeBusy = ref(false);

function openPwdChange(): void {
  pwdOld.value = '';
  pwdNew.value = '';
  pwdNew2.value = '';
  pwdChangeError.value = '';
  showPwdChange.value = true;
}

async function submitPwdChange(): Promise<void> {
  if (!pwdNew.value) {
    pwdChangeError.value = '请输入新密码';
    return;
  }
  if (pwdNew.value !== pwdNew2.value) {
    pwdChangeError.value = '两次输入不一致';
    return;
  }
  if (!connection.client) {
    pwdChangeError.value = '还没连上 NAS';
    return;
  }
  pwdChangeBusy.value = true;
  pwdChangeError.value = '';
  try {
    const r = await connection.client.setAdminPassword(pwdNew.value, pwdOld.value || undefined);
    showPwdChange.value = false;
    uni.showToast({ title: r.changed ? '密码已更新' : '密码已设置', icon: 'none' });
  } catch (e) {
    pwdChangeError.value = e instanceof Error ? e.message : String(e);
  } finally {
    pwdChangeBusy.value = false;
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

function openOpsDashboard(): void {
  uni.navigateTo({ url: '/pages/ops-dashboard/index' });
}

function openAutoBackup(): void {
  uni.navigateTo({ url: '/pages/auto-backup/index' });
}

function openBrowse(): void {
  uni.navigateTo({ url: '/pages/browse/index' });
}

function openNasPhotos(): void {
  // 「云相册」现在是 tabBar 页：navigateTo 会直接报错，只能 switchTab。
  uni.switchTab({ url: '/pages/nas-gallery/index', fail: () => uni.reLaunch({ url: '/pages/nas-gallery/index' }) });
}

function openDevices(): void {
  uni.navigateTo({ url: '/pages/devices/index' });
}

function openMembers(): void {
  uni.navigateTo({ url: '/pages/members/index' });
}

function openShareAdmin(): void {
  uni.navigateTo({ url: '/pages/share-admin/index' });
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
  { key: 'photos', group: 'transfer', icon: 'media', label: '云相册', hint: '查看已备份的照片和视频', go: openNasPhotos, adminOnly: false },
  { key: 'members', group: 'family', label: '家庭成员', hint: '分配每位家人的文件夹权限', go: openMembers, adminOnly: true },
  { key: 'devices', group: 'family', label: '设备与令牌', hint: '管理允许连接的设备', go: openDevices, adminOnly: true },
  { key: 'share-admin', group: 'family', label: '分享管理', hint: '管理持久分享链接与访问权限', go: openShareAdmin, adminOnly: true },
  { key: 'family', group: 'family', label: '家庭配置', hint: '设置备份位置和时间', go: openFamilyConfig, adminOnly: true },
  { key: 'stats', group: 'transfer', label: '统计', hint: '按文件类型或设备查看用量', go: openStats, adminOnly: true },
  { key: 'ops', group: 'system', label: '运维看板', hint: '查看健康状态、用量、快照与周报', go: openOpsDashboard, adminOnly: true },
  { key: 'backup', group: 'family', label: '自动备份设置', hint: '配置备份根目录和策略', go: openAutoBackup, adminOnly: true },
  // 「浏览归档」副模式**保留**：看自己在 NAS 上的东西是方案 2.1 明确给家人的能力
  { key: 'browse', group: 'transfer', icon: 'search', label: '浏览归档', hint: '按名称或类型查找文件', go: openBrowse, adminOnly: false },
  { key: 'duplicates', group: 'transfer', label: '重复文件清理', hint: '查找内容相同的文件', go: openDuplicates, adminOnly: true },
  { key: 'contacts', group: 'transfer', label: '通讯录备份', hint: '导出 vCard 到 NAS', go: openContacts, adminOnly: true },
  { key: 'security', group: 'security', label: '安全与加密', hint: '上传前先在手机上加密', go: openSecurity, adminOnly: true },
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
 * 主模式按组分列；副模式只保留「云相册」和「浏览归档」。
 *
 * `adminOnly` 与分组都写在数据里、而不是散在模板的 `v-if` 上：
 * 这样「哪一页对哪个模式可见」「它属于哪一组」各自只有一处定义，
 * 而 §4.3 那张移除清单可以被逐条对照着核。
 */
const ENTRY_GROUPS = computed(() => {
  const visible = ALL_ENTRIES.filter((e) => session.isAdmin || !e.adminOnly);
  if (!session.isAdmin) {
    return [{ key: 'all', label: '我的文件', items: visible }];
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

function openFamilyTimeline(): void {
  uni.navigateTo({ url: '/pages/family-timeline/index' });
}
function openFamilyExtras(): void {
  uni.navigateTo({ url: '/pages/family-extras/index' });
}
function openOfflineCache(): void {
  uni.navigateTo({ url: '/pages/offline-cache/index' });
}
function openEncryptedReadonly(): void {
  uni.navigateTo({ url: '/pages/encrypted-readonly/index' });
}

// —— 高级设置折叠 ——
//
// 小白上手只需要「连接 + 自动同步条件 + 上传限速」三样。
// 同名冲突、内容去重、账本、外观这些「不改也能正常用」的选项默认收起，
// 避免第一次打开「我的」页就被一整屏开关劝退。
const showAdvanced = ref(false);
const showPreferences = ref(false);

function toggleAdvanced(): void {
  showAdvanced.value = !showAdvanced.value;
}

// —— 小白化折叠 ——
//
// 连接详情（地址 / 链路 / 令牌 / 设备标识）与服务器能力（分片、根目录、功能项）
// 对小白都是噪音：他只想看到「连没连上」。这些默认收起，出问题时再展开。

/** 连接详情折叠：默认收起 */
const showConnDetail = ref(false);

function toggleConnection(): void {
  if (startupPending.value) return;
  showConnDetail.value = !showConnDetail.value;
  if (!showConnDetail.value) showAddr.value = false;
}

/** 服务器能力折叠：默认收起 */
const showServerInfo = ref(false);

async function checkForAppUpdate(force = false): Promise<void> {
  const version = ++updateCheckVersion.value;
  updateChecking.value = true;
  updateMessage.value = '';
  try {
    const result = await checkAppUpdate();
    if (version !== updateCheckVersion) return;
    updateRelease.value = result.release && (!result.ignored || force) ? result.release : null;
    if (force && !result.release) updateMessage.value = '当前已是最新版本';
    else if (result.ignored && !force) updateMessage.value = '';
  } catch (error) {
    if (version === updateCheckVersion && force) updateMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (version === updateCheckVersion) updateChecking.value = false;
  }
}

function skipAppUpdate(): void {
  if (!updateRelease.value) return;
  ignoreRelease(updateRelease.value.version);
  updateRelease.value = null;
  updateMessage.value = '已忽略此版本，可随时手动检查';
}

async function installAppUpdate(): Promise<void> {
  const release = updateRelease.value;
  if (!release || updateBusy.value) return;
  updateBusy.value = true;
  updateProgress.value = 0;
  updateMessage.value = '正在下载更新…';
  try {
    await installRelease(release, (progress) => { updateProgress.value = progress; });
    clearIgnoredRelease();
    updateMessage.value = '系统安装程序已打开，请按提示完成更新';
  } catch (error) {
    updateMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    updateBusy.value = false;
  }
}
</script>

<template>
  <view class="page settings-page">
    <view class="body">
      <AppHeader
        :title="session.isAdmin ? '我的' : '设置'"
        action="⟳"
        action-label="刷新"
        @action="reprobe"
      />

      <!-- ① 连接 -->
      <view
        class="connection-summary"
        :class="[statusTone, { connected: !startupPending && connection.online }]"
        :role="startupPending ? 'status' : 'button'"
        :aria-label="`家庭 NAS ${connectionLabel}，${startupPending ? '正在读取配置' : showConnDetail ? '收起连接详情' : '展开连接详情'}`"
        :aria-expanded="showConnDetail"
        @tap="toggleConnection"
      >
        <view class="device-copy">
          <view class="device-status"><view class="status-dot" />{{ connectionLabel }}</view>
          <view class="device-name">家庭 NAS</view>
          <view v-if="startupPending" class="device-route">{{ startupNotice || '正在读取家庭配置…' }}</view>
          <view v-else-if="connection.online" class="device-route">
            {{ connection.modeLabel }} · <text class="latency">{{ connection.latencyMs }} ms</text>
          </view>
          <view v-else class="device-route">{{ connection.message || '还没有配置 NAS 地址' }}</view>
        </view>
        <image class="server-art" src="/static/art/device.svg" mode="aspectFit" aria-hidden="true" />
        <view v-if="!startupPending" class="conn-detail" aria-hidden="true">
          <view class="earrow" :class="{ open: showConnDetail }" />
        </view>
      </view>

      <view v-if="showConnDetail" class="connection-details">
      <view class="rows">
        <view class="kv-row">
          <text class="k">当前地址</text>
          <text class="v">{{ activeUrlText }}</text>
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
        <view v-for="p in extraProbes" :key="p.mode" class="kv-row">
          <text class="k">{{ MODE_LABEL[p.mode] }}</text>
          <text class="v" :class="describeProbe(p).tone === 'bad' ? 'bad' : ''">
            {{ describeProbe(p).text }}
          </text>
        </view>
        <view class="addr-toggle" role="button" :aria-pressed="showAddr" @tap="toggleAddr">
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

      <view class="note">内外网响应时间接近时，优先使用内网。</view>
      <view class="btn ghost" role="button" :aria-disabled="probing" @tap="reprobe">
        {{ probing ? '正在探测…' : '重新探测地址' }}
      </view>
      </view>

      <view class="entry" role="button" aria-label="打开家庭时间线" @tap="openFamilyTimeline">
        <view class="eico"><text class="timeline-entry-mark" aria-hidden="true">◷</text></view>
        <view class="emain">
          <view class="en">家庭时间线</view>
          <view class="em">按时间、成员、地点和家人看照片</view>
        </view>
        <view class="earrow" aria-hidden="true" />
      </view>

      <view class="entry" role="button" aria-label="打开家庭记忆" @tap="openFamilyExtras">
        <view class="eico"><text aria-hidden="true">✦</text></view>
        <view class="emain">
          <view class="en">家庭记忆</view>
          <view class="em">那年今日、事件、月度精选、相似照片、人物与地图、协作相册</view>
        </view>
        <view class="earrow" aria-hidden="true" />
      </view>

      <view class="entry" role="button" aria-label="打开离线缓存" @tap="openOfflineCache">
        <view class="eico"><text aria-hidden="true">⇩</text></view>
        <view class="emain">
          <view class="en">离线缓存</view>
          <view class="em">查看已下载内容、占用量与缓存上限</view>
        </view>
        <view class="earrow" aria-hidden="true" />
      </view>

      <view class="entry" role="button" aria-label="打开加密目录只读浏览" @tap="openEncryptedReadonly">
        <view class="eico"><text aria-hidden="true">◈</text></view>
        <view class="emain">
          <view class="en">加密目录只读浏览</view>
          <view class="em">服务端只存密文；只读列表与共享参数</view>
        </view>
        <view class="earrow" aria-hidden="true" />
      </view>

      <!-- ② 服务器 -->
      <view v-if="connection.ping || session.isAdmin" class="sect">
        NAS 管理
        <text v-if="session.isAdmin" class="more" role="button" @tap="openConnect">连接设置</text>
      </view>
      <template v-if="connection.ping">
        <view class="entry settings-toggle" role="button" :aria-expanded="showServerInfo" @tap="showServerInfo = !showServerInfo">
          <view class="eico"><image class="action-symbol" src="/static/nav/server.svg" aria-hidden="true" /></view>
          <view class="emain">
            <view class="en">服务器信息</view>
            <view class="em">{{ connection.ping.service }} {{ connection.ping.version }}</view>
          </view>
          <view class="earrow" :class="{ open: showServerInfo }" aria-hidden="true" />
        </view>
        <view v-if="showServerInfo" class="server-details">
        <view class="rows">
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

        <view class="chips capabilities">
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
        </view>
      </template>

      <!-- 回收站按成员隔离，家庭成员也能管理自己的条目。 -->
      <template v-if="trashSupported">
        <view class="entry settings-toggle" role="button" :aria-expanded="showTrash" @tap="toggleTrash">
          <view class="eico"><image class="action-symbol" src="/static/nav/trash.svg" aria-hidden="true" /></view>
          <view class="emain">
            <view class="en">回收站</view>
            <view class="em">{{ trashMeta ? `${trashMeta.count} 项 · 保留 ${trashMeta.retentionDays} 天` : '查看可恢复的文件' }}</view>
          </view>
          <view class="earrow" :class="{ open: showTrash }" aria-hidden="true" />
        </view>
        <view v-if="showTrash" class="trash-details">
          <view v-if="!trashItems.length" class="note">
            {{ trashMeta ? '没有可恢复的文件。' : '暂未读取到回收站内容。' }}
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
                  <text v-if="connection.ping?.features.trashRestore" class="tact" role="button" @tap="restoreItem(t.id)">恢复</text>
                  <text class="tact danger" role="button" @tap="purgeItem(t)">删除</text>
                </view>
              </view>
            </view>
            <view class="btn ghost danger-ghost" role="button" @tap="emptyTrash">清空回收站</view>
          </template>
        </view>
      </template>

      <!--
        ④ 备份策略起 ~ 外观止：**副模式整段不显示**（方案 4.3）。
        家人看到的界面上不该有「仅 WiFi 下自动同步」这类问题 ——
        他既不知道该怎么选，也不该为这个选择负责。这些由管理员在
        「家庭配置」里定一次，全家人继承。
      -->
      <template v-if="session.isAdmin">
      <view class="sect">系统</view>
      <view class="entry update-entry" role="button" :aria-disabled="updateChecking || updateBusy" @tap="checkForAppUpdate(true)">
        <view class="emain">
          <view class="en">应用更新</view>
          <view class="em">当前版本 {{ CURRENT_APP_VERSION }} · {{ updateChecking ? '正在检查 GitHub Releases…' : updateMessage || '检查稳定版更新' }}</view>
        </view>
        <view class="earrow" :class="{ open: updateRelease }" aria-hidden="true" />
      </view>
      <view v-if="updateRelease" class="update-card">
        <view class="update-title">{{ updateRelease.name }} <text class="update-version">v{{ updateRelease.version }}</text></view>
        <view class="update-meta">{{ updateRelease.apkName }}<template v-if="updateRelease.apkSize"> · {{ formatBytes(updateRelease.apkSize) }}</template></view>
        <scroll-view v-if="updateRelease.notes" class="update-notes" scroll-y>
          <text>{{ updateRelease.notes }}</text>
        </scroll-view>
        <view v-if="updateBusy" class="update-progress">正在下载 APK：{{ Math.round(updateProgress) }}%</view>
        <view class="update-actions">
          <view class="btn primary" :class="{ disabled: updateBusy }" role="button" @tap="installAppUpdate">{{ updateBusy ? '正在下载…' : '下载并安装' }}</view>
          <view class="btn ghost" :class="{ disabled: updateBusy }" role="button" @tap="skipAppUpdate">忽略此版本</view>
        </view>
        <view class="update-hint">更新包来自 GitHub 官方 Release。Android 会由系统确认安装；若系统禁止安装，请允许 NAS 同步安装未知应用。</view>
      </view>
      <view class="entry" role="button" :aria-expanded="showPreferences" @tap="showPreferences = !showPreferences">
        <view class="emain">
          <view class="en">备份偏好</view>
          <view class="em">自动同步、上传限速与高级设置</view>
        </view>
        <view class="earrow" :class="{ open: showPreferences }" aria-hidden="true" />
      </view>
      <view v-if="showPreferences" class="preferences">
      <view class="sect">自动同步的条件</view>
      <view class="rows">
        <view class="row">
          <view class="main">
            <view class="n">仅 WiFi 下自动同步</view>
            <view class="m">避免使用移动数据</view>
          </view>
          <PillSwitch
            :model-value="settings.policy.wifiOnly"
            @update:model-value="(v: boolean) => settings.updatePolicy({ wifiOnly: v })"
          />
        </view>
        <view class="row">
          <view class="main">
            <view class="n">仅充电时自动同步</view>
            <view class="m">减少批量备份时的电量消耗</view>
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
      <view class="note">限制上传速度，可以为其他设备留出带宽。</view>

      <!-- 高级设置：默认收起。小白上手只需要上面的连接与同步条件，
           冲突策略、去重、账本、外观这些「不改也完全能正常用」的选项收起来 -->
      <view class="sect" role="button" :aria-expanded="showAdvanced" @tap="toggleAdvanced">
        高级设置
        <text class="more">{{ showAdvanced ? '收起' : '展开' }}</text>
      </view>
      <template v-if="showAdvanced">
        <!-- 更多同步选项：默认收起。这几个开关不改也不影响日常备份 -->
        <view class="sect">更多同步选项</view>
        <view class="rows">
          <view class="row">
            <view class="main">
              <view class="n">仅前台时同步</view>
              <view class="m">切到后台就暂停同步</view>
            </view>
            <PillSwitch
              :model-value="settings.policy.foregroundOnly"
              @update:model-value="(v: boolean) => settings.updatePolicy({ foregroundOnly: v })"
            />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">保留相册结构</view>
              <view class="m">仅在按相册名归档时生效</view>
            </view>
            <PillSwitch
              :model-value="settings.policy.keepAlbumStructure"
              @update:model-value="(v: boolean) => settings.updatePolicy({ keepAlbumStructure: v })"
            />
          </view>
          <view class="row">
            <view class="main">
              <view class="n">手机删除时同步删 NAS</view>
              <view class="m">建议保持关闭，避免误删 NAS 上的备份</view>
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
        <view class="note">
          <template v-if="server">{{ CONFLICT_HINTS[server.conflictPolicy] }}</template>
          <template v-else>连接 NAS 后可查看所有设备共用的规则。</template>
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
        <view class="note">
          <template v-if="!server">连接 NAS 后可查看所有设备共用的规则。</template>
          <template v-else-if="connection.ping && connection.ping.features.contentDedup === false">
            请升级 NAS 服务端以使用内容去重。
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

        <view class="note">清空本机账本后，下次同步会重新检查文件。NAS 上的备份不受影响。</view>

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
          {{ appearance.simplified ? '简化效果' : '完整效果' }} · {{ appearance.reason }}
        </view>
      </template>
      </view>
      </template>

      <!-- ⑦ 管理员密码 -->
      <view v-if="session.isAdmin" class="entry" role="button" @tap="openPwdChange">
        <view class="emain"><view class="en">修改管理员密码</view></view>
        <view class="earrow" aria-hidden="true" />
      </view>

      <!-- ⑧ 诊断（副模式隐藏：运维信息对家人没有意义，出问题时也读不懂） -->
      <view v-if="session.isAdmin" class="entry" role="button" :aria-expanded="showDiag" @tap="toggleDiag">
        <view class="emain"><view class="en">诊断</view></view>
        <view class="earrow" :class="{ open: showDiag }" aria-hidden="true" />
      </view>
      <view v-if="showDiag && session.isAdmin" class="diagnostics">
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
            <text class="v mono">{{ showAddr ? connection.lastError.baseUrl : maskUrl(connection.lastError.baseUrl) }}</text>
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

      <!-- 功能入口 -->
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
        <view class="entry-list">
          <view v-for="e in g.items" :key="e.key" class="entry" role="button" @tap="e.go()">
            <view v-if="!session.isAdmin && e.icon" class="eico">
              <image class="action-symbol" :src="`/static/nav/${e.icon}.svg`" aria-hidden="true" />
            </view>
            <view class="emain">
              <view class="en">{{ e.label }}</view>
              <view class="em">{{ e.hint }}</view>
            </view>
            <view class="earrow" aria-hidden="true" />
          </view>
        </view>
      </template>

      <!-- ⑧ 主模式入口。副模式只看到一行灰字，主模式看到「退出管理员」 -->
      <view class="adminbar">
        <template v-if="session.isAdmin">
          <text class="admin-on">管理员模式 · 剩 {{ Math.round(session.sessionRemainMs() / 3600000) }} 小时</text>
          <text class="admin-link" @tap="exitAdmin">退出管理员</text>
        </template>
        <text v-else class="admin-link" role="button" @tap="openAdmin">切换管理员</text>
      </view>

      <view class="footer">
        <text>卸载应用会清除本机配置和备份记录。</text>
      </view>
    </view>

    <TabBar current="me" />
  </view>

  <!-- 管理员密码 -->
  <view v-if="showPwd" class="mask" @tap="showPwd = false">
    <view class="sheet" @tap.stop>
      <view class="sheet-title">切换管理员</view>
      <view class="note" style="margin-top: 0">
        验证密码后可管理家庭设备和备份设置。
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
      <view class="recover-link" @tap="recoverPassword">忘记密码？</view>
      <view class="btnrow" style="margin-top: 14px">
        <view class="btn ghost" @tap="showPwd = false">取消</view>
        <view class="btn" :class="{ disabled: pwdBusy || !pwd }" @tap="submitPwd">
          {{ pwdBusy ? '验证中…' : '进入' }}
        </view>
      </view>
    </view>
  </view>

  <!-- 修改管理员密码 -->
  <view v-if="showPwdChange" class="mask" @tap="showPwdChange = false">
    <view class="sheet" @tap.stop>
      <view class="sheet-title">修改管理员密码</view>
      <view class="note" style="margin-top: 0">
        所有设备下次登录时都需要新密码。当前会话仍然有效。
      </view>
      <view class="field">
        <text class="label">当前密码</text>
        <input v-model="pwdOld" password placeholder="没设过就留空" :focus="showPwdChange" />
      </view>
      <view class="field">
        <text class="label">新密码</text>
        <input v-model="pwdNew" password placeholder="建议 6 位以上，别用生日" @confirm="submitPwdChange" />
      </view>
      <view class="field">
        <text class="label">再输一次</text>
        <input v-model="pwdNew2" password placeholder="和新密码一致" @confirm="submitPwdChange" />
      </view>
      <view v-if="pwdChangeError" class="note" style="color: var(--danger)">{{ pwdChangeError }}</view>
      <view class="btnrow" style="margin-top: 14px">
        <view class="btn ghost" @tap="showPwdChange = false">取消</view>
        <view class="btn" :class="{ disabled: pwdChangeBusy || !pwdNew }" @tap="submitPwdChange">
          {{ pwdChangeBusy ? '提交中…' : '保存' }}
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.recover-link { padding: 12px 0; text-align: right; color: var(--primary-dark); font-size: 14px; }
.update-card { margin: 8px 0 18px; padding: 16px; border: 1px solid var(--line); border-radius: 20px; background: var(--surface-warm); }
.update-title { color: var(--text); font-weight: 700; font-size: 16px; }
.update-version { margin-left: 6px; color: var(--primary-dark); }
.update-meta, .update-hint, .update-progress { margin-top: 7px; color: var(--text-secondary); font-size: 12px; line-height: 1.55; }
.update-notes { max-height: 180px; margin-top: 12px; padding: 10px; border-radius: 12px; background: var(--paper); color: var(--text); font-size: 13px; white-space: pre-wrap; }
.update-actions { display: flex; gap: 10px; margin-top: 14px; }
.update-actions .btn { flex: 1; text-align: center; }
.update-actions .btn:not(.ghost) { background: var(--cta-bg); color: var(--cta-fg); }
.connection-summary {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 17px 15px 17px 20px;
  border-radius: 25px;
  background: radial-gradient(ellipse at 85% 20%, var(--primary-line), transparent 68%), linear-gradient(120deg,var(--paper),var(--surface-warm));
  color: var(--text);
}
.connection-summary:active { opacity: .85; }
.device-copy { flex: 1; min-width: 0; }
.device-status {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 550;
  color: var(--sub);
}
.status-dot { width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--decor-ink, var(--primary)); }
.connection-summary.connected .status-dot { background: var(--st-done); }
.connection-summary.err .status-dot { background: var(--danger); }
.device-name { margin: 5px 0 4px; font-size: 22px; font-weight: 700; line-height: 1.25; }
.device-route { color: var(--sub); font-size: 14px; overflow-wrap: anywhere; word-break: break-word; }
.latency { white-space: nowrap; font-variant-numeric: tabular-nums; }
.server-art { flex: none; width: 108px; height: 88px; }
.conn-detail {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--paper);
}
.connection-details { padding-top: 8px; }
.server-details, .preferences, .diagnostics, .trash-details {
  padding: 4px 0 14px;
  border-bottom: 1px solid var(--line);
}
.settings-page .sect {
  margin: 25px 0 4px;
  align-items: center;
  font-size: 15px;
  font-weight: 650;
  color: var(--text);
}
.settings-page .sect .more {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  margin: -8px 0;
  padding: 0 2px 0 12px;
  color: var(--primary-dark);
  font-size: 14px;
}
.settings-page .preferences .sect { margin: 18px 0 10px; }
.settings-page .rows, .settings-page .note:not(.warn), .sheet .note {
  background: transparent;
  border: 0;
  border-radius: 0;
  box-shadow: none;
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}
.settings-page .note:not(.warn), .sheet .note { padding: 9px 0; font-size: 14px; color: var(--sub); overflow-wrap: anywhere; }
.settings-page .row { padding: 13px 0; }
.settings-page .row .n, .settings-page .row .m, .settings-page .kv .v {
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  overflow: visible;
}
.settings-page .row .m { font-size: 13px; }
.settings-page .seg { margin-bottom: 0; }
.settings-page .seg .item { min-width: 0; min-height: 42px; }
.settings-page .chip { font-size: 14px; padding: 10px 12px; }
.settings-page .capabilities { margin-top: 6px; }
.capabilities .chip {
  padding: 6px 10px;
  background: var(--soft);
  color: var(--muted);
  border: 0;
  box-shadow: none;
  font-size: 13px;
  transform: none;
}
.capabilities .chip.on { background: var(--surface-cool, var(--soft)); color: var(--text); }
/* —— 主模式入口：副模式看到的是一行几乎不存在的灰字 —— */
.adminbar {
  margin-top: 22px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-height: 22px;
}
.admin-link {
  font-size: 14px;
  color: var(--sub);
  padding: 12px 16px;
}
.admin-on {
  font-size: 13px;
  color: var(--muted);
}
.admin-on + .admin-link { color: var(--primary-dark); }
/* —— 弹层 —— */
.mask {
  position: fixed;
  inset: 0;
  background: rgba(25, 22, 18, .42);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 100;
}
.sheet {
  width: 100%;
  max-width: 420px;
  max-height: 100%;
  box-sizing: border-box;
  overflow-y: auto;
  background: var(--paper);
  color: var(--text);
  border-radius: 20px;
  box-shadow: var(--sh-2);
  padding: 20px;
}
.sheet-title { font-size: 20px; font-weight: 650; }
.sheet .btn { border-radius: var(--r-lg); box-shadow: none; font-size: 15px; }
.sheet .btn:not(.ghost):not(.disabled) { background: var(--cta-bg); color: var(--cta-fg); }
.entry {
  display: flex;
  align-items: center;
  gap: 13px;
  min-height: 54px;
  box-sizing: border-box;
  padding: 14px;
  background: var(--paper);
  border-radius: 19px;
  margin-bottom: 7px;
}
.entry:active { background: var(--tint); }
.eico {
  flex: none;
  width: 39px;
  height: 39px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--soft);
}
.entry-list .eico { background: var(--surface-cool, var(--soft)); }
.entry .eico { border-radius: 13px; }
.entry-list .entry:first-child .eico { background: var(--primary-soft); }
.eico .action-symbol { filter: var(--icon-filter); width: 21px; height: 21px; }
.timeline-entry-mark { font-size: 21px; line-height: 1; color: var(--primary-dark); }
.emain {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.en {
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
}
.em {
  margin-top: 2px;
  font-size: 14px;
  color: var(--muted);
}
.earrow {
  flex: none;
  width: 8px;
  height: 8px;
  margin-right: 3px;
  border: solid currentColor;
  border-width: 1.7px 1.7px 0 0;
  transform: rotate(45deg);
  color: var(--muted);
}
.earrow.open { transform: rotate(135deg); }
.conn-detail .earrow { transform: rotate(135deg); color: var(--primary-dark); margin: 0 0 3px; }
.conn-detail .earrow.open { transform: rotate(-45deg); margin: 3px 0 0; }
.kv-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 0;
  border-bottom: 1px solid var(--hair);
  font-size: 14px;
}
.kv-row:last-child {
  border-bottom: 0;
}
.kv-row .k {
  flex: none;
  color: var(--sub);
}
.settings-page .kv { font-size: 14px; }
.kv-row .v, .settings-page .kv .v {
  flex: 1;
  min-width: 0;
  text-align: right;
  font-size: 14px;
  color: var(--text);
  word-break: break-all;
  line-height: 1.6;
}
.kv-row .v.mono, .settings-page .kv .v.mono {
  font-family: var(--mono);
  font-size: 13px;
}
.kv-row .v.bad {
  color: var(--danger);
}
.addr-toggle {
  padding: 12px 0;
  text-align: right;
  font-size: 14px;
  color: var(--primary-dark);
}
.subhead {
  margin: 18px 0 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}
.probe, .rawbox {
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: var(--r-lg);
  background: var(--tint);
  border: 1px solid var(--line);
}
.probelabel, .rawlabel {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-bottom: 5px;
}
.probtext, .rawtext {
  display: block;
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.65;
  color: var(--sub);
  word-break: break-all;
}
.rawlabel { color: var(--danger); }
.footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  font-size: 12px;
  color: var(--muted);
  margin: 3px 0 4px;
  text-align: center;
  line-height: 1.8;
}
/* 回收站行尾的两个动作。做成文字按钮而非胶囊按钮：
   一屏可能有十几行，实心按钮会把列表压得喘不过气 */
.tacts {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.tact {
  font-size: 14px;
  color: var(--primary-dark);
  padding: 12px 8px;
}
.tact.danger {
  color: var(--danger);
}
.btn.ghost.danger-ghost {
  margin-top: 12px;
  color: var(--danger);
}
@media (max-width: 359px) {
  .connection-summary { gap: 6px; padding: 14px 11px 14px 14px; }
  .server-art { width: 90px; height: 80px; }
  .device-name { font-size: 20px; }
  .conn-detail { width: 26px; height: 26px; }
  .settings-page .seg { flex-wrap: wrap; }
  .settings-page .seg .item { flex-basis: 31%; }
  .settings-page .seg .item:first-child:nth-last-child(4),
  .settings-page .seg .item:first-child:nth-last-child(4) ~ .item { flex-basis: 46%; }
  .settings-page .btnrow { flex-wrap: wrap; }
  .settings-page .btnrow > .btn { flex-basis: 128px; }
  .sheet { padding: 16px; }
}
</style>
