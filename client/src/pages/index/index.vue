<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import TaskPreview from '../../components/TaskPreview.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { CONTENT_PATH } from '../../shared/routes';
import { startupGate } from '../../core/ready';
import { useGuestInboxStore } from '../../stores/guestInbox';
import { loadOnboarded } from '../../platform/storage';
import { entryLabel, shouldOfferOnboarding } from '../../shared/onboard';
import {
  formatBytes,
  formatCount,
  formatEta,
  formatRelative,
  formatSpeed,
} from '../../shared/human';
import type { StatsResponse } from '../../api/types';
import type { TaskItem } from '../../core/queue';

// 成员查看本机传输记录，管理员另有空间统计和管理入口。
const connection = useConnectionStore();
const session = useSessionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();
const guestInbox = useGuestInboxStore();

const serverStats = ref<StatsResponse | null>(null);
const photoConfigured = ref<boolean | null>(null);
const statsError = ref('');
/** 首次引导走完了没有。只决定「第一次用」那句入口，不影响任何连接逻辑 */
const onboarded = ref(loadOnboarded());
const offerOnboarding = computed(() => shouldOfferOnboarding({ hasProfile: settings.hasProfile }));
let refreshActive = false;
let refreshVersion = 0;
let visible = false;
let retryAfterStartup: (() => void) | null = null;

onShow(() => {
  visible = true;
  onboarded.value = loadOnboarded();
  void refresh();
});
function cancelRefresh(): void {
  refreshVersion++;
  refreshActive = false;
  retryAfterStartup?.();
  retryAfterStartup = null;
}
function leavePage(): void {
  visible = false;
  cancelRefresh();
}
onHide(leavePage);
onUnload(leavePage);
watch(() => session.authClient, () => {
  if (!startupGate.isOpen) return;
  cancelRefresh();
  serverStats.value = null;
  photoConfigured.value = null;
  if (visible) void refresh();
});

async function refresh(): Promise<void> {
  if (refreshActive) return;
  refreshActive = true;
  const mine = ++refreshVersion;
  retryAfterStartup?.();
  retryAfterStartup = null;
  // 冷启动先等启动序列（见 `core/ready.ts`）。不等的话这一眼读到的 null 会被当成
  // 终审：概览上的统计永远是空的，而它其实只是还没连上。
  // 等待期间模板显示 `—` 与「读取 NAS 统计」—— 那本来就是待读状态，不用另设一屏。
  try {
    const ready = await startupGate.wait();
    if (mine !== refreshVersion) return;
    if (ready === 'timeout' && !startupGate.isOpen) {
      statsError.value = '正在连接 NAS，请稍候…';
      retryAfterStartup = startupGate.onOpen(() => {
        retryAfterStartup = null;
        void refresh();
      });
      return;
    }

    const client = session.authClient;
    if (!client) return;
    statsError.value = '';
    try {
      const nextStats = await client.stats();
      if (mine === refreshVersion) serverStats.value = nextStats;
    } catch (e) {
      // 归档统计拿不到时不静默：概览下半段会缺一块，得说清为什么
      if (mine === refreshVersion) {
        serverStats.value = null;
        statsError.value = e instanceof Error ? e.message : String(e);
      }
    }
    if (mine !== refreshVersion) return;
    try {
      const nextPhoto = (await client.photoStatus()).configured;
      if (mine === refreshVersion) photoConfigured.value = nextPhoto;
    } catch {
      if (mine === refreshVersion) photoConfigured.value = null;
    }
    if (mine !== refreshVersion) return;
    if (guestInbox.isAdmin) await guestInbox.load().catch(() => undefined);
    await tasks.commit();
  } finally {
    if (mine === refreshVersion) refreshActive = false;
  }
}

const archived = computed(() => serverStats.value);
const s = computed(() => tasks.stats);
const guestOpenCount = computed(() => guestInbox.collections.filter((item) => item.status === 'open').length);

const pendingLabel = computed(() => {
  const { pending, running, failed } = s.value;
  return [running && `${running} 个传输中`, pending && `${pending} 个待传`, failed && `${failed} 个失败`]
    .filter(Boolean).join(' · ') || '全部完成';
});

const overallLabel = computed(() => {
  if (s.value.bytesTotal === 0) return '暂无任务';
  return `${formatBytes(s.value.bytesDone)} / ${formatBytes(s.value.bytesTotal)}`;
});

