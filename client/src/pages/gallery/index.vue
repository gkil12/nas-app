<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { onHide, onReachBottom, onShow } from '@dcloudio/uni-app';
import LocalThumbBlock from '../../components/LocalThumbBlock.vue';
import { windowAround } from '../../shared/photoSets';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useGalleryStore } from '../../stores/gallery';
import { useSessionStore } from '../../stores/session';
import { haptic } from '../../platform/haptic';
import { formatBytes, formatCount, formatDateTime, formatDuration } from '../../shared/human';
import { backupEntryPath } from '../../shared/routes';
import type { MediaEntry } from '../../shared/mediascan';

/**
 * 照片时间轴。
 *
 * 这是「相册可视化」的第一块：把扫描到的本地媒体按拍摄时间铺成月级网格，
 * 每一格都是系统算好的缩略图（不读原图、不吃内存），点开全屏预览、左右翻页。
 *
 * 缩略图是**手机本地**的，不上传、不改变服务端协议 —— 与「不做 NAS 侧 AI 分类」
 * 的取舍一致，这是不引第三方依赖前提下性价比最高的体验升级。
 */
const gallery = useGalleryStore();
const session = useSessionStore();

const sections = computed(() => gallery.sections);
const totalCount = computed(() => gallery.totalCount);

/** 拍平后的条目列表，预览翻页、后台加载都按它走 */
const flatEntries = computed(() => sections.value.flatMap((s) => s.entries));

// —— 缩略图按需加载 ——
// 不做「扫描完就把整本相册解码一遍」的预热：那会把 CPU 全烧在用户看不到的照片上，
// 首屏反而更慢。这里只喂「已经铺出来的格子」，滚到底再追加一批。
const CELL_STEP = 36;
const shown = ref(CELL_STEP);
const active = ref(false);

/** 只铺前 `shown` 个格子（按月份顺序切），滚到底再放下一批 */
const visibleSections = computed(() => {
  const out: { key: string; title: string; blocks: MediaEntry[][] }[] = [];
  let left = shown.value;
  for (const s of sections.value) {
    if (left <= 0) break;
    const slice = s.entries.slice(0, left);
    const blocks: MediaEntry[][] = [];
    for (let i = 0; i < slice.length; i += CELL_STEP) blocks.push(slice.slice(i, i + CELL_STEP));
    if (blocks.length) out.push({ key: s.key, title: s.title, blocks });
    left -= slice.length;
  }
  return out;
});

onReachBottom(() => {
  if (shown.value >= gallery.totalCount) return;
  shown.value += CELL_STEP;
});

onShow(() => { active.value = true; });
onHide(() => { active.value = false; });
watch(sections, () => { shown.value = CELL_STEP; closePreview(); });

function entryAt(i: number): MediaEntry | undefined {
  return flatEntries.value[i];
}

/** 某月段内第 i 条 → 拍平列表里的下标（预览翻页按拍平列表走） */
function flatIndexOf(secKey: string, i: number): number {
  let base = 0;
  for (const s of sections.value) {
    if (s.key === secKey) return base + i;
    base += s.entries.length;
  }
  return i;
}

// —— 全屏预览 ——

const previewOpen = ref(false);
const previewIndex = ref(0);
const previewHiUrl = ref('');

const previewAnchor = ref(0);
const previewWindow = computed(() => windowAround(flatEntries.value, previewAnchor.value, 9));
const currentEntry = computed(() => entryAt(previewIndex.value));

function openPreview(i: number): void {
  haptic();
  previewIndex.value = i;
  previewAnchor.value = i;
  previewOpen.value = true;
  loadFullRes();
}

/** 预览打开时取一张更高清的缩略图（1080px），拿不到就用网格那张 512 的 */
async function loadFullRes(): Promise<void> {
  const e = currentEntry.value;
  if (!e) return;
  previewHiUrl.value = gallery.thumbUrl(e);
  if (!gallery.canThumb) return;
  const url = await gallery.loadThumb(e, 1080);
  if (previewOpen.value && url && currentEntry.value === e) previewHiUrl.value = url;
}

function onSwipe(e: { detail: { current: number } }): void {
  const index = previewWindow.value.start + e.detail.current;
  if (!previewOpen.value || index === previewIndex.value || !entryAt(index)) return;
  previewIndex.value = index;
  // 窗口只在接近边缘时平移，正常翻页沿用同一个 swiper。
  if (e.detail.current <= 1 || e.detail.current >= 7) previewAnchor.value = index;
  // 立即清掉上一张的高清图，避免翻页瞬间仍显示旧图的 URL（会错位一张）
  previewHiUrl.value = '';
  void loadFullRes();
}

function closePreview(): void {
  previewOpen.value = false;
  previewHiUrl.value = '';
}

/** 预览里显示的那张图：有高清用高清，没有退回网格缩略图 */
const previewSrc = computed(() => {
  const e = currentEntry.value;
  if (!e) return '';
  return previewHiUrl.value || gallery.thumbUrl(e) || '';
});

const previewMeta = computed(() => {
  const e = currentEntry.value;
  if (!e) return null;
  const dims = e.width && e.height ? `${e.width} × ${e.height}` : '';
  const dur = e.isVideo && e.durationMs ? ` · ${formatDuration(e.durationMs / 1000)}` : '';
  return {
    date: formatDateTime(e.takenAt || e.mtime || 0),
    name: e.name,
    size: formatBytes(e.size),
    dims: dims ? `${dims}${dur}` : `${e.isVideo ? '视频' : '照片'}${dur}`,
    album: e.album,
  };
});

