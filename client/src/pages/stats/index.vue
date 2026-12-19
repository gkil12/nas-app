<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import Skeleton from '../../components/Skeleton.vue';
import { useConnectionStore } from '../../stores/connection';
import { formatBytes, formatCount, formatRelative } from '../../shared/human';
import {
  describeDelta,
  nonEmptySlices,
  remainderOf,
  summarizeTrend,
  typeSlices,
} from '../../shared/statsview';
import type { StatsResponse, TrendPoint, TrendResponse } from '../../api/types';

/**
 * 统计 —— 「我的 NAS 被什么占满了」。
 *
 * 三条刻意的取舍：
 *
 * ① **类型分布按字节算占比，不按条数。** 一个 4 GB 的视频和一张 3 MB 的照片
 *    在条数上等价，但那显然不是用户想知道的事。
 *
 * ② **类型分布与设备排行算在服务端。** 客户端只有当前页的文件，
 *    自己算出来的分布会随翻页跳动 —— 那种数字不如没有。
 *
 * ③ **趋势画成柱状而不是折线。** 这里是「按天计数」的离散量，
 *    折线会暗示「中间那些点是连续变化的」，而实际上一天就是一个值。
 *    柱状天然表达「一格 = 一天」。
 */
const connection = useConnectionStore();

const stats = ref<StatsResponse | null>(null);
const trend = ref<TrendPoint[]>([]);
const trendDays = ref(30);
const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;
const loadError = ref('');
const busyDays = ref(false);
/** 服务器信息折叠：默认收起 */
const showServer = ref(false);

onShow(() => {
  void load();
});

async function load(): Promise<void> {
  await startup.run(async (isCurrent) => {
    const client = connection.client;
    if (!client) return;
    loadError.value = '';
    try {
      const [s, t] = await Promise.all([client.stats(), client.statsTrend(trendDays.value)]);
      if (!isCurrent()) return;
      stats.value = s;
      trend.value = t.points;
    } catch (e) {
      if (isCurrent()) loadError.value = e instanceof Error ? e.message : String(e);
    }
  });
}

async function pickDays(d: number): Promise<void> {
  const client = connection.client;
  if (!client || busyDays.value || d === trendDays.value) return;
  busyDays.value = true;
  try {
    const r: TrendResponse = await client.statsTrend(d);
    trendDays.value = d;
    trend.value = r.points;
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' });
  } finally {
    busyDays.value = false;
  }
}

/** 老服务端不回 byType/topDevices，用能力位决定要不要显示整块 */
const statsSupported = computed(() => connection.ping?.features.stats === true);
const trendSupported = computed(() => connection.ping?.features.trend === true);

const slices = computed(() => typeSlices(stats.value?.byType ?? []));
const visibleSlices = computed(() => nonEmptySlices(slices.value));
const restPercent = computed(() => remainderOf(visibleSlices.value));
const devices = computed(() => stats.value?.topDevices ?? []);
const quota = computed(() => stats.value?.quota ?? null);

/** 环形/条形图里每一段的颜色。顺序与 TYPE_ORDER 一致，改服务端要同步改这里。
 *  引用图表分类令牌，深色模式下会跟着整套主题一起换。 */
const TYPE_COLOR: Record<string, string> = {
  图片: 'var(--c-photo)',
  视频: 'var(--c-video)',
  音频: 'var(--c-audio)',
  文档: 'var(--c-doc)',
  压缩包: 'var(--c-archive)',
  其他: 'var(--c-other)',
};

const colorOf = (type: string): string => TYPE_COLOR[type] ?? 'var(--c-other)';

const trendSummary = computed(() => summarizeTrend(trend.value));
const deltaText = computed(() => describeDelta(trendSummary.value.deltaPercent));

