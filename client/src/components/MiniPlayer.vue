<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { usePlayerStore } from '../stores/player';
import { haptic } from '../platform/haptic';
import { formatClock } from '../shared/human';
import { ratioFromX, secondsFromRatio, trackOf } from '../shared/scrub';

/**
 * 迷你播放条 —— 播放器收起后的常驻控制。
 *
 * 位置与几何刻意跟底部导航**一模一样**（同一组内缩 14px、同一个胶囊半径、
 * 同一档玻璃）：两块并排悬浮的面板如果宽度或圆角差一点，看起来就像
 * 「没对齐的两个人」。间距固定 8px，正好等于导航与屏幕底的那一条缝。
 *
 * 不放在 `<view class="tabbar">` 里面，而是与它平级：
 * 导航自己带 `backdrop-filter`，而那会给它的**后代**建立包含块，
 * 于是 `position: fixed` 的子元素会改以导航为参照 —— 迷你条就会跑到导航内部去。
 */
const player = usePlayerStore();

// 冷启动续听：只恢复成暂停态，绝不自动播（见 stores/player.ts 的 restore）
onMounted(() => {
  void player.restore();
});

const livePercent = computed(() => {
  if (!player.duration) return 0;
  return Math.min(100, Math.max(0, (player.position / player.duration) * 100));
});

/**
 * 拖动中的临时比例（0–100）。null = 没在拖，显示真实进度。
 *
 * 为什么不边拖边 seek：每拖一帧就 seek 会让音频上下文反复重新缓冲，
 * 听感上是一串爆音；而只显示预览、松手才 seek，手指与数字仍然跟手。
 */
const dragPercent = ref<number | null>(null);
const percent = computed(() => dragPercent.value ?? livePercent.value);

const dragLabel = computed(() => (dragPercent.value === null
  ? ''
  : formatClock(secondsFromRatio(dragPercent.value / 100, player.duration))));

let track = { left: 0, width: 0 };
let lastRatio = 0;

function ensureTrack(): void {
  if (track.width > 0) return;
  let width = 0;
  try {
    width = uni.getSystemInfoSync().windowWidth || 0;
  } catch {
    width = 0;
  }
  // 量不到就按 375 估：拖到的位置差一点，也好过整条不能拖
  track = trackOf(width || 375);
}

interface TouchLike {
  touches?: Array<{ clientX?: number; pageX?: number }>;
  changedTouches?: Array<{ clientX?: number; pageX?: number }>;
}

function pointerX(e: TouchLike): number {
  const p = e.touches?.[0] ?? e.changedTouches?.[0];
  const x = p?.clientX ?? p?.pageX;
  return typeof x === 'number' ? x : Number.NaN;
}

function onScrubStart(e: TouchLike): void {
  ensureTrack();
  const ratio = ratioFromX(pointerX(e), track);
  if (!Number.isFinite(pointerX(e))) return;
  lastRatio = ratio;
  dragPercent.value = ratio * 100;
}

function onScrubMove(e: TouchLike): void {
  if (dragPercent.value === null) return;
  const x = pointerX(e);
  if (!Number.isFinite(x)) return;
  lastRatio = ratioFromX(x, track);
  dragPercent.value = lastRatio * 100;
}

function onScrubEnd(): void {
  if (dragPercent.value === null) return;
  dragPercent.value = null;
  haptic();
  player.seek(secondsFromRatio(lastRatio, player.duration));
}

/** 被系统手势打断（来电、返回）：放弃这次拖动，不把播放头挪到半路 */
function onScrubCancel(): void {
  dragPercent.value = null;
}

const kindLabel = computed(() => (player.current?.kind === 'video' ? '视频' : '音频'));

function toggle(): void {
  haptic();
  player.toggle();
}
</script>

