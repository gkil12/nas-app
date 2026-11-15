<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import TabBar from '../../components/TabBar.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import { useConnectionStore } from '../../stores/connection';
import { useSessionStore } from '../../stores/session';
import { useSettingsStore } from '../../stores/settings';
import { useTasksStore } from '../../stores/tasks';
import { previewPath } from '../../shared/plan';
import { CONTENT_PATH, backupEntryPath } from '../../shared/routes';
import {
  formatBytes,
  formatCount,
  formatDuration,
  formatEta,
  formatRelative,
  formatSpeed,
} from '../../shared/human';
import type { StatsResponse } from '../../api/types';
import type { TaskItem } from '../../core/queue';

/**
 * 概览。
 *
 * 整屏只回答用户真正关心的三件事：**传完了吗、还剩多少、走没走流量。**
 * 所以顶部不是「欢迎回来」，而是三块硬数字：
 *   ① 已归档总量与文件数（来自服务端，跨设备一致）
 *   ② 本次会话的秒传跳过量（本地账本 + 服务端命中，零流量）
 *   ③ 当前走的是内网还是公网（决定了会不会吃流量）
 *
 * 没用环形进度图，用了胶囊进度条：进度环在 30% 和 70% 的视觉差异远小于
 * 同宽度的条形，而这个页面需要的是「一眼看出还差多少」。
 */
const connection = useConnectionStore();
const session = useSessionStore();
const settings = useSettingsStore();
const tasks = useTasksStore();

const serverStats = ref<StatsResponse | null>(null);
const statsError = ref('');

onShow(() => {
  void refresh();
});

async function refresh(): Promise<void> {
  if (!connection.client) return;
  statsError.value = '';
  try {
    serverStats.value = await connection.client.stats();
  } catch (e) {
    // 归档统计拿不到时不静默：概览下半段会缺一块，得说清为什么
    serverStats.value = null;
    statsError.value = e instanceof Error ? e.message : String(e);
  }
  await tasks.commit();
}

const archived = computed(() => serverStats.value);
const s = computed(() => tasks.stats);

const pendingLabel = computed(() => {
  const { pending, running } = s.value;
  if (running > 0) return `${running} 个传输中`;
  if (pending > 0) return `${pending} 个待传`;
  return '全部完成';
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

/** 落点摘要：每个已配置的源显示它当前会落到哪，一眼确认有没有配错 */
const targetRows = computed(() =>
  Object.entries(settings.targets).map(([sourceId, spec]) => ({
    sourceId,
    path: previewPath(spec, { fileName: 'IMG_2049.HEIC', takenAt: Date.now() }),
    rule: spec.rule,
  })),
);

/** 是否已经给至少一个来源挑过落点 */
const hasTargets = computed(() => Object.keys(settings.targets).length > 0);

/**
 * 上手三步。新用户（尤其小白）最大的坑不是「连不上」，而是「连上了却不知道
 * 下一步要挑落点，于是去相册页点了备份、结果落进了默认目录」。
 * 所以这里把「连接 → 挑落点 → 备份」排成一条进度条，前两步没走完就一直显示，
 * 走完就隐去，把版面还给正常首页。
 */
const STEPS = [
  {
    key: 'connect',
    short: '连接',
    title: '把 App 连上你的 NAS',
    desc: '填一次地址和令牌即可。数据只在你的手机和 NAS 之间走，不经过任何第三方。',
    cta: '开始连接',
    go: openConnect,
  },
  {
    key: 'target',
    short: '挑落点',
    title: '告诉它照片存到哪',
    desc: '在「家庭配置」里给微信、QQ 和相册各指定一个 NAS 目录，之后点「备份」就会自动存进去。',
    cta: '去家庭配置',
    go: openFamilyConfig,
  },
  {
    key: 'backup',
    short: '备份',
    title: '开始备份',
    desc: '去相册或文件页，选好要存的东西，点一下底下的按钮就开始传了。',
    cta: '去备份',
    go: openBackup,
  },
] as const;

/** 当前进行到第几步。-1 表示已经走完，不显示引导 */
const stepIndex = computed<number>(() => {
  if (!settings.hasProfile) return 0;
  // 已配对但连不上：先把连接修好，别急着引导去挑落点
  if (!connection.online) return 0;
  if (!hasTargets.value) return 1;
  return -1;
});

const recent = computed(() =>
  tasks.tasks
    .filter((t) => t.finishedAt)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, 5),
);

/**
 * 任务行中间那一段的文案。
 *
 * 零流量有两种成因，含义不同，不能都写「秒传跳过」：
 * 秒传是「别处有一份，链接/复制过来」，目录里是看得见文件的；
 * 去重是「别处有一份，本次干脆不存」，目录里没有它。
 * 后者正是用户提「重复上传要帮我去重」时想看的那件事。
 */
function sentText(t: TaskItem): string {
  if (t.sent > 0) return `传了 ${formatBytes(t.sent)}`;
  return t.outcome?.kind === 'dedup' ? '重复内容，未保存' : '秒传跳过';
}

function openQueue(): void {
  uni.reLaunch({ url: '/pages/queue/index' });
}

/**
 * 「去备份」的唯一落点，**按模式分流**（方案 7.1 第 1/2 行）。
 *
 * 副模式绝不能进相册页：那一页里有 4 个来源开关和各自的落点选择器，
 * 是管理员的东西。家人顺着首页那个按钮走进去，会看到一屏「规则 / 模板 / 变量」，
 * 而他只是想把这批照片存下去 —— 于是要么不敢动，要么动了别人的配置。
 */
function openBackup(): void {
  uni.reLaunch({ url: backupEntryPath(session.isAdmin) });
}

function openContent(): void {
  uni.reLaunch({ url: CONTENT_PATH });
}

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}

