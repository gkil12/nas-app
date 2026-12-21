<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useSessionStore } from '../../stores/session';
import { useConnectionStore } from '../../stores/connection';
import { usePlayerStore } from '../../stores/player';
import { haptic } from '../../platform/haptic';
import { canOpen, canSave, downloadUrl, openOnDevice, saveToDevice, type SaveKind } from '../../platform/save';
import { canShareLink, copySharedLink, shareLink } from '../../platform/share';
import { formatBytes, formatCount, formatRelative } from '../../shared/human';
import { startupGate } from '../../core/ready';
import { kindDetail, kindLabel, kindOf, titleOf, type MediaKind } from '../../shared/mediaKind';
import type { FsEntry, FsListResponse, MediaTicket } from '../../api/types';
import type { NasClient } from '../../api/client';

/**
 * 文件库。
 *
 * 和「备份」页（`pages/files`）的分工：那一页管**把手机上的文件传上去**，
 * 这一页管**看 NAS 上已经有什么**。两者都能看到文件，但一台是入口、一台是仓库，
 * 混成一页的结果是「想找一份 PDF」和「想备份一批照片」抢同一个首屏。
 *
 * 数据源只有 `GET /api/v1/fs/list` 一个：它给目录、文件、大小、修改时间，
 * 足够支撑「按路径浏览 + 看大小 + 看类型」这套文件心智。
 * 不给网格视图——一张 2.4 MB 的 PDF 在网格里只能变成一片灰纸，
 * 占地却和图库一样大。
 */

const session = useSessionStore();
const connection = useConnectionStore();

const dir = ref<FsListResponse | null>(null);
const path = ref('');
const loading = ref(false);
const error = ref('');
const kind = ref<'all' | MediaKind>('all');
const keyword = ref('');
const selectedPaths = ref<string[]>([]);
const tagFilter = ref('');
const tagInput = ref('');
const entryTags = ref<Record<string, string[]>>({});
const bulkBusy = ref(false);
/** 一次渲染多少行。上千项的大目录全铺出来会让「显示更多」形同虚设，也会卡住首屏 */
const PAGE = 80;
const shown = ref(PAGE);
let version = 0;
let retryAfterStartup: (() => void) | null = null;

const detail = ref<FsEntry | null>(null);
const player = usePlayerStore();
/** 「保存到手机」的过程状态：跟在详情浮层上，浮层关掉即作废 */
const saving = ref(false);
const savePct = ref(0);
const saveMsg = ref('');
/** 「交给系统打开」的过程状态。与保存分开两套：它们的完成含义完全不同 */
const opening = ref(false);
const openPct = ref(0);
let detailVersion = 0;
const actionBusy = ref<'share' | 'trash' | 'move' | null>(null);
const actionMsg = ref('');
const sharedTicket = ref<MediaTicket | null>(null);
const nativeShare = canShareLink();
const moveOpen = ref(false);
const moveDir = ref<FsListResponse | null>(null);
const moveLoading = ref(false);
const moveError = ref('');
let moveVersion = 0;
const moveWanted = ref('');

// fs/list 的 entry.writable 只描述目录，文件恒为 false；文件动作看父目录和管理员身份。
const writeReady = computed(() => session.isAdmin && Boolean(dir.value?.writable)
  && Boolean(detail.value && !detail.value.isSymlink));
const moveReady = computed(() => writeReady.value && Boolean(connection.ping?.features.fileMove));
const trashReady = computed(() => writeReady.value && Boolean(connection.ping?.features.trash));
const busy = computed(() => saving.value || opening.value || actionBusy.value !== null);
const moveFolders = computed(() => (moveDir.value?.entries ?? []).filter((e) => e.type === 'dir' && !e.isSymlink));
const moveConflict = computed(() => Boolean(detail.value && moveDir.value?.entries.some((e) => e.name === detail.value!.name)));
const sameDirectory = computed(() => moveDir.value?.path === path.value);
const canMoveHere = computed(() => moveReady.value && !busy.value && !moveLoading.value && !moveError.value
  && Boolean(moveDir.value?.writable) && !sameDirectory.value && !moveConflict.value);
