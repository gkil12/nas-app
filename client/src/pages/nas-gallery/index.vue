<script setup lang="ts">
import { computed, nextTick, ref, shallowReactive, shallowRef, watch } from 'vue';
import { onShow, onHide, onUnload, onBackPress } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import MediaSeg, { type MediaTab } from '../../components/MediaSeg.vue';
import { useSessionStore } from '../../stores/session';
import { usePlayerStore } from '../../stores/player';
import { haptic } from '../../platform/haptic';
import { formatBytes, formatCount } from '../../shared/human';
import { kindOf, titleOf } from '../../shared/mediaKind';
import { startupGate } from '../../core/ready';
import {
  ZOOM_DOUBLE,
  ZOOM_MIN,
  clampPan,
  doubleTapPan,
  focalPan,
  isDoubleTap,
  pinchOf,
  scaleFromPinch,
  swipeStep,
  zoomStyle,
} from '../../shared/zoom';
import {
  albumSubtitle,
  albumSummary,
  bucketAlbums,
  albumOrder,
  albumWindow,
  photoOnly,
  rangeLabel,
  stepIndex,
  viewerMeta,
  windowAround,
  type PhotoLike,
} from '../../shared/photoSets';
import type { PhotoDirectoryResponse } from '../../api/types';

const session = useSessionStore();
const player = usePlayerStore();
const directory = shallowRef<PhotoDirectoryResponse | null>(null);
const currentPath = ref('');
const pathStack = ref<string[]>([]);
const thumbnails = ref<Record<string, string>>(shallowReactive({}));
// 正在下载的缩略图。格子据此显示转圈，而不是「一片空白等它自己冒出来」——
// 空白和「这张图坏了」在视觉上无法区分，用户会以为没反应。
// `true` = 在下载；`'fail'` = 已经失败过，别再重试，直接显示破图标记
const thumbPending = ref<Record<string, boolean | 'fail'>>(shallowReactive({}));
const loading = ref(false);
const configured = ref<boolean | null>(null);
const error = ref('');
const page = ref(0);
const PAGE_SIZE = 60;
/** 视频墙一屏放不满，单页 24 与原型一致：16:9 的大卡三行就到头了 */
const VIDEO_PAGE = 24;
const videoPage = ref(0);
let loadVersion = 0;
let visible = false;
let retryAfterStartup: (() => void) | null = null;

/**
 * 媒体三段。默认照片——这是唯一一个**已经有真实数据**的段，
 * 进来先看到东西，比先看到「还没接」的空壳更诚实。
 */
const active = ref<MediaTab>('photo');

/** 视频与音乐来自同一份目录索引：照片引擎只索引图与视频，音频只能走 fs 列表 */
const audio = ref<Array<{ name: string; size: number | null; mtime: number }>>([]);
const audioLoading = ref(false);
const audioError = ref('');
let audioLoaded = false;
let resumeAlbums = false;

const media = computed(() => directory.value?.media ?? []);
const directories = computed(() => directory.value?.directories ?? []);
const photos = computed(() => photoOnly(media.value));
const videos = computed(() => media.value.filter((m) => m.type === 'video'));
const photoPageItems = computed(() => photos.value.slice(page.value * PAGE_SIZE, (page.value + 1) * PAGE_SIZE).map((m) => ({ ...m, k: pathOf(m.name) })));
const videoPageItems = computed(() => videos.value.slice(videoPage.value * VIDEO_PAGE, (videoPage.value + 1) * VIDEO_PAGE).map((m) => ({ ...m, k: pathOf(m.name) })));
const totalPages = computed(() => Math.max(1, Math.ceil(photos.value.length / PAGE_SIZE)));
const totalVideoPages = computed(() => Math.max(1, Math.ceil(videos.value.length / VIDEO_PAGE)));
const countLabel = computed(() => formatCount(directory.value?.count.media ?? 0));
const currentTitle = computed(() => currentPath.value.split('/').filter(Boolean).slice(-1)[0] || '全部照片');
const segCounts = computed(() => ({ photo: photos.value.length, video: videos.value.length, music: audio.value.length }));

/** 分页页脚的「第 1–60 / 共 214」——只写实际载入的区间，不写页码 */
const pageRangeLabel = computed(() => {
  const total = photos.value.length;
  if (!total) return '';
  const start = page.value * PAGE_SIZE + 1;
  const end = Math.min(total, (page.value + 1) * PAGE_SIZE);
  return `第 ${start}–${end} / 共 ${total}`;
});

const headTitle = computed(() => {
  if (view.value === 'album') return albumTitle.value;
  return active.value === 'photo' ? '照片' : active.value === 'video' ? '视频' : '音乐';
});
const headSub = computed(() => {
  if (view.value === 'album') return albumSub.value;
  if (active.value === 'music') {
    const bytes = audio.value.reduce((sum, a) => sum + (a.size ?? 0), 0);
    if (audioLoading.value) return '正在读取音频…';
    return audio.value.length ? `${formatCount(audio.value.length)} 首 · ${formatBytes(bytes)}` : '';
  }
  if (active.value === 'video') return videos.value.length ? `${formatCount(videos.value.length)} 个 · ${countLabel.value} 项媒体` : '';
  return directory.value ? `${countLabel.value} 项` : '';
});

/* ─────────────────────── 相册集 ─────────────────────── */

/**
 * 相册 = 当前目录的子目录 + 拍摄时间（design-system §5.2 / §8：纯前端聚合，不加接口）。
 *
 * 每张卡片要知道张数、日期区间和封面，只能把那个目录列一遍；所以**分批**拉：
 * 首屏 8 个、并发 3，剩下的点「查找更多」再拉。一进图库就把 24 个目录全读一遍，
 * 等于让每个只想看看照片的人也替相册付一次索引成本。
 */
const ALBUM_EAGER = 8;
const albumDetails = ref<Record<string, AlbumDetail>>({});
/** 单独记录失败的目录，允许在相册区重试。 */
const albumFailures = ref<Record<string, string>>({});
const albumMedia = shallowRef<Record<string, PhotoLike[]>>({});
const albumRequested = ref(0);
const albumLoading = ref(false);
/** 相册清单缓存上限：翻过的相册不会无限留在内存里 */
const ALBUM_CACHE = 8;
const ALBUM_CACHE_ITEMS = 4000;

interface AlbumDetail extends PhotoLike {
  count: number;
  from: number | null;
  to: number | null;
  cover: string;
  coverUrl: string;
}

const albums = computed(() => directories.value.map((d) => ({
  name: d.name,
  path: d.path,
  count: albumDetails.value[d.path]?.count ?? null,
  detail: albumDetails.value[d.path] ?? null,
})));
// 只给有照片的目录留封面。未扫描和空目录仍可从下方文件夹区进入。
const visibleAlbums = computed(() => bucketAlbums(albums.value).withPhotos);
const foldersExpanded = ref(false);
const FOLDER_PREVIEW = 6;
const visibleFolders = computed(() => foldersExpanded.value ? directories.value : directories.value.slice(0, FOLDER_PREVIEW));
const albumsExpanded = computed(() => albumRequested.value >= directories.value.length);
const failedAlbums = computed(() => Object.keys(albumFailures.value).length);

async function loadAlbums(version: number, retry = false): Promise<void> {
  const client = session.authClient;
  if (!client || albumLoading.value || version !== loadVersion) return;
  const batch = retry
    ? directories.value.filter((d) => d.path in albumFailures.value)
    : directories.value.slice(albumRequested.value, albumRequested.value + ALBUM_EAGER);
  if (!batch.length) return;
  albumLoading.value = true;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < batch.length && version === loadVersion) {
      const dir = batch[cursor];
      cursor += 1;
      await loadAlbumDetail(dir, version, client);
    }
  };
  try {
    await Promise.all([worker(), worker(), worker()]);
    if (!retry && version === loadVersion) albumRequested.value += batch.length;
  } finally {
    if (version === loadVersion) albumLoading.value = false;
  }
}