/** 柱子的相对高度。全 0 时给一个极小的可见底座 —— 0 高度的柱子在界面上等于「没有这一天」 */
const trendMax = computed(() => trend.value.reduce((a, p) => Math.max(a, p.count), 0));
function barHeight(p: TrendPoint): string {
  if (trendMax.value <= 0) return '3%';
  const ratio = p.count / trendMax.value;
  return `${Math.max(3, Math.round(ratio * 100))}%`;
}

/** 柱子太密时只显示首尾与峰值，否则日期标签会糊成一片 */
const labelStride = computed(() => Math.max(1, Math.ceil(trend.value.length / 6)));
function showLabel(index: number): boolean {
  const n = trend.value.length;
  return index === 0 || index === n - 1 || index % labelStride.value === 0;
}

const space = computed(() => stats.value?.space ?? null);

function percentOfQuota(): number {
  const q = quota.value;
  if (!q || q.unlimited || q.usedPercent === null) return 0;
  return Math.min(100, Math.max(0, q.usedPercent));
}

const quotaTone = computed(() => {
  const p = percentOfQuota();
  if (p >= 95) return 'bad';
  if (p >= 80) return 'warn';
  return '';
});

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function openDevices(): void {
  uni.navigateTo({ url: '/pages/devices/index' });
}

/** 下钻：跳「浏览归档」页并按类型/设备筛选 */
function openBrowse(params: string): void {
  uni.navigateTo({ url: `/pages/browse/index${params}` });
}

function openType(t: string): void {
  openBrowse(`?type=${encodeURIComponent(t)}`);
}

