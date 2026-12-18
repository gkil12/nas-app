<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { onHide, onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import TaskPreview from '../../components/TaskPreview.vue';
import UploadFlight from '../../components/UploadFlight.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import {
  describeRunning,
  formatBytes,
  formatEta,
  formatRelative,
  formatSpeed,
  percent,
} from '../../shared/human';
import { PLATFORM } from '../../platform/uni-source';
import { backupEntryPath } from '../../shared/routes';
import { STALL_ALERT_MS, stalledMsOf, type TaskItem } from '../../core/queue';
import type { SourceFile } from '../../core/source';

/**
 * 传输队列。
 *
 * 分三组而不是一条长列表：用户在队列页只有三种意图——
 * 「还在传吗」「哪个错了」「传完了没」。混在一起时，一次两千张照片的备份
 * 会把失败的那三条冲到看不见的地方，而这恰恰是唯一需要行动的。
 *
 * 顶部保留一份总进度：切到「失败」组时，用户依然需要知道整体还剩多少。
 * 如果没有它，看失败列表时会产生「整个任务已经完了」的错觉。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();

type Filter = 'active' | 'failed' | 'done';
const chosenFilter = ref<Filter | null>(null);

/** 已恢复的冷启动任务数。仅用于提示一次，不参与渲染逻辑 */
const restored = ref(0);
const canGoBack = ref(false);
/** H5 上因刷新页面而无法续传的任务数（File 句柄只在内存，刷新即丢） */
const unresumable = ref(0);
let restoreChecked = false;

/** 退避倒计时要走字，否则「3 秒后重试」永远停在 3 秒 */
const tick = ref(0);
const visible = ref(true);
const rowLimit = ref(24);
let timer: ReturnType<typeof setInterval> | null = null;
/** 完成时的一次性彩纸（只走 CSS，不参与任务列表/统计）。 */
const celebrate = ref(false);
let celebrateTimer: ReturnType<typeof setTimeout> | null = null;

const CONFETTI = [
  { x: '-93px', y: '-93px', r: '-170deg', d: '.09s', color: '#ffc167', w: '6px', h: '11px', round: false },
  { x: '-69px', y: '-135px', r: '138deg', d: '.16s', color: '#66d8c2', w: '6px', h: '6px', round: true },
  { x: '-31px', y: '-116px', r: '-76deg', d: '.05s', color: '#9a8bf4', w: '5px', h: '11px', round: false },
  { x: '35px', y: '-138px', r: '200deg', d: '.2s', color: '#ffa18d', w: '6px', h: '11px', round: false },
  { x: '75px', y: '-113px', r: '104deg', d: '.1s', color: '#85caff', w: '6px', h: '6px', round: true },
  { x: '104px', y: '-75px', r: '184deg', d: '.18s', color: '#b9a0fb', w: '5px', h: '11px', round: false },
  { x: '-111px', y: '-43px', r: '56deg', d: '.24s', color: '#66d8c2', w: '5px', h: '9px', round: false },
  { x: '111px', y: '-33px', r: '-219deg', d: '.27s', color: '#ffc167', w: '6px', h: '5px', round: true },
  { x: '-57px', y: '-67px', r: '92deg', d: '.32s', color: '#ff9e87', w: '4px', h: '11px', round: false },
  { x: '49px', y: '-72px', r: '-85deg', d: '.34s', color: '#7f8cff', w: '4px', h: '11px', round: false },
];

onShow(() => {
  visible.value = true;
  canGoBack.value = getCurrentPages().length > 1;
  if (!restoreChecked) {
    restoreChecked = true;
    void recoverPending();
  }
  if (!timer) timer = setInterval(() => { tick.value += 1; }, 1000);
  if (!tasks.active) void tasks.commit();
});

onHide(() => {
  visible.value = false;
  if (timer) { clearInterval(timer); timer = null; }
  setTimeout(() => tasks.persistPending(), 300);
});