async function loadAlbumDetail(dir: { name: string; path: string }, version: number, client: NonNullable<typeof session.authClient>): Promise<void> {
  if (albumDetails.value[dir.path]) return;
  try {
    const res = await client.photoDirectory(dir.path, { deep: true });
    if (version !== loadVersion) return;
    const summary = albumSummary(dir.name, dir.path, res.media);
    if (summary.count && summary.count <= ALBUM_CACHE_ITEMS) rememberAlbum(dir.path, photoOnly(res.media));
    let coverUrl = '';
    if (summary.cover) {
      try {
        // cover 在有路径时已是绝对路径（递归取图可能来自子目录），别再多拼一层
        const coverPath = summary.cover.startsWith('/') ? summary.cover : joinPath(dir.path, summary.cover);
        coverUrl = (await client.photoThumbnail(coverPath, 'small')).dataUrl;
      } catch {
        // 封面抽不出来就留占位：一张封面失败不该让整条横滑变成错误状态
      }
    }
    if (version !== loadVersion) return;
    albumDetails.value[dir.path] = { ...summary, coverUrl };
    if (albumFailures.value[dir.path]) {
      const next = { ...albumFailures.value };
      delete next[dir.path];
      albumFailures.value = next;
    }
  } catch (e) {
    // 单个目录读取失败不影响其他相册和下面的目录入口。
    if (version !== loadVersion) return;
    albumFailures.value = { ...albumFailures.value, [dir.path]: e instanceof Error ? e.message : String(e) };
  }
}

function rememberAlbum(path: string, items: PhotoLike[]): void {
  const cache = albumMedia.value;
  delete cache[path];
  if (items.length > ALBUM_CACHE_ITEMS) return;
  const keys = Object.keys(cache);
  let total = keys.reduce((n, key) => n + cache[key].length, items.length);
  while (keys.length >= ALBUM_CACHE || total > ALBUM_CACHE_ITEMS) {
    const oldest = keys.shift()!;
    total -= cache[oldest].length;
    delete cache[oldest];
  }
  cache[path] = items;
}

function expandAlbums(): void {
  haptic();
  void loadAlbums(loadVersion);
}

/** 只重试失败的那几个：整批重跑会把 21 次深度列举再来一遍 */
function retryFailedAlbums(): void {
  haptic();
  void loadAlbums(loadVersion, true);
}

/* ─────────────────────── 相册内页 ─────────────────────── */

const ALBUM_STEP = 60;
const view = ref<'gallery' | 'album'>('gallery');
const albumPath = ref('');
const albumTitle = ref('');
const albumItems = shallowRef<PhotoLike[]>([]);
const albumState = ref<'loading' | 'ready' | 'error'>('ready');
const albumMessage = ref('');
const albumOffset = ref(0);
let albumRequest = 0;

const albumSummaryOf = computed(() => albumSummary(albumTitle.value, albumPath.value, albumItems.value));
const albumSub = computed(() => albumSubtitle(albumSummaryOf.value));
const albumGroups = computed(() => albumWindow(albumItems.value, albumOffset.value, ALBUM_STEP));
const albumPagePaths = computed(() => albumPaths(albumItems.value.slice(albumOffset.value, albumOffset.value + ALBUM_STEP)));

async function openAlbum(name: string, path: string): Promise<void> {
  haptic();
  const request = ++albumRequest;
  closeViewer();
  view.value = 'album';
  albumPath.value = path;
  albumTitle.value = name;
  albumOffset.value = 0;
  albumMessage.value = '';
  const cached = albumMedia.value[path];
  if (cached) {
    albumItems.value = albumOrder(cached);
    albumState.value = 'ready';
    void loadThumbnails(albumPaths(albumItems.value.slice(0, ALBUM_STEP)), loadVersion);
    return;
  }
  albumState.value = 'loading';
  void loadThumbnails([], loadVersion);
  albumItems.value = [];
  const version = loadVersion;
  const client = session.authClient;
  if (!client) {
    albumState.value = 'error';
    albumMessage.value = '请先连接 NAS';
    return;
  }
  const title = albumTitle.value;
  try {
    const res = await client.photoDirectory(path, { deep: true });
    if (request !== albumRequest || version !== loadVersion || view.value !== 'album' || albumPath.value !== path) return;
    const shots = photoOnly(res.media);
    albumItems.value = albumOrder(shots);
    rememberAlbum(path, shots);
    albumState.value = 'ready';
    if (albumFailures.value[path]) {
      const next = { ...albumFailures.value };
      delete next[path];
      albumFailures.value = next;
    }
    albumTitle.value = title;
    void loadThumbnails(albumPagePaths.value, version);
  } catch (e) {
    if (request === albumRequest && version === loadVersion && albumPath.value === path) {
      albumState.value = 'error';
      albumMessage.value = e instanceof Error ? e.message : String(e);
    }
  }
}

function closeAlbum(): void {
  albumRequest++;
  closeViewer();
  view.value = 'gallery';
  albumItems.value = [];
  albumState.value = 'ready';
  albumMessage.value = '';
}

function returnToGallery(): void {
  closeAlbum();
  void loadThumbnails(photoPageItems.value.map(m => pathOf(m.name)), loadVersion);
}

function changeAlbumPage(delta: number): void {
  const offset = albumOffset.value + delta * ALBUM_STEP;
  if (offset < 0 || offset >= albumItems.value.length) return;
  albumOffset.value = offset;
  void loadThumbnails(albumPagePaths.value, loadVersion);
  uni.pageScrollTo({ scrollTop: 0, duration: 0 });
}

function albumPaths(items: PhotoLike[]): string[] {
  // 递归取图后同一相册里的图可能在不同子目录：有绝对路径就用它，
  // 否则「相册目录 + 文件名」会拼出 404（真机上撞到过整屏占位图）
  return items.map((item) => item.path ?? joinPath(albumPath.value, item.name));
}

/* ─────────────────────── 预览 ─────────────────────── */

/**
 * 预览在一个页面内做浮层，不从路由再进一屏。
 *
 * 这样「关闭回到进来之前那一屏」就是结构自带的：从图库点开回图库，
 * 从相册点开回相册，不用记 from，也没有第二次数据加载。
 */
interface ViewerState {
  items: PhotoLike[];
  index: number;
}

const viewer = ref<ViewerState | null>(null);
const viewerUrl = ref('');
const viewerError = ref('');
const viewerBusy = ref(false);
const largeCache = new Map<string, string>();
const largeRequests = new Map<string, Promise<string>>();
let neighborTimer: ReturnType<typeof setTimeout> | undefined;
const screenInfo = uni.getSystemInfoSync();
const viewerInset = Math.max(0, Number(screenInfo.statusBarHeight) || 0,
  Number(screenInfo.safeAreaInsets?.top) || 0, Number(screenInfo.safeArea?.top) || 0);
let resumeGrid: (() => void) | undefined;
let gridPaused: Promise<void> | undefined;
let viewerSeq = 0;
onBackPress(() => {
  if (!viewer.value) {
    if (view.value !== 'album') return false;
    returnToGallery();
    return true;
  }
  closeViewer();
  return true;
});

const viewerItem = computed(() => (viewer.value ? viewer.value.items[viewer.value.index] : undefined));
const viewerFilm = computed(() => {
  if (!viewer.value) return { cells: [], start: 0 };
  return windowAround(viewer.value.items, viewer.value.index, 17);
});
/** 胶片条只在有变化时改 scroll-left；46 = 40px 缩略 + 6px 缝隙 */
const filmScroll = computed(() => {
  if (!viewer.value) return 0;
  return Math.max(0, (viewer.value.index - viewerFilm.value.start - 3) * 46);
});

function viewerPathOf(item: PhotoLike | undefined): string {
  if (!item) return '';
  if (item.path) return item.path;
  return joinPath(view.value === 'album' ? albumPath.value : currentPath.value, item.name);
}

function openViewer(items: PhotoLike[], index: number): void {
  if (!items.length) return;
  haptic();
  // 让已发出的请求完成，挂起列表的下一批请求，给主图留出连接。
  gridPaused ??= new Promise<void>(resolve => { resumeGrid = resolve; });
  viewer.value = { items, index: Math.min(Math.max(index, 0), items.length - 1) };
  void nextTick(measureStage);
  viewerError.value = '';
  void showAt(viewer.value.index);
}

async function showAt(index: number): Promise<void> {
  const state = viewer.value;
  if (!state || !state.items.length) return;
  const changing = state.index !== index;
  state.index = stepIndex(index, 0, state.items.length);
  resetZoom();
  const item = state.items[state.index];
  const path = viewerPathOf(item);
  const seq = ++viewerSeq;
  clearTimeout(neighborTimer);
  viewerError.value = '';
  const hit = largeCache.get(path);
  if (hit) {
    viewerBusy.value = false;
    viewerUrl.value = hit;
    scheduleNeighbors();
    return;
  }
  // 先用这一页已有的小图顶着：从缩略图切到 large 是一秒内的事，
  // 中间留一块黑屏会让人以为图加载失败。
  viewerUrl.value = thumbnails.value[path] ?? '';
  viewerBusy.value = true;
  try {
    // 连续翻页只为停下来的那一张发起新请求，命中预取则立即复用。
    if (changing && !largeRequests.has(path)) {
      await new Promise(resolve => setTimeout(resolve, 75));
      if (seq !== viewerSeq) return;
    }
    const url = await fetchLarge(path);
    if (seq !== viewerSeq) return;
    viewerUrl.value = url;
  } catch (e) {
    if (seq !== viewerSeq) return;
    viewerError.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (seq === viewerSeq) viewerBusy.value = false;
  }
  scheduleNeighbors();
}