/** 空时间轴时的出路。**按模式分流** —— 家人不能进相册页（那页是配置） */
function openBackup(): void {
  // 家人没有相册页可去：挑照片是在「内容」页完成的。如果这一页就是内容页
  // navigateTo 过来的，直接返回上层；用 reLaunch 会重建内容页，观感上等于
  // 「点了没反应」，也丢掉了内容页已经扫到的相册清单。
  const stack = getCurrentPages();
  if (!session.isAdmin && stack.length > 1) {
    uni.navigateBack();
    return;
  }
  uni.reLaunch({ url: backupEntryPath(session.isAdmin) });
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        :title="'照片'"
        :subtitle="totalCount ? `${formatCount(totalCount)} 张 · 按拍摄时间` : ''"
        back
      />

      <template v-if="totalCount">
        <!-- 月级网格 -->
        <view v-for="(sec, sectionIndex) in visibleSections" :key="sec.key" class="month">
          <view class="mh">{{ sec.title }}</view>
          <LocalThumbBlock v-for="(block, j) in sec.blocks" :key="j" v-slot="{ visible }"
            :entries="block" :active="active" :first="!sectionIndex && !j" :size="512">
          <view class="grid">
            <view
              v-for="(e, i) in block"
              :key="e.id"
              class="cell"
              :aria-label="`${e.name}，${formatDateTime(e.takenAt || e.mtime || 0)}`"
              @tap="openPreview(flatIndexOf(sec.key, j * CELL_STEP + i))"
            >
              <image
                v-if="visible && gallery.thumbUrl(e)"
                class="img"
                :src="gallery.thumbUrl(e)"
                mode="aspectFill"
              />
              <view v-else class="ph">
                <text class="phico">{{ e.isVideo ? '▶' : '▣' }}</text>
              </view>
              <view v-if="e.isVideo" class="vbadge">
                <text class="vb">▶</text>
              </view>
              <view v-if="e.hasLivePhotoCompanion" class="lbadge">实况</view>
            </view>
          </view>
          </LocalThumbBlock>
        </view>

        <view class="note">
          缩略图来自手机系统相册，只在本地生成，不上传 NAS。全屏预览时再按需取一张更清晰的。
        </view>
      </template>

      <view v-else class="rows">
        <EmptyState
          icon="▣"
          title="还没有照片"
          desc="先挑好要备份的照片，扫完就能在这里按拍摄时间浏览。"
          action-text="回去挑照片"
          @action="openBackup"
        />
      </view>
    </view>

    <!-- 全屏预览 -->
    <view v-if="previewOpen" class="pv">
      <swiper
        class="pvswiper"
        :current="previewIndex - previewWindow.start"
        :key="previewWindow.start"
        @change="onSwipe"
      >
        <swiper-item v-for="{ item: e, index: i } in previewWindow.cells" :key="e.id">
          <view class="pvslide">
            <image
              v-if="i === previewIndex ? previewSrc : (Math.abs(i - previewIndex) === 1 && gallery.thumbUrl(e))"
              class="pvimg"
              :src="i === previewIndex ? previewSrc : (Math.abs(i - previewIndex) === 1 && gallery.thumbUrl(e))"
              mode="aspectFit"
            />
            <view v-else class="pvph"><text class="phico">▣</text></view>
          </view>
        </swiper-item>
      </swiper>

      <view class="pvtop">
        <text class="pvcount">{{ previewIndex + 1 }} / {{ flatEntries.length }}</text>
        <view class="pvclose" role="button" aria-label="关闭" @tap="closePreview">✕</view>
      </view>

      <view v-if="previewMeta" class="pvmeta">
        <view class="pvn">{{ previewMeta.name }}</view>
        <view class="pvd">
          {{ previewMeta.date }} · {{ previewMeta.size }} · {{ previewMeta.dims }}
        </view>
        <view class="pva">{{ previewMeta.album }}</view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.month {
  margin-top: 14px;
}
.mh {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 6px 2px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  background: var(--glass);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
}
.grid {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
}
.cell {
  position: relative;
  width: calc((100% - 4px) / 3);
  padding-bottom: calc((100% - 4px) / 3);
  border-radius: 3px;
  overflow: hidden;
  background: var(--glass-2);
}
.img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.ph {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
}
.phico {
  font-size: 20px;
}
.vbadge {
  position: absolute;
  right: 5px;
  bottom: 5px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
}
.vb {
  color: #fff;
  font-size: 9px;
}
.lbadge {
  position: absolute;
  left: 5px;
  top: 5px;
  padding: 1px 5px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.5);
  color: #fff;
  font-size: 8px;
  letter-spacing: 0.5px;
}
.note {
  margin-top: 16px;
}
.rows {
  margin-top: 14px;
}

/* —— 全屏预览 —— */
.pv {
  position: fixed;
  inset: 0;
  z-index: 999;
  background: rgba(10, 12, 16, 0.98);
  display: flex;
  flex-direction: column;
}
.pvswiper {
  flex: 1;
  width: 100%;
}
.pvslide {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.pvimg {
  width: 100%;
  height: 100%;
}
.pvph {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #5c6672;
}
.pvtop {
  position: absolute;
  top: calc(14px + var(--safe-t, 0px));
  left: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.pvcount {
  color: #e8edf4;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.pvclose {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.14);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-size: 16px;
}
.pvmeta {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  padding: 18px 16px calc(16px + var(--safe-b, 0px));
  background: linear-gradient(180deg, rgba(10, 12, 16, 0), rgba(10, 12, 16, 0.9) 40%);
}
.pvn {
  color: #f2f5f9;
  font-size: 14px;
  font-weight: 600;
  word-break: break-all;
}
.pvd {
  margin-top: 4px;
  color: #b7c0cc;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.pva {
  margin-top: 3px;
  color: #8a94a0;
  font-size: 11px;
}
</style>
