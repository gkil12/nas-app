<script setup lang="ts">
import { haptic } from '../platform/haptic';
const statusHeight = Number(uni.getSystemInfoSync().statusBarHeight) || 0;

/** 主页面及二级页面共用页头，状态栏高度由 .hdr 处理。 */
const props = withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    /** 二级页显示返回按钮与紧凑标题 */
    back?: boolean;
    /** 返回当前页的上一级内容（例如文件夹），而不是离开当前页面 */
    backToParent?: boolean;
    /** 右侧图标按钮，传 emoji 或单字 */
    action?: string;
    /** 右侧动作的可达性描述，读屏用 */
    actionLabel?: string;
  }>(),
  { subtitle: '', back: false, backToParent: false, action: '', actionLabel: '操作' },
);

const emit = defineEmits<{ (e: 'action'): void; (e: 'back'): void }>();

function doAction(): void {
  haptic();
  emit('action');
}

function goBack(): void {
  if (props.backToParent) {
    emit('back');
    return;
  }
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
  <view class="hdr" :class="{ secondary: back || backToParent }" :style="statusHeight ? { paddingTop: `${statusHeight + 14}px` } : {}">
    <view v-if="back || backToParent" class="iconbtn" role="button" :aria-label="backToParent ? '返回上一级' : '返回'" @tap="goBack">
      <view class="back-mark" aria-hidden="true" />
    </view>
    <view class="ttl" role="heading" aria-level="1">
      {{ title }}
      <text v-if="subtitle" class="sub">{{ subtitle }}</text>
    </view>
    <slot name="tools" />
    <view v-if="action" class="iconbtn" role="button" :aria-label="actionLabel" @tap="doAction">
      <image v-if="action === '⟳'" class="header-refresh" src="/static/nav/refresh.svg" aria-hidden="true" />
      <text v-else>{{ action }}</text>
    </view>
  </view>
</template>

<style scoped>
.back-mark {
  width: 10px;
  height: 10px;
  margin-left: 4px;
  border: solid currentColor;
  border-width: 0 0 2px 2px;
  transform: rotate(45deg);
}
</style>