function fetchLarge(path: string): Promise<string> {
  const existing = largeRequests.get(path);
  if (existing) return existing;
  const client = session.authClient;
  if (!client) return Promise.reject(new Error('请先连接 NAS'));
  const request = client.photoThumbnail(path, 'large').then(image => {
    if (!image?.dataUrl) throw new Error('预览图为空，请重试');
    if (largeRequests.get(path) === request) rememberLarge(path, image.dataUrl);
    return image.dataUrl;
  }).finally(() => {
    if (largeRequests.get(path) === request) largeRequests.delete(path);
  });
  largeRequests.set(path, request);
  return request;
}

function imageFailed(): void {
  if (!viewer.value || viewerBusy.value) return;
  const path = viewerPathOf(viewerItem.value);
  largeCache.delete(path);
  viewerUrl.value = thumbnails.value[path] === viewerUrl.value ? '' : thumbnails.value[path] || '';
  viewerError.value = '预览图无法显示';
}

function rememberLarge(path: string, url: string): void {
  largeCache.set(path, url);
  if (largeCache.size > 6) {
    const oldest = largeCache.keys().next().value;
    if (oldest) largeCache.delete(oldest);
  }
}

/** 预取左右邻居：翻页时手感差别全在这儿，但只取两张，不要整页扫 */
function scheduleNeighbors(): void {
  neighborTimer = setTimeout(loadNeighbors, 220);
}
function loadNeighbors(): void {
  const state = viewer.value;
  if (!state) return;
  void loadThumbnails(viewerFilm.value.cells.map(cell => viewerPathOf(cell.item)), loadVersion, viewerSeq);
  for (const delta of [1, -1]) {
    const item = state.items[stepIndex(state.index, delta, state.items.length)];
    const path = viewerPathOf(item);
    if (!path || largeCache.has(path)) continue;
    void fetchLarge(path).catch(() => {});
  }
}

function stepViewer(delta: number): void {
  const state = viewer.value;
  if (!state) return;
  if (Date.now() < zoneMutedUntil) return;
  haptic();
  void showAt(state.index + delta);
}

function jumpViewer(index: number): void {
  const state = viewer.value;
  if (!state || index === state.index) return;
  haptic();
  void showAt(index);
}

function retryViewer(): void {
  const state = viewer.value;
  if (!state) return;
  largeCache.delete(viewerPathOf(state.items[state.index]));
  void showAt(state.index);
}

function closeViewer(): void {
  if (!viewer.value) return;
  viewerSeq += 1;
  clearTimeout(neighborTimer);
  largeRequests.clear();
  largeCache.clear();
  resumeGrid?.();
  resumeGrid = undefined;
  gridPaused = undefined;
  viewer.value = null;
  viewerUrl.value = '';
  viewerError.value = '';
  viewerBusy.value = false;
  resetZoom();
}

function viewerThumb(item: PhotoLike): string {
  return thumbnails.value[viewerPathOf(item)] ?? '';
}

/* ─────────────────────── 预览放大与拖动 ─────────────────────── */

/**
 * 放大只作用在 `.vs-big` 上（CSS transform），不改容器、不换图：
 * 换图会重新解码，翻一页卡一下，放大时更明显。
 *
 * 手势规则（与两侧热区划清界限）：
 * - 双指：等比缩放，焦点跟着指头走，边界由 `clampPan` 兜住
 * - 放大后单指：拖动平移；放大后的点击 = 还原
 * - 未放大时：两侧 1/3 是翻页热区（原有行为），**中间 1/3 用来双击放大**
 *   —— 双击只在中间生效，否则「双击翻两页」和「双击放大」会互相打架
 */
const zoom = ref({ scale: 1, x: 0, y: 0 });
const zoomMoving = ref(false);
const zoomed = computed(() => zoom.value.scale > ZOOM_MIN + 0.01);
const zoomLabel = computed(() => `${zoom.value.scale.toFixed(1)}×`);
const zoomInline = computed(() => zoomStyle(zoom.value.scale, zoom.value.x, zoom.value.y));

const gesture = {
  mode: '' as '' | 'pinch' | 'pan',
  startScale: 1,
  startX: 0,
  startY: 0,
  startDist: 0,
  fromX: 0,
  fromY: 0,
  originX: 0,
  originY: 0,
  boxW: 0,
  boxH: 0,
  moved: false,
};
let lastTap: { at: number; x: number; y: number } | null = null;
/**
 * 「点一下还原」之后要短暂屏蔽热区翻页：还原发生在 touchend，浏览器随后还会
 * 补一次 click，那个 click 正好落在刚恢复的右侧热区上 —— 不挡就是「一点既还原又翻页」。
 */
let zoneMutedUntil = 0;
/** 手指移动超过这个距离就不算「点」了 —— 8px 是手指抖动的量级。 */
const TAP_SLOP = 8;

function resetZoom(): void {
  zoom.value = { scale: 1, x: 0, y: 0 };
  gesture.mode = '';
  gesture.moved = false;
  zoomMoving.value = false;
  lastTap = null;
}

interface TouchPoint {
  clientX: number;
  clientY: number;
}

interface TouchLike {
  touches?: ArrayLike<TouchPoint>;
  changedTouches?: ArrayLike<TouchPoint>;
  currentTarget?: unknown;
}

function pointsOf(e: TouchLike): Array<{ x: number; y: number }> {
  const list = e.touches ? Array.from(e.touches) : [];
  return list.map((t) => ({ x: t.clientX, y: t.clientY }));
}

/**
 * 盒子尺寸与中心：指头坐标要减掉中心才是「相对原点的位置」。
 *
 * 不能只信 `e.currentTarget` —— uni 的事件对象不保证带它，取不到时盒子宽高会
 * 变成 0，于是「平移上限 = 0」：拖不动、双击也会被中间热区判定挡掉。
 * 所以按 currentTarget → DOM 里的 `.vs-stage` → 上一次量到的值 依次回退。
 */
let lastBox = { w: 0, h: 0, cx: 0, cy: 0 };

// App 的逻辑层没有 DOM，用视图层返回的尺寸计算缩放中心和拖动边界。
function measureStage(): void {
  if (!viewer.value) return;
  uni.createSelectorQuery().select('.vs-stage').boundingClientRect(rect => {
    if (!viewer.value || !rect || Array.isArray(rect)) return;
    const { width: w, height: h, left = 0, top = 0 } = rect;
    if (w && h) lastBox = { w, h, cx: left + w / 2, cy: top + h / 2 };
  }).exec();
}

function measureBox(el: unknown): { w: number; h: number; cx: number; cy: number } | null {
  const node = el as {
    getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
    offsetWidth?: number;
    offsetHeight?: number;
  } | null;
  if (!node) return null;
  if (typeof node.getBoundingClientRect === 'function') {
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return { w: rect.width, h: rect.height, cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
    }
  }
  const w = node.offsetWidth ?? 0;
  const h = node.offsetHeight ?? 0;
  if (w > 0 && h > 0) return { w, h, cx: w / 2, cy: h / 2 };
  return null;
}

function stageNode(): Element | null {
  return typeof document === 'undefined' ? null : document.querySelector('.vs-stage');
}

function boxOf(target: unknown): { w: number; h: number; cx: number; cy: number } {
  const hit = measureBox(target) ?? measureBox(stageNode());
  if (hit) {
    lastBox = hit;
    return hit;
  }
  return lastBox;
}

function onStageStart(e: TouchLike): void {
  const box = boxOf(e.currentTarget);
  gesture.boxW = box.w;
  gesture.boxH = box.h;
  gesture.originX = box.cx;
  gesture.originY = box.cy;
  gesture.moved = false;
  const points = pointsOf(e);
  const pinch = pinchOf(points);
  zoomMoving.value = !!pinch || zoomed.value;
  if (pinch) {
    gesture.mode = 'pinch';
    gesture.startScale = zoom.value.scale;
    gesture.startX = zoom.value.x;
    gesture.startY = zoom.value.y;
    gesture.startDist = pinch.distance;
    gesture.fromX = pinch.midX;
    gesture.fromY = pinch.midY;
    return;
  }
  gesture.mode = zoomed.value ? 'pan' : '';
  gesture.startScale = zoom.value.scale;
  gesture.startX = zoom.value.x;
  gesture.startY = zoom.value.y;
  gesture.fromX = points[0]?.x ?? 0;
  gesture.fromY = points[0]?.y ?? 0;
}

