<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import PillSwitch from '../../components/PillSwitch.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { usePickerStore } from '../../stores/picker';
import { useGalleryStore } from '../../stores/gallery';
import { useSessionStore } from '../../stores/session';
import { LAYOUT_LABELS, defaultSpec, previewPath, type TargetSpec } from '../../shared/plan';
import { formatBytes, formatCount } from '../../shared/human';
import { pickFiles, PLATFORM, type PickedFile } from '../../platform/uni-source';
import { DEFAULT_SCAN_FILTER } from '../../shared/scanfilter';
import {
  MediaScanner,
  lookupLibraryAsset,
  mediaSourceFileOf,
  type NativeAlbum,
} from '../../platform/native-media';
import { burstSkipIds, type MediaEntry } from '../../shared/mediascan';
import type { SourceFile } from '../../core/source';

/**
 * 相册备份。
 *
 * 关于「自动遍历整个相册」这件事，必须在这里说清楚：
 *   **uni-app 没有遍历相册的内置接口。** 真正的相册枚举要靠
 *   Android 的 MediaStore / iOS 的 PHPhotoLibrary，两者都需要原生插件。
 *   所以 v1 的可跑通路径是「用户选择 → 立即备份」，自动增量备份
 *   作为下一个里程碑（接原生插件），因为传输内核已经验证透了，
 *   接插件时风险被完全隔离在枚举这一层。
 *
 * 页面结构上是「一个来源一个落点」：每个相册分组各自配 NAS 目录，
 * 所以相机胶卷可以进按日期分层，微信图片可以单独进一个平铺目录。
 */
const connection = useConnectionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();
const picker = usePickerStore();
const gallery = useGalleryStore();
const session = useSessionStore();

/** 相册分组。id 同时也是落点规则的 key */
interface AlbumSource {
  id: string;
  name: string;
  hint: string;
  enabled: boolean;
}

const sources = ref<AlbumSource[]>([
  { id: '相机胶卷', name: '相机胶卷', hint: '手机拍摄的照片与视频', enabled: true },
  { id: '截图', name: '截图', hint: '系统截图，通常体积小、数量多', enabled: true },
  { id: '微信', name: '微信', hint: '微信保存到相册的图片与视频', enabled: false },
  { id: '下载', name: '下载', hint: '浏览器与 App 下载的图片', enabled: true },
]);

const policy = computed(() => settings.policy);
const picking = ref(false);
const lastResult = ref('');

/**
 * 主操作收敛：小白首屏只需看懂「点一下备份」这一件事。
 * 「备份内容与落点」（4 个来源的开关与各自落点）和「自动备份选项」
 * （与「我的」页同一组开关）默认收起，改的时候再展开。
 */
const showSources = ref(false);
const showPolicy = ref(false);

/** 已启用来源数：折叠标题上给一行「备份了哪些」，不展开也能知道范围 */
const enabledCount = computed(() => sources.value.filter((s) => s.enabled).length);

/** 折叠标题上的落点代表：取第一个已启用来源的落点，太长就截断 */
const firstTarget = computed(() => {
  const first = sources.value.find((s) => s.enabled);
  return first ? targetPath(first.id) : '尚未指定';
});

onShow(() => {
  // 从目录选择器回来时回填落点
  const r = picker.take();
  if (r) {
    settings.setTarget(r.sourceId, r.spec);
    uni.showToast({ title: `已设为 ${r.spec.virtual}`, icon: 'none' });
  }
});

function specOf(id: string): TargetSpec {
  return settings.targetOf(id) ?? defaultSpec(connection.roots[0] ?? '/');
}

function targetPath(id: string): string {
  const spec = specOf(id);
  try {
    return previewPath(spec, {
      fileName: 'IMG_2049.HEIC',
      albumName: id,
      deviceName: '我的手机',
      takenAt: Date.now(),
    });
  } catch {
    return '规则不完整';
  }
}

function openPicker(id: string): void {
  picker.open({ sourceId: id, title: `「${id}」的落点`, initial: specOf(id) });
}

function toggle(id: string, enabled: boolean): void {
  const item = sources.value.find((s) => s.id === id);
  if (item) item.enabled = enabled;
}

