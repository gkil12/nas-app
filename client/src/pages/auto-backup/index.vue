<script setup lang="ts">
import { computed, ref } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { AutoBackupApi, type AutoBackupConfig, type BackupRuns } from '../../api/autoBackup';
import { AUTO_BACKUP_COOLDOWN_MS, evaluateBackupWindow, type AutoBackupContext } from '../../core/autoBackupGuard';

const AUTO_BACKUP_POLL_MS = 15_000;

const connection = useConnectionStore(); const session = useSessionStore();
const config = ref<AutoBackupConfig | null>(null); const runs = ref<BackupRuns | null>(null);
const root = ref(''); const targetDir = ref(''); const includeImages = ref(true); const includeVideos = ref(true);
const loading = ref(false); const saving = ref(false); const error = ref(''); const checkResult = ref<unknown>(null);
const autoState = ref('自动触发：未评估'); const autoEligible = ref(false);
let autoTimer: ReturnType<typeof setInterval> | null = null; let autoEvaluating = false;
const hasAdmin = computed(() => Boolean(session.session?.token && connection.activeUrl));
function api(): AutoBackupApi | null { const token = session.session?.token; return token && connection.activeUrl ? new AutoBackupApi(connection.activeUrl, connection.httpAdapter(), token) : null; }
async function load(): Promise<void> { const client = api(); if (!client) { error.value = '请先进入管理员模式并连接 NAS'; return; } loading.value = true; error.value = ''; try { const [c,r] = await Promise.all([client.config(),client.runs()]); config.value=c; runs.value=r; root.value=String(c.root ?? c.targetDir ?? ''); targetDir.value=c.targetDir; includeImages.value=c.includeImages; includeVideos.value=c.includeVideos; } catch(e) { error.value=e instanceof Error?e.message:String(e); } finally { loading.value=false; } }
async function save(): Promise<void> { const client=api(); if(!client||!config.value)return; saving.value=true;error.value=''; try { config.value=await client.saveConfig({ ...config.value, root: root.value, targetDir: targetDir.value, includeImages: includeImages.value, includeVideos: includeVideos.value }); uni.showToast({title:'已保存',icon:'none'}); } catch(e){error.value=e instanceof Error?e.message:String(e);} finally{saving.value=false;} }
async function check(): Promise<void> { const client=api(); if(!client)return; try { checkResult.value=await client.check([]); uni.showToast({title:'检查完成',icon:'none'}); await load(); } catch(e){error.value=e instanceof Error?e.message:String(e);} }
function show(value: unknown): string { return typeof value==='string'?value:JSON.stringify(value); }

function autoReasonText(reason: string): string {
  switch (reason) {
    case 'eligible': return '条件满足';
    case 'disabled': return '自动备份未开启';
    case 'no_wifi': return '等待 Wi-Fi 连接';
    case 'wifi_not_allowed': return '当前 Wi-Fi 不在允许列表';
    case 'wifi_unknown': return '无法确认当前 Wi-Fi 名称';
    case 'not_charging': return '等待设备充电';
    case 'out_of_window': return '不在自动备份时段';
    default: return `未知原因（${reason}）`;
  }
}

function readNetworkType(): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      if (typeof uni.getNetworkType !== 'function') { resolve(undefined); return; }
      uni.getNetworkType({ success: (res) => resolve(res.networkType), fail: () => resolve(undefined) });
    } catch { resolve(undefined); }
  });
}

function readWifiName(): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    try {
      if (typeof uni.getConnectedWifi !== 'function') { resolve(undefined); return; }
      uni.getConnectedWifi({ success: (res) => resolve(res.wifi?.SSID ?? null), fail: () => resolve(null) });
    } catch { resolve(null); }
  });
}

function readCharging(): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    try {
      if (typeof uni.getBatteryInfo !== 'function') { resolve(undefined); return; }
      uni.getBatteryInfo({ success: (res) => resolve(res.isCharging === true), fail: () => resolve(undefined) });
    } catch { resolve(undefined); }
  });
}

async function readAutoContext(): Promise<AutoBackupContext> {
  const networkType = await readNetworkType();
  const wifiName = networkType === 'wifi' ? await readWifiName() : undefined;
  const charging = await readCharging();
  return { now: Date.now(), networkType, wifiName, charging };
}

