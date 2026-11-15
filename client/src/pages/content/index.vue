<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import PickGrid from '../../components/PickGrid.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useTasksStore } from '../../stores/tasks';
import { useGalleryStore } from '../../stores/gallery';
import { haptic } from '../../platform/haptic';
import { formatBytes, formatCount, formatDateTime } from '../../shared/human';
import { defaultSpec, type TargetSpec } from '../../shared/plan';
import { burstSkipIds, normalizeMedia, type MediaEntry, type RawMediaEntry } from '../../shared/mediascan';
import {
  isAndroid,
  isIos,
  mediaSourceFileOf,
  type BridgeCapabilities,
} from '../../platform/native-media';
import { sortDirEntries, type DirHandle } from '../../platform/native-dir';
import { dirKeyOf } from '../../shared/dirkey';
import { pickFiles } from '../../platform/uni-source';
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
import type { SourceId } from '../../shared/familyConfig';
import type { SourceFile } from '../../core/source';

/**
 * 内容页 —— 「从微信/QQ 挑东西，传到家里的 NAS」（方案 4.2②）。
 *
 * 与 `album` 页的根本区别是**没有配置**：这里不出现落点选择器、不出现来源开关、
 * 不出现策略。家人打开这一页只需要做一件事 —— 勾要传的东西，按底下的按钮。
 * 存到哪里由管理员在主模式定好，页面只用一行灰字告诉他「存入：家里的 NAS」。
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

// ———————————————————————————— 来源切换 ————————————————————————————

/** 只列出主模式启用的来源。没启用的**根本不出现**，不做灰显 */
const options = computed(() => enabledSourceOptions(session.sources));

const current = ref<SourceId | null>(null);

/** 当前来源。没有任何启用来源时为 null（管理员还没配） */
const activeId = computed<SourceId | null>(() => {
  if (current.value && options.value.some((o) => o.id === current.value)) return current.value;
  return options.value[0]?.id ?? null;
});

const activeKind = computed(() => (activeId.value ? kindOf(activeId.value) : 'photo'));
const activeLabel = computed(() => (activeId.value ? sourceName(activeId.value) : '内容'));

function switchTo(id: SourceId): void {
  if (id === activeId.value) return;
  haptic();
  current.value = id;
  resetPhoto();
  resetFile();
  void load();
}

// ———————————————————————————— 落点（只读）————————————————————————————

/**
 * 落点从家庭配置派生，**页面上不提供修改入口**。
 *
 * 取不到时退到「成员默认目录 + 按日期分层」：宁可让内容进成员的默认目录，
 * 也不要因为一条落点没配好就把备份按钮变成不可用 —— 家人此刻的诉求是
 * 「把这批照片存下去」，而不是「先去研究落点」。
 */
function specOf(): TargetSpec {
  const id = activeId.value;
  const t = id ? session.effectiveTargets[id] : undefined;
  if (t) return t;
  return defaultSpec(session.memberBase || session.rootVirtual || '/');
}

/** 底部的只读提示。只说「家里」，不说路径 —— 路径对家人是噪声 */
const destText = computed(() => (session.storageReady ? '存入：家里的 NAS' : '管理员还没给你分配存放位置'));

// ———————————————————————————— 照片来源 ————————————————————————————

const photoCaps = ref<BridgeCapabilities | null>(null);
const photoNote = ref('');
const matches = ref<AlbumMatch[]>([]);
const unmatched = ref<{ id: string; name: string; count: number }[]>([]);
const photoEntries = ref<MediaEntry[]>([]);
const picked = ref<Record<string, boolean>>({});
const photoBusy = ref(false);
const photoLoaded = ref(false);
/** 已展示 / 该来源相册里总数。用来显示「还有更多」 */
const shownCount = ref(0);
const totalCount = ref(0);

const matchInfo = computed(() => (activeId.value ? summarizeMatches(matches.value, activeLabel.value) : null));
const photoUsable = computed(() => photoCaps.value?.assets === true);
/** 能枚举 ≠ 能读字节。iOS 上 PhotoKit 能列不能读（materialize 未实现），必须分开判 */
const photoReadable = computed(() => photoCaps.value?.randomRead === true);

function resetPhoto(): void {
  photoCaps.value = null;
  photoNote.value = '';
  matches.value = [];
  unmatched.value = [];
  photoEntries.value = [];
  picked.value = {};
  photoLoaded.value = false;
  shownCount.value = 0;
  totalCount.value = 0;
}

/** 每批取多少条。太多会让低端机在解码缩略图时卡住，太少用户要一直点「更多」 */
const PHOTO_BATCH = 120;

