<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { usePickerStore } from '../../stores/picker';
import { useSessionStore } from '../../stores/session';
import { dirKeyOf } from '../../shared/dirkey';
import { LAYOUT_LABELS, defaultSpec, previewPath, type TargetSpec } from '../../shared/plan';
import { FILE_CATEGORIES, categoryOf, describeSpread, groupByCategory } from '../../shared/filetype';
import { formatBytes, formatCount } from '../../shared/human';
import { sortDirEntries, type DirBridgeCapabilities, type DirHandle } from '../../platform/native-dir';
import {
  LOCAL_SCAN_ROOTS,
  canBrowseLocal,
  listLocalDir,
  pickFiles,
} from '../../platform/uni-source';
import type { SourceFile } from '../../core/source';

/**
 * 文件备份。
 *
 * 和相册页的分工：相册页处理「照片和视频」，这里处理**其余一切**。
 * 两者共用同一套落点模型（根目录 + 子目录规则），所以这里的每一类
 * 也各有各的落点，扫进来的一批文件会按扩展名自动分流。
 *
 * 关于「浏览手机目录」，这里有**三条**互不替代的路，页面上按可用性依次呈现：
 *
 *   ① 原生目录授权（App 端主力）—— Android SAF / iOS 文档选择器。
 *      用户选一次目录，拿到一张跨重启有效的通行证，之后可以层层点进去。
 *      这是唯一能碰到 /storage/emulated/0/DCIM 这类系统目录的正路：
 *      走「所有文件访问权限」会被应用商店驳回，走 plus.io 读不到沙盒之外。
 *
 *   ② 应用沙盒目录（App 端兜底）—— HTML5+ 保证可读的下载 / 应用文档 /
 *      外部文档三个目录，覆盖「把下载的文件、别人分享过来的文档备份上去」。
 *      SAF 在极少数定制 ROM 上缺失，这条路留着不至于让功能整块消失。
 *
 *   ③ 选文件（网页端）—— 浏览器不允许枚举本地文件夹，这是平台事实不是取舍。
 *
 * 三条路最后都走同一套落点、同一条传输链路，区别只在字节从哪来，
 * 所以 `SourceFile.key` 带前缀：`dir:` → 授权目录，其余 → uni / blob。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();
const picker = usePickerStore();

// —— 落点 ——

onShow(() => {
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
  try {
    return previewPath(specOf(id), {
      fileName: '报告.pdf',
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

// —— 入队 ——

const lastResult = ref('');

/**
 * 分类落点折叠：默认收起。小白选完文件直接点「备份」即可，
 * 不需要先理解「文档/音频/视频/压缩包各存到哪」这套分流规则。
 */
const showCategories = ref(false);

/**
 * 按扩展名分流后入队。
 * 入队时把 albumName 改写成类别 id，这样落点选「按相册名」时
 * 会得到 /chunchu/文档/... 而不是所有文件挤在同一个「文件」目录里。
 */
function enqueue(files: SourceFile[]): number {
  let added = 0;
  for (const [id, group] of groupByCategory(files, (f) => f.name)) {
    added += tasks.enqueueFiles(id, group.map((f) => ({ ...f, albumName: id })), specOf(id));
  }
  return added;
}

async function upload(files: SourceFile[]): Promise<void> {
  if (!files.length) {
    uni.showToast({ title: '没有可上传的文件', icon: 'none' });
    return;
  }
  if (!connection.online) {
    const ok = await connection.connect();
    if (!ok) {
      uni.showToast({ title: connection.message, icon: 'none', duration: 2600 });
      return;
    }
  }

  const added = enqueue(files);
  const bytes = files.reduce((a, f) => a + f.size, 0);
  tasks.start();
  lastResult.value = `已入队 ${added} 个文件（${formatBytes(bytes)}）：${describeSpread(files, (f) => f.name)}`;
  uni.reLaunch({ url: '/pages/queue/index' });
}