onUnmounted(() => {
  if (timer) { clearInterval(timer); timer = null; }
  if (celebrateTimer) { clearTimeout(celebrateTimer); celebrateTimer = null; }
});

/**
 * 冷启动续传。
 *
 * 只在 App 端做：H5 上「文件」是用户当场选的 File 对象，刷新页面就没了，
 * 恢复出来只会在上传时报「源文件已不存在」，比不恢复更让人困惑。
 * 所以 H5 直接丢弃上次的待办，等用户重新选——这是平台事实，不是取舍。
 */
async function recoverPending(): Promise<void> {
  const saved = settings.restoreQueue();
  if (!saved.length || tasks.tasks.length > 0) return;
  if (!PLATFORM.isApp) {
    settings.persistQueue([]);
    // 不静默丢掉：告诉用户这些任务为什么没了、下一步该怎么办
    unresumable.value = saved.length;
    return;
  }
  if (!connection.online) await connection.connect();
  restored.value = tasks.restorePending();
}

// 汇总数据每 250 ms 才刷新一次。用当前任务分组，避免刚入队或刚传完时打开空列表。
const groups = computed(() => tasks.queuePage(rowLimit.value));
const counts = computed(() => groups.value.counts);
const filter = computed<Filter>({
  get: () => chosenFilter.value ?? (counts.value.active ? 'active' : counts.value.failed ? 'failed' : counts.value.done ? 'done' : 'active'),
  set: (value) => { chosenFilter.value = value; },
});
// 隐藏后解除对任务分组的订阅，返回同一分类时保留已展开的行数。
let lastFilter: Filter | undefined;
watch(() => visible.value ? filter.value : null, value => {
  if (!value) return;
  if (value !== lastFilter) rowLimit.value = 24;
  lastFilter = value;
}, { immediate: true });
const list = computed(() => visible.value ? groups.value[filter.value] : []);

const s = computed(() => tasks.stats);
const hashing = computed(() => {
  const running = groups.value.running;
  return tasks.active && running.length === 1 && running[0].phase === 'hashing' ? running[0] : null;
});

const headline = computed(() => {
  if (counts.value.active) {
    if (hashing.value) return '正在计算内容指纹';
    if (!tasks.active) return `已暂停 · ${counts.value.active} 项待传`;
    const running = groups.value.running.length;
    return running ? `${running} 项传输中` : `${counts.value.active} 项待传`;
  }
  if (counts.value.failed) return '有任务失败';
  const canceled = groups.value.canceled;
  if (canceled) return `已取消 ${canceled} 项`;
  if (counts.value.done) return '全部完成';
  return '队列是空的';
});

const subline = computed(() => {
  if (s.value.bytesTotal === 0) return '还没有任务';
  const base = `${formatBytes(s.value.bytesDone)} / ${formatBytes(s.value.bytesTotal)}`;
  if (hashing.value) return `已传 ${base} · 剩余 ${counts.value.active} 项`;
  if (!tasks.totalSpeed) return base;
  if (!tasks.active || !counts.value.active || s.value.running === 0) return base;
  return `${base} · ${formatSpeed(tasks.totalSpeed)} · 剩 ${formatEta(s.value.bytesTotal - s.value.bytesDone, tasks.totalSpeed)}`;
});

// —— 行渲染 ——

const completed = computed(() => counts.value.done > 0 && !counts.value.active && !counts.value.failed
  && !groups.value.canceled);

/** 正在传的文件（最多四个给飞入动效用）；没有运行任务或暂停时不渲染场景。 */
const flying = computed(() => visible.value && tasks.active && !hashing.value
  && groups.value.running.length > 0);
const flyingFiles = computed<SourceFile[]>(() => groups.value.running.slice(0, 4).map(t => t.file));

watch(completed, (done, was) => {
  if (done && !was && visible.value) {
    celebrate.value = true;
    if (celebrateTimer) clearTimeout(celebrateTimer);
    celebrateTimer = setTimeout(() => { celebrate.value = false; celebrateTimer = null; }, 1900);
  }
});

