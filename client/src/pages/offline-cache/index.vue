<script setup lang="ts">
import { ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { formatBytes, formatDateTime } from '../../shared/human';
import {
  DEFAULT_MAX_BYTES,
  OFFLINE_CACHE_LIMIT_KEY,
  defaultOfflineCache,
  type OfflineCacheEntry,
} from '../../core/offlineCache';

const MB = 1024 * 1024;
const DEFAULT_LIMIT_MB = Math.round(DEFAULT_MAX_BYTES / MB);
const cache = defaultOfflineCache();

const entries = ref<OfflineCacheEntry[]>([]);
const total = ref(0);
const limitMb = ref(DEFAULT_LIMIT_MB);
const notice = ref('');

function readLimitMb(): number {
  try {
    const n = Number(uni.getStorageSync(OFFLINE_CACHE_LIMIT_KEY));
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  } catch {
    /* 读不到就用默认值 */
  }
  try {
    const ls = (globalThis as { localStorage?: { getItem(key: string): string | null } }).localStorage;
    const n = Number(ls?.getItem(OFFLINE_CACHE_LIMIT_KEY));
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  } catch {
    /* 没有 localStorage */
  }
  return DEFAULT_LIMIT_MB;
}

function refresh(): void {
  entries.value = cache.list();
  total.value = cache.totalBytes();
}

function applyLimit(): void {
  cache.setLimits({ maxBytes: Math.max(1, Math.floor(limitMb.value)) * MB });
  refresh();
}

onShow(() => {
  limitMb.value = readLimitMb();
  applyLimit();
});

function onLimitInput(event: Event): void {
  const detail = (event as unknown as { detail?: { value?: string } }).detail;
  const target = event.target as { value?: string } | null;
  limitMb.value = Number(detail?.value ?? target?.value ?? 0);
}

function saveLimit(): void {
  const mb = Math.floor(Number(limitMb.value));
  if (!Number.isFinite(mb) || mb < 1) {
    notice.value = '请输入大于 0 的整数（MB）';
    return;
  }
  limitMb.value = mb;
  notice.value = '';
  try {
    uni.setStorageSync(OFFLINE_CACHE_LIMIT_KEY, String(mb));
  } catch {
    /* ignore */
  }
  try {
    const ls = (globalThis as { localStorage?: { setItem(key: string, value: string): void } }).localStorage;
    ls?.setItem(OFFLINE_CACHE_LIMIT_KEY, String(mb));
  } catch {
    /* ignore */
  }
  cache.setLimits({ maxBytes: mb * MB });
  refresh();
  uni.showToast({ title: '已保存', icon: 'none' });
}

function clearOne(entry: OfflineCacheEntry): void {
  cache.remove(entry.path);
  refresh();
  uni.showToast({ title: '已清除', icon: 'none' });
}

function clearAll(): void {
  if (!entries.value.length) return;
  uni.showModal({
    title: '清除全部离线缓存',
    content: '只清除本机的离线缓存索引，不会删除 NAS 上的原文件。',
    success: (res) => {
      if (!res.confirm) return;
      cache.clear();
      refresh();
      uni.showToast({ title: '已全部清除', icon: 'none' });
    },
  });
}
</script>

<template>
  <view class="page offline-cache-page">
    <view class="body">
      <AppHeader title="离线缓存" subtitle="保存在手机里的照片和视频" back />

      <view class="card summary">
        <view class="summary-row">
          <text class="summary-label">已缓存</text>
          <text class="summary-value">{{ entries.length }} 项 · {{ formatBytes(total) }}</text>
        </view>
        <view class="summary-row">
          <text class="summary-label">容量上限</text>
          <text class="summary-value">{{ limitMb }} MB</text>
        </view>
      </view>

      <view class="card limit-card">
        <text class="card-title">设置容量上限</text>
        <view class="limit-row">
          <input
            class="limit-input"
            type="number"
            :value="String(limitMb)"
            aria-label="容量上限（MB）"
            @input="onLimitInput"
          />
          <text class="limit-unit">MB</text>
          <view class="btn sm limit-save" role="button" @tap="saveLimit">保存</view>
        </view>
        <text v-if="notice" class="notice" role="alert">{{ notice }}</text>
        <text class="hint">超过上限时，会先清掉最久没用过的条目。</text>
      </view>

      <view class="sect">已缓存条目</view>
      <view v-if="!entries.length" class="card empty">
        <text class="empty-title">还没有离线缓存</text>
        <text class="empty-detail">在照片或视频上选择「离线缓存」后，会出现在这里。</text>
      </view>
      <view v-else class="entry-list">
        <view v-for="item in entries" :key="item.path" class="card entry">
          <view class="entry-main">
            <text class="entry-name">{{ item.name || item.path }}</text>
            <text class="entry-meta">{{ formatBytes(item.size) }} · 保存于 {{ formatDateTime(item.savedAt) }}</text>
            <text class="entry-path">{{ item.path }}</text>
          </view>
          <view class="btn ghost sm entry-clear" role="button" @tap="clearOne(item)">清除</view>
        </view>
      </view>

      <view v-if="entries.length" class="btn danger clear-all" role="button" @tap="clearAll">清除全部</view>
    </view>
  </view>
</template>

<style scoped>
.offline-cache-page .body {
  padding-bottom: calc(30px + var(--safe-b, 0px));
}
.summary {
  padding: 14px 15px;
  margin-bottom: 12px;
}
.summary-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 0;
}
.summary-label {
  color: var(--muted);
  font-size: 13px;
}
.summary-value {
  font-size: 15px;
  font-weight: 600;
}
.limit-card {
  padding: 14px 15px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.card-title {
  font-size: 15px;
  font-weight: 600;
}
.limit-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.limit-input {
  flex: 1;
  height: 42px;
  box-sizing: border-box;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  font-size: 15px;
  background: var(--paper);
  color: var(--text);
}
.limit-unit {
  color: var(--muted);
  font-size: 13px;
}
.limit-save {
  min-width: 68px;
  text-align: center;
}
.hint {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}
.notice {
  color: #b42318;
  font-size: 12px;
}
.empty {
  padding: 28px 15px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  text-align: center;
}
.empty-title {
  font-size: 15px;
  font-weight: 600;
}
.empty-detail {
  font-size: 12px;
  color: var(--muted);
}
.entry-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.entry {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 15px;
}
.entry-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.entry-name {
  font-size: 15px;
  font-weight: 550;
  overflow-wrap: anywhere;
}
.entry-meta {
  font-size: 12px;
  color: var(--muted);
}
.entry-path {
  font-size: 11px;
  color: var(--sub);
  overflow-wrap: anywhere;
}
.entry-clear {
  flex: none;
}
.clear-all {
  margin-top: 16px;
  text-align: center;
  padding: 12px 0;
}
</style>