const shareExpiry = computed(() => sharedTicket.value
  ? new Date(sharedTicket.value.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '');

function resetDetail(): void {
  detailVersion++;
  moveVersion++;
  detail.value = null;
  actionBusy.value = null;
  actionMsg.value = '';
  sharedTicket.value = null;
  moveOpen.value = false;
  moveDir.value = null;
  moveLoading.value = false;
  moveError.value = '';
  saving.value = false;
  savePct.value = 0;
  opening.value = false;
  openPct.value = 0;
  saveMsg.value = '';
}
function closeDetail(): void {
  // 已提交的写操作不能撤销；等待结果时保留当前目标，避免误以为已取消。
  if (actionBusy.value === 'move' || actionBusy.value === 'trash') return;
  resetDetail();
}
function detailIsCurrent(mine: number, client: NasClient): boolean {
  return detailVersion === mine && Boolean(detail.value) && session.authClient === client;
}
watch(() => session.authClient, resetDetail);

const entries = computed<FsEntry[]>(() => dir.value?.entries ?? []);

/** 文件夹永远排在文件前面，其余按修改时间倒序——和 DSM 的默认一致 */
const ordered = computed<FsEntry[]>(() => {
  const folders = entries.value.filter((e) => e.type === 'dir');
  const files = entries.value.filter((e) => e.type === 'file');
  folders.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  files.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
  return [...folders, ...files];
});

const counts = computed<Record<'all' | MediaKind, number>>(() => {
  const out: Record<'all' | MediaKind, number> = { all: 0, photo: 0, video: 0, audio: 0, doc: 0, other: 0 };
  for (const e of ordered.value) {
    if (e.type === 'dir') continue;
    out.all += 1;
    out[kindOf(e.name)] += 1;
  }
  return out;
});

const filtered = computed<FsEntry[]>(() => {
  const q = keyword.value.trim().toLowerCase();
  return ordered.value.filter((e) => {
    if (q && !e.name.toLowerCase().includes(q)) return false;
    if (tagFilter.value && !(entryTags.value[join(path.value, e.name)] ?? []).includes(tagFilter.value)) return false;
    // 文件夹不受类型筛选影响：把文件夹筛掉，用户就没法往下钻了
    if (kind.value === 'all' || e.type === 'dir') return true;
    return kindOf(e.name) === kind.value;
  });
});

async function loadTags(): Promise<void> {
  const client = session.authClient;
  if (!client) return;
  try {
    const result = await (client as unknown as { request<T>(method: 'GET', path: string): Promise<T> }).request<{ tags?: Record<string, string[]> }>('GET', '/api/v1/files/tags');
    entryTags.value = result.tags ?? {};
  } catch { /* tagging remains optional on older servers */ }
}

const availableTags = computed(() => [...new Set(Object.values(entryTags.value).flat())].sort());
function fullPath(entry: FsEntry): string { return join(path.value, entry.name); }
function toggleSelected(entry: FsEntry): void {
  const full = fullPath(entry);
  selectedPaths.value = selectedPaths.value.includes(full)
    ? selectedPaths.value.filter((item) => item !== full) : [...selectedPaths.value, full];
}
async function bulkMove(): Promise<void> {
  const client = session.authClient;
  if (!client || !selectedPaths.value.length || bulkBusy.value) return;
  const parent = await new Promise<string>((resolve) => uni.showModal({ title: '批量移动', editable: true, placeholderText: '目标目录完整路径', success: (r) => resolve(r.confirm ? r.content.trim() : '') }));
  if (!parent) return;
  bulkBusy.value = true;
  try { await client.batchMoveFiles(selectedPaths.value, parent); selectedPaths.value = []; await load(path.value); uni.showToast({ title: '批量移动已完成', icon: 'none' }); }
  catch (e) { uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' }); }
  finally { bulkBusy.value = false; }
}
async function bulkTags(action: 'add' | 'remove'): Promise<void> {
  const client = session.authClient;
  if (!client || !selectedPaths.value.length || bulkBusy.value) return;
  const tags = tagInput.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  if (!tags.length) { uni.showToast({ title: '请先输入标签', icon: 'none' }); return; }
  bulkBusy.value = true;
  try {
    await client.updateFileTags(selectedPaths.value, tags, action);
    const next = { ...entryTags.value };
    for (const item of selectedPaths.value) next[item] = action === 'add' ? [...new Set([...(next[item] ?? []), ...tags])] : (next[item] ?? []).filter((tag) => !tags.includes(tag));
    entryTags.value = next;
    uni.showToast({ title: action === 'add' ? '标签已添加' : '标签已移除', icon: 'none' });
  } catch (e) { uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' }); }
  finally { bulkBusy.value = false; }
}
async function previewDetail(): Promise<void> {
  const entry = detail.value;
  const client = session.authClient;
  if (!entry || !client || kindOf(entry.name) !== 'doc') return;
  const full = fullPath(entry);
  try { await client.previewFile(full); closeDetail(); uni.navigateTo({ url: `/pages/doc-preview/index?path=${encodeURIComponent(full)}` }); }
  catch (e) { actionMsg.value = e instanceof Error ? e.message : String(e); }
}

const visible = computed(() => filtered.value.slice(0, shown.value));

const folderCount = computed(() => ordered.value.filter((e) => e.type === 'dir').length);

/** 页头副行。没有子目录时不写「0 个目录」——零不是信息，是噪音 */
const headSub = computed(() => {
  if (!dir.value) return '';
  const parts: string[] = [];
  if (folderCount.value) parts.push(`${formatCount(folderCount.value)} 个目录`);
  parts.push(`共 ${formatCount(dir.value.entries.length)} 项`);
  return parts.join(' · ');
});
const summary = computed(() => keyword.value.trim() || kind.value !== 'all'
  ? `显示 ${formatCount(filtered.value.length)} 项` : '按修改时间');

/** 面包屑：根之前的部分不显示（虚拟根对用户没有意义），只从当前根开始 */
const crumbs = computed(() => {
  const root = startPath();
  const rest = path.value.startsWith(root) ? path.value.slice(root.length) : path.value;
  const names = rest.split('/').filter(Boolean);
  // 根这一格写「根目录」而不是虚拟路径段：`/photo` 是配置里的挂载名，
  // 对用户来说是内部细节，写出来只会让人以为进错了地方
  const out: Array<{ label: string; path: string }> = [{ label: '根目录', path: root }];
  let acc = root.replace(/\/$/, '');
  for (const name of names) {
    acc = `${acc}/${name}`;
    out.push({ label: name, path: acc });
  }
  return out;
});

const canGoUp = computed(() => path.value !== startPath() && Boolean(dir.value?.parent));

const chips = computed(() => {
  const list: Array<{ key: 'all' | MediaKind; label: string; n: number }> = [
    { key: 'all', label: '全部', n: counts.value.all },
    { key: 'photo', label: kindLabel('photo'), n: counts.value.photo },
    { key: 'video', label: kindLabel('video'), n: counts.value.video },
    { key: 'audio', label: kindLabel('audio'), n: counts.value.audio },
    { key: 'doc', label: kindLabel('doc'), n: counts.value.doc },
  ];
  // 0 项的类型不占位置：一排「照片 0 视频 0」比没有这一行更让人困惑
  return list.filter((c) => c.key === 'all' || c.n > 0);
});

function startPath(): string {
  return (session.isAdmin ? session.rootVirtual : session.memberBase) || '';
}

let pageVisible = false;
let mutationRevision = 0;
let listingRevision = 0;
onShow(() => {
  pageVisible = true;
  void loadTags();
  // 保留目录；隐藏期间完成的写操作需要在回来时补刷新。
  if (!loading.value && (!dir.value || listingRevision !== mutationRevision)) {
    void load(dir.value ? path.value : undefined);
  }
});
watch([() => session.authClient, () => session.isAdmin, () => session.memberBase, () => session.rootVirtual], () => {
  if (!startupGate.isOpen) return;
  cancelLoad();
  dir.value = null;
  path.value = '';
  keyword.value = '';
  kind.value = 'all';
  shown.value = PAGE;
  if (pageVisible) void load();
});
function cancelLoad(): void {
  version++;
  retryAfterStartup?.();
  retryAfterStartup = null;
  loading.value = false;
  resetDetail();
}
function leavePage(): void {
  pageVisible = false;
  cancelLoad();
}
onHide(leavePage);
onUnload(leavePage);

async function load(target?: string): Promise<void> {
  // 冷启动先等启动序列（见 `core/ready.ts`）。不等的话这一眼读到的 null 就是终审：
  // 页面永久停在「请先连接 NAS」，只能手点重试。等待期间亮着「正在读取目录…」——
  // 那才是此刻的真实情况，而不是「没连上」。
  const mine = ++version;
  retryAfterStartup?.();
  retryAfterStartup = null;
  loading.value = true;
  error.value = '';
  const ready = await startupGate.wait();
  if (mine !== version) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    loading.value = false;
    error.value = '正在连接 NAS，请稍候…';
    retryAfterStartup = startupGate.onOpen(() => {
      retryAfterStartup = null;
      void load(target);
    });
    return;
  }

  const client = session.authClient;
  if (!client) {
    loading.value = false;
    error.value = '请先连接 NAS';
    return;
  }
  error.value = '';
  try {
    const revision = mutationRevision;
    const next = await client.listDir((target ?? startPath()) || undefined);
    if (mine !== version) return;
    listingRevision = revision;
    dir.value = next;
    path.value = next.path;
    shown.value = PAGE;
    keyword.value = '';
  } catch (e) {
    if (mine !== version) return;
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (mine === version) loading.value = false;
  }
}

function open(entry: FsEntry): void {
  haptic();
  if (entry.type === 'dir') {
    void load(join(path.value, entry.name));
    return;
  }
  resetDetail();
  detail.value = entry;
}

function up(): void {
  // 刷新或点击面包屑后，访问历史不一定是当前目录的上一级。
  const parent = dir.value?.parent;
  if (!canGoUp.value || !parent) return;
  haptic();
  void load(parent);
}

function jump(crumbPath: string): void {
  if (crumbPath === path.value) return;
  haptic();
  void load(crumbPath);
}

function join(base: string, name: string): string {
  return `${base.replace(/\/$/, '')}/${name}`;
}

function pickKind(next: 'all' | MediaKind): void {
  if (next === kind.value) return;
  haptic();
  kind.value = next;
  shown.value = PAGE;
}

function updateKeyword(event: { detail?: unknown; target?: unknown }): void {
  const detail = event.detail as { value?: string } | undefined;
  const target = event.target as { value?: string } | undefined;
  keyword.value = detail?.value ?? target?.value ?? '';
}

function copyPath(): void {
  if (!detail.value) return;
  uni.setClipboardData({
    data: join(path.value, detail.value.name),
    success: () => uni.showToast({ title: '路径已复制', icon: 'none' }),
  });
}

function sizeOf(entry: FsEntry): string {
  // 文件夹没有「大小」可言，右侧留空；副行已经写了「文件夹」，
  // 两处都写等于把同一句话说两遍，还把行撑得更挤
  return entry.type === 'dir' ? '' : formatBytes(entry.size ?? 0);
}

function timeOf(entry: FsEntry): string {
  return entry.mtime ? formatRelative(entry.mtime) : '时间未知';
}

/**
 * 能不能播，只看扩展名 —— 服务端签直链时会再 stat 一次并复核目录权限，
 * 所以这里不需要预先探测。判据与 `mediaKind` 同一套，不另立一份白名单
 * （两套白名单的结局一定是「一个能播一个不能」，而用户看不懂为什么）。
 */
const playKind = computed<'video' | 'audio' | null>(() => {
  if (!detail.value || detail.value.type !== 'file') return null;
  const k = kindOf(detail.value.name);
  return k === 'video' || k === 'audio' ? k : null;
});

function playDetail(): void {
  const entry = detail.value;
  const kind = playKind.value;
  if (!entry || !kind || busy.value) return;
  haptic();
  const full = join(path.value, entry.name);
  resetDetail();
  void player.open({ path: full, name: entry.name, kind });
}

/**
 * 保存到手机。
 *
 * **每次重新签一条直链**，不复用播放器里那条：播放器的链接可能已经开了
 * 十几分钟（听播客），早过期了。保存这件事跟「当前谁在播」无关，
 * 复用只会得到一条 403 和一句莫名其妙的报错。
 */
const saveKind = computed<SaveKind | null>(() => (detail.value ? kindOf(detail.value.name) : null));

/** 这台设备有没有「保存」这条路。App 端只有图片/视频能进相册，其余不出现按钮 */
const saveReady = computed(() => Boolean(saveKind.value && canSave(saveKind.value)));

const saveLabel = computed(() => {
  if (!saving.value) return '保存到手机';
  return savePct.value ? `正在保存 ${savePct.value}%` : '正在保存…';
});

/**
 * App 端「在系统打开」：PDF / 文档 / 压缩包的出口。
 *
 * 只在 App 端出现 —— H5 那边浏览器下载本来就通，`canOpen()` 在 H5 直接返回 false。
 * 与「保存」分成两颗按钮，因为完成后的含义不同：一颗是"进了相册"，
 * 另一颗只是"交给系统应用了"，文件还在应用目录里。
 */
const openReady = computed(() => Boolean(
  detail.value && (saveKind.value === 'doc' || saveKind.value === 'other') && canOpen(),
));

const openLabel = computed(() => {
  if (!opening.value) return '在系统打开';
  return openPct.value ? `正在打开 ${openPct.value}%` : '正在打开…';
});

async function saveDetail(): Promise<void> {
  const entry = detail.value;
  const kind = saveKind.value;
  if (!entry || !kind || busy.value) return;
  const mine = detailVersion;
  const client = session.authClient;
  if (!client) {
    saveMsg.value = '请先连接 NAS';
    return;
  }
  haptic();
  saving.value = true;
  savePct.value = 0;
  saveMsg.value = '';
  try {
    const ticket = await client.mediaTicket(join(path.value, entry.name));
    if (!detailIsCurrent(mine, client)) return;
    const out = await saveToDevice({
      url: ticket.url,
      name: entry.name,
      kind,
      // 只在 App 端会来：H5 交给浏览器后就不再归我们管，进度在下载管理器里
      onProgress: (got, total) => {
        if (!detailIsCurrent(mine, client)) return;
        // 停在 99 而不是 100：写 100% 却还没落盘的这两秒，用户会以为卡死了
        savePct.value = total > 0 ? Math.min(99, Math.round((got / total) * 100)) : 0;
      },
    });
    if (!detailIsCurrent(mine, client)) return;
    saveMsg.value = out.message;
    if (out.ok) uni.showToast({ title: out.via === 'album' ? '已存入相册' : '已开始下载', icon: 'none' });
  } catch (e) {
    if (detailIsCurrent(mine, client)) saveMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (detailIsCurrent(mine, client)) {
      saving.value = false;
      savePct.value = 0;
    }
  }
}

/**
 * 交给系统打开（App 端 PDF / 压缩包）。
 *
 * 和保存一样每次重签直链；进度只用于"下载那一段"，交给系统之后就不归我们管了。
 * 失败时把话说明白：是下载失败、还是这台设备没有能打开它的应用。
 */
async function openDetail(): Promise<void> {
  const entry = detail.value;
  const kind = saveKind.value;
  if (!entry || !kind || busy.value) return;
  const mine = detailVersion;
  const client = session.authClient;
  if (!client) {
    saveMsg.value = '请先连接 NAS';
    return;
  }
  haptic();
  opening.value = true;
  openPct.value = 0;
  saveMsg.value = '';
  try {
    const ticket = await client.mediaTicket(join(path.value, entry.name));
    if (!detailIsCurrent(mine, client)) return;
    const out = await openOnDevice({
      url: ticket.url,
      name: entry.name,
      kind,
      onProgress: (got, total) => {
        if (!detailIsCurrent(mine, client)) return;
        openPct.value = total > 0 ? Math.min(99, Math.round((got / total) * 100)) : 0;
      },
    });
    if (!detailIsCurrent(mine, client)) return;
    saveMsg.value = out.message;
    if (out.ok) uni.showToast({ title: '已交给系统打开', icon: 'none' });
  } catch (e) {
    if (detailIsCurrent(mine, client)) saveMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (detailIsCurrent(mine, client)) {
      opening.value = false;
      openPct.value = 0;
    }
  }
}

async function prepareShare(): Promise<void> {
  const entry = detail.value;
  const client = session.authClient;
  if (!entry || !client || busy.value) return;
  const mine = detailVersion;
  actionBusy.value = 'share';
  actionMsg.value = '';
  sharedTicket.value = null;
  try {
    const ticket = await client.mediaTicket(join(path.value, entry.name));
    if (!detailIsCurrent(mine, client)) return;
    sharedTicket.value = { ...ticket, url: downloadUrl(ticket.url) };
  } catch (e) {
    if (detailIsCurrent(mine, client)) actionMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (detailIsCurrent(mine, client)) actionBusy.value = null;
  }
}

async function sendShare(system = false): Promise<void> {
  const ticket = sharedTicket.value;
  const entry = detail.value;
  if (!ticket || !entry || busy.value) return;
  if (Date.now() >= ticket.expiresAt) {
    sharedTicket.value = null;
    actionMsg.value = '链接已过期，请重新生成';
    return;
  }
  const mine = detailVersion;
  const result = system ? await shareLink(entry.name, ticket.url) : await copySharedLink(ticket.url);
  if (mine === detailVersion && detail.value) actionMsg.value = result.message;
}

function openMove(): void {
  if (!moveReady.value || busy.value) return;
  moveOpen.value = true;
  void browseMove(path.value);
}
function closeMove(): void {
  if (actionBusy.value === 'move') return;
  moveVersion++;
  moveOpen.value = false;
  moveLoading.value = false;
  moveError.value = '';
}
function enterMoveFolder(name: string): void {
  if (moveDir.value) void browseMove(join(moveDir.value.path, name));
}
async function browseMove(target: string): Promise<void> {
  const client = session.authClient;
  if (!client || !moveOpen.value || actionBusy.value === 'move') return;
  const mine = ++moveVersion;
  const current = detailVersion;
  moveWanted.value = target;
  moveLoading.value = true;
  moveError.value = '';
  moveDir.value = null;
  try {
    const listing = await client.listDir(target);
    if (mine !== moveVersion || !moveOpen.value || !detailIsCurrent(current, client)) return;
    moveDir.value = listing;
  } catch (e) {
    if (mine === moveVersion && moveOpen.value && detailIsCurrent(current, client)) {
      moveError.value = e instanceof Error ? e.message : String(e);
    }
  } finally {
    if (mine === moveVersion) moveLoading.value = false;
  }
}
async function moveDetail(): Promise<void> {
  const entry = detail.value;
  const client = session.authClient;
  const parent = moveDir.value?.path;
  if (!entry || !client || !parent || !canMoveHere.value) return;
  const mine = detailVersion;
  const full = join(path.value, entry.name);
  const source = path.value;
  actionBusy.value = 'move';
  moveError.value = '';
  try {
    await client.moveFile(full, parent);
    if (session.authClient === client) {
      mutationRevision++;
      if (player.current?.path === full) player.close();
      // A committed mutation still invalidates the cached directory after its detail sheet closes.
      if (!detailIsCurrent(mine, client)) {
        if (pageVisible) void load(path.value);
        return;
      }
    }
    if (!detailIsCurrent(mine, client)) return;
    resetDetail();
    uni.showToast({ title: '已移动到所选目录', icon: 'none' });
    await load(source);
  } catch (e) {
    if (detailIsCurrent(mine, client)) moveError.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (detailIsCurrent(mine, client)) actionBusy.value = null;
  }
}
async function trashDetail(): Promise<void> {
  const entry = detail.value;
  const client = session.authClient;
  if (!entry || !client || !trashReady.value || busy.value) return;
  const mine = detailVersion;
  const full = join(path.value, entry.name);
  const source = path.value;
  actionBusy.value = 'trash';
  actionMsg.value = '';
  try {
    const confirmed = await new Promise<boolean>((resolve, reject) => uni.showModal({
      title: '移入回收站',
      content: `将「${entry.name}」移入回收站？之后可在「我的 → 回收站」恢复。`,
      confirmText: '移入回收站',
      confirmColor: '#c64a43',
      success: (result) => resolve(result.confirm),
      fail: reject,
    }));
    if (!confirmed || !detailIsCurrent(mine, client)) return;
    const result = await client.deleteFile(full);
    if (session.authClient === client) {
      mutationRevision++;
      if (player.current?.path === full) player.close();
      // A committed mutation still invalidates the cached directory after its detail sheet closes.
      if (!detailIsCurrent(mine, client)) {
        if (pageVisible) void load(path.value);
        return;
      }
    }
    if (!detailIsCurrent(mine, client)) return;
    resetDetail();
    uni.showToast({ title: `已移入回收站，保留 ${result.retentionDays} 天`, icon: 'none' });
    await load(source);
  } catch (e) {
    if (detailIsCurrent(mine, client)) actionMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (detailIsCurrent(mine, client)) actionBusy.value = null;
  }
}

function toneOf(entry: FsEntry): string {
  return entry.type === 'dir' ? 'dir' : kindOf(entry.name);
}
</script>

<template>
  <view class="page files-page">
    <view class="body">
      <AppHeader
        title="文件"
        :subtitle="headSub"
        :back-to-parent="canGoUp"
        action="⟳"
        action-label="刷新"
        @action="load(path || startPath())"
        @back="up"
      />

      <view class="sbox">
        <image class="sicon" src="/static/nav/search.svg" aria-hidden="true" />
        <input
          class="sinput"
          type="text"
          :value="keyword"
          placeholder="在当前目录搜索文件名"
          aria-label="搜索文件名"
          confirm-type="search"
          @input="updateKeyword"
        />
        <text v-if="keyword" class="sclear" role="button" aria-label="清空搜索" @tap="keyword = ''">×</text>
      </view>

      <view v-if="counts.all" class="chips">
        <view
          v-for="chip in chips"
          :key="chip.key"
          class="chip"
          :class="{ on: chip.key === kind }"
          role="button"
          :aria-pressed="chip.key === kind"
          :aria-label="`${chip.label} ${chip.n}`"
          @tap="pickKind(chip.key)"
        >
          <text>{{ chip.label }}</text>
          <text class="n">{{ chip.n }}</text>
        </view>
      </view>

      <view v-if="availableTags.length" class="chips">
        <view class="chip" :class="{ on: !tagFilter }" @tap="tagFilter = ''">全部标签</view>
        <view v-for="tag in availableTags" :key="tag" class="chip" :class="{ on: tagFilter === tag }" @tap="tagFilter = tag">#{{ tag }}</view>
      </view>
      <view v-if="selectedPaths.length" class="bulk-bar">
        <text>已选 {{ selectedPaths.length }} 项</text>
        <input v-model="tagInput" class="tag-input" placeholder="标签" />
        <view class="bulk-action" @tap="bulkTags('add')">加标签</view>
        <view class="bulk-action" @tap="bulkTags('remove')">移除标签</view>
        <view class="bulk-action" @tap="bulkMove">移动</view>
        <view class="bulk-action" @tap="selectedPaths = []">取消</view>
      </view>

      <view class="fbar">
        <view class="bc">
          <text v-for="(crumb, i) in crumbs" :key="crumb.path" class="crumb-wrap">
            <text v-if="i" class="sp">/</text>
            <text class="crumb" :class="{ on: i === crumbs.length - 1 }" @tap="jump(crumb.path)">{{ crumb.label }}</text>
          </text>
        </view>
        <text v-if="dir" class="cnt">{{ summary }}</text>
      </view>

      <view v-if="loading && !dir" class="state-card">正在读取目录…</view>

      <view v-else-if="error && !dir" class="state-card">
        <text class="state-title">暂时读不到这个目录</text>
        <text class="state-desc">{{ error }}</text>
        <view class="retry" @tap="load(path || startPath())">重试</view>
      </view>

      <template v-else>
        <view v-if="error" class="inline-error">{{ error }}</view>

        <view v-if="visible.length" class="set">
          <view
            v-for="entry in visible"
            :key="entry.name"
            class="flr"
            :class="{ selected: selectedPaths.includes(fullPath(entry)) }"
            role="button"
            :aria-label="entry.name"
            @tap="open(entry)"
            @longpress="toggleSelected(entry)"
          >
            <view class="select-box" role="checkbox" :aria-checked="selectedPaths.includes(fullPath(entry))" @tap.stop="toggleSelected(entry)">✓</view>
            <view class="fic" :class="toneOf(entry)" aria-hidden="true">
              <image v-if="toneOf(entry) === 'photo'" class="photo-symbol" src="/static/nav/media.svg" />
            </view>
            <view class="m">
              <text class="n">{{ entry.name }}</text>
              <text class="d">{{ entry.type === 'dir' ? '文件夹' : kindDetail(entry.name) }} · {{ timeOf(entry) }}</text>
            </view>
            <text v-if="sizeOf(entry)" class="sz">{{ sizeOf(entry) }}</text>
            <view v-else class="chevron" aria-hidden="true" />
          </view>
        </view>

        <view v-if="filtered.length > visible.length" class="more" @tap="shown += PAGE">
          还有 {{ formatCount(filtered.length - visible.length) }} 项 · 显示更多
        </view>

        <EmptyState
          v-if="!visible.length"
          :icon="keyword || kind !== 'all' ? '⌕' : '▱'"
          :title="keyword || kind !== 'all' ? '没有符合条件的文件' : '这个目录是空的'"
          :desc="keyword || kind !== 'all' ? '换个关键词，或将文件类型切回「全部」。' : '从手机备份或在 DSM 中添加文件后，就能在这里看到。'"
          :action-text="keyword || kind !== 'all' ? '清空筛选' : ''"
          @action="keyword = ''; kind = 'all'"
        />

        <view v-if="visible.length" class="tips">
          点开文件可查看详情、分享链接或播放音视频。
          <text v-if="session.isAdmin">移入回收站的文件可在「我的」恢复。</text>
        </view>
      </template>
    </view>

    <TabBar current="files" />

    <view v-if="detail && !moveOpen" class="mask" @tap="closeDetail">
      <view class="det" @tap.stop>
        <view class="det-hd">
          <view class="fic" :class="toneOf(detail)" aria-hidden="true">
            <image v-if="toneOf(detail) === 'photo'" class="photo-symbol" src="/static/nav/media.svg" />
          </view>
          <view class="det-title">
            <text class="n">{{ detail.name }}</text>
            <text class="d">{{ kindDetail(detail.name) }}</text>
          </view>
          <view class="close" role="button" aria-label="关闭" @tap="closeDetail">×</view>
        </view>

        <view class="dl">
          <view class="dr"><text class="k">大小</text><text class="v">{{ formatBytes(detail.size ?? 0) }} · {{ (detail.size ?? 0).toLocaleString() }} 字节</text></view>
          <view class="dr"><text class="k">修改</text><text class="v">{{ timeOf(detail) }}</text></view>
          <view class="dr"><text class="k">位置</text><text class="v path">{{ path }}</text></view>
          <view class="dr"><text class="k">操作</text><text class="v">{{ writeReady ? '可移动和回收' : '仅查看与下载' }}</text></view>
        </view>

        <!--
          主按钮只有一颗，选的是「这类文件最想干的事」：
          音视频 → 播放；照片/文档/其他 → 保存到手机。
          两颗都涂成主色等于没有主次，用户会以为必须点第一个才对。
        -->
        <view v-if="playKind" class="act" :class="{ disabled: busy }" role="button" :aria-disabled="busy" @tap="playDetail">
          <text>播放</text>
        </view>
        <view
          v-if="saveReady"
          class="act"
          :class="{ 'act-quiet': playKind, disabled: busy }"
          role="button"
          :aria-disabled="busy"
          @tap="saveDetail"
        >
          <text>{{ saveLabel }}</text>
        </view>
        <view
          v-if="openReady"
          class="act"
          :class="{ 'act-quiet': playKind, disabled: busy }"
          role="button"
          :aria-disabled="busy"
          @tap="openDetail"
        >
          <text>{{ openLabel }}</text>
        </view>
        <view v-if="kindOf(detail.name) === 'doc'" class="file-tool preview-tool" role="button" @tap="previewDetail">在线预览</view>
        <view class="file-tools">
          <view class="file-tool" :class="{ disabled: busy }" role="button" :aria-disabled="busy" @tap="prepareShare">
            {{ actionBusy === 'share' ? '正在生成…' : sharedTicket ? '重新生成链接' : '分享链接' }}
          </view>
          <view v-if="moveReady" class="file-tool" :class="{ disabled: busy }" role="button" :aria-disabled="busy" @tap="openMove">移动文件</view>
          <view v-if="trashReady" class="file-tool danger" :class="{ disabled: busy }" role="button" :aria-disabled="busy" @tap="trashDetail">
            {{ actionBusy === 'trash' ? '正在处理…' : '移入回收站' }}
          </view>
        </view>
        <view v-if="sharedTicket" class="share-box">
          <text class="share-heading">分享链接 · {{ shareExpiry }} 到期</text>
          <text class="det-note">获得链接的人可下载此文件。链接约 5 分钟内有效，过期后请重新生成。</text>
          <text class="share-url" selectable>{{ sharedTicket.url }}</text>
          <view class="share-buttons">
            <view class="file-tool" role="button" @tap="sendShare(false)">复制链接</view>
            <view v-if="nativeShare" class="file-tool" role="button" @tap="sendShare(true)">系统分享</view>
          </view>
        </view>
        <view class="copy-path" role="button" @tap="copyPath">复制完整路径</view>
        <view v-if="actionMsg || saveMsg" class="save-note" aria-live="polite">{{ actionMsg || saveMsg }}</view>
        <view v-else class="det-note">
          {{ saveReady ? '保存下来的是副本，NAS 上的原件不受影响。'
            : openReady ? '会交给系统的应用打开；要长期保存，用系统里的另存或分享。'
              : '手机端照片与视频可存入相册；其他文件可用分享链接在浏览器下载。' }}
        </view>
      </view>
    </view>

    <view v-if="detail && moveOpen" class="mask" @tap="closeMove">
      <view class="det move-panel" @tap.stop>
        <view class="det-hd">
          <view class="det-title"><text class="n">移动文件</text><text class="d">{{ detail.name }}</text></view>
          <view class="close" role="button" aria-label="关闭目录选择" @tap="closeMove">×</view>
        </view>
        <view class="move-nav">
          <view role="button" @tap="browseMove(startPath())">根目录</view>
          <view v-if="moveDir?.parent && moveDir.path !== startPath()" role="button" @tap="browseMove(moveDir.parent)">↑ 上一级</view>
        </view>
        <text class="move-path">{{ moveDir?.path || moveWanted }}</text>
        <view v-if="moveLoading" class="move-message">正在读取目录…</view>
        <view v-else-if="moveError" class="move-message move-error" aria-live="polite">
          {{ moveError }}
          <text class="move-retry" role="button" @tap="browseMove(moveWanted)">重新读取</text>
        </view>
        <view v-else class="move-dirs">
          <view v-for="folder in moveFolders" :key="folder.name" class="move-dir" role="button" @tap="enterMoveFolder(folder.name)">
            <view class="fic dir" aria-hidden="true" /><text class="folder-name">{{ folder.name }}</text><view class="chevron" aria-hidden="true" />
          </view>
          <view v-if="!moveFolders.length" class="move-message">此处没有子目录，可以选择当前目录。</view>
        </view>
        <view class="move-message">
          {{ sameDirectory ? '文件已在当前目录，请选择另一个目录。' : moveConflict ? '此处已有同名项目，请换一个目录。' : moveDir && !moveDir.writable ? '当前目录不可写，请选择其他目录。' : '保持原文件名移动，同名文件不会被覆盖。' }}
        </view>
        <view class="act" :class="{ disabled: !canMoveHere }" role="button" :aria-disabled="!canMoveHere" @tap="moveDetail">
          {{ actionBusy === 'move' ? '正在移动，请稍候…' : '移动到这里' }}
        </view>
        <view class="copy-path" role="button" @tap="closeMove">返回文件详情</view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.files-page {
  background: var(--bg);
}

/* —— 面包屑 —— */
.bc {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 6px;
  font-size: 13px;
  color: var(--primary-dark);
}
.crumb-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
}
.crumb {
  max-width: 142px;
  padding: 7px 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.crumb.on {
  color: var(--text);
  font-weight: 600;
}
.sp {
  color: var(--muted);
}

/* —— 搜索 —— */
.sbox {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 46px;
  padding: 0 14px;
  border-radius: var(--r-lg);
  background: var(--soft);
}
.sbox:focus-within { box-shadow: inset 0 0 0 1px var(--primary); }
.sicon {
  width: 20px;
  height: 20px;
  flex: none;
  filter: var(--icon-filter);
}
.sinput {
  flex: 1;
  min-width: 0;
  height: 40px;
  font-size: 14px;
  color: var(--text);
  background: transparent;
}
.sclear {
  flex: none;
  width: 40px;
  height: 40px;
  margin-right: -10px;
  display: grid;
  place-items: center;
  color: var(--sub);
  font-size: 21px;
}

/* —— 类型筛选 —— */
.files-page .chips {
  display: flex;
  flex-wrap: nowrap;
  gap: 7px;
  margin: 12px 0 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.chips::-webkit-scrollbar {
  display: none;
}
.files-page .chip {
  flex: none;
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 40px;
  padding: 0 13px;
  border: 0;
  border-radius: var(--r-pill);
  box-shadow: none;
  background: var(--paper);
  color: var(--sub);
  font-size: 14px;
}
.files-page .chip.on {
  background: var(--text);
  color: var(--bg);
  font-weight: 600;
}
.chip .n {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.chip.on .n {
  color: inherit;
}

/* —— 计数条 —— */
.fbar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  justify-content: space-between;
  margin: 10px 0 0;
}
.cnt {
  flex: none;
  padding-bottom: 8px;
  font-size: 12px;
  color: var(--muted);
}

/* —— 行 —— */
.set {
  border-bottom: 1px solid var(--hair);
}
.flr {
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 64px;
  padding: 11px 0;
  box-sizing: border-box;
  border-bottom: 1px solid var(--hair);
}
.flr:last-child {
  border-bottom: 0;
}
.flr:active {
  background: var(--tint);
}
.flr.selected { background: var(--primary-soft); }
.select-box { flex: none; width: 20px; height: 20px; border: 1px solid var(--line); border-radius: 50%; color: transparent; text-align: center; font-size: 13px; line-height: 20px; }
.flr.selected .select-box { background: var(--primary); border-color: var(--primary); color: #fff; }
.bulk-bar { display: flex; align-items: center; gap: 6px; margin-top: 10px; padding: 8px; border-radius: var(--r-md); background: var(--primary-soft); color: var(--text); font-size: 12px; flex-wrap: wrap; }
.tag-input { min-width: 70px; flex: 1; height: 30px; padding: 0 6px; background: var(--paper); border-radius: 6px; }
.bulk-action { padding: 7px 8px; border-radius: 6px; background: var(--paper); color: var(--primary-dark); }
.preview-tool { margin-top: 10px; background: var(--primary-soft); color: var(--primary-dark); }
.fic {
  position: relative;
  flex: none;
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border-radius: 11px;
  background: var(--soft);
  color: var(--sub);
}
.fic.dir { background: transparent; color: var(--primary); }
.fic.dir::before, .fic.dir::after {
  content: '';
  position: absolute;
  left: 3px;
  border-radius: 4px;
  background: currentColor;
}
.fic.dir::before { width: 16px; height: 12px; top: 6px; }
.fic.dir::after { width: 32px; height: 22px; top: 10px; }
.fic.photo, .fic.video { background: var(--surface-cool); }
.photo-symbol { width: 22px; height: 22px; filter: var(--icon-filter); }
.fic.video::before {
  content: '';
  margin-left: 3px;
  border-left: 12px solid currentColor;
  border-top: 8px solid transparent;
  border-bottom: 8px solid transparent;
}
.fic.audio { background: var(--surface-warm); color: var(--primary-dark); }
.fic.audio::before {
  content: '';
  width: 3px;
  height: 18px;
  border-radius: 3px;
  background: currentColor;
  box-shadow: -6px 0 0 -0.5px currentColor, 6px 0 0 -0.5px currentColor;
  transform: scaleY(.75);
}
.fic.doc::before, .fic.other::before {
  content: '';
  width: 14px;
  height: 18px;
  border: 1.6px solid currentColor;
  border-radius: 3px;
}
.fic.doc::after {
  content: '';
  position: absolute;
  height: 2px;
  width: 8px;
  background: currentColor;
  box-shadow: 0 4px currentColor;
  transform: translateY(-2px);
}
.chevron {
  flex: none;
  width: 7px;
  height: 7px;
  margin-right: 5px;
  border: solid var(--muted);
  border-width: 1.5px 1.5px 0 0;
  transform: rotate(45deg);
}
.m {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.n {
  font-size: 15px;
  font-weight: 550;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.d {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--muted);
}
.sz {
  flex: none;
  font-size: 12px;
  color: var(--sub);
  font-variant-numeric: tabular-nums;
}

.more {
  margin: 10px 0 0;
  padding: 12px;
  background: var(--soft);
  border-radius: var(--r-md);
  text-align: center;
  font-size: 12px;
  color: var(--primary-dark);
}

.tips {
  margin-top: 14px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}

/* —— 状态 —— */
.state-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 12px;
  padding: 22px 18px;
  align-items: center;
  text-align: center;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.state-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
}
.state-desc {
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--muted);
}
.retry {
  padding: 12px 24px;
  border-radius: var(--r-pill);
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 14px;
}
.inline-error {
  margin: 0 0 8px;
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
}

/* —— 文件详情浮层 —— */
.mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: flex-end;
  background: rgba(12, 15, 36, .48);
}
.det {
  width: 100%;
  max-width: 430px;
  margin: 0 auto;
  padding: 10px 18px calc(16px + var(--safe-b));
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  box-sizing: border-box;
  border-radius: 28px 28px 0 0;
  background: var(--paper);
}
.det::before {
  content: '';
  display: block;
  width: 36px;
  height: 4px;
  border-radius: 4px;
  margin: 0 auto 16px;
  background: var(--line);
}
.det-title .n { font-size: 17px; font-weight: 650; white-space: normal; overflow-wrap: anywhere; }
.det-hd {
  display: flex;
  align-items: center;
  gap: 11px;
}
.det-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.close {
  flex: none;
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--soft);
  color: var(--sub);
  font-size: 17px;
}
.dl {
  margin: 14px 0 4px;
  padding: 4px 0;
  border-top: 1px solid var(--hair);
}
.dr {
  display: flex;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 1px solid var(--hair);
  font-size: 12.5px;
}
.dr:last-child {
  border-bottom: 0;
}
.k {
  flex: none;
  width: 34px;
  color: var(--muted);
  font-size: 11.5px;
}
.v {
  flex: 1;
  min-width: 0;
  color: var(--text);
  word-break: break-all;
}
.v.path {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--sub);
}
.act {
  margin-top: 12px;
  padding: 12px;
  border-radius: var(--r-lg);
  background: var(--cta-bg);
  color: var(--cta-fg);
  text-align: center;
  font-size: 15px;
  font-weight: 600;
}
/* 次要动作：同一张浮层上不能有两个主按钮 —— 播放是主，复制路径是备 */
.act-quiet {
  margin-top: 8px;
  background: var(--primary-soft);
  color: var(--primary-dark);
}
.act:active { opacity: .82; }
.det-note {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--muted);
}
/* 保存的结果比静态说明更重要：用正文色，占同一格 */
.save-note {
  margin-top: 10px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text);
}
.disabled { opacity: 0.45; pointer-events: none; }
.file-tools, .share-buttons { display: flex; gap: 8px; margin-top: 10px; }
.file-tool { flex: 1; padding: 12px 2px; border-radius: var(--r-md); background: var(--soft); color: var(--text); text-align: center; font-size: 13px; }
.file-tool.danger { color: var(--danger); }
.copy-path { padding: 14px 0 4px; color: var(--muted); text-align: center; font-size: 12px; }
.share-box { display: flex; flex-direction: column; margin-top: 12px; padding: 12px; border-radius: var(--r-md); background: var(--tint); }
.share-heading { color: var(--text); font-size: 12.5px; font-weight: 600; }
.share-url { margin-top: 8px; max-height: 48px; overflow-y: auto; overflow-wrap: anywhere; word-break: break-all; color: var(--sub); font-size: 10px; line-height: 1.5; }
.move-nav { display: flex; gap: 20px; margin-top: 12px; color: var(--primary-dark); font-size: 12.5px; }
.move-nav > view { padding: 10px 0; }
.move-path { display: block; margin-bottom: 8px; overflow-wrap: anywhere; color: var(--sub); font-size: 12px; }
.move-dirs { max-height: 36vh; overflow-y: auto; border-top: 1px solid var(--hair); }
.move-dir { display: flex; align-items: center; gap: 12px; min-height: 48px; border-bottom: 1px solid var(--hair); color: var(--primary-dark); font-size: 13px; }
.folder-name { flex: 1; overflow-wrap: anywhere; color: var(--text); }
.move-message { padding: 12px 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
.move-error { color: var(--danger); }
.move-retry { display: block; padding-top: 10px; color: var(--primary-dark); }
@media (max-width: 355px) {
  .files-page .chips { gap: 14px; }
  .flr { gap: 9px; }
  .file-tool { font-size: 12px; }
}
</style>