function percentOf(t: TaskItem): number {
  if (t.state === 'running' && t.phase === 'hashing') return percent(t.phaseDone ?? 0, t.phaseTotal || t.total);
  return percent(t.done, t.total);
}

function speedOf(t: TaskItem): string {
  return formatSpeed(tasks.speeds[t.id] ?? 0);
}

/** 退避倒计时。nextAttemptAt 是绝对时刻，所以要配合 tick 才算得出「还剩几秒」 */
function retryIn(t: TaskItem): number {
  if (!t.nextAttemptAt) return 0;
  void tick.value;
  return Math.max(0, Math.ceil((t.nextAttemptAt - Date.now()) / 1000));
}

/** 每秒重算一次的「现在」。stalledMsOf 是纯函数，时间得由外面喂 */
const nowTick = computed(() => {
  void tick.value;
  return Date.now();
});

/** 距离上次进度过了多久。超过阈值时界面要把这个事实说出来 */
function stalledOf(t: TaskItem): number {
  if (t.state !== 'running') return 0;
  return stalledMsOf(t, nowTick.value);
}

/** 停止推进时的说明。把最后一步的名字带出来，否则这句话对排查毫无帮助 */
function stallText(t: TaskItem): string {
  const sec = Math.round(stalledOf(t) / 1000);
  return t.step ? `已 ${sec} 秒无变化 · 停在「${t.step}」` : `已 ${sec} 秒无变化`;
}

/** 一句话说清这条任务现在处于什么状态 */
function metaOf(t: TaskItem): string {
  switch (t.state) {
    case 'running':
      return describeRunning({
        phase: t.phase,
        step: t.step,
        done: t.done,
        total: t.total,
        phaseDone: t.phaseDone,
        phaseTotal: t.phaseTotal,
        speedText: speedOf(t),
        attempts: t.attempts,
      });
    case 'pending': {
      if (!tasks.active) return `${formatBytes(t.total)} · 已暂停`;
      const left = retryIn(t);
      if (left > 0) return `等待重试 · ${left} 秒后自动进行`;
      return `${formatBytes(t.total)} · 排队中`;
    }
    case 'failed':
      return tasks.explain(t);
    case 'canceled':
      return '已取消，不会再自动开始';
    case 'skipped':
      // 两种「跳过」都是零流量，但含义不同：一种是这份内容 NAS 上已经有，
      // 一种是本地账本记着已经传过这个落点。混成一句话，用户就问不出
      // 「为什么我选的文件没出现在那个文件夹里」这种关键问题了。
      if (t.outcome?.kind === 'dedup') {
        return `${formatBytes(t.total)} · NAS 已有相同文件，已跳过`;
      }
      return `${formatBytes(t.total)} · 以前备份过，已跳过`;
    default:
      return `${formatBytes(t.total)} · ${
        t.sent === 0 ? '秒传完成' : `已传 ${formatBytes(t.sent)}`
      } · ${formatRelative(t.finishedAt ?? 0)}`;
  }
}

function rowTone(t: TaskItem): string {
  return `row tap${t.state === 'canceled' ? ' off' : ''}`;
}

// —— 操作 ——

function toggleRun(): void {
  if (tasks.active) {
    tasks.pause();
    return;
  }
  if (!connection.online) {
    uni.showToast({ title: '先连上 NAS 再继续', icon: 'none' });
    return;
  }
  if (!tasks.start()) {
    uni.showToast({ title: '没有可用的连接', icon: 'none' });
  }
}

async function openDetail(id: string): Promise<void> {
  uni.navigateTo({ url: `/pages/detail/index?id=${encodeURIComponent(id)}` });
}

function cancelOne(t: TaskItem): void {
  uni.showModal({
    title: '取消这个任务',
    content: `${t.file.name}\n已经传上去的部分会保留，下次接着传，不会从头重来。`,
    confirmText: '取消任务',
    cancelText: '算了',
    success: (r) => {
      if (r.confirm) tasks.cancel(t.id);
    },
  });
}