function openDevice(id: string | null | undefined): void {
  if (!id) return;
  openBrowse(`?device=${encodeURIComponent(id)}`);
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="统计"
        :subtitle="stats ? `${formatCount(stats.files)} 个文件` : '—'"
        action="⟳"
        action-label="刷新"
        @action="load"
      />

      <view v-if="startupWaiting" class="card startup-state">
        <view class="note" style="margin: 0">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取…' }}</view>
      </view>
      <EmptyState
        v-else-if="!connection.client"
        icon="☁"
        title="还没有连上 NAS"
        desc="统计数字都来自你的 NAS，连上之后才有内容可看。"
        action-text="去连接"
        @action="openConnect"
      />

      <template v-else>
        <view v-if="loadError" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">读不到统计</view>
            <view class="d">{{ loadError }}</view>
          </view>
        </view>

        <!-- ① 硬数字 -->
        <template v-if="stats">
          <view class="metrics">
            <view class="metric">
              <text class="l">文件数</text>
              <text class="v">{{ formatCount(stats.files) }}</text>
            </view>
            <view class="metric">
              <text class="l">已占用</text>
              <text class="v">{{ formatBytes(stats.bytes) }}</text>
            </view>
            <view class="metric">
              <text class="l">剩余空间</text>
              <text class="v">{{ space?.free === null ? '—' : formatBytes(space?.free ?? 0) }}</text>
            </view>
          </view>

          <!-- ② 配额 -->
          <view class="sect">存储配额</view>
          <template v-if="quota?.unlimited">
            <view class="note">
              没有容量上限，可以一直存，直到把 NAS 的盘存满。
            </view>
          </template>
          <template v-else-if="quota">
            <view class="card pad">
              <view class="qhead">
                <text class="qused">{{ formatBytes(quota.usedBytes) }}</text>
                <text class="qof">/ {{ formatBytes(quota.limitBytes) }}</text>
                <text class="qpct" :class="quotaTone">{{ quota.usedPercent }}%</text>
              </view>
              <view class="prog" :class="quotaTone === 'bad' ? 'bad' : quotaTone === 'warn' ? 'warn' : ''">
                <view class="bar" :style="{ width: `${percentOfQuota()}%` }" />
              </view>
              <view class="note" style="margin-top: 10px">
                还剩 {{ formatBytes(quota.freeBytes ?? 0) }}。到上限后新的文件就存不进去了；
                已经备份过的内容不会额外占空间。
              </view>
            </view>
          </template>
          <view v-else class="note">服务端没有回报配额状态（可能是较旧的版本）。</view>

          <!-- ③ 类型分布 -->
          <template v-if="statsSupported">
            <view class="sect">都在存什么</view>
            <template v-if="visibleSlices.length">
              <view class="card pad">
                <!-- 一条堆叠条比环形图更省空间，也不会在小屏上把图例挤成两行 -->
                <view class="stack">
                  <view
                    v-for="s in visibleSlices"
                    :key="s.type"
                    class="stackseg"
                    :style="{ width: `${s.percent}%`, background: colorOf(s.type) }"
                  />
                </view>
                <view class="legend wrap">
                  <view v-for="s in visibleSlices" :key="s.type" class="item tap" @tap="openType(s.type)">
                    <text class="dot" :style="{ background: colorOf(s.type) }" />
                    <text>{{ s.type }} {{ s.percent }}%</text>
                    <text class="sub">· {{ formatCount(s.count) }} 个 · {{ formatBytes(s.bytes) }}</text>
                    <text class="arrow">›</text>
                  </view>
                </view>
              </view>
              <view class="note" style="margin-top: 10px">
                占比按<text class="hl">字节</text>算，不按条数——一个视频和一张照片在条数上等价，
                但那不是你想知道的「谁占满了空间」。点某一类可以看具体是哪些文件。
                <template v-if="restPercent >= 0.5">（其余 {{ restPercent }}% 是四舍五入的尾差）</template>
              </view>
            </template>
            <view v-else class="note">还没有文件，先备份一次就能看到分布了。</view>
          </template>

          <!-- ④ 趋势 -->
          <template v-if="trendSupported">
            <view class="sect">
              上传趋势
              <text class="more">近 {{ trendDays }} 天</text>
            </view>
            <view class="seg" style="margin-bottom: 12px">
              <view
                v-for="d in [7, 30, 90]"
                :key="d"
                class="item"
                :class="{ on: trendDays === d }"
                @tap="pickDays(d)"
              >
                {{ d }} 天
              </view>
            </view>

            <view class="card pad">
              <view class="bars">
                <view v-for="(p, i) in trend" :key="p.date" class="bcol">
                  <view class="btrack">
                    <view
                      class="bbar"
                      :class="{ zero: p.count === 0 }"
                      :style="{ height: barHeight(p) }"
                    />
                  </view>
                  <text class="blab">{{ showLabel(i) ? p.date.slice(5) : '' }}</text>
                </view>
              </view>
              <view class="metrics" style="margin-top: 14px">
                <view class="metric flat">
                  <text class="l">共上传</text>
                  <text class="v">{{ formatCount(trendSummary.totalCount) }}</text>
                </view>
                <view class="metric flat">
                  <text class="l">有上传的天</text>
                  <text class="v">{{ trendSummary.activeDays }} 天</text>
                </view>
                <view class="metric flat">
                  <text class="l">相比前半段</text>
                  <text class="v small">{{ deltaText }}</text>
                </view>
              </view>
              <view v-if="trendSummary.peak" class="note" style="margin-top: 12px">
                最多的一天是 {{ trendSummary.peak.date }}，传了
                {{ formatCount(trendSummary.peak.count) }} 个（{{ formatBytes(trendSummary.peak.bytes) }}）。
              </view>
              <view v-else class="note" style="margin-top: 12px">
                这段时间里还没有上传记录。
              </view>
            </view>
          </template>

          <!-- ⑤ 设备排行 -->
          <template v-if="statsSupported">
            <view class="sect">
              哪台设备传得多
              <text class="more" @tap="openDevices">设备管理</text>
            </view>
            <view v-if="devices.length" class="rows">
              <view v-for="d in devices" :key="d.deviceId ?? d.name" class="row tap" @tap="openDevice(d.deviceId)">
                <view class="main">
                  <view class="n">{{ d.name }}</view>
                  <view class="m">
                    {{ formatCount(d.count) }} 个 · {{ formatBytes(d.bytes) }}
                    <template v-if="d.platform"> · {{ d.platform }}</template>
                  </view>
                </view>
                <text class="pct">{{ stats && stats.bytes > 0 ? Math.round((d.bytes / stats.bytes) * 100) : 0 }}%</text>
              </view>
            </view>
            <view v-else class="note">
              还没有设备上传过文件。每台手机第一次上传时会自动登记。
            </view>
          </template>

          <!-- ⑥ 服务器信息 -->
          <view class="sect">
            服务器
            <text class="more" @tap="showServer = !showServer">{{ showServer ? '收起' : '展开' }}</text>
          </view>
          <template v-if="showServer">
          <view class="rows">
            <view class="kv">
              <text>可存到的目录</text>
              <text class="v mono">{{ stats.roots.map((r) => r.virtual).join(' , ') || '—' }}</text>
            </view>
            <view class="kv">
              <text>总空间</text>
              <text class="v">{{ space?.total === null ? '—' : formatBytes(space?.total ?? 0) }}</text>
            </view>
            <view class="kv">
              <text>传输中的任务</text>
              <text class="v">{{ stats.openUploads }} 个</text>
            </view>
            <view class="kv">
              <text>服务端时间</text>
              <text class="v">{{ connection.ping ? formatRelative(connection.ping.serverTime) : '—' }}</text>
            </view>
          </view>
          </template>
        </template>

        <Skeleton v-else-if="loading" :rows="4" />
      </template>
    </view>
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}

