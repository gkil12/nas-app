<script setup lang="ts">
import { computed, getCurrentInstance, watch } from 'vue';
import { usePlayerStore } from '../stores/player';
import { formatClock } from '../shared/human';

/**
 * 全屏播放层（视频）/ 播放面板（音频）。
 *
 * 两个刻意分开的形态，而不是一套「自适应」：
 *   视频要的是**尽可能大**，所以整屏黑底、只留一个收起的叉；
 *   音频没有画面，给它一整屏黑只会显得空 —— 所以是一张纸面卡，带上
 *   进度、前后 10 秒和时间轴。两者共用同一个 store，切标签页不中断。
 *
 * `<video>` 用的是 uni 组件而不是原生标签：App 端没有 DOM，原生标签在那里
 * 等于什么都不显示，而这个产品要编译到 App。
 */
const player = usePlayerStore();
const instance = getCurrentInstance();

const isVideo = computed(() => player.current?.kind === 'video');
const title = computed(() => player.current?.name ?? '');
const percent = computed(() => {
  if (!player.duration) return 0;
  return Math.min(100, Math.max(0, (player.position / player.duration) * 100));
});

let ctx: UniApp.VideoContext | null = null;

function videoContext(): UniApp.VideoContext | null {
  if (ctx) return ctx;
  if (!instance?.proxy) return null;
  ctx = uni.createVideoContext('nas-video', instance.proxy);
  return ctx;
}

// 把播放控制交回 store —— 迷你条与这个面板读的必须是同一份状态，
// 否则会出现「面板显示暂停、迷你条显示播放」这种自相矛盾的界面。
player.registerVideo({
  play: () => videoContext()?.play(),
  pause: () => videoContext()?.pause(),
  seek: (s: number) => videoContext()?.seek(s),
});

function onTimeUpdate(e: { detail: { currentTime: number; duration: number } }): void {
  player.reportTime(e.detail.currentTime || 0, e.detail.duration || 0);
}

/**
 * 重签之后 `src` 变了，视频会从 0 开始。这里把位置接回去 ——
 * 不接的话，5 分钟后「缓冲一下」会变成「回到片头」，用户以为点错了。
 */
function onLoadedMetadata(e: { detail: { duration: number } }): void {
  const at = player.position;
  if (e.detail?.duration) player.reportTime(at, e.detail.duration);
  if (at > 1) videoContext()?.seek(at);
}

/**
 * 视频出错只有两种可能，处置完全不同：
 *   ① 直链过期（长片最容易）—— 重签一次继续，用户几乎无感；
 *   ② 文件本身解不了（编码不支持 / 文件不完整）—— 重签一百次也没用。
 * 判据用「离过期还有多久」而不是 error code：uni 的 video error 事件
 * 不带 MediaError 码，硬读 DOM 的 `video.error` 只有 H5 有，App 端拿不到。
 */
function onVideoError(): void {
  const nearExpiry = player.expiresAt > 0 && Date.now() >= player.expiresAt - 5000;
  if (nearExpiry) void player.refresh('播放链接已过期');
  else player.fail('这个视频放不了：编码不支持，或文件不完整。换一个播放器或先下载再看。');
}

function seekBy(delta: number): void {
  player.seek(player.position + delta);
}

function onBarTap(e: { detail: { x: number }; currentTarget?: { offsetWidth?: number } }): void {
  const width = (e.currentTarget?.offsetWidth ?? 0) as number;
  if (!width || !player.duration) return;
  player.seek((e.detail.x / width) * player.duration);
}

watch(
  () => player.current?.kind,
  () => {
    ctx = null;
  },
);
</script>

<template>
  <view v-if="player.expanded && player.current" class="mp-layer" :class="{ 'mp-layer-audio': !isVideo }">
    <!-- 视频：整屏、黑底、内容自适应 -->
    <template v-if="isVideo">
      <video
        id="nas-video"
        class="mp-video"
        :src="player.src"
        :autoplay="true"
        :controls="true"
        :show-center-play-btn="true"
        :enable-progress-gesture="true"
        object-fit="contain"
        @timeupdate="onTimeUpdate"
        @loadedmetadata="onLoadedMetadata"
        @play="player.reportPlaying(true)"
        @pause="player.reportPlaying(false)"
        @ended="player.reportPlaying(false)"
        @error="onVideoError"
      />
      <view class="mp-top">
        <view class="mp-close" role="button" aria-label="收起播放器" @tap="player.collapse()">⌄</view>
        <text class="mp-vtitle">{{ title }}</text>
        <view class="mp-stop" role="button" aria-label="停止播放" @tap="player.close()">■</view>
      </view>
      <view v-if="player.loading" class="mp-hint">正在取播放直链…</view>
      <view v-else-if="player.error" class="mp-hint mp-hint-bad">{{ player.error }}</view>
    </template>

    <!-- 音频：纸面卡，不上整屏黑 -->
    <template v-else>
      <view class="mp-scrim" @tap="player.collapse()" />
      <view class="mp-card">
        <view class="mp-grip" @tap="player.collapse()" />
        <text class="mp-kicker">正在播放 · 音频</text>
        <text class="mp-title">{{ title }}</text>

        <view class="mp-bar" @tap="onBarTap">
          <view class="mp-fill" :style="{ width: percent + '%' }" />
          <view class="mp-knob" :style="{ left: percent + '%' }" />
        </view>
        <view class="mp-times">
          <text>{{ formatClock(player.position) }}</text>
          <text>{{ player.duration ? formatClock(player.duration) : '—:—' }}</text>
        </view>

        <view v-if="player.error" class="mp-err">{{ player.error }}</view>
        <view v-else-if="player.loading" class="mp-err">正在取播放直链…</view>

        <view class="mp-ctrls">
          <view class="mp-side" role="button" aria-label="后退 10 秒" @tap="seekBy(-10)">
            <text class="mp-side-n">−10s</text>
          </view>
          <view class="mp-play" role="button" :aria-label="player.playing ? '暂停' : '播放'" @tap="player.toggle()">
            <text>{{ player.playing ? '❚❚' : '▶' }}</text>
          </view>
          <view class="mp-side" role="button" aria-label="前进 10 秒" @tap="seekBy(10)">
            <text class="mp-side-n">+10s</text>
          </view>
        </view>

        <view class="mp-foot">
          <text>来自 NAS 的原始音轨，不转码</text>
          <text class="mp-stop-link" @tap="player.close()">停止并关闭</text>
        </view>
      </view>
    </template>
  </view>