function onStageMove(e: TouchLike): void {
  if (gesture.mode === '') {
    const point = e.touches?.[0];
    if (point && Math.hypot(point.clientX - gesture.fromX, point.clientY - gesture.fromY) > TAP_SLOP) gesture.moved = true;
    return;
  }
  const points = pointsOf(e);
  const pinch = pinchOf(points);
  if (pinch && gesture.mode === 'pinch') {
    const next = scaleFromPinch(gesture.startScale, gesture.startDist, pinch.distance);
    const fx = pinch.midX - gesture.originX;
    const fy = pinch.midY - gesture.originY;
    const shiftedX = gesture.startX + (pinch.midX - gesture.fromX);
    const shiftedY = gesture.startY + (pinch.midY - gesture.fromY);
    zoom.value = {
      scale: next,
      x: clampPan(focalPan(shiftedX, gesture.startScale, next, fx), next, gesture.boxW),
      y: clampPan(focalPan(shiftedY, gesture.startScale, next, fy), next, gesture.boxH),
    };
    gesture.moved = true;
    return;
  }
  if (gesture.mode === 'pan' && points[0]) {
    const dx = points[0].x - gesture.fromX;
    const dy = points[0].y - gesture.fromY;
    zoom.value = {
      scale: zoom.value.scale,
      x: clampPan(gesture.startX + dx, zoom.value.scale, gesture.boxW),
      y: clampPan(gesture.startY + dy, zoom.value.scale, gesture.boxH),
    };
    if (Math.hypot(dx, dy) > TAP_SLOP) gesture.moved = true;
  }
}

function cancelStageGesture(): void {
  gesture.mode = '';
  gesture.moved = false;
  zoomMoving.value = false;
  lastTap = null;
  zoneMutedUntil = Date.now() + 300;
}

function onStageEnd(e: TouchLike): void {
  const points = pointsOf(e);
  // 双指还剩一根：保持当前倍率，别把手指抬起当成手势结束
  if (gesture.mode === 'pinch') {
    if (points.length) return;
    zoneMutedUntil = Date.now() + 300;
    zoomMoving.value = false;
    if (zoom.value.scale <= ZOOM_MIN + 0.01) resetZoom();
    else {
      gesture.mode = '';
      lastTap = null;
    }
    return;
  }
  zoomMoving.value = false;
  if (points.length) return;
  const mode = gesture.mode;
  gesture.mode = '';
  // 放大状态下「点一下」= 还原。这一支必须排在 pan 之前：放大后单指按下
  // 一律先记成 pan，若只看 mode 就永远等不到还原。
  if (zoomed.value && !gesture.moved) {
    zoneMutedUntil = Date.now() + 350;
    resetZoom();
    return;
  }
  if (mode === 'pan') {
    lastTap = null;
    return;
  }
  const end = e.changedTouches?.[0];
  const dx = end ? end.clientX - gesture.fromX : 0;
  const dy = end ? end.clientY - gesture.fromY : 0;
  if (gesture.moved || Math.hypot(dx, dy) > TAP_SLOP) {
    cancelStageGesture();
    const step = swipeStep(dx, dy, gesture.boxW || screenInfo.windowWidth);
    const state = viewer.value;
    if (step && state && state.items.length > 1) jumpViewer(stepIndex(state.index, step, state.items.length));
    return;
  }
  const now = { at: Date.now(), x: gesture.fromX, y: gesture.fromY };
  // 两侧 1/3 是翻页热区：那里只翻页，不接管双击，否则一次双击会先翻两页再放大
  if (Math.abs(now.x - gesture.originX) > gesture.boxW * 0.17) {
    lastTap = null;
    return;
  }
  if (gesture.moved || !isDoubleTap(lastTap, now)) {
    lastTap = now;
    return;
  }
  lastTap = null;
  const fx = now.x - gesture.originX;
  const fy = now.y - gesture.originY;
  const scale = ZOOM_DOUBLE;
  zoom.value = {
    scale,
    x: clampPan(doubleTapPan(fx, scale), scale, gesture.boxW),
    y: clampPan(doubleTapPan(fy, scale), scale, gesture.boxH),
  };
}

/* ─────────────────────── 目录与加载 ─────────────────────── */

function requestRootLoad(): void {
  if (!loading.value) void loadRoot();
}

onShow(() => {
  visible = true;
  if (!directory.value) {
    if (configured.value !== false) requestRootLoad();
    return;
  }
  // switchTab 保留页面：目录、分页和已经取得的缩略图都直接复用。
  // 离开时中断的任务只补缺项，不重新请求根目录。
  if (view.value === 'album') {
    if (albumState.value === 'loading') void openAlbum(albumTitle.value, albumPath.value);
    else void loadThumbnails(albumPagePaths.value, loadVersion);
  } else if (active.value === 'music') {
    if (!audioLoaded) void loadAudio();
  } else {
    const items = active.value === 'video' ? videoPageItems.value : photoPageItems.value;
    void loadThumbnails(items.map((m) => pathOf(m.name)), loadVersion);
  }
  if (resumeAlbums) {
    resumeAlbums = false;
    void loadAlbums(loadVersion);
  }
});
function cancelLoad(): void {
  loadVersion++;
  retryAfterStartup?.();
  retryAfterStartup = null;
  loading.value = false;
  audioLoading.value = false;
  resumeAlbums = resumeAlbums || albumLoading.value;
  albumLoading.value = false;
  // 旧请求已失效；保留失败标记，但释放在途标记，让切回来后可以补载。
  thumbPending.value = Object.fromEntries(Object.entries(thumbPending.value).filter(([, state]) => state === 'fail'));
  closeViewer();
}
function leavePage(): void {
  visible = false;
  cancelLoad();
  albumMedia.value = {};
  thumbnails.value = {};
  thumbPending.value = {};
}
onHide(leavePage);
onUnload(leavePage);
watch([() => session.authClient, () => session.isAdmin, () => session.memberBase, () => session.rootVirtual], () => {
  // 启动期由正在等闸门的加载接手；身份或根目录变化后不可复用旧数据。
  if (!startupGate.isOpen) return;
  cancelLoad();
  closeAlbum();
  directory.value = null;
  configured.value = null;
  currentPath.value = '';
  pathStack.value = [];
  page.value = 0;
  videoPage.value = 0;
  thumbnails.value = {};
  thumbPending.value = {};
  audio.value = [];
  audioLoaded = false;
  resumeAlbums = false;
  albumRequested.value = 0;
  albumDetails.value = {};
  albumFailures.value = {};
  albumMedia.value = {};
  if (visible) requestRootLoad();
});

/**
 * 换段才拉自己那一份数据。
 *
 * 视频的封面在照片页已经顺手拉过一遍（同一批缩略图接口），所以只补没拉到的；
 * 音乐必须另读一次文件列表——照片引擎压根不索引音频，把它挂在照片请求上
 * 会让每个只看照片的人多等一个请求。
 */
watch(active, (next) => {
  if (!visible || !directory.value) return;
  if (next === 'music') {
    void loadThumbnails([], loadVersion);
    if (!audioLoaded && !audioLoading.value) void loadAudio();
    return;
  }
  const items = next === 'video' ? videoPageItems.value : photoPageItems.value;
  void loadThumbnails(items.map((m) => pathOf(m.name)), loadVersion);
});

async function loadRoot(): Promise<void> {
  await loadDirectory(undefined, true);
}

