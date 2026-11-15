<script setup lang="ts">
import { computed } from 'vue';

/**
 * 分片网格 —— 把「断点续传」从一句技术描述变成一眼能懂的东西。
 *
 * 绿块 = 已落盘，蓝块 = 正在传，灰块 = 等续传。
 * 这是整个 App 里唯一能让用户「看见」续传价值的地方：
 * 断网再连上时，绿色还在，只有灰块在变绿——比任何文案都有说服力。
 *
 * 两处细节：
 *   ① 超过上限就按比例抽样，否则 4 GB 视频会有上万个格子，渲染直接卡死；
 *   ② 抽样时「是否已落盘」按块内含任一未完成分片即视为未完成，
 *      宁可显示得保守一点，也不要让人以为快好了结果还差很多。
 */
const props = withDefaults(
  defineProps<{
    total: number;
    received: readonly number[];
    /** 正在传的分片索引 */
    active?: readonly number[];
    /** 最多渲染多少格 */
    maxCells?: number;
  }>(),
  { active: () => [], maxCells: 200 },
);

const cells = computed(() => {
  const total = Math.max(0, props.total);
  if (total === 0) return [] as { index: number; state: 'd' | 'a' | 'w' }[];

  const done = new Set(props.received.filter((i) => i >= 0 && i < total));
  const running = new Set(props.active.filter((i) => i >= 0 && i < total));

  if (total <= props.maxCells) {
    return Array.from({ length: total }, (_, index) => ({
      index,
      state: done.has(index) ? ('d' as const) : running.has(index) ? ('a' as const) : ('w' as const),
    }));
  }

  // 抽样：每 group 个分片并成一格
  const group = Math.ceil(total / props.maxCells);
  const out: { index: number; state: 'd' | 'a' | 'w' }[] = [];
  for (let start = 0; start < total; start += group) {
    const end = Math.min(total, start + group);
    let allDone = true;
    let anyRunning = false;
    for (let i = start; i < end; i += 1) {
      if (!done.has(i)) allDone = false;
      if (running.has(i)) anyRunning = true;
    }
    out.push({ index: start, state: allDone ? 'd' : anyRunning ? 'a' : 'w' });
  }
  return out;
});

const doneCount = computed(() => props.received.filter((i) => i >= 0 && i < props.total).length);
/** 抽样时格子数不等于分片数，进度文案要说清是「块」还是「片」 */
const sampled = computed(() => props.total > props.maxCells);
</script>

<template>
  <view>
    <view class="grid">
      <view v-for="c in cells" :key="c.index" class="cell" :class="c.state" />
    </view>
    <view class="legend">
      <view class="item"><view class="dot d" />已落盘</view>
      <view class="item"><view class="dot a" />传输中</view>
      <view class="item"><view class="dot w" />待续传</view>
      <text class="count">{{ doneCount }} / {{ total }}{{ sampled ? ' 片（网格已抽样显示）' : ' 片' }}</text>
    </view>
  </view>
</template>

<style scoped>
.dot.d {
  background: var(--primary);
}
.dot.a {
  background: #85b7eb;
}
.dot.w {
  background: var(--track);
}
.count {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}
</style>