// —— 网页端：选文件 ——

const picking = ref(false);

async function pickAndUpload(): Promise<void> {
  if (picking.value) return;
  picking.value = true;
  try {
    const picked = await pickFiles({
      count: 200,
      albumName: '文件',
      fallbackExt: 'bin',
      // 这里**不允许**降级到 chooseImage：拿相册接口去选文档会误导用户
      allowMediaFallback: false,
    });
    for (const p of picked) tasks.registerHandle(p.file.key, p.handle);
    const files: SourceFile[] = [];
    for (const p of picked) {
      let size = p.file.size;
      if (!size) {
        const st = await tasks.source.stat(p.file);
        size = st?.size ?? 0;
      }
      if (size > 0) files.push({ ...p.file, size });
    }
    await upload(files);
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2600 });
  } finally {
    picking.value = false;
  }
}

// —— App 端：目录浏览 ——

type BrowseMode = 'native' | 'sandbox';

/**
 * 浏览列表里的一行。
 *
 * `key` 直接就是 `SourceFile.key`（入队时原样带走），
 * `childId` 是「回喂给 list 用的父标识」—— 两者在原生模式下**不一样**：
 * key 要带 handleId 前缀才能路由，childId 必须是系统原生的 documentId。
 * 早先把这两个概念混为一谈，是目录浏览最容易埋下的一个坑。
 */
interface BrowseEntry {
  key: string;
  childId: string;
  name: string;
  isDirectory: boolean;
  size: number;
  mtime: number;
}

const canBrowse = canBrowseLocal();
const mode = ref<BrowseMode>('native');
const dirCaps = ref<DirBridgeCapabilities | null>(null);
const handle = ref<DirHandle | null>(null);
const trail = ref<{ id: string; label: string }[]>([]);
const entries = ref<BrowseEntry[]>([]);
const scanning = ref(false);
const scanError = ref('');
const selected = ref<Set<string>>(new Set());

/** 一次最多列多少项。再多用户在手机上也没法勾，还拖慢渲染 */
const LIST_CAP = 500;

const currentLabel = computed(() => trail.value.map((t) => t.label).join(' / '));
const browsing = computed(() => trail.value.length > 0);

const scannedFiles = computed(() => entries.value.filter((e) => !e.isDirectory));
const selectedFiles = computed(() => scannedFiles.value.filter((e) => selected.value.has(e.key)));
const selectedBytes = computed(() => selectedFiles.value.reduce((a, e) => a + e.size, 0));
const allSelected = computed(
  () => scannedFiles.value.length > 0 && selectedFiles.value.length === scannedFiles.value.length,
);

const nativeAvailable = computed(() => dirCaps.value?.pick === true);
const nativeNote = computed(
  () => dirCaps.value?.note ?? '正在检测本机的目录授权能力…',
);

/**
 * 桥必须**懒取**：`selectDirectoryBridge()` 读 `plus.os.name`，
 * 而 plus 在 App 里是异步注入的。早取会选出一个「不可用」的桥并永久缓存，
 * 症状是「代码明明写完了，界面永远说这个平台不支持」。
 */
function ensureDirBridge(): void {
  if (!dirCaps.value) dirCaps.value = tasks.dirBridgeOf().capabilities();
}