/* —— 堆叠条 —— */
.stack {
  display: flex;
  height: 16px;
  border-radius: var(--r-pill);
  overflow: hidden;
  background: var(--track);
}
.stack .stackseg {
  height: 100%;
  min-width: 2px;
}
.legend.wrap {
  flex-wrap: wrap;
  gap: 8px 16px;
}
.legend .dot {
  border-radius: var(--r-pill);
}
.legend .sub {
  color: var(--muted);
  font-size: 11px;
}
.legend .item {
  font-variant-numeric: tabular-nums;
}
.legend .item.tap {
  cursor: pointer;
}
.legend .item.tap:active {
  opacity: 0.6;
}
.legend .arrow {
  margin-left: auto;
  color: var(--muted);
  font-size: 13px;
}

/* —— 配额 —— */
.qhead {
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.qused {
  font-size: 19px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.qof {
  font-size: 12px;
  color: var(--muted);
}
.qpct {
  margin-left: auto;
  font-size: 13px;
  color: var(--sub);
  font-variant-numeric: tabular-nums;
}
.qpct.warn {
  color: var(--warn);
}
.qpct.bad {
  color: var(--danger);
}
.prog.warn .bar {
  background: var(--warn);
}
.prog.bad .bar {
  background: var(--danger);
}

/* —— 柱状趋势 —— */
.bars {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 110px;
}
.bcol {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
}
.btrack {
  flex: 1;
  display: flex;
  align-items: flex-end;
}
.bbar {
  width: 100%;
  border-radius: 4px 4px 2px 2px;
  background: linear-gradient(180deg, var(--primary-line), var(--primary));
  transition: height 0.3s;
}
/* 没上传的那天画一条极淡的底座。完全不画的话，日期轴会看起来「缺了几格」 */
.bbar.zero {
  background: var(--track);
}
.blab {
  display: block;
  height: 14px;
  line-height: 14px;
  font-size: 9px;
  color: var(--muted);
  text-align: center;
  white-space: nowrap;
}

.metric.flat {
  background: var(--glass-2);
  padding: 10px;
}
.metric .v.small {
  font-size: 13px;
  line-height: 1.5;
}
.pct {
  flex: none;
  font-size: 13px;
  color: var(--sub);
  font-variant-numeric: tabular-nums;
}
.sub {
  color: var(--muted);
}
</style>