async function loadPhotos(): Promise<void> {
  const id = activeId.value;
  if (!id) return;
  photoBusy.value = true;
  photoNote.value = '';
  try {
    const b = tasks.mediaBridgeOf();
    photoCaps.value = b.capabilities();
    if (!photoUsable.value) {
      photoNote.value = photoCaps.value?.note ?? '这个平台读不到相册。';
      return;
    }
    const ok = await b.ensurePermission();
    if (!ok) {
      // 授权被拒不是错误，是常见选择。说明怎么恢复，而不是反复弹框
      photoNote.value = '还没拿到相册权限。到手机的「设置 → 应用 → 权限」里打开「照片/存储」后再回来。';
      return;
    }
    const albums = await b.listAlbums();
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
    await loadMorePhotos(true);
  } catch (e) {
    photoNote.value = e instanceof Error ? e.message : String(e);
  } finally {
    photoBusy.value = false;
  }
}

/**
 * 分批把命中相册的条目取进来。
 *
 * 三个刻意的处理：
 *  ① **连拍只留一张**（与相册页共用 `burstSkipIds`）。一次连拍几十张长得几乎一样，
 *     全铺在九宫格里，用户既选不明白也看不出少了一张。
 *  ② 每批之间显式让出宏任务。App 端 `await` 一次同步桥调用只让出微任务，
 *     WebView 不会在微任务之间渲染 —— 不让出的话界面会**冻住且不报错**。
 *  ③ 取到上限就停，并如实告诉用户「还有 X 项没列出来」。
 *
 * 关于「一次只取一小批」而不是「按相册总量取」：相册页那次踩过的坑是
 * 一次把几万条元数据读进来，内存与时间都不可控。这里固定每批 120 条，
 * 用户点一次「加载更多」再取下一批，代价是他要多点几下，收益是在低端机上
 * 不会出现「点了备份，App 卡死 20 秒」。
 */
async function loadMorePhotos(reset = false): Promise<void> {
  if (photoBusy.value) return;
  if (!activeId.value || !matches.value.length) return;
  photoBusy.value = true;
  try {
    const b = tasks.mediaBridgeOf();
    const yielder = createYielder();
    const base: MediaEntry[] = reset ? [] : photoEntries.value.slice();
    const raw: RawMediaEntry[] = [];
    const room = (): number => PHOTO_BATCH - raw.length;

    for (const m of matches.value) {
      let offset = 0;
      while (room() > 0) {
        const want = room();
        const page = await b.listAssets(m.album.id, offset, want);
        if (!page.length) break;
        raw.push(...page);
        offset += page.length;
        // 取回不足一页说明这个相册到头了，换下一个
        if (page.length < want) break;
        // 让出宏任务，否则「读几百条元数据」这种纯同步长循环会把界面冻住
        await yielder.yield();
      }
      if (room() <= 0) break;
    }

    const merged = [...base, ...normalizeMedia(raw)];
    const skip = burstSkipIds(merged);
    photoEntries.value = merged.filter((e) => !skip.has(e.id));
    shownCount.value = photoEntries.value.length;
    photoLoaded.value = true;
  } catch (e) {
    photoNote.value = e instanceof Error ? e.message : String(e);
    photoLoaded.value = true;
  } finally {
    photoBusy.value = false;
  }
  void startThumbs();
}

// ———————————————————————————— 缩略图 ————————————————————————————

/**
 * 缩略图串行加载。
 *
 * 一次把 120 张塞给桥，Android 侧会同时开 120 个 Cursor，低端机直接 OOM。
 * 串行 + 每次让出宏任务，慢但稳；用户看到的是「一格一格亮起来」，
 * 这比「卡 5 秒然后全出来」体感好得多。
 */
let thumbJob = 0;

async function startThumbs(): Promise<void> {
  if (!gallery.canThumb) return;
  const job = ++thumbJob;
  const yielder = createYielder();
  for (const e of photoEntries.value) {
    // 换了一批（或离开页面）就立刻停，不要白读
    if (job !== thumbJob) return;
    if (!gallery.thumbUrl(e)) await gallery.loadThumb(e);
    await yielder.yield();
  }
}

function thumbOf(e: MediaEntry): string {
  return gallery.thumbUrl(e);
}

// ———————————————————————————— 文件来源 ————————————————————————————

