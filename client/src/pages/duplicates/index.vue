<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useStartupLoad } from '../../platform/startup';
import AppHeader from '../../components/AppHeader.vue';
import EmptyState from '../../components/EmptyState.vue';
import Skeleton from '../../components/Skeleton.vue';
import { useConnectionStore } from '../../stores/connection';
import { formatBytes, formatCount, formatRelative } from '../../shared/human';
import type { DuplicateGroup, DuplicatesResponse } from '../../api/types';

/**
 * 重复文件清理。
 *
 * 「重复上传要帮我去重」这个需求有两个方向，缺一不可：
 *   ① 别再重复**传**进来 —— 服务端的 init/complete 判定（见 dedupMode）
 *   ② 已经把重复**存**下来的，找出来清掉 —— 就是这一页
 *
 * 只有①的话，用户看得到「以后不会了」，却收拾不了「已经有的」，
 * 而后者往往才是他来提这个需求的原因：盘上已经躺着几个 G 的重复照片。
 *
 * 三个刻意的地方：
 *
 * ① **判定只看内容，不看文件名。** 同名不同内容是另一回事（那是同名冲突）；
 *    **不同名同内容**才是重复 —— 而它恰恰是「同一张照片出现在两个月份分组里」
 *    那种情况，靠文件名根本发现不了。
 *
 * ② **清理走回收站，不是物理删除。** 用户点这个按钮时多半只是想省空间，
 *    而「留哪一份」是算法替他做的判断。判断错了还有 30 天可以反悔。
 *
 * ③ **默认留最早上传的那份。** 它最可能是用户最初归档进来的，
 *    后面落下来的（重传、硬链接出来的）才是冗余。
 */
const connection = useConnectionStore();

const data = ref<DuplicatesResponse | null>(null);
const startup = useStartupLoad();
const { loading, waiting: startupWaiting, timedOut: startupTimedOut } = startup;
const loadError = ref('');
const busy = ref(false);
/** 当前展开明细的那一组。一次只开一个 —— 同时铺开几十组会让页面失控 */
const opened = ref('');

onShow(() => {
  void load();
});

async function load(): Promise<void> {
  await startup.run(async (isCurrent) => {
    const client = connection.client;
    if (!client) return;
    loadError.value = '';
    try {
      const next = await client.listDuplicates();
      if (isCurrent()) data.value = next;
    } catch (e) {
      if (!isCurrent()) return;
      loadError.value = e instanceof Error ? e.message : String(e);
      data.value = null;
    }
  });
}

const groups = computed<DuplicateGroup[]>(() => data.value?.groups ?? []);
const hasAny = computed(() => groups.value.length > 0);

/**
 * 底部操作区是否出现。
 *
 * 单独提出来是因为 `.foot` 必须是 `.page` 的直接子元素（见 glass.css 的注释：
 * 它在 `.body` 里的话，内容不满一屏时 sticky 不会把它顶到底部，
 * 按钮会卡在页面中间）。所以它没法待在 body 里的那串 v-if 里，
 * 只能在外面把条件重述一遍 —— 用 computed 而不是把表达式抄第二遍。
 */
const canClean = computed(() => Boolean(connection.client) && !loadError.value && hasAny.value);

function toggle(sha: string): void {
  opened.value = opened.value === sha ? '' : sha;
}

/** 这一组里会被保留的那份（copies 按新→旧排，所以最后一项最早） */
function keepOf(g: DuplicateGroup): string {
  return g.copies[g.copies.length - 1]?.path ?? '';
}

// —— 清理 ——

/**
 * 逐组清理。**单项失败不中断整批** ——
 * 一份文件移不动（权限、已被外部移走）不该让用户卡在「有一组永远清不掉，
 * 于是剩下的也清不了」上面。
 */