/** 列一个目录。原生与沙盒两条路在这里合流，只差一个数据来源 */
async function load(parentId: string): Promise<void> {
  scanning.value = true;
  scanError.value = '';
  selected.value = new Set();
  try {
    if (mode.value === 'native') {
      const h = handle.value;
      if (!h) {
        entries.value = [];
        return;
      }
      const list = (await tasks.dirBridgeOf().list(h, parentId)).filter((e) => e.id);
      entries.value = sortDirEntries(list)
        .slice(0, LIST_CAP)
        .map((e) => ({
          key: dirKeyOf(h.id, e.id),
          childId: e.id,
          name: e.name,
          isDirectory: e.isDirectory,
          size: e.size,
          mtime: e.mtime || Date.now(),
        }));
      if (list.length > LIST_CAP) {
        scanError.value = `这个目录有 ${formatCount(list.length)} 项，只列出前 ${LIST_CAP} 项。建议进子目录分批备份。`;
      }
      return;
    }

    const list = await listLocalDir(parentId);
    entries.value = list.slice(0, LIST_CAP).map((e) => ({
      key: e.path,
      childId: e.path,
      name: e.name,
      isDirectory: e.isDirectory,
      size: e.size,
      mtime: e.mtime,
    }));
    if (list.length > LIST_CAP) {
      scanError.value = `这个目录有 ${formatCount(list.length)} 项，只列出前 ${LIST_CAP} 项。建议进子目录分批备份。`;
    }
  } catch (e) {
    entries.value = [];
    scanError.value = e instanceof Error ? e.message : String(e);
  } finally {
    scanning.value = false;
  }
}

/** 让用户挑一个目录并授权。取消不是错误，不要弹红字 */
async function openNativeRoot(): Promise<void> {
  ensureDirBridge();
  if (!nativeAvailable.value) {
    uni.showToast({ title: nativeNote.value, icon: 'none', duration: 3400 });
    return;
  }
  scanning.value = true;
  try {
    const picked = await tasks.dirBridgeOf().pickDirectory();
    if (!picked) return;
    // 登记句柄：key 里带的是 handleId，重启后要靠这张表才能把字节读回来
    tasks.registerDirHandle(picked.id, picked);
    handle.value = picked;
    mode.value = 'native';
    trail.value = [{ id: '', label: picked.name || '已授权目录' }];
    await load('');
  } catch (e) {
    entries.value = [];
    trail.value = [];
    scanError.value = e instanceof Error ? e.message : String(e);
    uni.showToast({ title: scanError.value, icon: 'none', duration: 3000 });
  } finally {
    scanning.value = false;
  }
}

/** 沙盒兜底：三个 HTML5+ 保证可读的目录 */
async function openSandboxRoot(root: { label: string; path: string }): Promise<void> {
  mode.value = 'sandbox';
  handle.value = null;
  trail.value = [{ id: root.path, label: root.label }];
  await load(root.path);
}

async function enter(e: BrowseEntry): Promise<void> {
  trail.value = [...trail.value, { id: e.childId, label: e.name }];
  await load(e.childId);
}

async function up(): Promise<void> {
  if (trail.value.length <= 1) return;
  const next = trail.value.slice(0, -1);
  trail.value = next;
  await load(next[next.length - 1].id);
}

/** 原地重读当前目录。别的 App 刚往这个目录写了东西时用得上 */
async function refresh(): Promise<void> {
  const here = trail.value[trail.value.length - 1];
  if (!here) return;
  await load(here.id);
}

function toggle(e: BrowseEntry): void {
  const next = new Set(selected.value);
  if (next.has(e.key)) next.delete(e.key);
  else next.add(e.key);
  selected.value = next;
}

function toggleAll(): void {
  selected.value = allSelected.value ? new Set() : new Set(scannedFiles.value.map((e) => e.key));
}

/**
 * 勾选的条目 → SourceFile。
 *
 * 原生模式下 `key` 是 `dir:<handleId>:<documentId>`，读字节时由 store 按前缀
 * 路由回 SAF / 文档选择器；沙盒模式下 key 本身就是可解析的路径。
 * 两条路都不需要再注册别的句柄。
 */
