<script setup lang="ts">
import { computed } from 'vue';
import { haptic } from '../platform/haptic';
import { useSessionStore } from '../stores/session';

/**
 * 底部胶囊标签栏。
 *
 * 没用 pages.json 的原生 tabBar，原因有两个：
 *   ① 原生 tabBar 画不出磨玻璃 + 全圆角悬浮胶囊，而这是本产品的核心视觉；
 *   ② 原生 tabBar 在小程序端才有 `custom` 开关，App/H5 表现不一致。
 * 所以自绘，导航用 reLaunch——五个主页面之间没有层级关系，
 * 不需要页面栈，reLaunch 正好，也避免栈无限增长。
 */
const props = defineProps<{
  current: 'index' | 'album' | 'files' | 'queue' | 'me' | 'content';
}>();

const session = useSessionStore();

/**
 * 标签栏**随模式变**（方案 4.1）。
 *
 * 副模式三个 Tab，主模式五个。这不是「藏起来几个」的小把戏：
 * 家人看到「概览 / 相册 / 文件 / 队列」四个名字会本能地想「这几个有什么区别」，
 * 而实际答案是「没有区别，都是备份」。合并成「备份 / 内容 / 我的」之后，
 * 首屏只需要看懂一件事：点一下备份。
 *
 * 主模式保留五个：管理员要的是分类能力，不是极简。
 */
const TABS = computed(() =>
  session.isAdmin
    ? [
        { key: 'index', label: '概览', icon: '◉', url: '/pages/index/index' },
        { key: 'album', label: '相册', icon: '▣', url: '/pages/album/index' },
        { key: 'files', label: '文件', icon: '▤', url: '/pages/files/index' },
        { key: 'queue', label: '队列', icon: '⇅', url: '/pages/queue/index' },
        { key: 'me', label: '我的', icon: '☰', url: '/pages/me/index' },
      ]
    : [
        { key: 'index', label: '备份', icon: '◉', url: '/pages/index/index' },
        // 副模式的「内容」不再是相册页：家人要的是「从微信/QQ 挑东西传上去」，
        // 而相册页里塞着 4 个来源开关与各自的落点 —— 那是管理员的事。
        // 相册页本身没被删，仍可从「内容」页里的入口进（看已备份的）。
        { key: 'content', label: '内容', icon: '▣', url: '/pages/content/index' },
        { key: 'me', label: '我的', icon: '☰', url: '/pages/me/index' },
      ],
);

function go(url: string, key: string): void {
  if (key === props.current) return;
  haptic();
  uni.reLaunch({ url });
}
</script>

<template>
  <view class="tabbar">
    <view
      v-for="tab in TABS"
      :key="tab.key"
      class="tab"
      :class="{ on: tab.key === current }"
      role="tab"
      :aria-selected="tab.key === current"
      :aria-label="tab.label"
      @tap="go(tab.url, tab.key)"
    >
      <text class="ico">{{ tab.icon }}</text>
      <text>{{ tab.label }}</text>
    </view>
  </view>
</template>

<style scoped>
.ico {
  font-size: 15px;
  line-height: 1.1;
}
</style>