async function refreshEligibility(): Promise<void> {
  if (autoEvaluating || !config.value) return;
  autoEvaluating = true;
  try {
    const context = await readAutoContext();
    const local = evaluateBackupWindow(config.value, context);
    autoEligible.value = local.ok;
    if (!local.ok) { autoState.value = `自动触发：${autoReasonText(local.reason)}`; return; }
    const client = api();
    if (!client) { autoState.value = '自动触发：条件满足，等待连接 NAS'; return; }
    const remote = await client.eligible(context);
    autoEligible.value = remote.evaluation.ok;
    if (!remote.evaluation.ok) { autoState.value = `自动触发：${autoReasonText(remote.evaluation.reason)}`; return; }
    const lastRunAt = config.value.lastRunAt;
    if (typeof lastRunAt === 'number' && lastRunAt > 0 && Date.now() - lastRunAt < AUTO_BACKUP_COOLDOWN_MS) {
      autoState.value = '自动触发：条件满足，距上次运行不足 15 分钟，稍后再试';
      return;
    }
    autoState.value = '自动触发：条件满足，等待系统相册扫描';
  } catch (e) {
    autoEligible.value = false;
    autoState.value = `自动触发：评估失败，${e instanceof Error ? e.message : String(e)}`;
  } finally {
    autoEvaluating = false;
  }
}

function stopAutoTimer(): void { if (autoTimer !== null) { clearInterval(autoTimer); autoTimer = null; } }
function startAutoTimer(): void { stopAutoTimer(); autoTimer = setInterval(() => { void refreshEligibility(); }, AUTO_BACKUP_POLL_MS); }

onShow(() => { void (async () => { await load(); await refreshEligibility(); })(); startAutoTimer(); });
onHide(stopAutoTimer);
onUnload(stopAutoTimer);
</script>
<template>
  <view class="page"><view class="body"><AppHeader title="自动备份" subtitle="配置策略、立即检查并查看运行记录" action="⟳" action-label="刷新" @action="load" />
    <view v-if="!hasAdmin" class="card">请先进入管理员模式并连接 NAS</view><view v-if="error" class="banner">{{ error }}</view>
    <view class="card"><view class="title">备份配置</view><view v-if="loading" class="note">正在读取…</view><template v-else-if="config"><view class="field"><text>备份根目录</text><input v-model="root" placeholder="/backup" /></view><view class="field"><text>目标目录</text><input v-model="targetDir" placeholder="目录路径" /></view><view class="switch" @tap="includeImages=!includeImages">包含图片 <text>{{ includeImages?'开启':'关闭' }}</text></view><view class="switch" @tap="includeVideos=!includeVideos">包含视频 <text>{{ includeVideos?'开启':'关闭' }}</text></view><view class="switch" @tap="config!.enabled=!config!.enabled">自动备份 <text>{{ config.enabled?'开启':'关闭' }}</text></view><view class="switch" @tap="config!.requireWifi=!config!.requireWifi">要求 Wi-Fi <text>{{ config.requireWifi?'开启':'关闭' }}</text></view><view class="switch" @tap="config!.requireCharging=!config!.requireCharging">要求充电 <text>{{ config.requireCharging?'开启':'关闭' }}</text></view><button :disabled="saving" @tap="save">{{ saving?'保存中…':'保存配置' }}</button><button @tap="check">立即检查备份</button></template><view v-else class="note">暂无配置</view></view>
    <view v-if="checkResult" class="card"><view class="title">最近检查结果</view><view class="note">{{ show(checkResult) }}</view></view>
    <view class="card"><view class="title">自动触发状态</view><view class="note">{{ autoState }}</view><view class="note">每 15 秒按当前网络与充电状态重新评估一次{{ autoEligible ? '；当前条件满足' : '' }}</view></view>
    <view class="card"><view class="title">运行记录与报告</view><view v-if="runs?.runs?.length"><view v-for="(run,i) in runs.runs" :key="i" class="run">{{ show(run) }}</view></view><view v-else class="note">暂无运行记录</view><view v-if="runs?.devices?.length" class="note">设备：{{ show(runs.devices) }}</view></view>
  </view></view>
</template>
<style scoped>
.page{min-height:100vh;background:var(--c-bg,#f5f6fa)}.body{padding:24rpx}.card{background:var(--c-card,#fff);border-radius:20rpx;padding:28rpx;margin-bottom:20rpx}.title{font-size:34rpx;font-weight:700;margin-bottom:18rpx}.note{color:#73798a;font-size:26rpx}.field{display:flex;align-items:center;justify-content:space-between;padding:18rpx 0;border-bottom:1px solid #eee}.field text{width:32%;font-size:27rpx}.field input{flex:1;text-align:right;font-size:27rpx}.switch{padding:20rpx 0;display:flex;justify-content:space-between;font-size:28rpx}.switch text{color:#5558cb}button{margin-top:16rpx}.banner{background:#fff0f0;color:#b42318;padding:20rpx;border-radius:14rpx;margin-bottom:20rpx}.run{padding:16rpx 0;border-bottom:1px solid #eee;word-break:break-all;font-size:24rpx}
</style>
