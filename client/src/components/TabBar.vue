<script setup lang="ts">
import { computed, ref } from 'vue';
import { onHide, onReady, onShow } from '@dcloudio/uni-app';
import { haptic } from '../platform/haptic';
import { useSessionStore } from '../stores/session';
import { mainTabs } from '../shared/mainTabs';
import MiniPlayer from './MiniPlayer.vue';
import MediaPlayer from './MediaPlayer.vue';

// 主页面用 switchTab 保留实例。收件单独打开，原生 tab 注册保持在五项以内。
const props = defineProps<{
  current: 'index' | 'media' | 'files' | 'guest-inbox' | 'me' | 'content' | 'none';
  hideMiniPlayer?: boolean;
}>();

const session = useSessionStore();
const pageVisible = ref(false);
onShow(() => { pageVisible.value = true; });
onHide(() => { pageVisible.value = false; });
const TABS = computed(() => mainTabs(session.isAdmin));
onShow(hideNativeBar);

// 原生栏只用于注册路由，成员和管理员的入口由自绘栏分别渲染。
function hideNativeBar(): void {
  uni.hideTabBar({ animation: false, fail: () => {} });
}

onReady(hideNativeBar);

let navigating = false;
function go(url: string, key: string): void {
  if (key === props.current || navigating) return;
  navigating = true;
  const started = Date.now();
  console.info('[navigation] tap', props.current, key, started);
  const options = {
    url,
    success: () => console.info('[navigation] success', key, Date.now() - started),
    fail: (error: unknown) => {
      console.error('[navigation] failed', key, error);
      uni.showToast({ title: '切换失败，请重试', icon: 'none' });
    },
    complete: () => { navigating = false; },
  };
  if (key === 'guest-inbox') uni.navigateTo(options);
  else uni.switchTab(options);
  haptic();
}
</script>

<template>
  <view class="dock-nav" role="tablist" aria-label="主导航">
    <view
      v-for="tab in TABS"
      :key="tab.key"
      class="tab"
      :class="{ cur: tab.key === current }"
      role="tab"
      :aria-selected="tab.key === current"
      :aria-label="tab.label"
      @tap="go(tab.url, tab.key)"
    >
      <view class="dock-icon" aria-hidden="true"><image class="nav-art" :src="`/static/nav/${tab.icon}.svg`" /></view>
      <text class="lbl">{{ tab.label }}</text>
    </view>
  </view>

  <!-- 本机选片时让出导航上方的操作区，保持播放器实例和播放状态。 -->
  <MiniPlayer v-if="pageVisible" v-show="!hideMiniPlayer" />
  <MediaPlayer v-if="pageVisible" />
</template>

<style scoped>
/* v4 Dock：圆角矩形玻璃底 + 蓝紫渐变激活胶囊；仍是真实 4/5 项的 switchTab 自绘栏。 */
.dock-nav {
  display: flex; position: fixed; z-index: 20; left: 50%; transform: translateX(-50%);
  bottom: calc(var(--safe-b) + var(--tabbar-gap));
  width: calc(100% - 24px); max-width: 400px; box-sizing: border-box;
  height: var(--tabbar-h); padding: 5px; border-radius: 25px;
  background-color: var(--paper);
  background-image: linear-gradient(125deg, rgba(255,255,255,.28), transparent 36%, transparent 74%, rgba(255,255,255,.14));
  border: 1px solid var(--dock-rim);
  box-shadow: inset 0 1px 1px var(--dock-rim), inset 0 -2px 4px rgba(40,40,110,.06),
    0 0 0 .5px rgba(60,60,130,.08), 0 12px 28px -12px rgba(46,44,120,.34);
}
@supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .dock-nav {
    background-color: var(--dock-fill);
    -webkit-backdrop-filter: blur(19px) saturate(140%);
    backdrop-filter: blur(19px) saturate(140%);
  }
}
.tab { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 4px; color: var(--muted); white-space: nowrap; font-size: 11px; line-height: 1.2; transition: color .2s ease; }
.tab.cur { color: var(--cta-fg); font-weight: 650; }
.tab:not(.cur) { color: var(--sub); }
.tab::before {
  content: ''; position: absolute; pointer-events: none; z-index: -1;
  top: 0; bottom: 0; left: 1px; right: 1px; border-radius: 20px;
  background: linear-gradient(155deg, rgba(255,255,255,.17), transparent 52%), var(--dock-lens);
  box-shadow: inset 0 1px 1px var(--dock-rim), inset 0 -1px 2px var(--dock-rim), 0 2px 7px rgba(40,40,110,.10);
  opacity: 0; transform: scale(.8);
}
.tab.cur::before {
  background: var(--cta-bg);
  box-shadow: inset 0 1px 1px rgba(255,255,255,.32), 0 8px 16px -8px rgba(75,75,225,.7);
}
.tab.cur::before, .tab:active::before { opacity: 1; transform: scale(1); }
.tab:not(.cur):active::before {
  background: var(--soft);
  box-shadow: inset 0 1px 1px var(--dock-rim);
}
@media (prefers-reduced-motion: no-preference) {
  .tab::before { transition: opacity .14s, transform .25s cubic-bezier(.22,1.55,.45,1); }
}
.dock-icon { width: 24px; height: 24px; transition: transform .25s cubic-bezier(.22,1.55,.45,1); }
.tab:active .dock-icon { transform: scale(.9); }
.tab.cur .dock-icon { transform: translateY(-1px) scale(1.06); }
.nav-art { width: 100%; height: 100%; filter: var(--icon-filter); opacity: .82; }
/* 激活胶囊是蓝紫渐变，图标反白（浅色）或变深（深色 cta-fg 为深色）。 */
.cur .nav-art { filter: brightness(0) invert(1); opacity: 1; }
html[data-theme="dark"] .cur .nav-art { filter: brightness(0); }
@media (prefers-color-scheme: dark) {
  html:not([data-theme="light"]):not([data-theme="dark"]) .cur .nav-art { filter: brightness(0); }
}
@media (min-width: 640px) {
  /* #ifndef APP-PLUS */
  .dock-nav { bottom: calc(var(--safe-b) + var(--tabbar-gap) + 16px); }
  /* #endif */
}
</style>
