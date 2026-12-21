<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { OpsApi, type OpsAlert, type OpsHealth, type OpsMemberUsage, type OpsUsage, type OpsWeeklyReport } from '../../api/ops';

const connection = useConnectionStore();
const session = useSessionStore();
const health = ref<OpsHealth | null>(null);
const usage = ref<OpsUsage | null>(null);
const report = ref<OpsWeeklyReport | null>(null);
const snapshots = ref<unknown>(null);
const error = ref('');
const loading = ref(false);
const hasAdmin = computed(() => Boolean(session.session?.token && connection.activeUrl));
const alerts = computed<OpsAlert[]>(() => health.value?.alerts ?? []);
const members = computed<OpsMemberUsage[]>(() => usage.value?.members ?? []);

function api(): OpsApi | null {
  const token = session.session?.token;
  return token && connection.activeUrl ? new OpsApi(connection.activeUrl, connection.httpAdapter(), token) : null;
}
function formatBytes(v: number | null | undefined): string {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(1)} TB`;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
function barWidth(m: OpsMemberUsage): string {
  return `${Math.min(100, Math.max(0, Number(m.usedPercent ?? 0)))}%`;
}
function alertClass(severity: string): string {
  return severity === 'critical' ? 'sev critical' : severity === 'warn' ? 'sev warn' : 'sev info';
}
async function load(): Promise<void> {
  const client = api();
  if (!client) { error.value = '请先进入管理员模式并连接 NAS'; return; }
  loading.value = true; error.value = '';
  try {
    const result = await Promise.allSettled([client.health(), client.usage(), client.weeklyReport(), client.snapshots()]);
    const [h, u, r, s] = result;
    if (h.status === 'fulfilled') health.value = h.value;
    if (u.status === 'fulfilled') usage.value = u.value;
    if (r.status === 'fulfilled') report.value = r.value;
    if (s.status === 'fulfilled') snapshots.value = s.value;
    const failed = result.find((x) => x.status === 'rejected');
    if (failed && failed.status === 'rejected') error.value = failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
  } finally { loading.value = false; }
}
function openBackup(): void { uni.navigateTo({ url: '/pages/auto-backup/index' }); }
onShow(() => { void load(); });
</script>
<template>
  <view class="page"><view class="body"><AppHeader title="运维看板" subtitle="NAS 服务状态与运行报告" action="⟳" action-label="刷新" @action="load" />
    <view v-if="!hasAdmin" class="card"><view class="title">需要管理员会话</view><view class="note">请在设置页切换管理员后再查看运维数据。</view></view>
    <view v-if="error" class="banner err"><text>{{ error }}</text></view>
    <view class="metrics">
      <view class="metric"><text class="l">服务</text><text class="v">{{ health?.status || (health?.ok ? '正常' : health ? '异常' : '—') }}</text></view>
      <view class="metric"><text class="l">文件数</text><text class="v">{{ usage?.files ?? '—' }}</text></view>
      <view class="metric"><text class="l">已用空间</text><text class="v">{{ usage?.bytes != null ? formatBytes(usage.bytes) : '—' }}</text></view>
    </view>
    <view class="card">
      <view class="title">健康检查</view>
      <view v-if="health" class="rows">
        <view><text>版本</text><text>{{ health.version }}</text></view>
        <view><text>运行时长</text><text>{{ Math.round(health.uptimeSec / 3600) }} 小时</text></view>
        <view><text>服务时间</text><text>{{ new Date(health.serverTime).toLocaleString() }}</text></view>
        <view><text>磁盘</text><text>{{ health.disk?.usedPercent != null ? `${health.disk.usedPercent}%` : '—' }}</text></view>
        <view><text>开放上传任务</text><text>{{ usage?.uploads?.open ?? '—' }}</text></view>
        <view><text>回收站</text><text>{{ usage?.trash?.count ?? '—' }} 项 / {{ formatBytes(usage?.trash?.bytes) }}</text></view>
      </view>
      <view v-else class="note">{{ loading ? '读取中…' : '暂无数据' }}</view>
    </view>
    <view class="card">
      <view class="title">提醒（{{ alerts.length }}）</view>
      <view v-if="!alerts.length" class="note">暂无提醒</view>
      <view v-for="a in alerts" :key="a.code" class="alertrow"><text :class="alertClass(a.severity)">{{ a.severity }}</text><text class="amsg">{{ a.message }}</text></view>
    </view>
    <view class="card">
      <view class="title">成员空间</view>
      <view v-if="!members.length" class="note">暂无成员数据</view>
      <view v-for="m in members" :key="m.id" class="mrow">
        <view class="mhead"><text class="mname">{{ m.name }}</text><text class="mnum">{{ formatBytes(m.usedBytes) }}<text v-if="m.quotaConfigured"> / {{ formatBytes(m.quotaBytes) }} · {{ m.usedPercent }}%</text><text v-else> · 未设配额</text></text></view>
        <view v-if="m.quotaConfigured" class="bar"><view class="fill" :class="{ over: m.overQuota }" :style="{ width: barWidth(m) }"></view></view>
        <view class="msub">已归档 {{ formatBytes(m.fileBytes) }} · 上传中 {{ formatBytes(m.tempBytes) }} · 回收站 {{ formatBytes(m.trashBytes) }}</view>
      </view>
    </view>
    <view class="card">
      <view class="title">近 7 天周报</view>
      <view v-if="report?.stats" class="rows">
        <view><text>新增文件</text><text>{{ report.stats.count }} 个</text></view>
        <view><text>新增流量</text><text>{{ formatBytes(report.stats.bytes) }}</text></view>
        <view><text>上周新增</text><text>{{ report.stats.prevCount }} 个 / {{ formatBytes(report.stats.prevBytes) }}</text></view>
        <view><text>环比</text><text>{{ report.stats.countGrowthPct == null ? '—' : `${report.stats.countGrowthPct}%` }}</text></view>
        <view><text>审计事件</text><text>{{ report.audit?.count ?? 0 }} 条</text></view>
      </view>
      <view v-else class="note">{{ loading ? '读取中…' : '暂无数据' }}</view>
    </view>
    <view class="card"><view class="title">快照与周报</view><view class="note">快照：{{ snapshots ? '已读取' : '暂无数据' }}</view><view class="note">周报：{{ report ? '已读取' : '暂无数据' }}</view></view>
    <view class="entry" role="button" @tap="openBackup"><view><view class="en">自动备份设置</view><view class="hint">配置根目录、策略并查看备份运行记录</view></view><text>›</text></view>
  </view></view>
</template>
<style scoped>
.page{min-height:100vh;background:var(--c-bg,#f5f6fa)}.body{padding:24rpx}.card,.entry{background:var(--c-card,#fff);border-radius:20rpx;padding:28rpx;margin-bottom:20rpx}.title{font-size:34rpx;font-weight:700;margin-bottom:18rpx}.note,.hint{color:#73798a;font-size:26rpx}.banner{padding:20rpx;border-radius:14rpx;margin-bottom:20rpx}.err{background:#fff0f0;color:#b42318}.metrics{display:flex;gap:16rpx;margin-bottom:20rpx}.metric{flex:1;background:#fff;border-radius:18rpx;padding:22rpx}.metric .l{display:block;color:#73798a;font-size:24rpx}.metric .v{display:block;font-size:34rpx;font-weight:700;margin-top:8rpx}.rows>view{display:flex;justify-content:space-between;padding:12rpx 0;color:#73798a}.rows text{color:#202332}.entry{display:flex;justify-content:space-between;align-items:center}.en{font-size:30rpx;font-weight:600}.alertrow{display:flex;gap:12rpx;padding:10rpx 0;align-items:flex-start}.sev{font-size:22rpx;border-radius:8rpx;padding:2rpx 10rpx;color:#fff}.critical{background:#d92d20}.warn{background:#dc6803}.info{background:#667085}.amsg{flex:1;font-size:28rpx}.mrow{padding:16rpx 0;border-top:1rpx solid #eef0f4}.mhead{display:flex;justify-content:space-between}.mname{font-weight:600}.mnum{color:#475467}.bar{height:12rpx;background:#eef0f4;border-radius:8rpx;margin:8rpx 0;overflow:hidden}.fill{height:12rpx;background:#2e90fa;border-radius:8rpx}.fill.over{background:#d92d20}.msub{color:#98a2b3;font-size:22rpx}
</style>