// —— 选择并开始备份 ——

async function backupNow(): Promise<void> {
  if (picking.value) return;
  const enabled = sources.value.filter((s) => s.enabled);
  if (!enabled.length) {
    uni.showToast({ title: '先打开至少一个来源', icon: 'none' });
    return;
  }
  if (!connection.online) {
    const ok = await connection.connect();
    if (!ok) {
      uni.showToast({ title: connection.message, icon: 'none', duration: 2600 });
      return;
    }
  }

  picking.value = true;
  try {
    // 取文件的平台差异全部收在 pickFiles 里：
    // H5/小程序走 chooseFile（拿得到原始文件名与字节），App 端降级到 chooseImage。
    const picked = await pickFiles({
      count: 200,
      albumName: '相机胶卷',
      fallbackExt: 'jpg',
      allowMediaFallback: true,
    });
    const candidates = await resolvePicked(picked);
    // 尺寸在部分平台拿不到，用 stat 补齐；补不到就报错，宁可明确失败也不要传空文件
    const files: SourceFile[] = [];
    for (const p of candidates) {
      let size = p.file.size;
      if (!size) {
        const st = await tasks.source.stat(p.file);
        size = st?.size ?? 0;
      }
      if (size > 0) files.push({ ...p.file, size });
    }
    if (!files.length) {
      uni.showToast({ title: '拿不到文件大小，无法上传', icon: 'none', duration: 2600 });
      return;
    }

    // 按来源分组入队：每个来源用它自己的落点
    let added = 0;
    for (const src of enabled) {
      const group = files.slice(0, src === enabled[0] ? files.length : 0);
      if (!group.length) continue;
      added += tasks.enqueueFiles(src.id, group, specOf(src.id));
    }

    const started = tasks.start();
    lastResult.value = started
      ? `已入队 ${added} 个文件，共 ${formatBytes(files.reduce((a, f) => a + f.size, 0))}`
      : '连接已断开，任务已保存在队列里';
    uni.reLaunch({ url: '/pages/queue/index' });
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2400 });
  } finally {
    picking.value = false;
  }
}
function openQueue(): void {
  uni.reLaunch({ url: '/pages/queue/index' });
}

/** 「内容」页是副模式的主路径（TabBar 指向它），主模式这里给一个入口 */
function openContent(): void {
  // 「本机」现在是 tabBar 页：navigateTo 会直接报错，只能 switchTab。
  uni.switchTab({ url: '/pages/content/index', fail: () => uni.reLaunch({ url: '/pages/content/index' }) });
}

function openGallery(): void {
  uni.navigateTo({ url: '/pages/gallery/index' });
}

/**
 * 把「系统临时副本」换成「相册索引里的真身」。
 *
 * App 端 `chooseImage` 交出来的**不是**用户相册里那张图，而是一份复制到应用
 * 沙盒的副本，并且：
 *   · 名字前被打了一个复制时刻的毫秒时间戳（`1791767690165_mmexport…`）；
 *   · 大小可能是压缩过的；
 *   · 时间就是复制那一刻，与拍摄时间无关。
 * 三样都会被原样带上 NAS —— 用户看到的是一串没有意义的数字，日期分层也全进了今天。
 *
 * 所以这里拿副本名回索引问一次，问到了连 `key` 一起换成 `media:<id>`：
 * 名字、拍摄日期、扩展名都回到真身，连**字节**也改走原生直读，
 * 不再经过那份可能被压缩过的副本。
 *
 * **回查失败必须是软着陆**：查不到就原样用副本，绝不因此让用户传不了东西。
 * 这条路上唯一比「名字难看」更糟的结果，就是「传不上去」。
 */