</template>

<style scoped>
.mp-layer {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
}
/*
 * 音频卡贴底，不居中。
 * 居中在 6.7 寸屏上会让卡片悬在屏幕中间、上下各留一大片空白，
 * 读起来像「弹窗失踪了一半」；而贴底正是这个产品里所有面板的语汇
 * （文件详情、邀请卡都是底部浮层）。
 * 视频不受这条影响：它在层里是 `position:absolute; inset:0`，
 * 绝对定位的元素不参与 flex 对齐。
 */
.mp-layer-audio {
  align-items: flex-end;
  padding-bottom: calc(14px + var(--safe-b));
}
.mp-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  background: #000;
}
.mp-top {
  position: absolute;
  top: calc(env(safe-area-inset-top, 0px) + 12px);
  left: 12px;
  right: 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  z-index: 2;
}
.mp-close,
.mp-stop {
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: #fff;
  font-size: 18px;
  background: rgba(20, 26, 22, 0.52);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
}
.mp-vtitle {
  flex: 1;
  min-width: 0;
  color: rgba(255, 255, 255, 0.92);
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-hint {
  position: absolute;
  left: 50%;
  bottom: 76px;
  transform: translateX(-50%);
  padding: 8px 14px;
  border-radius: var(--r-pill);
  background: rgba(20, 26, 22, 0.6);
  color: #fff;
  font-size: 12px;
  max-width: 84vw;
  text-align: center;
}
.mp-hint-bad {
  background: rgba(120, 30, 30, 0.72);
}

/* —— 音频卡片 —— */
.mp-scrim {
  position: absolute;
  inset: 0;
  background: rgba(18, 24, 20, 0.32);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
}
.mp-card {
  position: relative;
  width: min(calc(100vw - 32px), 420px);
  /* 安全区由外层 .mp-layer-audio 让出，这里不再加一遍（会多出一截空白） */
  padding: 10px 22px 18px;
  border-radius: 26px;
  background: var(--paper);
  box-shadow: 0 24px 60px -30px rgba(24, 38, 30, 0.55), 0 0 0 1px rgb(var(--rgb) / 0.08);
  display: flex;
  flex-direction: column;
}
.mp-grip {
  width: 44px;
  height: 4px;
  border-radius: 999px;
  margin: 0 auto 14px;
  background: rgb(var(--rgb) / 0.18);
}
.mp-kicker {
  color: var(--primary-dark);
  font-size: 10px;
  letter-spacing: 1.4px;
  font-weight: 650;
}
.mp-title {
  margin-top: 6px;
  color: var(--text);
  font-family: var(--serif);
  font-size: 20px;
  line-height: 1.35;
  font-weight: 600;
}
.mp-bar {
  position: relative;
  height: 22px;
  margin-top: 18px;
  display: flex;
  align-items: center;
}
.mp-bar::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  height: 4px;
  border-radius: 999px;
  background: var(--track, rgb(var(--rgb) / 0.1));
}
.mp-fill {
  position: absolute;
  left: 0;
  height: 4px;
  border-radius: 999px;
  background: var(--primary);
}
.mp-knob {
  position: absolute;
  width: 12px;
  height: 12px;
  margin-left: -6px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 4px rgba(24, 38, 30, 0.4);
}
.mp-times {
  display: flex;
  justify-content: space-between;
  margin-top: 2px;
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.mp-err {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--danger-soft, rgba(180, 60, 60, 0.1));
  color: var(--danger, #b43c3c);
  font-size: 12px;
  line-height: 1.5;
}
.mp-ctrls {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 28px;
  margin-top: 18px;
}
.mp-side {
  width: 46px;
  height: 46px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--primary-soft);
  color: var(--primary-dark);
  position: relative;
}
.mp-side-n {
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.2px;
}
.mp-play {
  width: 64px;
  height: 64px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--primary);
  color: #fff;
  font-size: 18px;
  box-shadow: 0 10px 24px -12px rgba(24, 60, 44, 0.8);
}
.mp-play:active {
  transform: scale(0.96);
}
.mp-foot {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-top: 18px;
  padding-top: 12px;
  border-top: 1px solid var(--hair);
  color: var(--muted);
  font-size: 11px;
}
.mp-stop-link {
  color: var(--primary-dark);
}
</style>