interface FileRow {
  key: string;
  /** 目录项在 SAF 里的 documentId。**必须单独存**，不能从 key 反推 ——
   *  key 是为了全局唯一而拼出来的（`handleId|documentId`），而 documentId
   *  本身就可能含分隔符，反推会在某些机型上把 id 截断，表现为「点目录没反应」 */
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

/** iPhone 上微信保存的图没有独立相册名，这个事实要写在界面上，不能藏 */
const iosNote = computed(() => (activeId.value ? iosFallbackNote(activeId.value) : ''));

function resetFile(): void {
  fileRows.value = [];
  pickedFiles.value = {};
  pickedFromSystem.value = [];
  fileNote.value = '';
  dirHandle.value = null;
  trail.value = [];
}

/** 让用户挑一次目录并长期授权。Android 11+ 读微信/QQ 文件目录的唯一合法路径 */
async function pickDir(): Promise<void> {
  const b = tasks.dirBridgeOf();
  dirCaps.value = dirCaps.value ?? b.capabilities();
  if (dirCaps.value.directoryPicker !== true) {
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
 * 自动往下钻。
 *
 * 微信/QQ 的文件通常在根下一两层（`tencent/MicroMsg/Download`），让家人
 * 自己在几百个目录里找「tencent」是一种刁难。所以按候选路径逐级找，
 * 找到就进，找不到就停在当前层并说明 —— 各机型的目录结构确实不一样，
 * 找不到是正常情况，不是错误。
 */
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
      // 不同机型规则不一。给一个点不动的面包屑比没有面包屑更让人困惑
      trail.value = [
        { id: '', label: h.name || '已授权目录' },
        { id: parent ?? '', label: rel },
      ];
      return;
    }
  }
  fileNote.value = `没有找到 ${rule.dirs[0]} 这样的目录，你可以自己点进去找。`;
}

/** 从系统选择器挑文件。H5/iOS 上唯一的路径 */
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

// ———————————————————————————— 选择与备份 ————————————————————————————

const pickedPhotos = computed(() => photoEntries.value.filter((e) => picked.value[e.id]));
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

const canBackup = computed(
  () => pending.value.count > 0 && session.storageReady && !photoBusy.value && !fileBusy.value,
);

function togglePhoto(e: MediaEntry): void {
  haptic();
  picked.value = { ...picked.value, [e.id]: !picked.value[e.id] };
}

function toggleFile(key: string): void {
  haptic();
  pickedFiles.value = { ...pickedFiles.value, [key]: !pickedFiles.value[key] };
}

function selectAllPhotos(): void {
  const all = pickedPhotos.value.length === photoEntries.value.length;
  const next: Record<string, boolean> = {};
  if (!all) for (const e of photoEntries.value) next[e.id] = true;
  picked.value = next;
}

async function backup(): Promise<void> {
  const id = activeId.value;
  if (!id || !pending.value.count) return;
  if (!connection.online) {
    const ok = await connection.connect();
    if (!ok) {
      uni.showToast({ title: connection.message, icon: 'none', duration: 2600 });
      return;
    }
  }
  const files: SourceFile[] =
    activeKind.value === 'photo'
      ? pickedPhotos.value.map((e) => mediaSourceFileOf(e))
      : [
          ...pickedFromSystem.value,
          ...pickedDirFiles.value.map((r) => r.file as SourceFile).filter(Boolean),
        ];
  if (!files.length) return;

  const added = tasks.enqueueFiles(id, files, specOf());
  const started = tasks.start();
  uni.showToast({
    title: started
      ? added === files.length
        ? `已入队 ${added} 项`
        : `已入队 ${added} 项（其余重复）`
      : '连接已断开，任务已存在队列里',
    icon: 'none',
    duration: 2400,
  });
  // 入队后清掉勾选：用户回到这一页时不该看到「已经传过的还勾着」
  picked.value = {};
  pickedFiles.value = {};
  pickedFromSystem.value = [];
  uni.reLaunch({ url: '/pages/queue/index' });
}

// ———————————————————————————— 生命周期 ————————————————————————————

async function load(): Promise<void> {
  if (!activeId.value) return;
  resetPhoto();
  resetFile();
  if (activeKind.value === 'photo') {
    await loadPhotos();
  } else {
    fileNote.value = fileAccess.value;
  }
}

onShow(() => {
  // 家庭配置可能刚被管理员改过（来源开关、落点），每次回到这一页都重新判定
  void session.refresh();
  void load();
});

function openBacked(): void {
  uni.navigateTo({ url: '/pages/gallery/index' });
}

function openSearch(): void {
  uni.navigateTo({ url: '/pages/browse/index' });
}
</script>

