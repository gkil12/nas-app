<script setup lang="ts">
import { haptic } from '../platform/haptic';

/**
 * 页头。
 *
 * 用自绘页头而不是原生导航栏：原生栏的毛玻璃、圆角、高度在三端表现不一致，
 * 而本产品的视觉主线就是磨玻璃 + 胶囊，交给原生渲染会立刻破功。
 * 所以 pages.json 里全部设成 navigationStyle: custom，页头统一由这里负责。
 */
withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    /** 显示返回胶囊。二级页（目录选择器、传输详情）用它 */
    back?: boolean;
    /** 右侧图标按钮，传 emoji 或单字 */
    action?: string;
    /** 右侧动作的可达性描述，读屏用 */
    actionLabel?: string;
  }>(),
  { subtitle: '', back: false, action: '', actionLabel: '操作' },
);

const emit = defineEmits<{ (e: 'action'): void }>();

function doAction(): void {
  haptic();
  emit('action');
}

function goBack(): void {
  const pages = getCurrentPages();
  if (pages.length > 1) {
    uni.navigateBack();
    return;
  }
  // 直接从链接冷启动到二级页时没有上一页可退，兜底回概览
  uni.reLaunch({ url: '/pages/index/index' });
}
</script>

<template>
  <view class="hdr">
    <view v-if="back" class="iconbtn" @tap="goBack">
      <text class="chev">‹</text>
    </view>
    <view class="ttl">
      {{ title }}
      <text v-if="subtitle" class="sub">{{ subtitle }}</text>
    </view>
    <view v-if="action" class="iconbtn" role="button" :aria-label="actionLabel" @tap="doAction">
      <text>{{ action }}</text>
    </view>
  </view>
</template>

<style scoped>
.chev {
  font-size: 22px;
  line-height: 1;
  margin-top: -2px;
}
</style>
