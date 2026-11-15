<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import ChunkGrid from '../../components/ChunkGrid.vue';
import EmptyState from '../../components/EmptyState.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useTasksStore } from '../../stores/tasks';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatEta,
  formatRelative,
  formatSpeed,
  percent,
} from '../../shared/human';
import { missingChunks } from '../../shared/chunker';
import { PHASE_LABEL } from '../../shared/human';
import { STALL_ALERT_MS, stalledMsOf, type TaskState } from '../../core/queue';

/**
 * 传输详情。
 *
 * 这个页面存在的唯一理由，是把「断点续传」从一句技术描述变成看得见的东西。
 * 所以版面中心是**分片网格**而不是进度条：进度条只告诉你「还差 30%」，
 * 网格告诉你「这 30% 是哪几片，断网前的那些都还在」。
 *
 * 其余信息按「用户会不会采取行动」排序：
 *   失败原因 → 能不能重试 → 落点对不对 → 具体数字
 * 不采取行动的信息（哈希、uploadId）放最后，它们只在排查时才有用。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const tasks = useTasksStore();

const id = ref('');
const copied = ref(false);

/** 排查信息（内容指纹 / 服务端任务号）：纯开发者字段，默认收起 */
const showDebug = ref(false);

onLoad((query) => {
  id.value = String((query as Record<string, string> | undefined)?.id ?? '');
});

const task = computed(() => tasks.taskById(id.value));

// 阶段文案与队列页共用 shared/human 里的那一份。
// 各写一份的话，同一个内部状态在列表页和详情页会有两种说法。

const STATE_LABEL: Record<TaskState, string> = {
  pending: '等待开始',
  running: '传输中',
  done: '已完成',
  skipped: '已跳过',
  failed: '失败',
  canceled: '已取消',
};

const STATE_TONE: Record<TaskState, string> = {
  pending: 'warn',
  running: '',
  done: 'ok',
  skipped: 'ok',
  failed: 'err',
  canceled: 'warn',
};

const pct = computed(() => (task.value ? percent(task.value.done, task.value.total) : 0));

/** 阶段自身的进度：算哈希时进度条不能动，否则会给人「已经传完了」的错觉 */
const phasePct = computed(() => {
  const t = task.value;
  if (!t) return 0;
  if (t.phase === 'hashing') return percent(t.phaseDone, t.phaseTotal);
  if (t.phase === 'checking' || t.phase === 'done') return 100;
  return pct.value;
});

/**
 * 正在传的分片。
 *
 * 上传器按缺口顺序取片、并发取 3（queue 的 chunkConcurrency），
 * 所以「缺口里的前 3 片」就是真实在传的那几片——
 * 不需要额外上报在途集合，据此推算反而更准（上报会滞回一个往返）。
 */
const activeChunks = computed(() => {
  const t = task.value;
  if (!t || t.state !== 'running' || t.phase !== 'uploading' || t.chunksTotal === 0) return [];
  return missingChunks(t.chunksTotal, t.received).slice(0, 3);
});

const speed = computed(() => (task.value ? formatSpeed(tasks.speeds[task.value.id] ?? 0) : '—'));

const eta = computed(() => {
  const t = task.value;
  if (!t || t.state !== 'running') return '—';
  const sp = tasks.speeds[t.id] ?? 0;
  return formatEta(t.total - t.done, sp);
});

/**
 * 每秒推一次的「现在」，只为把停滞时长算出来。
 *
 * 详情页是用户点进来看「到底卡在哪」的地方 —— 这里只写一句「传输中」，
 * 等于让他回去截图问。既然上传内核已经把具体步骤报上来了
 * （task.step），就把「停在哪一步、停了多久」直接写在页面上。
 */
const now = ref(Date.now());
const ticker = setInterval(() => {
  if (task.value?.state === 'running') now.value = Date.now();
}, 1000);
onUnmounted(() => clearInterval(ticker));

const stalledFor = computed(() => (task.value ? stalledMsOf(task.value, now.value) : 0));

/** 停了很久时的一句话。没到阈值就是空串，模板里 v-if 直接吃掉 */
const stallNote = computed(() => {
  const t = task.value;
  if (!t || t.state !== 'running' || stalledFor.value < STALL_ALERT_MS) return '';
  const sec = Math.round(stalledFor.value / 1000);
  return `已经 ${sec} 秒没有推进，停在「${t.step ?? '未知步骤'}」。`;
});

const elapsed = computed(() => {
  const t = task.value;
  if (!t?.startedAt) return '—';
  return formatDuration(((t.finishedAt ?? Date.now()) - t.startedAt) / 1000);
});

const dir = computed(() => {
  const p = task.value?.remotePath ?? '';
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '/';
});

const hash = computed(() => task.value?.outcome?.sha256 ?? '');
const reason = computed(() => task.value?.outcome?.reason ?? '');