function openFamilyConfig(): void {
  uni.navigateTo({ url: '/pages/family-config/index' });
}

function openDetail(id: string): void {
  uni.navigateTo({ url: `/pages/detail/index?id=${encodeURIComponent(id)}` });
}

const STATUS_TONE = {
  online: 'ok',
  connecting: 'warn',
  offline: 'warn',
  error: 'err',
  idle: 'warn',
} as const;
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="NAS 同步"
        :subtitle="connection.online ? connection.modeLabel : '未连接'"
        action="⟳"
        action-label="刷新"
        @action="refresh"
      />

      <!-- ———————————————— 副模式：「备份」页 ————————————————
           家人打开这一页只回答两个问题：**连上了吗**、**传完了吗**。
           三步引导（第二步是「挑落点」）、落点路径、「存储卷剩余 / 未合并任务」
           都不在这里 —— 前者是管理员要走的流程，后者是运维参数（方案 7.1 第 1/10 行）。 -->
      <template v-if="!session.isAdmin">
        <view class="banner" :class="STATUS_TONE[connection.status]">
          <text class="ico">{{ connection.online ? '✓' : '!' }}</text>
          <view>
            <view class="t">{{ connection.online ? '已连接' : '连接异常' }}</view>
            <view class="d">{{ connection.message }}</view>
          </view>
        </view>

        <!-- 主按钮。还没连上时**不装作能用**：「开始备份」点了只会弹一句连接失败，
             而页面上没有任何入口去填地址或扫码 —— 这是小白最容易卡死的地方
             （副模式的「连接设置」在「我的」页是 adminOnly，他看不到）。

             写成两个 <template> 分支而不是「按钮 v-if + hint v-if + 按钮 v-else」：
             后者里那个 `v-else` 实际配对的是**紧邻的 hint**（v-if 链只认相邻兄弟），
             此时结论碰巧一样，但读代码的人会以为它配的是按钮 —— 一旦有人
             给 hint 换个条件，按钮就会跟着一起塌掉。 -->
        <template v-if="connection.online">
          <view class="btn backup-cta" @tap="openContent">开始备份</view>
          <view class="cta-hint">从手机相册、微信或 QQ 里，挑要存进家里的东西</view>
        </template>
        <template v-else>
          <view class="btn backup-cta" @tap="openConnect">
            {{ settings.hasProfile ? '重新连接家里的 NAS' : '扫码加入家庭' }}
          </view>
          <view class="cta-hint">
            {{ settings.hasProfile
              ? '地址没变的话，点一下就会自动重连'
              : '让管理员在你家 NAS 的 App 里生成一个邀请码' }}
          </view>
        </template>

        <!-- 存放位置还没准备好：提前说，别等按下去才报错。
             条件是「连上了 且 没分配」—— 未连接时也说这句，会把「没连上」
             误导成「管理员没给我分配」，家人于是去催管理员，而问题在自己手机上。 -->
        <view v-if="connection.online && !session.storageReady" class="note warn">
          <text class="hl">管理员还没给你分配存放位置</text>
          <text class="sub">等他在「成员 → 存储文件夹」里点一次「创建并分配」，你就可以备份了。</text>
        </view>

        <!-- 正在传 / 待传 / 失败。只有真有任务时才占版面 -->
        <template v-if="s.pending + s.running + s.failed > 0">
          <view class="sect">
            本次同步
            <text class="more" @tap="openQueue">查看队列</text>
          </view>
          <view class="card pad">
            <view class="ptop">
              <text class="pttl">{{ pendingLabel }}</text>
              <text class="ppct">{{ tasks.overallPercent }}%</text>
            </view>
            <ProgressBar :percent="tasks.overallPercent" :ok="tasks.overallPercent >= 100" />
            <view class="pmeta">
              <text>{{ overallLabel }}</text>
              <text v-if="s.running > 0">{{ speedLabel }} · 剩 {{ etaLabel }}</text>
              <text v-else>—</text>
            </view>
            <view class="btnrow" style="margin-top: 12px">
              <button class="btn ghost" @tap="openQueue">
                {{ s.failed > 0 ? `有 ${s.failed} 项没传成功，去看看` : '查看队列' }}
              </button>
            </view>
          </view>
        </template>

        <!-- 已存到 NAS 上的总量。只给这一个数字：「存储卷剩余」「未合并的上传任务」
             是管理员排障用的，对家人只是噪声（方案 7.1 第 10 行） -->
        <view v-if="archived" class="rows">
          <view class="row">
            <view class="grow">
              <text class="ttl">NAS 上已存 {{ formatCount(archived.files) }} 个文件</text>
              <text class="sub">{{ formatBytes(archived.bytes) }}</text>
            </view>
          </view>
        </view>
      </template>

      <!-- ———————————————— 主模式：管理台概览 ———————————————— -->
      <!-- 条件写成与副模式块**互补**（`isAdmin` / `!isAdmin`），而不是靠
           `v-else` 去接：中间隔着注释与后续可能插入的块，`v-else` 一旦断了链，
           结果是两套界面同时渲染，而不是报错。 -->
      <!-- 上手引导：连接 → 挑落点 → 备份。前两步没走完就显示 -->
      <template v-if="session.isAdmin && stepIndex >= 0">
        <view class="onboard">
          <view class="osteps">
            <template v-for="(s, i) in STEPS" :key="s.key">
              <view class="ostep" :class="{ done: i < stepIndex, cur: i === stepIndex }">
                <text class="odot">{{ i < stepIndex ? '✓' : i + 1 }}</text>
                <text class="osl">{{ s.short }}</text>
              </view>
              <view v-if="i < STEPS.length - 1" class="oline" :class="{ filled: i < stepIndex }" />
            </template>
          </view>
          <view class="ocur">
            <view class="ot">第 {{ stepIndex + 1 }} 步 · {{ STEPS[stepIndex].title }}</view>
            <view class="od">{{ STEPS[stepIndex].desc }}</view>
          </view>
          <view class="btn" style="margin-top: 14px" @tap="STEPS[stepIndex].go">
            {{ STEPS[stepIndex].cta }}
          </view>
        </view>
      </template>

      <template v-else-if="session.isAdmin">
        <view class="banner" :class="STATUS_TONE[connection.status]">
          <text class="ico">{{ connection.online ? '✓' : '!' }}</text>
          <view>
            <view class="t">{{ connection.online ? '已连接' : '连接异常' }}</view>
            <view class="d">{{ connection.message }}</view>
          </view>
        </view>

        <view v-if="statsError" class="banner err" style="margin-top: 12px">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">读不到 NAS 归档统计</view>
            <view class="d">{{ statsError }}</view>
          </view>
        </view>

        <!-- 本次会话的实时进度 -->
        <view class="sect">
          本次同步
          <text class="more" @tap="openQueue">查看队列</text>
        </view>
        <view class="card pad">
          <view class="ptop">
            <text class="pttl">{{ pendingLabel }}</text>
            <text class="ppct">{{ tasks.overallPercent }}%</text>
          </view>
          <ProgressBar :percent="tasks.overallPercent" :ok="tasks.overallPercent >= 100" />
          <view class="pmeta">
            <text>{{ overallLabel }}</text>
            <text v-if="s.running > 0">{{ speedLabel }} · 剩 {{ etaLabel }}</text>
            <text v-else>—</text>
          </view>

          <view class="metrics" style="margin-top: 14px">
            <view class="metric">
              <view class="l">已传</view>
              <view class="v">{{ formatBytes(s.bytesSent) }}</view>
            </view>
            <view class="metric">
              <view class="l">秒传省下</view>
              <view class="v accent">{{ formatBytes(s.instantSaved) }}</view>
            </view>
            <view class="metric">
              <view class="l">失败</view>
              <view class="v" :class="{ danger: s.failed > 0 }">{{ s.failed }}</view>
            </view>
          </view>

          <!-- 秒传省下的流量是这类产品最能打动人的数字，单独解释一句。
               零流量有两种成因：秒传会链接一份到目标位置，去重则根本不存 ——
               后者意味着盘上真的只有一份，值得单独说出来。 -->
          <view v-if="s.instantSaved > 0" class="note instantnote">
            有 {{ formatBytes(s.instantSaved) }} 的内容 NAS 上已经有了，
            <text class="ok">一个字节都没发出去</text>。
            <template v-if="s.dedupFiles > 0">
              其中 {{ formatCount(s.dedupFiles) }} 个（{{ formatBytes(s.dedupBytes) }}）
              内容完全重复，已直接跳过、没有重复保存。
            </template>
            <template v-else>同卷内服务端走硬链接，也不额外占空间。</template>
          </view>
        </view>

        <!-- 服务端侧的归档总量：跨设备一致，是「已备份」的权威口径 -->
        <view v-if="archived" class="sect">NAS 上的归档</view>
        <view v-if="archived" class="card pad">
          <view class="kv">
            <text>已归档文件</text>
            <text class="v">{{ formatCount(archived.files) }} 个 · {{ formatBytes(archived.bytes) }}</text>
          </view>
          <view class="kv">
            <text>存储卷剩余</text>
            <text class="v">{{ formatBytes(archived.space.free ?? 0) }}</text>
          </view>
          <view class="kv">
            <text>未合并的上传任务</text>
            <text class="v">{{ archived.openUploads }}</text>
          </view>
        </view>

        <!-- 落点摘要：每个源落哪，一行一个，配错了立刻看得见 -->
        <view class="sect">
          落点
          <text class="more" @tap="openAlbum">去调整</text>
        </view>
        <view v-if="targetRows.length" class="rows">
          <view v-for="t in targetRows" :key="t.sourceId" class="row">
            <view class="thumb">▣</view>
            <view class="main">
              <view class="n">{{ t.sourceId }}</view>
              <view class="m mono">{{ t.path }}</view>
            </view>
          </view>
        </view>
        <view v-else class="rows">
          <view class="row">
            <view class="main">
              <view class="n" style="color: var(--muted)">还没有指定落点</view>
              <view class="m">去「相册」或「文件」页，给每个来源挑一个 NAS 目录</view>
            </view>
          </view>
        </view>

        <!-- 最近记录 -->
        <template v-if="recent.length">
          <view class="sect">
            最近
            <text class="more" @tap="openQueue">全部</text>
          </view>
          <view class="rows">
            <view
              v-for="t in recent"
              :key="t.id"
              class="row tap"
              @tap="openDetail(t.id)"
            >
              <view
                class="thumb"
                :class="t.state === 'failed' ? 'r' : t.state === 'skipped' ? 'g' : ''"
              >
                {{ t.state === 'failed' ? '!' : t.state === 'skipped' ? '≡' : '✓' }}
              </view>
              <view class="main">
                <view class="n">{{ t.file.name }}</view>
                <view class="m">
                  {{ formatBytes(t.total) }} ·
                  {{ sentText(t) }} ·
                  {{ formatRelative(t.finishedAt ?? 0) }}
                </view>
              </view>
              <text class="tag" :class="t.state === 'failed' ? 'danger' : ''">
                {{ t.state === 'failed' ? '失败' : t.outcome?.kind === 'dedup' ? '已去重' : t.state === 'skipped' ? '已存在' : '完成' }}
              </text>
            </view>
          </view>
        </template>
      </template>
    </view>

    <TabBar current="index" />
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  flex: none;
}
/* 副模式唯一的主按钮。做得比一般按钮大一圈：这一页的答案只有一个 */
.backup-cta {
  margin-top: 18px;
  padding: 17px;
  font-size: 16px;
  text-align: center;
}
.cta-hint {
  margin-top: 9px;
  text-align: center;
  font-size: 12px;
  color: var(--muted);
}
/* 上手引导卡片 */
.onboard {
  margin-top: 14px;
  padding: 16px;
  border-radius: var(--r-xl);
  background: var(--card);
  border: 1px solid var(--glass-brd-2);
  box-shadow: var(--sh-1);
}
.osteps {
  display: flex;
  align-items: center;
}
.ostep {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.odot {
  flex: none;
  width: 22px;
  height: 22px;
  line-height: 22px;
  text-align: center;
  border-radius: 50%;
  font-size: 12px;
  color: var(--muted);
  background: rgba(16, 24, 40, 0.06);
}
.ostep.done .odot {
  color: #fff;
  background: var(--primary);
}
.ostep.cur .odot {
  color: #fff;
  background: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-soft);
}
.osl {
  font-size: 12px;
  color: var(--muted);
}
.ostep.done .osl {
  color: var(--sub);
}
.ostep.cur .osl {
  color: var(--text);
  font-weight: 500;
}
.oline {
  flex: 1;
  height: 1px;
  margin: 0 10px;
  background: var(--hair);
}
.oline.filled {
  background: var(--primary-line);
}
.ocur {
  margin-top: 14px;
}
.ot {
  font-size: 15px;
  font-weight: 500;
}
.od {
  margin-top: 4px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.7;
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
.instantnote {
  margin-top: 12px;
  line-height: 1.7;
}
.instantnote .ok {
  color: var(--primary-dark);
  font-weight: 500;
}
.mono {
  font-family: var(--mono);
  font-size: 11.5px;
}
</style>