async function runClean(shaList: string[]): Promise<void> {
  const client = connection.client;
  if (!client || busy.value || !shaList.length) return;
  busy.value = true;

  let freed = 0;
  let moved = 0;
  const problems: string[] = [];

  try {
    for (const sha of shaList) {
      try {
        const r = await client.resolveDuplicates(sha);
        freed += r.freedBytes;
        moved += r.trashed.length;
        for (const f of r.failed ?? []) problems.push(`${f.path}（${f.message}）`);
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e));
      }
    }
  } finally {
    busy.value = false;
  }

  await load();

  if (problems.length) {
    // 有失败项时把数量与第一条原因摆出来，别只说「部分失败」
    uni.showModal({
      title: `清理了 ${moved} 份，还有 ${problems.length} 项没成功`,
      content: `${problems.slice(0, 5).join('\n')}${problems.length > 5 ? `\n…还有 ${problems.length - 5} 项` : ''}`,
      showCancel: false,
      confirmText: '知道了',
    });
    return;
  }
  uni.showToast({
    title: moved ? `已清理 ${moved} 份，省出 ${formatBytes(freed)}` : '没有需要清理的',
    icon: 'none',
    duration: 2400,
  });
}

function cleanOne(g: DuplicateGroup): void {
  const keep = keepOf(g);
  uni.showModal({
    title: '只留一份',
    content:
      `这一组有 ${g.count} 份，内容完全相同。\n\n` +
      `保留最早的那份：\n${keep}\n\n` +
      `其余 ${g.count - 1} 份（${formatBytes(g.wastedBytes)}）会移进回收站，` +
      `${data.value?.retentionDays ?? 30} 天内都能恢复。`,
    confirmText: '清理',
    success: (r) => {
      if (r.confirm) void runClean([g.sha256]);
    },
  });
}

function cleanAll(): void {
  const total = data.value?.totalWastedBytes ?? 0;
  uni.showModal({
    title: '清理全部重复',
    content:
      `将处理 ${groups.value.length} 组，每组只保留最早上传的那一份。\n\n` +
      `预计省出 ${formatBytes(total)}，被清掉的文件全部进回收站，` +
      `${data.value?.retentionDays ?? 30} 天内可恢复。`,
    confirmText: '全部清理',
    confirmColor: '#e24b4a',
    success: (r) => {
      if (r.confirm) void runClean(groups.value.map((g) => g.sha256));
    },
  });
}

function openConnect(): void {
  uni.navigateTo({ url: '/pages/connect/index' });
}
</script>