function retryAll(): void {
  const n = tasks.retryAllFailed();
  if (n) chosenFilter.value = null;
  uni.showToast({ title: n ? `已重排 ${n} 个任务` : '没有可重试的任务', icon: 'none' });
  if (n && connection.online) tasks.start();
}

function clearFinished(): void {
  const n = counts.value.done;
  if (!n) return;
  uni.showModal({
    title: '清理记录',
    content: `从列表移除 ${n} 条已完成记录。NAS 上的文件不受影响，只是这里不再显示。`,
    confirmText: '清理',
    success: (r) => {
      if (!r.confirm) return;
      const removed = tasks.clearFinished();
      chosenFilter.value = null;
      tasks.persistPending();
      uni.showToast({ title: `已清理 ${removed} 条`, icon: 'none' });
    },
  });
}

/** 空队列时的出路。**按模式分流** —— 家人不能进相册页（那页是配置） */
function openBackup(): void {
  const url = backupEntryPath(session.isAdmin);
  if (session.isAdmin) uni.navigateTo({ url });
  else uni.switchTab({ url });
}
</script>

<template>
  <view class="page queue-page">
    <view v-if="visible" class="body">
      <AppHeader
        :back="canGoBack"
        title="传输队列"
        :subtitle="connection.online ? connection.modeLabel : '未连接 NAS'"
        action="⟳"
        action-label="刷新"
        @action="tasks.commit"
      />

      <!-- 冷启动恢复提示：恢复完不自动开跑，流量是用户的 -->
      <view v-if="restored" class="banner warn">
        <image class="action-symbol" src="/static/nav/refresh.svg" aria-hidden="true" />
        <view>
            <view class="t">已恢复 {{ restored }} 个未完成的任务</view>
          <view class="d">
            这些任务上次没传完。已经传上去的部分都还在，接着传只传剩下的，不会从头再来。
          </view>
        </view>
      </view>

      <!-- H5 刷新后无法续传的提示：File 句柄随页面销毁，只能重新选 -->
      <view v-if="unresumable" class="banner warn">
        <image class="action-symbol" src="/static/nav/files.svg" aria-hidden="true" />
        <view>
          <view class="t">{{ unresumable }} 个任务需要重新选择文件</view>
          <view class="d">
            浏览器里选的文件在刷新页面后会失效，无法接着传。请回到对应页面重新选择这些文件。
          </view>
        </view>
      </view>

      <view v-if="!settings.hasProfile" class="banner warn" style="margin-bottom: 14px">
        <image class="action-symbol" src="/static/nav/server.svg" aria-hidden="true" />
        <view>
          <view class="t">还没有连接 NAS</view>
          <view class="d">队列需要先知道往哪儿传。</view>
        </view>
      </view>

      <!-- 总进度：无论切到哪一组，这一屏都要回答「整体还剩多少」 -->
      <view v-if="tasks.tasks.length" class="topline" :class="{ completed, failed: counts.failed && !counts.active }">
        <view v-if="celebrate" class="confetti-layer" aria-hidden="true">
          <i
            v-for="(c, i) in CONFETTI"
            :key="i"
            class="confetti"
            :style="{
              '--x': c.x, '--y': c.y, '--r': c.r, '--d': c.d, background: c.color,
              width: c.w, height: c.h, 'border-radius': c.round ? '50%' : '3px'
            }"
          />
        </view>
        <view class="ptop">
          <view v-if="completed" class="done-medal" aria-hidden="true">
            <svg viewBox="0 0 80 80"><path d="M17 41.5 33.3 57.5 64 25.5" /></svg>
          </view>
          <text class="pttl" aria-live="polite">{{ headline }}</text>
          <text v-if="s.bytesTotal > 0" class="ppct">{{ hashing ? percentOf(hashing) : tasks.overallPercent }}%</text>
        </view>
        <ProgressBar v-if="s.bytesTotal > 0" :percent="hashing ? percentOf(hashing) : tasks.overallPercent" :ok="completed" />
        <UploadFlight v-if="flying" :files="flyingFiles" />
        <view v-if="s.bytesTotal > 0" class="pmeta">
          <text>{{ subline }}</text>
          <text v-if="s.failed > 0" class="danger">{{ s.failed }} 个失败</text>
        </view>

        <!-- 指标卡只在主模式出现（方案 7.1 第 5 行）。
             「省下的上传量」是秒传的运营数字，家人看不懂也不需要；
             待传与失败在下面三组里各自带计数，这里再来一遍只是重复。 -->
        <view v-if="session.isAdmin" class="metrics" style="margin-top: 14px">
          <view class="metric">
            <view class="l">待传</view>
            <view class="v">{{ s.pending + s.running }}</view>
          </view>
          <view class="metric">
            <view class="l">省下的上传量</view>
            <view class="v accent">{{ formatBytes(s.instantSaved) }}</view>
          </view>
          <view class="metric">
            <view class="l">失败</view>
            <view class="v" :class="{ danger: s.failed > 0 }">{{ s.failed }}</view>
          </view>
        </view>

        <view v-if="counts.active || s.failedRetryable" class="btnrow" style="margin-top: 14px">
          <view
            v-if="counts.active"
            class="btn ghost"
            role="button"
            @tap="toggleRun"
          >
            {{ tasks.active ? '暂停' : '继续' }}
          </view>
          <view
            v-if="s.failedRetryable > 0"
            class="btn"
            @tap="retryAll"
          >
            重试 {{ s.failedRetryable }} 个失败
          </view>
        </view>

        <!-- 不可重试的失败必须单独说：这类错误重试一百次也没用 -->
        <view v-if="s.failed > s.failedRetryable" class="note" style="margin-top: 12px">
          其中 {{ s.failed - s.failedRetryable }} 个是设置问题（比如 NAS 地址变了、没权限），
          重试没用，先回去检查设置。
        </view>
      </view>

      <!-- 分组 -->
      <view class="seg line-tabs queue-tabs" role="tablist" aria-label="任务状态">
        <view class="item" role="tab" :aria-selected="filter === 'active'" :class="{ on: filter === 'active' }" @tap="filter = 'active'">
          进行中<text v-if="counts.active" class="count">{{ counts.active }}</text>
        </view>
        <view class="item" role="tab" :aria-selected="filter === 'failed'" :class="{ on: filter === 'failed' }" @tap="filter = 'failed'">
          失败<text v-if="counts.failed" class="count danger">{{ counts.failed }}</text>
        </view>
        <view class="item" role="tab" :aria-selected="filter === 'done'" :class="{ on: filter === 'done' }" @tap="filter = 'done'">
          {{ s.canceled ? '已结束' : '已完成' }}<text v-if="counts.done" class="count">{{ counts.done }}</text>
        </view>
      </view>

      <template v-if="list.length">
        <view class="rows">
          <view v-for="t in list" :key="t.id" :class="rowTone(t)" role="button" @tap="openDetail(t.id)">
            <TaskPreview :file="t.file" />
            <view class="main">
              <view class="n">{{ t.file.name }}</view>
              <view class="m" :class="{ danger: t.state === 'failed' }">{{ metaOf(t) }}</view>

              <!-- 长时间没有进度事件时把这件事说出来。
                   不写「已卡死」是因为这时候我们还不知道是不是真卡住了 ——
                   只说事实，判断留给详情页的分片网格 -->
              <view v-if="t.state === 'running' && stalledOf(t) >= STALL_ALERT_MS" class="stall">
                {{ stallText(t) }}
              </view>

              <!-- 行进中的那条把进度条也画出来：队列页不画，用户就得点进详情才知道快慢 -->
              <view v-if="t.state === 'running'" class="rowprog">
                <ProgressBar :percent="percentOf(t)" />
                <text class="pct">{{ percentOf(t) }}%</text>
              </view>
              <view v-else-if="t.state === 'pending' && t.nextAttemptAt" class="rowprog">
                <ProgressBar :percent="percentOf(t)" />
                <text class="pct">{{ percentOf(t) }}%</text>
              </view>
            </view>

            <view class="acts">
              <text v-if="t.state === 'failed'" class="act" @tap.stop="openDetail(t.id)">详情</text>
              <text
                v-else-if="t.state === 'running' || t.state === 'pending'"
                role="button"
                :aria-label="`取消 ${t.file.name}`"
                class="act danger"
                @tap.stop="cancelOne(t)"
              >
                取消
              </text>
              <text v-else class="act" :class="t.state">{{ t.state === 'done' ? '完成' : t.state === 'canceled' ? '已取消' : '已跳过' }}</text>
            </view>
          </view>
        </view>

        <view v-if="counts[filter] > list.length" class="btn ghost" @tap="rowLimit += 24">加载更多（剩余 {{ counts[filter] - list.length }} 项）</view>
        <view v-if="filter === 'done'" class="btn ghost" style="margin-top: 14px" @tap="clearFinished">
          清理这 {{ counts.done }} 条记录
        </view>
      </template>

      <view v-else class="rows">
        <EmptyState
          v-if="filter === 'active' && counts.failed > 0"
          icon="✓"
          title="没有正在传的任务"
          desc="但「失败」那一组里还有待处理的，切过去看看。"
          action-text="看失败的任务"
          @action="filter = 'failed'"
        />
        <EmptyState
          v-else-if="filter === 'active' && counts.done > 0"
          icon="✓"
          title="没有正在传的任务"
          action-text="查看传输记录"
          @action="filter = 'done'"
        />
        <EmptyState
          v-else-if="filter === 'failed'"
          icon="✓"
          title="没有失败的任务"
        />
        <EmptyState
          v-else-if="filter === 'done'"
          icon="○"
          title="还没有完成记录"
          desc="完成备份后，可以在这里查看文件位置和传输用量。"
        />
        <EmptyState
          v-else
          icon="⇅"
          title="暂无传输任务"
          desc="在本机选择要备份的照片或文件。"
          action-text="去挑照片"
          @action="openBackup"
        />
      </view>
    </view>

    <TabBar current="none" />
  </view>