const speedLabel = computed(() => formatSpeed(tasks.totalSpeed));
const etaLabel = computed(() => {
  const sec = tasks.etaSeconds;
  return sec > 0 ? formatEta(s.value.bytesTotal - s.value.bytesDone, tasks.totalSpeed) : '—';
});

const recent = computed(() => tasks.recentTasks);

const hasWork = computed(() => s.value.pending + s.value.running > 0);
const allBackedUp = computed(() => !hasWork.value && !s.value.failed && !s.value.canceled && s.value.done + s.value.skipped > 0);
const transferTitle = computed(() => {
  const { failed, done, skipped, canceled } = s.value;
  if (hasWork.value) return tasks.active ? '正在备份' : '备份已暂停';
  if (failed) return `${failed} 项失败`;
  if (canceled) return `已取消 ${canceled} 项`;
  return done + skipped ? '备份完成' : '准备就绪';
});
const transferSummary = computed(() => {
  const { done, skipped, pending, running, failed, canceled } = s.value;
  if (hasWork.value) return `${running} 项传输中 · ${pending} 项待传`;
  if (failed) return '在队列中查看原因和重试';
  if (canceled) return `已完成 ${done} 项 · 跳过 ${skipped} 项`;
  if (skipped) return `已备份 ${done} 项 · 跳过 ${skipped} 项`;
  return done ? `${formatCount(done)} 项 · ${formatBytes(s.value.bytesDone)}` : '选择本机照片和文件开始备份';
});

function resultLabel(t: TaskItem): string {
  if (t.state === 'failed') return '失败';
  if (t.state === 'canceled') return '已取消';
  if (t.state === 'skipped') return t.outcome?.kind === 'dedup' ? '已去重' : '已跳过';
  return '完成';
}

function openQueue(): void {
  uni.navigateTo({ url: '/pages/queue/index' });
}

/**
 * 「去备份」的唯一落点，**按模式分流**（方案 7.1 第 1/2 行）。
 *
 * 副模式绝不能进相册页：那一页里有 4 个来源开关和各自的落点选择器，
 * 是管理员的东西。家人顺着首页那个按钮走进去，会看到一屏「规则 / 模板 / 变量」，
 * 而他只是想把这批照片存下去 —— 于是要么不敢动，要么动了别人的配置。
 */
function openContent(): void {
  uni.switchTab({ url: CONTENT_PATH });
}

function openNasPhotos(): void {
  uni.switchTab({ url: '/pages/nas-gallery/index' });
}

function openGuestInbox(): void {
  uni.navigateTo({ url: '/pages/guest-inbox/index' });
}

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function openOnboard(): void {
  uni.navigateTo({ url: '/pages/onboard/index' });
}

function openDetail(id: string): void {
  uni.navigateTo({ url: `/pages/detail/index?id=${encodeURIComponent(id)}` });
}