<template>
  <view class="page">
    <view class="body">
      <AppHeader
        title="重复文件"
        :subtitle="data ? `${formatCount(data.groupCount)} 组` : '—'"
        action="⟳"
        action-label="重新扫描"
        @action="load"
      />

      <view v-if="startupWaiting" class="card startup-state">
        <view class="note" style="margin: 0">{{ startupTimedOut ? '正在连接 NAS，请稍候…' : '正在读取…' }}</view>
      </view>
      <EmptyState
        v-else-if="!connection.client"
        icon="☁"
        title="还没有连上 NAS"
        desc="重复文件要拿 NAS 上的归档来比对，连上之后才有得看。"
        action-text="去连接"
        @action="openConnect"
      />

      <template v-else>
        <view v-if="loadError" class="banner err">
          <text class="ico">!</text>
          <view style="flex: 1; min-width: 0">
            <view class="t">读不到重复清单</view>
            <view class="d">{{ loadError }}</view>
          </view>
        </view>

        <Skeleton v-else-if="loading && !data" :rows="3" />

        <template v-else-if="data">
          <!-- 没有重复时，把「为什么没有」也讲清楚，避免用户以为没扫到 -->
          <EmptyState
            v-if="!hasAny"
            icon="✓"
            title="没有重复文件"
            desc="NAS 上每一份内容的存档都只有一处。新上传的东西也会自动按内容去重，不会再堆出重复。"
          />

          <template v-else>
            <view class="metrics">
              <view class="metric">
                <text class="l">重复的文件</text>
                <text class="v">{{ formatCount(data.groupCount) }}</text>
              </view>
              <view class="metric">
                <text class="l">可省出</text>
                <text class="v accent">{{ formatBytes(data.totalWastedBytes) }}</text>
              </view>
            </view>

            <view class="note" style="margin-top: 12px">
              按文件<text class="hl">内容本身</text>判断，不看文件名。所以「同一张照片存进了两个相册」
              这类重复也能找出来；反过来，名字一样但内容不同不会被误判。
              清理时每组只保留<text class="hl">最早上传</text>的那一份，其余进回收站。
            </view>

            <view class="sect">这些内容存了不止一份</view>
            <view class="rows">
              <view v-for="g in groups" :key="g.sha256" class="row wrap">
                <view class="main" @tap="toggle(g.sha256)">
                  <view class="n">{{ g.copies[0]?.path.split('/').pop() || g.sha256.slice(0, 12) }}</view>
                  <view class="m">
                    {{ formatBytes(g.size) }} · 存了 {{ g.count }} 份 ·
                    可省 <text class="ok">{{ formatBytes(g.wastedBytes) }}</text>
                  </view>
                </view>

                <view class="acts">
                  <text class="chevbtn" @tap="toggle(g.sha256)">
                    {{ opened === g.sha256 ? '收起' : '看在哪' }}
                  </text>
                  <view class="btn sm" :class="{ dis: busy }" @tap="cleanOne(g)">
                    {{ busy ? '…' : '只留一份' }}
                  </view>
                </view>

                <view v-if="opened === g.sha256" class="detail">
                  <view
                    v-for="c in g.copies"
                    :key="c.path"
                    class="copy"
                    :class="{ keep: c.path === keepOf(g) }"
                  >
                    <view class="cp">
                      <text class="badge">{{ c.path === keepOf(g) ? '保留' : '移除' }}</text>
                      <text class="path">{{ c.path }}</text>
                    </view>
                    <view class="cm">
                      {{ formatBytes(c.size) }} ·
                      {{ c.uploadedAt ? formatRelative(c.uploadedAt) + '上传' : '时间未知' }}
                    </view>
                  </view>
                </view>
              </view>
            </view>
          </template>
        </template>
      </template>
    </view>

    <view v-if="canClean" class="foot">
      <view class="btnrow">
        <view class="btn" :class="{ dis: busy }" @tap="cleanAll">
          {{ busy ? '正在清理…' : `全部清理，省出 ${formatBytes(data?.totalWastedBytes ?? 0)}` }}
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
/* 一行里既要放摘要又要放两个操作，所以 row 允许换行：
   窄屏上操作会落到第二行，而不是把摘要挤成一条竖线 */
.row.wrap {
  display: block;
  padding: 14px 16px;
}

.row.wrap .main {
  min-width: 0;
}

.row.wrap .n {
  font-size: 15px;
  font-weight: 600;
  word-break: break-all;
}

.row.wrap .m {
  font-size: 12px;
  color: var(--muted);
  margin-top: 3px;
  line-height: 1.6;
}

.acts {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}

.chevbtn {
  font-size: 13px;
  color: var(--primary-dark);
  padding: 6px 2px;
}

.btn.sm {
  padding: 7px 14px;
  font-size: 13px;
  border-radius: 999px;
}

.btn.dis {
  opacity: 0.55;
}

/* 明细：每一份的落点。保留的那份标绿、移除的标灰，
   让用户在点「清理」之前就能确认「留下的确实是我想要的那份」 */
.detail {
  margin-top: 12px;
  border-top: 1px solid var(--glass-brd);
  padding-top: 10px;
}

.copy {
  padding: 8px 0;
}

.copy.keep .path {
  color: var(--muted);
}

.cp {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.badge {
  flex: none;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--track);
  color: var(--sub);
}

.copy.keep .badge {
  background: var(--primary-soft);
  color: var(--primary-dark);
}

.path {
  font-size: 12px;
  line-height: 1.6;
  word-break: break-all;
  color: var(--sub);
}

.cm {
  font-size: 11px;
  color: var(--muted);
  margin-top: 3px;
  padding-left: 44px;
}

.mono {
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 11px;
}

.ok {
  color: var(--primary-dark);
}
</style>