</template>

<style scoped>
/* v4：队列总进度卡沿用首页的浅靛/薄荷渐变语言，只用静态渐变和圆环，不加逐帧光效。 */
.topline { --aura: rgba(154, 125, 246, .18); padding: 20px; border-radius: 25px; border: 1px solid rgba(255, 255, 255, .9); background: radial-gradient(ellipse at 94% 24%, var(--aura) 0%, transparent 62%), linear-gradient(123deg, var(--surface-warm), var(--tint) 46%, var(--surface-cool)); box-shadow: 0 18px 30px -24px rgba(83, 73, 168, .55); margin-bottom: 16px; }
.topline.completed { --aura: rgba(79, 209, 176, .2); }
.completed .ppct, .act.done { color: var(--st-done); }
.topline.failed { --aura: rgba(255, 158, 138, .22); }
.topline .btn { padding: 11px 5px; border-radius: var(--r-pill); }
.queue-page .seg.queue-tabs { margin-bottom: 12px; }
.count { font-size: 12px; margin-left: 5px; font-variant-numeric: tabular-nums; }
.queue-page .rows { background: rgba(255, 255, 255, .86); border: 1px solid var(--line); border-radius: 20px; box-shadow: var(--sh-1); }
.queue-page .rows .row { padding: 12px; gap: 10px; }
.queue-page .row .m { font-size: 12px; white-space: normal; overflow-wrap: anywhere; }
.queue-page .row.off { opacity: 1; color: var(--muted); }
.act.skipped, .act.canceled { color: var(--muted); }
.ptop {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.pttl {
  font-size: 17px;
  font-weight: 750;
  letter-spacing: -.2px;
}
.ppct {
  font-size: 23px;
  font-weight: 800;
  letter-spacing: -.3px;
  font-variant-numeric: tabular-nums;
  color: var(--primary-dark);
}
.pmeta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
  margin-top: 9px;
  font-size: 12px;
  color: var(--muted);
}
.accent {
  color: var(--primary);
}
.danger {
  color: var(--danger);
}
.rowprog {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-top: 9px;
}
.rowprog :deep(.prog) {
  flex: 1;
}
.pct {
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  flex: none;
}
.acts {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  flex: none;
}
.act {
  font-size: 13px;
  color: var(--primary-dark);
  line-height: 44px;
  min-width: 44px;
  text-align: right;
}
.act.danger {
  color: var(--danger);
}
.row .m.danger {
  color: var(--danger);
  white-space: normal;
  line-height: 1.5;
}
.stall {
  margin-top: 5px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--muted);
}