<template>
  <view class="page">
    <AppHeader title="内容" :sub="activeLabel" />

    <!-- 一个来源都不启用：把话说清楚，并指向唯一的出路 -->
    <EmptyState
      v-if="!options.length"
      icon="▣"
      title="还没有可以备份的内容"
      desc="让管理员在家里那台 NAS 的 App 里打开「家庭配置 → 备份内容」，你这里就会出现可以备份的相册。"
    />

    <template v-else>
      <!-- 来源切换：只有一个来源时不显示，避免给家人一个没有选择的选择 -->
      <view v-if="options.length > 1" class="seg">
        <view
          v-for="o in options"
          :key="o.id"
          class="item"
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

      <!-- ——— 照片 ——— -->
      <template v-if="activeKind === 'photo'">
        <view v-if="photoNote" class="note">
          <text class="blk">{{ photoNote }}</text>
        </view>

        <view v-if="iosNote" class="note">
          <text class="blk">{{ iosNote }}</text>
        </view>

        <template v-if="photoUsable && matches.length">
          <view class="rows">
            <view class="row">
              <view class="grow">
                <text class="ttl">{{ matchInfo?.text }}</text>
                <text class="sub">
                  来自 {{ matches.map((m) => m.album.name).join('、') }}
                </text>
              </view>
              <text class="more" @tap="load()">重新查找</text>
            </view>
          </view>

          <!-- 中置信命中必须先让用户确认，这是「匹配可能猜错」的唯一防线 -->
          <view v-if="matchInfo?.needsConfirm" class="note warn">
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

          <view v-if="photoLoaded" class="rows head">
            <view class="row">
              <text class="grow">已列出 {{ formatCount(shownCount) }} 项</text>
              <text class="more" @tap="selectAllPhotos">
                {{ pickedPhotos.length === photoEntries.length && photoEntries.length ? '取消全选' : '全选' }}
              </text>
            </view>
          </view>

          <PickGrid
            v-if="photoEntries.length"
            :entries="photoEntries"
            :picked="picked"
            :thumb-of="thumbOf"
            :cols="3"
            @toggle="togglePhoto"
          />

          <EmptyState
            v-else-if="photoLoaded && !photoBusy"
            icon="▣"
            title="这些相册里没有可备份的内容"
            desc="可能都已经传过了，也可能被过滤规则跳过了。"
          />

          <view v-if="photoLoaded && shownCount < totalCount" class="btnrow wide">
            <button class="btn ghost" :disabled="photoBusy" @tap="loadMorePhotos(false)">
              {{ photoBusy ? '正在读取…' : `加载更多（还有约 ${formatCount(totalCount - shownCount)} 项）` }}
            </button>
          </view>

          <view v-if="unmatched.length" class="note">
            <text class="hl">没被算进来的相册</text>
            <text class="blk">
              {{ unmatched.map((a) => a.name).join('、') }} —— 如果「{{ activeLabel }}」在里面，告诉管理员改一下匹配规则。
            </text>
          </view>
        </template>

        <view v-else-if="photoUsable && !photoBusy && !photoLoaded" class="skel-row">
          <text class="sub">正在读取相册…</text>
        </view>

      </template>

      <!-- ——— 文件 ——— -->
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

        <!-- 已从系统选择器选好的 -->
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
              <text class="ico">{{ r.isDirectory ? '▸' : '▤' }}</text>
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

      <!-- ——— 已经存到家里的 ———
           方案 7.2 把 gallery（时间轴）与 browse（找文件）并进「内容」一页。
           做法是**收成这一页的两个入口**，而不是把两页的实现搬过来：
           时间轴要全屏预览与翻页、找文件要服务端算类型与关键词，
           各自都是一页完整的活，抄进来只会得到两份要同步维护的网格。
           放在照片/文件两个分支**外面**，因为「回看」与「此刻在挑什么」无关。 -->
      <view class="sect">已经存到家里的</view>
      <view class="rows">
        <view class="row" @tap="openBacked">
          <text class="grow">照片与视频</text>
          <text class="more">按时间看 ›</text>
        </view>
        <view class="row" @tap="openSearch">
          <text class="grow">找某个文件</text>
          <text class="more">按名字搜 ›</text>
        </view>
      </view>
    </template>

    <!-- 底部备份条。位置固定，家人不用找 -->
    <view class="bottombar" :class="{ off: !canBackup }">
      <view class="grow">
        <text class="dest">{{ destText }}</text>
        <text v-if="pending.count" class="sub">共 {{ formatBytes(pending.bytes) }}</text>
      </view>
      <button class="btn" :disabled="!canBackup" @tap="backup">
        {{ backupActionLabel(pending.count) }}
      </button>
    </view>

    <TabBar current="content" />
  </view>
</template>

<style scoped>
.bottombar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  padding: 10px 14px calc(10px + var(--safe-b));
  background: var(--glass);
  border-top: 1px solid var(--glass-brd);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  /* 为 TabBar 让出空间，否则会压在标签栏上 */
  bottom: 62px;
}

.bottombar.off {
  opacity: 0.72;
}

.dest {
  display: block;
  font-size: 12px;
  color: var(--sub);
}

.bottombar .btn {
  width: auto;
  padding: 0 18px;
  flex: none;
}

.seg .item text {
  font-size: 13px;
}

.blk {
  display: block;
  margin-top: 4px;
}

.ell {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rows.head {
  margin-top: 4px;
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

.ico {
  width: 20px;
  flex: none;
  color: var(--muted);
  font-size: 13px;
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
</style>