async function loadDirectory(path?: string, reset = false): Promise<void> {
  // 冷启动先等启动序列（见 `core/ready.ts`）：此刻的 null 是「还没连上」，
  // 不是「连不上」。等待期间保持「正在连接照片库…」，别让「这个目录里还没有照片」
  // 这种空目录占位在启动那几秒里冒出来。
  //
  // 这道等待同时挡住了上面那个 `watch(session.authClient)` 的早跑：它会在客户端
  // 刚出现、启动序列还没跑完时被触发，若不等门就会写一句「请先连接 NAS」再被覆盖。
  const version = ++loadVersion;
  albumLoading.value = false;
  retryAfterStartup?.();
  retryAfterStartup = null;
  loading.value = true;
  error.value = '';
  const ready = await startupGate.wait();
  if (version !== loadVersion) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    loading.value = false;
    error.value = '正在连接 NAS，请稍候…';
    retryAfterStartup = startupGate.onOpen(() => {
      retryAfterStartup = null;
      void loadDirectory(path, reset);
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
    const status = await client.photoStatus();
    if (version !== loadVersion) return;
    configured.value = status.configured;
    if (!status.configured) {
      directory.value = null;
      loading.value = false;
      return;
    }
    const next = await client.photoDirectory(path ?? ((session.isAdmin ? session.rootVirtual : session.memberBase) || undefined));
    if (version !== loadVersion) return;
    directory.value = next;
    page.value = 0;
    videoPage.value = 0;
    currentPath.value = next.path;
    foldersExpanded.value = false;
    if (reset) pathStack.value = [next.path];
    else if (pathStack.value[pathStack.value.length - 1] !== next.path) pathStack.value.push(next.path);
    thumbnails.value = {};
    // 换目录/换身份：上一轮的「加载中」标记一律作废，否则新目录里的格子会顶着别人的转圈
    thumbPending.value = {};
    audio.value = [];
    audioLoaded = false;
    resumeAlbums = false;
    albumRequested.value = 0;
    albumMedia.value = {};
    albumDetails.value = {};
    albumFailures.value = {};
    const items = active.value === 'video' ? videoPageItems.value : photoPageItems.value;
    if (active.value !== 'music') void loadThumbnails(items.map(m => pathOf(m.name)), version);
    if (active.value === 'music') void loadAudio();
    void loadAlbums(version);
  } catch (e) {
    if (version === loadVersion) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (version === loadVersion) loading.value = false;
  }
}

let gridPaths = new Set<string>();
let filmPaths = new Set<string>();
async function loadThumbnails(paths: string[], version: number, filmSeq?: number): Promise<void> {
  const client = session.authClient;
  if (!client || version !== loadVersion) return;
  // 仅保留可见网格及当前胶片。快速切页时旧批次不再领取下一项。
  const wanted = new Set(paths);
  if (filmSeq === undefined) {
    gridPaths = wanted;
    filmPaths.clear();
  } else filmPaths = wanted;
  const needed = (path: string) => gridPaths.has(path) || filmPaths.has(path);
  for (const path of Object.keys(thumbnails.value)) if (!needed(path)) delete thumbnails.value[path];
  for (const path of Object.keys(thumbPending.value)) {
    if (!needed(path) && thumbPending.value[path] === 'fail') delete thumbPending.value[path];
  }
  let index = 0;
  const worker = async (): Promise<void> => {
    while (index < paths.length && version === loadVersion) {
      if (filmSeq === undefined && gridPaths !== wanted) return;
      if (filmSeq === undefined && gridPaused) {
        await gridPaused;
        continue;
      }
      if (filmSeq !== undefined && filmSeq !== viewerSeq) return;
      const raw = paths[index++];
      if (thumbnails.value[raw]) continue;
      // 失败过的别再重试：进目录时一次铺满，失败了就是失败了（视频封面尤其常见），
      // 反复重试只会把带宽和 CPU 全用在必败的请求上
      if (thumbPending.value[raw]) continue;
      thumbPending.value[raw] = true;
      try {
        const image = await client.photoThumbnail(raw, 'small');
        if (version !== loadVersion) return;
        delete thumbPending.value[raw];
        if (!needed(raw)) continue;
        thumbnails.value[raw] = image.dataUrl;
        if (viewerBusy.value && !viewerUrl.value && raw === viewerPathOf(viewerItem.value)) {
          viewerUrl.value = image.dataUrl;
        }
      } catch {
        // 单张缩略图失败时保留媒体占位，不影响整页浏览。
        // 视频尤其容易走到这里：照片引擎对部分编码生不出封面，那不是错误，是能力边界。
        if (version === loadVersion) {
          if (needed(raw)) thumbPending.value[raw] = 'fail';
          else delete thumbPending.value[raw];
        }
      }
    }
  };
  // 6 路：320px 缩略图单张 5 KB 左右，瓶颈是 RTT 而不是带宽；4 路在 60 张一页时要串行十轮
  await Promise.all(Array.from({ length: filmSeq === undefined ? 6 : 2 }, worker));
}

function joinPath(base: string, name: string): string {
  return `${base.replace(/\/$/, '')}/${name}`;
}

function pathOf(name: string): string {
  return joinPath(currentPath.value, name);
}

/**
 * 起播。视频与音频走同一个入口，区别只在 kind —— 播放器形态由它决定，
 * 页面不再各写一套「打开播放器」的逻辑。
 * 路径统一用 `pathOf()` 拼：目录路径可能带尾斜杠，各拼一次迟早在某一处漏掉。
 */
function playMedia(name: string, kind: 'video' | 'audio'): void {
  haptic();
  void player.open({ path: pathOf(name), name, kind });
}

/**
 * 音乐列表：照片引擎不索引音频，只能读同一目录的文件列表，再按扩展名过滤。
 * 这是**同一次目录索引**的第二种读法，不是另一个接口。
 */
async function loadAudio(): Promise<void> {
  const version = loadVersion;
  const client = session.authClient;
  if (!client) return;
  audioLoading.value = true;
  audioError.value = '';
  try {
    const res = await client.listDir(currentPath.value || undefined);
    if (version !== loadVersion) return;
    audio.value = res.entries
      .filter((e) => e.type === 'file' && kindOf(e.name) === 'audio')
      .map((e) => ({ name: e.name, size: e.size, mtime: e.mtime }));
    audioLoaded = true;
  } catch (e) {
    if (version === loadVersion) audioError.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (version === loadVersion) audioLoading.value = false;
  }
}

function changePage(next: number): void {
  if (!directory.value || next < 0 || next >= totalPages.value) return;
  page.value = next;
  void loadThumbnails(photoPageItems.value.map((m) => pathOf(m.name)), loadVersion);
}

function changeVideoPage(next: number): void {
  if (next < 0 || next >= totalVideoPages.value) return;
  videoPage.value = next;
  void loadThumbnails(videoPageItems.value.map((m) => pathOf(m.name)), loadVersion);
}

function openDirectory(path: string): void {
  haptic();
  if (view.value === 'album') closeAlbum();
  void loadDirectory(path);
}

function goUp(): void {
  if (pathStack.value.length > 1) {
    pathStack.value.pop();
    void loadDirectory(pathStack.value[pathStack.value.length - 1]);
  }
}

function takenLabel(value: number | null): string {
  return value ? new Date(value).toLocaleDateString() : '日期未知';
}

</script>

<template>
  <view class="page nas-gallery-page">
    <view class="body">
      <!-- 相册内页的页头自己带返回：AppHeader 的返回是「退上一页路由」，
           而相册是同一页里的子视图，退的是视图不是路由 -->
      <view v-if="view === 'album'" class="hdr album-hdr">
        <view class="iconbtn" role="button" aria-label="返回照片" @tap="returnToGallery"><view class="chev" /></view>
        <view class="ttl">
          {{ headTitle }}
          <text v-if="headSub" class="sub">{{ headSub }}</text>
        </view>
        <view class="iconbtn" role="button" aria-label="刷新相册" @tap="openAlbum(albumTitle, albumPath)"><image class="header-refresh" src="/static/nav/refresh.svg" aria-hidden="true" /></view>
      </view>
      <AppHeader v-else title="云相册" action="⟳" action-label="刷新" @action="loadRoot">
        <template #tools>
          <view v-if="directory && pathStack.length <= 1" class="library-place">
            <image class="action-symbol" src="/static/nav/files.svg" aria-hidden="true" />
            <text class="location-name">{{ currentTitle }}</text>
          </view>
        </template>
      </AppHeader>

      <view v-if="loading && !directory" class="state-card">正在连接照片库…</view>
      <view v-else-if="error && !directory" class="state-card">
        <text class="state-title">暂时无法读取</text>
        <text class="state-desc">{{ error }}</text>
        <view class="primary-btn" @tap="loadRoot">重试</view>
      </view>
      <view v-else-if="configured === false" class="state-card">
        <text class="state-title">照片库还未启用</text>
        <text class="state-desc">在 NAS 部署 PiGallery2 并配置照片目录后，就能在这里浏览。</text>
        <view class="quiet">照片服务只读 NAS 文件，并按成员目录权限显示内容。</view>
      </view>

      <template v-else-if="directory">
        <!-- ============ 相册内页 ============ -->
        <template v-if="view === 'album'">
          <view v-if="albumState === 'loading'" class="state-card">正在读取相册…</view>
          <view v-else-if="albumState === 'error'" class="state-card">
            <text class="state-title">这个相册暂时读不到</text>
            <text class="state-desc">{{ albumMessage }}</text>
            <view class="primary-btn" @tap="openAlbum(albumTitle, albumPath)">重试</view>
          </view>
          <template v-else>
            <view v-if="!albumItems.length" class="empty-card">这个相册里还没有照片</view>
            <view v-for="group in albumGroups" :key="group.key" class="agrp">
              <view class="ah"><text>{{ group.title }}</text><text>{{ group.count }} 张</text></view>
              <view class="agrid">
                <view
                  v-for="(item, i) in group.items"
                  :key="item.path || item.name"
                  class="acell"
                  role="button"
                  :aria-label="`查看 ${item.name}`"
                  @tap="openViewer(albumItems, group.start + i)"
                >
                  <image v-if="viewerThumb(item)" class="aimg" :src="viewerThumb(item)" mode="aspectFill" lazy-load />
                  <view v-else class="aph"><image class="action-symbol" src="/static/nav/media.svg" aria-hidden="true" /></view>
                </view>
              </view>
            </view>
            <view v-if="albumItems.length > ALBUM_STEP" class="album-more">
              <view v-if="albumOffset" class="quiet-btn" role="button" @tap="changeAlbumPage(-1)">上一页</view>
              <text>{{ albumOffset / ALBUM_STEP + 1 }} / {{ Math.ceil(albumItems.length / ALBUM_STEP) }}</text>
              <view v-if="albumOffset + ALBUM_STEP < albumItems.length" class="quiet-btn" role="button" @tap="changeAlbumPage(1)">下一页</view>
            </view>
          </template>
        </template>

        <!-- ============ 图库 ============ -->
        <template v-else>
          <view v-if="error" class="inline-error">{{ error }}</view>

          <MediaSeg v-model="active" :counts="segCounts" />

          <view v-if="pathStack.length > 1" class="bc">
            <view class="up" role="button" @tap="goUp"><view class="chev" />上一级</view>
            <text class="location-name">{{ currentTitle }}</text>
          </view>

          <!-- 相册集：横滑封面卡。只在照片段出现——视频与音乐没有「事件」这一层 -->
          <template v-if="active === 'photo' && directories.length && (visibleAlbums.length || albumLoading || failedAlbums || !albumsExpanded)">
            <view class="section-heading">
              <text>相册</text>
              <text v-if="albumLoading">正在查找相册…</text>
              <text v-else-if="!albumsExpanded" class="act" role="button" @tap="expandAlbums">查找更多</text>
              <text v-else>{{ visibleAlbums.length }} 个</text>
            </view>
            <view v-if="visibleAlbums.length" class="albums" :class="{ pair: visibleAlbums.length === 2, scrollable: visibleAlbums.length > 3 }">
              <view
                v-for="album in visibleAlbums"
                :key="album.path"
                class="al"
                role="button"
                :aria-label="`打开相册 ${album.name}，${album.count} 张`"
                @tap="openAlbum(album.name, album.path)"
              >
                <image v-if="album.detail?.coverUrl" class="covimg" :src="album.detail.coverUrl" mode="aspectFill" />
                <view v-else class="covph"><image class="action-symbol" src="/static/nav/media.svg" aria-hidden="true" /></view>
                <view class="album-label" :class="{ covered: !!album.detail?.coverUrl }">
                  <text class="nm">{{ album.name }}</text>
                  <text v-if="album.detail" class="cnt">{{ album.detail.count }} 张</text>
                  <text v-if="album.detail" class="sub">{{ rangeLabel(album.detail.from, album.detail.to) }}</text>
                </view>
              </view>
            </view>
            <view v-else-if="!albumLoading && !albumsExpanded" class="album-note">已查找 {{ albumRequested }} 个文件夹，暂未找到相册</view>
            <view v-if="failedAlbums && !albumLoading" class="album-retry" role="button" @tap="retryFailedAlbums">
              {{ failedAlbums }} 个文件夹读取失败，点此重试
            </view>
          </template>

          <view v-if="directories.length" class="section-heading">
            <text>文件夹</text>
            <text v-if="directories.length > FOLDER_PREVIEW" class="act" role="button" @tap="foldersExpanded = !foldersExpanded">
              {{ foldersExpanded ? '收起' : `查看全部 ${directories.length} 个` }}
            </text>
            <text v-else>{{ directories.length }} 个</text>
          </view>
          <view v-if="directories.length" class="folder-list">
            <view v-for="folder in visibleFolders" :key="folder.path" class="folder-row" role="button" :aria-label="`打开文件夹 ${folder.name}`" @tap="openDirectory(folder.path)">
              <image class="folder-symbol" src="/static/art/folder.svg" mode="aspectFit" aria-hidden="true" />
              <text class="folder-name">{{ folder.name }}</text>
            </view>
          </view>

          <!-- 网格保留完整的画面空间，文件名与拍摄时间在预览中显示。 -->
          <template v-if="active === 'photo'">
            <view v-if="photos.length" class="section-heading"><text>当前目录的照片</text><text>{{ totalPages > 1 ? pageRangeLabel : `${photos.length} 张` }}</text></view>
            <view v-if="photos.length" class="photo-grid">
              <view
                v-for="(item, i) in photoPageItems"
                :key="item.name"
                class="photo-cell"
                role="button"
                :aria-label="`预览 ${item.name}`"
                @tap="openViewer(photos, page * PAGE_SIZE + i)"
              >
                <image v-if="thumbnails[item.k]" class="photo" :src="thumbnails[item.k]" mode="aspectFill" />
                <view v-else class="photo-placeholder">
                  <view v-if="thumbPending[item.k] === true" class="photo-spinner" />
                  <text v-else-if="thumbPending[item.k] === 'fail'">!</text>
                  <image v-else class="action-symbol" src="/static/nav/media.svg" aria-hidden="true" />
                </view>
              </view>
            </view>
            <view v-if="totalPages > 1" class="photo-pager">
              <button :disabled="page === 0" @tap="changePage(page - 1)">上一页</button>
              <text>{{ page + 1 }} / {{ totalPages }}</text>
              <button :disabled="page + 1 >= totalPages" @tap="changePage(page + 1)">下一页</button>
            </view>
            <view v-if="!photos.length && !directories.length" class="empty-card">这个目录里还没有照片</view>
          </template>

          <!-- 视频：16:9、中央播放标记、右下时长（未知就不标） -->
          <template v-else-if="active === 'video'">
            <view v-if="videos.length" class="section-heading"><text>全部视频</text><text>{{ videos.length }}</text></view>
            <view v-if="videos.length" class="video-wall">
              <view v-for="item in videoPageItems" :key="item.name" class="vc" @tap="playMedia(item.name, 'video')">
                <view class="vth">
                  <image v-if="thumbnails[item.k]" class="vimg" :src="thumbnails[item.k]" mode="aspectFill" />
                    <view v-else class="vph">
                    <view v-if="thumbPending[item.k] === true" class="photo-spinner" />
                    <text v-else>▶</text>
                  </view>
                  <view class="pb" aria-hidden="true">▶</view>
                </view>
                <view class="vtxt">
                  <text class="vname">{{ item.name }}</text>
                  <text class="vmeta">{{ item.size ? formatBytes(item.size) : '大小未知' }} · {{ takenLabel(item.takenAt) }}</text>
                </view>
              </view>
            </view>
            <view v-if="totalVideoPages > 1" class="photo-pager">
              <button :disabled="videoPage === 0" @tap="changeVideoPage(videoPage - 1)">上一页</button>
              <text>{{ videoPage + 1 }} / {{ totalVideoPages }}</text>
              <button :disabled="videoPage + 1 >= totalVideoPages" @tap="changeVideoPage(videoPage + 1)">下一页</button>
            </view>
            <view v-if="!videos.length && !directories.length" class="empty-card">这个目录里还没有视频</view>
          </template>

          <!-- 音乐：不拿照片当封面 -->
          <template v-else>
            <view v-if="audioLoading" class="state-card">正在读取音频…</view>
            <view v-else-if="audioError" class="inline-error">{{ audioError }}</view>
            <template v-else>
              <view v-if="audio.length" class="section-heading"><text>这个目录的音轨</text><text>{{ audio.length }}</text></view>
              <view v-if="audio.length" class="set">
                <view
                  v-for="(track, i) in audio"
                  :key="track.name"
                  class="trk"
                  :class="{ on: player.current?.path === pathOf(track.name) }"
                  @tap="playMedia(track.name, 'audio')"
                >
                  <text class="no">{{ player.current?.path === pathOf(track.name) && player.playing ? '▶' : String(i + 1).padStart(2, '0') }}</text>
                  <view class="tk-m">
                    <text class="tk-n">{{ titleOf(track.name) }}</text>
                    <text class="tk-a">音频 · {{ track.mtime ? takenLabel(track.mtime) : '时间未知' }}</text>
                  </view>
                  <text class="tk-t">{{ formatBytes(track.size ?? 0) }}</text>
                </view>
              </view>
              <view v-if="!audio.length && !directories.length" class="empty-card">这个目录里还没有音频</view>
            </template>
          </template>
        </template>
      </template>
    </view>

    <TabBar current="media" />

    <!-- 全屏预览：整屏深色、左右 34% 热区、底部胶片条（§5.2 viewer） -->
    <view v-if="viewer" class="vs" :style="{ '--viewer-inset': viewerInset + 'px' }" @tap.stop>
      <view class="vs-top">
        <view class="vs-close" role="button" aria-label="关闭预览" @tap.stop="closeViewer"><text>×</text></view>
        <text class="vs-idx">{{ viewer.index + 1 }} / {{ viewer.items.length }}</text>
      </view>

      <view
        class="vs-stage"
        @touchstart.stop="onStageStart"
        @touchmove.stop.prevent="onStageMove"
        @touchend.stop="onStageEnd"
        @touchcancel.stop="cancelStageGesture"
      >
        <image
          v-if="viewerUrl"
          class="vs-big"
          :class="{ faded: !!viewerError, moving: zoomMoving }"
          :style="zoomInline"
          :src="viewerUrl"
          :key="viewer.index"
          @error="imageFailed"
          mode="aspectFit"
        />
        <view v-if="viewerError" class="vs-fail">
          <text class="vs-fail-text">{{ viewerError }}</text>
          <view class="vs-retry" role="button" @tap.stop="retryViewer">重试</view>
        </view>
        <view v-else-if="!viewerUrl" class="vs-loading">正在加载预览…</view>
        <view v-if="zoomed" class="vs-zoom" aria-live="polite"><text>{{ zoomLabel }} · 点击还原</text></view>
        <view class="vs-zone prev" :class="{ off: zoomed }" role="button" aria-label="上一张" @tap.stop="stepViewer(-1)"></view>
        <view class="vs-zone next" :class="{ off: zoomed }" role="button" aria-label="下一张" @tap.stop="stepViewer(1)"></view>
        <text class="vs-arw prev" aria-hidden="true">‹</text>
        <text class="vs-arw next" aria-hidden="true">›</text>
      </view>

      <scroll-view class="vs-film" scroll-x :scroll-left="filmScroll" :show-scrollbar="false">
        <view class="vs-track" :style="{ width: (viewerFilm.cells.length * 46 + 26) + 'px' }">
        <view
          v-for="cell in viewerFilm.cells"
          :key="cell.index"
          class="vs-frame"
          :class="{ on: cell.index === viewer.index }"
          :aria-current="cell.index === viewer.index ? 'true' : 'false'"
          :aria-label="`第 ${cell.index + 1} 张 ${cell.item.name}`"
          role="button"
          @tap.stop="jumpViewer(cell.index)"
        >
          <image v-if="viewerThumb(cell.item)" class="vs-frame-img" :src="viewerThumb(cell.item)" mode="aspectFill" />
        </view>
        </view>
      </scroll-view>

      <view class="vs-bot">
        <text class="vs-name">{{ viewerItem?.name }}</text>
        <text class="vs-meta">{{ viewerMeta(viewerItem) }}</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.nas-gallery-page { background: var(--bg); }

.library-place, .bc, .up { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.library-place { max-width: 46%; color: var(--sub); margin-right: 6px; }
.library-place .action-symbol { width: 17px; height: 17px; }
.location-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc { justify-content: space-between; border-bottom: 1px solid var(--line); }
.bc .up { flex: none; min-height: 44px; padding: 0 12px 0 3px; color: var(--primary-dark); }
.chev { width: 8px; height: 8px; transform: rotate(45deg); border: solid currentColor; border-width: 0 0 2px 2px; }

.section-heading { display: flex; align-items: center; justify-content: space-between; margin: 9px 0 5px; min-height: 44px; color: var(--text); font-size: 17px; font-weight: 650; }
.section-heading > :last-child:not(:first-child) { color: var(--muted); font-size: 13px; font-weight: 400; }
.section-heading > .act:last-child:not(:first-child) { color: var(--primary-dark); font-weight: 550; padding: 10px 0 10px 12px; }
.state-card, .empty-card { background: var(--card); border: 1px solid var(--line); border-radius: var(--r-lg); }
.folder-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.folder-row { min-width: 0; min-height: 48px; display: flex; align-items: center; gap: 9px; padding: 0 12px; background: var(--paper); border-radius: 15px; }
.folder-row:active { background: var(--soft); }
.folder-symbol { flex: none; width: 28px; height: 25px; }
.folder-name { color: var(--text); font-size: 14px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 第一张占双行，后续相册纵向两张为一列。异步封面重排时不吸附或自动滚动。 */
.albums {
  display: grid;
  grid-template-rows: repeat(2, minmax(0, 1fr));
  grid-template-columns: 56% 1fr;
  grid-auto-flow: column;
  grid-auto-columns: 42%;
  height: 194px;
  height: clamp(174px, 52vw, 248px);
  gap: 7px;
  overflow-x: auto;
  overflow-anchor: none;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
}
.albums.scrollable { grid-template-columns: 49% 40%; }
.albums.pair { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.albums::-webkit-scrollbar { display: none; }
.al { position: relative; overflow: hidden; border-radius: 19px; background: var(--soft); transition: transform var(--dur-1); }
.al:first-child, .pair .al { grid-row: span 2; }
.al:only-child { grid-column: 1 / -1; }
.scrollable .al:last-child:nth-child(even) { grid-row: span 2; }
.al:active { transform: scale(0.98); }
.covimg, .covph { position: absolute; inset: 0; width: 100%; height: 100%; }
.covph { display: flex; justify-content: center; align-items: flex-start; background: var(--surface-cool); }
.covph .action-symbol { margin-top: 12%; opacity: .6; }
.album-label { position: absolute; bottom: 0; left: 0; right: 0; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline; column-gap: 4px; padding: 24px 10px 9px; color: var(--text); }
.album-label.covered { color: white; background: linear-gradient(transparent, rgba(15,14,11,.72)); text-shadow: 0 1px 4px rgba(0,0,0,.36); }
.nm { font-size: 14px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cnt { font-size: 11px; font-variant-numeric: tabular-nums; }
.al .sub { display: none; grid-column: 1 / -1; margin-top: 3px; font-size: 11px; line-height: 1.45; color: inherit; opacity: .93; }
.al:first-child .album-label { padding: 44px 14px 13px; }
.al:first-child .nm { font-size: 21px; }
.album-label.covered .cnt { align-self: center; background: rgba(12,15,30,.38); border: 1px solid rgba(255,255,255,.22); padding: 1px 6px; border-radius: 12px; }
@media (max-width: 359px) {
  .al:not(:first-child) .album-label.covered { top: 0; align-content: end; grid-template-columns: minmax(0, 1fr); background: linear-gradient(transparent 30%, rgba(15,14,11,.75)); }
  .al:not(:first-child) .album-label.covered .cnt { position: absolute; top: 7px; right: 8px; }
}
.al:first-child .sub { display: block; }
.pair .al .album-label { padding: 30px 10px 10px; }
.pair .al .nm { font-size: 16px; }
.pair .al .sub { display: block; }

/* 当前目录的照片和相册内页共用正方形网格。 */
.photo-grid, .agrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
.photo-pager { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 14px 0; color: var(--muted); font-size: 12px; }
.photo-pager button { margin: 0; height: 34px; padding: 0 14px; border-radius: var(--r-pill); border: 1px solid var(--line); font-size: 12px; line-height: 32px; background: var(--paper); color: var(--sub); }
.photo-pager button[disabled] { opacity: .4; }
.photo-cell, .acell { position: relative; padding-top: 100%; overflow: hidden; background: var(--soft); border-radius: var(--r-sm); }
.photo, .photo-placeholder { position: absolute; inset: 0; width: 100%; height: 100%; }
.photo-placeholder { display: grid; place-items: center; color: var(--muted); background: linear-gradient(145deg, var(--sage), var(--tint)); font-size: 22px; }
/* 加载中：一圈转动的细环。用 CSS 动画而不是图片，省一个资源请求 */
.photo-spinner { width: 24px; height: 24px; border-radius: 50%; border: 2px solid rgba(120, 140, 130, .28); border-top-color: var(--accent, #4f7a5f); animation: phspin .75s linear infinite; }
@keyframes phspin { to { transform: rotate(360deg); } }

/* —— 相册内页：日期分组 + 三列纯图 —— */
.album-hdr { display: flex; align-items: center; gap: 8px; }
.album-hdr .ttl { flex: 1; min-width: 0; }
.album-hdr .chev { width: 10px; height: 10px; }
.agrp { margin-top: 16px; }
.ah { display: flex; align-items: baseline; justify-content: space-between; margin: 0 0 9px; font-size: 15px; font-weight: 600; }
.ah text + text { color: var(--muted); font-size: 13px; font-weight: 400; }
.acell:active { opacity: .78; }
.aimg, .aph { position: absolute; inset: 0; width: 100%; height: 100%; }
.aph { display: grid; place-items: center; color: var(--muted); background: linear-gradient(145deg, var(--sage), var(--tint)); font-size: 17px; }
.album-more { margin-top: 14px; display: flex; justify-content: center; align-items: center; gap: 16px; font-size: 13px; }
.album-retry { color: var(--primary-dark); font-size: 13px; padding: 12px 0; }
.quiet-btn { padding: 9px 16px; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--card); color: var(--primary-dark); font-size: 12px; }
.album-note { margin-top: 14px; color: var(--muted); font-size: 11px; text-align: center; }

/* —— 视频：16:9，形态必须和照片一眼分得开 —— */
.video-wall { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.vc { min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--paper); }
.vc:active { transform: scale(0.978); }
.vth { position: relative; aspect-ratio: 16 / 9; background: var(--sage); }
.vimg, .vph { position: absolute; inset: 0; width: 100%; height: 100%; }
.vph { display: grid; place-items: center; color: var(--muted); background: linear-gradient(145deg, var(--sage), var(--tint)); font-size: 20px; }
/* 中央播放标记：是「这一类是视频」的类型标识，不是按钮——点卡片才进预览 */
.pb { position: absolute; left: 50%; top: 50%; width: 34px; height: 34px; margin: -17px 0 0 -17px; display: grid; place-items: center; border-radius: 50%; background: rgba(10, 14, 18, 0.52); color: #fff; font-size: 12px; }
.vtxt { padding: 8px 9px 9px; display: flex; flex-direction: column; gap: 3px; }
.vname { font-size: 12px; font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vmeta { font-size: 10px; color: var(--muted); }

/* —— 音乐：列表不拿照片当封面 —— */
.set { border: 1px solid var(--line); border-radius: var(--r-lg); background: var(--paper); overflow: hidden; }
.trk { display: flex; align-items: center; gap: 11px; min-height: 56px; padding: 8px 14px; border-bottom: 1px solid var(--hair); }
.trk:last-child { border-bottom: 0; }
.no { flex: none; width: 18px; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
.tk-m { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.tk-n { font-size: 13px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tk-a { font-size: 10.5px; color: var(--muted); }
.tk-t { flex: none; font-size: 11px; color: var(--sub); font-variant-numeric: tabular-nums; }

.state-card { padding: 22px 18px; margin-top: 12px; display: flex; flex-direction: column; gap: 10px; }
.state-title { font-size: 17px; font-weight: 600; }
.state-desc, .quiet { color: var(--muted); font-size: 13px; line-height: 1.6; }
.quiet { padding-top: 10px; border-top: 1px solid var(--hair); }
.primary-btn { align-self: flex-start; margin-top: 4px; padding: 12px 18px; border-radius: 12px; background: var(--cta-bg); color: var(--cta-fg); font-size: 14px; }
.empty-card { padding: 36px 16px; text-align: center; color: var(--muted); font-size: 13px; }
.inline-error { padding: 10px 12px; margin: 8px 0; color: var(--danger); background: var(--danger-soft); border-radius: 10px; font-size: 12px; }

/* —— 全屏预览：整屏深色，不跟主题（需求 §7） —— */
.vs { position: fixed; z-index: 1000; top: 0; right: 0; bottom: 0; left: 0; overflow: hidden; display: flex; flex-direction: column; background: #0A0E12; }
.vs-top { position: relative; z-index: 5; flex: none; padding: calc(10px + var(--viewer-inset, 0px)) 16px 6px; padding-top: calc(10px + max(var(--viewer-inset, 0px), var(--status-bar-height, 0px), env(safe-area-inset-top, 0px))); display: flex; align-items: center; gap: 10px; color: #fff; }
.vs-close { width: 44px; height: 44px; border-radius: 50%; background: rgba(255, 255, 255, .12); border: 1px solid rgba(255, 255, 255, .16); display: flex; align-items: center; justify-content: center; color: #fff; font-size: 24px; line-height: 1; }
.vs-idx { margin-left: auto; font-size: 12px; color: rgba(255, 255, 255, .72); font-variant-numeric: tabular-nums; letter-spacing: .02em; }
.vs-stage { flex: 1 1 0px; min-height: 0; overflow: hidden; position: relative; display: flex; align-items: center; justify-content: center; padding: 6px 8px; }
.vs-big { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border-radius: 6px; transition: opacity .16s, transform .18s ease; will-change: transform; }
/* 原图失败时留着上一张小图当底，但必须压暗并盖上重试：只给小图不给说明等于没有失败态 */
.vs-big.faded { opacity: .28; }
/* 拖拽/捏合期间关掉过渡：手指在动，动画只会让它拖在后面 */
.vs-big.moving { transition: opacity .16s; }
.vs-zone.off { pointer-events: none; }
.vs-zoom { position: absolute; top: 10px; left: 50%; margin-left: -47px; width: 94px; padding: 4px 0; border-radius: 999px; text-align: center; background: rgba(8, 12, 16, .58); border: 1px solid rgba(255, 255, 255, .16); color: #fff; font-size: 11px; letter-spacing: .02em; z-index: 3; pointer-events: none; }
.vs-zone { position: absolute; top: 0; bottom: 0; width: 34%; z-index: 2; }
.vs-zone.prev { left: 0; }
.vs-zone.next { right: 0; }
.vs-zone:active { background: rgba(255, 255, 255, .05); }
.vs-arw { position: absolute; top: 50%; margin-top: -17px; width: 34px; height: 34px; border-radius: 50%; background: rgba(8, 12, 16, .52); border: 1px solid rgba(255, 255, 255, .18); display: flex; align-items: center; justify-content: center; color: #fff; opacity: .7; pointer-events: none; font-size: 17px; }
.vs-arw.prev { left: 9px; }
.vs-arw.next { right: 9px; }
.vs-loading, .vs-fail { position: absolute; color: rgba(255, 255, 255, .7); font-size: 13px; display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 0 24px; text-align: center; }
.vs-fail-text { color: rgba(255, 255, 255, .82); line-height: 1.6; }
.vs-retry { padding: 8px 16px; border-radius: 9px; border: 1px solid rgba(255, 255, 255, .3); color: #fff; font-size: 12px; }
.vs-film { flex: 0 0 52px; height: 52px; width: 100%; overflow: hidden; white-space: nowrap; }
.vs-track { display: flex; flex-direction: row; flex-wrap: nowrap; align-items: center; box-sizing: border-box; padding: 0 16px; height: 52px; white-space: nowrap; }
.vs-frame { display: inline-block; box-sizing: border-box; vertical-align: middle; }
.vs-frame { flex: none; width: 40px; height: 40px; margin-right: 6px; border-radius: 5px; border: 1px solid rgba(255, 255, 255, .14); opacity: .45; background-color: #1A2228; overflow: hidden; }
.vs-frame:last-child { margin-right: 0; }
.vs-frame.on { opacity: 1; box-shadow: 0 0 0 1.5px #fff; }
.vs-frame-img { width: 100%; height: 100%; }
.vs-bot { flex: none; padding: 10px 20px calc(16px + env(safe-area-inset-bottom)); display: flex; flex-direction: column; gap: 4px; color: #fff; }
.vs-name { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.vs-meta { font-size: 11px; color: rgba(255, 255, 255, .55); font-variant-numeric: tabular-nums; }
@media (orientation: landscape) and (max-height: 500px) {
  .vs-bot { display: none; }
  .vs-film { margin-bottom: env(safe-area-inset-bottom, 0px); }
}
</style>
