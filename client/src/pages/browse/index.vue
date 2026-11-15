<script setup lang="ts">
import { computed, ref } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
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

/** 与服务端 TYPE_ORDER 一致；用于筛选 chips 与颜色 */
const ARCHIVE_TYPES = ['图片', '视频', '音频', '文档', '压缩包', '其他'] as const;
const TYPE_COLOR: Record<string, string> = {
  图片: '#0e9c8a',
  视频: '#378add',
  音频: '#8b5cf6',
  文档: '#ef9f27',
  压缩包: '#e24b4a',
  其他: '#8e99a8',
};

const keyword = ref('');
const type = ref('');
const device = ref('');
const rows = ref<RemoteFile[]>([]);
const total = ref(0);
const loading = ref(false);
const loadingMore = ref(false);
const error = ref('');
const hasMore = ref(false);
const searched = ref(false);

const PAGE = 100;

/** 是否有生效的筛选条件（决定要不要发请求） */
const hasFilter = computed(() => Boolean(keyword.value.trim() || type.value || device.value));

onLoad((query) => {
  // 从统计页下钻进来：?type=图片 或 ?device=<id>
  const t = query?.type as string | undefined;
  const d = query?.device as string | undefined;
  if (t && (ARCHIVE_TYPES as readonly string[]).includes(t)) type.value = t;
  if (d) device.value = d;
  if (hasFilter.value) void run(true);
});

async function run(reset: boolean): Promise<void> {
  const client = connection.client;
  if (!client) {
    error.value = '还没有连上 NAS';
    return;
  }
  const q = keyword.value.trim();
  if (!q && !type.value && !device.value) {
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
  loading.value = true;
  try {
    const r = await client.search({
      q: q || undefined,
      type: type.value || undefined,
      device: device.value || undefined,
      limit: PAGE,
      offset: reset ? 0 : rows.value.length,
    });
    rows.value = reset ? r.files : [...rows.value, ...r.files];
    total.value = r.total;
    hasMore.value = r.hasMore;
    searched.value = true;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
    loadingMore.value = false;
  }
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

const colorOf = (t?: string): string => (t ? TYPE_COLOR[t] ?? TYPE_COLOR['其他'] : TYPE_COLOR['其他']);
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="找文件"
        :subtitle="total ? `${total} 个文件` : '在 NAS 上找文件'"
      />

      <EmptyState
        v-if="!connection.client"
        icon="☁"
        title="还没有连上 NAS"
        desc="搜索与浏览的对象都在你的 NAS 上，连上之后才能找。"
        action-text="去连接"
        @action="openConnect"
      />

      <template v-else>
        <!-- 搜索框 -->
        <view class="searchbox">
          <text class="sico">⌕</text>
          <input
            v-model="keyword"
            class="sin"
            type="text"
            confirm-type="search"
            placeholder="输入文件名关键词，至少 2 个字"
            :adjust-position="true"
            @confirm="search"
          />
          <text v-if="keyword" class="sx" @tap="keyword = ''; search()">✕</text>
        </view>

        <!-- 类型快捷筛选 -->
        <view class="chips">
          <view
            v-for="t in ARCHIVE_TYPES"
            :key="t"
            class="chip"
            :class="{ on: type === t }"
            @tap="pickType(t)"
          >
            <text class="cdot" :style="{ background: TYPE_COLOR[t] }" />
            {{ t }}
          </view>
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
              <text class="fdot" :style="{ background: colorOf(f.type) }" />
              <view class="main">
                <view class="n">{{ f.name }}</view>
                <view class="m">
                  {{ f.type ?? '其他' }} · {{ formatBytes(f.size) }}
                </view>
                <view class="m path">{{ f.path }}</view>
              </view>
              <text class="badge">{{ f.uploadedAt ? formatRelative(f.uploadedAt) : '' }}</text>
            </view>
          </view>

          <view v-else-if="!loading" class="rows" style="margin-top: 14px">
            <EmptyState icon="○" title="没有匹配的文件" desc="换个关键词，或清掉类型筛选再试。" />
          </view>

          <view v-if="hasMore" class="btn ghost" style="margin-top: 14px" @tap="loadMore">
            {{ loadingMore ? '加载中…' : '加载更多' }}
          </view>

          <view v-if="loading" class="note" style="margin-top: 14px">正在搜索…</view>
        </template>

        <view v-else class="rows" style="margin-top: 14px">
          <EmptyState
            icon="⌕"
            title="搜一个关键词，或点上面的类型"
            desc="在你备份到 NAS 上的所有文件里搜索，不限于某个目录。类型筛选与「统计」页用的是同一套分类。"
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
  padding: 10px 14px;
  border-radius: var(--r-pill);
  background: var(--glass);
  margin-bottom: 12px;
}
.sico {
  font-size: 16px;
  color: var(--muted);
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
  font-size: 13px;
  color: var(--muted);
  padding: 4px;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.chip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--r-pill);
  background: var(--glass-2);
  font-size: 13px;
  color: var(--sub);
}
.chip.on {
  background: var(--primary-soft);
  color: var(--primary);
}
.cdot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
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
  color: var(--primary);
}
.ico {
  font-size: 15px;
  flex: none;
}
.fdot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex: none;
  margin-top: 4px;
}
.main .path {
  color: var(--muted);
  font-size: 11px;
  word-break: break-all;
}
</style>