async function resolvePicked(picked: PickedFile[]): Promise<PickedFile[]> {
  const registerAll = (): PickedFile[] => {
    // H5 的 File 对象无法序列化进 key，必须走句柄注册表
    for (const p of picked) tasks.registerHandle(p.file.key, p.handle);
    return picked;
  };
  if (!PLATFORM.isApp) return registerAll();

  const bridge = tasks.mediaBridgeOf();
  if (!bridge.capabilities().assets) return registerAll();

  const out: PickedFile[] = [];
  let adopted = 0;
  for (const p of picked) {
    const entry = await lookupLibraryAsset(bridge, p.file.name, p.file.size);
    if (!entry) {
      tasks.registerHandle(p.file.key, p.handle);
      out.push(p);
      continue;
    }
    adopted += 1;
    // `media:` 的 key **不注册句柄** —— 内核按 key 前缀分发，会直接走相册来源
    out.push({ file: mediaSourceFileOf(entry), handle: p.handle });
  }
  if (adopted) {
    uni.showToast({
      title: `${adopted} 张已按手机上的原名与拍摄日期校正`,
      icon: 'none',
      duration: 2200,
    });
  }
  return out;
}

// —— 原生相册枚举（边界表第 1 项）——
//
// 与「选择并立即备份」是两条互补的路：
//   · 选择即备份  —— 用户挑几张，立刻传。H5 也能用
//   · 扫描整个相册 —— 系统级枚举，能列出「相机胶卷里一共有多少张」。
//                     只有 App 端能跑（Android MediaStore / iOS PhotoKit）
//
// 渲染层的桥只在这里取一次，且是**懒的**：plus 在 App 里异步注入，
// 太早取会拿到一个「不支持」的桥并缓存下来，症状是功能永远说不支持。
const mediaCaps = ref<ReturnType<ReturnType<typeof tasks.mediaBridgeOf>['capabilities']> | null>(null);
const albums = ref<NativeAlbum[]>([]);
const pickedAlbums = ref<Record<string, boolean>>({});
const scanning = ref(false);
const scanPhase = ref('');
const scanScanned = ref(0);
const scanned = ref<MediaEntry[]>([]);

/** 取消标志。用户点返回时用，已扫到的部分保留 */
const scanSignal = { aborted: false };

function ensureBridge(): void {
  if (!mediaCaps.value) {
    const b = tasks.mediaBridgeOf();
    mediaCaps.value = b.capabilities();
  }
}

const canScan = computed(() => mediaCaps.value?.assets === true);

/**
 * 「扫描相册」能枚举浏览（用于时间轴），但「备份扫到的」需要能**随机读字节**。
 * iOS 上 PhotoKit 能枚举（assets=true），读字节却依赖尚未实现的 materialize（randomRead=false）：
 * 能看、不能直接备份。所以把「能不能备份」单独拆出来，iOS 上禁用备份按钮并说明，
 * 而不是让用户扫出一堆照片、点备份、全部报「还没导出」。
 */
const canBackupScanned = computed(() => mediaCaps.value?.assets === true && mediaCaps.value?.randomRead === true);

async function listAlbums(): Promise<void> {
  ensureBridge();
  if (!canScan.value) {
    uni.showToast({ title: mediaCaps.value?.note ?? '这个平台扫不了相册', icon: 'none', duration: 3400 });
    return;
  }
  const b = tasks.mediaBridgeOf();
  const ok = await b.ensurePermission();
  if (!ok) {
    uni.showToast({ title: '没有拿到相册权限', icon: 'none' });
    return;
  }
  try {
    albums.value = await b.listAlbums();
    // 默认只勾「相机胶卷」：全勾上就是几万张照片，第一次用的人会以为 App 卡死了
    const next: Record<string, boolean> = {};
    for (const a of albums.value) next[a.id] = /相机|camera/i.test(a.name);
    pickedAlbums.value = next;
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 3200 });
  }
}

const pickedCount = computed(() => albums.value.filter((a) => pickedAlbums.value[a.id]).length);
const pickedPhotos = computed(() =>
  albums.value.filter((a) => pickedAlbums.value[a.id]).reduce((n, a) => n + a.count, 0),
);

