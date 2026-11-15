<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { onHide, onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import ProgressBar from '../../components/ProgressBar.vue';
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
import { STALL_ALERT_MS, stalledMsOf, type TaskItem, type TaskState } from '../../core/queue';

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
const filter = ref<Filter>('active');

/** 已恢复的冷启动任务数。仅用于提示一次，不参与渲染逻辑 */
const restored = ref(0);
/** H5 上因刷新页面而无法续传的任务数（File 句柄只在内存，刷新即丢） */
const unresumable = ref(0);
let restoreChecked = false;

/** 退避倒计时要走字，否则「3 秒后重试」永远停在 3 秒 */
const tick = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;

onShow(() => {
  if (!restoreChecked) {
    restoreChecked = true;
    void recoverPending();
  }
  if (!timer) timer = setInterval(() => { tick.value += 1; }, 1000);
  void tasks.commit();
});

onHide(() => {
  if (timer) { clearInterval(timer); timer = null; }
  tasks.persistPending();
});

onUnmounted(() => {
  if (timer) { clearInterval(timer); timer = null; }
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

const ACTIVE: ReadonlySet<TaskState> = new Set<TaskState>(['running', 'pending']);
const FINISHED: ReadonlySet<TaskState> = new Set<TaskState>(['done', 'skipped', 'canceled']);

const list = computed(() =>
  tasks.tasks.filter((t) => {
    if (filter.value === 'active') return ACTIVE.has(t.state);
    if (filter.value === 'failed') return t.state === 'failed';
    return FINISHED.has(t.state);
  }),
);

const counts = computed(() => ({
  active: tasks.stats.running + tasks.stats.pending,
  failed: tasks.stats.failed,
  done: tasks.stats.done + tasks.stats.skipped + tasks.stats.canceled,
}));

const s = computed(() => tasks.stats);

const headline = computed(() => {
  if (s.value.running > 0) return `${s.value.running} 个传输中`;
  if (s.value.pending > 0) return `${s.value.pending} 个待传`;
  if (s.value.failed > 0) return '有任务失败';
  if (s.value.done + s.value.skipped > 0) return '全部完成';
  return '队列是空的';
});

const subline = computed(() => {
  if (s.value.bytesTotal === 0) return '还没有任务';
  const base = `${formatBytes(s.value.bytesDone)} / ${formatBytes(s.value.bytesTotal)}`;
  if (s.value.running === 0) return base;
  return `${base} · ${formatSpeed(tasks.totalSpeed)} · 剩 ${formatEta(s.value.bytesTotal - s.value.bytesDone, tasks.totalSpeed)}`;
});

const canStart = computed(() => !tasks.active && s.value.pending > 0);

// —— 行渲染 ——

const ICON: Record<TaskState, string> = {
  pending: '◷',
  running: '⇅',
  done: '✓',
  skipped: '≡',
  failed: '!',
  canceled: '×',
};

const TONE: Record<TaskState, string> = {
  pending: 'g',
  running: 'b',
  done: '',
  skipped: 'g',
  failed: 'r',
  canceled: 'g',
};

function percentOf(t: TaskItem): number {
  return percent(t.done, t.total);
}

function speedOf(t: TaskItem): string {
  return formatSpeed(tasks.speeds[t.id] ?? 0);
}

/** 退避倒计时。nextAttemptAt 是绝对时刻，所以要配合 tick 才算得出「还剩几秒」 */
function retryIn(t: TaskItem): number {
  void tick.value;
  if (!t.nextAttemptAt) return 0;
  return Math.max(0, Math.ceil((t.nextAttemptAt - Date.now()) / 1000));
}

/** 每秒重算一次的「现在」。stalledMsOf 是纯函数，时间得由外面喂 */
const nowTick = computed(() => {
  void tick.value;
  return Date.now();
});

/** 距离上次进度过了多久。超过阈值时界面要把这个事实说出来 */
function stalledOf(t: TaskItem): number {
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
        return `${formatBytes(t.total)} · 这份文件 NAS 上已经有了，自动跳过`;
      }
      return `${formatBytes(t.total)} · 这份已经备份过了，自动跳过`;
    default:
      return `${formatBytes(t.total)} · ${
        t.sent === 0 ? '秒传命中，没走流量' : `实传 ${formatBytes(t.sent)}`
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
    uni.showToast({ title: '已暂停，已传的都在', icon: 'none' });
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
      tasks.persistPending();
      uni.showToast({ title: `已清理 ${removed} 条`, icon: 'none' });
    },
  });
}

/** 空队列时的出路。**按模式分流** —— 家人不能进相册页（那页是配置） */
function openBackup(): void {
  uni.reLaunch({ url: backupEntryPath(session.isAdmin) });
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="传输队列"
        :subtitle="connection.online ? connection.modeLabel : '未连接 NAS'"
        action="⟳"
        action-label="刷新"
        @action="tasks.commit"
      />

      <!-- 冷启动恢复提示：恢复完不自动开跑，流量是用户的 -->
      <view v-if="restored" class="banner warn">
        <text class="ico">↻</text>
        <view>
            <view class="t">已恢复 {{ restored }} 个未完成的任务</view>
          <view class="d">
            这些任务上次没传完。已经传上去的部分都还在，接着传只传剩下的，不会从头再来。
          </view>
        </view>
      </view>

      <!-- H5 刷新后无法续传的提示：File 句柄随页面销毁，只能重新选 -->
      <view v-if="unresumable" class="banner warn">
        <text class="ico">↺</text>
        <view>
          <view class="t">{{ unresumable }} 个任务需要重新选择文件</view>
          <view class="d">
            浏览器里选的文件在刷新页面后会失效，无法接着传。请回到对应页面重新选择这些文件。
          </view>
        </view>
      </view>

      <view v-if="!settings.hasProfile" class="banner warn" style="margin-bottom: 14px">
        <text class="ico">◈</text>
        <view>
          <view class="t">还没有连接 NAS</view>
          <view class="d">队列需要先知道往哪儿传。</view>
        </view>
      </view>

      <!-- 总进度：无论切到哪一组，这一屏都要回答「整体还剩多少」 -->
      <view class="card pad topline">
        <view class="ptop">
          <text class="pttl">{{ headline }}</text>
          <text class="ppct">{{ tasks.overallPercent }}%</text>
        </view>
        <ProgressBar :percent="tasks.overallPercent" :ok="s.pending + s.running === 0 && s.bytesTotal > 0" />
        <view class="pmeta">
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

        <view class="btnrow" style="margin-top: 14px">
          <view
            class="btn ghost"
            :class="{ disabled: !tasks.active && !canStart }"
            @tap="toggleRun"
          >
            {{ tasks.active ? '暂停' : canStart ? '继续' : '没有待传任务' }}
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
      <view class="seg" style="margin-top: 16px">
        <view class="item" :class="{ on: filter === 'active' }" @tap="filter = 'active'">
          进行中 {{ counts.active ? `(${counts.active})` : '' }}
        </view>
        <view class="item" :class="{ on: filter === 'failed' }" @tap="filter = 'failed'">
          失败 {{ counts.failed ? `(${counts.failed})` : '' }}
        </view>
        <view class="item" :class="{ on: filter === 'done' }" @tap="filter = 'done'">
          已完成 {{ counts.done ? `(${counts.done})` : '' }}
        </view>
      </view>

      <template v-if="list.length">
        <view class="rows">
          <view v-for="t in list" :key="t.id" :class="rowTone(t)" @tap="openDetail(t.id)">
            <view class="thumb" :class="TONE[t.state]">{{ ICON[t.state] }}</view>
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
                class="act danger"
                @tap.stop="cancelOne(t)"
              >
                取消
              </text>
              <text v-else class="act" @tap.stop="openDetail(t.id)">详情</text>
            </view>
          </view>
        </view>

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
          v-else-if="filter === 'failed'"
          icon="✓"
          title="没有失败的任务"
          desc="上次出错的都处理完了。"
        />
        <EmptyState
          v-else-if="filter === 'done'"
          icon="○"
          title="还没有完成记录"
          desc="传完之后，每一条都会带着落点和实际流量记在这里。"
        />
        <EmptyState
          v-else
          icon="⇅"
          title="队列里还没有东西"
          desc="去挑一批要存进家里的东西，入队后会显示在这里。"
          action-text="去挑内容"
          @action="openBackup"
        />
      </view>
    </view>

    <TabBar current="queue" />
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
.topline {
  margin-top: 14px;
}
.ptop {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.pttl {
  font-size: 15px;
  font-weight: 500;
}
.ppct {
  font-size: 22px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.pmeta {
  display: flex;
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
  font-size: 12px;
  color: var(--primary);
  padding: 6px 2px;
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
</style>