/**
 * 去重命中时那份**已有内容**的位置。非空即表示本次一个字节都没落盘。
 *
 * 有它才能把话说准：此时 remotePath 指向的是别处，不是用户选的落点。
 * 不区分的话，用户会对着一个自己没选过的目录发懵，甚至以为存错了地方。
 */
const dedupExisting = computed(() => {
  const o = task.value?.outcome;
  return o?.kind === 'dedup' ? o.existingPath ?? o.remotePath : '';
});

/** 「实际发送」那一行。零流量有两种成因，含义不同，不能都写「秒传」 */
const sentLabel = computed(() => {
  const t = task.value;
  if (!t) return '—';
  if (t.sent > 0) return formatBytes(t.sent);
  return dedupExisting.value ? '0 B（重复内容，未保存）' : '0 B（秒传）';
});

function copyPath(): void {
  const p = task.value?.remotePath;
  if (!p) return;
  uni.setClipboardData({
    data: p,
    success: () => {
      copied.value = true;
      setTimeout(() => { copied.value = false; }, 1600);
    },
  });
}

function retry(): void {
  if (!task.value) return;
  tasks.retry(task.value.id);
  if (connection.online) tasks.start();
  uni.showToast({ title: '已重新排入队列', icon: 'none' });
}

function cancel(): void {
  const t = task.value;
  if (!t) return;
  uni.showModal({
    title: '取消这个任务',
    content: '已经传上去的部分会保留。之后接着传，不会从头重来。',
    confirmText: '取消任务',
    success: (r) => { if (r.confirm) tasks.cancel(t.id); },
  });
}

