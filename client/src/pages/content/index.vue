<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { onBackPress, onHide, onShow, onUnload } from '@dcloudio/uni-app';
import { startupGate } from '../../core/ready';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import LocalThumbBlock from '../../components/LocalThumbBlock.vue';
import PickGrid from '../../components/PickGrid.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useTasksStore } from '../../stores/tasks';
import { useGalleryStore } from '../../stores/gallery';
import { haptic } from '../../platform/haptic';
import { formatBytes, formatCount, formatDateTime } from '../../shared/human';
import { usePickerStore } from '../../stores/picker';
import { inUploadRoots, uploadFolder } from '../../shared/uploadFolder';
import { pointOf } from '../../shared/touchGuard';
import { burstSkipIds, normalizeMedia, type MediaEntry, type RawMediaEntry } from '../../shared/mediascan';
import {
  activeFilterCount,
  facetAlbums,
  facetMonths,
  filterPhotos,
  kindCountsOf,
  monthLabelOf,
  type PhotoFilterState,
  type PhotoKindFilter,
  type PhotoSort,
} from '../../shared/photoFilter';
import {
  isAndroid,
  isIos,
  mediaSourceFileOf,
  type BridgeCapabilities,
} from '../../platform/native-media';
import { sortDirEntries, type DirHandle } from '../../platform/native-dir';
import { dirKeyOf } from '../../shared/dirkey';
import { pickFiles } from '../../platform/uni-source';
import { clearThumbnailDiagnostic, thumbnailDiagnostic } from '../../platform/thumbnail';
import {
  FILE_DIR_RULES,
  backupActionLabel,
  enabledSourceOptions,
  fileAccessNote,
  iosFallbackNote,
  kindOf,
  matchAlbums,
  needsDirectoryGrant,
  sourceName,
  summarizeMatches,
  unmatchedAlbums,
  type AlbumMatch,
  type Platform,
} from '../../shared/familyTargets';
import { createYielder } from '../../shared/yield';
import { mediaSelfTest } from '../../platform/media-selftest';
import { moreLabel, previewUnmatched } from '../../shared/unmatchedAlbums';
import type { SourceId } from '../../shared/familyConfig';
import type { SourceFile } from '../../core/source';

/**
 * 内容页 ——「从微信/QQ 挑东西，传到家里的 NAS」（方案 4.2②）
 *
 * 手动上传单独选目录，不修改家庭自动备份设置。
 *
 * 照片走相册（MediaStore / PhotoKit），文件走目录（SAF / 系统选择器）。
 * 两条路的平台差异与限制，都在 `shared/familyTargets.ts` 里如实描述并显示给用户 ——
 * 这一页的立场是「做不到就说做不到」，而不是给一个点了没反应的按钮。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const tasks = useTasksStore();
const gallery = useGalleryStore();

const platform = computed<Platform>(() => (isAndroid() ? 'android' : isIos() ? 'ios' : 'h5'));

// ——————————————————————————— 来源切换 ———————————————————————————
/** 全库只提供手动挑选，不能参与家庭来源规则或自动扫描。 */
const ALL_IMAGES = 'allImages';
type LocalSource = SourceId | typeof ALL_IMAGES;
const options = computed(() => {
  const enabled = enabledSourceOptions(session.sources);
  return platform.value === 'android' ? [{ id: ALL_IMAGES, name: '全部图片' } as const, ...enabled] : enabled;
});

const current = ref<LocalSource | null>(null);

/** 当前来源。没有任何启用来源时为 null（管理员还没配） */
const activeId = computed<LocalSource | null>(() => {
  if (current.value && options.value.some((o) => o.id === current.value)) return current.value;
  return options.value[0]?.id ?? null;
});

const activeKind = computed(() => (activeId.value ? kindOf(activeId.value) : 'photo'));
const activeLabel = computed(() => activeId.value === ALL_IMAGES ? '全部图片' : (activeId.value ? sourceName(activeId.value) : '内容'));

function switchTo(id: LocalSource): void {
  if (id === activeId.value) return;
  haptic();
  cancelRefresh();
  current.value = id;
  resetPhoto();
  backupNotice.value = '';
  void load();
}

const picker = usePickerStore();
const uploadRoots = computed(() => session.myDirs.filter(d => d.exists).map(d => d.virtual));
const destText = computed(() => (session.storageReady ? '选择上传文件夹' : '尚未分配存放位置'));
let pendingUpload: { id: LocalSource; files: SourceFile[] } | null = null;

// ——————————————————————————— 照片来源 ———————————————————————————
const photoCaps = ref<BridgeCapabilities | null>(null);
const photoNote = ref('');
/** 读不到文件字节时置位：这张卡是「可修」的，不能混进诊断文字里 */
const storageHint = ref(false);
const matches = ref<AlbumMatch[]>([]);
const unmatched = ref<{ id: string; name: string; count: number }[]>([]);
const photoEntries = shallowRef<MediaEntry[]>([]);
// 临时首屏只负责展示。选图、备份、扫描缓存始终使用完整页。
const firstScreen = shallowRef<MediaEntry[]>([]);
const photoActive = ref(false);
const photoBlocks = computed(() => {
  const list = visiblePhotos.value;
  const blocks: MediaEntry[][] = [];
  for (let i = 0; i < list.length; i += 36) blocks.push(list.slice(i, i + 36));
  return blocks;
});
const gridColumns = ref<3 | 4>(3);
const picked = ref<Record<string, boolean>>({});
const photoBusy = ref(false);
const photoLoaded = ref(false);
const totalCount = ref(0);
// 分页按系统返回的原始条数前进。去重和折叠连拍后，网格数量不能充当偏移量。
interface PhotoCursor { albumIndex: number; offset: number; scanned: number }
const firstPhoto = (): PhotoCursor => ({ albumIndex: 0, offset: 0, scanned: 0 });
const photoCursor = ref(firstPhoto());
const remainingPhotos = computed(() => photoCursor.value.albumIndex < matches.value.length
  ? Math.max(0, totalCount.value - photoCursor.value.scanned) : 0);

// ——————————————————————— 本地图片：搜索 / 分类 / 筛选 ———————————————————————
// 一次几万条时，逐屏翻「加载更多」是找不到东西的。筛选是纯函数（shared/photoFilter.ts），
// 这里只负责持有状态；结果 computed 会被 photoBlocks 直接消费，模板不再做 O(n) 过滤。
const photoQuery = ref('');
const photoKindFilter = ref<PhotoKindFilter>('all');
const photoMonthFilter = ref('');
const photoAlbumFilter = ref('');
const photoSort = ref<PhotoSort>('newest');
const photoFilterState = computed<PhotoFilterState>(() => ({
  query: photoQuery.value,
  kind: photoKindFilter.value,
  month: photoMonthFilter.value,
  album: photoAlbumFilter.value,
  sort: photoSort.value,
}));
const photoKindCounts = computed(() => kindCountsOf(photoEntries.value));
const photoMonths = computed(() => facetMonths(photoEntries.value));
const photoAlbums = computed(() => facetAlbums(photoEntries.value));
const photoFilterCount = computed(() => activeFilterCount(photoFilterState.value));
const photoMonthLabels = computed(() => ['全部月份', ...photoMonths.value.map((m) => `${m.label} · ${m.count}`)]);
const photoAlbumLabels = computed(() => ['全部相册', ...photoAlbums.value.map((a) => `${a.label} · ${a.count}`)]);
const photoMonthIndex = computed(() =>
  photoMonthFilter.value ? photoMonths.value.findIndex((m) => m.value === photoMonthFilter.value) + 1 : 0);
const photoAlbumIndex = computed(() =>
  photoAlbumFilter.value ? photoAlbums.value.findIndex((a) => a.value === photoAlbumFilter.value) + 1 : 0);
const photoSortIndex = computed(() => ['newest', 'oldest', 'name'].indexOf(photoSort.value));