</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        :title="session.isAdmin ? 'NAS 管理' : '传输'"
        :action="connection.online ? '⟳' : settings.hasProfile ? '连接' : ''"
        :action-label="connection.online ? '刷新' : '连接 NAS'"
        @action="connection.online ? refresh() : openConnect()"
      >
        <template #tools>
          <view v-if="connection.online" class="online-label"><view class="online-dot" />{{ connection.modeLabel }}</view>
        </template>
      </AppHeader>

      <!-- ———————————————— 副模式：「备份」页 ————————————————
           家人打开这一页只回答两个问题：**连上了吗**、**传完了吗**。
           三步引导（第二步是「挑落点」）、落点路径、「存储卷剩余 / 未合并任务」
           都不在这里 —— 前者是管理员要走的流程，后者是运维参数（方案 7.1 第 1/10 行）。 -->
      <template v-if="!session.isAdmin">
        <template v-if="connection.online">
          <view class="transfer-overview" :class="{ failed: s.failed && !hasWork, complete: allBackedUp }" role="button" :aria-label="`${transferTitle}，${transferSummary}，查看传输队列`" @tap="openQueue">
            <view class="transfer-main">
              <view class="transfer-copy">
                <view class="transfer-value" aria-live="polite">{{ transferTitle }}</view>
                <view class="transfer-summary">{{ transferSummary }}</view>
                <view class="queue-link">查看队列<view class="chevron" /></view>
              </view>
              <view v-if="hasWork || allBackedUp" class="meter" :style="{ '--amount': `${allBackedUp ? 100 : tasks.overallPercent}%` }" aria-hidden="true">
                <view class="meter-core"><view v-if="allBackedUp" class="meter-check" /><text v-else>{{ tasks.overallPercent }}%</text></view>
              </view>
              <image v-else class="transfer-art" src="/static/art/prints.svg" mode="aspectFit" aria-hidden="true" />
            </view>
            <view v-if="hasWork" class="transfer-progress">
              <view class="progress-head"><text>{{ overallLabel }}</text></view>
              <view v-if="tasks.totalSpeed > 0 || s.failed" class="progress-meta">
                <text v-if="tasks.totalSpeed > 0">{{ speedLabel }} · 剩 {{ etaLabel }}</text>
                <text v-if="s.failed" class="failed-label">失败 {{ s.failed }} 项</text>
              </view>
            </view>
          </view>
          <button class="btn backup-cta" @tap="openContent"><view class="plus" aria-hidden="true" />新建备份</button>
        </template>
        <template v-else>
          <view class="welcome-card">
            <view class="welcome-top">
              <view class="connection-chip"><view class="connection-dot"/>{{ settings.hasProfile ? '暂时未连接' : '尚未加入家庭' }}</view>
              <image class="welcome-art" src="/static/art/device.svg" mode="aspectFit" aria-hidden="true" />
            </view>
            <view class="welcome-copy">
              <text class="welcome-title">{{ settings.hasProfile ? '重新连接家庭 NAS' : '把回忆，安心存进家里' }}</text>
              <text class="welcome-desc">{{ settings.hasProfile ? '检查手机网络和 NAS 电源，再打开连接设置确认地址。' : '加入家庭 NAS，备份手机里的照片、视频和文件。' }}</text>
            </view>
          </view>

          <view class="join-action" role="button" @tap="openConnect">
            <text>{{ settings.hasProfile ? '打开连接设置' : '扫码加入家庭' }}</text>
            <view class="chevron" />
          </view>

          <!-- 首次引导入口：只在「没档案 + 没走过引导」时出现，
               走完就变成「继续设置」，不会消失到让人找不着 -->
          <text v-if="offerOnboarding" class="onboard-link" @tap="openOnboard">{{ entryLabel(onboarded) }}</text>

          <view v-if="!settings.hasProfile" class="steps-card">
            <text class="steps-title">开始使用，只需两步</text>
            <view class="step-row"><view class="step-index">1</view><view class="step-copy"><text>获取邀请码</text><text>请家庭管理员生成一次性邀请码</text></view></view>
            <view class="step-divider"/>
            <view class="step-row" @tap="openConnect"><view class="step-index">2</view><view class="step-copy"><text>扫码加入家庭</text><text>连接后即可浏览并备份</text></view><text class="step-arrow">›</text></view>
          </view>
        </template>

        <!-- 存放位置还没准备好：提前说，别等按下去才报错。
             条件是「连上了 且 没分配」—— 未连接时也说这句，会把「没连上」
             误导成「管理员没给我分配」，家人于是去催管理员，而问题在自己手机上。 -->
        <view v-if="connection.online && !session.storageReady" class="note warn">
          <text class="hl">管理员还没给你分配存放位置</text>
          <text class="sub">等他在「成员 → 存储文件夹」里点一次「创建并分配」，你就可以备份了。</text>
        </view>

        <view v-if="!connection.online && (hasWork || s.failed)" class="row tap" @tap="openQueue">
          <text class="grow">{{ pendingLabel }}</text><text class="more">查看队列 ›</text>
        </view>

        <!-- 已存到 NAS 上的总量。只给这一个数字：「存储卷剩余」「未合并的上传任务」
             是管理员排障用的，对家人只是噪声（方案 7.1 第 10 行） -->
        <view v-if="archived && connection.online" class="archive-row" role="button" @tap="openNasPhotos">
          <view class="archive-icon"><image class="action-symbol" src="/static/nav/server.svg" aria-hidden="true" /></view>
          <view class="archive-info">
            <text class="archive-title">家庭 NAS</text>
            <text class="archive-count">{{ formatCount(archived.files) }} 个文件 · {{ formatBytes(archived.bytes) }}</text>
          </view>
          <text>云相册</text><view class="chevron" />
        </view>
      </template>

      <!-- ———————————————— 主模式：管理台概览 ———————————————— -->
      <!-- 条件写成与副模式块**互补**（`isAdmin` / `!isAdmin`），而不是靠
           `v-else` 去接：中间隔着注释与后续可能插入的块，`v-else` 一旦断了链，
           结果是两套界面同时渲染，而不是报错。 -->
      <!-- 上手引导：连接 → 挑落点 → 备份。前两步没走完就显示 -->
      <template v-if="session.isAdmin">
        <view class="dashboard-stats">
          <view class="dash-stat">
            <text class="dash-label">已归档文件</text>
            <text class="dash-number">{{ serverStats ? formatCount(serverStats.files) : '—' }}</text>
            <text class="dash-note">{{ serverStats ? formatBytes(serverStats.bytes) : !connection.online ? '等待连接' : statsError ? '暂不可用' : '正在读取' }}</text>
          </view>
          <view class="dash-stat">
            <text class="dash-label">卷剩余空间</text>
            <text class="dash-number">{{ serverStats?.space.free != null ? formatBytes(serverStats.space.free) : '—' }}</text>
            <text class="dash-note">{{ serverStats?.space.free != null ? '当前可用' : !connection.online ? '等待连接' : serverStats || statsError ? '暂不可用' : '正在读取' }}</text>
          </view>
        </view>

        <view v-if="statsError" class="inline-error">{{ statsError }}</view>

        <view class="section-title">常用功能</view>
        <view class="quick-grid">
          <view class="quick-card backup-card" @tap="openContent">
            <view class="quick-icon"><image class="action-symbol" src="/static/nav/content.svg" /></view><text class="quick-title">手机备份</text><text class="quick-sub">选择要备份的照片和文件</text>
          </view>
          <view class="quick-card" @tap="openNasPhotos">
            <view class="quick-icon photo-icon"><image class="action-symbol" src="/static/nav/media.svg" /></view><text class="quick-title">NAS 照片</text><text class="quick-sub">{{ photoConfigured === false ? '照片服务未启用' : '浏览已归档照片' }}</text>
          </view>
          <view class="quick-card" @tap="openGuestInbox">
            <view class="quick-icon inbox-icon"><image class="action-symbol" src="/static/nav/guest-inbox.svg" /></view><text class="quick-title">访客收件</text><text class="quick-sub">{{ guestInbox.isAdmin ? `${guestOpenCount} 个开放邀请` : '创建和管理分享链接' }}</text>
          </view>
        </view>

        <view v-if="s.pending + s.running + s.failed > 0" class="section-title section-spaced">备份进度 <text class="section-link" @tap="openQueue">查看全部</text></view>
        <view v-if="s.pending + s.running + s.failed > 0" class="progress-card">
          <view class="progress-head"><text>{{ pendingLabel }}</text><text>{{ tasks.overallPercent }}%</text></view>
          <ProgressBar :percent="tasks.overallPercent" :ok="tasks.overallPercent >= 100 && !s.failed" />
          <view class="progress-meta"><text>{{ overallLabel }}</text><text v-if="s.running > 0">{{ speedLabel }} · 剩 {{ etaLabel }}</text></view>
        </view>

      </template>
      <template v-if="recent.length">
          <view class="section-title section-spaced">最近备份 <text class="section-link" @tap="openQueue">全部记录</text></view>
          <view class="recent-list">
            <view v-for="task in recent" :key="task.id" class="recent-row" role="button" @tap="openDetail(task.id)">
              <TaskPreview :file="task.file" />
              <view class="recent-main"><text class="recent-name">{{ task.file.name }}</text><text class="recent-sub">{{ formatBytes(task.total) }} · {{ formatRelative(task.finishedAt ?? 0) }}</text></view>
              <view class="recent-status" :class="task.state"><view v-if="task.state === 'done'" class="check" />{{ resultLabel(task) }}</view>
            </view>
          </view>
      </template>
    </view>

    <TabBar current="index" />
  </view>