async function uploadSelected(): Promise<void> {
  const chosen = selectedFiles.value;
  if (!chosen.length) return;
  picking.value = true;
  try {
    const files: SourceFile[] = chosen.map((e) => ({
      key: e.key,
      name: e.name,
      size: e.size,
      mtime: e.mtime,
      albumName: '文件',
    }));
    await upload(files);
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none', duration: 2600 });
  } finally {
    picking.value = false;
  }
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="文件备份"
        :subtitle="canBrowse ? '可从本机目录整批选' : '选择文件后自动分类'"
      />

      <!--
        分类落点：**副模式整段不显示**。理由同 album 页 ——
        落点由管理员分配 + 家庭配置决定，副模式没有改的权限，就不该有改的入口。
      -->
      <template v-if="session.isAdmin">
      <view class="sect">
        文件会存到哪
        <text class="more" @tap="showCategories = !showCategories">
          {{ showCategories ? '收起' : `${FILE_CATEGORIES.length} 类自动分流` }}
        </text>
      </view>
      <template v-if="showCategories">
      <view class="rows">
        <view v-for="c in FILE_CATEGORIES" :key="c.id" class="row col">
          <view class="topline">
            <view class="thumb" :class="c.id === '其他' ? 'g' : 'b'">{{ c.id.slice(0, 1) }}</view>
            <view class="main">
              <view class="n">{{ c.id }}</view>
              <view class="m">{{ c.hint }}</view>
            </view>
          </view>
          <view class="tgt" @tap="openPicker(c.id)">
            <text class="p">{{ targetPath(c.id) }}</text>
            <text class="badge">{{ LAYOUT_LABELS[specOf(c.id).rule] }}</text>
          </view>
        </view>
      </view>

      <view class="note" style="margin-top: 12px">
        选进来的文件按类型自动分类，每一类可以存到不同的目录。
      </view>
      </template>
      </template>

      <!-- 网页端：只能选文件 -->
      <template v-if="!canBrowse">
        <view class="sect">选择要备份的文件</view>
        <view class="banner warn">
          <text class="ico">◈</text>
          <view>
            <view class="t">网页端不能浏览本机目录</view>
            <view class="d">
              网页版没法浏览整个文件夹，只能手动挑文件——
              传输方式和 App 端完全一样。想在手机上整批浏览目录，请用 App 端打开。
            </view>
          </view>
        </view>
        <view class="btn" style="margin-top: 14px" @tap="pickAndUpload">
          {{ picking ? '读取中…' : '选择文件并立即备份' }}
        </view>
      </template>

      <!-- App 端：目录浏览 + 勾选 -->
      <template v-else>
        <view class="sect">浏览目录并勾选</view>

        <view class="banner info">
          <text class="ico">◈</text>
          <view>
            <view class="t">{{ handle ? `已授权：${handle.name}` : '选择手机上的任意目录' }}</view>
            <view class="d">
              系统会把「这个目录的读取权」单独授给本应用，选一次即可长期使用，
              重启后也不用重选。授权范围只限你选的那个目录本身。
            </view>
          </view>
        </view>

        <view class="btn" style="margin-top: 12px" @tap="openNativeRoot">
          {{ scanning && !browsing ? '等待系统授权…' : handle ? '换一个目录' : '选择任意目录' }}
        </view>

        <view v-if="!nativeAvailable && dirCaps" class="note" style="margin-top: 8px">
          {{ nativeNote }}
        </view>

        <view class="chips" style="margin-top: 14px">
          <view
            v-for="r in LOCAL_SCAN_ROOTS"
            :key="r.path"
            class="chip"
            :class="{ on: mode === 'sandbox' && trail.length > 0 && trail[0].id === r.path }"
            @tap="openSandboxRoot(r)"
          >
            {{ r.label }}
          </view>
        </view>

        <view class="note" style="margin-top: 10px">
          上面三个是应用自己能读到的常用目录；想备份相机、微信下载这类文件夹，
          点「选择任意目录」。
        </view>

        <template v-if="browsing">
          <view class="crumbs" style="margin-top: 14px">
            <text v-if="trail.length > 1" class="seg-item" @tap="up">‹ 上一级</text>
            <text class="seg-item cur">{{ currentLabel }}</text>
            <text class="seg-item" @tap="refresh">刷新</text>
          </view>

          <view v-if="scanError" class="banner warn" style="margin-top: 12px">
            <text class="ico">!</text>
            <view>
              <view class="t">这个目录读不全</view>
              <view class="d">{{ scanError }}</view>
            </view>
          </view>

          <view v-if="scanning" class="empty">读取目录中…</view>

          <template v-else-if="entries.length">
            <view class="rowtool">
              <text>{{ entries.length }} 项 · 已选 {{ selectedFiles.length }}</text>
              <text class="act" @tap="toggleAll">{{ allSelected ? '取消全选' : '全选文件' }}</text>
            </view>

            <view class="rows">
              <view
                v-for="e in entries"
                :key="e.key"
                class="row tap"
                @tap="e.isDirectory ? enter(e) : toggle(e)"
              >
                <view v-if="e.isDirectory" class="thumb">▣</view>
                <view v-else class="chk" :class="{ on: selected.has(e.key) }">
                  <text v-if="selected.has(e.key)" class="tick">✓</text>
                </view>
                <view class="main">
                  <view class="n">{{ e.name }}</view>
                  <view class="m">
                    {{ e.isDirectory ? '目录' : `${formatBytes(e.size)} · ${categoryOf(e.name)}` }}
                  </view>
                </view>
                <text class="badge" :class="e.isDirectory ? '' : 'g'">
                  {{ e.isDirectory ? '进入' : categoryOf(e.name) }}
                </text>
              </view>
            </view>
          </template>

          <view v-else-if="!scanError" class="rows">
            <EmptyState icon="○" title="这个目录是空的" desc="没有可备份的文件。" />
          </view>
        </template>

        <view v-else class="rows" style="margin-top: 14px">
          <EmptyState
            icon="▤"
            title="先选一个目录"
            desc="点上面「选择任意目录」选个文件夹，或直接用三个应用内目录。进目录后勾选文件就能备份。"
          />
        </view>
      </template>

      <view v-if="lastResult" class="banner ok" style="margin-top: 14px">
        <text class="ico">✓</text>
        <view><view class="d">{{ lastResult }}</view></view>
      </view>

      <view v-if="!connection.online && settings.hasProfile" class="note footer">
        当前未连接 NAS。文件会先加进待传列表，连上后点「继续」就开始传。
      </view>
      <view v-else-if="!settings.hasProfile" class="note footer">
        还没有配置 NAS 地址。可以先设置存到哪，但要连上之后才能真的开始传。
      </view>
    </view>

    <!-- 底部操作区：必须是 .page 的直接子元素（见 glass.css .foot 注释），
         否则内容不满一屏时 sticky 不会把它顶到底部。选文件只在浏览目录时出现，
         这里用 selectedFiles.length 隐含「正在浏览」这个条件。 -->
    <view v-if="selectedFiles.length" class="foot">
      <view class="selinfo">
        已选 {{ selectedFiles.length }} 个文件 · {{ formatBytes(selectedBytes) }}
      </view>
      <view class="btn" @tap="uploadSelected">
        {{ picking ? '添加中…' : '备份选中的文件' }}
      </view>
    </view>

    <TabBar current="files" />
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.row.col {
  display: block;
}
.topline {
  display: flex;
  align-items: center;
  gap: 12px;
}
.rowtool {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 14px 4px 9px;
  font-size: 12px;
  color: var(--muted);
}
.rowtool .act {
  color: var(--primary);
}
.tick {
  font-size: 13px;
  color: #fff;
}
.selinfo {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 10px;
}
.footer {
  margin: 18px 0 4px;
  text-align: center;
  line-height: 1.8;
}
/* 底部有悬浮 TabBar，操作区要让开它（和相册页同一套 --tabbar-space 偏移） */
.page > .foot {
  bottom: var(--tabbar-space);
}
</style>