<template>
  <view v-if="player.current && !player.expanded" class="mini">
    <view class="mini-body" role="button" aria-label="展开播放器" @tap="player.expand()">
      <view class="mini-mark" :class="{ on: player.playing }">
        <text>{{ player.current.kind === 'video' ? '▶' : '♪' }}</text>
      </view>
      <view class="mini-text">
        <text class="mini-name">{{ player.current.name }}</text>
        <text class="mini-meta">{{ kindLabel }}{{ player.playing ? ' · 播放中' : ' · 已暂停' }}</text>
      </view>
    </view>

    <view class="mini-btn" role="button" :aria-label="player.playing ? '暂停' : '播放'" @tap="toggle">
      <text>{{ player.playing ? '❚❚' : '▶' }}</text>
    </view>
    <view class="mini-btn quiet" role="button" aria-label="停止播放" @tap="player.close()">
      <text>×</text>
    </view>

    <view class="mini-progress"><view class="mini-fill" :style="{ width: percent + '%' }" /></view>

    <!--
      拖动热区：2px 的进度条按不准，所以把「离底边 24px」这一整条都变成可拖区域。
      它在 .mini-body 之后声明，同层级下后者的点击就被它接管 —— 拖进度不会误展开播放器。
    -->
    <view
      class="mini-scrub"
      role="slider"
      aria-label="播放进度"
      :aria-valuenow="Math.round(percent)"
      @touchstart.stop="onScrubStart"
      @touchmove.stop="onScrubMove"
      @touchend.stop="onScrubEnd"
      @touchcancel.stop="onScrubCancel"
      @tap.stop="() => {}"
    />

    <!-- 拖动时只显示预览时间，松手才真的 seek；这一行就是「手指在哪、会跳到哪」 -->
    <view v-if="dragPercent !== null" class="mini-tip">
      <text>{{ dragLabel }}</text>
    </view>
  </view>
</template>

<style scoped>
.mini {
  position: fixed;
  left: 14px;
  right: 14px;
  /* 导航高 64 + 缝 8 + 安全区，再上移 8px —— 与导航同一条视觉缝 */
  bottom: calc(var(--tabbar-space) + 8px);
  z-index: 19;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 52px;
  padding: 0 6px 0 8px;
  box-sizing: border-box;
  border-radius: 20px;
  overflow: hidden;
  background:
    linear-gradient(102deg, rgba(255, 255, 255, 0.28), rgba(255, 255, 255, 0) 46%),
    var(--tabbar-glass);
  -webkit-backdrop-filter: blur(18px) saturate(150%);
  backdrop-filter: blur(18px) saturate(150%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.8),
    0 2px 6px -2px rgba(50, 48, 130, 0.12),
    0 16px 30px -22px rgba(50, 48, 130, 0.42);
}
.mini-body {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 4px 2px;
}
.mini-mark {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--primary-soft);
  color: var(--primary-dark);
  font-size: 13px;
}
.mini-mark.on {
  background: var(--primary);
  color: #fff;
}
.mini-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.mini-name {
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mini-meta {
  color: var(--sub);
  font-size: 10px;
}
.mini-btn {
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: var(--primary-dark);
  font-size: 13px;
}
.mini-btn.quiet {
  width: 32px;
  color: var(--muted);
  font-size: 17px;
}
.mini-btn:active,
.mini-body:active {
  transform: scale(0.97);
}
.mini-progress {
  position: absolute;
  left: 22px;
  right: 22px;
  bottom: 6px;
  height: 2px;
  border-radius: 999px;
  background: var(--track);
}
.mini-fill {
  height: 2px;
  border-radius: 999px;
  background: var(--st-running);
}
/*
 * 拖动热区：整条底边 24px 都可拖（2px 的条子按不准），并抬到进度条之上。
 * 用玻璃色而不是透明 —— 拖动时手指下面有一点反馈，才知道「按到了」。
 */
.mini-scrub {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 24px;
  z-index: 2;
}
/* 拖动预览：盖住整条，只显示「松手会跳到哪」，不干扰其它区域的命中 */
.mini-tip {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: grid;
  place-items: center;
  pointer-events: none;
  border-radius: inherit;
  background: rgba(255, 255, 255, 0.28);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
  color: var(--text);
  font-size: 14px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.4px;
}
</style>