</template>

<style scoped>
/* ── v4 明亮版：成员/管理台共用同一套靛蓝·薄荷·暖桃的轻玻璃语言 ── */
.online-label {
  display: flex; align-items: center; gap: 7px; margin-right: 6px; padding: 7px 11px;
  border-radius: var(--r-pill); background: rgba(79, 209, 176, .14); color: #12755f;
  font-size: 12px; font-weight: 700;
}
.online-dot { width: 6px; height: 6px; border-radius: 50%; background: #35c7a2; box-shadow: 0 0 0 3px rgba(79, 209, 176, .22); }
.transfer-overview {
  --aura: rgba(232, 233, 255, .92); position: relative; overflow: hidden;
  padding: 22px 20px; border-radius: 25px;
  background:
    radial-gradient(ellipse 70% 90% at 96% 8%, var(--aura) 0%, transparent 72%),
    linear-gradient(123deg, var(--surface-warm), var(--tint) 45%, var(--surface-cool));
  border: 1px solid rgba(255, 255, 255, .9);
  box-shadow: 0 18px 30px -24px rgba(83, 73, 168, .55);
}
.transfer-overview.complete { --aura: rgba(225, 247, 241, .95); }
.transfer-overview.failed { --aura: rgba(255, 233, 230, .95); }
.meter { flex: none; display: grid; place-items: center; width: 94px; height: 94px; border-radius: 50%; color: var(--primary); background: var(--track); background: conic-gradient(currentColor var(--amount), var(--track) 0); box-shadow: 0 0 0 6px rgba(255, 255, 255, .72), 0 10px 22px -14px rgba(83, 73, 168, .5); transition: background .35s ease; }
.meter-core { display: grid; place-items: center; width: 78px; height: 78px; border-radius: 50%; background: var(--paper); font-size: 20px; font-weight: 800; color: var(--text); font-variant-numeric: tabular-nums; }
.complete .meter { color: var(--st-done); background: linear-gradient(135deg, #60e4bd, #12876f); }
.meter-check { width: 26px; height: 13px; border: solid currentColor; border-width: 0 0 4px 4px; transform: translateY(-3px) rotate(-45deg); }
.transfer-overview:active, .archive-row:active { opacity: .78; }
.transfer-main { display: flex; justify-content: space-between; gap: 6px; align-items: center; }
.transfer-copy { flex: 1; min-width: 0; }
.transfer-art { flex: none; width: 41%; height: 118px; }
.transfer-value { font-size: 26px; font-weight: 800; line-height: 1.3; letter-spacing: -.3px; color: var(--text); font-variant-numeric: tabular-nums; }
.transfer-summary { font-size: 13px; color: var(--sub); margin-top: 5px; overflow-wrap: anywhere; }
.queue-link { display: inline-flex; align-items: center; gap: 6px; margin-top: 18px; padding: 7px 12px 7px 13px; border-radius: var(--r-pill); background: rgba(255, 255, 255, .72); font-size: 13px; font-weight: 700; color: var(--primary-dark); }
.complete .queue-link { color: var(--st-done); }
.failed .queue-link, .failed-label { color: var(--danger); }
.chevron { flex: none; width: 6px; height: 6px; border: solid currentColor; border-width: 1.6px 1.6px 0 0; transform: rotate(45deg); }
.transfer-progress { padding-top: 12px; margin-top: 10px; border-top: 1px solid var(--hair); }
.page .backup-cta { display: flex; justify-content: center; align-items: center; gap: 9px; margin-top: 14px; padding: 16px; width: 100%; font-size: 16px; font-weight: 700; border-radius: 22px; letter-spacing: .2px; }
.plus { position: relative; width: 15px; height: 2px; background: currentColor; border-radius: 2px; }
.plus::after { position: absolute; content: ''; left: 0; top: 0; width: 100%; height: 100%; transform: rotate(90deg); background: currentColor; border-radius: inherit; }
.archive-row { display: flex; align-items: center; gap: 10px; margin-top: 14px; padding: 13px 14px; font-size: 13px; color: var(--sub); border: 1px solid rgba(255, 255, 255, .9); border-radius: 20px; background: rgba(255, 255, 255, .72); box-shadow: 0 8px 20px -16px rgba(58, 54, 150, .35); }
.archive-icon { width: 42px; height: 42px; background: var(--surface-warm); flex: none; border-radius: 14px; display: grid; place-items: center; }
.archive-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.archive-title { font-size: 15px; font-weight: 600; color: var(--text); }
.archive-count { color: var(--muted); overflow-wrap: anywhere; }
.progress-head, .progress-meta { flex-wrap: wrap; }
.connection-dot { width: 7px; height: 7px; border-radius: 50%; background: #9aa4ad; }
.dashboard-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 0; border-radius: 0; background: transparent; }
.dash-stat {
  position: relative; overflow: hidden; display: flex; flex-direction: column; gap: 5px;
  min-height: 94px; padding: 13px 14px 12px; border-radius: 20px;
  background: linear-gradient(150deg, rgba(255, 255, 255, .92), rgba(232, 233, 255, .82));
  border: 1px solid rgba(255, 255, 255, .94);
  box-shadow: 0 12px 24px -20px rgba(83, 73, 168, .5);
}
.dash-stat + .dash-stat { border-left: 1px solid rgba(255, 255, 255, .94); background: linear-gradient(150deg, rgba(255, 255, 255, .92), rgba(225, 247, 241, .86)); }
.dash-stat::after { content: ''; position: absolute; right: -16px; top: -16px; width: 64px; height: 64px; border-radius: 50%; background: rgba(154, 125, 246, .13); pointer-events: none; }
.dash-stat + .dash-stat::after { background: rgba(79, 209, 176, .16); }
.dash-label, .dash-note { color: var(--sub); font-size: 12px; }
.dash-label { font-weight: 600; }
.dash-note { color: var(--muted); }
.dash-number { color: var(--text); font-size: clamp(20px, 6vw, 25px); font-weight: 800; line-height: 1.25; letter-spacing: -.4px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.section-title { display: flex; align-items: center; justify-content: space-between; margin: 22px 3px 9px; color: var(--text); font-size: 16px; font-weight: 800; letter-spacing: -.2px; }
.section-spaced { margin: 20px 0 0; }
.section-link { color: var(--primary-dark); font-size: 13px; font-weight: 600; line-height: 44px; padding-left: 10px; }
/* 原型首页的 quick-grid：3 个真实入口按 3 列彩色圆角磁贴排布（不造第 4 个假入口）。 */
.quick-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.quick-card {
  min-width: 0; min-height: 104px; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 5px; padding: 11px 5px 10px; text-align: center;
  border-radius: 19px; background: #e8e9ff; border: 1px solid rgba(255, 255, 255, .8);
  box-shadow: 0 10px 20px -18px rgba(83, 73, 168, .45);
}
.quick-card:nth-child(2) { background: #e1f7f4; }
.quick-card:nth-child(3) { background: #ffe8e4; }
.quick-icon { width: 40px; height: 40px; display: grid; place-items: center; flex: none; border-radius: 14px; background: linear-gradient(150deg, #fff, #dfe2ff); box-shadow: 0 6px 12px -8px rgba(83, 73, 168, .4); }
.photo-icon { background: linear-gradient(150deg, #fff, #d3f4ee); }
.inbox-icon { background: linear-gradient(150deg, #fff, #ffe0d9); }
.quick-icon .action-symbol { width: 22px; height: 22px; opacity: .9; }
.photo-icon .action-symbol { filter: brightness(0) saturate(100%) invert(58%) sepia(36%) saturate(700%) hue-rotate(125deg); }
.inbox-icon .action-symbol { filter: brightness(0) saturate(100%) invert(70%) sepia(42%) saturate(1200%) hue-rotate(335deg); }
.quick-title { color: var(--text); font-size: 13px; font-weight: 700; }
.quick-sub { color: var(--muted); font-size: 11.5px; line-height: 1.4; overflow-wrap: anywhere; }
.progress-card { background: var(--card); border: 1px solid var(--line); border-radius: var(--r-xl); padding: 14px; box-shadow: var(--sh-1); }
.progress-head { display: flex; justify-content: space-between; margin-bottom: 10px; color: var(--text); font-size: 13px; font-weight: 700; }
.progress-meta { display: flex; justify-content: space-between; gap: 8px; margin-top: 8px; color: var(--muted); font-size: 12px; }
.recent-list { padding: 3px 14px; border-radius: var(--r-xl); background: rgba(255, 255, 255, .82); border: 1px solid var(--line); box-shadow: var(--sh-1); }
.recent-row { display: flex; align-items: center; gap: 12px; padding: 11px 0; border-bottom: 1px solid var(--hair); }
.recent-row:last-child { border-bottom: 0; }
.recent-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.recent-name { color: var(--text); font-size: 15px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.recent-sub, .recent-status { color: var(--muted); font-size: 12px; }
.recent-status { flex: none; display: flex; align-items: center; gap: 6px; font-size: 13px; }
.recent-status.done { color: var(--st-done); background: var(--surface-cool); padding: 4px 9px; border-radius: 99px; font-size: 12px; }
.recent-status.failed { color: var(--danger); }
.check { width: 5px; height: 9px; margin-top: -3px; transform: rotate(45deg); border: solid currentColor; border-width: 0 1.7px 1.7px 0; }
.inline-error { padding: 9px 11px; margin-top: 10px; border-radius: 9px; color: var(--danger); background: var(--danger-soft); font-size: 13px; }
.welcome-card { position: relative; overflow: hidden; padding: 20px; border-radius: 25px; background: linear-gradient(123deg, var(--surface-warm), var(--tint) 46%, var(--surface-cool)); border: 1px solid rgba(255, 255, 255, .9); box-shadow: 0 18px 30px -24px rgba(83, 73, 168, .55); }
.welcome-card::before { content: ''; position: absolute; right: -30px; top: -34px; width: 150px; height: 150px; border-radius: 50%; background: radial-gradient(circle, rgba(255, 255, 255, .72), transparent 70%); pointer-events: none; }
.welcome-top { position: relative; display: flex; justify-content: space-between; align-items: flex-start; }
.welcome-art { width: 120px; height: 100px; }
.welcome-copy { position: relative; z-index: 2;  display: flex; flex-direction: column; gap: 8px; margin-top: 2px; }
.welcome-title { color: var(--text); font-size: 25px; line-height: 1.3; letter-spacing: -.6px; font-weight: 800; }
.welcome-desc { color: var(--sub); font-size: 14px; line-height: 1.7; }
.connection-chip { display: inline-flex; align-items: center; gap: 7px; margin-top: 16px; padding: 7px 11px; border-radius: var(--r-pill); color: var(--sub); background: rgba(255, 255, 255, .74); font-size: 12px; font-weight: 600; }
.connection-chip .connection-dot { background: var(--warn); }
.join-action { min-height: 54px; display: flex; align-items: center; justify-content: center; gap: 12px; padding: 0 16px; margin-top: 14px; border-radius: 20px; color: var(--cta-fg); background: var(--cta-bg); font-size: 16px; font-weight: 700; box-shadow: 0 14px 24px -16px rgba(75, 75, 225, .8); transition: transform .16s ease; }
.join-action:active { transform: scale(.985); }
.onboard-link { display: block; padding: 14px 0; color: var(--primary-dark); font-size: 14px; font-weight: 600; text-align: center; }
.join-action:active, .quick-card:active, .recent-row:active, .step-row:last-child:active { opacity: .78; }
.steps-card { padding: 16px; border: 1px solid var(--line); border-radius: 22px; background: var(--card); box-shadow: var(--sh-1); }
.steps-title { display: block; margin: 0 0 10px 2px; color: var(--text); font-size: 14px; font-weight: 700; }
.step-row { display: flex; align-items: center; gap: 11px; min-height: 48px; }
.step-index { flex: none; width: 28px; height: 28px; display: grid; place-items: center; border-radius: 10px; color: var(--primary-dark); background: var(--primary-soft); font-size: 12px; font-weight: 700; }
.step-copy { flex: 1; display: flex; flex-direction: column; gap: 2px; color: var(--text); font-size: 12px; font-weight: 600; }
.step-copy text + text { color: var(--muted); font-size: 12px; font-weight: 400; }
.step-arrow { color: var(--primary-dark); font-size: 17px; }
.step-divider { height: 1px; margin-left: 39px; background: var(--hair); }
@media (max-width: 380px) {
  .transfer-overview { padding: 14px 16px; }
  .transfer-art { width: 37%; height: 104px; }
  .transfer-value { font-size: 22px; }
  .archive-count { font-size: 12px; }
  .welcome-card {  padding: 17px; }
  .welcome-title {  font-size: 21px; }
  .welcome-art { transform: scale(.88); transform-origin: top right; margin-left: -2px; }
}
</style>