/* v4 完成页：奖章轻弹 + 勾线描出 + 一次性彩纸；全部合成层属性，无逐帧 JS。 */
.topline { position: relative; }
.ptop { align-items: center; justify-content: flex-start; gap: 9px; }
.ptop .ppct { margin-left: auto; }
.done-medal {
  flex: none;
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: radial-gradient(circle at 36% 30%, #a6fff0, #4edcc3 36%, #3bcbad 68%, #25b89f);
  box-shadow: 0 8px 16px -8px rgba(37, 184, 159, .7), inset 0 2px 2px rgba(255, 255, 255, .45);
  animation: done-medal-in .52s cubic-bezier(.18, 1.28, .36, 1) both;
}
.done-medal svg { width: 24px; height: 24px; overflow: visible; }
.done-medal path {
  fill: none;
  stroke: #fff;
  stroke-width: 7;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-dasharray: 72;
  stroke-dashoffset: 72;
  animation: done-check-draw .42s cubic-bezier(.22, 1, .36, 1) .2s both;
}
.confetti-layer { position: absolute; inset: 0; overflow: visible; pointer-events: none; z-index: 2; }
.confetti {
  position: absolute;
  left: 36px;
  top: 42px;
  opacity: 0;
  animation: confetti-burst 1.2s cubic-bezier(.16, .67, .3, 1) var(--d, .14s) both;
}
@keyframes done-medal-in {
  from { opacity: 0; transform: scale(.45) rotate(-14deg); }
  60% { opacity: 1; }
  to { opacity: 1; transform: scale(1) rotate(0deg); }
}
@keyframes done-check-draw {
  from { stroke-dashoffset: 72; }
  to { stroke-dashoffset: 0; }
}
@keyframes confetti-burst {
  0% { opacity: 0; transform: translate(0, 0) rotate(0deg) scale(.4); }
  14% { opacity: 1; }
  70% { opacity: 1; }
  100% { opacity: 0; transform: translate(var(--x), var(--y)) rotate(var(--r)) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .done-medal, .done-medal path { animation: none; }
  .done-medal path { stroke-dashoffset: 0; }
  .confetti-layer { display: none; }
}
html[data-mat="simple"] .confetti-layer, html[data-mat="simple"] .done-medal,
html[data-mat="simple"] .done-medal path, body.perf-simple .confetti-layer,
body.perf-simple .done-medal, body.perf-simple .done-medal path { animation: none; }
html[data-mat="simple"] .confetti-layer, html[data-mat="simple"] .done-medal path,
body.perf-simple .confetti-layer, body.perf-simple .done-medal path { opacity: 1; }
html[data-mat="simple"] .confetti-layer, body.perf-simple .confetti-layer,
body.perf-low .confetti-layer { display: none; }
html[data-mat="simple"] .done-medal path, body.perf-simple .done-medal path { stroke-dashoffset: 0; }
</style>