function onPickPhotoMonth(e: unknown): void {
  const i = Number((e as { detail?: { value?: string } })?.detail?.value ?? 0);
  photoMonthFilter.value = i > 0 ? (photoMonths.value[i - 1]?.value ?? '') : '';
}
function onPickPhotoAlbum(e: unknown): void {
  const i = Number((e as { detail?: { value?: string } })?.detail?.value ?? 0);
  photoAlbumFilter.value = i > 0 ? (photoAlbums.value[i - 1]?.value ?? '') : '';
}
function onPickPhotoSort(e: unknown): void {
  const i = Number((e as { detail?: { value?: string } })?.detail?.value ?? 0);
  photoSort.value = (['newest', 'oldest', 'name'] as const)[i] ?? 'newest';
}
function clearPhotoFilters(): void {
  photoQuery.value = '';
  photoKindFilter.value = 'all';
  photoMonthFilter.value = '';
  photoAlbumFilter.value = '';
  photoSort.value = 'newest';
}

/** 当前筛选后的图片（photoBlocks、全选、大图列表共用同一份）。 */
const visiblePhotos = computed(() =>
  filterPhotos(firstScreen.value.length ? firstScreen.value : photoEntries.value, photoFilterState.value),
);

// ——————————————————————— 大图查看：左右滑 + 选择 ———————————————————————
// 之前这里只有一张 image，一个 @tap=关闭，既不能滑也不能选。
// 现在 viewerItems 是打开时的一份快照（与当前筛选结果同序），滑动只改 index。
const viewerItems = shallowRef<MediaEntry[]>([]);
const viewerIndex = ref(-1);
const viewerUrl = ref('');
const viewerError = ref('');
const viewerShift = ref(0);
let viewerSeq = 0;
const viewerItem = computed(() => (viewerIndex.value >= 0 ? viewerItems.value[viewerIndex.value] : undefined));
const viewerPicStyle = computed(() => ({ transform: `translateX(${viewerShift.value}px)` }));

/** 每个来源单独记下已加载的网格及对应的读取位置。 */
interface ScanCache {
  at: number;
  caps: BridgeCapabilities | null;
  matches: AlbumMatch[];
  unmatched: { id: string; name: string; count: number }[];
  entries: MediaEntry[];
  total: number;
  cursor: PhotoCursor;
}
const scanCache = new Map<string, ScanCache>();
/** 超过这个岁数就不信缓存了，老老实实重扫。 */
const SCAN_TTL = 90_000;
/** 授权过的机器不必每次回来都问一遍系统（每次都查会走一次跨进程调用）。 */
let permissionGranted = false;
const limitedImages = ref(false);

const matchInfo = computed(() => (activeId.value ? summarizeMatches(matches.value, activeLabel.value) : null));

/** 「没被算进来的相册」默认只列前几个，点一下才全展开（真机上相册名又长又杂） */
const showUnmatched = ref(false);
const unmatchedText = computed(() => previewUnmatched(unmatched.value.map((a) => a.name), showUnmatched.value));
const unmatchedMore = computed(() => moreLabel(unmatched.value.length, showUnmatched.value));
const photoUsable = computed(() => photoCaps.value?.assets === true);
/** 能枚举 ≠ 能读字节。iOS 的 PhotoKit 能列不能读（materialize 未实现），必须分开。 */
const photoReadable = computed(() => photoCaps.value?.randomRead === true);

function resetPhoto(): void {
  photoCaps.value = null;
  photoNote.value = '';
  clearThumbnailDiagnostic();
  matches.value = [];
  unmatched.value = [];
  showUnmatched.value = false;
  firstScreen.value = [];
  photoEntries.value = [];
  picked.value = {};
  photoLoaded.value = false;
  photoCursor.value = firstPhoto();
  storageHint.value = false;
  totalCount.value = 0;
  clearPhotoFilters();
}

/** 每批取多少条。太多会让低端机在解码缩略图时卡住，太少用户要一直点「更多」。 */
const PHOTO_BATCH = 120;

/** 把缓存画到界面上。不置 photoBusy —— 这一步必须是「一帧内完成」的 */
function restoreScan(c: ScanCache): void {
  photoCaps.value = c.caps;
  matches.value = c.matches;
  unmatched.value = c.unmatched;
  photoEntries.value = c.entries;
  totalCount.value = c.total;
  photoCursor.value = c.cursor;
  photoLoaded.value = true;
  photoNote.value = '';
}

/** 一批全部成功后再一起更新，避免中途切换来源时留下半页数据。 */
function saveScan(id: LocalSource): void {
  scanCache.set(id, {
    at: Date.now(),
    caps: photoCaps.value,
    matches: matches.value,
    unmatched: unmatched.value,
    entries: photoEntries.value,
    total: totalCount.value,
    cursor: photoCursor.value,
  });
}

/** 主动刷新时重新枚举，切换来源时优先恢复近期的完整批次。 */
async function loadPhotos(refresh = false): Promise<void> {
  const version = contentVersion;
  const id = activeId.value;
  if (!id) return;
  const hit = scanCache.get(id);
  if (!refresh && hit && Date.now() - hit.at < SCAN_TTL) {
    restoreScan(hit);
    // 切标签只复用快照；过期或用户主动刷新时才重新过原生桥。
    return;
  }
  scanCache.delete(id);
  photoBusy.value = true;
  try {
    const b = tasks.mediaBridgeOf();
    photoCaps.value = b.capabilities();
    if (!photoUsable.value) {
      photoNote.value = photoCaps.value?.note ?? '这个平台读不到相册。';
      return;
    }
    const ok = permissionGranted || (await b.ensurePermission());
    if (version !== contentVersion || id !== activeId.value) return;
    if (!ok) {
      // 授权被拒不是错误，是常见选择。说明怎么恢复，而不是反复弹窗
      photoNote.value = '还没拿到相册权限。到手机的「设置 → 应用 → 权限」里打开「照片/存储」后再回来。';
      return;
    }
    permissionGranted = true;
    limitedImages.value = b.imageAccess?.() === 'limited';
    if (id === ALL_IMAGES) {
      matches.value = [{ album: { id, name: '已授权图片', count: 0 }, score: 100, confidence: 'high', why: '系统图片库' }];
      unmatched.value = [];
      photoBusy.value = false;
      await loadMorePhotos(true);
      return;
    }
    const albums = await b.listAlbums();
    if (version !== contentVersion || id !== activeId.value) return;
    matches.value = matchAlbums(albums, id);
    unmatched.value = unmatchedAlbums(albums, matches.value);
    totalCount.value = matches.value.reduce((s, m) => s + (m.album.count || 0), 0);

    if (!matches.value.length) {
      photoNote.value =
        `这台手机上没找到「${activeLabel.value}」对应的相册。` +
        '如果你确信它在，可能相册名和常见的不一样 —— 可以在下面的清单里告诉我它叫什么。';
      photoLoaded.value = true;
      return;
    }
    // 中置信命中先让用户确认，不自动铺开：猜错会把不该传的东西传上去
    if (matchInfo.value?.needsConfirm) return;
    // 先放开忙标记再调 loadMorePhotos：它开头有 `if (photoBusy.value) return` 的重入保护，
    // 原因：load() 此刻正占着这个标记 —— 带着标记调用会被当场挡回，于是相册清了、
    // 已经数出来了、条目却一条都没请求，界面停在「找到 N 个相册、约 M 项」不动。
    // 高置信命中（不需要用户确认）的机器一定会走这条自动路径，所以这个问题
    // 只在「匹配很确定」时出现，反倒不像权限问题。
    photoBusy.value = false;
    await loadMorePhotos(true);
  } catch (e) {
    if (version !== contentVersion) return;
    photoNote.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (version === contentVersion) photoBusy.value = false;
  }
}