function backToQueue(): void {
  uni.reLaunch({ url: '/pages/queue/index' });
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        :title="task ? task.file.name : '传输详情'"
        :subtitle="task ? STATE_LABEL[task.state] : ''"
        back
      />

      <template v-if="task">
        <view class="banner" :class="STATE_TONE[task.state]">
          <text class="ico">{{ task.state === 'failed' ? '!' : task.state === 'running' ? '⇅' : '✓' }}</text>
          <view>
            <view class="t">
              {{ STATE_LABEL[task.state] }}
              <text v-if="task.state === 'running'"> · {{ task.step || PHASE_LABEL[task.phase] }}</text>
            </view>
            <view class="d">
              <template v-if="task.state === 'failed'">{{ tasks.explain(task) }}</template>
              <template v-else-if="stallNote">{{ stallNote }}</template>
              <template v-else-if="task.state === 'canceled'">
                已取消。已经传上去的部分都还在，随时可以重排继续。
              </template>
              <template v-else-if="dedupExisting">
                同样内容 NAS 上已经有了，所以这一次没有重复保存 —— 一个字节没发，
                盘上也没多出文件。已有那份在：{{ dedupExisting }}
              </template>
              <template v-else-if="task.state === 'skipped'">
                这份已经备份过了，自动跳过——这是最省事的一种「成功」。
              </template>
              <template v-else-if="reason">{{ reason }}</template>
              <template v-else-if="task.state === 'done'">
                {{ task.sent === 0 ? '秒传命中，一个字节都没发出去。' : `实际发送 ${formatBytes(task.sent)}。` }}
              </template>
              <template v-else>正在接着传剩下的部分。</template>
            </view>
          </view>
        </view>

        <!-- 分片网格：本页的主角 -->
        <view class="sect">
          传输进度
          <text v-if="task.phase === 'hashing'" class="more">正在检查是否已经备份过</text>
        </view>
        <view class="card pad">
          <view class="ptop">
            <text class="pttl">
              {{ task.phase === 'hashing' ? '检查中' : task.chunksTotal ? `${task.received.length} / ${task.chunksTotal} 块已传好` : '还没开始传' }}
            </text>
            <text class="ppct">{{ task.phase === 'hashing' ? phasePct : pct }}%</text>
          </view>
          <ProgressBar :percent="task.phase === 'hashing' ? phasePct : pct" :ok="task.state === 'done' || task.state === 'skipped'" />
          <view class="pmeta">
            <text>{{ formatBytes(task.done) }} / {{ formatBytes(task.total) }}</text>
            <text v-if="task.state === 'running'">{{ speed }} · 剩 {{ eta }}</text>
            <text v-else>{{ task.state === 'done' ? formatRelative(task.finishedAt ?? 0) : '—' }}</text>
          </view>

          <!-- 分片网格只在主模式出现（方案 7.1 第 9 行）。
               家人看进度条就够了，「哪一块还没传」他要来没用 ——
               灰格子反而会被读成「文件坏了、传坏了」。数据不删，主模式照旧。 -->
          <template v-if="session.isAdmin">
            <view v-if="task.chunksTotal > 0" class="gridwrap">
              <ChunkGrid
                :total="task.chunksTotal"
                :received="task.received"
                :active="activeChunks"
              />
              <view v-if="task.phase === 'hashing'" class="note" style="margin-top: 14px">
                上传前先检查这份内容是否已经备份过。大文件这一步要读完整份数据，
                进度条会停一会儿——这是「跳过重复」换来的代价。
              </view>
            </view>
            <view v-else class="note" style="margin-top: 14px">
              开始上传后这里会出现小格子：每一格代表文件的一小块，
              绿色 = 已传好、灰色 = 还没传。断网重连后绿的不会丢，只接着传灰的。
            </view>
          </template>
        </view>

        <!-- 数字 -->
        <view class="sect">这一趟的数字</view>
        <view class="card pad">
          <view class="kv">
            <text>文件大小</text>
            <text class="v">{{ formatBytes(task.total) }}</text>
          </view>
          <view class="kv">
            <text>实际发送</text>
            <text class="v" :class="{ accent: task.sent === 0 && task.total > 0 }">
              {{ sentLabel }}
            </text>
          </view>
          <view class="kv">
            <text>小块进度</text>
            <text class="v">
              {{ task.chunksTotal ? `${task.received.length} / ${task.chunksTotal} 已传好` : '未开始' }}
            </text>
          </view>
          <view class="kv">
            <text>尝试次数</text>
            <text class="v">{{ task.attempts || 1 }} 次</text>
          </view>
          <view class="kv">
            <text>耗时</text>
            <text class="v">{{ elapsed }}</text>
          </view>
          <view class="kv">
            <text>开始时间</text>
            <text class="v">{{ task.startedAt ? formatDateTime(task.startedAt) : '未开始' }}</text>
          </view>
          <view v-if="task.errorCode" class="kv">
            <text>错误码</text>
            <text class="v mono">{{ task.errorCode }}{{ task.retryable === false ? '（不可重试）' : '' }}</text>
          </view>
        </view>

        <!-- 落点 -->
        <view class="sect">落在哪</view>
        <view class="card pad">
          <view class="pathrow" @tap="copyPath">
            <view class="pwrap">
              <text class="pdir">{{ dir }}/</text>
              <text class="pname">{{ task.file.name }}</text>
            </view>
            <text class="copybtn">{{ copied ? '已复制' : '复制' }}</text>
          </view>
          <view class="note" style="margin-top: 12px">
            落点在<text class="hl">入队时</text>就定死了。中途改同步设置不会让这条任务改道，
            否则同一批文件会一半落这、一半落那。
          </view>
          <view v-if="dedupExisting" class="note" style="margin-top: 10px">
            这个路径<text class="hl">不是</text>你选的落点 —— 同样内容 NAS 上早就有了，本次没有重复保存，
            所以上面显示的是那份已有内容的位置。想让它也在你选的目录里出现一份，
            去「我的 → 重复内容怎么办」打开「重复的文件也在你选的目录里保留一份」。
          </view>
          <view v-if="task.outcome?.renamed" class="note" style="margin-top: 10px">
            目标位置已有同名文件，自动改了个名字存下。改名后的路径就是上面这条。
          </view>
        </view>

        <!-- 排查信息：纯开发者字段，默认收起 -->
        <template v-if="hash || task.uploadId">
          <view class="sect">
            排查信息
            <text class="more" @tap="showDebug = !showDebug">{{ showDebug ? '收起' : '展开' }}</text>
          </view>
          <view v-if="showDebug" class="card pad">
            <view v-if="hash" class="kv">
              <text>内容指纹</text>
              <text class="v mono">{{ hash.slice(0, 16) }}…</text>
            </view>
            <view v-if="task.uploadId" class="kv">
              <text>服务端任务号</text>
              <text class="v mono">{{ task.uploadId }}</text>
            </view>
          </view>
        </template>

      </template>

      <view v-else class="rows">
        <EmptyState
          icon="○"
          title="找不到这条任务"
          desc="它可能已经被清理，或者页面是从一个过期的链接打开的。"
          action-text="回到队列"
          @action="backToQueue"
        />
      </view>
    </view>

    <view v-if="task" class="foot">
      <view class="btnrow">
        <view class="btn ghost" @tap="backToQueue">回队列</view>
        <view v-if="task.state === 'failed'" class="btn" @tap="retry">
          {{ task.retryable === false ? '仍然重试' : '重试' }}
        </view>
        <view v-else-if="task.state === 'running' || task.state === 'pending'" class="btn ghost" @tap="cancel">
          取消任务
        </view>
        <view v-else-if="task.state === 'canceled'" class="btn" @tap="retry">重新开始</view>
        <view v-else class="btn" @tap="backToQueue">看下一条</view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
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
.gridwrap {
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid var(--hair);
}
.accent {
  color: var(--primary);
}
.pathrow {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 13px;
  border-radius: var(--r-lg);
  background: var(--glass-2);
  border: 1px solid var(--glass-brd-2);
  box-shadow: var(--sh-in);
}
.pathrow:active {
  background: var(--glass-hi);
}
.pwrap {
  flex: 1;
  min-width: 0;
  word-break: break-all;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.65;
}
.pdir {
  color: var(--muted);
}
.pname {
  color: var(--text);
  font-weight: 500;
}
.copybtn {
  flex: none;
  font-size: 12px;
  color: var(--primary);
  font-family: var(--font);
}
</style>
