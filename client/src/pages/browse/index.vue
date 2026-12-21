<script setup lang="ts">
import { computed, ref } from 'vue';
import { onLoad, onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { formatBytes, formatRelative } from '../../shared/human';
import type { RemoteFile } from '../../api/types';

/**
 * 浏览归档 —— 在 NAS 上找「我传过的那个东西」。
 *
 * 之前后端一直有 `GET /search`，但全客户端没有一个入口，等于白写。
 * 这一页是它的第一个消费者：关键词搜索 + 类型/设备快捷筛选（统计页下钻也落到这里）。
 *
 * 三条刻意的取舍：
 *  ① 类型/设备的分类在**服务端**算，客户端不重复维护一套扩展名→类型表——
 *     否则迟早和 `server/src/filetype.js` 分叉，出现「服务端说这是图片、客户端标成其他」。
 *  ② 结果按上传时间倒序：用户找的通常是「最近传的那份」。
 *  ③ 分页用「加载更多」而不是自动滚到底就翻——翻页是显式动作，省流量也避免误触。
 */
const connection = useConnectionStore();

/** 与服务端 TYPE_ORDER 一致 */
const ARCHIVE_TYPES = ['图片', '视频', '音频', '文档', '压缩包', '其他'] as const;

const keyword = ref('');
const type = ref('');
const device = ref('');
const dateFrom = ref('');
const dateTo = ref('');
const tagFilter = ref('');
const placeFilter = ref('');
const rows = ref<RemoteFile[]>([]);
const total = ref(0);
const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;
const loadingMore = ref(false);
const error = ref('');
const hasMore = ref(false);
const searched = ref(false);

const PAGE = 100;

/** 是否有生效的筛选条件（决定要不要发请求） */
const hasFilter = computed(() => Boolean(keyword.value.trim() || type.value || device.value || dateFrom.value || dateTo.value || tagFilter.value.trim() || placeFilter.value.trim()));

onLoad((query) => {
  // 从统计页下钻进来：?type=图片 或 ?device=<id>
  const t = query?.type as string | undefined;
  const d = query?.device as string | undefined;
  if (t && (ARCHIVE_TYPES as readonly string[]).includes(t)) type.value = t;
  if (d) device.value = d;
});

onShow(() => {
  if (hasFilter.value) void run(true);
  else void startup.run(async () => {});
});

async function run(reset: boolean): Promise<void> {
  await startup.run(async (isCurrent) => {
    const client = connection.client;
    if (!client) {
      error.value = '还没有连上 NAS';
      return;
    }
    const q = keyword.value.trim();
    if (!q && !type.value && !device.value && !dateFrom.value && !dateTo.value && !tagFilter.value.trim() && !placeFilter.value.trim()) {
      rows.value = [];
      total.value = 0;
      hasMore.value = false;
      searched.value = false;
      return;
    }
    if (q && q.length < 2) {
      error.value = '搜索词至少 2 个字符';
      return;
    }
    if (reset) {
      rows.value = [];
      total.value = 0;
      hasMore.value = false;
    }
    error.value = '';
    try {
      const r = await client.search({
        q: q || undefined,
        type: type.value || undefined,
        device: device.value || undefined,
        tag: tagFilter.value.trim() || undefined,
        place: placeFilter.value.trim() || undefined,
        from: dateFrom.value || undefined,
        to: dateTo.value || undefined,
        limit: PAGE,
        offset: reset ? 0 : rows.value.length,
      });
      if (!isCurrent()) return;
      rows.value = reset ? r.files : [...rows.value, ...r.files];
      total.value = r.total;
      hasMore.value = r.hasMore;
      searched.value = true;
    } catch (e) {
      if (isCurrent()) error.value = e instanceof Error ? e.message : String(e);
    } finally {
      if (isCurrent()) loadingMore.value = false;
    }
  });
}

function search(): void {
  void run(true);
}

function pickType(t: string): void {
  type.value = type.value === t ? '' : t;
  void run(true);
}

function clearAll(): void {
  keyword.value = '';
  type.value = '';
  device.value = '';
  dateFrom.value = '';
  dateTo.value = '';
  tagFilter.value = '';
  placeFilter.value = '';
  rows.value = [];
  total.value = 0;
  hasMore.value = false;
  searched.value = false;
  error.value = '';
}

function loadMore(): void {
  if (hasMore.value && !loading.value) {
    loadingMore.value = true;
    void run(false);
  }
}

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

</script>

<template>
  <view class="page browse-page">
    <view class="body">
      <AppHeader
        back
        title="找文件"
        :subtitle="total ? `${total} 个文件` : '在 NAS 上找文件'"
      />

      <view v-if="startupWaiting" class="card startup-state">
        <view class="note" style="margin: 0">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取…' }}</view>
      </view>
      <EmptyState
        v-else-if="!connection.client"
        icon="☁"
        title="还没有连上 NAS"
        desc="搜索与浏览的对象都在你的 NAS 上，连上之后才能找。"
        action-text="去连接"
        @action="openConnect"
      />

      <template v-else>
        <!-- 搜索框 -->
        <view class="searchbox">
          <image class="sico" src="/static/nav/search.svg" aria-hidden="true" />
          <input
            v-model="keyword"
            class="sin"
            type="text"
            confirm-type="search"
            aria-label="搜索备份文件"
            placeholder="输入文件名关键词，至少 2 个字"
            :adjust-position="true"
            @confirm="search"
          />
          <text v-if="keyword" class="sx" role="button" aria-label="清空搜索" @tap="keyword = ''; search()">×</text>
        </view>

        <!-- 类型快捷筛选 -->
        <view class="chips">
          <view
            v-for="t in ARCHIVE_TYPES"
            :key="t"
            class="chip"
            :class="{ on: type === t }"
            role="button"
            :aria-pressed="type === t"
            @tap="pickType(t)"
          >
            {{ t }}
          </view>
        </view>

        <!-- 搜索增强：标签、地点、拍摄时间范围。标签/地点来自照片元数据。 -->
        <view class="chips" aria-label="搜索增强筛选">
          <input class="sin" v-model="dateFrom" placeholder="开始日期 2025-01-01" aria-label="开始日期" />
          <input class="sin" v-model="dateTo" placeholder="结束日期 2025-12-31" aria-label="结束日期" />
          <input class="sin" v-model="tagFilter" placeholder="标签" aria-label="标签筛选" />
          <input class="sin" v-model="placeFilter" placeholder="地点" aria-label="地点筛选" />
          <view class="chip" role="button" @tap="search">应用筛选</view>
        </view>

        <view v-if="error" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">搜索失败</view>
            <view class="d">{{ error }}</view>
          </view>
        </view>

        <!-- 结果 -->
        <template v-if="searched">
          <view class="rowtool">
            <text>找到 {{ total }} 个</text>
            <text class="act" @tap="clearAll">清除筛选</text>
          </view>

          <view v-if="rows.length" class="rows">
            <view v-for="f in rows" :key="f.path" class="row">
              <view class="main">
                <view class="n">{{ f.name }}</view>
                <view class="m">
                  {{ f.type ?? '其他' }} · {{ formatBytes(f.size) }}
                </view>
                <view class="m path">{{ f.path }}</view>
              </view>
              <text class="uploaded">{{ f.uploadedAt ? formatRelative(f.uploadedAt) : '' }}</text>
            </view>
          </view>

          <view v-else-if="!loading" class="search-empty">
            <EmptyState icon="⌕" title="没有匹配的文件" desc="换个关键词，或清掉类型筛选再试。" />
          </view>

          <view v-if="hasMore" class="btn ghost" style="margin-top: 14px" @tap="loadMore">
            {{ loadingMore ? '加载中…' : '加载更多' }}
          </view>

          <view v-if="loading" class="note" style="margin-top: 14px">正在搜索…</view>
        </template>

        <view v-else class="search-empty">
          <EmptyState
            icon="⌕"
            title="搜索所有备份"
            desc="输入文件名的一部分，或点选上方的文件类型，即可跨目录查找。"
          />
        </view>
      </template>
    </view>
  </view>
</template>

<style scoped>
.searchbox {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 46px;
  padding: 0 14px;
  border-radius: var(--r-lg);
  background: var(--soft);
  margin-bottom: 6px;
}
.searchbox:focus-within { box-shadow: inset 0 0 0 1px var(--primary); }
.sico {
  width: 20px;
  height: 20px;
  filter: var(--icon-filter);
  flex: none;
}
.sin {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  color: var(--text);
}
.sx {
  flex: none;
  font-size: 21px;
  color: var(--sub);
  padding: 4px 12px;
  margin-right: -10px;
}
.browse-page .chips {
  display: flex;
  flex-wrap: nowrap;
  gap: 7px;
  overflow-x: auto;
  margin-bottom: 12px;
}
.browse-page .chip {
  display: flex;
  flex: none;
  align-items: center;
  padding: 0 14px;
  min-height: 40px;
  border: 0;
  border-radius: var(--r-pill);
  background: var(--paper);
  box-shadow: none;
  font-size: 14px;
  color: var(--sub);
}
.browse-page .chip.on {
  background: var(--text);
  color: var(--bg);
  font-weight: 600;
}
.rowtool {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 4px 4px 9px;
  font-size: 12px;
  color: var(--muted);
}
.rowtool .act {
  padding: 10px 0;
  color: var(--primary-dark);
}
.ico {
  font-size: 15px;
  flex: none;
}
.search-empty { margin-top: 24px; }
.browse-page .rows { background: var(--paper); border: 0; box-shadow: none; border-radius: 20px; }
.browse-page .row { align-items: flex-start; padding: 14px; }
.uploaded { flex: none; padding-top: 3px; font-size: 12px; color: var(--muted); }
.main .path {
  color: var(--muted);
  font-size: 12px;
  word-break: break-all;
}
</style>