/**
 * 分批把命中相册的条目取进来
 * * 三个刻意的处理：
 *  **连拍只留一*（与相册页共`burstSkipIds`）。一次连拍几十张长得几乎一样，
 *     全铺在九宫格里，用户既选不明白也看不出少了一张
 * 每批之间显式让出宏任务。App `await` 一次同步桥调用只让出微任务
 * WebView 不会在微任务之间渲染 —不让出的话界面会**冻住且不报错**
 * 取到上限就停，并如实告诉用户「还X 项没列出来」
 * * 关于「一次只取一小批」而不是「按相册总量取」：相册页那次踩过的坑是
 * 一次把几万条元数据读进来，内存与时间都不可控。这里固定每120 条，
 * 用户点一次「加载更多」再取下一批，代价是他要多点几下，收益是在低端机上
 * 不会出现「点了备份，App 卡死 20 秒」 */
async function loadMorePhotos(reset = false): Promise<void> {
  const version = contentVersion;
  const id = activeId.value;
  if (photoBusy.value || !id || !matches.value.length) return;
  photoBusy.value = true;
  try {
    const b = tasks.mediaBridgeOf();
    const yielder = createYielder();
    const base = reset ? [] : photoEntries.value;
    const cursor = reset ? firstPhoto() : { ...photoCursor.value };
    const raw: RawMediaEntry[] = [];
    if (id === ALL_IMAGES) {
      if (!b.listImagePage) throw new Error('当前系统暂不支持读取全部图片');
      const cancelled = () => version !== contentVersion || id !== activeId.value;
      const page = await b.listImagePage(cursor.offset, PHOTO_BATCH, cancelled, (rows, total) => {
        if (cancelled() || !reset || photoEntries.value.length) return;
        totalCount.value = total;
        firstScreen.value = normalizeMedia(rows);
      });
      if (cancelled()) return;
      totalCount.value = page.total;
      cursor.scanned = cursor.offset = page.next;
      cursor.albumIndex = page.next >= page.total ? 1 : 0;
      raw.push(...page.rows);
      photoNote.value = '';
    } else while (cursor.albumIndex < matches.value.length && raw.length < PHOTO_BATCH) {
      const { album } = matches.value[cursor.albumIndex];
      const want = PHOTO_BATCH - raw.length;
      const page = await b.listAssets(album.id, cursor.offset, want);
      if (version !== contentVersion || id !== activeId.value) return;
      raw.push(...page);
      cursor.offset += page.length;
      cursor.scanned += page.length;
      if (page.length < want || (album.count > 0 && cursor.offset >= album.count)) {
        cursor.albumIndex++;
        cursor.offset = 0;
      }
      await yielder.maybeYield();
      if (version !== contentVersion || id !== activeId.value) return;
    }

    const known = new Set(base.map((e) => e.id));
    const merged = [...base, ...normalizeMedia(raw).filter((e) => !known.has(e.id))];
    const skip = id === ALL_IMAGES ? null : burstSkipIds(merged);
    const next = skip ? merged.filter((e) => !skip.has(e.id)) : merged;
    // 后台重扫通常一条不差。这里**不要**换掉整个数组：一换就是 120 个节点重建，
    // 「切回来一闪」正是这么来的。id 序列一致就认为没变
    const sameAsNow =
      next.length === photoEntries.value.length &&
      next.every((e, i) => e.id === photoEntries.value[i].id);
    if (!sameAsNow) photoEntries.value = next;
    photoCursor.value = cursor;
    photoLoaded.value = true;
    saveScan(id);
  } catch (e) {
    if (version !== contentVersion) return;
    photoNote.value = e instanceof Error ? e.message : String(e);
    photoLoaded.value = true;
  } finally {
    if (version === contentVersion) {
      firstScreen.value = [];
      photoBusy.value = false;
    }
  }
}

// ——————————————————————————— 缩略图 ———————————————————————————
function thumbFailed(): void {
  const why = thumbnailDiagnostic();
  if (why) photoNote.value = `缩略图加载失败：${why}`;
  if (/读文件失败|decodeFile 返回空|openInputStream 返回空/.test(why)) storageHint.value = true;
}

function thumbOf(e: MediaEntry): string {
  return gallery.thumbUrl(e);
}

const viewerPicked = computed(() => !!viewerItem.value && !!picked.value[viewerItem.value.id]);

/**
 * 点格看大图
 *
 * 统一走自绘大图（以前优先交给 uni.previewImage，它只有单张 urls、不能标选，用户体验割裂）：
 * 大图按当前筛选后的顺序列出，左右滑翻页；底部有「选择这张」，与网格共享 picked。
 * 大图先拿 512 缩略图占位，再向 gallery.loadThumb(1080) 要一版更清楚的。
 */
function previewPhoto(e: MediaEntry): void {
  const list = visiblePhotos.value;
  const idx = list.findIndex((x) => x.id === e.id);
  if (idx < 0) return;
  viewerItems.value = list.slice();
  showViewerAt(idx);
}

function showViewerAt(i: number): void {
  const item = viewerItems.value[i];
  if (!item) return;
  viewerIndex.value = i;
  viewerShift.value = 0;
  viewerError.value = '';
  const seq = ++viewerSeq;
  viewerUrl.value = gallery.thumbUrl(item) || '';
  void gallery.loadThumb(item, 1080).then((url) => {
    if (seq !== viewerSeq) return;
    if (url) viewerUrl.value = url;
  }).catch(() => {
    if (seq === viewerSeq && !viewerUrl.value) viewerError.value = '大图加载失败';
  });
}

function closeViewer(): void {
  viewerSeq++;
  viewerIndex.value = -1;
  viewerItems.value = [];
  viewerUrl.value = '';
  viewerError.value = '';
  viewerShift.value = 0;
}

// 安卓返回键先关大图，不要直接退出内容页（自绘 viewer 不在路由栈里）。
onBackPress(() => {
  if (viewerIndex.value < 0) return false;
  closeViewer();
  return true;
});

function stepViewer(delta: number): void {
  const next = viewerIndex.value + delta;
  if (next < 0 || next >= viewerItems.value.length) return;
  showViewerAt(next);
}

function toggleViewerPicked(): void {
  if (viewerItem.value) togglePhoto(viewerItem.value);
}

let viewerTouchX = 0;
let viewerTouchY = 0;
let viewerTouching = false;
function onViewerTouchStart(e: unknown): void {
  const p = pointOf(e);
  viewerTouchX = p.x;
  viewerTouchY = p.y;
  viewerTouching = true;
  viewerShift.value = 0;
}
function onViewerTouchMove(e: unknown): void {
  if (!viewerTouching) return;
  const p = pointOf(e);
  const dx = p.x - viewerTouchX;
  if (Math.abs(dx) > Math.abs(p.y - viewerTouchY)) viewerShift.value = dx;
}
function onViewerTouchEnd(e: unknown): void {
  if (!viewerTouching) return;
  viewerTouching = false;
  const p = pointOf(e);
  const dx = p.x - viewerTouchX;
  const dy = p.y - viewerTouchY;
  viewerShift.value = 0;
  if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy)) return;
  stepViewer(dx < 0 ? 1 : -1);
}
function onViewerTouchCancel(): void {
  viewerTouching = false;
  viewerShift.value = 0;
}

/** 跳到本应用的权限设置页。失败就退回「设置」首页，不让按钮变成死的 */
function openAppSettings(): void {
  try {
    const api = (uni as unknown as { openAppAuthorizeSetting?: () => void }).openAppAuthorizeSetting;
    if (typeof api === 'function') {
      api();
      return;
    }
  } catch {
    /* 老版本没有这API */
  }
  photoNote.value = '请到「设置 → 应用 → 时光相册 → 权限 → 照片和视频」调整访问范围。';
}