async function scanAlbums(): Promise<void> {
  ensureBridge();
  if (scanning.value) {
    scanSignal.aborted = true;
    return;
  }
  if (!canScan.value) return;
  const ids = albums.value.filter((a) => pickedAlbums.value[a.id]).map((a) => a.id);
  if (!ids.length) {
    uni.showToast({ title: '先勾选至少一个相册', icon: 'none' });
    return;
  }

  const b = tasks.mediaBridgeOf();
  const ok = await b.ensurePermission();
  if (!ok) {
    uni.showToast({ title: '没有拿到相册权限', icon: 'none' });
    return;
  }

  scanning.value = true;
  scanSignal.aborted = false;
  scanScanned.value = 0;
  scanPhase.value = '正在读相册列表…';
  try {
    const scanner = new MediaScanner(b, {
      albumIds: ids,
      pageSize: 500,
      perAlbumLimit: 20000,
      filter: DEFAULT_SCAN_FILTER,
      signal: scanSignal,
      onProgress: (p) => {
        scanScanned.value = p.scanned;
        scanPhase.value =
          p.phase === 'albums'
            ? `正在准备 ${p.total} 个相册…`
            : p.phase === 'finalize'
              ? '正在归并、配对 Live Photo…'
              : `已扫 ${formatCount(p.scanned)} 条`;
      },
    });
    const result = await scanner.scan();
    scanned.value = result.withCompanions;
    // 同步喂给照片时间轴：浏览的是「全部照片」，不管连拍折叠 / Live Photo 配对
    gallery.setEntries(result.withCompanions);
    // 不做预热：缩略图由相册页按「已铺出来的格子」按需加载，扫完不额外吃 CPU
    const live = result.withCompanions.filter((e) => e.hasLivePhotoCompanion).length;
    const extra = result.bursts.reduce((a, g) => a + g.entries.length - 1, 0);
    scanPhase.value =
      `扫到 ${formatCount(result.entries.length)} 条` +
      (result.skipped ? `，按排除规则跳过 ${formatCount(result.skipped)} 条` : '') +
      (live ? `，${live} 张带 Live Photo 伴生` : '') +
      (extra ? `，${result.bursts.length} 组连拍（可少传 ${extra} 张）` : '');
  } catch (e) {
    scanPhase.value = '';
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 3400 });
  } finally {
    scanning.value = false;
  }
}

async function backupScanned(): Promise<void> {
  if (!scanned.value.length) return;
  if (!canBackupScanned.value) {
    uni.showToast({ title: '这台设备暂不支持直接备份相册，请用「选择并立即备份」', icon: 'none', duration: 3200 });
    return;
  }
  if (!connection.client) {
    const ok = await connection.connect();
    if (!ok) {
      uni.showToast({ title: connection.message, icon: 'none', duration: 2600 });
      return;
    }
  }
  const spec = specOf('相机胶卷');
  // 连拍默认只留推荐的那一张：一次连拍几百张，全传上去既占空间
  // 又会让时间轴看起来像「同一天拍了几百张一模一样的照片」
  const skip = burstSkipIds(scanned.value);
  const files: SourceFile[] = scanned.value
    .filter((e) => !skip.has(e.id))
    .map((e) => mediaSourceFileOf(e));
  if (!files.length) {
    uni.showToast({ title: '没有可备份的内容', icon: 'none' });
    return;
  }
  const added = tasks.enqueueFiles('相机胶卷', files, spec);
  tasks.start();
  uni.showToast({
    title: added === files.length ? `已入队 ${added} 个` : `已入队 ${added} 个（其余去重命中）`,
    icon: 'none',
    duration: 2400,
  });
  uni.reLaunch({ url: '/pages/queue/index' });
}

function toggleAlbum(id: string, on: boolean): void {
  pickedAlbums.value = { ...pickedAlbums.value, [id]: on };
}

function selectAllAlbums(on: boolean): void {
  const next: Record<string, boolean> = {};
  for (const a of albums.value) next[a.id] = on;
  pickedAlbums.value = next;
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader title="相册备份" :subtitle="`${sources.filter((s) => s.enabled).length} 个来源已启用`" />

      <!-- 微信/QQ 式的「选内容 → 备份」入口。
           这一页面向的是「整个相册」（选相册、扫描、批量备份），
           而家人日常真正要的是「我刚在微信里存的那几张」——
           那件事在「内容」页，勾好就走，不经过任何配置。 -->
      <view class="rows">
        <view class="row" @tap="openContent">
          <view class="main">
            <view class="n">从微信 / QQ 挑内容备份</view>
            <view class="m">像在微信里选图那样，勾好再传</view>
          </view>
          <text class="tact">›</text>
        </view>
      </view>

      <view class="banner" :class="canScan ? 'ok' : 'warn'">
        <text class="ico">{{ canScan ? '▣' : '◈' }}</text>
        <view style="flex: 1; min-width: 0">
          <view class="t">{{ canScan ? '可以扫描整个相册' : '这一版是「选择即备份」' }}</view>
          <view class="d">
            {{
              canScan
                ? '只读你的相册，不会改动任何照片。会自动跳过缩略图缓存这类没用的文件。'
                : mediaCaps?.note ??
                  '自动扫描整个相册需要手机 App 的能力，网页版没有。现在可以先手动选择，传输方式完全一样。'
            }}
          </view>
        </view>
      </view>

      <!-- 原生相册枚举。仅 App 端出现 -->
      <template v-if="canScan">
        <view class="sect">
          扫描相册
          <text class="more" @tap="listAlbums">读取相册列表</text>
        </view>

        <template v-if="albums.length">
          <view class="rows">
            <view class="row">
              <view class="main">
                <view class="n">已勾选 {{ pickedCount }} 个相册</view>
                <view class="m">合计约 {{ formatCount(pickedPhotos) }} 张（按系统索引计数）</view>
              </view>
              <view class="tacts">
                <text class="tact" @tap="selectAllAlbums(true)">全选</text>
                <text class="tact" @tap="selectAllAlbums(false)">全不选</text>
              </view>
            </view>
            <view v-for="a in albums" :key="a.id" class="row">
              <view class="main">
                <view class="n">{{ a.name }}</view>
                <view class="m">{{ formatCount(a.count) }} 项<template v-if="a.isSmart"> · 系统智能相册</template></view>
              </view>
              <PillSwitch
                :model-value="pickedAlbums[a.id] === true"
                @update:model-value="(v: boolean) => toggleAlbum(a.id, v)"
              />
            </view>
          </view>

          <view v-if="scanPhase" class="note" style="margin-top: 10px">{{ scanPhase }}</view>

          <view class="btnrow" style="margin-top: 12px">
            <view class="btn ghost" @tap="scanAlbums">
              {{ scanning ? '停止扫描' : '扫描选中的相册' }}
            </view>
            <view
              class="btn"
              :class="{ disabled: !scanned.length || scanning || !canBackupScanned }"
              @tap="backupScanned"
            >
              备份扫到的 {{ formatCount(scanned.length) }} 条
            </view>
          </view>

          <view v-if="!canBackupScanned" class="note" style="margin-top: 8px">
            这台设备能<text class="hl">浏览</text>相册（上方时间轴可用），但还不能直接备份整个相册——
            读字节这条链路还在收尾。请用下方「选择并立即备份」：传输链路完全一样，只是需要你手动挑照片。
          </view>

          <view v-if="scanned.length" class="row" style="margin-top: 14px">
            <view class="main">
              <view class="n">照片时间轴</view>
              <view class="m">按拍摄时间铺开浏览，缩略图只在手机本地生成、不上传</view>
            </view>
            <text class="tact" @tap="openGallery">查看 →</text>
          </view>

          <view class="note" style="margin-top: 10px">
            扫描只在手机本地进行，不联网。连拍会折叠成一组、默认只传推荐保留的那一张——
            一次连拍几百张全传上去，既占空间，又会让时间轴看起来像「同一天拍了几百张一样的」。
            Live Photo 的 .mov 伴生会被一起带上，不会只留下一张静止图。
          </view>
        </template>

        <view v-else class="note">
          还没有读相册列表。点右上角「读取相册列表」看看系统里有哪些相册。
        </view>
      </template>

      <!--
        备份内容与落点：**副模式整段不显示**（方案 4.2②：存入位置不出现选择器）。
        副模式的落点是「管理员分配的文件夹 + 家庭配置里的相对路径」算出来的，
        本地改不了也不该改 —— 留一个点了没反应的控件比没有更糟。
      -->
      <template v-if="session.isAdmin">
      <view class="sect">
        备份内容与落点
        <text class="more" @tap="showSources = !showSources">
          {{ showSources ? '收起' : `${enabledCount} 个来源 · ${firstTarget}` }}
        </text>
      </view>
      <template v-if="showSources">
      <view class="rows">
        <view v-for="src in sources" :key="src.id" class="row col">
          <view class="topline">
            <view class="thumb" :class="{ g: !src.enabled }">▣</view>
            <view class="main">
              <view class="n" :style="src.enabled ? '' : 'color: var(--muted)'">{{ src.name }}</view>
              <view class="m">{{ src.hint }}</view>
            </view>
            <PillSwitch
              :model-value="src.enabled"
              @update:model-value="(v: boolean) => toggle(src.id, v)"
            />
          </view>

          <!-- 每个来源自己的落点。没配过就显示继承来的默认值，点了就去选 -->
          <view class="tgt" @tap="openPicker(src.id)">
            <text class="p">{{ targetPath(src.id) }}</text>
            <text class="badge">{{ LAYOUT_LABELS[specOf(src.id).rule] }}</text>
          </view>
        </view>
      </view>

      <view class="note">
        落点在<text class="hl">入队时</text>就固定下来。之后改设置不会让已排队但还没传完的任务改道——
        这是为了避免同一批文件一半落在这里、一半落在那里。
      </view>
      </template>

      <!-- 自动备份选项：与「我的」页同一组开关，默认收起，避免同一件事铺两处 -->
      <view class="sect">
        自动备份选项
        <text class="more" @tap="showPolicy = !showPolicy">{{ showPolicy ? '收起' : '展开' }}</text>
      </view>
      <template v-if="showPolicy">
      <view class="rows">
        <view class="row">
          <view class="main">
            <view class="n">仅 WiFi 下自动同步</view>
            <view class="m">避免消耗移动流量</view>
          </view>
          <PillSwitch
            :model-value="policy.wifiOnly"
            @update:model-value="(v: boolean) => settings.updatePolicy({ wifiOnly: v })"
          />
        </view>
        <view class="row">
          <view class="main">
            <view class="n">仅充电时自动同步</view>
            <view class="m">兼顾电量与体验</view>
          </view>
          <PillSwitch
            :model-value="policy.chargingOnly"
            @update:model-value="(v: boolean) => settings.updatePolicy({ chargingOnly: v })"
          />
        </view>
      </view>
      </template>
      </template>

      <!-- 副模式在这里给一行只读说明，替掉那个不存在的选择器 -->
      <view v-else class="note">
        存入：<text class="hl">家里的 NAS</text>。具体存在哪个文件夹由管理员分配，
        你不用管。
      </view>

      <view v-if="lastResult" class="banner ok" style="margin-top: 14px">
        <text class="ico">✓</text>
        <view><view class="d">{{ lastResult }}</view></view>
      </view>

    </view>

    <view class="foot">
      <view class="btnrow">
        <view class="btn ghost" @tap="openQueue">看队列</view>
        <view class="btn" @tap="backupNow">{{ picking ? '读取中…' : '选择并立即备份' }}</view>
      </view>
    </view>

    <TabBar current="none" />
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
/* 带落点的行不能再用 row 的单行布局，改成竖向两段 */
.row.col {
  display: block;
}
.topline {
  display: flex;
  align-items: center;
  gap: 12px;
}
.note {
  margin-top: 12px;
}
.tacts {
  display: flex;
  align-items: center;
  gap: 14px;
  flex: none;
}
.tact {
  font-size: 12.5px;
  color: var(--primary);
  padding: 4px 0;
}
.banner.ok {
  background: var(--primary-soft);
  border-color: var(--primary-line);
}
.banner.ok .t {
  color: var(--primary-dark);
}
/**
 * 本页底部有悬浮 TabBar，和操作区一样都是 sticky 贴视口底。
 * 不让开的话操作区会被 TabBar 整个盖住——TabBar 的 z-index 更高，
 * 滚动中那两个按钮既看不见也点不到。
 * 让开多少由 --tabbar-space 统一算（TabBar 高度 + 它距底的距离 + 底部安全区），
 * 不再写死 75px：那个数字是心算出来的，改一次 TabBar 就会漏改这里。
 */
.page > .foot {
  bottom: var(--tabbar-space);
}
</style>