/** 用户说「我已开启」：清掉残留的失败记录，重新扫一次 */
function reloadAfterGrant(): void {
  storageHint.value = false;
  clearThumbnailDiagnostic();
  permissionGranted = false;
  void load(true);
}

/** 复用本机页的缩略图与备份读取通路。切页、刷新后丢弃过期结果。 */
async function selfTest(): Promise<void> {
  const version = contentVersion;
  const first = photoEntries.value[0];
  if (!first) {
    photoNote.value = '没有可自检的条目，先点「重新查找」。';
    return;
  }
  photoNote.value = `自检中…（${first.name}）`;
  try {
    const lines = await mediaSelfTest(first, tasks.mediaBridgeOf(), () => gallery.loadThumb(first, 256));
    if (version !== contentVersion) return;
    photoNote.value = `自检 ${first.name}\n${lines.join('\n')}`;
  } catch (e) {
    if (version !== contentVersion) return;
    photoNote.value = `自检失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

// ———————————————————————————文件来源 ———————————————————————————
interface FileRow {
  key: string;
  /**
   * 目录项在 SAF 里的 documentId **必须单独存**，不能从 key 反推。
   * key 是为了全局唯一而拼出来的（`handleId|documentId`），documentId
   * 本身就可能含分隔符，反推会在某些机型上把 id 截断，表现为「点目录没反应」。
   */
  childId: string;
  name: string;
  size: number;
  mtime: number;
  isDirectory: boolean;
  file?: SourceFile;
}

const dirCaps = ref<ReturnType<ReturnType<typeof tasks.dirBridgeOf>['capabilities']> | null>(null);
const fileNote = ref('');
const fileRows = ref<FileRow[]>([]);
const pickedFiles = ref<Record<string, boolean>>({});
const fileBusy = ref(false);
/** SAF 授权后的根句柄。为 null 表示还没授权 */
const dirHandle = ref<DirHandle | null>(null);
/** 当前所在的一层层目录，末项是正在看的 */
const trail = ref<{ id: string; label: string }[]>([]);
/** 从系统选择器直接选回来的文件（这类已经是「已选」，不用再勾） */
const pickedFromSystem = ref<SourceFile[]>([]);

const fileAccess = computed(() => (activeId.value ? fileAccessNote(activeId.value, platform.value) : ''));

/** iPhone 上微信保存的图没有独立相册名，这个事实要写在界面上。 */
const iosNote = computed(() => (activeId.value ? iosFallbackNote(activeId.value) : ''));

function resetFile(): void {
  fileRows.value = [];
  pickedFiles.value = {};
  pickedFromSystem.value = [];
  fileNote.value = '';
  dirHandle.value = null;
  trail.value = [];
}

/** 让用户挑一次目录并长期授权。Android 11+ 读微QQ 文件目录的唯一合法路径 */
async function pickDir(): Promise<void> {
  const b = tasks.dirBridgeOf();
  dirCaps.value = dirCaps.value ?? b.capabilities();
  if (dirCaps.value.pick !== true) {
    fileNote.value = '这台设备不支持目录授权，改用「从系统选择器挑文件」。';
    return;
  }
  fileBusy.value = true;
  try {
    const pickedDir = await b.pickDirectory();
    if (!pickedDir) return; // 用户取消不是错误
    // 登记句柄：key 里带的是 handleId，重启后要靠这张表才能把字节读回来
    tasks.registerDirHandle(pickedDir.id, pickedDir);
    dirHandle.value = pickedDir;
    trail.value = [{ id: '', label: pickedDir.name || '已授权目录' }];
    await enter(null, '');
    await autoDescend();
  } catch (e) {
    fileNote.value = e instanceof Error ? e.message : String(e);
  } finally {
    fileBusy.value = false;
  }
}

/** 列一层目录 */
async function enter(parentId: string | null, label: string): Promise<void> {
  const h = dirHandle.value;
  if (!h) return;
  fileBusy.value = true;
  try {
    const list = (await tasks.dirBridgeOf().list(h, parentId ?? '')).filter((e) => e.id);
    const rule = activeId.value ? FILE_DIR_RULES[activeId.value as SourceId] : undefined;
    const ex = rule?.excludes ?? [];
    const rows: FileRow[] = sortDirEntries(list)
      .filter((e) => !ex.some((x) => e.name.toLowerCase().includes(x)))
      .slice(0, 500)
      .map((e) => ({
        key: dirKeyOf(h.id, e.id),
        childId: e.id,
        name: e.name,
        size: e.size,
        mtime: e.mtime || Date.now(),
        isDirectory: e.isDirectory,
        file: e.isDirectory
          ? undefined
          : { key: dirKeyOf(h.id, e.id), name: e.name, size: e.size, mtime: e.mtime || Date.now() },
      }));
    fileRows.value = rows;
    pickedFiles.value = {};
    if (label) trail.value = [...trail.value, { id: parentId ?? '', label }];
  } catch (e) {
    fileRows.value = [];
    fileNote.value = e instanceof Error ? e.message : String(e);
  } finally {
    fileBusy.value = false;
  }
}

/**
 * 自动往下钻
 * * 微信/QQ 的文件通常在根下一两层（`tencent/MicroMsg/Download`），让家
 * 自己在几百个目录里找「tencent」是一种刁难。所以按候选路径逐级找，
 * 找到就进，找不到就停在当前层并说—各机型的目录结构确实不一样，
 * 找不到是正常情况，不是错误 */
async function autoDescend(): Promise<void> {
  const id = activeId.value;
  const h = dirHandle.value;
  if (!id || !h) return;
  const rule = FILE_DIR_RULES[id as SourceId];
  if (!rule) return;

  for (const rel of rule.dirs) {
    const segs = rel.split('/').filter(Boolean);
    let parent: string | null = null;
    let ok = true;
    for (const seg of segs) {
      const list = await tasks.dirBridgeOf().list(h, parent ?? '');
      const hit = list.find((e) => e.isDirectory && e.name.toLowerCase() === seg.toLowerCase());
      if (!hit) {
        ok = false;
        break;
      }
      parent = hit.id;
    }
    if (ok) {
      await enter(parent, '');
      // 面包屑**只做展示**，不承担导航：SAF 的上级要靠 documentId 反算，
      // 不同机型规则不一。给一个点不动的面包屑比没有面包屑更让人困惑。
      trail.value = [
        { id: '', label: h.name || '已授权目录' },
        { id: parent ?? '', label: rel },
      ];
      return;
    }
  }
  fileNote.value = `没有找到 ${rule.dirs[0]} 这样的目录，你可以自己点进去找。`;
}

/** 从系统选择器挑文件。H5/iOS 上唯一的路 */
async function pickFromSystem(): Promise<void> {
  fileBusy.value = true;
  try {
    const pickedList = await pickFiles({
      count: 200,
      albumName: activeLabel.value,
      allowMediaFallback: false,
    });
    // 系统选择器里用户已经选过了，到这里不该再让人勾第二遍
    pickedFromSystem.value = pickedList.map((p) => p.file);
  } catch (e) {
    fileNote.value = e instanceof Error ? e.message : String(e);
  } finally {
    fileBusy.value = false;
  }
}

// ——————————————————————————— 选择与备份 ———————————————————————————
const pickedPhotos = computed(() => photoEntries.value.filter((e) => picked.value[e.id]));
const allPhotosPicked = computed(() =>
  visiblePhotos.value.length > 0 && visiblePhotos.value.every((e) => picked.value[e.id]));
const pickedDirFiles = computed(() => fileRows.value.filter((r) => !r.isDirectory && pickedFiles.value[r.key]));

/** 待备份的体积/条数。照片与文件两条路在这里合流 */
const pending = computed(() => {
  if (activeKind.value === 'photo') {
    return {
      count: pickedPhotos.value.length,
      bytes: pickedPhotos.value.reduce((s, e) => s + (e.size || 0), 0),
    };
  }
  const sys = pickedFromSystem.value;
  const dir = pickedDirFiles.value;
  return {
    count: sys.length + dir.length,
    bytes: sys.reduce((s, f) => s + (f.size || 0), 0) + dir.reduce((s, r) => s + (r.size || 0), 0),
  };
});

const submittingBackup = ref(false);
const backupNotice = ref('');
const showBackupBar = computed(() => pending.value.count > 0 || !!backupNotice.value);
const canBackup = computed(
  () => pending.value.count > 0 && session.storageReady && !photoBusy.value && !fileBusy.value && !submittingBackup.value,
);

function togglePhoto(e: MediaEntry): void {
  if (submittingBackup.value) return;
  backupNotice.value = '';
  haptic();
  if (picked.value[e.id]) delete picked.value[e.id];
  else picked.value[e.id] = true;
}

function toggleFile(key: string): void {
  if (submittingBackup.value) return;
  backupNotice.value = '';
  haptic();
  pickedFiles.value = { ...pickedFiles.value, [key]: !pickedFiles.value[key] };
}

function selectAllPhotos(): void {
  if (submittingBackup.value) return;
  backupNotice.value = '';
  const next: Record<string, boolean> = { ...picked.value };
  for (const e of visiblePhotos.value) {
    if (allPhotosPicked.value) delete next[e.id];
    else next[e.id] = true;
  }
  picked.value = next;
}

async function backup(): Promise<void> {
  const id = activeId.value;
  if (!id || !canBackup.value) return;
  const files: SourceFile[] =
    activeKind.value === 'photo'
      ? pickedPhotos.value.map((e) => mediaSourceFileOf(e))
      : [
          ...pickedFromSystem.value,
          ...pickedDirFiles.value.map((r) => r.file as SourceFile).filter(Boolean),
        ];
  if (!files.length) return;

  submittingBackup.value = true;
  backupNotice.value = '';
  try {
    if ((!connection.online && !(await connection.connect())) || !connection.client) {
      uni.showToast({ title: connection.message || '先连上 NAS', icon: 'none', mask: false });
      return;
    }
    if (id !== activeId.value || !session.storageReady) return;
    const root = uploadRoots.value[0];
    if (!root) throw new Error('尚未分配存放位置');
    pendingUpload = { id, files };
    picker.open({ uploadOnce: true, sourceId: id, title: `已选 ${files.length} 项 · ${formatBytes(pending.value.bytes)}`,
      initial: uploadFolder(root) }, () => { pendingUpload = null; });
  } catch (error) {
    pendingUpload = null;
    uni.showToast({ title: error instanceof Error ? error.message : '无法选择目录', icon: 'none' });
  } finally {
    submittingBackup.value = false;
  }
}

function finishUpload(): void {
  if (!pendingUpload) return;
  const { id, files } = pendingUpload;
  pendingUpload = null;
  const result = picker.take();
  picker.clear();
  if (!result || result.sourceId !== id || activeId.value !== id) return;
  try {
    if (!inUploadRoots(result.spec.virtual, uploadRoots.value)) throw new Error('目录权限已变化，请重新选择');
    const added = tasks.enqueueFiles(id, files, uploadFolder(result.spec.virtual));
    const started = added > 0 && tasks.start();
    backupNotice.value = added === 0 ? '所选内容已在队列中'
      : !started ? `已加入 ${added} 项，等待连接`
      : added < files.length ? `已加入 ${added} 项，已略过重复任务`
      : `已加入 ${added} 项`;
    picked.value = {};
    pickedFiles.value = {};
    pickedFromSystem.value = [];
  } catch (error) {
    uni.showToast({ title: error instanceof Error ? error.message : '无法开始备份', icon: 'none', mask: false });
  } finally {
    submittingBackup.value = false;
  }
}

function openBackupQueue(): void {
  uni.navigateTo({ url: '/pages/queue/index' });
}

// ———————————————————————————生命周期 ———————————————————————————
/**
 * 读一遍本页要显示的东西
 * * `force` = 用户明确要重来（点「重新查找「我已开启，重试」）。其余情
 * —尤其*切标签回
 * —一律不清空已有内容：以前这里无条件 `resetPhoto()`
 * 于是每次回到本机页都先白一下再重扫，用户感受到的就是「切个菜单要等几秒」
 * 现在列表留着，靠 loadPhotos TTL 缓存和后台静默重扫去更新 */
async function load(force = false): Promise<void> {
  if (!activeId.value) return;
  if (force) cancelRefresh();
  if (permissionGranted && activeKind.value === 'photo') {
    const access = tasks.mediaBridgeOf().imageAccess?.();
    if (access && (force || access !== 'full' || limitedImages.value)) {
      // 有限授权的可见集合可能在系统设置里变化，不能复用旧快照。
      scanCache.clear();
      permissionGranted = false;
      limitedImages.value = false;
      resetPhoto();
    }
  }
  const keepPhoto = !force && activeKind.value === 'photo' && photoEntries.value.length > 0;
  if (keepPhoto) {
    return;
  }
  resetPhoto();
  resetFile();
  if (activeKind.value === 'photo') {
    await loadPhotos(force);
  } else {
    fileNote.value = fileAccess.value;
  }
}

const startupLoading = ref(!startupGate.isOpen);
const startupError = ref('');
let contentVersion = 0;
let retryAfterStartup: (() => void) | null = null;

async function refreshContent(restoring = !startupGate.isOpen): Promise<void> {
  const version = ++contentVersion;
  retryAfterStartup?.();
  retryAfterStartup = null;
  startupLoading.value = true;
  startupError.value = '';
  const ready = await startupGate.wait();
  if (version !== contentVersion) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    startupLoading.value = false;
    startupError.value = '正在连接 NAS，请稍候…';
    retryAfterStartup = startupGate.onOpen(() => {
      retryAfterStartup = null;
      void refreshContent(restoring);
    });
    return;
  }
  startupLoading.value = false;
  // 启动期配置已在 App 恢复；之后回到本页就要补一次最新的家庭配置，但**不拿它挡界面**。
  // 以前是 `await session.refresh()`，公网中转慢一点就白等一两秒，用户看到的是「切个标签要等几秒」。
  // 缓存命中的相册列表已经够画第一屏，配置回来时再靠响应式更新「存入：…」那行。
  const refreshing = !restoring && connection.online ? session.refresh() : null;
  await load();
  if (refreshing) void refreshing.catch(() => undefined);
}
onShow(() => {
  photoActive.value = true;
  if (pendingUpload) finishUpload();
  else void refreshContent();
});
function cancelRefresh(): void {
  contentVersion++;
  firstScreen.value = [];
  photoBusy.value = false;
  retryAfterStartup?.();
  retryAfterStartup = null;
}
onHide(() => { photoActive.value = false; cancelRefresh(); });
onUnload(cancelRefresh);

function openBacked(): void {
  uni.navigateTo({ url: '/pages/gallery/index' });
}

function openSearch(): void {
  uni.navigateTo({ url: '/pages/browse/index' });
}
</script>

<template>
  <view class="page">
    <view class="body local-body" :class="{ 'with-backup-bar': showBackupBar }">
    <AppHeader title="本机" :subtitle="options.length === 1 ? activeLabel : ''" action="⟳" action-label="重新查找" @action="load(true)">
      <template #tools>
        <view v-if="activeKind === 'photo' && photoUsable && photoEntries.length" class="source-check" role="button" aria-label="相册自检" @tap="selfTest()">自检</view>
        <view v-if="activeKind === 'photo' && photoEntries.length" class="iconbtn density" role="button"
          :aria-label="gridColumns === 3 ? '切换为四列' : '切换为三列'" @tap="gridColumns = gridColumns === 3 ? 4 : 3">
          <view class="density-icon" :class="{ compact: gridColumns === 3 }" aria-hidden="true">
            <view v-for="i in (gridColumns === 3 ? 9 : 4)" :key="i" class="density-dot" />
          </view>
        </view>
      </template>
    </AppHeader>

    <view v-if="startupLoading || startupError" class="note">
      <text class="blk">{{ startupError || '正在读取家庭配置…' }}</text>
    </view>

    <!-- 一个来源都不启用：把话说清楚，并指向唯一的出口 -->
    <EmptyState
      v-else-if="!options.length"
      icon="▣"
      title="还没有可以备份的内容"
      desc="让管理员在家里那台 NAS 的 App 里打开「家庭配置 → 备份内容」，你这里就会出现可以备份的相册。"
    />

    <template v-else>
      <!-- 来源切换：只有一个来源时不显示，避免给家人一个没有选择的选择 -->
      <view v-if="options.length > 1" class="seg line-tabs" role="tablist" aria-label="备份来源">
        <view
          v-for="o in options"
          :key="o.id"
          class="item"
          role="tab"
          :aria-selected="o.id === activeId"
          :class="{ on: o.id === activeId }"
          @tap="switchTo(o.id)"
        >
          <text>{{ o.name }}</text>
        </view>
      </view>

      <!-- 存放位置是只读的。管理员的分配还没建好时提前说，别等用户点备份才报错 -->
      <view v-if="!session.storageReady" class="note warn">
        <text class="hl">管理员还没给你分配存放位置</text>
        <text class="blk">等他在「成员 → 存储文件夹」里点一次「创建并分配」，你就可以备份了。</text>
      </view>

      <!-- —— 照片 —— -->
      <template v-if="activeKind === 'photo'">
        <view v-if="limitedImages" class="note warn">
          <text class="blk">目前只能看到已授权的图片。如需查看微信等相册的全部图片，请在「照片和视频」中选择「允许全部」。</text>
          <button class="btn ghost" @tap="openAppSettings()">去设置</button>
        </view>
        <view v-if="photoNote" class="note">
          <text class="blk">{{ photoNote }}</text>
        </view>

        <!-- 存储权限卡：只在「真的读不到文件字节」时出现。
             为什么单独一张卡而不是塞进 photoNote：这是**可修好的用户操作**，
             混在一段诊断文字里没人会去点；而截图上那串 ①②③ 恰好说明
             系统能列出照片、却不给读文件 —— 这正是「所有文件访问」没开的样子。 -->
        <view v-if="storageHint" class="note warn">
          <text class="hl">需要打开「所有文件访问」权限</text>
          <text class="blk">
            能列出相册，但读不到照片文件本体：缩略图会空着，备份也会失败。这是安卓 11 起的分区存储限制，
            在「设置 → 应用 → 时光相册 → 权限」里把「照片和视频」与「所有文件访问」都打开就好。
          </text>
          <view class="btnrow">
            <button class="btn ghost" @tap="reloadAfterGrant()">我已开启，重试</button>
            <button class="btn" @tap="openAppSettings()">去设置</button>
          </view>
        </view>

        <view v-if="iosNote" class="note">
          <text class="blk">{{ iosNote }}</text>
        </view>

        <template v-if="photoUsable && matches.length">
          <view class="head">
            <view class="source-info">
              <text class="source-name">{{ matches.map((m) => m.album.name).join('、') }}</text>
              <text v-if="totalCount" class="source-total">约 {{ formatCount(totalCount) }} 项</text>
            </view>
            <text v-if="photoEntries.length" class="more" role="button" @tap="selectAllPhotos">
              {{ allPhotosPicked ? '取消全选' : `${remainingPhotos ? '选已加载' : '全选'} ${formatCount(photoEntries.length)} 项` }}
            </text>
            <text v-else-if="firstScreen.length" class="sub">正在读取…</text>
          </view>

          <!-- 本地图片量一大，靠「加载更多」翻是找不到东西的：搜索、分类、月份/相册筛选都在这一条里 -->
          <view v-if="photoEntries.length" class="pfilters">
            <view class="pf-head">
              <input v-model="photoQuery" class="pf-search" placeholder="搜索文件名" confirm-type="search" />
              <text v-if="photoFilterCount" class="pf-clear" role="button" @tap="clearPhotoFilters">清空筛选 {{ photoFilterCount }}</text>
            </view>
            <view class="pf-chips">
              <view class="pf-chip" :class="{ on: photoKindFilter === 'all' }" role="button" @tap="photoKindFilter = 'all'">全部 {{ photoKindCounts.all }}</view>
              <view class="pf-chip" :class="{ on: photoKindFilter === 'photo' }" role="button" @tap="photoKindFilter = 'photo'">照片 {{ photoKindCounts.photo }}</view>
              <view class="pf-chip" :class="{ on: photoKindFilter === 'video' }" role="button" @tap="photoKindFilter = 'video'">视频 {{ photoKindCounts.video }}</view>
              <picker :range="photoMonthLabels" :value="photoMonthIndex" @change="onPickPhotoMonth">
                <view class="pf-chip" :class="{ on: !!photoMonthFilter }">{{ photoMonthFilter ? monthLabelOf(photoMonthFilter) : '按月份' }} ▾</view>
              </picker>
              <picker :range="photoAlbumLabels" :value="photoAlbumIndex" @change="onPickPhotoAlbum">
                <view class="pf-chip" :class="{ on: !!photoAlbumFilter }">{{ photoAlbumFilter || '按相册' }} ▾</view>
              </picker>
              <picker :range="['最新优先', '最早优先', '按文件名']" :value="photoSortIndex" @change="onPickPhotoSort">
                <view class="pf-chip">{{ photoSortIndex === 1 ? '最早优先' : photoSortIndex === 2 ? '按文件名' : '最新优先' }} ▾</view>
              </picker>
            </view>
            <text v-if="photoFilterCount" class="pf-count">筛选出 {{ formatCount(visiblePhotos.length) }} / {{ formatCount(photoEntries.length) }} 张</text>
          </view>

          <!-- 中置信命中必须先让用户确认，这是「匹配可能猜错」的唯一防线 -->
          <view v-if="matchInfo?.needsConfirm && !photoLoaded" class="note warn">
            <text class="hl">请确认这些相册是你要备份的</text>
            <text v-for="m in matches" :key="m.album.id" class="blk">· {{ m.why }}</text>
            <view class="btnrow">
              <button class="btn ghost" @tap="load()">先不传</button>
              <button class="btn" @tap="loadMorePhotos(true)">对，传这些</button>
            </view>
          </view>

          <view v-if="!photoReadable" class="note">
            <text class="blk">
              这台设备能列出照片但不能直接读原图，建议用「选择并立即备份」。
            </text>
          </view>

          <view v-if="visiblePhotos.length" class="photo-wall">
            <LocalThumbBlock v-for="(block, i) in photoBlocks" :key="i" v-slot="{ visible }"
              :entries="block" :active="photoActive" :first="i === 0" :size="256" @failed="thumbFailed">
              <PickGrid :entries="block" :picked="picked" :thumb-of="thumbOf" :cols="gridColumns" :visible="visible"
                :preview-only="!!firstScreen.length"
                @toggle="togglePhoto" @open="previewPhoto" />
            </LocalThumbBlock>
          </view>

          <EmptyState
            v-else-if="photoLoaded && !photoBusy"
            icon="▣"
            :title="photoFilterCount ? '没有符合筛选条件的图片' : '这些相册里没有可备份的内容'"
            :desc="photoFilterCount ? '换个关键词，或点上面的「清空筛选」看看全部。' : activeId === ALL_IMAGES ? '仅显示系统图片库中已授权的图片。可检查系统权限后刷新。' : '可能都已经传过了，也可能被过滤规则跳过了。'"
          />

          <view v-if="photoLoaded && remainingPhotos" class="btnrow wide">
            <button class="btn ghost" :disabled="photoBusy" @tap="loadMorePhotos(false)">
              {{ photoBusy ? '正在读取…' : `加载更多（还有约 ${formatCount(remainingPhotos)} 项）` }}
            </button>
          </view>

          <view v-if="unmatched.length" class="note">
            <text class="hl">没被算进来的相册</text>
            <text class="blk">{{ unmatchedText }}</text>
            <text v-if="unmatchedMore" class="more" @tap="showUnmatched = !showUnmatched">{{ unmatchedMore }}</text>
            <text class="blk sub">里面若是有你要备份的相册，告诉管理员改一下匹配规则。</text>
          </view>
        </template>

        <view v-else-if="photoUsable && !photoBusy && !photoLoaded" class="skel-row">
          <text class="sub">正在读取相册…</text>
        </view>

      </template>

      <!-- —— 文件 —— -->
      <template v-else>
        <view v-if="fileNote" class="note">
          <text class="blk">{{ fileNote }}</text>
        </view>

        <view class="btnrow wide">
          <button
            v-if="needsDirectoryGrant(activeId ?? '', platform)"
            class="btn"
            :disabled="fileBusy"
            @tap="pickDir"
          >
            {{ dirHandle ? '换一个目录' : '授权并浏览文件目录' }}
          </button>
          <button class="btn ghost" :disabled="fileBusy" @tap="pickFromSystem">
            从系统选择器挑文件
          </button>
        </view>

        <!-- 已从系统选择器选好。 -->
        <view v-if="pickedFromSystem.length" class="rows">
          <view class="row">
            <text class="grow">已选 {{ pickedFromSystem.length }} 个文件</text>
            <text class="more" @tap="pickedFromSystem = []">清空</text>
          </view>
          <view v-for="f in pickedFromSystem" :key="f.key" class="row">
            <text class="grow ell">{{ f.name }}</text>
            <text class="sub">{{ formatBytes(f.size) }}</text>
          </view>
        </view>

        <!-- 目录里的文件 -->
        <template v-if="dirHandle">
          <view class="crumbs">
            <text v-for="(c, i) in trail" :key="i" class="crumb">{{ c.label }}</text>
          </view>
          <view class="rows">
            <view
              v-for="r in fileRows"
              :key="r.key"
              class="row"
              @tap="r.isDirectory ? enter(r.childId, r.name) : toggleFile(r.key)"
            >
              <image class="action-symbol" :src="r.isDirectory ? '/static/nav/files.svg' : '/static/nav/document.svg'" aria-hidden="true" />
              <view class="grow">
                <text class="ttl ell">{{ r.name }}</text>
                <text class="sub">{{ r.isDirectory ? '文件夹' : formatBytes(r.size) }} · {{ formatDateTime(r.mtime) }}</text>
              </view>
              <view v-if="!r.isDirectory" class="chk" :class="{ on: pickedFiles[r.key] }">
                <text v-if="pickedFiles[r.key]" class="tick">✓</text>
              </view>
            </view>
          </view>
          <EmptyState
            v-if="!fileRows.length && !fileBusy"
            icon="▤"
            title="这个目录里是空的"
            desc="换个目录看看，或者直接点上面的「从系统选择器挑文件」。"
          />
        </template>
      </template>

      <!-- —— 已经存到家里 ——
           方案 7.2 把 gallery（时间轴）与 browse（找文件）并进「内容」一页。
           做法是**收成这一页的两个入口**，而不是把两页的实现搬过来：
           时间轴要全屏预览与翻页、找文件要服务端算类型与关键词，
           各自都是一页完整的活，抄进来只会得到两份要同步维护的网格。
           放在照片/文件两个分支**外面**，因为「回看」与「此刻在挑什么」无关。 -->
      <view class="sect">已备份的内容</view>
      <view class="rows">
        <view class="row" @tap="openBacked">
          <image class="action-symbol" src="/static/nav/media.svg" aria-hidden="true" />
          <text class="grow">照片与视频</text>
          <text class="more">按时间看 ›</text>
        </view>
        <view class="row" @tap="openSearch">
          <image class="action-symbol" src="/static/nav/search.svg" aria-hidden="true" />
          <text class="grow">找某个文件</text>
          <text class="more">按名字搜 ›</text>
        </view>
      </view>
    </template>

    </view>
    <view v-if="pending.count" class="bottombar backup-fab">
      <button class="btn" :aria-label="submittingBackup ? '正在准备备份' : `${backupActionLabel(pending.count)}，${destText}，共 ${formatBytes(pending.bytes)}`" :disabled="!canBackup" @tap="backup">
        <view v-if="submittingBackup" class="preparing" aria-hidden="true" />
        <view v-else class="upload-tray" aria-hidden="true" />
        <text class="backup-count" :key="pending.count">{{ formatCount(pending.count) }}</text>
      </button>
    </view>
    <view v-else-if="backupNotice" class="bottombar receipt">
      <text class="receipt-message" aria-live="polite">{{ backupNotice }}</text>
      <button class="receipt-action" @tap="openBackupQueue">查看队列</button>
      <button class="receipt-action dismiss-result" aria-label="关闭入队提示" @tap="backupNotice = ''">×</button>
    </view>

    <!-- 大图查看：左右滑切换、底部「选择这张」共享网格的 picked -->
    <view v-if="viewerItem" class="viewer"
      @touchstart.stop="onViewerTouchStart" @touchmove.stop.prevent="onViewerTouchMove"
      @touchend.stop="onViewerTouchEnd" @touchcancel.stop="onViewerTouchCancel">
      <view class="viewer-top">
        <text class="viewer-count">{{ viewerIndex + 1 }} / {{ viewerItems.length }}</text>
        <view class="viewer-close" role="button" aria-label="关闭大图" @tap.stop="closeViewer"><text>×</text></view>
      </view>
      <image class="viewer-pic" :src="viewerUrl" mode="aspectFit" :style="viewerPicStyle" />
      <text v-if="viewerError" class="viewer-error">{{ viewerError }}</text>
      <view class="viewer-zone prev" :class="{ off: viewerIndex <= 0 }" role="button" aria-label="上一张" @tap.stop="stepViewer(-1)"><text>‹</text></view>
      <view class="viewer-zone next" :class="{ off: viewerIndex >= viewerItems.length - 1 }" role="button" aria-label="下一张" @tap.stop="stepViewer(1)"><text>›</text></view>
      <view class="viewer-bar">
        <text class="viewer-name">{{ viewerItem.name }}</text>
        <text class="viewer-hint">左右滑动切换 · 第 {{ viewerIndex + 1 }} / {{ viewerItems.length }} 张</text>
        <view class="viewer-actions">
          <view class="viewer-act" role="button" @tap.stop="stepViewer(-1)">上一张</view>
          <view class="viewer-act pick" :class="{ on: viewerPicked }" role="checkbox" :aria-checked="viewerPicked" @tap.stop="toggleViewerPicked">{{ viewerPicked ? '✓ 已选' : '选择这张' }}</view>
          <view class="viewer-act" role="button" @tap.stop="stepViewer(1)">下一张</view>
        </view>
      </view>
    </view>

    <TabBar current="content" :hide-mini-player="showBackupBar" />
  </view>
</template>

<style scoped>
.source-check { flex: none; padding: 0 8px; line-height: 44px; font-size: 13px; color: var(--sub); }
.density-icon { display: grid; width: 18px; height: 18px; grid-template-columns: repeat(2, 1fr); gap: 2px; }
.density-icon.compact { grid-template-columns: repeat(3, 1fr); }
.density-dot { background: currentColor; border-radius: 1px; }
.head, .source-info { display: flex; align-items: center; gap: 10px; min-width: 0; }
.head { min-height: 48px; font-size: 13px; }
.source-info { flex: 1; }
.source-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; font-weight: 600; }
.source-total { flex: none; color: var(--muted); font-variant-numeric: tabular-nums; }
.local-body .head .more { flex: none; padding-left: 8px; line-height: 44px; font-weight: 550; color: var(--primary-dark); }
.photo-wall { margin: 0 -9px; }
.photo-wall :deep(.cell-wrap) { padding: 2px; }
.photo-wall :deep(.cell) { border-radius: 10px; }
.photo-wall :deep(.selected .pic) { border-radius: 7px; }
.local-body.with-backup-bar { padding-bottom: calc(var(--tabbar-space) + 100px); }

.bottombar {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  width: calc(100% - 28px);
  max-width: 400px;
  box-sizing: border-box;
  bottom: calc(var(--tabbar-space) + 14px);
  z-index: 19;
  display: flex;
  align-items: center;
  gap: 8px;
  border-radius: 28px;
}
.bottombar.receipt { gap: 4px; padding: 4px 4px 4px 16px; border: 1px solid rgba(255, 255, 255, .9); border-radius: 22px; background: var(--surface-cool); box-shadow: var(--sh-2); animation: receipt-in .3s cubic-bezier(.22, 1, .36, 1) both; }
@keyframes receipt-in {
  from { opacity: 0; transform: translateX(-50%) translateY(14px) scale(.96); }
  to { opacity: 1; transform: translateX(-50%) translateY(0) scale(1); }
}
.receipt-action {
  display: flex; align-items: center; justify-content: center; flex: none;
  box-sizing: border-box; width: auto; height: 44px; margin: 0; padding: 0 8px;
  background: transparent; border: 0; color: var(--text); font-size: 14px;
  font-weight: 600; line-height: 20px; white-space: nowrap;
}
.receipt-action::after { border: 0; }
.receipt-action.dismiss-result { width: 44px; padding: 0; color: var(--sub); font-size: 22px; font-weight: 400; }
@media (min-width: 640px) {
  /* #ifndef APP-PLUS */
  .bottombar { bottom: calc(var(--tabbar-space) + 30px); }
  /* #endif */
}

.receipt-message {
  flex: 1; min-width: 0; line-height: 20px; text-align: left;
  display: block;
  font-size: 14px;
  color: var(--text);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.bottombar.backup-fab {
  width: 52px; left: auto; right: 46px; right: max(46px, calc(50% - 192px)); transform: none;
}
.backup-fab .btn {
  position: relative; display: flex; align-items: center; justify-content: center;
  width: 52px; height: 52px; min-width: 0; margin: 0; padding: 0; overflow: visible;
  border-radius: 50%; color: var(--cta-fg); background: var(--cta-bg);
  box-shadow: inset 0 1px 2px rgba(255,255,255,.55), 0 12px 22px -10px rgba(75,75,225,.7);
  transition: transform .16s ease;
  animation: backup-fab-in .32s cubic-bezier(.34, 1.56, .64, 1) both;
}
.backup-fab .btn:active { transform: scale(.94); }
.backup-fab .btn:disabled { animation: none; transform: none; opacity: .55; }
@keyframes backup-fab-in {
  from { opacity: 0; transform: translateY(12px) scale(.7); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.backup-count {
  position: absolute; top: -5px; left: -6px; min-width: 22px; box-sizing: border-box;
  padding: 0 5px; border-radius: 20px; background: var(--paper); color: var(--accent-ink);
  font-size: 12px; font-weight: 700; line-height: 22px; box-shadow: 0 2px 6px rgba(60,60,140,.24);
  animation: backup-count-pop .26s cubic-bezier(.34, 1.56, .64, 1) both;
}
@keyframes backup-count-pop {
  from { transform: scale(.55); }
  to { transform: scale(1); }
}
.upload-tray { position: relative; width: 22px; height: 7px; margin-top: 15px; border: 2px solid currentColor; border-top: 0; border-radius: 0 0 5px 5px; }
.upload-tray::before, .upload-tray::after { content: ''; position: absolute; left: 50%; }
.upload-tray::before { top: -13px; width: 2px; height: 15px; margin-left: -1px; background: currentColor; }
.upload-tray::after { top: -13px; width: 9px; height: 9px; margin-left: -5.5px; border: solid currentColor; border-width: 2px 2px 0 0; transform: rotate(-45deg); }
.preparing { width: 20px; height: 20px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: backup-spin .8s linear infinite; }
@keyframes backup-spin { to { transform: rotate(360deg); } }

.blk {
  display: block;
  margin-top: 4px;
}

.ell {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.crumbs {
  display: flex;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.crumb {
  font-size: 12px;
  color: var(--sub);
  padding: 3px 9px;
  margin-right: 6px;
  border-radius: var(--r-pill);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
}

.tick {
  color: #fff;
  font-size: 12px;
}

.chk {
  width: 21px;
  height: 21px;
  border-radius: var(--r-pill);
  border: 1.5px solid rgba(148, 163, 184, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.chk.on {
  background: var(--primary);
  border-color: var(--primary);
}

.skel-row {
  padding: 20px 0;
  text-align: center;
}

/* 本地图片搜索 / 分类 / 筛选 */
.pfilters { padding: 2px 0 10px; }
.pf-head { display: flex; align-items: center; gap: 8px; }
.pf-search {
  flex: 1; min-width: 0; height: 36px; box-sizing: border-box; padding: 0 12px;
  border: 1px solid var(--line); border-radius: var(--r-pill); background: var(--paper);
  color: var(--text); font-size: 14px;
}
.pf-clear { flex: none; color: var(--primary-dark); font-size: 12px; }
.pf-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.pf-chip {
  display: inline-flex; align-items: center; min-height: 28px; box-sizing: border-box;
  padding: 0 10px; border-radius: var(--r-pill); border: 1px solid var(--line);
  background: var(--glass-2); color: var(--sub); font-size: 12px; white-space: nowrap;
}
.pf-chip.on { border-color: var(--primary); background: var(--primary); color: #fff; font-weight: 600; }
.pf-count { display: block; margin-top: 6px; color: var(--muted); font-size: 12px; }

/* 大图查看。position: fixed 而不是用原生预览：既能左右滑，也能共享 picked */
.viewer {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  z-index: 900;
  background: rgba(8, 12, 18, 0.96);
  overflow: hidden;
}

.viewer-pic { position: absolute; left: 0; top: 0; width: 100%; height: 100%; transition: transform .16s ease; }
.viewer-top { position: absolute; z-index: 3; left: 0; right: 0; top: 0; display: flex; align-items: center; justify-content: space-between; padding: calc(12px + var(--status-bar-height, 0px)) 16px 0; color: #e5e7eb; }
.viewer-count { font-size: 13px; font-variant-numeric: tabular-nums; }
.viewer-close { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; font-size: 26px; color: #e5e7eb; }
.viewer-error { position: absolute; left: 0; right: 0; top: 46%; text-align: center; color: #fca5a5; font-size: 13px; }
.viewer-zone { position: absolute; z-index: 2; top: 30%; bottom: 120px; width: 16%; display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,.62); font-size: 44px; }
.viewer-zone.prev { left: 0; }
.viewer-zone.next { right: 0; }
.viewer-zone.off { opacity: .18; }
.viewer-bar { position: absolute; z-index: 3; left: 0; right: 0; bottom: calc(12px + var(--safe-b)); padding: 0 16px; text-align: center; }
.viewer-name { display: block; color: #e5e7eb; font-size: 13px; word-break: break-all; }
.viewer-hint { display: block; margin-top: 4px; color: rgba(226, 232, 240, 0.6); font-size: 11px; }
.viewer-actions { display: flex; justify-content: center; gap: 8px; margin-top: 12px; }
.viewer-act { min-height: 40px; line-height: 40px; padding: 0 14px; border-radius: var(--r-pill); background: rgba(255,255,255,.12); color: #e5e7eb; font-size: 13px; }
.viewer-act.pick.on { background: var(--primary); color: #fff; font-weight: 600; }
</style>
